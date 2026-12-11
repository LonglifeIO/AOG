import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { EFFORT_LEVELS, type AgentSpawner, type AgentId, type AgentResult, type SpawnOptions, type AogConfig, type Effort } from "./types.js";
import { ClaudeSpawner } from "./claude.js";
import { CodexSpawner } from "./codex.js";
import { GeminiSpawner } from "./gemini.js";
import { AgySpawner, type AgyQuota } from "./agy.js";
import { DEFAULT_CONFIG, findConfigFile, loadConfigDetailed } from "../utils/config.js";
import { noticeOnce } from "../utils/notices.js";
import { setBillingMode } from "../utils/cli.js";
import { UsageLedger, resolveBudget, defaultLedgerDir } from "../utils/budget.js";

/** Codex effort defaults when config says nothing. xhigh is never a default. */
export const DEFAULT_CODEX_EFFORT: Effort = "high";
export const DEFAULT_CODEX_IMAGE_EFFORT: Effort = "medium";

/** A config-file effort: one of the levels, and never xhigh (only a call may ask for that). */
function configEffort(value: unknown, fallback: Effort, key: string, warnings: string[]): Effort {
  if (value === undefined || value === null) return fallback;
  if (value === "xhigh") {
    warnings.push(`${key}: xhigh is only allowed per call (pass effort: "xhigh" on the call); using high as the default.`);
    return "high";
  }
  if (typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value)) return value as Effort;
  warnings.push(`${key}: "${String(value)}" is not one of low, medium, high; using ${fallback}.`);
  return fallback;
}

export interface ConfigInfo {
  /** The config file in force, or null for the built-in defaults. */
  path: string | null;
  /** When AOG last read it (ISO), or null before the first read. */
  loaded_at: string | null;
  /** Set when the file on disk could not be read; the last good config stays in force. */
  error: string | null;
  /** Values AOG adjusted (for example a config default of xhigh). */
  warnings: string[];
}

interface PidEntry {
  taskId: string;
  agent: AgentId;
  pid: number;
  startedAt: string;
}

export class AgentManager {
  private spawners: Map<AgentId, AgentSpawner> = new Map();
  private available: Set<AgentId> = new Set();
  private pids: Map<number, PidEntry> = new Map();
  private stateDir: string;
  private config: AogConfig | null = null;
  private configPath: string | null = null;
  private configLoadedAt: string | null = null;
  private configError: string | null = null;
  private configWarnings: string[] = [];
  private configFingerprint: string | null = null;
  private refreshing: Promise<void> | null = null;
  private detected = false;
  private geminiCli: "agy" | "gemini" = "agy";
  private codexEffort: Effort = DEFAULT_CODEX_EFFORT;
  private codexImageEffort: Effort = DEFAULT_CODEX_IMAGE_EFFORT;
  readonly ledger: UsageLedger;

  constructor(private projectRoot: string) {
    this.stateDir = join(projectRoot, ".aog");
    // One machine-wide ledger ($AOG_HOME or ~/.aog), entries tagged with this project.
    this.ledger = new UsageLedger(defaultLedgerDir(), resolveBudget(), undefined, projectRoot);
    this.spawners.set("claude", new ClaudeSpawner());
    this.spawners.set("codex", new CodexSpawner());
    this.spawners.set("gemini", new AgySpawner());
  }

  async initialize(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    await this.refreshConfig();
    await this.detectAvailableCLIs();
    this.detected = true;
    await this.cleanupOrphanedProcesses();
  }

  /**
   * Re-read the config file if it appeared, changed or went away since the
   * last read (a few stat calls; no parse when nothing changed). Called at
   * every tool entry and in spawn(), so edits apply without a restart.
   * An invalid file keeps the last good config in force.
   */
  refreshConfig(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.reloadIfChanged().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async reloadIfChanged(): Promise<void> {
    const found = await findConfigFile(this.projectRoot);
    const fingerprint = found ? `${found.path}|${found.mtimeMs}|${found.size}` : "none";
    if (fingerprint === this.configFingerprint) return;
    const first = this.configFingerprint === null;
    this.configFingerprint = fingerprint;

    const loaded = await loadConfigDetailed(this.projectRoot);
    if (!loaded.config) {
      const kept = this.config
        ? `keeping the last good config (${this.configPath ?? "built-in defaults"}, read ${this.configLoadedAt})`
        : "keeping the last good config: none yet, so the built-in defaults";
      this.configError = `${loaded.error}; ${kept}. Fix the file; AOG re-reads it on the next call.`;
      console.error(`[aog] ${this.configError}`);
      if (!this.config) this.useConfig(DEFAULT_CONFIG, null);
      return;
    }

    const geminiBefore = this.geminiCli;
    this.configError = null;
    this.useConfig(loaded.config, loaded.path);
    if (!first) console.error(`[aog] Config re-read: ${loaded.path ?? "no config file, built-in defaults"}`);
    // A different binary behind the gemini seat needs a fresh --version probe.
    if (this.detected && this.geminiCli !== geminiBefore) await this.detectAvailableCLIs();
  }

  private useConfig(config: AogConfig, path: string | null): void {
    this.config = config;
    this.configPath = path;
    this.configLoadedAt = new Date().toISOString();
    this.applyConfig(config, path);
  }

  /** What config is in force and where it came from (for aog_usage). */
  configInfo(): ConfigInfo {
    return {
      path: this.configPath,
      loaded_at: this.configLoadedAt,
      error: this.configError,
      warnings: [...this.configWarnings],
    };
  }

  /**
   * Apply config that decides which binaries run and how. `path` is the
   * file it came from (null: built-in defaults), used to say where each
   * cap came from.
   */
  applyConfig(config: AogConfig, path: string | null = null): void {
    setBillingMode(config.billing);
    const origin = path ? relative(this.projectRoot, path) || path : null;
    this.ledger.setBudget(resolveBudget(config.budget, origin));
    // The "gemini" seat: agy (default) or the legacy Gemini CLI. Swapped only
    // when the setting changes.
    const cli = config.agents.gemini?.cli === "gemini" ? "gemini" : "agy";
    if (cli !== this.geminiCli) {
      this.spawners.set("gemini", cli === "gemini" ? new GeminiSpawner() : new AgySpawner());
      this.geminiCli = cli;
    }
    const codex = this.spawners.get("codex");
    if (codex instanceof CodexSpawner) {
      codex.disableMcpServers = config.agents.codex?.disable_mcp_servers !== false;
    }
    const warnings: string[] = [];
    this.codexEffort = configEffort(config.agents.codex?.effort, DEFAULT_CODEX_EFFORT, "agents.codex.effort", warnings);
    this.codexImageEffort = configEffort(config.agents.codex?.image_effort, DEFAULT_CODEX_IMAGE_EFFORT, "agents.codex.image_effort", warnings);
    this.configWarnings = warnings;
    for (const w of warnings) noticeOnce(`config-warning:${w}`, `[aog] ${w}`);
  }

  /** Effort for a codex call: the call's own, else the config default for its purpose. */
  codexEffortFor(purpose: string | undefined, requested?: Effort): Effort {
    if (requested) return requested;
    return purpose === "image" ? this.codexImageEffort : this.codexEffort;
  }

  /**
   * Quota/sign-in check for the gemini seat when it runs agy
   * (`agy usage --json`, no model call). null for other seats.
   */
  async geminiQuota(): Promise<AgyQuota | null> {
    const spawner = this.spawners.get("gemini");
    if (!(spawner instanceof AgySpawner) || !this.available.has("gemini")) return null;
    return spawner.quota();
  }

  /** Name of the binary behind an agent seat (for messages). */
  binaryFor(agent: AgentId): string {
    const spawner = this.spawners.get(agent);
    if (spawner instanceof AgySpawner) return "agy";
    return agent;
  }

  async detectAvailableCLIs(): Promise<Map<AgentId, string | null>> {
    const results = new Map<AgentId, string | null>();

    // One `--version` probe per CLI, in parallel (each has its own timeout).
    const entries = await Promise.all(
      Array.from(this.spawners).map(async ([id, spawner]) => [id, await spawner.getVersion()] as const)
    );
    this.available.clear();
    for (const [id, version] of entries) {
      if (version !== null) this.available.add(id);
      results.set(id, version);
    }

    return results;
  }

  getAvailableAgents(): AgentId[] {
    return Array.from(this.available);
  }

  isAvailable(agent: AgentId): boolean {
    return this.available.has(agent);
  }

  getConfig(): AogConfig | null {
    return this.config;
  }

  async spawn(agent: AgentId, options: SpawnOptions): Promise<AgentResult> {
    await this.refreshConfig();
    const spawner = this.spawners.get(agent);
    if (!spawner) {
      throw new Error(`Unknown agent: ${agent}`);
    }
    if (!this.available.has(agent)) {
      throw new Error(`Agent ${agent} is not available (CLI not installed)`);
    }

    // Codex always gets an explicit effort, so a project's config.toml
    // (which may say "low") does not decide it. Other agents: only if asked.
    const effort = agent === "codex" ? this.codexEffortFor(options.purpose, options.effort) : options.effort;
    const spawnOptions: SpawnOptions = {
      ...options,
      ...(effort ? { effort } : {}),
      allowPermissionBypass: options.allowPermissionBypass ?? this.config?.security.allow_permission_bypass ?? true,
    };

    // Every call goes through the ledger: daily cap, spacing, usage log.
    const binary = this.binaryFor(agent);
    const result = await this.ledger.run(
      agent,
      { binary, purpose: options.purpose ?? "task", options: spawnOptions },
      () => spawner.spawn(spawnOptions)
    );
    return {
      ...result,
      requested: { model: options.model ?? null, effort: effort ?? null },
      ran: result.ran ?? {
        model: null,
        effort: null,
        source: result.notSpawned ? "not run" : `not reported by ${binary}`,
      },
    };
  }

  async spawnParallel(
    agents: AgentId[],
    options: Omit<SpawnOptions, "cwd"> & { cwdMap: Record<string, string> }
  ): Promise<Map<AgentId, AgentResult>> {
    const results = new Map<AgentId, AgentResult>();

    const promises = agents
      .filter((a) => this.available.has(a))
      .map(async (agent) => {
        const cwd = options.cwdMap[agent];
        if (!cwd) throw new Error(`No working directory for agent ${agent}`);

        const result = await this.spawn(agent, { ...options, cwd });
        results.set(agent, result);
      });

    await Promise.allSettled(promises);
    return results;
  }

  async killAgent(pid: number): Promise<void> {
    const entry = this.pids.get(pid);
    if (!entry) return;

    const spawner = this.spawners.get(entry.agent);
    if (spawner) {
      await spawner.kill(pid);
    }
    this.pids.delete(pid);
    await this.savePids();
  }

  async killAll(taskId?: string): Promise<void> {
    for (const [pid, entry] of this.pids) {
      if (!taskId || entry.taskId === taskId) {
        await this.killAgent(pid);
      }
    }
  }

  registerPid(taskId: string, agent: AgentId, pid: number): void {
    this.pids.set(pid, { taskId, agent, pid, startedAt: new Date().toISOString() });
    this.savePids().catch(() => {});
  }

  private async cleanupOrphanedProcesses(): Promise<void> {
    const pidsFile = join(this.stateDir, "pids.json");
    if (!existsSync(pidsFile)) return;

    try {
      const data = await readFile(pidsFile, "utf-8");
      const entries: PidEntry[] = JSON.parse(data);

      for (const entry of entries) {
        try {
          process.kill(entry.pid, 0);
          const spawner = this.spawners.get(entry.agent);
          if (spawner) await spawner.kill(entry.pid);
        } catch {
          // Process already dead
        }
      }

      await writeFile(pidsFile, "[]", "utf-8");
    } catch {
      // Corrupt pids file
    }
  }

  private async savePids(): Promise<void> {
    const pidsFile = join(this.stateDir, "pids.json");
    const entries = Array.from(this.pids.values());
    await writeFile(pidsFile, JSON.stringify(entries, null, 2), "utf-8");
  }
}

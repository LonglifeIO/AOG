import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpawner, AgentId, AgentResult, SpawnOptions, AogConfig } from "./types.js";
import { ClaudeSpawner } from "./claude.js";
import { CodexSpawner } from "./codex.js";
import { GeminiSpawner } from "./gemini.js";
import { AgySpawner, type AgyQuota } from "./agy.js";
import { loadConfig } from "../utils/config.js";
import { setBillingMode } from "../utils/cli.js";
import { UsageLedger, resolveBudget, defaultLedgerDir } from "../utils/budget.js";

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
    this.config = await loadConfig(this.projectRoot);
    this.applyConfig(this.config);
    await this.detectAvailableCLIs();
    await this.cleanupOrphanedProcesses();
  }

  /**
   * Apply config that decides which binaries run and how. Called after
   * loadConfig — the constructor runs before config is known.
   */
  applyConfig(config: AogConfig): void {
    setBillingMode(config.billing);
    this.ledger.setBudget(resolveBudget(config.budget));
    // The "gemini" seat: agy (default) or the legacy Gemini CLI.
    this.spawners.set(
      "gemini",
      config.agents.gemini?.cli === "gemini" ? new GeminiSpawner() : new AgySpawner()
    );
    const codex = this.spawners.get("codex");
    if (codex instanceof CodexSpawner) {
      codex.disableMcpServers = config.agents.codex?.disable_mcp_servers !== false;
    }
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
    const spawner = this.spawners.get(agent);
    if (!spawner) {
      throw new Error(`Unknown agent: ${agent}`);
    }
    if (!this.available.has(agent)) {
      throw new Error(`Agent ${agent} is not available (CLI not installed)`);
    }

    const spawnOptions: SpawnOptions = {
      ...options,
      allowPermissionBypass: options.allowPermissionBypass ?? this.config?.security.allow_permission_bypass ?? true,
    };

    // Every call goes through the ledger: daily cap, spacing, usage log.
    return this.ledger.run(
      agent,
      { binary: this.binaryFor(agent), purpose: options.purpose ?? "task", options: spawnOptions },
      () => spawner.spawn(spawnOptions)
    );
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

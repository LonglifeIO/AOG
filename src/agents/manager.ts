import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  EFFORT_LEVELS,
  type AgentSpawner,
  type AgentId,
  type AgentResult,
  type SpawnOptions,
  type AogConfig,
  type Effort,
  type ProviderLimitHit,
  type SeatRefusal,
  type StepDownInfo,
} from "./types.js";
import { ClaudeSpawner } from "./claude.js";
import { CodexSpawner, codexHome, latestCodexRateLimits, type CodexRateLimits } from "./codex.js";
import { GeminiSpawner } from "./gemini.js";
import { AgySpawner, agyQuotaLimits, type AgyQuota } from "./agy.js";
import { DEFAULT_CONFIG, findConfigFile, loadConfigDetailed } from "../utils/config.js";
import { noticeOnce } from "../utils/notices.js";
import { setBillingMode } from "../utils/cli.js";
import { UsageLedger, resolveBudget, defaultLedgerDir, formatMinutes, type Clock } from "../utils/budget.js";
import { classifyLimitText } from "../utils/limits.js";
import { SeatStore, type SeatRecord } from "../utils/seats.js";
import {
  DEFAULT_GEMINI_STEP_DOWN,
  DEFAULT_STEP_DOWN,
  STEP_RANK,
  describeWindows,
  readTier,
  resolveStepDown,
  tierModel,
  type ResolvedStepDown,
  type StepAgent,
  type StepTier,
  type TierReading,
} from "../utils/stepdown.js";

/** A gemini quota check this recent is reused for the step-down instead of running agy usage again. */
const QUOTA_REUSE_MS = 60_000;

/** Reads codex's newest limit windows; injected in tests so they never read the real ~/.codex. */
export type CodexLimitsReader = (now: number) => Promise<{ limits: CodexRateLimits; file_mtime: number } | null>;

/** A seat's step-down as aog_usage shows it. */
export interface StepDownView extends ResolvedStepDown {
  tier: StepTier;
  model: string; // what a call with no model of its own would run now ("requested" when normal)
  until: string | null;
  windows: string;
  reading_age_minutes: number | null;
  last_switch: { ts: string; from: string | undefined; to: string | undefined; detail: string | undefined } | null;
}

const MIN = 60_000;
const AGENT_IDS: AgentId[] = ["claude", "codex", "gemini"];
import { isDisabledValue } from "../utils/disabled.js";
export { isDisabledValue };

const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Cooldown when the provider gives no reset time; doubled per failed probe up to the max. */
export const DEFAULT_COOLDOWN_MINUTES = 60;
export const DEFAULT_MAX_COOLDOWN_MINUTES = 1440;

/** "YYYY-MM-DD HH:MM" in local time. */
export const localTime = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** One agent's seat as aog_usage shows it. */
export interface SeatView {
  state: "ok" | "disabled" | "suspended";
  scope?: "project" | "machine";
  file?: string | null;
  reason?: string;
  detail?: string;
  since?: string;
  resets_at?: string;
  reset_source?: string;
  cooldown_minutes?: number;
  strikes?: number;
  minutes_left?: number; // until resets_at; 0 once it has passed
  recovery?: string;
  last_check?: string | null;
  last_check_result?: string | null;
}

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
  // Machine-wide manual disables: $AOG_HOME/config.yaml, agents.<id>.enabled: false.
  private machineConfigPath: string;
  private machineDisabled = new Set<AgentId>();
  private machineFingerprint: string | null = null;
  private machineError: string | null = null;
  private clock: Clock;
  private stepDown: Record<StepAgent, ResolvedStepDown> = { codex: { ...DEFAULT_STEP_DOWN }, gemini: { ...DEFAULT_GEMINI_STEP_DOWN } };
  private quotaMemo: { at: number; q: AgyQuota | null } | null = null;
  private readCodexLimits: CodexLimitsReader;
  readonly ledger: UsageLedger;
  readonly seats: SeatStore;

  constructor(private projectRoot: string, opts: { clock?: Clock; home?: string; codexLimits?: CodexLimitsReader } = {}) {
    this.stateDir = join(projectRoot, ".aog");
    const home = opts.home ?? defaultLedgerDir();
    this.clock = opts.clock ?? realClock;
    this.readCodexLimits = opts.codexLimits ?? ((now) => latestCodexRateLimits(codexHome(), now));
    // One machine-wide ledger ($AOG_HOME or ~/.aog), entries tagged with this project.
    this.ledger = new UsageLedger(home, resolveBudget(), this.clock, projectRoot);
    // Machine-wide seat state shared by every AOG server (provider suspensions only).
    this.seats = new SeatStore(home);
    this.machineConfigPath = join(home, "config.yaml");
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
    await this.reloadMachineIfChanged();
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

  /**
   * $AOG_HOME/config.yaml: machine-wide manual disables (agents.<id>.enabled:
   * false). Only that key is read. A person edits it; AOG never writes it.
   * An invalid file keeps the last good set of disables.
   */
  private async reloadMachineIfChanged(): Promise<void> {
    const s = await stat(this.machineConfigPath).catch(() => null);
    const fingerprint = s?.isFile() ? `${s.mtimeMs}|${s.size}` : "none";
    if (fingerprint === this.machineFingerprint) return;
    this.machineFingerprint = fingerprint;
    if (fingerprint === "none") {
      this.machineDisabled = new Set();
      this.machineError = null;
      return;
    }
    try {
      const parsed = (parseYaml(await readFile(this.machineConfigPath, "utf-8")) ?? {}) as { agents?: Record<string, { enabled?: unknown }> };
      const off = new Set<AgentId>();
      for (const a of AGENT_IDS) if (isDisabledValue(parsed?.agents?.[a]?.enabled)) off.add(a);
      this.machineDisabled = off;
      this.machineError = null;
    } catch (error) {
      this.machineError = `invalid ${this.machineConfigPath}: ${(error as Error).message.split("\n")[0]}; keeping the last good machine-wide disables.`;
      console.error(`[aog] ${this.machineError}`);
    }
  }

  /** A seat a person turned off: project config first, then the machine-wide file. Never set or cleared by AOG. */
  disabledBy(agent: AgentId): { scope: "project" | "machine"; file: string | null } | null {
    if (isDisabledValue(this.config?.agents[agent]?.enabled)) return { scope: "project", file: this.configPath };
    if (this.machineDisabled.has(agent)) return { scope: "machine", file: this.machineConfigPath };
    return null;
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
    this.stepDown = {
      codex: resolveStepDown(config.agents.codex?.step_down, warnings, "codex"),
      gemini: resolveStepDown(config.agents.gemini?.step_down, warnings, "gemini"),
    };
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
    const q = await spawner.quota();
    this.quotaMemo = { at: this.clock.now(), q };
    return q;
  }

  /** geminiQuota, remembered so the step-down can reuse it for a minute. Never throws. */
  private async checkGeminiQuota(): Promise<AgyQuota | null> {
    const q = await this.geminiQuota().catch(() => null);
    this.quotaMemo = { at: this.clock.now(), q };
    return q;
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

    const binary = this.binaryFor(agent);
    const meta = { binary, purpose: options.purpose ?? "task", options: spawnOptions };
    const stamp = (result: AgentResult): AgentResult => ({
      ...result,
      requested: { model: options.model ?? null, effort: effort ?? null },
      ran: result.ran ?? {
        model: null,
        effort: null,
        source: result.notSpawned ? "not run" : `not reported by ${binary}`,
      },
    });

    // 1. A seat a person turned off. Checked first; AOG never changes it.
    const off = this.disabledBy(agent);
    if (off) {
      await this.ledger.logRefusal(agent, meta, "disabled");
      return stamp(this.refusal(agent, spawnOptions, "disabled", {
        state: "disabled",
        scope: off.scope,
        file: off.file,
      }, `${agent} is disabled by hand: agents.${agent}.enabled: false in ${off.file ?? "the project config"} (${off.scope} scope). ` +
        `AOG never re-enables a seat; edit that file to turn it back on. Not called.`));
    }

    // 2. Provider suspension (machine-wide): refuse before the reset; after
    //    it, a free check or exactly one probe call across all AOG servers.
    const callId = randomUUID();
    const leaseMs = (spawnOptions.timeout ?? 300_000) + this.ledger.getBudget().intervals[agent] * 1000 + 2 * MIN;
    const admit = await this.admit(agent, spawnOptions, callId, leaseMs);
    if (admit.refuse) {
      await this.ledger.logRefusal(agent, meta, "suspended");
      return stamp(admit.refuse);
    }

    // 3. Caps (only if a config sets one) and spacing; then, once it is this
    //    call's turn, the step-down (codex or gemini near its plan limits: a
    //    lower-usage model, not a refusal); then the call. One attempt; never retried.
    //    While this call waited for a slot or for spacing, another call may
    //    have hit the provider limit: check the seat again at admission
    //    (not for the probe, which is the call meant to find out).
    const chosen: { step: StepDownInfo | null } = { step: null };
    const recheck = admit.probe
      ? undefined
      : async (): Promise<AgentResult | null> => {
          const rec = await this.seats.record(agent);
          const now = this.clock.now();
          if (!rec.suspended || now >= Date.parse(rec.suspended.resets_at)) return null;
          await this.ledger.logRefusal(agent, meta, "suspended");
          return stamp(this.suspendedRefusal(agent, spawnOptions, rec.suspended, "waiting for reset", now));
        };
    const runMeta = agent === "codex" || agent === "gemini"
      ? { ...meta, recheck, prepare: async () => (chosen.step = await this.stepDownFor(agent, meta.purpose, spawnOptions.model)) }
      : { ...meta, recheck };
    const startedAt = this.clock.now();
    try {
      // Settle (suspend on a provider limit) inside the call, before its slot
      // frees, so a call waiting for that slot sees the suspension.
      const result = await this.ledger.run(agent, runMeta, async () => {
        const r = this.withLimit(await spawner.spawn(chosen.step ? { ...spawnOptions, model: chosen.step.model } : spawnOptions));
        await this.settle(agent, r, { probe: admit.probe, callId, startedAt });
        return r;
      });
      const step = chosen.step;
      return stamp(step ? { ...result, stepDown: step, warnings: [step.reason, ...(result.warnings ?? [])] } : result);
    } finally {
      if (admit.probe) await this.seats.releaseLease(agent, callId).catch(() => {});
    }
  }

  /** The plan windows the step-down reads for a seat (null: no reading). */
  private async stepWindows(agent: StepAgent, now: number): Promise<{ limits: CodexRateLimits; age_ms: number } | null> {
    if (agent === "codex") {
      const latest = await this.readCodexLimits(now).catch(() => null);
      return latest ? { limits: latest.limits, age_ms: Math.max(0, now - latest.file_mtime) } : null;
    }
    // gemini: agy usage (no model call). Reuse a check from the last minute
    // (research runs one just before its call) rather than a second 3 s run.
    const memo = this.quotaMemo && now - this.quotaMemo.at < QUOTA_REUSE_MS ? this.quotaMemo : null;
    const q = memo ? memo.q : await this.checkGeminiQuota();
    const limits = agyQuotaLimits(q);
    return limits ? { limits, age_ms: memo ? now - memo.at : 0 } : null;
  }

  /**
   * Read the seat's plan windows, log a tier change, and say which model this
   * call should run instead of the requested one (null: run as requested).
   * Images keep their model (assumed: the image tool's cost does not depend on it).
   * Never throws: any problem runs the requested model.
   */
  private async stepDownFor(agent: StepAgent, purpose: string, requested: string | undefined): Promise<StepDownInfo | null> {
    const cfg = this.stepDown[agent];
    if (!cfg.enabled) return null;
    try {
      const now = this.clock.now();
      const w = await this.stepWindows(agent, now);
      const reading = readTier(w?.limits ?? null, now, cfg);
      await this.noteTier(agent, reading, cfg, purpose);
      if (reading.tier === "normal" || purpose === "image") return null;
      const model = tierModel(reading.tier, requested, cfg, STEP_RANK[agent]);
      if (!model || model === requested) return null;
      const window = reading.tier === "weekly" ? "weekly window" : "5-hour window";
      const used = Math.round((reading.tier === "weekly" ? reading.weekly : reading.five_hour)?.used_percent ?? 0);
      const at = reading.tier === "weekly" ? cfg.weekly_percent : cfg.five_hour_percent;
      const plan = agent === "codex" ? "the Codex plan's" : "the Gemini plan's (agy)";
      const back = reading.until ? `; back to ${requested ?? `${agent}'s default`} after ${localTime(reading.until)} local, when the window resets` : "";
      return {
        tier: reading.tier,
        requested_model: requested ?? null,
        model,
        five_hour_percent: reading.five_hour?.used_percent ?? null,
        weekly_percent: reading.weekly?.used_percent ?? null,
        until: reading.until,
        reason: `${agent} ran ${model} instead of ${requested ?? "its default model"}: ${plan} ${window} is ${used}% used (step-down at ${at}%)${back}.`,
      };
    } catch (error) {
      console.error(`[aog] ${agent} step-down skipped (${(error as Error).message}); running the requested model.`);
      return null;
    }
  }

  /** Log a step-down tier change once (machine-wide), against the last one logged for the seat. */
  private async noteTier(agent: StepAgent, reading: TierReading, cfg: ResolvedStepDown, purpose: string): Promise<void> {
    const last = await this.ledger.lastSwitch(agent).catch(() => null);
    const from = (last?.to_tier ?? "normal") as StepTier;
    if (from === reading.tier) return;
    const model = reading.tier === "weekly" ? cfg.weekly_model : reading.tier === "five_hour" ? cfg.five_hour_model : "requested";
    const detail = reading.tier === "normal"
      ? `${agent} back to the requested model: ${describeWindows(reading)}`
      : `${agent} steps down to ${model}: ${describeWindows(reading)}; threshold ${reading.tier === "weekly" ? cfg.weekly_percent : cfg.five_hour_percent}%` +
        (reading.until ? `; until ${localTime(reading.until)} local` : "");
    await this.ledger.logSwitch(agent, this.binaryFor(agent), {
      from,
      to: reading.tier,
      model,
      five_hour_percent: reading.five_hour?.used_percent ?? null,
      weekly_percent: reading.weekly?.used_percent ?? null,
      until: reading.until,
      detail,
      purpose,
    }).catch(() => {});
    console.error(`[aog] ${detail}`);
  }

  /** A seat's step-down now, for aog_usage (reads the windows; logs nothing). */
  async stepDownView(agent: StepAgent): Promise<StepDownView> {
    await this.refreshConfig();
    const cfg = this.stepDown[agent];
    const now = this.clock.now();
    const w = await this.stepWindows(agent, now).catch(() => null);
    const reading = readTier(w?.limits ?? null, now, cfg);
    const last = await this.ledger.lastSwitch(agent).catch(() => null);
    const tier = cfg.enabled ? reading.tier : "normal";
    return {
      ...cfg,
      tier,
      model: tier === "weekly" ? cfg.weekly_model : tier === "five_hour" ? cfg.five_hour_model : "requested",
      until: cfg.enabled ? reading.until : null,
      windows: w ? describeWindows(reading) : `no ${agent} limit reading yet`,
      reading_age_minutes: w ? Math.round(w.age_ms / MIN) : null,
      last_switch: last ? { ts: last.ts, from: last.from_tier, to: last.to_tier, detail: last.detail } : null,
    };
  }

  /** Tag a failed call whose error text is a provider limit (codex tags its own, with a reset time). */
  private withLimit(result: AgentResult): AgentResult {
    if (result.status !== "failed" || result.limit) return result;
    const kind = classifyLimitText(result.result ?? "");
    if (!kind) return result;
    return { ...result, limit: { kind, resets_at: null, reset_source: null, detail: result.result.split(/\r?\n/)[0].slice(0, 200) } };
  }

  private cooldowns(): { base: number; max: number } {
    const c = this.config?.seats ?? {};
    const base = typeof c.cooldown_minutes === "number" && c.cooldown_minutes > 0 ? c.cooldown_minutes : DEFAULT_COOLDOWN_MINUTES;
    const max = typeof c.max_cooldown_minutes === "number" && c.max_cooldown_minutes >= base ? c.max_cooldown_minutes : Math.max(base, DEFAULT_MAX_COOLDOWN_MINUTES);
    return { base, max };
  }

  /**
   * Decide whether a call may run while its seat is suspended. Seat-state
   * errors (unreadable file, busy lock) fail open: seats.json holds no
   * manual state, so the worst case is one call that hits the limit again.
   */
  /** The refusal for a call to a suspended seat. */
  private suspendedRefusal(
    agent: AgentId,
    options: SpawnOptions,
    sus: NonNullable<SeatRecord["suspended"]>,
    recovery: "waiting for reset" | "probing elsewhere",
    now: number
  ): AgentResult {
    const left = Math.max(1, Math.ceil((Date.parse(sus.resets_at) - now) / MIN));
    const when = recovery === "probing elsewhere"
      ? "; its reset has passed and another call is checking whether it has recovered."
      : `; resets ${localTime(sus.resets_at)} local (in ${formatMinutes(left)}, ${sus.reset_source === "provider" ? "from the provider" : "cooldown"}), then AOG lets one call through to check.`;
    return this.refusal(agent, options, "suspended", {
      state: "suspended",
      reason: sus.reason,
      since: sus.since,
      resets_at: sus.resets_at,
      reset_source: sus.reset_source,
      recovery,
    }, `${agent} is suspended: provider ${sus.reason === "provider_auth" ? "sign-in failure" : "usage limit"} (${sus.reason}) since ${localTime(sus.since)}${when} Not called; ${recovery === "probing elsewhere" ? "try again in a few minutes" : "don't retry before then"}.`);
  }

  private async admit(agent: AgentId, options: SpawnOptions, callId: string, leaseMs: number): Promise<{ refuse: AgentResult | null; probe: boolean }> {
    const go = { refuse: null, probe: false };
    try {
      const rec = await this.seats.record(agent);
      const s = rec.suspended;
      if (!s) return go;
      const now = this.clock.now();
      const refuse = (recovery: "waiting for reset" | "probing elsewhere", r: SeatRecord = rec) => ({
        refuse: this.suspendedRefusal(agent, options, r.suspended ?? s, recovery, now),
        probe: false,
      });
      // A cooldown is never cut short: for gemini it only exists because
      // agy usage showed no exhaustion when the call failed.
      if (now < Date.parse(s.resets_at)) return refuse("waiting for reset");

      // Past the reset. Gemini on agy has a free check (agy usage, no model call).
      if (agent === "gemini") {
        const q = await this.checkGeminiQuota();
        if (q?.ok && !q.exhausted) {
          await this.seats.clear(agent, "recovered: agy usage shows capacity", now);
          return go;
        }
        if (q?.ok && q.exhausted?.reset_time && Date.parse(q.exhausted.reset_time) > now) {
          await this.seats.extend(agent, q.exhausted.reset_time, `agy usage: still exhausted (${q.exhausted.window || q.exhausted.id})`, now);
          return refuse("waiting for reset", await this.seats.record(agent));
        }
      }

      // Otherwise this real call is the single probe, leased machine-wide.
      const outcome = await this.seats.takeLease(agent, {
        call_id: callId,
        pid: process.pid,
        project: this.projectRoot,
        taken_at: new Date(now).toISOString(),
        expires_at: new Date(now + leaseMs).toISOString(),
      }, now);
      if (outcome === "held") return refuse("probing elsewhere");
      if (outcome === "taken") console.error(`[aog] ${agent}: past its reset; this call probes whether it has recovered.`);
      return { refuse: null, probe: outcome === "taken" };
    } catch (error) {
      console.error(`[aog] seat state unavailable (${(error as Error).message}); calling ${agent} anyway.`);
      return go;
    }
  }

  /** Record what the call showed about the provider. Never throws. */
  private async settle(agent: AgentId, result: AgentResult, call: { probe: boolean; callId: string; startedAt: number }): Promise<void> {
    try {
      const now = this.clock.now();
      if (result.limit) {
        let providerReset = result.limit.resets_at;
        if (!providerReset && agent === "gemini") {
          const q = await this.checkGeminiQuota();
          providerReset = q?.ok ? q.exhausted?.reset_time ?? null : null;
        }
        const { base, max } = this.cooldowns();
        const s = await this.seats.suspend(agent, {
          reason: result.limit.kind,
          detail: result.limit.detail,
          providerReset,
          probe: call.probe,
          callId: call.callId,
          baseCooldownMinutes: base,
          maxCooldownMinutes: max,
        }, now);
        console.error(`[aog] ${agent} suspended (${s.reason}) until ${s.resets_at} (${s.reset_source}).`);
      } else if (result.status === "completed") {
        if (await this.seats.recordSuccess(agent, { probe: call.probe, startedAt: call.startedAt }, now)) {
          console.error(`[aog] ${agent} recovered: a call succeeded after its reset.`);
        }
      }
    } catch (error) {
      console.error(`[aog] could not record ${agent}'s seat state: ${(error as Error).message}`);
    }
  }

  /**
   * Record a provider limit found without a call (research's free agy
   * preflight), so every AOG server stops calling until the reset.
   */
  async noteProviderLimit(agent: AgentId, limit: ProviderLimitHit): Promise<void> {
    await this.settle(agent, {
      taskId: "preflight", agent, model: "default", status: "failed", duration_ms: 0, result: limit.detail,
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: "preflight", resumable: false }, limit,
    }, { probe: false, callId: "preflight", startedAt: this.clock.now() });
  }

  private refusal(agent: AgentId, options: SpawnOptions, status: "disabled" | "suspended", seat: SeatRefusal, message: string): AgentResult {
    return {
      taskId: options.taskId,
      agent,
      model: options.model ?? "default",
      status,
      duration_ms: 0,
      result: message,
      cost: { usd: null, tokens_in: null, tokens_out: null },
      changes: null,
      tests: null,
      session: { id: options.taskId, resumable: false },
      notSpawned: true,
      seat,
    };
  }

  /** Each seat's state for aog_usage: manual disable first, then provider suspension. */
  async seatSummary(): Promise<{ path: string; error: string | null; machine_config: string; machine_config_error: string | null; agents: Record<AgentId, SeatView> }> {
    await this.refreshConfig();
    const { seats, error } = await this.seats.read();
    const now = this.clock.now();
    const agents = {} as Record<AgentId, SeatView>;
    for (const a of AGENT_IDS) {
      const off = this.disabledBy(a);
      const rec = seats.agents[a];
      const checks = rec ? { last_check: rec.last_check, last_check_result: rec.last_check_result } : {};
      if (off) {
        agents[a] = { state: "disabled", scope: off.scope, file: off.file };
      } else if (rec?.suspended) {
        const s = rec.suspended;
        const live = rec.probe && Date.parse(rec.probe.expires_at) > now ? rec.probe : null;
        const recovery = now < Date.parse(s.resets_at)
          ? "waiting for reset"
          : live
            ? `probing (pid ${live.pid}, ${live.project})`
            : a === "gemini" ? "next call checks agy usage, then probes if needed" : "next call probes";
        const minutes_left = Math.max(0, Math.ceil((Date.parse(s.resets_at) - now) / MIN));
        agents[a] = { state: "suspended", ...s, minutes_left, recovery, ...checks };
      } else {
        // An ok seat shows its last check (e.g. "recovered") for a day.
        const recent = rec?.last_check && now - Date.parse(rec.last_check) < 24 * 60 * MIN;
        agents[a] = { state: "ok", ...(recent ? checks : {}) };
      }
    }
    return { path: this.seats.path, error, machine_config: this.machineConfigPath, machine_config_error: this.machineError, agents };
  }

  /** Codex's account limit windows from the newest rollout on this machine (display only). */
  async codexLimits(): Promise<(CodexRateLimits & { source: string; age_minutes: number }) | null> {
    const now = this.clock.now();
    const latest = await this.readCodexLimits(now).catch(() => null);
    if (!latest) return null;
    return {
      ...latest.limits,
      source: "newest codex rollout on this machine (rate_limits fields only)",
      age_minutes: Math.max(0, Math.round((now - latest.file_mtime) / MIN)),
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

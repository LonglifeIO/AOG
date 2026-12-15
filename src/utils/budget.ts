import { appendFile, mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentId, AgentResult, OverBudgetInfo, SpawnOptions, StepDownInfo } from "../agents/types.js";
import type { StepTier } from "./stepdown.js";

/**
 * Per-agent call budget and spacing.
 *
 * - max_calls_per_day: optional daily cap per agent. AOG sets none by
 *   default (since 2026-12-14; codex steps down to cheaper models near its plan
 *   limits instead, see utils/stepdown.ts). A project may still set one as a
 *   runaway guard. A call over a cap is not made; the caller gets an
 *   "over_budget" result.
 * - min_interval_seconds: each call to an agent starts at least this long
 *   after the previous one ended (or started, if it is still running).
 * - max_concurrent: calls to one agent that may run at once in one AOG
 *   server (default 1: one after another). Admission (cap, spacing,
 *   step-down, start) is still one call at a time per agent.
 * - One ledger per machine: ~/.aog/usage.jsonl (or $AOG_HOME/usage.jsonl),
 *   shared by every project, each event tagged with its project. Caps are
 *   checked against the machine-wide count, because provider quotas are
 *   per account, not per project.
 * - Each call logs a "start" event and a "finish" event (timestamp, agent,
 *   tool, model, duration). Over-cap calls log one "over_budget" event.
 *   Counts are read back from the file, so caps survive restarts.
 *   "Today" is the local calendar day.
 * - A codex or gemini model step-down tier change logs one "model_switch" event
 *   (machine-wide, so six servers log it once between them, give or take a
 *   race). Calls run on a stepped-down model carry model_requested and
 *   step_down on their start event.
 */

/** Directory of the machine-wide ledger. */
export function defaultLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AOG_HOME && env.AOG_HOME.trim() ? env.AOG_HOME : join(homedir(), ".aog");
}

export type BudgetPreset = "lean" | "balanced" | "deep";

export interface BudgetConfig {
  preset?: BudgetPreset;
  max_calls_per_day?: Partial<Record<AgentId, number | null>>;
  min_interval_seconds?: Partial<Record<AgentId, number>>;
  /** Calls to one seat that may run at once in one AOG server (default 1). */
  max_concurrent?: Partial<Record<AgentId, number>>;
}

export interface ResolvedBudget {
  preset: BudgetPreset;
  caps: Record<AgentId, number | null>;
  intervals: Record<AgentId, number>;
  /** Calls to one seat that may run at once in this server (1: one after another). */
  concurrency: Record<AgentId, number>;
  /** Where each cap came from, e.g. "budget.max_calls_per_day.codex in aog.config.yaml". */
  capSources: Record<AgentId, string>;
}

/**
 * Presets set no caps (since 2026-12-14; they used to mean codex 4/10/25 and
 * gemini 2/5/12 a day). The names are still accepted so older config files
 * keep working.
 */
export const BUDGET_PRESETS: readonly BudgetPreset[] = ["lean", "balanced", "deep"];

export const DEFAULT_INTERVALS: Record<AgentId, number> = {
  claude: 0,
  codex: 10,
  gemini: 30,
};

const AGENTS: AgentId[] = ["claude", "codex", "gemini"];

/** Highest `budget.max_concurrent` value accepted; larger values are ignored. */
export const MAX_CONCURRENT = 4;

/**
 * Caps and spacing in force. `origin` names the config file the budget
 * came from (null or omitted: built-in defaults); it is used only to say
 * where each cap came from.
 */
export function resolveBudget(cfg: BudgetConfig = {}, origin: string | null = null): ResolvedBudget {
  const presetSet = Boolean(cfg.preset && BUDGET_PRESETS.includes(cfg.preset));
  const preset: BudgetPreset = presetSet ? cfg.preset! : "balanced";
  const caps: Record<AgentId, number | null> = { claude: null, codex: null, gemini: null };
  const intervals = { ...DEFAULT_INTERVALS };
  const concurrency: Record<AgentId, number> = { claude: 1, codex: 1, gemini: 1 };
  const noCap = presetSet ? `AOG default: no cap (preset ${preset} sets none since 2026-12-14)` : "AOG default: no cap";
  const capSources = { claude: noCap, codex: noCap, gemini: noCap } as Record<AgentId, string>;
  for (const a of AGENTS) {
    const cap = cfg.max_calls_per_day?.[a];
    if (cap === null || (typeof cap === "number" && cap >= 0)) {
      caps[a] = cap;
      capSources[a] = `budget.max_calls_per_day.${a}${origin ? ` in ${origin}` : ""}`;
    }
    const iv = cfg.min_interval_seconds?.[a];
    if (typeof iv === "number" && iv >= 0) intervals[a] = iv;
    const mc = cfg.max_concurrent?.[a];
    if (typeof mc === "number" && Number.isInteger(mc) && mc >= 1 && mc <= MAX_CONCURRENT) concurrency[a] = mc;
  }
  return { preset, caps, intervals, concurrency, capSources };
}

export type UsageStatus = AgentResult["status"] | "refused";

export interface UsageEvent {
  // suspended / disabled: refused by seat state before spawning; never counted.
  // model_switch: the codex or gemini step-down tier changed (not a call; never counted).
  event: "start" | "finish" | "over_budget" | "suspended" | "disabled" | "model_switch";
  call_id: string;
  ts: string; // ISO time of this event
  day: string; // local YYYY-MM-DD of the call's start
  project: string; // absolute project root
  agent: AgentId;
  binary: string;
  tool: string; // purpose: consult | research | image | task | review | …
  model: string; // start: requested ("default" when the CLI picks); finish: what ran, if reported
  effort?: string | null; // requested reasoning effort (null: the CLI's default)
  model_reported?: string | null; // finish: model the CLI reported, null if it doesn't say
  effort_reported?: string | null; // finish: effort the CLI reported, null if it doesn't say
  task_id: string;
  duration_ms: number; // 0 on start / over_budget
  waited_ms?: number; // start: spacing wait before the call
  status?: UsageStatus; // finish / over_budget / suspended / disabled
  error_kind?: string | null; // finish: provider_quota / provider_auth when the failure was a provider limit
  tokens_in?: number | null;
  tokens_out?: number | null;
  model_requested?: string | null; // start: the caller's model when a step-down replaced it
  step_down?: StepTier; // start: the tier that replaced it
  from_tier?: StepTier; // model_switch
  to_tier?: StepTier; // model_switch
  five_hour_percent?: number | null; // model_switch: as the provider reported it
  weekly_percent?: number | null; // model_switch
  until?: string | null; // model_switch: reset of the window that set the tier
  detail?: string; // model_switch: one line for people
}

export interface ModelSwitch {
  from: StepTier;
  to: StepTier;
  model: string; // the tier's model, or "requested" for normal
  five_hour_percent: number | null;
  weekly_percent: number | null;
  until: string | null;
  detail: string;
  purpose: string;
}

interface CallView {
  call_id: string;
  agent: AgentId;
  day: string;
  project: string;
  startTs: number;
  endTs: number | null;
  status: UsageStatus | null;
}

/** Fold start/finish events into one view per call (over_budget excluded). */
export function foldCalls(events: UsageEvent[]): CallView[] {
  const byId = new Map<string, CallView>();
  for (const e of events) {
    if (e.event === "start") {
      byId.set(e.call_id, {
        call_id: e.call_id,
        agent: e.agent,
        day: e.day,
        project: e.project,
        startTs: Date.parse(e.ts),
        endTs: null,
        status: null,
      });
    } else if (e.event === "finish") {
      const v = byId.get(e.call_id);
      if (v) {
        v.endTs = Date.parse(e.ts);
        v.status = e.status ?? null;
      }
    }
  }
  return [...byId.values()];
}

/** A started call counts unless AOG refused it before spawning anything. */
export function countsAgainstCap(c: Pick<CallView, "status">): boolean {
  return c.status !== "refused" && c.status !== "over_budget";
}

/** The next local midnight after `ms`. */
export function nextLocalMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export function localDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface AgentUsage {
  calls: number; // today, all projects on this machine
  this_project: number; // today, this project
  cap: number | null;
  cap_source: string;
  remaining: number | null;
  min_interval_seconds: number;
  max_concurrent: number; // in this AOG server
  running: number; // calls to this agent running in this AOG server now
  last_call: string | null;
}

export class UsageLedger {
  readonly logPath: string;
  /** Per-seat admission gate: one call at a time checks caps, waits out spacing and logs its start. */
  private gates = new Map<AgentId, Promise<unknown>>();
  /** Per-seat slots: calls running (admitted or being admitted) and calls waiting for a slot. */
  private slots = new Map<AgentId, { active: number; waiting: (() => void)[] }>();

  constructor(
    private ledgerDir: string = defaultLedgerDir(),
    private budget: ResolvedBudget = resolveBudget(),
    private clock: Clock = realClock,
    private project: string = process.cwd()
  ) {
    this.logPath = join(ledgerDir, "usage.jsonl");
    this.project = resolve(project);
  }

  setBudget(budget: ResolvedBudget): void {
    this.budget = budget;
  }

  getBudget(): ResolvedBudget {
    return this.budget;
  }

  async readEvents(): Promise<UsageEvent[]> {
    let raw: string;
    try {
      raw = await readFile(this.logPath, "utf-8");
    } catch {
      return [];
    }
    const out: UsageEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e.event === "string") out.push(e);
      } catch {
        // skip corrupt line
      }
    }
    return out;
  }

  private async append(event: UsageEvent): Promise<void> {
    await mkdir(this.ledgerDir, { recursive: true });
    await appendFile(this.logPath, JSON.stringify(event) + "\n", "utf-8");
  }

  /** Run fn under the agent's admission gate (one admission at a time per seat in this process). */
  private withGate<T>(agent: AgentId, fn: () => Promise<T>): Promise<T> {
    const prev = this.gates.get(agent) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.gates.set(agent, next.catch(() => undefined));
    return next;
  }

  /**
   * Wait for one of the seat's `concurrency` slots. Returns the release
   * function; call it exactly once. The limit is read when a slot frees, so
   * a config change applies to calls still waiting.
   */
  private async acquireSlot(agent: AgentId): Promise<() => void> {
    let s = this.slots.get(agent);
    if (!s) {
      s = { active: 0, waiting: [] };
      this.slots.set(agent, s);
    }
    const slot = s;
    const limit = () => Math.max(1, this.budget.concurrency?.[agent] ?? 1);
    if (slot.active < limit()) {
      slot.active++;
    } else {
      // The releaser counts this call in before waking it.
      await new Promise<void>((resolve) => slot.waiting.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot.active--;
      while (slot.waiting.length && slot.active < limit()) {
        slot.active++;
        slot.waiting.shift()!();
      }
    };
  }

  /** Calls running for a seat in this process (for tests and aog_usage). */
  activeCalls(agent: AgentId): number {
    return this.slots.get(agent)?.active ?? 0;
  }

  /**
   * Gate one agent call. Take one of the seat's slots (`budget.max_concurrent`,
   * default 1), then, one call at a time per seat: refuse when over the daily
   * cap, wait out the spacing interval (re-reading the ledger until no wait is
   * left), run `recheck` (seat state may have changed while this call waited)
   * and `prepare` (the model step-down, decided now that it is this call's
   * turn), log start. Then run the call outside the gate, log finish, and free
   * the slot. With one slot this is exactly the old per-seat lock.
   */
  async run(
    agent: AgentId,
    meta: {
      binary: string;
      purpose: string;
      options: SpawnOptions;
      prepare?: () => Promise<StepDownInfo | null>;
      recheck?: () => Promise<AgentResult | null>;
    },
    call: () => Promise<AgentResult>
  ): Promise<AgentResult> {
    const release = await this.acquireSlot(agent);
    try {
      const admitted = await this.withGate(agent, () => this.admit(agent, meta));
      if ("refused" in admitted) return admitted.refused;
      const { base, start, day } = admitted;

      const finish = async (status: UsageStatus, result: AgentResult | null) => {
        const end = this.clock.now();
        await this.append({
          ...base,
          event: "finish",
          ts: new Date(end).toISOString(),
          day,
          // What ran, where the CLI reports it; otherwise what was asked for.
          model: result?.ran?.model ?? base.model,
          model_reported: result?.ran?.model ?? null,
          effort_reported: result?.ran?.effort ?? null,
          duration_ms: end - start,
          status,
          error_kind: result?.limit?.kind ?? null,
          tokens_in: result?.cost.tokens_in ?? null,
          tokens_out: result?.cost.tokens_out ?? null,
        });
      };

      let result: AgentResult;
      try {
        result = await call();
      } catch (error) {
        await finish("failed", null);
        throw error;
      }
      await finish(result.notSpawned ? "refused" : result.status, result);
      return result;
    } finally {
      release();
    }
  }

  /** Re-reads of the ledger after a spacing sleep before a call goes ahead anyway. */
  private static readonly SPACING_ROUNDS = 10;

  /** The admission half of `run`, under the seat's gate. */
  private async admit(
    agent: AgentId,
    meta: {
      binary: string;
      purpose: string;
      options: SpawnOptions;
      prepare?: () => Promise<StepDownInfo | null>;
      recheck?: () => Promise<AgentResult | null>;
    }
  ): Promise<{ refused: AgentResult } | { base: Omit<UsageEvent, "event" | "ts" | "day" | "duration_ms">; start: number; day: string }> {
    const callId = randomUUID();
    const base: Pick<UsageEvent, "call_id" | "project" | "agent" | "binary" | "tool" | "model" | "effort" | "task_id" | "model_requested" | "step_down"> = {
      call_id: callId,
      project: this.project,
      agent,
      binary: meta.binary,
      tool: meta.purpose,
      model: meta.options.model ?? "default",
      effort: meta.options.effort ?? null,
      task_id: meta.options.taskId,
    };

    // Spacing: start no sooner than interval after the last call ended (or
    // started, if it has not finished: another process, or another slot).
    // Read again after each sleep: a call may have finished, or another
    // process started one, meanwhile. The cap is checked on every read.
    let waited = 0;
    for (let round = 0; ; round++) {
      const calls = foldCalls(await this.readEvents()).filter((c) => c.agent === agent && countsAgainstCap(c));
      const today = localDay(this.clock.now());
      const used = calls.filter((c) => c.day === today).length;
      const cap = this.budget.caps[agent];
      if (cap !== null && used >= cap) {
        const now = this.clock.now();
        await this.append({
          ...base,
          event: "over_budget",
          ts: new Date(now).toISOString(),
          day: today,
          duration_ms: 0,
          status: "over_budget",
        });
        const thisProject = calls.filter((c) => c.day === today && c.project === this.project).length;
        return {
          refused: overBudgetResult(agent, meta.options, {
            used,
            cap,
            thisProject,
            capSource: this.budget.capSources?.[agent] ?? `preset ${this.budget.preset}`,
            now,
          }),
        };
      }
      const intervalMs = this.budget.intervals[agent] * 1000;
      const lastEnd = calls.reduce((m, c) => Math.max(m, c.endTs ?? c.startTs), 0);
      const wait = intervalMs > 0 && lastEnd > 0 ? lastEnd + intervalMs - this.clock.now() : 0;
      if (wait <= 0 || round >= UsageLedger.SPACING_ROUNDS) break;
      await this.clock.sleep(wait);
      waited += wait;
    }

    const refused = meta.recheck ? await meta.recheck().catch(() => null) : null;
    if (refused) return { refused };

    const step = meta.prepare ? await meta.prepare().catch(() => null) : null;
    if (step) Object.assign(base, { model: step.model, model_requested: step.requested_model, step_down: step.tier });

    const start = this.clock.now();
    const day = localDay(start);
    await this.append({ ...base, event: "start", ts: new Date(start).toISOString(), day, duration_ms: 0, waited_ms: waited });
    return { base, start, day };
  }

  /** The last model_switch logged for an agent on this machine, or null. */
  async lastSwitch(agent: AgentId): Promise<UsageEvent | null> {
    const events = await this.readEvents();
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].event === "model_switch" && events[i].agent === agent) return events[i];
    }
    return null;
  }

  /** Log a step-down tier change. Not a call; never counts against a cap. */
  async logSwitch(agent: AgentId, binary: string, s: ModelSwitch): Promise<void> {
    const now = this.clock.now();
    await this.append({
      event: "model_switch",
      call_id: randomUUID(),
      ts: new Date(now).toISOString(),
      day: localDay(now),
      project: this.project,
      agent,
      binary,
      tool: s.purpose,
      model: s.model,
      task_id: "model_switch",
      duration_ms: 0,
      from_tier: s.from,
      to_tier: s.to,
      five_hour_percent: s.five_hour_percent,
      weekly_percent: s.weekly_percent,
      until: s.until,
      detail: s.detail,
    });
  }

  /** Log a call refused by seat state (suspended or disabled). Never counts against a cap. */
  async logRefusal(
    agent: AgentId,
    meta: { binary: string; purpose: string; options: SpawnOptions },
    kind: "suspended" | "disabled"
  ): Promise<void> {
    const now = this.clock.now();
    await this.append({
      event: kind,
      call_id: randomUUID(),
      ts: new Date(now).toISOString(),
      day: localDay(now),
      project: this.project,
      agent,
      binary: meta.binary,
      tool: meta.purpose,
      model: meta.options.model ?? "default",
      effort: meta.options.effort ?? null,
      task_id: meta.options.taskId,
      duration_ms: 0,
      status: kind,
    }).catch(() => {});
  }

  async summary(): Promise<{
    day: string;
    preset: BudgetPreset;
    agents: Record<AgentId, AgentUsage>;
    log_path: string;
  }> {
    const calls = foldCalls(await this.readEvents()).filter(countsAgainstCap);
    const day = localDay(this.clock.now());
    const agents = {} as Record<AgentId, AgentUsage>;
    for (const a of AGENTS) {
      const mine = calls.filter((c) => c.agent === a);
      const todays = mine.filter((c) => c.day === day);
      const cap = this.budget.caps[a];
      const last = mine.reduce((m, c) => Math.max(m, c.endTs ?? c.startTs), 0);
      agents[a] = {
        calls: todays.length,
        this_project: todays.filter((c) => c.project === this.project).length,
        cap,
        cap_source: this.budget.capSources?.[a] ?? `preset ${this.budget.preset}`,
        remaining: cap === null ? null : Math.max(0, cap - todays.length),
        min_interval_seconds: this.budget.intervals[a],
        max_concurrent: this.budget.concurrency?.[a] ?? 1,
        running: this.activeCalls(a),
        last_call: last ? new Date(last).toISOString() : null,
      };
    }
    return { day, preset: this.budget.preset, agents, log_path: this.logPath };
  }
}

export function overBudgetResult(
  agent: AgentId,
  options: SpawnOptions,
  b: { used: number; cap: number; thisProject: number; capSource: string; now: number }
): AgentResult {
  const reset = nextLocalMidnight(b.now);
  const inMinutes = Math.max(1, Math.ceil((reset - b.now) / 60_000));
  const budget: OverBudgetInfo = {
    agent,
    pool: "machine-wide daily cap (all projects on this machine)",
    used: b.used,
    this_project: b.thisProject,
    cap: b.cap,
    cap_source: b.capSource,
    resets_at: new Date(reset).toISOString(),
    resets_in_minutes: inMinutes,
  };
  // Most important first: callers may show only the start of this line.
  const result =
    `over budget: ${agent} daily cap reached, ${b.used}/${b.cap} calls today ` +
    `(cap from ${b.capSource}; machine-wide pool, ${b.thisProject} from this project). ` +
    `Not called; resets at local midnight (in ${formatMinutes(inMinutes)}). ` +
    `To allow more today, raise budget.max_calls_per_day.${agent} in aog.config.yaml (read on the next call).`;
  return {
    taskId: options.taskId,
    agent,
    model: options.model ?? "default",
    status: "over_budget",
    duration_ms: 0,
    result,
    cost: { usd: null, tokens_in: null, tokens_out: null },
    changes: null,
    tests: null,
    session: { id: options.taskId, resumable: false },
    notSpawned: true,
    budget,
  };
}

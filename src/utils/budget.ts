import { appendFile, mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentId, AgentResult, SpawnOptions } from "../agents/types.js";

/**
 * Per-agent call budget and spacing.
 *
 * - max_calls_per_day: daily cap per agent (null = uncapped). A call over
 *   the cap is not made; the caller gets an "over_budget" result.
 * - min_interval_seconds: calls to one agent run one at a time, and each
 *   starts at least this long after the previous one ended.
 * - One ledger per machine: ~/.aog/usage.jsonl (or $AOG_HOME/usage.jsonl),
 *   shared by every project, each event tagged with its project. Caps are
 *   checked against the machine-wide count, because provider quotas are
 *   per account, not per project.
 * - Each call logs a "start" event and a "finish" event (timestamp, agent,
 *   tool, model, duration). Over-cap calls log one "over_budget" event.
 *   Counts are read back from the file, so caps survive restarts.
 *   "Today" is the local calendar day.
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
}

export interface ResolvedBudget {
  preset: BudgetPreset;
  caps: Record<AgentId, number | null>;
  intervals: Record<AgentId, number>;
}

// Starting guesses; tune after real use. Claude carries the load: uncapped.
export const BUDGET_PRESETS: Record<BudgetPreset, Record<AgentId, number | null>> = {
  lean: { claude: null, codex: 4, gemini: 2 },
  balanced: { claude: null, codex: 10, gemini: 5 },
  deep: { claude: null, codex: 25, gemini: 12 },
};

export const DEFAULT_INTERVALS: Record<AgentId, number> = {
  claude: 0,
  codex: 10,
  gemini: 30,
};

const AGENTS: AgentId[] = ["claude", "codex", "gemini"];

export function resolveBudget(cfg: BudgetConfig = {}): ResolvedBudget {
  const preset: BudgetPreset = cfg.preset && cfg.preset in BUDGET_PRESETS ? cfg.preset : "balanced";
  const caps = { ...BUDGET_PRESETS[preset] };
  const intervals = { ...DEFAULT_INTERVALS };
  for (const a of AGENTS) {
    const cap = cfg.max_calls_per_day?.[a];
    if (cap === null || (typeof cap === "number" && cap >= 0)) caps[a] = cap;
    const iv = cfg.min_interval_seconds?.[a];
    if (typeof iv === "number" && iv >= 0) intervals[a] = iv;
  }
  return { preset, caps, intervals };
}

export type UsageStatus = AgentResult["status"] | "refused";

export interface UsageEvent {
  event: "start" | "finish" | "over_budget";
  call_id: string;
  ts: string; // ISO time of this event
  day: string; // local YYYY-MM-DD of the call's start
  project: string; // absolute project root
  agent: AgentId;
  binary: string;
  tool: string; // purpose: consult | research | image | task | review | …
  model: string; // "default" when the CLI picks
  task_id: string;
  duration_ms: number; // 0 on start / over_budget
  waited_ms?: number; // start: spacing wait before the call
  status?: UsageStatus; // finish / over_budget
  tokens_in?: number | null;
  tokens_out?: number | null;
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
  remaining: number | null;
  min_interval_seconds: number;
  last_call: string | null;
}

export class UsageLedger {
  readonly logPath: string;
  private locks = new Map<AgentId, Promise<unknown>>();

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

  /** Run fn under the agent's lock (same-agent calls in this process never overlap). */
  private withLock<T>(agent: AgentId, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(agent) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(agent, next.catch(() => undefined));
    return next;
  }

  /**
   * Gate one agent call: refuse when over the daily cap, otherwise wait
   * out the spacing interval, log start, run, log finish.
   */
  run(
    agent: AgentId,
    meta: { binary: string; purpose: string; options: SpawnOptions },
    call: () => Promise<AgentResult>
  ): Promise<AgentResult> {
    return this.withLock(agent, async () => {
      const calls = foldCalls(await this.readEvents()).filter((c) => c.agent === agent && countsAgainstCap(c));
      const today = localDay(this.clock.now());
      const used = calls.filter((c) => c.day === today).length;
      const cap = this.budget.caps[agent];
      const callId = randomUUID();
      const base = {
        call_id: callId,
        project: this.project,
        agent,
        binary: meta.binary,
        tool: meta.purpose,
        model: meta.options.model ?? "default",
        task_id: meta.options.taskId,
      };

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
        return overBudgetResult(agent, meta.options, used, cap, this.budget.preset);
      }

      // Spacing: start no sooner than interval after the last call ended
      // (or started, if it has not finished — e.g. another process).
      let waited = 0;
      const intervalMs = this.budget.intervals[agent] * 1000;
      const lastEnd = calls.reduce((m, c) => Math.max(m, c.endTs ?? c.startTs), 0);
      if (intervalMs > 0 && lastEnd > 0) {
        const wait = lastEnd + intervalMs - this.clock.now();
        if (wait > 0) {
          await this.clock.sleep(wait);
          waited = wait;
        }
      }

      const start = this.clock.now();
      const day = localDay(start);
      await this.append({ ...base, event: "start", ts: new Date(start).toISOString(), day, duration_ms: 0, waited_ms: waited });

      const finish = async (status: UsageStatus, result: AgentResult | null) => {
        const end = this.clock.now();
        await this.append({
          ...base,
          event: "finish",
          ts: new Date(end).toISOString(),
          day,
          duration_ms: end - start,
          status,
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
    });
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
        remaining: cap === null ? null : Math.max(0, cap - todays.length),
        min_interval_seconds: this.budget.intervals[a],
        last_call: last ? new Date(last).toISOString() : null,
      };
    }
    return { day, preset: this.budget.preset, agents, log_path: this.logPath };
  }
}

export function overBudgetResult(
  agent: AgentId,
  options: SpawnOptions,
  used: number,
  cap: number,
  preset: BudgetPreset
): AgentResult {
  return {
    taskId: options.taskId,
    agent,
    model: options.model ?? "default",
    status: "over_budget",
    duration_ms: 0,
    result:
      `over budget: ${agent} has used ${used}/${cap} calls today (preset ${preset}). ` +
      `Not called. Resets at local midnight; raise budget.max_calls_per_day.${agent} in aog.config.yaml to allow more.`,
    cost: { usd: null, tokens_in: null, tokens_out: null },
    changes: null,
    tests: null,
    session: { id: options.taskId, resumable: false },
    notSpawned: true,
  };
}

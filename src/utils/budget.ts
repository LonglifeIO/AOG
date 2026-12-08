import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentId, AgentResult, SpawnOptions } from "../agents/types.js";

/**
 * Per-agent call budget and spacing.
 *
 * - max_calls_per_day: daily cap per agent (null = uncapped). A call over
 *   the cap is not made; the caller gets an "over_budget" result.
 * - min_interval_seconds: calls to one agent run one at a time, and each
 *   starts at least this long after the previous one ended.
 * - Every call (and every refusal) is appended to .aog/usage.jsonl.
 *   Counts are read back from that file, so caps survive restarts.
 *   "Today" is the local calendar day.
 */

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

export interface UsageEntry {
  ts: string; // ISO start time
  ts_end: string; // ISO end time
  day: string; // local YYYY-MM-DD
  agent: AgentId;
  binary: string;
  purpose: string;
  task_id: string;
  status: UsageStatus;
  duration_ms: number;
  waited_ms: number;
  tokens_in: number | null;
  tokens_out: number | null;
}

/** Entries that consumed (or may have consumed) provider quota. */
export function countsAgainstCap(e: Pick<UsageEntry, "status">): boolean {
  return e.status !== "over_budget" && e.status !== "refused";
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
  calls: number;
  cap: number | null;
  remaining: number | null;
  min_interval_seconds: number;
  last_call: string | null;
}

export class UsageLedger {
  readonly logPath: string;
  private locks = new Map<AgentId, Promise<unknown>>();

  constructor(
    private stateDir: string,
    private budget: ResolvedBudget = resolveBudget(),
    private clock: Clock = realClock
  ) {
    this.logPath = join(stateDir, "usage.jsonl");
  }

  setBudget(budget: ResolvedBudget): void {
    this.budget = budget;
  }

  getBudget(): ResolvedBudget {
    return this.budget;
  }

  async readEntries(): Promise<UsageEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.logPath, "utf-8");
    } catch {
      return [];
    }
    const out: UsageEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip corrupt line
      }
    }
    return out;
  }

  private async append(entry: UsageEntry): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    await appendFile(this.logPath, JSON.stringify(entry) + "\n", "utf-8");
  }

  /** Run fn under the agent's lock (same-agent calls never overlap). */
  private withLock<T>(agent: AgentId, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(agent) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(agent, next.catch(() => undefined));
    return next;
  }

  /**
   * Gate one agent call: refuse when over the daily cap, otherwise wait
   * out the spacing interval, run, and log.
   */
  run(
    agent: AgentId,
    meta: { binary: string; purpose: string; options: SpawnOptions },
    call: () => Promise<AgentResult>
  ): Promise<AgentResult> {
    return this.withLock(agent, async () => {
      const entries = await this.readEntries();
      const today = localDay(this.clock.now());
      const mine = entries.filter((e) => e.agent === agent);
      const used = mine.filter((e) => e.day === today && countsAgainstCap(e)).length;
      const cap = this.budget.caps[agent];

      if (cap !== null && used >= cap) {
        const now = this.clock.now();
        const result = overBudgetResult(agent, meta.options, used, cap, this.budget.preset);
        await this.append({
          ts: new Date(now).toISOString(),
          ts_end: new Date(now).toISOString(),
          day: today,
          agent,
          binary: meta.binary,
          purpose: meta.purpose,
          task_id: meta.options.taskId,
          status: "over_budget",
          duration_ms: 0,
          waited_ms: 0,
          tokens_in: null,
          tokens_out: null,
        });
        return result;
      }

      // Spacing: start no sooner than interval after the last real call ended.
      let waited = 0;
      const intervalMs = this.budget.intervals[agent] * 1000;
      const last = [...mine].reverse().find(countsAgainstCap);
      if (intervalMs > 0 && last) {
        const wait = Date.parse(last.ts_end) + intervalMs - this.clock.now();
        if (wait > 0) {
          await this.clock.sleep(wait);
          waited = wait;
        }
      }

      const start = this.clock.now();
      let result: AgentResult;
      try {
        result = await call();
      } catch (error) {
        const end = this.clock.now();
        await this.append({
          ts: new Date(start).toISOString(),
          ts_end: new Date(end).toISOString(),
          day: localDay(start),
          agent,
          binary: meta.binary,
          purpose: meta.purpose,
          task_id: meta.options.taskId,
          status: "failed",
          duration_ms: end - start,
          waited_ms: waited,
          tokens_in: null,
          tokens_out: null,
        });
        throw error;
      }
      const end = this.clock.now();
      await this.append({
        ts: new Date(start).toISOString(),
        ts_end: new Date(end).toISOString(),
        day: localDay(start),
        agent,
        binary: meta.binary,
        purpose: meta.purpose,
        task_id: meta.options.taskId,
        status: result.notSpawned ? "refused" : result.status,
        duration_ms: end - start,
        waited_ms: waited,
        tokens_in: result.cost.tokens_in,
        tokens_out: result.cost.tokens_out,
      });
      return result;
    });
  }

  async summary(): Promise<{ day: string; preset: BudgetPreset; agents: Record<AgentId, AgentUsage>; log_path: string }> {
    const entries = await this.readEntries();
    const day = localDay(this.clock.now());
    const agents = {} as Record<AgentId, AgentUsage>;
    for (const a of AGENTS) {
      const mine = entries.filter((e) => e.agent === a && countsAgainstCap(e));
      const calls = mine.filter((e) => e.day === day).length;
      const cap = this.budget.caps[a];
      agents[a] = {
        calls,
        cap,
        remaining: cap === null ? null : Math.max(0, cap - calls),
        min_interval_seconds: this.budget.intervals[a],
        last_call: mine.length ? mine[mine.length - 1].ts_end : null,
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

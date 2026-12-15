/**
 * Parallel jobs (2026-12-15): more than one call per seat at once
 * (`budget.max_concurrent`, default 1) and background image / research jobs
 * collected with aog_status.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, AgentResult, AgentSpawner, SpawnOptions } from "../agents/types.js";

// Session records live in memory here (the real store writes under the cwd).
const store = vi.hoisted(() => ({ records: new Map<string, Record<string, unknown>>(), failNext: 0 }));
vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn(async (id: string, data: Record<string, unknown>) => {
    if (store.failNext > 0) {
      store.failNext--;
      throw new Error("disk full");
    }
    store.records.set(id, JSON.parse(JSON.stringify(data)));
  }),
  loadSession: vi.fn(async (id: string) => store.records.get(id) ?? null),
}));

import { UsageLedger, resolveBudget, type Clock, type UsageEvent } from "../utils/budget.js";
import { AgentManager } from "../agents/manager.js";
import {
  startJob,
  withOutputClaim,
  jobStatus,
  waitForJob,
  settleAllJobs,
  outputKey,
  SERVER_ID,
  LOST_AFTER_MS,
  type JobRecord,
} from "../tools/background.js";
import { handleStatus } from "../tools/status.js";
import { handleCancel } from "../tools/cancel.js";

const T0 = Date.parse("2026-12-15T12:00:00");

function fakeClock(start = T0): Clock & { t: number } {
  const c = { t: start, now: () => c.t, sleep: async (ms: number) => { c.t += ms; } };
  return c;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let pending promise callbacks and file I/O run until `cond` holds. */
async function until(cond: () => boolean, tries = 500): Promise<void> {
  for (let i = 0; i < tries && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  if (!cond()) throw new Error("condition never held");
}

function ok(agent: AgentId = "codex", extra: Partial<AgentResult> = {}): AgentResult {
  return {
    taskId: "t", agent, model: "default", status: "completed", duration_ms: 1, result: "ok",
    cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
    session: { id: "t", resumable: false }, ...extra,
  };
}

const opts: SpawnOptions = { prompt: "p", cwd: ".", taskId: "t" };
const meta = { binary: "codex", purpose: "consult", options: opts };

let dir: string;
const origHome = process.env.AOG_HOME;
const events = (): UsageEvent[] =>
  existsSync(join(dir, "usage.jsonl"))
    ? readFileSync(join(dir, "usage.jsonl"), "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const starts = () => events().filter((e) => e.event === "start").map((e) => Date.parse(e.ts));
const finishes = () => events().filter((e) => e.event === "finish").map((e) => Date.parse(e.ts));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aog-parallel-"));
  process.env.AOG_HOME = dir;
  store.records.clear();
  store.failNext = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await settleAllJobs();
  vi.restoreAllMocks();
  if (origHome === undefined) delete process.env.AOG_HOME;
  else process.env.AOG_HOME = origHome;
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
describe("budget.max_concurrent", () => {
  it("defaults to 1 per seat; accepts whole numbers 1-4 and ignores the rest", () => {
    expect(resolveBudget().concurrency).toEqual({ claude: 1, codex: 1, gemini: 1 });
    const b = resolveBudget({ max_concurrent: { codex: 2, gemini: 0, claude: 1.5 } });
    expect(b.concurrency).toEqual({ claude: 1, codex: 2, gemini: 1 });
    expect(resolveBudget({ max_concurrent: { codex: 5 } }).concurrency.codex).toBe(1);
  });

  it("1 (the default): a second call waits for the first to end, then the spacing, as before", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget(), clock, dir);
    const a = deferred<AgentResult>();
    let aStarted = false;
    let bStarted = false;
    const pa = ledger.run("codex", meta, () => ((aStarted = true), a.promise));
    await until(() => aStarted);
    const pb = ledger.run("codex", meta, async () => ((bStarted = true), ok()));
    await new Promise((r) => setTimeout(r, 20));
    expect(bStarted).toBe(false);
    clock.t += 3_000;
    a.resolve(ok());
    await Promise.all([pa, pb]);
    const [sa, sb] = starts();
    const [fa] = finishes();
    expect(fa - sa).toBe(3_000);
    expect(sb - fa).toBe(10_000); // codex spacing after the first call ended
  });

  it("2: a second codex call starts 10 s after the first started, while the first still runs", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ max_concurrent: { codex: 2 } }), clock, dir);
    const a = deferred<AgentResult>();
    let aStarted = false;
    const pa = ledger.run("codex", meta, () => ((aStarted = true), a.promise));
    await until(() => aStarted);
    expect(ledger.activeCalls("codex")).toBe(1);
    const rb = await ledger.run("codex", meta, async () => ok());
    expect(rb.status).toBe("completed");
    const [sa, sb] = starts();
    expect(sb - sa).toBe(10_000);
    expect(finishes()).toHaveLength(1); // only B has finished; A is still running
    a.resolve(ok());
    await pa;
    expect(ledger.activeCalls("codex")).toBe(0);
  });

  it("a call that finishes during the spacing sleep is counted from its end (the ledger is read again)", async () => {
    const a = deferred<AgentResult>();
    let pa: Promise<AgentResult> | null = null;
    const clock = fakeClock();
    let first = true;
    clock.sleep = async (ms: number) => {
      if (first) {
        // A ends 5 s into B's 10 s wait.
        first = false;
        clock.t += 5_000;
        a.resolve(ok());
        await pa;
        clock.t += ms - 5_000;
      } else {
        clock.t += ms;
      }
    };
    const ledger = new UsageLedger(dir, resolveBudget({ max_concurrent: { codex: 2 } }), clock, dir);
    let aStarted = false;
    pa = ledger.run("codex", meta, () => ((aStarted = true), a.promise));
    await until(() => aStarted);
    await ledger.run("codex", meta, async () => ok());
    const [sa, sb] = starts();
    const [fa] = finishes();
    expect(fa - sa).toBe(5_000);
    expect(sb - fa).toBe(10_000); // not 5 s, as a single read would give
  });

  it("frees the slot when the call throws, when it is over the cap, and when it is refused at admission", async () => {
    const ledger = new UsageLedger(
      dir,
      resolveBudget({ max_calls_per_day: { codex: 2 }, min_interval_seconds: { codex: 0 } }),
      fakeClock(),
      dir
    );
    await expect(ledger.run("codex", meta, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    const refused = ok("codex", { status: "suspended", notSpawned: true, result: "suspended" });
    let called = false;
    const r = await ledger.run("codex", { ...meta, recheck: async () => refused }, async () => ((called = true), ok()));
    expect(r).toBe(refused);
    expect(called).toBe(false);
    expect((await ledger.run("codex", meta, async () => ok())).status).toBe("completed");
    expect((await ledger.run("codex", meta, async () => ok())).status).toBe("over_budget");
    expect((await ledger.run("codex", meta, async () => ok())).status).toBe("over_budget");
    expect(ledger.activeCalls("codex")).toBe(0);
    expect(starts()).toHaveLength(2); // the throw and the one completed call; no start for refusals
  });

  it("counts a call still running against the cap: two at once at cap - 1 admit one", async () => {
    const ledger = new UsageLedger(
      dir,
      resolveBudget({ max_concurrent: { codex: 2 }, max_calls_per_day: { codex: 1 }, min_interval_seconds: { codex: 0 } }),
      fakeClock(),
      dir
    );
    const a = deferred<AgentResult>();
    let aStarted = false;
    const pa = ledger.run("codex", meta, () => ((aStarted = true), a.promise));
    await until(() => aStarted);
    let bCalled = false;
    const rb = await ledger.run("codex", meta, async () => ((bCalled = true), ok()));
    expect(rb.status).toBe("over_budget");
    expect(bCalled).toBe(false);
    a.resolve(ok());
    expect((await pa).status).toBe("completed");
  });
});

// ---------------------------------------------------------------------------
class ScriptedSpawner implements AgentSpawner {
  calls: SpawnOptions[] = [];
  queue: (() => Promise<Partial<AgentResult>>)[] = [];
  constructor(readonly name: AgentId) {}
  async isAvailable() { return true; }
  async getVersion() { return "fake"; }
  async kill() {}
  async spawn(o: SpawnOptions): Promise<AgentResult> {
    this.calls.push(o);
    const next = this.queue.shift();
    return { ...ok(this.name), taskId: o.taskId, ...(next ? await next() : {}) };
  }
}

describe("seat state at admission", () => {
  it("a call waiting for the slot while the running call hits the provider limit is refused, not sent", async () => {
    const root = mkdtempSync(join(tmpdir(), "aog-parallel-proj-"));
    writeFileSync(join(root, "aog.config.yaml"), "budget:\n  min_interval_seconds:\n    codex: 0\n");
    try {
      const clock = fakeClock();
      const m = new AgentManager(root, { clock, home: dir });
      const codex = new ScriptedSpawner("codex");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = m as any;
      internals.spawners.set("codex", codex);
      internals.available.add("codex");
      await m.refreshConfig();

      const gate = deferred<void>();
      codex.queue.push(async () => {
        await gate.promise;
        return {
          status: "failed",
          result: "codex failed: You've hit your usage limit.",
          limit: { kind: "provider_quota", resets_at: new Date(T0 + 60 * 60_000).toISOString(), reset_source: "provider", detail: "usage limit" },
        };
      });
      const call = () => m.spawn("codex", { prompt: "q", cwd: ".", taskId: "t", purpose: "consult", timeout: 60_000 });
      const pa = call();
      await until(() => codex.calls.length === 1);
      const pb = call();
      await new Promise((r) => setTimeout(r, 20));
      gate.resolve();
      const [ra, rb] = await Promise.all([pa, pb]);
      expect(ra.status).toBe("failed");
      expect(rb.status).toBe("suspended");
      expect(rb.notSpawned).toBe(true);
      expect(codex.calls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
describe("background jobs", () => {
  const out = (p: string) => ({ shown: p, key: outputKey(p, dir) });

  it("writes a running record before it returns, then the same result the call returns", async () => {
    const done = deferred<Record<string, unknown>>();
    const result = { tool: "aog_image", taskId: "abc", status: "completed", path: "a.png", bytes: 3 };
    const started = await startJob("aog_image", out("a.png"), () => done.promise);
    expect(started).toMatchObject({ tool: "aog_image", status: "started", out_path: "a.png" });
    const id = started.task_id as string;
    expect(store.records.get(id)).toMatchObject({ mode: "background", status: "running", server_id: SERVER_ID, result: null });
    expect((await handleStatus({ task_id: id })).sessions).toEqual([expect.objectContaining({ status: "running" })]);

    done.resolve(result);
    const view = await handleStatus({ task_id: id, wait_seconds: 5 });
    expect(view.sessions).toEqual([expect.objectContaining({ taskId: id, status: "completed", result })]);
    expect(store.records.get(id)).toMatchObject({ status: "completed", result, error: null });
  });

  it("a job that throws, rejects, or returns a failure ends as failed; nothing escapes", async () => {
    const a = await startJob("aog_image", null, () => { throw new Error("sync boom"); });
    const b = await startJob("aog_research", null, async () => { throw new Error("async boom"); });
    const c = await startJob("aog_image", null, async () => ({ status: "failed", error: "no image found" }));
    await settleAllJobs();
    expect(store.records.get(a.task_id as string)).toMatchObject({ status: "failed", error: "sync boom" });
    expect(store.records.get(b.task_id as string)).toMatchObject({ status: "failed", error: "async boom" });
    expect(store.records.get(c.task_id as string)).toMatchObject({ status: "failed", error: "no image found", result: { status: "failed" } });
  });

  it("does not start when its record can't be written; a failed final write is only logged", async () => {
    store.failNext = 1;
    let ran = false;
    const r = await startJob("aog_image", out("b.png"), async () => ((ran = true), { status: "completed" }));
    expect(r).toMatchObject({ status: "failed" });
    expect(String(r.error)).toMatch(/not started: disk full/);
    expect(ran).toBe(false);

    const log = vi.fn();
    const done = deferred<Record<string, unknown>>();
    const s = await startJob("aog_image", out("b.png"), () => done.promise, { log }); // path free again
    expect(s.status).toBe("started");
    store.failNext = 1;
    done.resolve({ status: "completed" });
    await settleAllJobs();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/could not write its record \(disk full\)/));
  });

  it("one job per output path: a second background or foreground call to it is refused until the first ends", async () => {
    const done = deferred<Record<string, unknown>>();
    const first = await startJob("aog_image", out("c.png"), () => done.promise);
    expect(first.status).toBe("started");
    const second = await startJob("aog_image", out("./c.png"), async () => ({ status: "completed" }));
    expect(second).toMatchObject({ status: "failed" });
    expect(String(second.error)).toMatch(/c\.png is being written by another AOG job/);
    let fgRan = false;
    const fg = await withOutputClaim("aog_image", out(join(dir, "c.png")), async () => ((fgRan = true), {}));
    expect(fg.status).toBe("failed");
    expect(fgRan).toBe(false);

    done.reject(new Error("failed run"));
    await settleAllJobs();
    expect((await startJob("aog_image", out("c.png"), async () => ({ status: "completed" }))).status).toBe("started");
  });

  it("heartbeats while running, and a late heartbeat never overwrites the final record", async () => {
    let t = T0;
    const done = deferred<Record<string, unknown>>();
    const s = await startJob("aog_research", null, () => done.promise, { now: () => t, heartbeatMs: 5 });
    const id = s.task_id as string;
    t += 60_000;
    await until(() => store.records.get(id)?.heartbeat_at === new Date(T0 + 60_000).toISOString());
    done.resolve({ status: "completed" });
    await settleAllJobs();
    await new Promise((r) => setTimeout(r, 30));
    expect(store.records.get(id)).toMatchObject({ status: "completed" });
  });

  it("aog_cancel says it can't stop a background job, and leaves it running", async () => {
    const done = deferred<Record<string, unknown>>();
    const s = await startJob("aog_image", null, () => done.promise);
    const killAll = vi.fn();
    const r = await handleCancel({ task_id: s.task_id as string }, { killAll } as never, { remove: vi.fn() } as never);
    expect(r).toMatchObject({ status: "not_cancelled" });
    expect(killAll).not.toHaveBeenCalled();
    expect(store.records.get(s.task_id as string)).toMatchObject({ status: "running" });
    done.resolve({ status: "completed" });
  });

  it("reads as lost when its server is gone: another server's stale heartbeat, or not running in this server", () => {
    const rec = (over: Partial<JobRecord>): JobRecord => ({
      mode: "background", tool: "aog_image", task_id: "bg-x", status: "running", server_id: "other",
      started_at: new Date(T0).toISOString(), heartbeat_at: new Date(T0).toISOString(),
      finished_at: null, out_path: null, result: null, error: null, ...over,
    });
    expect(jobStatus(rec({}), T0 + LOST_AFTER_MS)).toBe("running");
    expect(jobStatus(rec({}), T0 + LOST_AFTER_MS + 1)).toBe("lost");
    expect(jobStatus(rec({ server_id: SERVER_ID }), T0)).toBe("lost");
    expect(jobStatus(rec({ status: "completed" }), T0 + 10 * LOST_AFTER_MS)).toBe("completed");
  });

  it("a wait returns 'running' when the time runs out, and stops at once when the request is cancelled", async () => {
    const done = deferred<Record<string, unknown>>();
    const s = await startJob("aog_image", null, () => done.promise);
    const id = s.task_id as string;
    const t1 = Date.now();
    expect((await waitForJob(id, 0.1, undefined, 20))?.status).toBe("running");
    expect(Date.now() - t1).toBeGreaterThanOrEqual(90);

    const ac = new AbortController();
    const t2 = Date.now();
    const waiting = waitForJob(id, 60, ac.signal);
    setTimeout(() => ac.abort(), 10);
    expect((await waiting)?.status).toBe("running");
    expect(Date.now() - t2).toBeLessThan(1_000);

    const t3 = Date.now();
    const finishing = waitForJob(id, 60);
    setTimeout(() => done.resolve({ status: "completed" }), 10);
    expect((await finishing)?.status).toBe("completed");
    expect(Date.now() - t3).toBeLessThan(1_000);
  });
});

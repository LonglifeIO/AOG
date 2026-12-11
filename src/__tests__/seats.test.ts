/**
 * Seat state: manual disables (never cleared by AOG) and provider
 * suspension with automatic recovery, shared by every AOG server on the
 * machine through $AOG_HOME/seats.json.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentId, AgentResult, AgentSpawner, SpawnOptions } from "../agents/types.js";

vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { AgentManager } from "../agents/manager.js";
import { parseRolloutRateLimits, codexLimitResets } from "../agents/codex.js";
import { classifyLimitText } from "../utils/limits.js";
import { handleUsage } from "../tools/usage.js";
import { SeatStore } from "../utils/seats.js";
import { handleResearch } from "../tools/research.js";
import type { Clock } from "../utils/budget.js";
import { _resetNoticesForTests } from "../utils/notices.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures", name), "utf-8");

const MIN = 60_000;
const T0 = new Date(2026, 11, 10, 10, 0).getTime();

function fakeClock(start = T0): Clock & { t: number } {
  const c = { t: start, now: () => c.t, sleep: async (ms: number) => { c.t += ms; } };
  return c;
}

type Outcome = Partial<AgentResult> | (() => Promise<Partial<AgentResult>>);

/** Spawner whose results are queued per call; records every call. */
class ScriptedSpawner implements AgentSpawner {
  calls: SpawnOptions[] = [];
  queue: Outcome[] = [];
  constructor(readonly name: AgentId) {}
  async isAvailable() { return true; }
  async getVersion() { return "fake"; }
  async kill() {}
  async spawn(o: SpawnOptions): Promise<AgentResult> {
    this.calls.push(o);
    const next = this.queue.shift() ?? {};
    const extra = typeof next === "function" ? await next() : next;
    return {
      taskId: o.taskId, agent: this.name, model: "default", status: "completed", duration_ms: 1, result: "ok",
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: o.taskId, resumable: false }, ...extra,
    };
  }
}

const NO_SPACING = "budget:\n  min_interval_seconds:\n    codex: 0\n    gemini: 0\n    claude: 0\n";

let home: string;
let dirs: string[] = [];
const origHome = process.env.AOG_HOME;

function project(yaml = NO_SPACING): string {
  const d = mkdtempSync(join(tmpdir(), "aog-seat-proj-"));
  writeFileSync(join(d, "aog.config.yaml"), yaml);
  dirs.push(d);
  return d;
}

async function server(root: string, clock: Clock) {
  const m = new AgentManager(root, { clock, home });
  const fakes = { claude: new ScriptedSpawner("claude"), codex: new ScriptedSpawner("codex"), gemini: new ScriptedSpawner("gemini") };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = m as any;
  for (const [id, f] of Object.entries(fakes)) {
    internals.spawners.set(id, f);
    internals.available.add(id);
  }
  // No live `agy usage`: tests that need the free check set their own.
  m.geminiQuota = async () => null;
  await m.refreshConfig();
  return { m, fakes };
}

const call = (m: AgentManager, agent: AgentId, extra: Partial<SpawnOptions> = {}) =>
  m.spawn(agent, { prompt: "q", cwd: ".", taskId: "t", purpose: "consult", timeout: 60_000, ...extra });

const quotaHit = (resetsAt: number | null): Partial<AgentResult> => ({
  status: "failed",
  result: "codex failed: You've hit your usage limit.",
  limit: { kind: "provider_quota", resets_at: resetsAt ? new Date(resetsAt).toISOString() : null, reset_source: resetsAt ? "provider" : null, detail: "usage limit" },
});

const seatsFile = () => JSON.parse(readFileSync(join(home, "seats.json"), "utf-8"));
const ledger = () =>
  existsSync(join(home, "usage.jsonl"))
    ? readFileSync(join(home, "usage.jsonl"), "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aog-seat-home-"));
  process.env.AOG_HOME = home;
  _resetNoticesForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  if (origHome === undefined) delete process.env.AOG_HOME;
  else process.env.AOG_HOME = origHome;
  for (const d of [home, ...dirs]) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

// ---------------------------------------------------------------------------
describe("manual disables: set by a person in a config file, never cleared by AOG", () => {
  it("project config agents.<id>.enabled: false refuses the seat; nothing spawns or counts", async () => {
    const { m, fakes } = await server(project(NO_SPACING + "agents:\n  codex:\n    enabled: false\n"), fakeClock());
    const r = await call(m, "codex");
    expect(r.status).toBe("disabled");
    expect(r.seat).toMatchObject({ state: "disabled", scope: "project" });
    expect(r.result).toMatch(/codex is disabled.*agents\.codex\.enabled: false/);
    expect(fakes.codex.calls).toHaveLength(0);
    expect(ledger().map((e) => e.event)).toEqual(["disabled"]);
    expect((await m.ledger.summary()).agents.codex.calls).toBe(0);
  });

  it("a machine-wide disable in $AOG_HOME/config.yaml applies to every project", async () => {
    writeFileSync(join(home, "config.yaml"), "agents:\n  gemini:\n    enabled: false\n");
    const a = await server(project(), fakeClock());
    const b = await server(project(), fakeClock());
    expect((await call(a.m, "gemini")).seat).toMatchObject({ state: "disabled", scope: "machine" });
    expect((await call(b.m, "gemini")).status).toBe("disabled");
    expect((await call(b.m, "codex")).status).toBe("completed");
  });

  it.each(["false", "no", "off", "\"false\"", "Off", "NO"])("enabled: %s disables the seat (project and machine files)", async (v) => {
    const { m } = await server(project(NO_SPACING + `agents:\n  codex:\n    enabled: ${v}\n`), fakeClock());
    expect((await call(m, "codex")).status).toBe("disabled");
    writeFileSync(join(home, "config.yaml"), `agents:\n  claude:\n    enabled: ${v}\n`);
    expect((await call(m, "claude")).status).toBe("disabled");
  });

  it("enabled: true / yes keeps the seat open", async () => {
    const { m } = await server(project(NO_SPACING + "agents:\n  codex:\n    enabled: yes\n"), fakeClock());
    expect((await call(m, "codex")).status).toBe("completed");
  });

  it("a disable is checked before suspension and caps", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.codex.queue.push(quotaHit(T0 + 60 * MIN));
    await call(m, "codex");
    writeFileSync(join(home, "config.yaml"), "agents:\n  codex:\n    enabled: false\n");
    expect((await call(m, "codex")).status).toBe("disabled");
  });

  it("no automatic path touches a disable: a full suspend → recover cycle leaves it in force", async () => {
    const disable = "agents:\n  codex:\n    enabled: false   # off by hand\n";
    writeFileSync(join(home, "config.yaml"), disable);
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.gemini.queue.push(quotaHit(T0 + 30 * MIN));
    await call(m, "gemini");
    clock.t += 31 * MIN;
    expect((await call(m, "gemini")).status).toBe("completed"); // probe recovers
    expect(readFileSync(join(home, "config.yaml"), "utf-8")).toBe(disable);
    expect(JSON.stringify(seatsFile())).not.toMatch(/disabled|enabled/);
    expect((await call(m, "codex")).status).toBe("disabled");
  });
});

// ---------------------------------------------------------------------------
describe("suspension: set from a provider-limit failure, shared machine-wide", () => {
  it("refuses before the reset, with nothing spawned and nothing counted", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.codex.queue.push(quotaHit(T0 + 90 * MIN));
    const first = await call(m, "codex");
    expect(first.status).toBe("failed");
    expect(seatsFile().agents.codex.suspended).toMatchObject({
      reason: "provider_quota",
      reset_source: "provider",
      resets_at: new Date(T0 + 90 * MIN).toISOString(),
    });

    clock.t += 30 * MIN;
    const r = await call(m, "codex");
    expect(r.status).toBe("suspended");
    expect(r.notSpawned).toBe(true);
    expect(r.seat).toMatchObject({ state: "suspended", reason: "provider_quota", recovery: "waiting for reset" });
    expect(r.result).toMatch(/codex is suspended: provider usage limit.*resets .*in 1h 0m/);
    expect(fakes.codex.calls).toHaveLength(1);
    expect((await m.ledger.summary()).agents.codex.calls).toBe(1); // only the call that ran
    expect(ledger().map((e) => e.event)).toEqual(["start", "finish", "suspended"]);
    expect(ledger()[1].error_kind).toBe("provider_quota");
  });

  it("another AOG server on the machine sees the same suspension", async () => {
    const clock = fakeClock();
    const a = await server(project(), clock);
    const b = await server(project(), clock);
    a.fakes.codex.queue.push(quotaHit(T0 + 90 * MIN));
    await call(a.m, "codex");
    expect((await call(b.m, "codex")).status).toBe("suspended");
    expect(b.fakes.codex.calls).toHaveLength(0);
  });

  it("with no reset time from the provider, a 60-minute cooldown applies (claude: error text only)", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.claude.queue.push({ status: "failed", result: "API Error: 429 rate limit exceeded" });
    await call(m, "claude");
    expect(seatsFile().agents.claude.suspended).toMatchObject({
      reason: "provider_quota",
      reset_source: "cooldown",
      cooldown_minutes: 60,
      resets_at: new Date(T0 + 60 * MIN).toISOString(),
    });
  });

  it("seats.cooldown_minutes in the config sets the cooldown", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(NO_SPACING + "seats:\n  cooldown_minutes: 15\n  max_cooldown_minutes: 20\n"), clock);
    fakes.claude.queue.push({ status: "failed", result: "API Error: 429 rate limit exceeded" });
    await call(m, "claude");
    expect(seatsFile().agents.claude.suspended).toMatchObject({ cooldown_minutes: 15, resets_at: new Date(T0 + 15 * MIN).toISOString() });
    clock.t += 16 * MIN;
    fakes.claude.queue.push({ status: "failed", result: "API Error: 429 rate limit exceeded" });
    await call(m, "claude");
    expect(seatsFile().agents.claude.suspended.cooldown_minutes).toBe(20); // 30, capped at the max
  });

  it("ordinary failures and timeouts do not suspend", async () => {
    const { m, fakes } = await server(project(), fakeClock());
    fakes.codex.queue.push({ status: "failed", result: "codex failed: exit code 1" }, { status: "timeout", result: "Agent timed out" });
    await call(m, "codex");
    await call(m, "codex");
    expect(existsSync(join(home, "seats.json")) ? seatsFile().agents.codex?.suspended ?? null : null).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("recovery: one probe after the reset, leased machine-wide", () => {
  it("only one server probes; the others wait; a successful probe clears the suspension", async () => {
    const clock = fakeClock();
    const a = await server(project(), clock);
    const b = await server(project(), clock);
    a.fakes.codex.queue.push(quotaHit(T0 + 30 * MIN));
    await call(a.m, "codex");
    clock.t += 31 * MIN;

    let release!: () => void;
    a.fakes.codex.queue.push(() => new Promise((r) => { release = () => r({}); }));
    const probe = call(a.m, "codex");
    await vi.waitFor(() => expect(a.fakes.codex.calls).toHaveLength(2));
    expect(seatsFile().agents.codex.probe).toMatchObject({ pid: process.pid, project: expect.any(String) });

    const other = await call(b.m, "codex");
    expect(other.status).toBe("suspended");
    expect(other.seat?.recovery).toBe("probing elsewhere");
    expect(b.fakes.codex.calls).toHaveLength(0);

    release();
    expect((await probe).status).toBe("completed");
    expect(seatsFile().agents.codex.suspended).toBeNull();
    expect(seatsFile().agents.codex.probe).toBeNull();
    expect((await call(b.m, "codex")).status).toBe("completed");
  });

  it("a probe that hits the limit again re-suspends with a doubled cooldown (60 → 120 → 240 min)", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.codex.queue.push(quotaHit(null));
    await call(m, "codex");
    expect(seatsFile().agents.codex.suspended.cooldown_minutes).toBe(60);
    clock.t += 61 * MIN;
    fakes.codex.queue.push(quotaHit(null));
    await call(m, "codex");
    expect(seatsFile().agents.codex.suspended).toMatchObject({ cooldown_minutes: 120, strikes: 1, resets_at: new Date(clock.t + 120 * MIN).toISOString() });
    clock.t += 121 * MIN;
    fakes.codex.queue.push(quotaHit(null));
    await call(m, "codex");
    expect(seatsFile().agents.codex.suspended.cooldown_minutes).toBe(240);
    expect(fakes.codex.calls).toHaveLength(3); // never retried within a call
  });

  it("a probe that fails for another reason releases the lease; the next call probes again", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.codex.queue.push(quotaHit(T0 + 30 * MIN));
    await call(m, "codex");
    clock.t += 31 * MIN;
    fakes.codex.queue.push({ status: "timeout", result: "Agent timed out" });
    expect((await call(m, "codex")).status).toBe("timeout");
    expect(seatsFile().agents.codex.suspended).not.toBeNull();
    expect(seatsFile().agents.codex.probe).toBeNull();
    expect((await call(m, "codex")).status).toBe("completed");
    expect(seatsFile().agents.codex.suspended).toBeNull();
  });

  it("an expired lease (holder crashed) lets another server probe", async () => {
    const clock = fakeClock();
    const a = await server(project(), clock);
    const b = await server(project(), clock);
    a.fakes.codex.queue.push(quotaHit(T0 + 30 * MIN));
    await call(a.m, "codex");
    clock.t += 31 * MIN;
    const s = seatsFile();
    s.agents.codex.probe = { call_id: "dead", pid: 999999, project: "/gone", taken_at: new Date(clock.t).toISOString(), expires_at: new Date(clock.t + 5 * MIN).toISOString() };
    writeFileSync(join(home, "seats.json"), JSON.stringify(s));
    expect((await call(b.m, "codex")).seat?.recovery).toBe("probing elsewhere");
    clock.t += 6 * MIN;
    expect((await call(b.m, "codex")).status).toBe("completed");
  });

  it("gemini: after the reset, a free agy usage check clears or extends without a probe", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    fakes.gemini.queue.push(quotaHit(T0 + 30 * MIN));
    await call(m, "gemini");
    clock.t += 31 * MIN;

    const later = new Date(clock.t + 45 * MIN).toISOString();
    m.geminiQuota = async () => ({ ok: true, gemini: [], exhausted: { id: "g", window: "daily", remaining_fraction: 0, reset_time: later } });
    const r = await call(m, "gemini");
    expect(r.status).toBe("suspended");
    expect(fakes.gemini.calls).toHaveLength(1);
    expect(seatsFile().agents.gemini.suspended).toMatchObject({ resets_at: later, reset_source: "provider" });
    expect(seatsFile().agents.gemini.last_check_result).toMatch(/still exhausted/);

    clock.t += 46 * MIN;
    m.geminiQuota = async () => ({ ok: true, gemini: [], exhausted: null });
    expect((await call(m, "gemini")).status).toBe("completed");
    expect(seatsFile().agents.gemini.suspended).toBeNull();
    expect(seatsFile().agents.gemini.last_check_result).toMatch(/capacity/);
  });

  it("a success from a call that started before the suspension does not clear it", async () => {
    const clock = fakeClock();
    const a = await server(project(), clock);
    const b = await server(project(), clock);
    let release!: () => void;
    a.fakes.codex.queue.push(() => new Promise((r) => { release = () => r({}); }));
    const inflight = call(a.m, "codex");
    await vi.waitFor(() => expect(a.fakes.codex.calls).toHaveLength(1));
    clock.t += 1 * MIN;
    b.fakes.codex.queue.push(quotaHit(T0 + 90 * MIN));
    await call(b.m, "codex");
    release();
    expect((await inflight).status).toBe("completed");
    expect(seatsFile().agents.codex.suspended).not.toBeNull();
  });

  it("an unreadable seats.json fails open (it holds no manual state) and is reported", async () => {
    writeFileSync(join(home, "seats.json"), "{ not json");
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    expect((await call(m, "codex")).status).toBe("completed");
    const u = await handleUsage(m);
    expect(String((u.seats as { error: string | null }).error)).toMatch(/seats\.json.*unreadable/);
    fakes.codex.queue.push(quotaHit(T0 + 30 * MIN));
    await call(m, "codex");
    expect(seatsFile().agents.codex.suspended).not.toBeNull();
    expect(readdirSync(home).some((n) => n.startsWith("seats.json.corrupt-"))).toBe(true);
  });

  it("a probe whose lease was taken over does not clear the new holder's lease", async () => {
    const store = new SeatStore(home);
    const base = { reason: "provider_quota" as const, detail: "x", providerReset: null, baseCooldownMinutes: 60, maxCooldownMinutes: 1440 };
    await store.suspend("codex", { ...base, probe: false, callId: "first" }, T0);
    const lease = (id: string, t: number) => ({ call_id: id, pid: 1, project: "p", taken_at: new Date(t).toISOString(), expires_at: new Date(t + 5 * MIN).toISOString() });
    expect(await store.takeLease("codex", lease("A", T0 + 61 * MIN), T0 + 61 * MIN)).toBe("taken");
    expect(await store.takeLease("codex", lease("B", T0 + 67 * MIN), T0 + 67 * MIN)).toBe("taken"); // A's lease expired
    await store.suspend("codex", { ...base, probe: true, callId: "A" }, T0 + 68 * MIN); // A's late result
    expect((await store.record("codex")).probe?.call_id).toBe("B");
  });

  it("the lock is released only by its holder", async () => {
    const store = new SeatStore(home);
    await store.update(() => writeFileSync(join(home, "seats.lock"), "someone else's lock"));
    expect(readFileSync(join(home, "seats.lock"), "utf-8")).toBe("someone else's lock");
  });

  it("a malformed record is dropped and reported, never read as NaN", async () => {
    writeFileSync(join(home, "seats.json"), JSON.stringify({ version: 1, agents: { codex: { suspended: { reason: "provider_quota", since: "x" }, probe: null } } }));
    const { m } = await server(project(), fakeClock());
    expect((await call(m, "codex")).status).toBe("completed");
    const u = await handleUsage(m);
    expect(String((u.seats as { error: string | null }).error)).toMatch(/invalid record for codex/);
    expect((u.summary as string[]).join("\n")).not.toMatch(/NaN/);
  });

  it("gemini on a cooldown waits it out, even if agy usage shows capacity (it did when the call failed)", async () => {
    const clock = fakeClock();
    const { m, fakes } = await server(project(), clock);
    let checks = 0;
    m.geminiQuota = async () => { checks++; return { ok: true, gemini: [], exhausted: null }; };
    fakes.gemini.queue.push({ status: "failed", result: "429 Too Many Requests" });
    await call(m, "gemini");
    expect(seatsFile().agents.gemini.suspended).toMatchObject({ reset_source: "cooldown", cooldown_minutes: 60 });
    expect((await call(m, "gemini")).status).toBe("suspended");
    clock.t += 30 * MIN;
    expect((await call(m, "gemini")).status).toBe("suspended");
    expect(fakes.gemini.calls).toHaveLength(1);
    checks = 0;
    clock.t += 31 * MIN;
    expect((await call(m, "gemini")).status).toBe("completed"); // after the cooldown: free check, then the call
    expect(checks).toBe(1);
  });

  it("a stale lock left by a crashed process is broken", async () => {
    writeFileSync(join(home, "seats.lock"), "99999");
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(home, "seats.lock"), old, old);
    const { m, fakes } = await server(project(), fakeClock());
    fakes.codex.queue.push(quotaHit(T0 + 30 * MIN));
    await call(m, "codex");
    expect(seatsFile().agents.codex.suspended).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("detection", () => {
  it("reads rate_limits from a codex rollout (live, trimmed: the 5 h window at 100%)", () => {
    const rl = parseRolloutRateLimits(fixture("codex-rollout-limits.jsonl"));
    expect(rl).toMatchObject({
      primary: { used_percent: 100, window_minutes: 300, resets_at: new Date(1796918176 * 1000).toISOString() },
      secondary: { used_percent: 28, window_minutes: 10080 },
      plan_type: "plus",
      reached: null,
    });
    expect(codexLimitResets(rl!)).toBe(new Date(1796918176 * 1000).toISOString());
    expect(codexLimitResets({ ...rl!, primary: { ...rl!.primary!, used_percent: 40 } })).toBeNull();
  });

  it("classifies provider limit text", () => {
    expect(classifyLimitText("You've hit your usage limit. Try again later.")).toBe("provider_quota");
    expect(classifyLimitText("429 Too Many Requests")).toBe("provider_quota");
    expect(classifyLimitText("Please log in: not logged in")).toBe("provider_auth");
    expect(classifyLimitText("exit code 1")).toBeNull();
    expect(classifyLimitText("RESOURCE_EXHAUSTED: You have reached your quota for Gemini Models.")).toBe("provider_quota");
    expect(classifyLimitText("5-hour limit reached ∙ resets 3pm")).toBe("provider_quota");
    expect(classifyLimitText("Weekly limit reached")).toBe("provider_quota");
  });

  it("only the error line counts: model output and generic limits never suspend a seat", () => {
    expect(classifyLimitText("claude failed: error_during_execution\nI added a 429 handler and a rate limit check.")).toBeNull();
    expect(classifyLimitText("codex failed: context length limit exceeded")).toBeNull();
    expect(classifyLimitText("Test failed at line 401: expected 2")).toBeNull();
    expect(classifyLimitText("\n  codex failed: You've hit your usage limit.\nmore")).toBe("provider_quota");
  });

  it("a completed answer that talks about rate limits is never classified", async () => {
    const { m, fakes } = await server(project(), fakeClock());
    fakes.codex.queue.push({ status: "completed", result: "Add a rate limit and handle 429 quota errors." });
    await call(m, "codex");
    expect(existsSync(join(home, "seats.json"))).toBe(false);
  });

  it("research's free agy preflight records the suspension it finds", async () => {
    const clock = fakeClock();
    const root = project();
    const { m, fakes } = await server(root, clock);
    const reset = new Date(T0 + 120 * MIN).toISOString();
    m.geminiQuota = async () => ({ ok: true, gemini: [], exhausted: { id: "g", window: "daily", remaining_fraction: 0, reset_time: reset } });
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const r = await handleResearch({ question: "what?" }, m, {} as never);
      expect(r.status).toBe("failed");
    } finally {
      process.chdir(cwd);
    }
    expect(fakes.gemini.calls).toHaveLength(0);
    expect(seatsFile().agents.gemini.suspended).toMatchObject({ resets_at: reset, reset_source: "provider" });
  });
});

// ---------------------------------------------------------------------------
describe("aog_usage: seat state and provider limits", () => {
  it("shows each seat's state and the newest codex rollout's limit windows with their age", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "aog-seat-codex-"));
    dirs.push(codexHome);
    const origCodex = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const clock = fakeClock(Date.parse("2026-12-10T14:45:00.000Z"));
      const d = new Date(clock.t);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dayDir = join(codexHome, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
      mkdirSync(dayDir, { recursive: true });
      const f = join(dayDir, "rollout-x-01a25fa0-1111-7000-8000-000000000001.jsonl");
      writeFileSync(f, fixture("codex-rollout-limits.jsonl"));
      const ten = new Date(clock.t - 10 * MIN);
      utimesSync(f, ten, ten);

      writeFileSync(join(home, "config.yaml"), "agents:\n  gemini:\n    enabled: false\n");
      const { m, fakes } = await server(project(), clock);
      fakes.codex.queue.push(quotaHit(clock.t + 59 * MIN));
      await call(m, "codex");

      const u = await handleUsage(m);
      const seats = u.seats as { path: string; agents: Record<string, Record<string, unknown>> };
      expect(seats.path).toBe(join(home, "seats.json"));
      expect(seats.agents.claude).toMatchObject({ state: "ok" });
      expect(seats.agents.gemini).toMatchObject({ state: "disabled", scope: "machine" });
      expect(seats.agents.codex).toMatchObject({ state: "suspended", reason: "provider_quota", reset_source: "provider", recovery: "waiting for reset" });

      const limits = u.provider_limits as { codex: { primary: { used_percent: number }; age_minutes: number; source: string } };
      expect(limits.codex.primary.used_percent).toBe(100);
      expect(limits.codex.age_minutes).toBe(10);
      expect(limits.codex.source).toMatch(/newest codex rollout/);
      const text = (u.summary as string[]).join("\n");
      expect(text).toMatch(/codex seat: suspended \(provider_quota\).*resets/);
      expect(text).toMatch(/gemini seat: disabled \(machine/);
      expect(text).toMatch(/codex limits \(newest rollout, 10 min old\): 5 h window 100% used/);
    } finally {
      if (origCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = origCodex;
    }
  });
});

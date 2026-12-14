/**
 * Codex model step-down (2026-12-14): no daily caps; near the plan's 5-hour or
 * weekly limit, codex runs a lower-usage model, and goes back after the
 * window resets. Windows are injected (never the real ~/.codex).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, AgentResult, AgentSpawner, SpawnOptions } from "../agents/types.js";

vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { AgentManager, type CodexLimitsReader } from "../agents/manager.js";
import { latestCodexRateLimits, type CodexRateLimits } from "../agents/codex.js";
import { handleUsage } from "../tools/usage.js";
import { handleConsult } from "../tools/consult.js";
import { handleResearch } from "../tools/research.js";
import { DEFAULT_GEMINI_STEP_DOWN, DEFAULT_STEP_DOWN, codexWindows, geminiRank, readTier, resolveStepDown, tierModel } from "../utils/stepdown.js";
import { agyQuotaLimits, type AgyQuota } from "../agents/agy.js";
import type { Clock } from "../utils/budget.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 14, 15, 0).getTime();
const ASTRA = "gpt-6.3-astra";
const SOL = DEFAULT_STEP_DOWN.five_hour_model;
const LUNA = DEFAULT_STEP_DOWN.weekly_model;

function fakeClock(start = T0): Clock & { t: number } {
  const c = { t: start, now: () => c.t, sleep: async (ms: number) => { c.t += ms; } };
  return c;
}

/** Codex limits as the rollout gives them: 5-hour primary, weekly secondary. */
function limits(fiveHour: number, weekly: number, at = T0): CodexRateLimits {
  return {
    primary: { used_percent: fiveHour, window_minutes: 300, resets_at: new Date(at + 2 * HOUR).toISOString() },
    secondary: { used_percent: weekly, window_minutes: 10080, resets_at: new Date(at + 3 * 24 * HOUR).toISOString() },
    plan_type: "plus",
    reached: null,
  };
}

class FakeSpawner implements AgentSpawner {
  calls: SpawnOptions[] = [];
  constructor(readonly name: AgentId) {}
  async isAvailable() { return true; }
  async getVersion() { return "fake"; }
  async kill() {}
  async spawn(o: SpawnOptions): Promise<AgentResult> {
    this.calls.push(o);
    return {
      taskId: o.taskId, agent: this.name, model: o.model ?? "default", status: "completed", duration_ms: 1, result: "ok",
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: o.taskId, resumable: false },
    };
  }
}

let home: string;
let dirs: string[] = [];
const origHome = process.env.AOG_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aog-step-home-"));
  dirs = [home];
  process.env.AOG_HOME = home;
});
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  if (origHome === undefined) delete process.env.AOG_HOME;
  else process.env.AOG_HOME = origHome;
});

function project(yaml = "budget:\n  min_interval_seconds:\n    codex: 0\n"): string {
  const d = mkdtempSync(join(tmpdir(), "aog-step-proj-"));
  writeFileSync(join(d, "aog.config.yaml"), yaml);
  dirs.push(d);
  return d;
}

/** A manager with fake spawners; `reading` is what codex's rollouts say. */
async function server(root: string, clock: Clock, reading: { current: CodexRateLimits | null }, reader?: CodexLimitsReader) {
  const m = new AgentManager(root, {
    clock,
    home,
    codexLimits: reader ?? (async (now) => (reading.current ? { limits: reading.current, file_mtime: now - MIN } : null)),
  });
  const codex = new FakeSpawner("codex");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = m as any;
  internals.spawners.set("codex", codex);
  internals.available.add("codex");
  m.geminiQuota = async () => null;
  await m.refreshConfig();
  return { m, codex };
}

const consult = (m: AgentManager, extra: Partial<SpawnOptions> = {}) =>
  m.spawn("codex", { prompt: "q", cwd: ".", taskId: "t", purpose: "consult", model: ASTRA, ...extra });

const ledger = () =>
  existsSync(join(home, "usage.jsonl"))
    ? readFileSync(join(home, "usage.jsonl"), "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const switches = () => ledger().filter((e) => e.event === "model_switch");

// ---------------------------------------------------------------------------
describe("tier from the plan's windows", () => {
  it("below 90% on both windows: normal", () => {
    expect(readTier(limits(89, 89), T0, 90).tier).toBe("normal");
  });

  it("5-hour at 90% or more: five_hour, until the 5-hour reset", () => {
    const r = readTier(limits(90, 10), T0, 90);
    expect(r.tier).toBe("five_hour");
    expect(r.until).toBe(new Date(T0 + 2 * HOUR).toISOString());
  });

  it("weekly at 90% or more: weekly, until the weekly reset, and it wins over 5-hour", () => {
    expect(readTier(limits(10, 95), T0, 90)).toMatchObject({ tier: "weekly", until: new Date(T0 + 72 * HOUR).toISOString() });
    expect(readTier(limits(99, 95), T0, 90).tier).toBe("weekly");
  });

  it("a window whose reset has passed counts as 0%, with no new reading", () => {
    const after5h = T0 + 2 * HOUR + 1;
    expect(readTier(limits(99, 10), after5h, 90).tier).toBe("normal");
    // Weekly reset passed but the 5-hour one has not: five_hour, not weekly.
    const l = limits(95, 99);
    l.secondary!.resets_at = new Date(T0 - MIN).toISOString();
    expect(readTier(l, T0, 90).tier).toBe("five_hour");
  });

  it("no reading: normal (fail open)", () => {
    expect(readTier(null, T0, 90).tier).toBe("normal");
  });

  it("windows are told apart by length, not position", () => {
    const l = limits(95, 10);
    const swapped: CodexRateLimits = { ...l, primary: l.secondary, secondary: l.primary };
    expect(codexWindows(swapped).five_hour?.used_percent).toBe(95);
    expect(readTier(swapped, T0, 90).tier).toBe("five_hour");
  });
});

describe("model for a tier", () => {
  it("normal keeps the requested model (or the CLI default)", () => {
    expect(tierModel("normal", ASTRA, DEFAULT_STEP_DOWN)).toBe(ASTRA);
    expect(tierModel("normal", undefined, DEFAULT_STEP_DOWN)).toBeUndefined();
  });

  it("five_hour → the 5-hour model; weekly → the weekly model", () => {
    expect(tierModel("five_hour", ASTRA, DEFAULT_STEP_DOWN)).toBe(SOL);
    expect(tierModel("five_hour", undefined, DEFAULT_STEP_DOWN)).toBe(SOL);
    expect(tierModel("weekly", ASTRA, DEFAULT_STEP_DOWN)).toBe(LUNA);
    expect(tierModel("weekly", SOL, DEFAULT_STEP_DOWN)).toBe(LUNA);
  });

  it("never moves a call up: a caller already on the weekly model keeps it at the 5-hour tier", () => {
    expect(tierModel("five_hour", LUNA, DEFAULT_STEP_DOWN)).toBe(LUNA);
  });
});

describe("config: agents.codex.step_down", () => {
  it("defaults: on, 90% of each window, sol then luna", () => {
    expect(resolveStepDown(undefined)).toEqual({ enabled: true, five_hour_percent: 90, weekly_percent: 90, five_hour_model: SOL, weekly_model: LUNA });
  });

  it("thresholds: threshold_percent sets both; five_hour_percent / weekly_percent set one each and win", () => {
    expect(resolveStepDown({ threshold_percent: 80 })).toMatchObject({ five_hour_percent: 80, weekly_percent: 80 });
    expect(resolveStepDown({ weekly_percent: 75 })).toMatchObject({ five_hour_percent: 90, weekly_percent: 75 });
    expect(resolveStepDown({ threshold_percent: 80, five_hour_percent: 95 })).toMatchObject({ five_hour_percent: 95, weekly_percent: 80 });
    expect(readTier(limits(85, 10), T0, { five_hour_percent: 80, weekly_percent: 95 }).tier).toBe("five_hour");
    expect(readTier(limits(10, 85), T0, { five_hour_percent: 80, weekly_percent: 95 }).tier).toBe("normal");
  });

  it("false, or enabled: no/off/false, turns it off", () => {
    expect(resolveStepDown(false).enabled).toBe(false);
    expect(resolveStepDown({ enabled: "no" }).enabled).toBe(false);
    expect(resolveStepDown({ enabled: false }).enabled).toBe(false);
  });

  it("custom threshold and models; bad values keep the defaults with a warning", () => {
    expect(resolveStepDown({ threshold_percent: 80, five_hour_model: "gpt-6.1-terra" })).toMatchObject({ five_hour_percent: 80, weekly_percent: 80, five_hour_model: "gpt-6.1-terra", weekly_model: LUNA });
    const w: string[] = [];
    expect(resolveStepDown({ threshold_percent: 150, weekly_model: "rm -rf /" }, w)).toMatchObject({ five_hour_percent: 90, weekly_percent: 90, weekly_model: LUNA });
    expect(w).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
describe("AgentManager.spawn: step-down in use", () => {
  it("5-hour at 92%: runs sol instead of the requested astra, says why, logs the switch once", async () => {
    const clock = fakeClock();
    const reading = { current: limits(92, 10) };
    const { m, codex } = await server(project(), clock, reading);

    const r = await consult(m);
    expect(codex.calls[0].model).toBe(SOL);
    expect(r.requested?.model).toBe(ASTRA);
    expect(r.stepDown).toMatchObject({ tier: "five_hour", requested_model: ASTRA, model: SOL, five_hour_percent: 92, weekly_percent: 10 });
    expect(r.warnings?.[0]).toMatch(/^codex ran gpt-6\.2-sol instead of gpt-6\.3-astra: the Codex plan's 5-hour window is 92% used \(step-down at 90%\); back to gpt-6\.3-astra after .* local/);

    const start = ledger().find((e) => e.event === "start");
    expect(start).toMatchObject({ model: SOL, model_requested: ASTRA, step_down: "five_hour" });
    expect(switches()).toHaveLength(1);
    expect(switches()[0]).toMatchObject({ from_tier: "normal", to_tier: "five_hour", model: SOL, five_hour_percent: 92, weekly_percent: 10 });

    // Same tier on the next call: no second switch line.
    await consult(m);
    expect(codex.calls[1].model).toBe(SOL);
    expect(switches()).toHaveLength(1);
  });

  it("goes back to the requested model once the 5-hour window resets, and logs the revert", async () => {
    const clock = fakeClock();
    const reading = { current: limits(95, 10) };
    const { m, codex } = await server(project(), clock, reading);
    await consult(m);
    expect(codex.calls[0].model).toBe(SOL);

    clock.t = T0 + 2 * HOUR + MIN; // past the 5-hour reset; same (stale) reading
    const r = await consult(m);
    expect(codex.calls[1].model).toBe(ASTRA);
    expect(r.stepDown).toBeUndefined();
    expect(r.warnings ?? []).toEqual([]);
    expect(switches().map((e) => `${e.from_tier}→${e.to_tier}`)).toEqual(["normal→five_hour", "five_hour→normal"]);
    expect(switches()[1].detail).toMatch(/^codex back to the requested model/);
  });

  it("weekly at 95%: runs luna (lower still), until the weekly reset", async () => {
    const clock = fakeClock();
    const reading = { current: limits(40, 95) };
    const { m, codex } = await server(project(), clock, reading);
    const r = await consult(m);
    expect(codex.calls[0].model).toBe(LUNA);
    expect(r.stepDown?.tier).toBe("weekly");
    expect(r.stepDown?.until).toBe(new Date(T0 + 72 * HOUR).toISOString());

    // 5-hour climbs too: weekly still wins; tier unchanged, so no new switch.
    reading.current = limits(97, 96);
    await consult(m);
    expect(codex.calls[1].model).toBe(LUNA);
    expect(switches().map((e) => e.to_tier)).toEqual(["weekly"]);
  });

  it("a call with no model of its own steps down too", async () => {
    const { m, codex } = await server(project(), fakeClock(), { current: limits(91, 0) });
    const r = await consult(m, { model: undefined });
    expect(codex.calls[0].model).toBe(SOL);
    expect(r.stepDown?.requested_model).toBeNull();
  });

  it("below both thresholds: the requested model runs untouched, nothing logged", async () => {
    const { m, codex } = await server(project(), fakeClock(), { current: limits(48, 10) });
    const r = await consult(m);
    expect(codex.calls[0].model).toBe(ASTRA);
    expect(r.stepDown).toBeUndefined();
    expect(switches()).toEqual([]);
  });

  it("no reading, or a reader that throws: the requested model runs", async () => {
    const a = await server(project(), fakeClock(), { current: null });
    await consult(a.m);
    expect(a.codex.calls[0].model).toBe(ASTRA);
    const b = await server(project(), fakeClock(), { current: null }, async () => {
      throw new Error("disk gone");
    });
    await consult(b.m);
    expect(b.codex.calls[0].model).toBe(ASTRA);
  });

  it("images keep their model (the switch is still logged)", async () => {
    const { m, codex } = await server(project(), fakeClock(), { current: limits(99, 99) });
    const r = await consult(m, { purpose: "image", model: undefined });
    expect(codex.calls[0].model).toBeUndefined();
    expect(r.stepDown).toBeUndefined();
    expect(switches()).toHaveLength(1);
  });

  it("step_down: false in the config turns it off", async () => {
    const root = project("agents:\n  codex:\n    step_down: false\nbudget:\n  min_interval_seconds:\n    codex: 0\n");
    const { m, codex } = await server(root, fakeClock(), { current: limits(99, 99) });
    await consult(m);
    expect(codex.calls[0].model).toBe(ASTRA);
    expect(switches()).toEqual([]);
  });

  it("custom thresholds and models from the config (per window)", async () => {
    const root = project("agents:\n  codex:\n    step_down:\n      weekly_percent: 70\nbudget:\n  min_interval_seconds:\n    codex: 0\n");
    const { m, codex } = await server(root, fakeClock(), { current: limits(85, 72) });
    const r = await consult(m);
    expect(codex.calls[0].model).toBe(LUNA);
    expect(r.warnings?.[0]).toMatch(/weekly window is 72% used \(step-down at 70%\)/);
  });

  it("custom threshold and models from the config", async () => {
    const root = project("agents:\n  codex:\n    step_down:\n      threshold_percent: 50\n      five_hour_model: gpt-6.1-terra\nbudget:\n  min_interval_seconds:\n    codex: 0\n");
    const { m, codex } = await server(root, fakeClock(), { current: limits(55, 10) });
    await consult(m);
    expect(codex.calls[0].model).toBe("gpt-6.1-terra");
  });

  it("a hand-disabled seat is still refused first: no call, no switch, nothing re-enabled", async () => {
    const root = project("agents:\n  codex:\n    enabled: false\n");
    const { m, codex } = await server(root, fakeClock(), { current: limits(99, 99) });
    const r = await consult(m);
    expect(r.status).toBe("disabled");
    expect(codex.calls).toHaveLength(0);
    expect(switches()).toEqual([]);
    expect(readFileSync(join(root, "aog.config.yaml"), "utf-8")).toMatch(/enabled: false/);
  });

  it("machine-wide: a second AOG server sees the switch the first one logged and does not log it again", async () => {
    const clock = fakeClock();
    const reading = { current: limits(93, 10) };
    const a = await server(project(), clock, reading);
    const b = await server(project(), clock, reading);
    await consult(a.m);
    await consult(b.m);
    expect(b.codex.calls[0].model).toBe(SOL);
    expect(switches()).toHaveLength(1);
  });

  it("a queued call picks its model when its turn comes, not when it was queued", async () => {
    const reading = { current: limits(89, 10) };
    const { m, codex } = await server(project(), fakeClock(), reading);
    const realSpawn = codex.spawn.bind(codex);
    // The first call runs long and pushes the 5-hour window over 90%.
    codex.spawn = async (o) => {
      const r = await realSpawn(o);
      if (codex.calls.length === 1) reading.current = limits(95, 10);
      return r;
    };
    const results = await Promise.all([consult(m, { taskId: "a" }), consult(m, { taskId: "b" })]);
    // Whichever call gets the lock first runs astra; the one queued behind it reads 95% and runs sol.
    expect(codex.calls.map((c) => c.model)).toEqual([ASTRA, SOL]);
    const second = results.find((r) => r.taskId === codex.calls[1].taskId)!;
    const first = results.find((r) => r.taskId === codex.calls[0].taskId)!;
    expect(first.stepDown).toBeUndefined();
    expect(second.stepDown?.model).toBe(SOL);
    const starts = ledger().filter((e) => e.event === "start");
    expect(starts.map((e) => e.model)).toEqual([ASTRA, SOL]);
    expect(starts[1]).toMatchObject({ model_requested: ASTRA, step_down: "five_hour" });
  });

  it("no daily cap: a 40th codex call in a day still runs", async () => {
    const { m, codex } = await server(project(), fakeClock(), { current: limits(10, 10) });
    for (let i = 0; i < 40; i++) expect((await consult(m)).status).toBe("completed");
    expect(codex.calls).toHaveLength(40);
  });
});

describe("what the caller sees", () => {
  it("aog_consult returns the step-down reason in warnings", async () => {
    const root = project();
    const { m } = await server(root, fakeClock(), { current: limits(92, 10) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleConsult({ question: "q", model: ASTRA }, m as any, undefined, root);
    expect(r.status).toBe("completed");
    // The fake reports nothing about what ran; the label must still name the model AOG asked for.
    expect(r.model).toBe("gpt-6.2-sol (step-down from gpt-6.3-astra; not reported by codex)");
    expect((r.warnings as string[])[0]).toMatch(/^codex ran gpt-6\.2-sol instead of gpt-6\.3-astra/);
  });

  it("aog_usage shows the tier, the windows, the ladder and the last switch", async () => {
    const clock = fakeClock();
    const { m } = await server(project(), clock, { current: limits(92, 10) });
    let text = ((await handleUsage(m)).summary as string[]).join("\n");
    expect(text).toMatch(/codex step-down: gpt-6\.2-sol until .* local \(5-hour window 92% used, weekly 10% used; 5-hour ≥90% → gpt-6\.2-sol, weekly ≥90% → gpt-6-luna\)/);
    expect(text).not.toMatch(/last model switch/); // aog_usage reads, it does not log

    await consult(m);
    text = ((await handleUsage(m)).summary as string[]).join("\n");
    expect(text).toMatch(/codex last model switch .*: codex steps down to gpt-6\.2-sol/);
    expect(text).toMatch(/codex: 1 calls today, uncapped/);
  });

  it("aog_usage below the thresholds says calls run the requested model", async () => {
    const { m } = await server(project(), fakeClock(), { current: limits(48, 10) });
    const u = await handleUsage(m);
    expect((u.summary as string[]).join("\n")).toMatch(/codex step-down: none now, calls run the requested model \(5-hour window 48% used, weekly 10% used/);
    expect(u.codex_step_down).toMatchObject({ tier: "normal", enabled: true, five_hour_percent: 90, weekly_percent: 90 });
  });
});

// ---------------------------------------------------------------------------
describe("reading the windows from codex rollouts", () => {
  const pad = (n: number) => String(n).padStart(2, "0");
  const rlLine = (five: number, week: number) =>
    JSON.stringify({ timestamp: "x", type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: five, window_minutes: 300, resets_at: 1797287353 }, secondary: { used_percent: week, window_minutes: 10080, resets_at: 1797816930 }, plan_type: "plus", rate_limit_reached_type: null } } });

  function rollout(codexHome: string, at: number, name: string, body: string, mtime: number): void {
    const d = new Date(at);
    const dir = join(codexHome, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `rollout-${name}.jsonl`);
    writeFileSync(f, body);
    utimesSync(f, new Date(mtime), new Date(mtime));
  }

  it("uses the newest rollout that has rate_limits, skipping a newer one with none yet", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "aog-step-codex-"));
    dirs.push(codexHome);
    rollout(codexHome, T0, "older", `${rlLine(30, 5)}\n${rlLine(61, 7)}\n`, T0 - 30 * MIN);
    rollout(codexHome, T0, "newest-no-turn-yet", `{"type":"session_meta","payload":{}}\n`, T0 - MIN);
    const got = await latestCodexRateLimits(codexHome, T0);
    expect(got?.limits.primary?.used_percent).toBe(61);
    expect(got?.file_mtime).toBe(T0 - 30 * MIN);
  });

  it("looks back a week (the weekly window), not just today and yesterday", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "aog-step-codex-"));
    dirs.push(codexHome);
    const fiveDaysAgo = T0 - 5 * 24 * HOUR;
    rollout(codexHome, fiveDaysAgo, "old", `${rlLine(20, 93)}\n`, fiveDaysAgo);
    expect((await latestCodexRateLimits(codexHome, T0))?.limits.secondary?.used_percent).toBe(93);
  });

  it("reads only the end of a large rollout", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "aog-step-codex-"));
    dirs.push(codexHome);
    const filler = `${JSON.stringify({ type: "response_item", payload: { text: "y".repeat(1000) } })}\n`.repeat(1500); // ~1.5 MB
    rollout(codexHome, T0, "big", `${rlLine(11, 1)}\n${filler}${rlLine(77, 8)}\n`, T0);
    expect((await latestCodexRateLimits(codexHome, T0))?.limits.primary?.used_percent).toBe(77);
  });

  it("no rollouts: null", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "aog-step-codex-"));
    dirs.push(codexHome);
    expect(await latestCodexRateLimits(codexHome, T0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Gemini: the same step-down, read from `agy usage --json` (stubbed here).
const CARBON = DEFAULT_GEMINI_STEP_DOWN.five_hour_model;
const HYDROGEN = DEFAULT_GEMINI_STEP_DOWN.weekly_model;

/** agy usage as parseAgyUsage gives it: remaining fractions, ISO reset times. */
function agy(fiveHourLeft: number, weeklyLeft: number, at = T0): AgyQuota {
  return {
    ok: true,
    exhausted: null,
    gemini: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: weeklyLeft, reset_time: new Date(at + 30 * HOUR).toISOString() },
      { id: "gemini-5h", window: "5h", remaining_fraction: fiveHourLeft, reset_time: new Date(at + 3 * HOUR).toISOString() },
    ],
  };
}

async function geminiServer(root: string, clock: Clock, quota: { current: AgyQuota | null }) {
  const m = new AgentManager(root, { clock, home, codexLimits: async () => null });
  const gemini = new FakeSpawner("gemini");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = m as any;
  internals.spawners.set("gemini", gemini);
  internals.available.add("gemini");
  const checks = { n: 0 };
  m.geminiQuota = async () => {
    checks.n++;
    return quota.current;
  };
  await m.refreshConfig();
  return { m, gemini, checks };
}

const GEMINI_NO_SPACING = "budget:\n  min_interval_seconds:\n    gemini: 0\n";
const research = (m: AgentManager, extra: Partial<SpawnOptions> = {}) =>
  m.spawn("gemini", { prompt: "q", cwd: ".", taskId: "t", purpose: "research", ...extra });
const geminiSwitches = () => switches().filter((e) => e.agent === "gemini");

describe("gemini: windows from agy usage", () => {
  it("maps the 5h and weekly buckets to used percent with their resets (live shape: 17% weekly left = 83% used)", () => {
    const l = agyQuotaLimits(agy(0.9853, 0.1701));
    expect(l?.primary).toMatchObject({ used_percent: 1.5, window_minutes: 300 });
    expect(l?.secondary).toMatchObject({ used_percent: 83, window_minutes: 10080, resets_at: new Date(T0 + 30 * HOUR).toISOString() });
    expect(readTier(l, T0, 90).tier).toBe("normal");
  });

  it("no usable answer: no reading", () => {
    expect(agyQuotaLimits(null)).toBeNull();
    expect(agyQuotaLimits({ ok: false, error: "signed out", kind: "auth" })).toBeNull();
    expect(agyQuotaLimits({ ok: true, gemini: [], exhausted: null })).toBeNull();
  });
});

describe("gemini: order Neon → Carbon → Hydrogen, never moved up", () => {
  it("ranks the families, cheapest first", () => {
    expect(geminiRank("gemini-4-hydrogen-xhigh")).toBe(1);
    expect(geminiRank("gemini-4-carbon-low")).toBe(2);
    expect(geminiRank("gemini-4-neon-high")).toBe(3);
    expect(geminiRank("gemini-2.5-pro")).toBeNull();
  });

  it("default (agy's Neon High) and Neon step to Carbon, then Hydrogen", () => {
    const g = DEFAULT_GEMINI_STEP_DOWN;
    expect(tierModel("five_hour", undefined, g, geminiRank)).toBe(CARBON);
    expect(tierModel("five_hour", "gemini-4-neon-xhigh", g, geminiRank)).toBe(CARBON);
    expect(tierModel("weekly", "gemini-4-neon-high", g, geminiRank)).toBe(HYDROGEN);
    expect(tierModel("weekly", "gemini-4-carbon-high", g, geminiRank)).toBe(HYDROGEN);
  });

  it("a caller already at or below the tier's family keeps its model", () => {
    const g = DEFAULT_GEMINI_STEP_DOWN;
    expect(tierModel("five_hour", "gemini-4-carbon-low", g, geminiRank)).toBe("gemini-4-carbon-low");
    expect(tierModel("five_hour", "gemini-4-hydrogen-low", g, geminiRank)).toBe("gemini-4-hydrogen-low");
    expect(tierModel("weekly", "gemini-4-hydrogen-medium", g, geminiRank)).toBe("gemini-4-hydrogen-medium");
  });

  it("config: gemini step models must be Gemini models (no Orchestrator)", () => {
    const w: string[] = [];
    expect(resolveStepDown({ five_hour_model: "gpt-6.2-sol", weekly_model: "gemini-pro-orchestrator" }, w, "gemini")).toMatchObject({ five_hour_model: CARBON, weekly_model: HYDROGEN });
    expect(w).toHaveLength(2);
    expect(resolveStepDown({ weekly_model: "gemini-4-hydrogen-low" }, [], "gemini").weekly_model).toBe("gemini-4-hydrogen-low");
  });
});

describe("gemini: step-down in use", () => {
  it("weekly at 92% used: research runs Hydrogen instead of agy's default, says why, logs one gemini switch", async () => {
    const { m, gemini } = await geminiServer(project(GEMINI_NO_SPACING), fakeClock(), { current: agy(0.9, 0.08) });
    const r = await research(m);
    expect(gemini.calls[0].model).toBe(HYDROGEN);
    expect(r.stepDown).toMatchObject({ tier: "weekly", requested_model: null, model: HYDROGEN, weekly_percent: 92 });
    expect(r.warnings?.[0]).toMatch(/^gemini ran gemini-4-hydrogen-high instead of its default model: the Gemini plan's \(agy\) weekly window is 92% used \(step-down at 90%\)/);
    expect(geminiSwitches()).toHaveLength(1);
    expect(geminiSwitches()[0]).toMatchObject({ from_tier: "normal", to_tier: "weekly", model: HYDROGEN, binary: "gemini" });
  });

  it("5-hour at 95% used: Carbon; back to the requested model after the 5-hour reset", async () => {
    const clock = fakeClock();
    const quota = { current: agy(0.05, 0.5) as AgyQuota | null };
    const { m, gemini } = await geminiServer(project(GEMINI_NO_SPACING), clock, quota);
    await research(m, { model: "gemini-4-neon-high" });
    expect(gemini.calls[0].model).toBe(CARBON);

    clock.t = T0 + 3 * HOUR + MIN; // past the 5-hour reset
    const r = await research(m, { model: "gemini-4-neon-high" });
    expect(gemini.calls[1].model).toBe("gemini-4-neon-high");
    expect(r.stepDown).toBeUndefined();
    expect(geminiSwitches().map((e) => `${e.from_tier}→${e.to_tier}`)).toEqual(["normal→five_hour", "five_hour→normal"]);
  });

  it("reuses an agy usage check from the last minute instead of running it again", async () => {
    const clock = fakeClock();
    const { m, checks } = await geminiServer(project(GEMINI_NO_SPACING), clock, { current: agy(0.9, 0.5) });
    await research(m);
    await research(m);
    expect(checks.n).toBe(1);
    clock.t += 2 * MIN;
    await research(m);
    expect(checks.n).toBe(2);
  });

  it("no agy reading (signed out, legacy gemini CLI): the requested model runs", async () => {
    const { m, gemini } = await geminiServer(project(GEMINI_NO_SPACING), fakeClock(), { current: null });
    await research(m, { model: "gemini-4-neon-high" });
    expect(gemini.calls[0].model).toBe("gemini-4-neon-high");
  });

  it("agents.gemini.step_down: false turns it off; codex is unaffected", async () => {
    const root = project("agents:\n  gemini:\n    step_down: false\n" + GEMINI_NO_SPACING);
    const { m, gemini } = await geminiServer(root, fakeClock(), { current: agy(0.01, 0.01) });
    await research(m);
    expect(gemini.calls[0].model).toBeUndefined();
    expect(geminiSwitches()).toEqual([]);
  });

  it("a hand-disabled gemini seat is refused first: no call, no switch", async () => {
    const root = project("agents:\n  gemini:\n    enabled: false\n");
    const { m, gemini } = await geminiServer(root, fakeClock(), { current: agy(0.01, 0.01) });
    expect((await research(m)).status).toBe("disabled");
    expect(gemini.calls).toHaveLength(0);
    expect(geminiSwitches()).toEqual([]);
  });

  it("aog_usage shows the gemini step-down line", async () => {
    const { m } = await geminiServer(project(GEMINI_NO_SPACING), fakeClock(), { current: agy(0.9, 0.08) });
    const u = await handleUsage(m);
    expect((u.summary as string[]).join("\n")).toMatch(/gemini step-down: gemini-4-hydrogen-high until .* local \(5-hour window 10% used, weekly 92% used; 5-hour ≥90% → gemini-4-carbon-high, weekly ≥90% → gemini-4-hydrogen-high\)/);
    expect(u.gemini_step_down).toMatchObject({ tier: "weekly", model: HYDROGEN });
  });
});

describe("gemini: a failed stepped-down research call still says which model ran", () => {
  it("keeps the step-down warning on the failure reply", async () => {
    const root = project(GEMINI_NO_SPACING);
    const { m, gemini } = await geminiServer(root, fakeClock(), { current: agy(0.9, 0.05) });
    const realSpawn = gemini.spawn.bind(gemini);
    gemini.spawn = async (o) => ({ ...(await realSpawn(o)), status: "timeout", result: "Agent timed out" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleResearch({ question: "q" } as any, m as any, {} as never);
    expect(r.status).toBe("timeout");
    expect((r.warnings as string[])[0]).toMatch(/^gemini ran gemini-4-hydrogen-high instead of its default model/);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageLedger, resolveBudget, localDay, type Clock } from "../utils/budget.js";
import type { AgentId, AgentResult, SpawnOptions } from "../agents/types.js";

function fakeClock(start = Date.parse("2026-12-08T12:00:00")): Clock & { t: number; slept: number[] } {
  const c = {
    t: start,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

function okResult(agent: AgentId, extra: Partial<AgentResult> = {}): AgentResult {
  return {
    taskId: "t",
    agent,
    model: "default",
    status: "completed",
    duration_ms: 1000,
    result: "ok",
    cost: { usd: null, tokens_in: 10, tokens_out: 5 },
    changes: null,
    tests: null,
    session: { id: "t", resumable: false },
    ...extra,
  };
}

const opts: SpawnOptions = { prompt: "p", cwd: ".", taskId: "t" };
const meta = (purpose = "research") => ({ binary: "agy", purpose, options: opts });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aog-budget-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("budget presets", () => {
  it("no daily caps by default (since 2026-12-14); spacing gemini 30s, codex 10s", () => {
    const b = resolveBudget();
    expect(b.preset).toBe("balanced");
    expect(b.caps).toEqual({ claude: null, codex: null, gemini: null });
    expect(b.capSources.codex).toBe("AOG default: no cap");
    expect(b.intervals).toEqual({ claude: 0, codex: 10, gemini: 30 });
  });

  it("presets still parse but set no caps (a preset: deep file is uncapped)", () => {
    for (const preset of ["lean", "balanced", "deep"] as const) {
      const b = resolveBudget({ preset }, "aog.config.yaml");
      expect(b.preset).toBe(preset);
      expect(b.caps).toEqual({ claude: null, codex: null, gemini: null });
      expect(b.capSources.gemini).toBe(`AOG default: no cap (preset ${preset} sets none since 2026-12-14)`);
    }
  });

  it("an explicit max_calls_per_day still sets a cap (opt-in runaway guard)", () => {
    const b = resolveBudget({ preset: "lean", max_calls_per_day: { gemini: 1, claude: 50 }, min_interval_seconds: { codex: 0 } }, "aog.config.yaml");
    expect(b.caps).toEqual({ claude: 50, codex: null, gemini: 1 });
    expect(b.capSources.gemini).toBe("budget.max_calls_per_day.gemini in aog.config.yaml");
    expect(b.intervals.codex).toBe(0);
  });

  it("unknown preset falls back to balanced", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(resolveBudget({ preset: "huge" as any }).preset).toBe("balanced");
  });
});

describe("daily cap", () => {
  it("with an explicit cap of 5, a sixth gemini call in a day is refused, not made", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ max_calls_per_day: { gemini: 5 } }), clock);
    const call = vi.fn(async () => {
      clock.t += 1000;
      return okResult("gemini");
    });

    const results: AgentResult[] = [];
    for (let i = 0; i < 6; i++) results.push(await ledger.run("gemini", meta(), call));

    expect(call).toHaveBeenCalledTimes(5);
    expect(results.slice(0, 5).every((r) => r.status === "completed")).toBe(true);
    expect(results[5].status).toBe("over_budget");
    expect(results[5].notSpawned).toBe(true);
    expect(results[5].result).toMatch(/^over budget: gemini daily cap reached, 5\/5 calls today \(cap from budget\.max_calls_per_day\.gemini;/);
    expect(results[5].result).toContain("budget.max_calls_per_day.gemini");
  });

  it("caps persist across restarts (counts come from usage.jsonl)", async () => {
    const clock = fakeClock();
    const b = resolveBudget({ max_calls_per_day: { gemini: 2 }, min_interval_seconds: { gemini: 0 } });
    const call = async () => okResult("gemini");
    await new UsageLedger(dir, b, clock).run("gemini", meta(), call);
    await new UsageLedger(dir, b, clock).run("gemini", meta(), call);
    const third = await new UsageLedger(dir, b, clock).run("gemini", meta(), call);
    expect(third.status).toBe("over_budget");
  });

  it("refusals and over-budget entries do not count against the cap", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ max_calls_per_day: { gemini: 1 }, min_interval_seconds: { gemini: 0 } }), clock);
    await ledger.run("gemini", meta(), async () => okResult("gemini", { status: "failed", notSpawned: true }));
    const r = await ledger.run("gemini", meta(), async () => okResult("gemini"));
    expect(r.status).toBe("completed");
    const s = await ledger.summary();
    expect(s.agents.gemini.calls).toBe(1);
  });

  it("failed calls that did spawn still count (they may have used quota)", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ max_calls_per_day: { codex: 1 }, min_interval_seconds: { codex: 0 } }), clock);
    await ledger.run("codex", meta("consult"), async () => okResult("codex", { status: "failed" }));
    const r = await ledger.run("codex", meta("consult"), async () => okResult("codex"));
    expect(r.status).toBe("over_budget");
  });

  it("the cap resets on the next local day", async () => {
    const clock = fakeClock(Date.parse("2026-12-08T23:59:00"));
    const ledger = new UsageLedger(dir, resolveBudget({ max_calls_per_day: { gemini: 1 }, min_interval_seconds: { gemini: 0 } }), clock);
    await ledger.run("gemini", meta(), async () => okResult("gemini"));
    expect((await ledger.run("gemini", meta(), async () => okResult("gemini"))).status).toBe("over_budget");
    clock.t = Date.parse("2026-12-09T00:01:00");
    expect((await ledger.run("gemini", meta(), async () => okResult("gemini"))).status).toBe("completed");
  });

  it("claude is uncapped by default", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget(), clock);
    for (let i = 0; i < 30; i++) {
      expect((await ledger.run("claude", meta("task"), async () => okResult("claude"))).status).toBe("completed");
    }
    expect(clock.slept).toEqual([]);
  });

  it("codex and gemini are uncapped by default too: a 30th call in a day is made", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ min_interval_seconds: { codex: 0, gemini: 0 } }), clock);
    for (const agent of ["codex", "gemini"] as const) {
      for (let i = 0; i < 30; i++) {
        expect((await ledger.run(agent, meta("consult"), async () => okResult(agent))).status).toBe("completed");
      }
    }
    const lines = readFileSync(join(dir, "usage.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.some((l) => l.event === "over_budget")).toBe(false);
  });
});

describe("spacing (min_interval_seconds)", () => {
  it("waits until 30s after the previous gemini call ended", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget(), clock);
    await ledger.run("gemini", meta(), async () => {
      clock.t += 20_000; // call takes 20s
      return okResult("gemini");
    });
    clock.t += 5_000; // 5s later the next call arrives
    await ledger.run("gemini", meta(), async () => okResult("gemini"));
    expect(clock.slept).toEqual([25_000]);
  });

  it("does not wait when the interval has already passed", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget(), clock);
    await ledger.run("codex", meta("consult"), async () => okResult("codex"));
    clock.t += 60_000;
    await ledger.run("codex", meta("consult"), async () => okResult("codex"));
    expect(clock.slept).toEqual([]);
  });

  it("same-agent calls never overlap, even when started together", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ min_interval_seconds: { codex: 0 } }), clock);
    let inFlight = 0;
    let maxInFlight = 0;
    const call = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return okResult("codex");
    };
    await Promise.all([ledger.run("codex", meta(), call), ledger.run("codex", meta(), call), ledger.run("codex", meta(), call)]);
    expect(maxInFlight).toBe(1);
  });
});

describe("usage log", () => {
  it("logs start + finish per call and one event per refusal, with project, tool and model", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget({ max_calls_per_day: { gemini: 1 } }), clock, "/proj/a");
    await ledger.run("gemini", meta("research"), async () => {
      clock.t += 1500;
      return okResult("gemini");
    });
    await ledger.run("gemini", meta("research"), async () => okResult("gemini"));
    const lines = readFileSync(join(dir, "usage.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.event)).toEqual(["start", "finish", "over_budget"]);
    expect(lines[0].call_id).toBe(lines[1].call_id);
    for (const l of lines) {
      expect(l).toMatchObject({ agent: "gemini", binary: "agy", tool: "research", model: "default", day: localDay(clock.t) });
      expect(typeof l.ts).toBe("string");
      expect(typeof l.duration_ms).toBe("number");
      expect(l.project).toMatch(/proj[\\/]a$/);
    }
    expect(lines[1]).toMatchObject({ status: "completed", duration_ms: 1500, tokens_in: 10, tokens_out: 5 });
  });

  it("caps count every project on the machine (shared ledger)", async () => {
    const clock = fakeClock();
    const b = resolveBudget({ max_calls_per_day: { codex: 2 }, min_interval_seconds: { codex: 0 } });
    await new UsageLedger(dir, b, clock, "/proj/a").run("codex", meta("consult"), async () => okResult("codex"));
    await new UsageLedger(dir, b, clock, "/proj/b").run("codex", meta("consult"), async () => okResult("codex"));
    const third = await new UsageLedger(dir, b, clock, "/proj/c").run("codex", meta("consult"), async () => okResult("codex"));
    expect(third.status).toBe("over_budget");
    const s = await new UsageLedger(dir, b, clock, "/proj/a").summary();
    expect(s.agents.codex).toMatchObject({ calls: 2, this_project: 1 });
  });

  it("a started call with no finish (crash, other process) still counts and spaces", async () => {
    const clock = fakeClock();
    writeFileSync(
      join(dir, "usage.jsonl"),
      JSON.stringify({ event: "start", call_id: "x", ts: new Date(clock.t - 5000).toISOString(), day: localDay(clock.t), project: "/p", agent: "gemini", binary: "agy", tool: "research", model: "default", task_id: "t", duration_ms: 0 }) + "\n"
    );
    const ledger = new UsageLedger(dir, resolveBudget(), clock);
    await ledger.run("gemini", meta(), async () => okResult("gemini"));
    expect(clock.slept).toEqual([25_000]);
    expect((await ledger.summary()).agents.gemini.calls).toBe(2);
  });

  it("summary reports today's calls (no cap by default)", async () => {
    const clock = fakeClock();
    const ledger = new UsageLedger(dir, resolveBudget(), clock);
    await ledger.run("codex", meta("consult"), async () => okResult("codex"));
    const s = await ledger.summary();
    expect(s.preset).toBe("balanced");
    expect(s.agents.codex).toMatchObject({ calls: 1, this_project: 1, cap: null, remaining: null, min_interval_seconds: 10 });
    expect(s.agents.claude).toMatchObject({ calls: 0, cap: null, remaining: null });
  });
});

/**
 * Defaults rebalanced on 2026-12-11:
 * codex effort, config reload, context packets, consult model/effort,
 * the model each CLI really ran, longer timeouts, over-budget messages.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentId, AgentResult, AgentSpawner, SpawnOptions } from "../agents/types.js";

vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { saveSession } from "../utils/session.js";
import { AgentManager } from "../agents/manager.js";
import { buildCodexArgs, parseRolloutRunInfo, readCodexRunInfo } from "../agents/codex.js";
import { parseClaudeOutput, buildClaudeArgs } from "../agents/claude.js";
import { handleConsult } from "../tools/consult.js";
import { handleImage } from "../tools/image.js";
import { handleResearch } from "../tools/research.js";
import { handleUsage } from "../tools/usage.js";
import { resultFailure } from "../tools/handoff.js";
import { UsageLedger, resolveBudget, type Clock } from "../utils/budget.js";
import { DEFAULT_TIMEOUTS } from "../utils/config.js";
import { HANDOFF_TIMEOUT } from "../server.js";
import { _resetNoticesForTests } from "../utils/notices.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures", name), "utf-8");

class FakeSpawner implements AgentSpawner {
  calls: SpawnOptions[] = [];
  constructor(readonly name: AgentId, private extra: Partial<AgentResult> = {}) {}
  async isAvailable() { return true; }
  async getVersion() { return "fake"; }
  async kill() {}
  async spawn(o: SpawnOptions): Promise<AgentResult> {
    this.calls.push(o);
    return {
      taskId: o.taskId, agent: this.name, model: o.model ?? "default", status: "completed", duration_ms: 1, result: "done",
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: o.taskId, resumable: false }, ...this.extra,
    };
  }
}

/** A real AgentManager reading config from `root`, with fake spawners. No CLI is run. */
async function managerWithFakes(root: string) {
  const m = new AgentManager(root);
  const fakes = { claude: new FakeSpawner("claude"), codex: new FakeSpawner("codex"), gemini: new FakeSpawner("gemini") };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = m as any;
  for (const [id, f] of Object.entries(fakes)) {
    internals.spawners.set(id, f);
    internals.available.add(id);
  }
  await m.refreshConfig();
  return { m, fakes };
}

function result(agent: AgentId, text: string, extra: Partial<AgentResult> = {}): AgentResult {
  return {
    taskId: "t", agent, model: "default", status: "completed", duration_ms: 5, result: text,
    cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
    session: { id: "t", resumable: false }, ...extra,
  };
}

function mockManager(available: AgentId[], spawnResult: AgentResult) {
  return {
    isAvailable: (a: AgentId) => available.includes(a),
    binaryFor: (a: AgentId) => (a === "gemini" ? "agy" : a),
    spawn: vi.fn().mockResolvedValue(spawnResult),
    geminiQuota: vi.fn().mockResolvedValue(null),
    getConfig: () => null,
  };
}

let root: string;
let ledgerHome: string;
const origAogHome = process.env.AOG_HOME;
beforeAll(() => {
  ledgerHome = mkdtempSync(join(tmpdir(), "aog-gd-home-"));
  process.env.AOG_HOME = ledgerHome;
});
afterAll(() => {
  if (origAogHome === undefined) delete process.env.AOG_HOME;
  else process.env.AOG_HOME = origAogHome;
  rmSync(ledgerHome, { recursive: true, force: true });
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aog-gd-"));
  // Fresh ledger per test so caps from one test don't leak into the next.
  process.env.AOG_HOME = mkdtempSync(join(ledgerHome, "l-"));
  _resetNoticesForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  (saveSession as unknown as ReturnType<typeof vi.fn>).mockClear();
});

const NO_SPACING = "budget:\n  min_interval_seconds:\n    codex: 0\n";

// ---------------------------------------------------------------------------
describe("1. codex effort: high by default, medium for images, xhigh only per call", () => {
  it("buildCodexArgs passes effort as -c model_reasoning_effort, with no -m unless asked", () => {
    const args = buildCodexArgs({ prompt: "p", cwd: "/x", taskId: "t", effort: "high" });
    const i = args.indexOf('model_reasoning_effort="high"');
    expect(i).toBeGreaterThan(0);
    expect(args[i - 1]).toBe("-c");
    expect(args).not.toContain("-m");
  });

  it("a codex consult with no effort runs at high; an image at medium; xhigh only when the call asks", async () => {
    // Spacing off so the test does not wait 10 s between codex calls.
    writeFileSync(join(root, "aog.config.yaml"), NO_SPACING);
    const { m, fakes } = await managerWithFakes(root);
    await m.spawn("codex", { prompt: "q", cwd: root, taskId: "a", purpose: "consult" });
    await m.spawn("codex", { prompt: "q", cwd: root, taskId: "b", purpose: "image" });
    await m.spawn("codex", { prompt: "q", cwd: root, taskId: "c", purpose: "consult", effort: "xhigh" });
    expect(fakes.codex.calls.map((c) => c.effort)).toEqual(["high", "medium", "xhigh"]);
  });

  it("config can set the defaults, but a config default of xhigh is clamped to high and reported", async () => {
    writeFileSync(join(root, "aog.config.yaml"), NO_SPACING + "agents:\n  codex:\n    effort: xhigh\n    image_effort: low\n");
    const { m, fakes } = await managerWithFakes(root);
    await m.spawn("codex", { prompt: "q", cwd: root, taskId: "a", purpose: "consult" });
    await m.spawn("codex", { prompt: "q", cwd: root, taskId: "b", purpose: "image" });
    expect(fakes.codex.calls.map((c) => c.effort)).toEqual(["high", "low"]);
    expect(m.configInfo().warnings.join(" ")).toMatch(/xhigh.*only.*per call/i);
  });

  it("other agents get no default effort", async () => {
    const { m, fakes } = await managerWithFakes(root);
    await m.spawn("claude", { prompt: "q", cwd: root, taskId: "a", purpose: "consult" });
    expect(fakes.claude.calls[0].effort).toBeUndefined();
  });

  it("claude gets --effort only when a call asks for it", () => {
    expect(buildClaudeArgs({ prompt: "p", cwd: "/x", taskId: "t" })).not.toContain("--effort");
    const args = buildClaudeArgs({ prompt: "p", cwd: "/x", taskId: "t", effort: "high" });
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
  });
});

// ---------------------------------------------------------------------------
describe("2. config reload without a restart; caps in force and their source", () => {
  it("a config file created after startup is picked up by the next call", async () => {
    const { m, fakes } = await managerWithFakes(root);
    expect(m.ledger.getBudget().caps.codex).toBe(10);
    writeFileSync(join(root, "aog.config.yaml"), "budget:\n  max_calls_per_day:\n    codex: 0\n");
    const r = await m.spawn("codex", { prompt: "q", cwd: root, taskId: "a", purpose: "consult" });
    expect(r.status).toBe("over_budget");
    expect(fakes.codex.calls).toHaveLength(0);
  });

  it("aog_usage shows the caps in force and where each came from, not just the preset name", async () => {
    const { m } = await managerWithFakes(root);
    writeFileSync(join(root, "aog.config.yaml"), "budget:\n  max_calls_per_day:\n    codex: 100\n    gemini: 50\n");
    const u = await handleUsage(m);
    const config = u.config as { path: string | null };
    expect(config.path).toBe(join(root, "aog.config.yaml"));
    const caps = u.caps_in_force as Record<string, { cap: number | null; source: string }>;
    expect(caps.codex).toEqual({ cap: 100, source: "budget.max_calls_per_day.codex in aog.config.yaml" });
    expect(caps.gemini.cap).toBe(50);
    // The file sets no preset, so the preset must not be credited to it.
    expect(caps.claude.source).toBe("preset balanced (default; not set in aog.config.yaml)");
    expect((u.summary as string[]).join("\n")).toMatch(/codex: 0\/100.*budget\.max_calls_per_day\.codex/);
  });

  it("with no config file, usage says the built-in defaults are in force", async () => {
    const { m } = await managerWithFakes(root);
    const u = await handleUsage(m);
    expect((u.config as { path: string | null }).path).toBeNull();
    expect((u.caps_in_force as Record<string, { source: string }>).codex.source).toBe("preset balanced (built-in default)");
  });

  it("an invalid edit keeps the last good config and says so", async () => {
    writeFileSync(join(root, "aog.config.yaml"), "budget:\n  max_calls_per_day:\n    codex: 100\n");
    const { m } = await managerWithFakes(root);
    expect(m.ledger.getBudget().caps.codex).toBe(100);
    writeFileSync(join(root, "aog.config.yaml"), "budget: [unclosed\n  nope: : :\n");
    await m.refreshConfig();
    expect(m.ledger.getBudget().caps.codex).toBe(100);
    const u = await handleUsage(m);
    expect(String((u.config as { error: string | null }).error)).toMatch(/invalid.*keeping the last good config/i);
  });
});

// ---------------------------------------------------------------------------
describe("3. context packets: larger inline limit off Windows, and a warning when not inlined", () => {
  const consultWith = async (agent: AgentId, size: number, platform: NodeJS.Platform) => {
    writeFileSync(join(root, "packet.md"), "x".repeat(size));
    const am = mockManager([agent], result(agent, "Verdict.\nSUMMARY:\na\nb\nc"));
    const r = await handleConsult({ question: "ok?", context_file: "packet.md", agent }, am as never, undefined, root, { platform });
    return { r, prompt: am.spawn.mock.calls[0][1].prompt as string };
  };

  it("a 50,000-character packet is inlined on macOS/Linux, with no warning", async () => {
    const { r, prompt } = await consultWith("codex", 50_000, "darwin");
    expect(prompt).toContain("x".repeat(50_000));
    expect(r.warnings).toBeUndefined();
  });

  it("on Windows the same packet goes by path, and the caller is told", async () => {
    const { r, prompt } = await consultWith("codex", 50_000, "win32");
    expect(prompt).toContain("Read it from packet.md");
    expect((r.warnings as string[]).join(" ")).toMatch(/packet\.md.*passed by path/);
  });

  it("past the macOS/Linux limit, codex gets the path and a warning", async () => {
    const { r, prompt } = await consultWith("codex", 200_000, "linux");
    expect(prompt).toContain("Read it from packet.md");
    expect((r.warnings as string[]).join(" ")).toMatch(/passed by path/);
  });

  it("gemini (agy can't read the project) gets a cut copy, and the caller is told how much", async () => {
    const { r, prompt } = await consultWith("gemini", 200_000, "linux");
    expect(prompt).toMatch(/truncated by AOG/);
    expect(Buffer.byteLength(prompt)).toBeLessThan(131_072);
    expect((r.warnings as string[]).join(" ")).toMatch(/cut to [\d,]+ of 200,000 characters for gemini/);
  });

  it("gemini on Windows is cut too, with the same warning", async () => {
    const { r } = await consultWith("gemini", 30_000, "win32");
    expect((r.warnings as string[]).join(" ")).toMatch(/cut to [\d,]+ of 30,000 characters for gemini/);
  });
});

// ---------------------------------------------------------------------------
describe("4. aog_consult takes model and effort; records what really ran", () => {
  it("passes model and effort to the agent and reports the model and effort that ran", async () => {
    const am = mockManager(["codex"], result("codex", "Yes.\nSUMMARY:\na\nb\nc", {
      model: "gpt-6.2-astra",
      requested: { model: "gpt-6.2-astra", effort: "xhigh" },
      ran: { model: "gpt-6.2-astra", effort: "xhigh", source: "codex rollout turn_context" },
    }));
    const r = await handleConsult({ question: "q", model: "gpt-6.2-astra", effort: "xhigh" }, am as never, undefined, root);
    const opts = am.spawn.mock.calls[0][1] as SpawnOptions;
    expect(opts.model).toBe("gpt-6.2-astra");
    expect(opts.effort).toBe("xhigh");
    expect(r.model).toBe("gpt-6.2-astra");
    expect(r.effort).toBe("xhigh");
    const saved = (saveSession as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as Record<string, unknown>;
    expect(saved.model).toBe("gpt-6.2-astra");
    expect(saved.effort).toBe("xhigh");
  });

  it("when the CLI does not report the model, the response says so instead of guessing", async () => {
    const am = mockManager(["gemini"], result("gemini", "Yes.\nSUMMARY:\na\nb\nc", {
      requested: { model: null, effort: null },
      ran: { model: null, effort: null, source: "not reported by agy" },
    }));
    const r = await handleConsult({ question: "q", agent: "gemini", effort: "high" }, am as never, undefined, root);
    expect(r.model).toBe("default (not reported by agy)");
    expect((r.warnings as string[]).join(" ")).toMatch(/effort is ignored for gemini/);
  });

  it("parses model and effort from a codex rollout (live, trimmed)", () => {
    expect(parseRolloutRunInfo(fixture("codex-rollout-head.jsonl"))).toEqual({ model: "gpt-6.2-astra", effort: "xhigh" });
    expect(parseRolloutRunInfo("not json\n")).toBeNull();
  });

  it("finds the rollout for a thread under $CODEX_HOME/sessions/<y>/<m>/<d>/, and never throws", async () => {
    const home = mkdtempSync(join(tmpdir(), "aog-codex-home-"));
    try {
      const id = "01a25fa0-9d23-75a2-a1f6-a901878b527b";
      const dayDir = join(home, "sessions", "2026", "12", "10");
      mkdirSync(dayDir, { recursive: true });
      writeFileSync(join(dayDir, `rollout-2026-12-10T07-04-51-${id}.jsonl`), fixture("codex-rollout-head.jsonl"));
      const at = new Date(2026, 11, 10, 7, 5).getTime();
      expect(await readCodexRunInfo(home, id, [at])).toEqual({ model: "gpt-6.2-astra", effort: "xhigh" });
      expect(await readCodexRunInfo(home, "missing-thread", [at])).toBeNull();
      expect(await readCodexRunInfo(join(home, "nope"), id, [at])).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("claude: the model comes from modelUsage (live, trimmed), not a 'sonnet' placeholder", () => {
    const r = parseClaudeOutput(fixture("claude-result.json"), { prompt: "p", cwd: ".", taskId: "t" }, 10, 0);
    expect(r.model).toBe("claude-opus-5-5");
    expect(r.ran).toEqual({ model: "claude-opus-5-5", effort: null, source: "claude modelUsage" });
    const unparsed = parseClaudeOutput("not json", { prompt: "p", cwd: ".", taskId: "t" }, 10, 0);
    expect(unparsed.model).toBe("default");
  });

  it("the usage ledger records the requested effort and the model/effort that ran", async () => {
    const ledger = new UsageLedger(process.env.AOG_HOME!, resolveBudget(), undefined, root);
    await ledger.run("codex", { binary: "codex", purpose: "consult", options: { prompt: "p", cwd: ".", taskId: "t", effort: "high" } }, async () =>
      result("codex", "ok", { model: "gpt-6.2-sol", ran: { model: "gpt-6.2-sol", effort: "high", source: "codex rollout turn_context" } })
    );
    const events = await ledger.readEvents();
    expect(events[0]).toMatchObject({ event: "start", model: "default", effort: "high" });
    expect(events[1]).toMatchObject({ event: "finish", model: "gpt-6.2-sol", effort: "high", model_reported: "gpt-6.2-sol", effort_reported: "high" });
  });

  it("the manager stamps every result with what was requested", async () => {
    const { m } = await managerWithFakes(root);
    const r = await m.spawn("codex", { prompt: "q", cwd: root, taskId: "a", purpose: "consult", model: "gpt-6.2-sol" });
    expect(r.requested).toEqual({ model: "gpt-6.2-sol", effort: "high" });
    expect(r.ran?.model ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("5. longer default timeouts, still one attempt", () => {
  it("defaults: consult 20 min (30 at xhigh), research 30 min, image 10 min", () => {
    expect(DEFAULT_TIMEOUTS).toEqual({ consult: 1_200_000, consult_xhigh: 1_800_000, research: 1_800_000, image: 600_000 });
  });

  it("consult uses them, and a per-call timeout still wins", async () => {
    const am = mockManager(["codex"], result("codex", "x"));
    await handleConsult({ question: "q" }, am as never, undefined, root);
    await handleConsult({ question: "q", effort: "xhigh" }, am as never, undefined, root);
    await handleConsult({ question: "q", effort: "xhigh", timeout: 60_000 }, am as never, undefined, root);
    expect(am.spawn.mock.calls.map((c) => (c[1] as SpawnOptions).timeout)).toEqual([1_200_000, 1_800_000, 60_000]);
  });

  it("config defaults.timeouts overrides the built-in defaults", async () => {
    const am = { ...mockManager(["codex"], result("codex", "x")), getConfig: () => ({ defaults: { timeouts: { consult: 300_000 } } }) };
    await handleConsult({ question: "q" }, am as never, undefined, root);
    expect((am.spawn.mock.calls[0][1] as SpawnOptions).timeout).toBe(300_000);
  });

  it("research and image use their defaults", async () => {
    const am = mockManager(["gemini", "codex"], result("gemini", "Answer https://example.com\nSUMMARY:\na\nb\nc\nd\ne"));
    const cwd = process.cwd();
    process.chdir(root);
    try {
      await handleResearch({ question: "what?" }, am as never, {} as never);
    } finally {
      process.chdir(cwd);
    }
    expect((am.spawn.mock.calls[0][1] as SpawnOptions).timeout).toBe(1_800_000);

    const im = mockManager(["codex"], result("codex", "IMAGE_TOOL_UNAVAILABLE"));
    await handleImage({ prompt: "a cat", out_path: "x.png" }, im as never, undefined, root);
    expect((im.spawn.mock.calls[0][1] as SpawnOptions).timeout).toBe(600_000);
  });

  it("a call may ask for up to 60 minutes", () => {
    expect(HANDOFF_TIMEOUT.parse(3_600_000)).toBe(3_600_000);
    expect(() => HANDOFF_TIMEOUT.parse(3_600_001)).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("6. over budget: which cap, which pool, when it resets", () => {
  function clockAt(ms: number): Clock {
    return { now: () => ms, sleep: async () => {} };
  }

  it("names the cap, its source, the pool and the reset time", async () => {
    const now = new Date(2026, 11, 8, 18, 30).getTime();
    const budget = resolveBudget({ max_calls_per_day: { codex: 1 }, min_interval_seconds: { codex: 0 } }, "aog.config.yaml");
    const ledger = new UsageLedger(process.env.AOG_HOME!, budget, clockAt(now), root);
    const m = { binary: "codex", purpose: "consult", options: { prompt: "p", cwd: ".", taskId: "t" } };
    await ledger.run("codex", m, async () => result("codex", "ok"));
    const r = await ledger.run("codex", m, async () => result("codex", "never"));
    expect(r.status).toBe("over_budget");
    expect(r.result).toMatch(/^over budget: codex daily cap reached, 1\/1 calls today/);
    expect(r.result).toContain("budget.max_calls_per_day.codex in aog.config.yaml");
    expect(r.result).toMatch(/machine-wide.*1 from this project/);
    expect(r.result).toMatch(/resets at local midnight \(in 5h 30m\)/);
    expect(r.budget).toEqual({
      agent: "codex",
      pool: "machine-wide daily cap (all projects on this machine)",
      used: 1,
      this_project: 1,
      cap: 1,
      cap_source: "budget.max_calls_per_day.codex in aog.config.yaml",
      resets_at: new Date(2026, 11, 9).toISOString(),
      resets_in_minutes: 330,
    });
  });

  it("the hand-off failure keeps the whole reason and the structured details", () => {
    const long = "over budget: " + "y".repeat(400);
    const f = resultFailure(result("codex", long, {
      status: "over_budget",
      budget: { agent: "codex", pool: "p", used: 1, this_project: 1, cap: 1, cap_source: "s", resets_at: "z", resets_in_minutes: 1 },
    }));
    expect(f.error).toBe(long);
    expect(f.over_budget?.cap_source).toBe("s");
  });
});

describe("server version", () => {
  it("is the package.json version, so the MCP handshake and logs can't drift from it", async () => {
    const { SERVER_VERSION } = await import("../server.js");
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf-8"));
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(SERVER_VERSION).toBe("3.0.0");
  });
});

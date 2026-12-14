import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, AgentResult, AgentSpawner, SpawnOptions, TaskType } from "../agents/types.js";

// Only the council pipeline is mocked: solo build goes through the real
// handleBuild → handleDelegate → AgentManager.spawn path.
vi.mock("../council/pipeline.js", () => ({
  runCouncilPipeline: vi.fn().mockResolvedValue({
    status: "success",
    chairman: "claude",
    participated: ["claude", "codex", "gemini"],
    failed: [],
    filesChanged: [],
    mergedFrom: {},
    durationMs: 1,
    implementations: {},
    reviews: {},
    synthesis: null,
    testsRan: false,
  }),
}));

vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { runCouncilPipeline } from "../council/pipeline.js";
import { AgentManager } from "../agents/manager.js";
import { handleBuild } from "../tools/build.js";
import { loadConfig } from "../utils/config.js";
import { routeTask } from "../router/index.js";
import { _resetNoticesForTests } from "../utils/notices.js";

const mockRun = runCouncilPipeline as unknown as ReturnType<typeof vi.fn>;

class FakeSpawner implements AgentSpawner {
  calls: SpawnOptions[] = [];
  constructor(readonly name: AgentId) {}
  async isAvailable() { return true; }
  async getVersion() { return "fake"; }
  async kill() {}
  async spawn(o: SpawnOptions): Promise<AgentResult> {
    this.calls.push(o);
    return {
      taskId: o.taskId, agent: this.name, model: "default", status: "completed", duration_ms: 1, result: "done",
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: o.taskId, resumable: false },
    };
  }
}

/** A real AgentManager with default config, whose spawners are fakes. */
async function managerWithFakes(root: string, yaml?: string) {
  if (yaml) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "aog.config.yaml"), yaml);
  }
  const m = new AgentManager(root);
  m.applyConfig(await loadConfig(root));
  const fakes = { claude: new FakeSpawner("claude"), codex: new FakeSpawner("codex"), gemini: new FakeSpawner("gemini") };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = m as any;
  internals.config = await loadConfig(root);
  for (const [id, f] of Object.entries(fakes)) {
    internals.spawners.set(id, f);
    internals.available.add(id);
  }
  return { m, fakes };
}

const totalCalls = (fakes: Record<string, FakeSpawner>) => Object.values(fakes).reduce((n, f) => n + f.calls.length, 0);

let root: string;
let ledgerHome: string;
const origCwd = process.cwd();
const origAogHome = process.env.AOG_HOME;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "aog-switch-"));
  // Keep the machine-wide ledger out of the real ~/.aog.
  ledgerHome = mkdtempSync(join(tmpdir(), "aog-home-"));
  process.env.AOG_HOME = ledgerHome;
  process.chdir(root);
});
afterAll(() => {
  process.chdir(origCwd);
  if (origAogHome === undefined) delete process.env.AOG_HOME;
  else process.env.AOG_HOME = origAogHome;
  rmSync(root, { recursive: true, force: true });
  rmSync(ledgerHome, { recursive: true, force: true });
});
beforeEach(() => {
  mockRun.mockClear();
  _resetNoticesForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("routing defaults", () => {
  it.each(["IMPLEMENT", "REFACTOR", "REVIEW", "RESEARCH", "MIGRATE", "GENERATE", "DEBUG", "ANALYZE"] as TaskType[])(
    "solo %s → claude",
    (t) => expect(routeTask(t, ["claude", "codex", "gemini"])).toBe("claude")
  );

  it("without claude, falls back to the first available with a notice", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(routeTask("IMPLEMENT", ["codex", "gemini"])).toBe("codex");
    expect(String(spy.mock.calls[0][0])).toMatch(/claude CLI not available/);
  });

  it("default config mode is solo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aog-cfg-"));
    try {
      expect((await loadConfig(dir)).defaults.mode).toBe("solo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("aog_build with default config", () => {
  it("makes exactly one agent call, to claude", async () => {
    const { m, fakes } = await managerWithFakes(root);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await handleBuild({ task: "add a health endpoint" }, m, {} as any);
    expect(totalCalls(fakes)).toBe(1);
    expect(fakes.claude.calls).toHaveLength(1);
    expect(mockRun).not.toHaveBeenCalled();
    expect(result.mode).toBe("solo");
  });

  it("task_type GENERATE still goes to claude in solo", async () => {
    const { m, fakes } = await managerWithFakes(root);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await handleBuild({ task: "x", task_type: "GENERATE" }, m, {} as any);
    expect(fakes.claude.calls).toHaveLength(1);
    expect(fakes.codex.calls).toHaveLength(0);
  });

  it("mode: council still runs the council path", async () => {
    const { m } = await managerWithFakes(root);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await handleBuild({ task: "x", mode: "council" }, m, {} as any);
    expect(mockRun).toHaveBeenCalledOnce();
    expect(mockRun.mock.calls[0][0].agents).toEqual(["claude", "codex", "gemini"]);
    expect(result.mode).toBe("council");
  });
});

describe("machine-wide ledger location", () => {
  it("lives under AOG_HOME (default ~/.aog), not the project", async () => {
    const { m } = await managerWithFakes(root);
    expect(m.ledger.logPath).toBe(join(ledgerHome, "usage.jsonl"));
  });
});

describe("budget enforced at AgentManager.spawn", () => {
  it("with a config cap of 5, a sixth gemini call is refused with a clear message and never spawned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aog-mgr-"));
    try {
      process.env.AOG_HOME = mkdtempSync(join(dir, "home-"));
      // Spacing off so the test does not sleep. No default cap since 2026-12-14, so the file sets one.
      const { m, fakes } = await managerWithFakes(dir, "budget:\n  preset: balanced\n  max_calls_per_day:\n    gemini: 5\n  min_interval_seconds:\n    gemini: 0\n");
      const results: AgentResult[] = [];
      for (let i = 0; i < 6; i++) {
        results.push(await m.spawn("gemini", { prompt: "q", cwd: dir, taskId: `t${i}`, purpose: "research" }));
      }
      expect(fakes.gemini.calls).toHaveLength(5);
      expect(results[5].status).toBe("over_budget");
      expect(results[5].result).toMatch(/^over budget: gemini daily cap reached, 5\/5 calls today \(cap from budget\.max_calls_per_day\.gemini in aog\.config\.yaml/);
      expect(results[5].budget?.cap_source).toBe("budget.max_calls_per_day.gemini in aog.config.yaml");
    } finally {
      process.env.AOG_HOME = ledgerHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

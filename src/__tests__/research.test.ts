import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, AgentResult, AogConfig } from "../agents/types.js";

vi.mock("../council/pipeline.js", () => ({
  runCouncilPipeline: vi.fn(),
}));
vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { runCouncilPipeline } from "../council/pipeline.js";
import { _resetNoticesForTests } from "../utils/notices.js";
import { handleResearch } from "../tools/research.js";

const mockRun = runCouncilPipeline as unknown as ReturnType<typeof vi.fn>;

interface MockAgentManager {
  getAvailableAgents(): AgentId[];
  isAvailable(a: AgentId): boolean;
  getConfig(): AogConfig | null;
  binaryFor(a: AgentId): string;
  geminiQuota: ReturnType<typeof vi.fn>;
  spawn: ReturnType<typeof vi.fn>;
}

interface MockWorktreeManager {
  create: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}

function makeAgentManager(opts: {
  available?: AgentId[];
  configMode?: "council" | "solo";
}): MockAgentManager {
  const available = opts.available ?? ["claude", "codex", "gemini"];
  const set = new Set(available);
  return {
    getAvailableAgents: () => [...available],
    isAvailable: (a) => set.has(a),
    getConfig: () =>
      ({ defaults: { mode: opts.configMode ?? "council" } } as AogConfig),
    binaryFor: (a) => (a === "gemini" ? "agy" : a),
    geminiQuota: vi.fn().mockResolvedValue({
      ok: true,
      gemini: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-09T04:00:00Z" }],
      exhausted: null,
    }),
    spawn: vi.fn().mockResolvedValue({
      taskId: "abc",
      agent: "gemini",
      model: "any",
      status: "completed",
      duration_ms: 800,
      result: "Node 26 is the active LTS [1].\n\n## Sources\n1. https://nodejs.org/en/about/previous-releases\n\nSUMMARY:\nline one\nline two\nline three\nline four\nline five",
      cost: { usd: null, tokens_in: null, tokens_out: null },
      changes: null,
      tests: null,
      session: { id: "x", resumable: false },
    } satisfies AgentResult),
  };
}

const noopWorktree: MockWorktreeManager = {
  create: vi.fn().mockResolvedValue({ path: "/tmp/x", branch: "aog/test/x" }),
  remove: vi.fn().mockResolvedValue(undefined),
};

let scratch: string;
const origCwd = process.cwd();

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "aog-research-"));
  process.chdir(scratch);
});

afterAll(() => {
  process.chdir(origCwd);
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  mockRun.mockReset();
  _resetNoticesForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});

  mockRun.mockResolvedValue({
    status: "success",
    chairman: "claude",
    participated: ["claude", "codex", "gemini"],
    failed: [],
    filesChanged: ["research/how-rate-limits-work.md"],
    mergedFrom: { "research/how-rate-limits-work.md": "claude" },
    outputPath: "research/how-rate-limits-work.md",
    durationMs: 2200,
    implementations: {},
    reviews: {},
    synthesis: null,
    testsRan: false,
  });
});

describe("aog_research council/solo dispatch", () => {
  it("R1: council with all 3 CLIs → fans out, chairman merges", async () => {
    const am = makeAgentManager({});
    const result = await handleResearch(
      { question: "how do rate limits work?" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(mockRun).toHaveBeenCalledOnce();
    expect(mockRun.mock.calls[0][0].operation).toBe("research");
    expect(mockRun.mock.calls[0][0].agents).toEqual(["claude", "codex", "gemini"]);
    expect(mockRun.mock.calls[0][0].outputPath).toMatch(/^research\/.*\.md$/);
    expect(result.mode).toBe("council");
    expect(result.chairman).toBe("claude");
  });

  it("R2: solo defaults to Gemini (agy), read-only; AOG writes the file with sources", async () => {
    const am = makeAgentManager({});
    const result = await handleResearch(
      { question: "Which Node line is LTS?", mode: "solo" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(mockRun).not.toHaveBeenCalled();
    expect(am.spawn).toHaveBeenCalledOnce();
    expect(am.spawn.mock.calls[0][0]).toBe("gemini");
    expect(am.spawn.mock.calls[0][1]).toMatchObject({ readOnly: true, allowPermissionBypass: false, purpose: "research" });
    expect(result.output_path).toBe("research/which-node-line-is-lts.md");
    expect(result.summary).toEqual(["line one", "line two", "line three", "line four", "line five"]);
    expect(result.sources).toBe(1);
    const doc = readFileSync(join(scratch, "research", "which-node-line-is-lts.md"), "utf-8");
    expect(doc).toContain("# Which Node line is LTS?");
    expect(doc).toContain("Researched by gemini via agy");
    expect(doc).toContain("https://nodejs.org/en/about/previous-releases");
    expect(doc).not.toContain("SUMMARY:");
  });

  it("R3: solo with agy missing → fails fast with a one-line reason, no fallback, no spawn", async () => {
    const am = makeAgentManager({ available: ["claude"] });
    const result = await handleResearch(
      { question: "x?", mode: "solo" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(am.spawn).not.toHaveBeenCalled();
    expect(result.status).toBe("unavailable");
    expect(String(result.error)).toMatch(/^agy not available/);
    expect(String(result.error)).not.toContain("\n");
  });

  it("R3b: agy signed out → one-line failure, no file written", async () => {
    const am = makeAgentManager({});
    am.spawn.mockResolvedValueOnce({
      taskId: "abc", agent: "gemini", model: "default", status: "failed", duration_ms: 400,
      result: "agy is not signed in: run `agy` once in a terminal to sign in. (Not signed in.)",
      cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
      session: { id: "x", resumable: false },
    } satisfies AgentResult);
    const result = await handleResearch(
      { question: "signed out question", mode: "solo" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(result.status).toBe("failed");
    expect(String(result.error)).toMatch(/^agy is not signed in/);
    expect(existsSync(join(scratch, "research", "signed-out-question.md"))).toBe(false);
  });

  it("R3d: agy preflight (agy usage) fails → one-line reason, no model call", async () => {
    const am = makeAgentManager({});
    am.geminiQuota.mockResolvedValueOnce({ ok: false, kind: "auth", error: "agy is not signed in: run `agy` once in a terminal to sign in. (Not signed in.)" });
    const result = await handleResearch(
      { question: "x?", mode: "solo" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(am.spawn).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(String(result.error)).toMatch(/^agy is not signed in/);
  });

  it("R3d2: unreadable agy usage output → one-time notice, research goes ahead", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const am = makeAgentManager({});
    am.geminiQuota.mockResolvedValue({ ok: false, kind: "unknown", error: "agy usage: no Gemini quota group in the output (format changed?)" });
    const ask = () =>
      handleResearch(
        { question: "unreadable usage?", mode: "solo" },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        am as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        noopWorktree as any
      );
    const result = await ask();
    await ask();
    expect(am.spawn).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("completed");
    const notices = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("Could not read `agy usage --json`"));
    expect(notices).toHaveLength(1);
  });

  it("R3e: Gemini quota at 0% → refused before calling", async () => {
    const am = makeAgentManager({});
    const bucket = { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-09T04:00:00Z" };
    am.geminiQuota.mockResolvedValueOnce({ ok: true, gemini: [bucket], exhausted: bucket });
    const result = await handleResearch(
      { question: "x?", mode: "solo" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(am.spawn).not.toHaveBeenCalled();
    expect(String(result.error)).toBe("agy quota exhausted: Gemini 5h limit at 0%, resets 2026-12-09T04:00:00Z. Not called.");
  });

  it("R3f: preflight runs only for the gemini seat", async () => {
    const am = makeAgentManager({});
    await handleResearch(
      { question: "x?", mode: "solo", agent: "codex" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(am.geminiQuota).not.toHaveBeenCalled();
    expect(am.spawn.mock.calls[0][0]).toBe("codex");
  });

  it("R3c: default config (no mode) runs solo, not council", async () => {
    const am = makeAgentManager({});
    am.getConfig = () => null;
    const result = await handleResearch(
      { question: "default mode?" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(mockRun).not.toHaveBeenCalled();
    expect(result.mode).toBe("solo");
  });

  it("R4: council with only Codex installed → falls back to solo with Codex + notice", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const am = makeAgentManager({ available: ["codex"] });
    const result = await handleResearch(
      { question: "x?" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(mockRun).not.toHaveBeenCalled();
    expect(am.spawn).toHaveBeenCalledOnce();
    expect(am.spawn.mock.calls[0][0]).toBe("codex");
    const printed = stderr.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toMatch(/Council mode requires 2\+ CLIs/);
    expect(result.mode).toBe("solo");
  });

  it("R5: council passes custom output_path through to pipeline", async () => {
    const am = makeAgentManager({});
    await handleResearch(
      { question: "x?", output_path: "docs/notes.md" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      am as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      noopWorktree as any
    );
    expect(mockRun.mock.calls[0][0].outputPath).toBe("docs/notes.md");
  });
});

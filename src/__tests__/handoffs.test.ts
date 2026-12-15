import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, AgentResult } from "../agents/types.js";

vi.mock("../utils/session.js", () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
}));

import { handleConsult, buildConsultPrompt } from "../tools/consult.js";
import {
  handleImage,
  buildImagePrompt,
  buildGeminiImagePrompt,
  findGeneratedImage,
  findAgyImage,
  IMAGE_TOOL_UNAVAILABLE,
} from "../tools/image.js";
import { handleUsage } from "../tools/usage.js";
import { extractSummary, extractUrls } from "../tools/handoff.js";
import { UsageLedger, resolveBudget } from "../utils/budget.js";

function result(agent: AgentId, text: string, extra: Partial<AgentResult> = {}): AgentResult {
  return {
    taskId: "t", agent, model: "default", status: "completed", duration_ms: 1200, result: text,
    cost: { usd: null, tokens_in: null, tokens_out: null }, changes: null, tests: null,
    session: { id: "t", resumable: false }, ...extra,
  };
}

function manager(available: AgentId[], spawnResult: AgentResult) {
  return {
    isAvailable: (a: AgentId) => available.includes(a),
    binaryFor: (a: AgentId) => (a === "gemini" ? "agy" : a),
    spawn: vi.fn().mockResolvedValue(spawnResult),
  };
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "aog-handoff-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));

describe("summary + url helpers", () => {
  it("splits on SUMMARY: and returns N lines, stripping bullets", () => {
    const { body, summary } = extractSummary("Verdict: ship it.\n\nReasons...\n\nSUMMARY:\n- one\n2. two\nthree\nfour", 3);
    expect(body).toBe("Verdict: ship it.\n\nReasons...");
    expect(summary).toEqual(["one", "two", "three"]);
  });

  it("accepts a '## Summary' heading and inline 'Summary: text'", () => {
    expect(extractSummary("body\n## Summary\na\nb", 2).summary).toEqual(["a", "b"]);
    expect(extractSummary("body\nSummary: a\nb", 2).summary).toEqual(["a", "b"]);
  });

  it("does not treat a body line starting with 'Summary of' as the marker", () => {
    const { body, summary } = extractSummary("Summary of findings below\nx\ny", 2);
    expect(body).toContain("Summary of findings");
    expect(summary).toEqual(["Summary of findings below", "x"]);
  });

  it("falls back to the first N lines when there is no marker", () => {
    expect(extractSummary("# Title\nfirst\nsecond\nthird", 2).summary).toEqual(["first", "second"]);
  });

  it("extracts unique URLs without trailing punctuation", () => {
    expect(extractUrls("see https://a.example/x. and (https://b.example/y) and https://a.example/x")).toEqual([
      "https://a.example/x",
      "https://b.example/y",
    ]);
  });
});

describe("aog_consult", () => {
  it("defaults to codex, read-only, one call; returns answer + 3-line summary", async () => {
    const am = manager(["codex"], result("codex", "Don't do it: the migration is irreversible.\n\nSUMMARY:\nRisky.\nNo rollback.\nAdd a backup first."));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleConsult({ question: "Should I drop the column?" }, am as any, undefined, root);
    expect(am.spawn).toHaveBeenCalledOnce();
    const [agent, opts] = am.spawn.mock.calls[0];
    expect(agent).toBe("codex");
    expect(opts).toMatchObject({ readOnly: true, allowPermissionBypass: false, purpose: "consult", cwd: root });
    expect(r).toMatchObject({
      status: "completed",
      agent: "codex",
      answer: "Don't do it: the migration is irreversible.",
      summary: ["Risky.", "No rollback.", "Add a backup first."],
    });
  });

  it("inlines a small context file", async () => {
    writeFileSync(join(root, "plan.md"), "Step 1: drop column");
    const am = manager(["codex"], result("codex", "ok\nSUMMARY:\na\nb\nc"));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await handleConsult({ question: "q", context_file: "plan.md" }, am as any, undefined, root);
    const prompt: string = am.spawn.mock.calls[0][1].prompt;
    expect(prompt).toContain("## Context: plan.md");
    expect(prompt).toContain("Step 1: drop column");
    expect(prompt).toMatch(/Do not create, edit or delete any files/);
  });

  it("references a large context file by path for codex", () => {
    const p = buildConsultPrompt("q", { path: "big.log", content: null });
    expect(p).toContain("Read it from big.log");
  });

  it("unavailable agent → one-line failure, no spawn", async () => {
    const am = manager([], result("codex", ""));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleConsult({ question: "q" }, am as any, undefined, root);
    expect(am.spawn).not.toHaveBeenCalled();
    expect(r.status).toBe("unavailable");
    expect(String(r.error)).toMatch(/^codex not available/);
  });

  it("over budget passes through as a clear result", async () => {
    const am = manager(["codex"], result("codex", "over budget: codex has used 10/10 calls today (preset balanced). Not called.", { status: "over_budget", duration_ms: 0 }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleConsult({ question: "q" }, am as any, undefined, root);
    expect(r.status).toBe("over_budget");
    expect(String(r.error)).toMatch(/^over budget: codex/);
  });
});

describe("aog_image", () => {
  const thread = "01a257eb-653b-71c0-a693-1b3e72c83142";
  let codexHome: string;

  beforeAll(() => {
    codexHome = mkdtempSync(join(tmpdir(), "aog-codexhome-"));
    const dir = join(codexHome, "generated_images", thread);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "exec-1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  });
  afterAll(() => rmSync(codexHome, { recursive: true, force: true }));

  it("prompt forbids the API-key fallback and file copying", () => {
    const p = buildImagePrompt("a blue circle");
    expect(p).toContain("OPENAI_API_KEY");
    expect(p).toContain(IMAGE_TOOL_UNAVAILABLE);
    expect(p).toContain("Do not copy, move or edit any files");
  });

  it("finds the newest image under generated_images/<thread_id>/", async () => {
    expect(await findGeneratedImage(codexHome, thread)).toMatch(/exec-1\.png$/);
    expect(await findGeneratedImage(codexHome, "missing")).toBeNull();
  });

  it("runs codex in a scratch folder and copies the image to out_path", async () => {
    const am = manager(["codex"], result("codex", "A blue circle on white.", { session: { id: thread, resumable: true } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleImage({ prompt: "a blue circle", out_path: "assets/circle.png" }, am as any, undefined, root, codexHome);
    expect(am.spawn).toHaveBeenCalledOnce();
    const opts = am.spawn.mock.calls[0][1];
    expect(opts).toMatchObject({ readOnly: false, purpose: "image" });
    expect(opts.cwd).not.toBe(root);
    expect(existsSync(opts.cwd)).toBe(false); // scratch removed afterwards
    expect(r).toMatchObject({ status: "completed", path: "assets/circle.png", bytes: 7 });
    expect(readFileSync(join(root, "assets", "circle.png")).length).toBe(7);
  });

  it("fails clearly when no image was produced", async () => {
    const am = manager(["codex"], result("codex", "done", { session: { id: "no-such-thread", resumable: true } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleImage({ prompt: "x", out_path: "a.png" }, am as any, undefined, root, codexHome);
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/no image was found in generated_images\/no-such-thread/);
  });

  it("reports when the built-in image tool is unavailable", async () => {
    const am = manager(["codex"], result("codex", IMAGE_TOOL_UNAVAILABLE, { session: { id: thread, resumable: true } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleImage({ prompt: "x", out_path: "b.png" }, am as any, undefined, root, codexHome);
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/built-in image tool is unavailable/);
  });

  it("defaults to codex with the codex prompt when no agent is given", async () => {
    const am = manager(["codex", "gemini"], result("codex", "A circle.", { session: { id: thread, resumable: true } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await handleImage({ prompt: "a blue circle", out_path: "assets/default.png" }, am as any, undefined, root, codexHome);
    expect(am.spawn.mock.calls[0][0]).toBe("codex");
    expect(am.spawn.mock.calls[0][1].prompt).toBe(buildImagePrompt("a blue circle"));
    expect(r).toMatchObject({ status: "completed", agent: "codex" });
  });
});

describe("aog_image with agent: gemini", () => {
  const conv = "00000000-0000-4000-8000-00000000a6e1";
  let agyDir: string;
  let codexHome: string;

  beforeAll(() => {
    agyDir = mkdtempSync(join(tmpdir(), "aog-agyhome-"));
    codexHome = mkdtempSync(join(tmpdir(), "aog-codexhome-"));
    const dir = join(agyDir, "brain", conv);
    mkdirSync(join(dir, ".system_generated", "logs", "media"), { recursive: true });
    writeFileSync(join(dir, "blue_circle_1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 1, 2]));
    // agy's own copy under .system_generated is not the artifact
    writeFileSync(join(dir, ".system_generated", "logs", "media", "step_6_media_0.jpg"), Buffer.from([0xff, 0xd8]));
  });
  afterAll(() => {
    rmSync(agyDir, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  });

  const run = (am: ReturnType<typeof manager>, args: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handleImage({ prompt: "a blue circle", out_path: "assets/g.png", ...args } as any, am as any, undefined, root, codexHome, agyDir);

  it("prompt asks for built-in generation only and no file handling", () => {
    const p = buildGeminiImagePrompt("a blue circle");
    expect(p).toContain(IMAGE_TOOL_UNAVAILABLE);
    expect(p).toContain("Do not run terminal commands");
    expect(p).toContain("Do not create, copy, move or edit any files");
    expect(p.endsWith("a blue circle")).toBe(true);
  });

  it("finds the artifact in brain/<conversation_id>/, not agy's .system_generated copy", async () => {
    expect(await findAgyImage(agyDir, conv)).toMatch(/blue_circle_1\.jpg$/);
    expect(await findAgyImage(agyDir, "missing")).toBeNull();
  });

  it("runs the gemini seat for the image and copies it to out_path", async () => {
    const am = manager(["codex", "gemini"], result("gemini", "A blue circle.", { session: { id: conv, resumable: true } }));
    const r = await run(am, { agent: "gemini" });
    expect(am.spawn).toHaveBeenCalledOnce();
    const [agent, opts] = am.spawn.mock.calls[0];
    expect(agent).toBe("gemini");
    expect(opts).toMatchObject({ readOnly: false, purpose: "image", prompt: buildGeminiImagePrompt("a blue circle") });
    expect(opts.effort).toBeUndefined();
    expect(existsSync(opts.cwd)).toBe(false);
    expect(r).toMatchObject({ status: "completed", agent: "gemini", path: "assets/g.png", bytes: 5 });
    expect(String(r.warnings)).toMatch(/Image is \.jpg/);
    expect(readFileSync(join(root, "assets", "g.png")).length).toBe(5);
  });

  it("ignores effort for gemini and says so", async () => {
    const am = manager(["gemini"], result("gemini", "ok", { session: { id: conv, resumable: true } }));
    const r = await run(am, { agent: "gemini", effort: "high", out_path: "assets/g2.jpg" });
    expect(am.spawn.mock.calls[0][1].effort).toBeUndefined();
    expect(String(r.warnings)).toMatch(/effort applies to codex only/);
  });

  it("passes a closed seat through untouched (disabled by hand)", async () => {
    const am = manager(["gemini"], result("gemini", "", { status: "disabled", error: "gemini is disabled in aog.config.yaml" }));
    const r = await run(am, { agent: "gemini" });
    expect(r.status).toBe("disabled");
    expect(String(r.error)).toMatch(/disabled/);
  });

  it("fails clearly when agy saved no image", async () => {
    const am = manager(["gemini"], result("gemini", "done", { session: { id: "no-such-conv", resumable: true } }));
    const r = await run(am, { agent: "gemini" });
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/agy finished but no image was found in brain\/no-such-conv/);
  });

  it("reports when agy's image generation is unavailable", async () => {
    const am = manager(["gemini"], result("gemini", IMAGE_TOOL_UNAVAILABLE, { session: { id: conv, resumable: true } }));
    const r = await run(am, { agent: "gemini" });
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/agy reports its built-in image generation is unavailable/);
  });

  it("refuses gemini images when the seat is not agy", async () => {
    const am = { ...manager(["gemini"], result("gemini", "x")), binaryFor: () => "gemini" };
    const r = await run(am, { agent: "gemini" });
    expect(am.spawn).not.toHaveBeenCalled();
    expect(r.status).toBe("failed");
    expect(String(r.error)).toMatch(/need the agy CLI/);
  });

  it("is unavailable when agy is not installed", async () => {
    const am = manager(["codex"], result("gemini", "x"));
    const r = await run(am, { agent: "gemini" });
    expect(am.spawn).not.toHaveBeenCalled();
    expect(r.status).toBe("unavailable");
  });

  it("rejects any other agent", async () => {
    const am = manager(["claude"], result("claude", "x"));
    await expect(run(am, { agent: "claude" })).rejects.toThrow(/agent must be "codex" or "gemini"/);
  });
});

describe("aog_usage", () => {
  it("reports today's calls (uncapped by default) without calling any agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aog-usage-"));
    try {
      const ledger = new UsageLedger(dir, resolveBudget());
      await ledger.run("codex", { binary: "codex", purpose: "consult", options: { prompt: "", cwd: "", taskId: "t" } }, async () => result("codex", "ok"));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = await handleUsage({ ledger } as any);
      expect(r.preset).toBe("balanced");
      expect(r.summary).toEqual([
        "claude: 0 calls today, uncapped (AOG default: no cap)",
        "codex: 1 calls today, uncapped (AOG default: no cap), ≥10s apart",
        "gemini: 0 calls today, uncapped (AOG default: no cap), ≥30s apart",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

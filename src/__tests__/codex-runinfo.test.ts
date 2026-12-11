/**
 * CodexSpawner.spawn reads the model and effort that ran from the rollout
 * of its own thread. runCli is mocked: no live codex call.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const THREAD = "01a25fa0-9d23-75a2-a1f6-a901878b527b";
const runCli = vi.fn();
vi.mock("../utils/cli.js", () => ({
  runCli: (...a: unknown[]) => runCli(...a),
  detectCli: vi.fn().mockResolvedValue("codex-cli 0.174.0"),
}));

import { CodexSpawner, buildCodexArgs } from "../agents/codex.js";

const here = dirname(fileURLToPath(import.meta.url));
const execOut = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD }),
  JSON.stringify({ type: "item.completed", item: { id: "i0", type: "agent_message", text: "Looks right." } }),
  JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 3 } }),
].join("\n");

let home: string;
class TestCodex extends CodexSpawner {
  home() {
    return home;
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aog-codex-spawn-"));
  runCli.mockReset();
  runCli.mockImplementation(async (_bin: string, args: string[]) =>
    args[0] === "mcp" ? { stdout: "[]", exitCode: 0 } : { stdout: execOut, stderr: "", exitCode: 0 }
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("CodexSpawner records what ran", () => {
  it("stamps model and effort from the thread's rollout", async () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const dir = join(home, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rollout-x-${THREAD}.jsonl`), readFileSync(join(here, "fixtures", "codex-rollout-head.jsonl"), "utf-8"));

    const r = await new TestCodex().spawn({ prompt: "q", cwd: home, taskId: "t", readOnly: true, effort: "xhigh" });
    expect(r.status).toBe("completed");
    expect(r.model).toBe("gpt-6.2-astra");
    expect(r.ran).toEqual({ model: "gpt-6.2-astra", effort: "xhigh", source: "codex rollout turn_context" });
    const execArgs = runCli.mock.calls.find((c) => c[1][0] === "exec")![1] as string[];
    expect(execArgs).toEqual(buildCodexArgs({ prompt: "q", cwd: home, taskId: "t", readOnly: true, effort: "xhigh" }));
  });

  it("without a rollout the call still succeeds and says the model was not reported", async () => {
    const r = await new TestCodex().spawn({ prompt: "q", cwd: home, taskId: "t", readOnly: true });
    expect(r.status).toBe("completed");
    expect(r.model).toBe("default");
    expect(r.ran).toEqual({ model: null, effort: null, source: "not reported: no codex rollout found for the thread" });
  });
});

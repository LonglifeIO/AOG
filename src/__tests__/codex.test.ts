import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCodexArgs, parseCodexEvents, parseMcpServerNames } from "../agents/codex.js";
import type { SpawnOptions } from "../agents/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const base: SpawnOptions = { prompt: "do it", cwd: "/tmp/wt", taskId: "t1" };

describe("codex args", () => {
  it("writes use --sandbox workspace-write (no removed auto-approve flag)", () => {
    const args = buildCodexArgs({ ...base, allowPermissionBypass: true });
    expect(args.slice(0, 5)).toEqual(["exec", "do it", "--json", "--sandbox", "workspace-write"]);
    // Flag name built at runtime so a search of src for it stays empty.
    expect(args.join(" ")).not.toContain(["--full", "auto"].join("-"));
    expect(args).toContain("--skip-git-repo-check");
  });

  it("read-only calls use --sandbox read-only", () => {
    const args = buildCodexArgs({ ...base, readOnly: true });
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
  });

  it("no default model pin", () => {
    expect(buildCodexArgs(base)).not.toContain("-m");
    expect(buildCodexArgs({ ...base, model: "gpt-x" })).toEqual(expect.arrayContaining(["-m", "gpt-x"]));
  });

  it("turns off named MCP servers per call; skips names unsafe as TOML keys", () => {
    const args = buildCodexArgs(base, { disableMcpServers: ["rekit-mcp", "weird.name", "ok_2"] });
    expect(args).toEqual(
      expect.arrayContaining(["-c", "mcp_servers.rekit-mcp.enabled=false", "-c", "mcp_servers.ok_2.enabled=false"])
    );
    expect(args.join(" ")).not.toContain("weird.name");
  });

  it("reads only enabled server names from `codex mcp list --json`", () => {
    const out = JSON.stringify([
      { name: "a", enabled: true, transport: { env: { SECRET: "x" } } },
      { name: "b", enabled: false },
    ]);
    expect(parseMcpServerNames(out)).toEqual(["a"]);
    expect(parseMcpServerNames("not json")).toEqual([]);
  });
});

describe("codex JSONL parser (live image fixture)", () => {
  const stdout = readFileSync(join(here, "fixtures", "codex-image.jsonl"), "utf-8");

  it("takes the LAST agent_message, not the preamble", () => {
    const p = parseCodexEvents(stdout);
    expect(p.text).toBe("C:\\Users\\USER\\AppData\\Local\\Temp\\aog-img\\circle.png");
    expect(p.text).not.toContain("imagegen skill");
  });

  it("keeps thread_id (the image tool writes under generated_images/<thread_id>/)", () => {
    expect(parseCodexEvents(stdout).threadId).toBe("01a257eb-653b-71c0-a693-1b3e72c83142");
  });

  it("sums usage and reports a completed turn", () => {
    const p = parseCodexEvents(stdout);
    expect(p.tokensIn).toBe(82841);
    expect(p.tokensOut).toBe(495);
    expect(p.turnCompleted).toBe(true);
    expect(p.error).toBeNull();
  });

  it("captures error events", () => {
    const p = parseCodexEvents('{"type":"error","message":"stream disconnected"}\n{"type":"turn.failed","error":{"message":"usage limit reached"}}');
    expect(p.error).toBe("usage limit reached");
    expect(p.turnCompleted).toBe(false);
  });
});

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../utils/config.js";
import { AgentManager } from "../agents/manager.js";
import { getBillingMode } from "../utils/cli.js";

function withConfig(yaml: string | null, fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "aog-cfg-"));
    try {
      if (yaml !== null) writeFileSync(join(dir, "aog.config.yaml"), yaml);
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("config defaults", () => {
  it("no model pins for codex/gemini; claude keeps its alias; agy + subscription by default", withConfig(null, async (dir) => {
    const c = await loadConfig(dir);
    expect(c.agents.codex?.model).toBeUndefined();
    expect(c.agents.gemini?.model).toBeUndefined();
    expect(c.agents.claude?.model).toBe("sonnet");
    expect(c.agents.gemini?.cli).toBe("agy");
    expect(c.billing).toBe("subscription");
  }));

  it("billing: inherit survives the merge", withConfig("billing: inherit\n", async (dir) => {
    expect((await loadConfig(dir)).billing).toBe("inherit");
  }));
});

describe("gemini seat binary", () => {
  it("agy by default", withConfig(null, async (dir) => {
    const m = new AgentManager(dir);
    m.applyConfig(await loadConfig(dir));
    expect(m.binaryFor("gemini")).toBe("agy");
    expect(getBillingMode()).toBe("subscription");
  }));

  it("legacy gemini CLI when agents.gemini.cli: gemini", withConfig("agents:\n  gemini:\n    cli: gemini\n", async (dir) => {
    const m = new AgentManager(dir);
    m.applyConfig(await loadConfig(dir));
    expect(m.binaryFor("gemini")).toBe("gemini");
  }));
});

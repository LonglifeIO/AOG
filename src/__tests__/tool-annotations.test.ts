import { describe, it, expect, vi, beforeAll } from "vitest";

// Capture the real McpServer that createServer builds, then list its tools over an
// in-memory MCP connection: this is what Claude Code receives.
const h = vi.hoisted(() => ({ server: null as unknown }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", async (orig) => {
  const mod = await orig<typeof import("@modelcontextprotocol/sdk/server/mcp.js")>();
  class CapturedServer extends mod.McpServer {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      super(...(args as [any, any]));
      h.server = this;
    }
  }
  return { ...mod, McpServer: CapturedServer };
});
// No CLI detection or config reads in a unit test.
vi.mock("../agents/manager.js", () => ({
  AgentManager: class {
    async initialize() {}
    async refreshConfig() {}
    getAvailableAgents() {
      return [];
    }
  },
}));
vi.mock("../worktree/manager.js", () => ({ WorktreeManager: class {} }));

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, TOOL_ANNOTATIONS } from "../server.js";

describe("tool annotations (what Claude Code reads to run calls side by side)", () => {
  let tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;

  beforeAll(async () => {
    await createServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await (h.server as McpServer).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    tools = (await client.listTools()).tools;
    await client.close();
  });

  it("marks aog_consult, aog_usage and aog_status read-only", () => {
    for (const name of ["aog_consult", "aog_usage", "aog_status"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
    }
  });

  it("does not mark tools that write files or edit code", () => {
    for (const name of ["aog_research", "aog_image", "aog_build", "aog_synthesize", "aog_pipeline", "aog_cancel", "aog_council"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).not.toBe(true);
    }
  });

  it("annotates exactly the tools in TOOL_ANNOTATIONS", () => {
    const marked = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
    expect(marked).toEqual(Object.keys(TOOL_ANNOTATIONS).sort());
  });
});

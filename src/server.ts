import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AgentManager } from "./agents/manager.js";
import { WorktreeManager } from "./worktree/manager.js";
import { ProgressReporter } from "./interaction/progress.js";
import { handlePipeline } from "./tools/pipeline.js";
import { handleStatus } from "./tools/status.js";
import { handleCancel } from "./tools/cancel.js";
import { handleBuild } from "./tools/build.js";
import { handleSynthesize } from "./tools/synthesize.js";
import { handleResearch, researchMode, soloResearchOutput } from "./tools/research.js";
import { MAX_WAIT_SECONDS, outputKey, startJob, withOutputClaim } from "./tools/background.js";
import { handleConsult } from "./tools/consult.js";
import { handleImage } from "./tools/image.js";
import { handleUsage } from "./tools/usage.js";
import { noticeOnce } from "./utils/notices.js";
import { EFFORT_LEVELS, type AgentId } from "./agents/types.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** From package.json (one level up from both src/ and dist/), so it can't drift. */
export const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
})();
const VERSION = SERVER_VERSION;

/**
 * Forward a v1.x `aog_council` call to the new `aog_build` with
 * mode='council', emitting a one-time deprecation notice. Exported for
 * testability.
 */
export async function forwardDeprecatedCouncil(
  args: {
    task?: string;
    task_file?: string;
    agents?: AgentId[];
    chairman?: AgentId | "best-scorer";
    run_tests?: boolean;
    test_command?: string;
    timeout?: number;
  },
  agentManager: AgentManager,
  worktreeManager: WorktreeManager,
  progress?: ProgressReporter
): Promise<Record<string, unknown>> {
  noticeOnce(
    "deprecation-aog-council",
    `[aog] "aog_council" is deprecated; use "aog_build" with mode: "council". Forwarding now. Removed in v4.0.0.`
  );
  return handleBuild(
    {
      task: args.task,
      task_file: args.task_file,
      mode: "council",
      agents: args.agents,
      chairman: args.chairman,
      run_tests: args.run_tests,
      test_command: args.test_command,
      timeout: args.timeout,
    },
    agentManager,
    worktreeManager,
    progress
  );
}

// === Shared council param shape (used in build/research/synthesize) ===

const COUNCIL_MODE = z.enum(["council", "solo"]);
const AGENT_ID = z.enum(["claude", "codex", "gemini"]);
const SYNTHESIS_STRATEGY = z.enum(["best-wins", "chairman-merge", "auto"]);
const CHAIRMAN = z.union([AGENT_ID, z.literal("best-scorer")]);

/** Per-call timeout (ms): 10 s to 60 min. One attempt; AOG never retries. */
export const HANDOFF_TIMEOUT = z.number().int().min(10_000).max(3_600_000);
const EFFORT = z.enum(EFFORT_LEVELS);

// === Tool schemas ===

const BuildSchema = {
  task: z.string().optional().describe("What to build (provide this OR task_file)"),
  task_file: z.string().optional().describe("Path to file containing the task description"),

  mode: COUNCIL_MODE
    .optional()
    .describe("solo (default) = one agent (claude unless `agent` is set). council = every available CLI in parallel + chairman synthesis."),

  // Council params
  agents: z
    .array(AGENT_ID)
    .optional()
    .describe("Restrict the council to a subset of CLIs (default: all available)."),
  chairman: CHAIRMAN
    .optional()
    .describe("Chairman for council synthesis. Default: claude if installed, else best-scorer."),
  synthesis_strategy: SYNTHESIS_STRATEGY
    .optional()
    .describe("auto (default), best-wins, or chairman-merge."),
  run_tests: z.boolean().optional().describe("Run tests per worktree (default: true if package.json exists, else false)."),
  test_command: z.string().optional().describe("Test command (default: npm test)"),

  // Solo params
  agent: AGENT_ID
    .optional()
    .describe("Force a specific agent in solo mode."),
  task_type: z
    .enum(["IMPLEMENT", "REFACTOR", "REVIEW", "RESEARCH", "MIGRATE", "GENERATE", "DEBUG", "ANALYZE"])
    .optional()
    .describe("Recorded for solo mode (all task types go to claude unless `agent` is set). Ignored in council mode."),

  // Shared
  use_worktree: z.boolean().optional().describe("Worktree isolation in solo mode (council always uses worktrees)."),
  model: z.string().optional(),
  max_turns: z.number().int().min(1).max(100).optional(),
  max_budget_usd: z.number().min(0).max(50).optional(),
  timeout: HANDOFF_TIMEOUT.optional(),
};

const ResearchSchema = {
  question: z.string().optional().describe("Research question (provide this OR task_file)"),
  task_file: z.string().optional(),

  mode: COUNCIL_MODE.optional(),

  agents: z.array(AGENT_ID).optional(),
  chairman: CHAIRMAN.optional(),
  synthesis_strategy: SYNTHESIS_STRATEGY.optional(),

  agent: AGENT_ID
    .optional()
    .describe("Solo-mode agent. Default: gemini via agy (web-grounded). No fallback. Ignored in council mode."),

  output_path: z.string().optional().describe("Default: research/{slug}.md"),
  scope_paths: z.array(z.string()).optional(),
  model: z.string().optional(),
  max_turns: z.number().int().min(1).max(100).optional(),
  max_budget_usd: z.number().min(0).max(50).optional(),
  timeout: HANDOFF_TIMEOUT.optional(),
  background: z
    .boolean()
    .optional()
    .describe(
      "Solo research only. Run in the background: return a task_id at once and collect the result later with aog_status { task_id, wait_seconds }. " +
      "Use it to run this beside consults in the same turn. Default false."
    ),
};

const SynthesizeSchema = {
  research_dir: z.string().optional().describe("Directory containing research files. Defaults to 'research/'."),
  output_path: z.string().optional().describe("Default: docs/IMPLEMENTATION-PLAN.md"),
  task: z.string().optional().describe("Optional steering context for the synthesis"),
  task_file: z.string().optional(),

  mode: COUNCIL_MODE.optional(),

  agents: z.array(AGENT_ID).optional(),
  chairman: CHAIRMAN.optional(),
  synthesis_strategy: SYNTHESIS_STRATEGY.optional(),

  agent: AGENT_ID.optional().describe("Solo-mode default: claude. Ignored in council mode."),

  then_build: z
    .boolean()
    .optional()
    .describe("After writing the plan, automatically chain into aog_build (inheriting mode/agents/chairman)."),

  include_synthesis: z.boolean().optional().describe("Also write docs/SYNTHESIS.md (default: true)"),
  model: z.string().optional(),
  max_turns: z.number().int().min(1).max(100).optional(),
  max_budget_usd: z.number().min(0).max(50).optional(),
  timeout: HANDOFF_TIMEOUT.optional(),
};

const ConsultSchema = {
  question: z.string().describe("What you want a second opinion on"),
  context_file: z
    .string()
    .optional()
    .describe("Optional file to include as context (path relative to the project root). Too big to inline: codex/claude get the path, gemini a cut copy; the reply warns either way."),
  agent: AGENT_ID.optional().describe("Default: codex. Read-only, one call."),
  model: z.string().optional().describe("Model for this call. Default: the CLI's own. The gemini seat takes gemini-* models only."),
  effort: EFFORT
    .optional()
    .describe("Reasoning effort. Default for codex: high (config agents.codex.effort). Ask for xhigh only when the user wants Codex's highest effort; it costs more and defaults to a 30 min timeout. Ignored for gemini."),
  timeout: HANDOFF_TIMEOUT.optional().describe("ms. Default 20 min (30 min at xhigh). Never retried."),
};

const ImageSchema = {
  prompt: z.string().describe("What the image should show"),
  out_path: z.string().describe("Where to save it (relative to the project root), e.g. assets/hero.png"),
  agent: z
    .enum(["codex", "gemini"])
    .optional()
    .describe("Which seat makes the image. Default: codex (its built-in image tool). gemini: agy's built-in image generator (saves a .jpg). Pass gemini only when the user asks for it."),
  effort: EFFORT.optional().describe("Codex reasoning effort. Default: medium (config agents.codex.image_effort). Ignored for gemini."),
  timeout: HANDOFF_TIMEOUT.optional().describe("ms. Default 10 min. Never retried."),
  background: z
    .boolean()
    .optional()
    .describe(
      "Run in the background: return a task_id at once and collect the result later with aog_status { task_id, wait_seconds }. " +
      "Use it to run this beside consults in the same turn. Default false."
    ),
};

const UsageSchema = {};

/**
 * MCP tool annotations. Claude Code runs tool calls marked `readOnlyHint` side
 * by side and queues the others one at a time, so the three parallel
 * `aog_consult` calls of a three-seat review only overlap when consult is
 * marked read-only. Only tools that leave the user's files alone get the
 * mark (AOG's own ledger and session files don't count): research and image
 * write files, build and pipeline edit code.
 */
export const TOOL_ANNOTATIONS = {
  aog_consult: { readOnlyHint: true },
  aog_usage: { readOnlyHint: true },
  aog_status: { readOnlyHint: true },
} as const satisfies Record<string, ToolAnnotations>;

const PipelineSchema = {
  template: z.string().describe("Pipeline template name (e.g., 'full-council', 'quick-fix', 'research-synthesis')"),
  task: z.string().optional(),
  task_file: z.string().optional(),
  params: z.record(z.unknown()).optional(),
  timeout: z.number().int().optional(),
  resume_task_id: z.string().optional(),
};

const StatusSchema = {
  task_id: z.string().optional(),
  detail_level: z.enum(["summary", "diffs", "full"]).default("summary"),
  wait_seconds: z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .optional()
    .describe(
      "With the task_id of a background job: wait up to this long for it to finish (returns as soon as it does; " +
      "status 'running' if the time runs out). Default 0."
    ),
};

const CancelSchema = {
  task_id: z.string().describe("Task ID to cancel"),
  force: z.boolean().default(false),
};

// Deprecation alias for v1.x `aog_council`. Forwards to aog_build with
// mode=council. Remove in v4.0.0.
const DeprecatedCouncilSchema = {
  task: z.string().optional(),
  task_file: z.string().optional(),
  agents: z.array(AGENT_ID).min(2).max(3).optional(),
  chairman: CHAIRMAN.optional(),
  run_tests: z.boolean().optional(),
  test_command: z.string().optional(),
  timeout: z.number().int().min(30000).max(3600000).optional(),
};

function createProgressReporter(
  taskId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extra: { _meta?: { progressToken?: string | number }; sendNotification: (...args: any[]) => Promise<void> },
  totalSteps?: number
): ProgressReporter {
  const progressToken = extra._meta?.progressToken ?? null;
  return new ProgressReporter({
    taskId,
    sender: extra.sendNotification,
    progressToken,
    totalSteps,
  });
}

interface AogServer {
  start(): Promise<void>;
}

export async function createServer(): Promise<AogServer> {
  const projectRoot = process.cwd();
  const agentManager = new AgentManager(projectRoot);
  const worktreeManager = new WorktreeManager(projectRoot);

  await agentManager.initialize();

  // Re-read aog.config.yaml if it appeared or changed since the last call,
  // before a handler reads the config (no restart needed).
  const fresh = () => agentManager.refreshConfig().catch(() => {});

  const server = new McpServer({ name: "aog", version: VERSION }, { capabilities: { tools: {} } });

  // === Primary tools (solo by default; council is opt-in per call) ===

  server.tool(
    "aog_build",
    "Implement / fix / refactor a task with one agent (claude by default; solo is the default mode). " +
    "Pass mode: 'council' to run every available CLI in parallel worktrees with cross-review and chairman synthesis.",
    BuildSchema,
    async (args, extra) => {
      await fresh();
      const progress = createProgressReporter("build", extra);
      const result = await handleBuild(args, agentManager, worktreeManager, progress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_research",
    "One web-grounded research run (gemini via agy by default, read-only). AOG writes research/{slug}.md " +
    "with sources and returns the path plus a 5-line summary. Use only when the answer needs current sources. " +
    "Pass mode: 'council' for the multi-agent council path. status 'suspended' or 'disabled' means the seat is closed and nothing ran.",
    ResearchSchema,
    async ({ background, ...args }, extra) => {
      await fresh();
      const solo = researchMode(args, agentManager) === "solo";
      const shown = solo ? await soloResearchOutput(args) : null;
      const out = shown ? { shown, key: outputKey(shown) } : null;
      if (background) {
        if (!solo) throw new Error("aog_research: background runs solo research only, not mode: \"council\".");
        const started = await startJob("aog_research", out, () => handleResearch(args, agentManager, worktreeManager));
        return { content: [{ type: "text" as const, text: JSON.stringify(started) }] };
      }
      const progress = createProgressReporter("research", extra);
      const result = await withOutputClaim("aog_research", out, () => handleResearch(args, agentManager, worktreeManager, progress));
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_synthesize",
    "Turn research into an implementation plan (claude, solo by default; mode: 'council' for the council). " +
    "Pass then_build: true to chain into aog_build after the plan is written, inheriting mode/agents/chairman.",
    SynthesizeSchema,
    async (args, extra) => {
      await fresh();
      const progress = createProgressReporter("synthesize", extra);
      const result = await handleSynthesize(args, agentManager, worktreeManager, progress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // === Switchboard hand-offs (one agent call each) ===

  server.tool(
    "aog_consult",
    "One read-only second opinion from another model (codex by default, at high effort). One call; returns the answer, a " +
    "3-line summary, and the model and effort that ran. Pass `model` / `effort` to choose; xhigh only when asked. " +
    "Use for high-stakes or irreversible changes, or when the user asks. Near the plan's limits AOG runs a lower-usage " +
    "model and says so in `warnings`. " +
    "status 'suspended' (provider limit; says when it resets) or 'disabled' (turned off by the user) means it was not called.",
    ConsultSchema,
    TOOL_ANNOTATIONS.aog_consult,
    async (args, extra) => {
      await fresh();
      const progress = createProgressReporter("consult", extra);
      const result = await handleConsult(args, agentManager, progress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_image",
    "Generate one image and save it to out_path: Codex's built-in image tool by default, or agy's built-in image " +
    "generator with agent: \"gemini\". Returns the path. " +
    "status 'suspended' or 'disabled' means the seat is closed and nothing ran.",
    ImageSchema,
    async ({ background, ...args }, extra) => {
      await fresh();
      const out = args.out_path?.trim() ? { shown: args.out_path, key: outputKey(args.out_path) } : null;
      if (background) {
        const started = await startJob("aog_image", out, () => handleImage(args, agentManager));
        return { content: [{ type: "text" as const, text: JSON.stringify(started) }] };
      }
      const progress = createProgressReporter("image", extra);
      const result = await withOutputClaim("aog_image", out, () => handleImage(args, agentManager, progress));
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_usage",
    "Today's AOG calls per agent (no daily caps unless a config sets one), where any cap came from, which config file is in force, " +
    "each seat's state (ok, disabled by hand, or suspended by a provider limit with its reset), codex's limit windows, and the " +
    "lower-usage codex and gemini models in force when a window is near its limit (no agent is called).",
    UsageSchema,
    TOOL_ANNOTATIONS.aog_usage,
    async () => {
      await fresh();
      const result = await handleUsage(agentManager);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_pipeline",
    "Execute a named multi-stage pipeline across agents (full-council, quick-fix, migration, " +
    "dependency-update, research-synthesis). For approval gates, conditional stages, or per-stage agent selection.",
    PipelineSchema,
    async (args, extra) => {
      await fresh();
      const progress = createProgressReporter("pipeline", extra);
      const result = await handlePipeline(args, agentManager, worktreeManager, progress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_status",
    "Check the status of a running or completed AOG session. For a background aog_image / aog_research job, pass its " +
    "task_id (and wait_seconds to wait for it): the reply holds the same result the call would have returned.",
    StatusSchema,
    TOOL_ANNOTATIONS.aog_status,
    async (args, extra) => {
      await fresh();
      const result = await handleStatus(args, extra.signal);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  server.tool(
    "aog_cancel",
    "Cancel a running AOG session. Terminates agent processes and cleans up worktrees.",
    CancelSchema,
    async (args) => {
      await fresh();
      const result = await handleCancel(args, agentManager, worktreeManager);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  // === Deprecated alias (removed in v4.0.0) ===

  server.tool(
    "aog_council",
    "[DEPRECATED — use aog_build with mode: 'council'] Forwards to aog_build with mode='council'. Removed in v4.0.0.",
    DeprecatedCouncilSchema,
    async (args, extra) => {
      await fresh();
      const progress = createProgressReporter("council", extra);
      const result = await forwardDeprecatedCouncil(args, agentManager, worktreeManager, progress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  );

  return {
    async start() {
      const available = agentManager.getAvailableAgents();
      console.error(`AOG MCP Server v${VERSION} — available agents: ${available.join(", ") || "none"}`);

      const transport = new StdioServerTransport();
      await server.connect(transport);
    },
  };
}

import { z } from "zod";
import type { BillingMode } from "../utils/cli.js";
import type { BudgetConfig } from "../utils/budget.js";

// Agent identifiers
export const AgentId = z.enum(["claude", "codex", "gemini"]);
export type AgentId = z.infer<typeof AgentId>;

// CLI binary names
export const CLI_BINARIES: Record<AgentId, string> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
};

// Task types for routing
export const TaskType = z.enum([
  "IMPLEMENT",
  "REFACTOR",
  "REVIEW",
  "RESEARCH",
  "MIGRATE",
  "GENERATE",
  "DEBUG",
  "ANALYZE",
]);
export type TaskType = z.infer<typeof TaskType>;

// Execution modes
export const ExecutionMode = z.enum(["delegate", "council", "pipeline"]);
export type ExecutionMode = z.infer<typeof ExecutionMode>;

// Pipeline status
export const PipelineStatus = z.enum([
  "pending",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);
export type PipelineStatus = z.infer<typeof PipelineStatus>;

// Stage types
export const StageType = z.enum([
  "fan-out",
  "sequential",
  "cross-review",
  "chairman",
  "test",
  "approval",
]);
export type StageType = z.infer<typeof StageType>;

// Cost tracking
export interface CostInfo {
  usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
}

// Code changes extracted from git
export interface CodeChanges {
  branch: string;
  files_changed: number;
  insertions: number;
  deletions: number;
  diff_summary: string;
  diff: string;
}

// Test results
export interface TestResult {
  passed: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
}

// Session info for resumption
export interface SessionInfo {
  id: string;
  resumable: boolean;
}

// Reasoning effort a call can ask for. Codex: -c model_reasoning_effort;
// claude: --effort. agy has no effort flag (the Gemini model slug sets it).
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

// What a call asked for: null means "the CLI's own default".
export interface RequestedRun {
  model: string | null;
  effort: string | null;
}

// What the CLI says it ran. null where the CLI does not report it.
export interface ReportedRun {
  model: string | null;
  effort: string | null;
  source: string; // where these came from, e.g. "claude modelUsage", "not reported by agy"
}

// Why a call was refused for budget, for messages and callers.
export interface OverBudgetInfo {
  agent: AgentId;
  pool: string;
  used: number;
  this_project: number;
  cap: number;
  cap_source: string;
  resets_at: string; // ISO time of the next local midnight
  resets_in_minutes: number;
}

// Per-agent result after execution
export interface AgentResult {
  taskId: string;
  agent: AgentId;
  model: string;
  // over_budget: refused by the daily cap before any CLI was spawned.
  // suspended: refused because the provider's limit was hit (AOG clears it after the reset).
  // disabled: refused because a person turned the seat off in a config file.
  status: "completed" | "failed" | "timeout" | "cancelled" | "over_budget" | "suspended" | "disabled";
  duration_ms: number;
  result: string;
  cost: CostInfo;
  changes: CodeChanges | null;
  tests: TestResult | null;
  session: SessionInfo;
  // Non-fatal notes from the run (e.g. stderr notices, side effects).
  warnings?: string[];
  // True when AOG refused the call before spawning any CLI.
  notSpawned?: boolean;
  // Set by AgentManager.spawn: what the call asked for.
  requested?: RequestedRun;
  // Set by the spawner when its CLI reports what actually ran.
  ran?: ReportedRun;
  // Set on over_budget results.
  budget?: OverBudgetInfo;
  // Set on a failed call whose error is a provider limit.
  limit?: ProviderLimitHit;
  // Set on suspended / disabled refusals.
  seat?: SeatRefusal;
  // Set by AgentManager.spawn when codex or gemini ran a lower-usage model near the plan's limits.
  stepDown?: StepDownInfo;
}

/** A codex or gemini call moved to a lower-usage model because a plan window was near its limit. */
export interface StepDownInfo {
  tier: "five_hour" | "weekly";
  requested_model: string | null; // null: the CLI's default
  model: string; // what AOG ran instead
  five_hour_percent: number | null;
  weekly_percent: number | null;
  until: string | null; // ISO reset of the window that set the tier
  reason: string;
}

export type LimitKind = "provider_quota" | "provider_auth";

// A provider limit seen on a failed call (or a free quota check).
export interface ProviderLimitHit {
  kind: LimitKind;
  resets_at: string | null; // from the provider, if it said
  reset_source: "provider" | null;
  detail: string;
}

// Why AOG refused a call for its seat, for messages and callers.
export interface SeatRefusal {
  state: "disabled" | "suspended";
  scope?: "project" | "machine"; // disabled: which file
  file?: string | null;
  reason?: LimitKind;
  since?: string;
  resets_at?: string;
  reset_source?: "provider" | "cooldown";
  recovery?: "waiting for reset" | "probing elsewhere";
}

// Review output from cross-review
export const ReviewVerdict = z.enum(["approve", "reject", "suggest"]);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

export const ReviewSeverity = z.enum(["critical", "major", "minor", "nit"]);
export type ReviewSeverity = z.infer<typeof ReviewSeverity>;

export interface ReviewComment {
  file: string;
  line: number;
  severity: ReviewSeverity;
  comment: string;
  suggested_fix?: string;
}

export interface ReviewRanking {
  correctness: number;
  readability: number;
  performance: number;
  test_coverage: number;
}

export interface ReviewOutput {
  reviewer: AgentId;
  target: string;
  verdict: ReviewVerdict;
  confidence: number;
  summary: string;
  comments: ReviewComment[];
  ranking: ReviewRanking;
}

// Synthesis result from chairman merge
export interface SynthesisResult {
  chairman: AgentId;
  strategy: "best-wins" | "chairman-merge" | "manual";
  branch: string;
  tests_passed: boolean;
  merge_commit: string | null;
  summary: string;
  // For research/synthesize council runs: where the merged markdown
  // landed in the project root (relative path).
  output_path?: string;
  // Per-output-or-file → agent mapping for response observability.
  // Best-effort; for chairman-merge the values are baseline (winner)
  // with a `sources` listing every participating agent.
  merged_from?: Record<string, AgentId>;
  sources?: AgentId[];
}

// Agent implementation record
export interface AgentImplementation {
  agent: AgentId;
  branch: string;
  worktreePath: string;
  diff: string | null;
  diffSummary: string | null;
  testResults: TestResult | null;
  exitCode: number | null;
  pid: number | null;
  status: "pending" | "running" | "completed" | "failed" | "timeout";
  // Holds the full content of `output_path` from the worktree for
  // research/synthesize council runs (markdown), so cross-review and
  // chairman synthesis can compare without re-reading the file.
  outputContent?: string | null;
  // The agent's stdout/result text. Used to persist a short excerpt
  // for failed agents so the error message survives in the session JSON.
  result?: string;
}

// Stage transition for audit
export interface StageTransition {
  timestamp: string;
  stage: string;
  event: "started" | "completed" | "failed" | "skipped";
  agent?: AgentId;
  details?: Record<string, unknown>;
}

// Full pipeline state
export interface PipelineState {
  taskId: string;
  description: string;
  pipeline: string;
  status: PipelineStatus;
  currentStage: string;
  implementations: Record<string, AgentImplementation>;
  reviews: Record<string, ReviewOutput[]>;
  synthesis: SynthesisResult | null;
  history: StageTransition[];
  startedAt: string;
  updatedAt: string;
}

// Full council result returned to MCP client
export interface CouncilResult {
  taskId: string;
  mode: ExecutionMode;
  status: "success" | "partial" | "failed";
  duration_ms: number;
  agents: Record<string, AgentResult>;
  reviews?: Record<string, Record<string, ReviewOutput>>;
  synthesis?: SynthesisResult;
}

// Agent spawner interface
export interface AgentSpawner {
  readonly name: AgentId;
  isAvailable(): Promise<boolean>;
  getVersion(): Promise<string | null>;
  spawn(options: SpawnOptions): Promise<AgentResult>;
  kill(pid: number): Promise<void>;
}

// Council mode types
export type CouncilMode =
  | "hierarchical"   // Claude orchestrates, dispatches to Codex/Gemini (default)
  | "equal"          // All three implement independently, fresh synthesis
  | "user-chairman"; // All three implement, user reviews and picks

// Options for spawning an agent
export interface SpawnOptions {
  prompt: string;
  cwd: string;
  taskId: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeout?: number;
  systemPrompt?: string;
  outputSchema?: Record<string, unknown>;
  readOnly?: boolean;
  allowPermissionBypass?: boolean;
  scopedFiles?: string[];
  readOnlyContext?: string[];
  // What the call is for, recorded as `tool` in the usage ledger (e.g. "consult").
  purpose?: string;
  // Reasoning effort. For codex, AgentManager fills in the config default.
  effort?: Effort;
}

// Pipeline template (loaded from YAML)
export interface PipelineTemplate {
  name: string;
  version: number;
  timeout: number;
  description: string;
  agents: PipelineAgentConfig[];
  stages: PipelineStageConfig[];
}

export interface PipelineAgentConfig {
  id: AgentId;
  cli: string;
  timeout: number;
  flags: string[];
}

export interface PipelineStageConfig {
  id: string;
  type: StageType;
  agents?: AgentId[];
  command?: string;
  timeout?: number;
  anonymize?: boolean;
  chairman?: AgentId | "best-scorer" | "user-choice";
  strategy?: "best-wins" | "chairman-merge";
  mode?: "auto" | "interactive";
  input?: string | string[];
  on_failure?: "abort" | "continue";
  prompt_template?: string;
  description?: string;
  present?: string[];
  output?: string;
}

export interface HandoffTimeouts {
  consult: number;
  consult_xhigh: number; // consult when the call asks for effort: "xhigh"
  research: number;
  image: number;
}

// Configuration
export interface AogConfig {
  agents: {
    claude?: { enabled: boolean; model?: string; maxTurns?: number; maxBudgetUsd?: number };
    codex?: {
      enabled: boolean;
      model?: string;
      useNativeMcp?: boolean;
      // Turn off the user's Codex MCP servers for AOG calls (-c mcp_servers.<name>.enabled=false).
      disable_mcp_servers?: boolean;
      // Default reasoning effort for codex calls (default "high"), and for
      // aog_image (default "medium"). xhigh is refused here: only a call can ask for it.
      effort?: Effort;
      image_effort?: Effort;
      // Model step-down near the plan's limits (src/utils/stepdown.ts). false turns it off.
      step_down?: boolean | { enabled?: boolean; threshold_percent?: number; five_hour_percent?: number; weekly_percent?: number; five_hour_model?: string; weekly_model?: string };
    };
    gemini?: {
      enabled: boolean;
      model?: string;
      // Binary behind the "gemini" seat. "agy" (Antigravity CLI) is the default;
      // "gemini" is the legacy Gemini CLI path.
      cli?: "agy" | "gemini";
      // Model step-down near the plan's limits, read from `agy usage` (src/utils/stepdown.ts). false turns it off.
      step_down?: boolean | { enabled?: boolean; threshold_percent?: number; five_hour_percent?: number; weekly_percent?: number; five_hour_model?: string; weekly_model?: string };
    };
  };
  // "subscription" strips provider API keys from every child process so each
  // CLI bills its own sign-in; "inherit" passes the environment through.
  billing: BillingMode;
  // Daily call caps and spacing per agent (src/utils/budget.ts).
  budget: BudgetConfig;
  // Provider suspension: cooldown when the provider gives no reset time,
  // doubled after each failed probe up to the maximum.
  seats?: { cooldown_minutes?: number; max_cooldown_minutes?: number };
  defaults: {
    chairman: AgentId;
    // Not read by any code path (kept so older configs still parse).
    timeout: number;
    // Default timeouts (ms) for the hand-offs; a call's `timeout` wins.
    timeouts?: Partial<HandoffTimeouts>;
    pipeline: string;
    mode: "council" | "solo";
  };
  security: {
    require_approval_before_merge: boolean;
    allow_permission_bypass: boolean;
    max_parallel_agents: number;
    max_budget_per_task_usd: number;
    audit_logging: boolean;
  };
  routing: {
    overrides?: Partial<Record<TaskType, AgentId>>;
  };
}

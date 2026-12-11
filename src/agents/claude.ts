import type { AgentSpawner, AgentResult, SpawnOptions, CostInfo, SessionInfo } from "./types.js";
import { detectCli, runCli } from "../utils/cli.js";

interface ClaudeJsonOutput {
  type: string;
  subtype: string;
  session_id: string;
  total_cost_usd: number;
  duration_ms: number;
  num_turns: number;
  is_error: boolean;
  result: string;
  // Keyed by the model ID that actually ran, e.g. "claude-opus-5-5".
  modelUsage?: Record<string, { outputTokens?: number; inputTokens?: number }>;
}

/** The model that did most of the work, from `modelUsage` (most output tokens). */
export function claudeModelFromUsage(usage: ClaudeJsonOutput["modelUsage"]): string | null {
  if (!usage || typeof usage !== "object") return null;
  let best: { model: string; out: number } | null = null;
  for (const [model, u] of Object.entries(usage)) {
    const out = typeof u?.outputTokens === "number" ? u.outputTokens : 0;
    if (!best || out > best.out) best = { model, out };
  }
  return best?.model ?? null;
}

export function buildClaudeArgs(options: SpawnOptions): string[] {
  const args: string[] = ["-p", options.prompt, "--output-format", "json"];

  if (!options.readOnly && options.allowPermissionBypass) {
    args.push("--dangerously-skip-permissions");
  }

  if (options.model) {
    args.push("--model", options.model);
  }

  // Only when the call asks; otherwise claude uses its own default.
  if (options.effort) {
    args.push("--effort", options.effort);
  }

  if (options.maxTurns) {
    args.push("--max-turns", String(options.maxTurns));
  }

  if (options.maxBudgetUsd) {
    args.push("--max-budget-usd", String(options.maxBudgetUsd));
  }

  if (options.systemPrompt) {
    args.push("--append-system-prompt", options.systemPrompt);
  }

  // Only pass --session-id if taskId is a valid UUID
  if (options.taskId.length >= 32 && options.taskId.includes("-")) {
    args.push("--session-id", options.taskId);
  }

  return args;
}

export function parseClaudeOutput(stdout: string, options: SpawnOptions, duration_ms: number, exitCode: number): AgentResult {
  try {
    const output: ClaudeJsonOutput = JSON.parse(stdout);

    const cost: CostInfo = {
      usd: output.total_cost_usd ?? null,
      tokens_in: null,
      tokens_out: null,
    };

    const session: SessionInfo = {
      id: output.session_id ?? options.taskId,
      resumable: true,
    };

    const reported = claudeModelFromUsage(output.modelUsage);
    return {
      taskId: options.taskId,
      agent: "claude",
      model: reported ?? options.model ?? "default",
      status: output.is_error ? "failed" : "completed",
      duration_ms,
      result: output.result ?? "",
      cost,
      changes: null, // Extracted from git separately
      tests: null,   // Run separately
      session,
      // claude reports the model, not the effort.
      ran: reported
        ? { model: reported, effort: null, source: "claude modelUsage" }
        : { model: null, effort: null, source: "not reported: no modelUsage in claude output" },
    };
  } catch {
    return {
      taskId: options.taskId,
      agent: "claude",
      model: options.model ?? "default",
      status: exitCode === 0 ? "completed" : "failed",
      duration_ms,
      result: stdout,
      cost: { usd: null, tokens_in: null, tokens_out: null },
      changes: null,
      tests: null,
      session: { id: options.taskId, resumable: false },
      ran: { model: null, effort: null, source: "not reported: claude output was not JSON" },
    };
  }
}

export class ClaudeSpawner implements AgentSpawner {
  readonly name = "claude" as const;

  async isAvailable(): Promise<boolean> {
    return (await detectCli("claude")) !== null;
  }

  async getVersion(): Promise<string | null> {
    return detectCli("claude");
  }

  async spawn(options: SpawnOptions): Promise<AgentResult> {
    const startTime = Date.now();
    const args = buildClaudeArgs(options);

    try {
      const { stdout, exitCode } = await runCli("claude", args, {
        cwd: options.cwd,
        timeout: options.timeout ?? 300_000,
        extraEnv: { NO_COLOR: "1" },
      });
      const duration_ms = Date.now() - startTime;

      return parseClaudeOutput(String(stdout ?? ""), options, duration_ms, exitCode ?? 0);
    } catch (error: unknown) {
      const duration_ms = Date.now() - startTime;
      const err = error as { timedOut?: boolean; stderr?: string };

      if (err.timedOut) {
        return this.errorResult(options, duration_ms, "timeout", "Agent timed out");
      }

      return this.errorResult(options, duration_ms, "failed", err.stderr ?? "Unknown error");
    }
  }

  async kill(pid: number): Promise<void> {
    const treeKill = (await import("tree-kill")).default;
    return new Promise((resolve) => {
      treeKill(pid, "SIGTERM", () => resolve());
    });
  }

  private errorResult(
    options: SpawnOptions,
    duration_ms: number,
    status: "failed" | "timeout",
    message: string
  ): AgentResult {
    return {
      taskId: options.taskId,
      agent: "claude",
      model: options.model ?? "default",
      status,
      duration_ms,
      result: message,
      cost: { usd: null, tokens_in: null, tokens_out: null },
      changes: null,
      tests: null,
      session: { id: options.taskId, resumable: false },
    };
  }
}

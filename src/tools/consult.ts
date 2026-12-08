import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { AgentId } from "../agents/types.js";
import type { ProgressReporter } from "../interaction/progress.js";
import { saveSession } from "../utils/session.js";
import { extractSummary, resultFailure, summaryInstruction, unavailableFailure } from "./handoff.js";

export interface ConsultArgs {
  question: string;
  context_file?: string;
  agent?: AgentId;
  timeout?: number;
}

// Inline context up to this size; larger files are referenced by path
// (Windows caps a whole command line at ~32K characters).
const INLINE_LIMIT = 20_000;

export function buildConsultPrompt(question: string, context?: { path: string; content: string | null }): string {
  const parts = [
    "You are giving a read-only second opinion to another engineer. Do not create, edit or delete any files. Do not run commands that change anything.",
    "",
    "## Question",
    question.trim(),
  ];
  if (context) {
    parts.push("", `## Context: ${context.path}`);
    parts.push(
      context.content !== null
        ? ["```", context.content, "```"].join("\n")
        : `The file is too large to inline. Read it from ${context.path} (relative to your working directory).`
    );
  }
  parts.push(
    "",
    "## How to answer",
    "Answer directly. Lead with your verdict, then the reasons that matter most. Flag anything risky or irreversible. Be brief.",
    summaryInstruction(3)
  );
  return parts.join("\n");
}

/**
 * aog_consult — one read-only second opinion (default: codex).
 * One agent call; returns the answer plus a 3-line summary.
 */
export async function handleConsult(
  args: ConsultArgs,
  agentManager: AgentManager,
  progress?: ProgressReporter,
  projectRoot: string = process.cwd()
): Promise<Record<string, unknown>> {
  const agent: AgentId = args.agent ?? "codex";
  if (!args.question?.trim()) throw new Error("aog_consult requires a question.");

  const unavailable = unavailableFailure(agent, agentManager);
  if (unavailable) return { tool: "aog_consult", ...unavailable };

  let context: { path: string; content: string | null } | undefined;
  if (args.context_file) {
    const abs = isAbsolute(args.context_file) ? args.context_file : join(projectRoot, args.context_file);
    const text = await readFile(abs, "utf-8").catch(() => {
      throw new Error(`aog_consult: cannot read context_file ${args.context_file}`);
    });
    const shown = isAbsolute(args.context_file) ? args.context_file : relative(projectRoot, abs) || args.context_file;
    // agy (gemini) runs in an empty scratch folder and cannot read the
    // project, so it always gets the content, truncated if needed.
    if (text.length <= INLINE_LIMIT) context = { path: shown, content: text };
    else if (agent === "gemini") context = { path: shown, content: `${text.slice(0, INLINE_LIMIT)}\n… [truncated by AOG at ${INLINE_LIMIT} chars]` };
    else context = { path: shown, content: null };
  }

  const taskId = randomUUID().slice(0, 8);
  const prompt = buildConsultPrompt(args.question, context);
  if (progress) await progress.notify(`${agent}: consulting (read-only)…`, "consult", agent);

  const spawn = () =>
    agentManager.spawn(agent, {
      prompt,
      cwd: projectRoot,
      taskId,
      readOnly: true,
      allowPermissionBypass: false,
      timeout: args.timeout ?? 300_000,
      maxTurns: 10,
      purpose: "consult",
    });
  const result = progress ? await progress.withHeartbeat(agent, "consult", spawn) : await spawn();

  await saveSession(taskId, { mode: "consult", agent, question: args.question, context_file: args.context_file, fullResult: result }).catch(() => {});

  if (result.status !== "completed") {
    return { tool: "aog_consult", taskId, ...resultFailure(result) };
  }

  const { body, summary } = extractSummary(result.result, 3);
  return {
    tool: "aog_consult",
    taskId,
    status: "completed",
    agent,
    summary,
    answer: body,
    duration_ms: result.duration_ms,
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
}

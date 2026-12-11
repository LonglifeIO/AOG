import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { AgentId, Effort } from "../agents/types.js";
import type { ProgressReporter } from "../interaction/progress.js";
import { saveSession } from "../utils/session.js";
import { handoffTimeouts } from "../utils/config.js";
import { extractSummary, resultFailure, runLabels, summaryInstruction, unavailableFailure } from "./handoff.js";

export interface ConsultArgs {
  question: string;
  context_file?: string;
  agent?: AgentId;
  // Model for this call (codex -m, claude --model, agy --model gemini-…). Default: the CLI's own.
  model?: string;
  // Reasoning effort. Codex default high (config agents.codex.effort); xhigh only when asked here.
  effort?: Effort;
  timeout?: number;
}

/**
 * The whole prompt goes to the CLI as one command-line argument (stdin is
 * not used), so its size is capped by the OS:
 * - Windows: one command line of at most 32,767 UTF-16 characters, shared
 *   with the other arguments. Prompt limit 24,000 characters.
 * - Linux: one argument of at most 128 KiB (MAX_ARG_STRLEN). macOS allows
 *   1 MiB for all arguments and the environment. Prompt limit 120,000 bytes.
 */
export function promptLimit(platform: NodeJS.Platform = process.platform): { max: number; unit: "characters" | "bytes" } {
  return platform === "win32" ? { max: 24_000, unit: "characters" } : { max: 120_000, unit: "bytes" };
}

function measure(text: string, unit: "characters" | "bytes"): number {
  return unit === "characters" ? text.length : Buffer.byteLength(text, "utf8");
}

/** The longest prefix of text that fits in `room` units. */
function cutTo(text: string, room: number, unit: "characters" | "bytes"): string {
  if (room <= 0) return "";
  if (unit === "characters") return text.slice(0, room);
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= room) return text;
  // Drop a multi-byte character split at the boundary.
  return buf.subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "");
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * Inline the context file when the whole prompt fits on this platform.
 * Otherwise codex and claude get the path (they read the project), and
 * gemini gets a cut copy (agy runs in an empty folder). Either way the
 * caller gets a warning.
 */
export function planContext(
  question: string,
  agent: AgentId,
  file: { shown: string; text: string },
  platform: NodeJS.Platform = process.platform
): { context: { path: string; content: string | null }; warning?: string } {
  const limit = promptLimit(platform);
  const inline = { path: file.shown, content: file.text };
  if (measure(buildConsultPrompt(question, inline), limit.unit) <= limit.max) return { context: inline };

  const where = platform === "win32" ? "Windows" : "this platform";
  const size = fmt(file.text.length);
  if (agent === "gemini") {
    const marker = (kept: number) => `\n… [truncated by AOG at ${fmt(kept)} of ${size} characters]`;
    const overhead = measure(buildConsultPrompt(question, { path: file.shown, content: "" }), limit.unit) + measure(marker(file.text.length), limit.unit) + 64;
    const cut = cutTo(file.text, limit.max - overhead, limit.unit);
    return {
      context: { path: file.shown, content: cut + marker(cut.length) },
      warning:
        `context_file ${file.shown} was cut to ${fmt(cut.length)} of ${size} characters for gemini: agy runs in an empty folder ` +
        `and cannot read project files, and the prompt limit on ${where} is ${fmt(limit.max)} ${limit.unit}. ` +
        `Split the packet, or ask codex or claude, which read the file by path.`,
    };
  }
  return {
    context: { path: file.shown, content: null },
    warning:
      `context_file ${file.shown} (${size} characters) is over the prompt limit on ${where} (${fmt(limit.max)} ${limit.unit}), ` +
      `so it was passed by path: ${agent} reads it from the project itself.`,
  };
}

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
  projectRoot: string = process.cwd(),
  opts: { platform?: NodeJS.Platform } = {}
): Promise<Record<string, unknown>> {
  const agent: AgentId = args.agent ?? "codex";
  if (!args.question?.trim()) throw new Error("aog_consult requires a question.");

  const unavailable = unavailableFailure(agent, agentManager);
  if (unavailable) return { tool: "aog_consult", ...unavailable };

  const warnings: string[] = [];
  let context: { path: string; content: string | null } | undefined;
  if (args.context_file) {
    const abs = isAbsolute(args.context_file) ? args.context_file : join(projectRoot, args.context_file);
    const text = await readFile(abs, "utf-8").catch(() => {
      throw new Error(`aog_consult: cannot read context_file ${args.context_file}`);
    });
    const shown = isAbsolute(args.context_file) ? args.context_file : relative(projectRoot, abs) || args.context_file;
    const plan = planContext(args.question, agent, { shown, text }, opts.platform);
    context = plan.context;
    if (plan.warning) warnings.push(plan.warning);
  }

  // agy has no effort flag; the Gemini model slug carries it.
  let effort = args.effort;
  if (effort && agent === "gemini") {
    warnings.push(`effort is ignored for gemini: agy has no effort setting. Pick a Gemini model slug with \`model\` instead.`);
    effort = undefined;
  }
  const timeouts = handoffTimeouts(agentManager.getConfig?.());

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
      // One attempt, never retried. xhigh gets longer by default.
      timeout: args.timeout ?? (args.effort === "xhigh" ? timeouts.consult_xhigh : timeouts.consult),
      maxTurns: 10,
      purpose: "consult",
      ...(args.model ? { model: args.model } : {}),
      ...(effort ? { effort } : {}),
    });
  const result = progress ? await progress.withHeartbeat(agent, "consult", spawn) : await spawn();
  const labels = runLabels(result);

  await saveSession(taskId, {
    mode: "consult",
    agent,
    question: args.question,
    context_file: args.context_file,
    model: labels.model,
    effort: labels.effort,
    requested: result.requested ?? null,
    ran: result.ran ?? null,
    fullResult: result,
  }).catch(() => {});

  const allWarnings = [...warnings, ...(result.warnings ?? [])];
  if (result.status !== "completed") {
    return { tool: "aog_consult", taskId, ...resultFailure(result), ...(allWarnings.length ? { warnings: allWarnings } : {}) };
  }

  const { body, summary } = extractSummary(result.result, 3);
  return {
    tool: "aog_consult",
    taskId,
    status: "completed",
    agent,
    model: labels.model,
    effort: labels.effort,
    summary,
    answer: body,
    duration_ms: result.duration_ms,
    ...(allWarnings.length ? { warnings: allWarnings } : {}),
  };
}

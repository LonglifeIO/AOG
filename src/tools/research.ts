import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, isAbsolute, dirname } from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { WorktreeManager } from "../worktree/manager.js";
import type { AgentId } from "../agents/types.js";
import type { ProgressReporter } from "../interaction/progress.js";
import { runCouncilPipeline } from "../council/pipeline.js";
import { saveSession } from "../utils/session.js";
import { resolveTask } from "../utils/task-file.js";
import { noticeOnce } from "../utils/notices.js";
import { handoffTimeouts } from "../utils/config.js";
import { extractSummary, extractUrls, resultFailure, runLabels, summaryInstruction, unavailableFailure } from "./handoff.js";

interface ResearchArgs {
  question?: string;
  task_file?: string;

  // Mode
  mode?: "council" | "solo";

  // Council params
  agents?: AgentId[];
  chairman?: AgentId | "best-scorer";
  synthesis_strategy?: "best-wins" | "chairman-merge" | "auto";

  // Solo params
  agent?: AgentId;

  // Shared
  output_path?: string;
  scope_paths?: string[];
  model?: string;
  max_turns?: number;
  max_budget_usd?: number;
  timeout?: number;
}

/** The mode a research call runs in: its own `mode`, else the config default (solo). */
export function researchMode(args: { mode?: "council" | "solo" }, agentManager: AgentManager): "council" | "solo" {
  return args.mode ?? agentManager.getConfig()?.defaults.mode ?? "solo";
}

/**
 * Where solo research will write: the caller's output_path, else
 * research/<slug>.md from the question. Null when there is no question yet
 * (the call itself then fails with the reason).
 */
export async function soloResearchOutput(args: { question?: string; task_file?: string; output_path?: string }): Promise<string | null> {
  if (args.output_path) return args.output_path;
  const question = await resolveTask({ task: args.question, task_file: args.task_file }).catch(() => "");
  return question.trim() ? `research/${slugify(question)}.md` : null;
}

/**
 * aog_research — investigate a question and write structured findings.
 *
 * Solo by default (switchboard): one web-grounded call to gemini via agy;
 * AOG writes research/{slug}.md. Pass `mode: "council"` for the council
 * path: every available CLI researches in parallel worktrees, cross-reviews,
 * and a chairman merges one document.
 */
export async function handleResearch(
  args: ResearchArgs,
  agentManager: AgentManager,
  worktreeManager: WorktreeManager,
  progress?: ProgressReporter
): Promise<Record<string, unknown>> {
  if (researchMode(args, agentManager) === "solo") {
    return runSoloResearch(args, agentManager, progress);
  }
  return runCouncilResearch(args, agentManager, worktreeManager, progress);
}

async function runCouncilResearch(
  args: ResearchArgs,
  agentManager: AgentManager,
  worktreeManager: WorktreeManager,
  progress?: ProgressReporter
): Promise<Record<string, unknown>> {
  const available = agentManager.getAvailableAgents();
  if (available.length === 0) {
    throw new Error("No CLI agents available. Install claude, codex, or gemini.");
  }

  const requested = args.agents ?? available;
  const agents = requested.filter((a) => agentManager.isAvailable(a));

  if (agents.length < 2) {
    const only = agents[0] ?? available[0];
    noticeOnce(
      "council-fallback-research",
      `[aog] Council mode requires 2+ CLIs; running solo with ${only}.`
    );
    return runSoloResearch({ ...args, agent: only }, agentManager, progress);
  }

  const taskId = randomUUID().slice(0, 8);
  const question = await resolveTask({ task: args.question, task_file: args.task_file });
  if (!question.trim()) {
    throw new Error("aog_research requires a `question` or `task_file`.");
  }
  const outputPath = args.output_path ?? `research/${slugify(question)}.md`;
  const taskPrompt = buildResearchPrompt(question, outputPath, args.scope_paths);

  const outcome = await runCouncilPipeline({
    taskId,
    task: taskPrompt,
    operation: "research",
    agents,
    chairman: args.chairman,
    synthesisStrategy: args.synthesis_strategy,
    outputPath,
    timeout: args.timeout,
    agentManager,
    worktreeManager,
    progress,
  });

  const sessionPath = `.aog/sessions/${taskId}.json`;
  await saveSession(taskId, {
    mode: "council",
    operation: "research",
    question,
    output_path: outputPath,
    chairman: outcome.chairman,
    participated: outcome.participated,
    failed: outcome.failed,
    implementations: Object.fromEntries(
      Object.entries(outcome.implementations).map(([id, impl]) => [
        id,
        { status: impl.status, branch: impl.branch, outputContent: impl.outputContent },
      ])
    ),
    reviews: outcome.reviews,
    synthesis: outcome.synthesis,
    duration_ms: outcome.durationMs,
  });

  return {
    taskId,
    mode: "council",
    status: outcome.status,
    summary: `Council researched (${outcome.participated.length}/${agents.length}). Output: ${outputPath}. Chairman: ${outcome.chairman}.`,
    chairman: outcome.chairman,
    participated: outcome.participated,
    failed: outcome.failed,
    output_path: outcome.outputPath ?? outputPath,
    merged_from: outcome.mergedFrom,
    duration_ms: outcome.durationMs,
    session_path: sessionPath,
  };
}

/**
 * Solo research (switchboard default): one read-only, web-grounded call —
 * gemini via agy unless `agent` says otherwise. The agent replies in text;
 * AOG writes research/{slug}.md itself, with a Sources section.
 * No silent fallback to another agent: if agy is missing or signed out the
 * call fails fast with a one-line reason.
 */
async function runSoloResearch(
  args: ResearchArgs,
  agentManager: AgentManager,
  progress?: ProgressReporter
): Promise<Record<string, unknown>> {
  const taskId = randomUUID().slice(0, 8);
  const projectRoot = process.cwd();

  const question = await resolveTask({ task: args.question, task_file: args.task_file });
  if (!question.trim()) {
    throw new Error("aog_research requires a `question` or `task_file`.");
  }

  const agent: AgentId = args.agent ?? "gemini";
  const unavailable = unavailableFailure(agent, agentManager);
  if (unavailable) return { taskId, mode: "solo", ...unavailable };

  // Preflight for agy: `agy usage --json` (no model call) catches a
  // signed-out CLI or an exhausted Gemini quota before spending anything.
  // If the output can't be read (format change, timeout), go ahead.
  // A seat turned off by hand skips it: spawn() refuses with the reason.
  if (agent === "gemini" && !agentManager.disabledBy?.(agent)) {
    const quota = await agentManager.geminiQuota();
    if (quota && !quota.ok && quota.kind !== "unknown") {
      return { taskId, mode: "solo", status: "failed", agent, error: quota.error, duration_ms: 0 };
    }
    if (quota && !quota.ok) {
      noticeOnce(
        "agy-usage-unreadable",
        `[aog] Could not read \`agy usage --json\` (${quota.error}); skipping the quota check and calling agy anyway.`
      );
    }
    if (quota?.ok && quota.exhausted) {
      const b = quota.exhausted;
      // Tell every AOG server on the machine, so none calls before the reset.
      await agentManager
        .noteProviderLimit?.(agent, {
          kind: "provider_quota",
          resets_at: b.reset_time,
          reset_source: b.reset_time ? "provider" : null,
          detail: `agy usage: Gemini ${b.window || b.id} limit at 0%`,
        })
        .catch(() => {});
      return {
        taskId,
        mode: "solo",
        status: "failed",
        agent,
        error: `agy quota exhausted: Gemini ${b.window || b.id} limit at 0%${b.reset_time ? `, resets ${b.reset_time}` : ""}. Not called.`,
        duration_ms: 0,
      };
    }
  }

  const outputPath = args.output_path ?? `research/${slugify(question)}.md`;
  const absoluteOutput = isAbsolute(outputPath) ? outputPath : join(projectRoot, outputPath);

  // agy runs in an empty scratch folder, so repo scope paths mean nothing to it.
  const prompt = buildSoloResearchPrompt(question, agent === "gemini" ? undefined : args.scope_paths);

  if (progress) {
    await progress.notify(`${agent} researching → ${outputPath}`, "research", agent);
  }

  const spawnFn = () =>
    agentManager.spawn(agent, {
      prompt,
      cwd: projectRoot,
      taskId,
      model: args.model,
      maxTurns: args.max_turns ?? 20,
      maxBudgetUsd: args.max_budget_usd,
      // One attempt, never retried (default 30 min; config defaults.timeouts.research).
      timeout: args.timeout ?? handoffTimeouts(agentManager.getConfig?.()).research,
      readOnly: true,
      allowPermissionBypass: false,
      purpose: "research",
    });

  const result = progress ? await progress.withHeartbeat(agent, "research", spawnFn) : await spawnFn();

  const sessionPath = `.aog/sessions/${taskId}.json`;
  const labels = runLabels(result);
  await saveSession(taskId, {
    mode: "solo",
    operation: "research",
    agent,
    question,
    output_path: outputPath,
    model: labels.model,
    effort: labels.effort,
    fullResult: result,
  });

  if (result.status !== "completed") {
    return {
      taskId,
      mode: "solo",
      ...resultFailure(result),
      session_path: sessionPath,
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    };
  }

  const { body, summary } = extractSummary(result.result, 5);
  const sources = extractUrls(body);
  const warnings = [...(result.warnings ?? [])];
  if (sources.length === 0) warnings.push("No source URLs in the answer.");

  await mkdir(dirname(absoluteOutput), { recursive: true });
  await writeFile(
    absoluteOutput,
    renderResearchDoc({
      question,
      agent,
      binary: agentManager.binaryFor(agent),
      body,
      summary,
      sources,
      day: new Date().toISOString().slice(0, 10),
    }),
    "utf-8"
  );

  return {
    taskId,
    mode: "solo",
    status: "completed",
    agent,
    model: labels.model,
    output_path: outputPath,
    summary,
    sources: sources.length,
    duration_ms: result.duration_ms,
    ...(warnings.length ? { warnings } : {}),
  };
}

export function buildSoloResearchPrompt(question: string, scopePaths?: string[]): string {
  const scopeBlock =
    scopePaths && scopePaths.length > 0
      ? `\n## Scope (constrain reading to these paths)\n${scopePaths.map((p) => `- ${p}`).join("\n")}\n`
      : "";

  return `Research this question using current web sources. Do not create, edit or delete any files; reply in text only.

## Question
${question}
${scopeBlock}
## Format (markdown)
- Start with the direct answer in a short paragraph.
- Then "## Findings": the key points, each with an inline citation like [1].
- Then "## Sources": a numbered list of the URLs you actually used, matching the citations.
- Say plainly where sources disagree or where you could not verify something.

${summaryInstruction(5)}`;
}

export function renderResearchDoc(opts: {
  question: string;
  agent: AgentId;
  binary: string;
  body: string;
  summary: string[];
  sources: string[];
  day: string;
}): string {
  const via = opts.binary !== opts.agent ? ` via ${opts.binary}` : "";
  const parts = [
    `# ${opts.question.split(/\r?\n/)[0].trim()}`,
    "",
    `_Researched by ${opts.agent}${via} on ${opts.day} (aog_research, solo)._`,
    "",
    "## Summary",
    "",
    ...opts.summary.map((l) => `- ${l}`),
    "",
    opts.body.trim(),
  ];
  if (!/^#{1,6}\s*sources\b/im.test(opts.body)) {
    parts.push("", "## Sources", "");
    if (opts.sources.length) parts.push(...opts.sources.map((u, i) => `${i + 1}. ${u}`));
    else parts.push("_No sources cited._");
  }
  return parts.join("\n") + "\n";
}

function buildResearchPrompt(question: string, outputPath: string, scopePaths?: string[]): string {
  const scopeBlock =
    scopePaths && scopePaths.length > 0
      ? `\n## Scope (constrain reading to these paths)\n${scopePaths.map((p) => `- ${p}`).join("\n")}\n`
      : "";

  return `Research task. Do NOT modify code. Produce a structured markdown research document.

## Question
${question}
${scopeBlock}
## What to produce

Write your findings to ${outputPath}. Structure:

1. **TL;DR** — one paragraph answering the question
2. **Findings** — main bullets with evidence (file references, line numbers, citations)
3. **Open questions** — what you couldn't determine and why
4. **Recommended next steps** — what a downstream synthesize/build step should do

Be specific. Cite file paths and line numbers when referring to code. Quote external sources when used.

Stop after writing the file. Do not implement anything — that's a separate step.`;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 50)
      .replace(/-+$/, "") || "untitled"
  );
}

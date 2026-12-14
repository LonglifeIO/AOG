import type { AgentManager } from "../agents/manager.js";
import type { AgentId, AgentResult, OverBudgetInfo, SeatRefusal } from "../agents/types.js";

/**
 * Shared helpers for the switchboard hand-offs (aog_consult, aog_research
 * solo, aog_image). Each hand-off is one agent call; responses are short.
 */

/** Ask the agent to end with this marker followed by N lines. */
export const SUMMARY_MARKER = "SUMMARY:";

export function summaryInstruction(lines: number): string {
  return `End your reply with a line containing only "${SUMMARY_MARKER}" followed by exactly ${lines} short plain lines (no bullets) summarising the answer.`;
}

function cleanLine(line: string, max = 200): string {
  const t = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Split a reply into body + an N-line summary. Accepts "SUMMARY:" (with or
 * without text on the same line) or a "## Summary" heading. If the agent
 * gave none, the summary is the first N non-empty lines of the body.
 */
export function extractSummary(text: string, n: number): { body: string; summary: string[] } {
  const lines = text.split(/\r?\n/);
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    // "SUMMARY:", "**Summary:**", "Summary: text", or a "## Summary" heading.
    if (/^\s*(?:\*\*)?summary(?:\*\*)?\s*:/i.test(lines[i]) || /^\s*(?:\*\*)?summary:(?:\*\*)/i.test(lines[i]) || /^\s*#{1,6}\s*summary\s*$/i.test(lines[i])) {
      idx = i;
      break;
    }
  }

  if (idx >= 0) {
    const inline = lines[idx].replace(/^\s*(?:#{1,6}\s*)?(?:\*\*)?summary(?:\*\*)?\s*:?\s*(?:\*\*)?\s*/i, "");
    const after = [inline, ...lines.slice(idx + 1)].map((l) => cleanLine(l)).filter(Boolean);
    const body = lines.slice(0, idx).join("\n").trim();
    if (after.length > 0) return { body, summary: after.slice(0, n) };
  }

  const body = text.trim();
  const summary = body
    .split(/\r?\n/)
    .filter((l) => !/^\s*#{1,6}\s/.test(l))
    .map((l) => cleanLine(l))
    .filter(Boolean)
    .slice(0, n);
  return { body, summary };
}

/** Unique http(s) URLs in order of first appearance. */
export function extractUrls(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s<>()\]"'`]+/g)) {
    const url = m[0].replace(/[.,;:!?*_]+$/, "");
    seen.add(url);
  }
  return [...seen];
}

/**
 * Model and effort for responses and session records: what the CLI
 * reported it ran; otherwise what was asked for, marked as unreported;
 * otherwise "default".
 */
export function runLabels(result: AgentResult): { model: string; effort: string | null } {
  const ran = result.ran;
  const why = ran?.source ?? "not reported";
  const req = result.requested;
  // A step-down changed the model AOG asked for; never label the caller's model as what ran.
  const asked = result.stepDown
    ? `${result.stepDown.model} (step-down from ${result.stepDown.requested_model ?? "the default"}; ${why})`
    : null;
  const model = ran?.model ?? asked ?? (req?.model ? `${req.model} (requested; ${why})` : `default (${why})`);
  const effort = ran?.effort ?? (req?.effort ? `${req.effort} (requested; not reported)` : null);
  return { model, effort };
}

export function oneLine(text: string, max = 300): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export interface HandoffFailure {
  status: "failed" | "over_budget" | "timeout" | "unavailable" | "suspended" | "disabled";
  agent: AgentId;
  error: string;
  duration_ms: number;
  // over_budget only: which cap, its source, the pool and when it resets.
  over_budget?: OverBudgetInfo;
  // suspended / disabled only: the seat's state, reason and reset (or the file that disabled it).
  seat?: SeatRefusal;
}

const PASSED_THROUGH = new Set(["over_budget", "timeout", "suspended", "disabled"]);

/** One-line reason when the agent's CLI was not detected at startup. */
export function unavailableFailure(agent: AgentId, agentManager: AgentManager): HandoffFailure | null {
  if (agentManager.isAvailable(agent)) return null;
  const bin = agentManager.binaryFor(agent);
  const hint = bin === "agy" ? " Install the Antigravity CLI (agy) and sign in, then restart AOG." : ` Install ${bin} and restart AOG.`;
  return {
    status: "unavailable",
    agent,
    error: `${bin} not available: \`${bin} --version\` failed when AOG started.${hint}`,
    duration_ms: 0,
  };
}

/** Map a non-completed AgentResult to a short failure payload. */
export function resultFailure(result: AgentResult): HandoffFailure {
  const status = (PASSED_THROUGH.has(result.status) ? result.status : "failed") as HandoffFailure["status"];
  // AOG's own refusals (over budget, suspended, disabled): keep the text whole (it ends with the fix).
  const own = status === "over_budget" || status === "suspended" || status === "disabled";
  return {
    status,
    agent: result.agent,
    error: own ? oneLine(result.result || result.status, 1000) : oneLine(result.result || result.status),
    duration_ms: result.duration_ms,
    ...(result.budget ? { over_budget: result.budget } : {}),
    ...(result.seat ? { seat: result.seat } : {}),
  };
}

import type { AgentId, TaskType } from "../agents/types.js";

import { noticeOnce } from "../utils/notices.js";

/**
 * Solo-mode routing (switchboard, ADR-015).
 *
 * The MCP client (Claude Code) does the work itself; when it hands a task
 * to AOG in solo mode, every task type goes to claude. Other CLIs are
 * reached only when a tool says so: aog_consult (codex), aog_research
 * (gemini via agy), aog_image (codex), or an explicit `agent`.
 *
 * Council mode does not consult this table: it runs every available CLI.
 *
 * The strength notes below are kept for reference and for getRouteInfo;
 * they no longer pick the agent.
 */
const STRENGTHS: Record<TaskType, { strongest: AgentId; also: AgentId }> = {
  IMPLEMENT: { strongest: "claude", also: "codex" },
  REFACTOR:  { strongest: "claude", also: "gemini" },
  REVIEW:    { strongest: "gemini", also: "claude" },
  RESEARCH:  { strongest: "gemini", also: "claude" },
  MIGRATE:   { strongest: "claude", also: "codex" },
  GENERATE:  { strongest: "codex",  also: "claude" },
  DEBUG:     { strongest: "claude", also: "codex" },
  ANALYZE:   { strongest: "gemini", also: "claude" },
};

export const SOLO_DEFAULT_AGENT: AgentId = "claude";

export function routeTask(_taskType: TaskType, available: AgentId[]): AgentId {
  if (available.includes(SOLO_DEFAULT_AGENT)) return SOLO_DEFAULT_AGENT;
  const fallback = available[0];
  noticeOnce(
    "solo-no-claude",
    `[aog] claude CLI not available; solo tasks run on ${fallback}. Pass agent explicitly to choose.`
  );
  return fallback;
}

export function getRouteInfo(taskType: TaskType): { primary: AgentId; fallback: AgentId; rationale: string } {
  const { strongest } = STRENGTHS[taskType];
  return {
    primary: SOLO_DEFAULT_AGENT,
    fallback: strongest,
    rationale: `Switchboard: solo tasks go to ${SOLO_DEFAULT_AGENT}; ${strongest} is noted as strongest for ${taskType} (use an explicit agent or a hand-off tool).`,
  };
}

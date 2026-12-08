import type { AgentManager } from "../agents/manager.js";
import { formatAgyQuota } from "../agents/agy.js";

/**
 * aog_usage — today's calls per agent against the caps (machine-wide
 * ledger), plus the real Gemini quota from `agy usage --json`.
 * No model call.
 */
export async function handleUsage(agentManager: AgentManager): Promise<Record<string, unknown>> {
  const s = await agentManager.ledger.summary();
  const lines = Object.entries(s.agents).map(([agent, u]) => {
    const count = u.cap === null ? `${u.calls} calls, uncapped` : `${u.calls}/${u.cap}`;
    const spacing = u.min_interval_seconds ? `, ≥${u.min_interval_seconds}s apart` : "";
    const here = u.calls !== u.this_project ? ` (${u.this_project} from this project)` : "";
    return `${agent}: ${count}${spacing}${here}`;
  });

  const quota = await agentManager.geminiQuota?.().catch(() => null);
  if (quota) lines.push(formatAgyQuota(quota));

  return {
    tool: "aog_usage",
    day: s.day,
    preset: s.preset,
    summary: lines,
    agents: s.agents,
    ...(quota ? { gemini_quota: quota } : {}),
    log_path: s.log_path,
  };
}

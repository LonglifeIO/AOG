import type { AgentManager } from "../agents/manager.js";

/** aog_usage — today's calls per agent against the caps. No agent calls. */
export async function handleUsage(agentManager: AgentManager): Promise<Record<string, unknown>> {
  const s = await agentManager.ledger.summary();
  const lines = Object.entries(s.agents).map(([agent, u]) => {
    const cap = u.cap === null ? "uncapped" : `${u.calls}/${u.cap}`;
    const spacing = u.min_interval_seconds ? `, ≥${u.min_interval_seconds}s apart` : "";
    return `${agent}: ${u.cap === null ? `${u.calls} calls, uncapped` : cap}${spacing}`;
  });
  return {
    tool: "aog_usage",
    day: s.day,
    preset: s.preset,
    summary: lines,
    agents: s.agents,
    log_path: s.log_path,
  };
}

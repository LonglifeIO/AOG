import type { AgentManager } from "../agents/manager.js";
import { formatAgyQuota } from "../agents/agy.js";

/**
 * aog_usage — today's calls per agent against the caps in force (machine-wide
 * ledger), where each cap came from, which config file is in force, plus the
 * real Gemini quota from `agy usage --json`. No model call.
 */
export async function handleUsage(agentManager: AgentManager): Promise<Record<string, unknown>> {
  // Pick up a config file created or edited since the last call.
  await agentManager.refreshConfig?.().catch(() => {});
  const s = await agentManager.ledger.summary();
  const config = agentManager.configInfo?.() ?? null;

  const lines: string[] = [];
  if (config) {
    lines.push(
      config.path
        ? `config: ${config.path} (read ${config.loaded_at ?? "never"})`
        : "config: no aog.config.yaml in this project; built-in defaults"
    );
    if (config.error) lines.push(`config error: ${config.error}`);
    for (const w of config.warnings) lines.push(`config note: ${w}`);
  }
  for (const [agent, u] of Object.entries(s.agents)) {
    const count = u.cap === null ? `${u.calls} calls, uncapped` : `${u.calls}/${u.cap}`;
    const spacing = u.min_interval_seconds ? `, ≥${u.min_interval_seconds}s apart` : "";
    const here = u.calls !== u.this_project ? ` (${u.this_project} from this project)` : "";
    lines.push(`${agent}: ${count} (cap from ${u.cap_source})${spacing}${here}`);
  }

  const quota = await agentManager.geminiQuota?.().catch(() => null);
  if (quota) lines.push(formatAgyQuota(quota));

  const caps_in_force = Object.fromEntries(
    Object.entries(s.agents).map(([agent, u]) => [agent, { cap: u.cap, source: u.cap_source }])
  );

  return {
    tool: "aog_usage",
    day: s.day,
    preset: s.preset,
    caps_in_force,
    config,
    summary: lines,
    agents: s.agents,
    ...(quota ? { gemini_quota: quota } : {}),
    log_path: s.log_path,
  };
}

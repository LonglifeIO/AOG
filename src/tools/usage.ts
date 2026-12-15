import { localTime, type AgentManager } from "../agents/manager.js";
import { formatAgyQuota } from "../agents/agy.js";
import type { LimitWindow } from "../agents/codex.js";
import { formatMinutes } from "../utils/budget.js";

const windowName = (m: number | null) =>
  m === null ? "?" : m % 1440 === 0 ? `${m / 1440} d` : m % 60 === 0 ? `${m / 60} h` : `${m} min`;

function windowLine(w: LimitWindow): string {
  const reset = w.resets_at ? `, resets ${localTime(w.resets_at)}` : "";
  return `${windowName(w.window_minutes)} window ${Math.round(w.used_percent)}% used${reset}`;
}

/**
 * aog_usage — today's calls per agent (machine-wide ledger; no caps unless a
 * config sets one), which config file is in force, the real Gemini quota from
 * `agy usage --json`, codex's limit windows, and the model step-down each
 * seat's windows call for. No model call.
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
    const count = u.cap === null ? `${u.calls} calls today, uncapped (${u.cap_source})` : `${u.calls}/${u.cap} (cap from ${u.cap_source})`;
    const spacing = u.min_interval_seconds ? `, ≥${u.min_interval_seconds}s apart` : "";
    const together = (u.max_concurrent ?? 1) > 1 ? `, up to ${u.max_concurrent} at once` : "";
    const running = u.running ? `, ${u.running} running here now` : "";
    const here = u.calls !== u.this_project ? ` (${u.this_project} from this project)` : "";
    lines.push(`${agent}: ${count}${spacing}${together}${running}${here}`);
  }

  // Seats: manual disables and provider suspensions (machine-wide).
  const seats = await agentManager.seatSummary?.().catch(() => null);
  if (seats) {
    if (seats.error) lines.push(`seats: ${seats.error}`);
    if (seats.machine_config_error) lines.push(`seats: ${seats.machine_config_error}`);
    for (const [agent, v] of Object.entries(seats.agents)) {
      if (v.state === "disabled") {
        lines.push(`${agent} seat: disabled (${v.scope} scope: agents.${agent}.enabled: false in ${v.file}); only editing that file turns it back on`);
      } else if (v.state === "suspended" && v.resets_at) {
        const when = v.minutes_left ? `in ${formatMinutes(v.minutes_left)}` : "passed";
        lines.push(
          `${agent} seat: suspended (${v.reason}) since ${localTime(v.since!)}; resets ${localTime(v.resets_at)} (${when}, ${v.reset_source}); ${v.recovery}`
        );
      }
      if (v.last_check && v.last_check_result) lines.push(`${agent} last check ${localTime(v.last_check)}: ${v.last_check_result}`);
    }
  }

  const quota = await agentManager.geminiQuota?.().catch(() => null);
  if (quota) lines.push(formatAgyQuota(quota));

  // Codex's own account limits, from the newest rollout on this machine (display only).
  const codexLimits = await agentManager.codexLimits?.().catch(() => null);
  if (codexLimits) {
    const windows = [codexLimits.primary, codexLimits.secondary].filter((w): w is LimitWindow => !!w).map(windowLine);
    if (windows.length) lines.push(`codex limits (newest rollout, ${codexLimits.age_minutes} min old): ${windows.join("; ")}`);
  }

  // Model step-down near each plan's limits (replaces the daily caps).
  const steps: Record<string, unknown> = {};
  for (const agent of ["codex", "gemini"] as const) {
    const step = await agentManager.stepDownView?.(agent).catch(() => null);
    if (!step) continue;
    steps[agent] = step;
    const ladder = `5-hour ≥${step.five_hour_percent}% → ${step.five_hour_model}, weekly ≥${step.weekly_percent}% → ${step.weekly_model}`;
    if (!step.enabled) lines.push(`${agent} step-down: off (agents.${agent}.step_down in the config); calls run the requested model`);
    else if (step.tier === "normal") lines.push(`${agent} step-down: none now, calls run the requested model (${step.windows}; ${ladder})`);
    else {
      const until = step.until ? ` until ${localTime(step.until)} local` : "";
      lines.push(`${agent} step-down: ${step.model}${until} (${step.windows}; ${ladder})`);
    }
    if (step.last_switch) lines.push(`${agent} last model switch ${localTime(step.last_switch.ts)}: ${step.last_switch.detail ?? `${step.last_switch.from} → ${step.last_switch.to}`}`);
  }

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
    ...(seats ? { seats } : {}),
    ...(quota ? { gemini_quota: quota } : {}),
    ...(codexLimits ? { provider_limits: { codex: codexLimits } } : {}),
    ...(steps.codex ? { codex_step_down: steps.codex } : {}),
    ...(steps.gemini ? { gemini_step_down: steps.gemini } : {}),
    log_path: s.log_path,
  };
}

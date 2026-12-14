import type { CodexRateLimits, LimitWindow } from "../agents/codex.js";
import { isDisabledValue } from "./disabled.js";

/**
 * Codex model step-down (since 3.1). Instead of a daily call cap, AOG reads
 * the plan's own limit windows before each codex call and, near a limit,
 * runs a lower-usage model:
 *
 * - 5-hour window at or above the threshold (default 90%): five_hour_model;
 * - weekly window at or above it: weekly_model (lower still; wins over 5-hour);
 * - a window whose reset time has passed counts as 0%, so the call after a
 *   reset goes back to the requested model with no new reading needed.
 *
 * The windows come from the `rate_limits` codex writes into its rollout
 * files (newest on this machine). The reading is only as fresh as the last
 * codex turn on this machine; use elsewhere shows up after AOG's next call.
 * No reading at all: the requested model runs (fail open).
 */

export type StepTier = "normal" | "five_hour" | "weekly";

export interface StepDownConfig {
  enabled?: unknown;
  threshold_percent?: unknown;
  five_hour_model?: unknown;
  weekly_model?: unknown;
}

export interface ResolvedStepDown {
  enabled: boolean;
  threshold_percent: number;
  five_hour_model: string;
  weekly_model: string;
}

/**
 * Lower-usage models from codex's own list (visibility "list"): Sol is
 * codex's "fast, go-to" model, Luna its "fast and affordable model for
 * easier tasks". Which models use least of the plan is not published; set
 * agents.codex.step_down.* to change them.
 */
export const DEFAULT_STEP_DOWN: ResolvedStepDown = {
  enabled: true,
  threshold_percent: 90,
  five_hour_model: "gpt-6.2-sol",
  weekly_model: "gpt-6-luna",
};

const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** agents.codex.step_down from config. `step_down: false` (or enabled: false) turns it off. */
export function resolveStepDown(cfg: unknown, warnings: string[] = []): ResolvedStepDown {
  const out = { ...DEFAULT_STEP_DOWN };
  if (cfg === undefined || cfg === null) return out;
  if (typeof cfg !== "object") {
    if (isDisabledValue(cfg)) out.enabled = false;
    else if (cfg !== true) warnings.push(`agents.codex.step_down: "${String(cfg)}" is not a mapping or false; using the defaults.`);
    return out;
  }
  const c = cfg as StepDownConfig;
  if (isDisabledValue(c.enabled)) out.enabled = false;
  if (c.threshold_percent !== undefined) {
    const t = c.threshold_percent;
    if (typeof t === "number" && t > 0 && t <= 100) out.threshold_percent = t;
    else warnings.push(`agents.codex.step_down.threshold_percent: "${String(t)}" is not a number from 1 to 100; using ${out.threshold_percent}.`);
  }
  for (const key of ["five_hour_model", "weekly_model"] as const) {
    const v = c[key];
    if (v === undefined) continue;
    if (typeof v === "string" && MODEL_SLUG.test(v.trim())) out[key] = v.trim();
    else warnings.push(`agents.codex.step_down.${key}: "${String(v)}" is not a model slug; using ${out[key]}.`);
  }
  return out;
}

/** One window as the step-down sees it. */
export interface WindowState {
  used_percent: number; // as codex reported it
  effective_percent: number; // 0 once resets_at has passed
  resets_at: string | null;
  reset_passed: boolean;
}

export interface TierReading {
  tier: StepTier;
  five_hour: WindowState | null;
  weekly: WindowState | null;
  /** When the tier lifts (the reset of the window that set it); null for normal. */
  until: string | null;
}

/**
 * The 5-hour and weekly windows, by length when codex gives it (primary has
 * been the 5-hour window on ChatGPT plans, secondary the weekly one).
 */
export function codexWindows(rl: CodexRateLimits): { five_hour: LimitWindow | null; weekly: LimitWindow | null } {
  const ws = [rl.primary, rl.secondary].filter((w): w is LimitWindow => !!w);
  if (ws.every((w) => typeof w.window_minutes === "number")) {
    return {
      five_hour: ws.find((w) => w.window_minutes! <= 1440) ?? null,
      weekly: ws.find((w) => w.window_minutes! > 1440) ?? null,
    };
  }
  return { five_hour: rl.primary, weekly: rl.secondary };
}

function windowState(w: LimitWindow | null, now: number): WindowState | null {
  if (!w) return null;
  const resetMs = w.resets_at ? Date.parse(w.resets_at) : NaN;
  const reset_passed = Number.isFinite(resetMs) && resetMs <= now;
  return {
    used_percent: w.used_percent,
    effective_percent: reset_passed ? 0 : w.used_percent,
    resets_at: w.resets_at,
    reset_passed,
  };
}

/** Which tier the windows call for now. No reading: normal. */
export function readTier(limits: CodexRateLimits | null, now: number, threshold: number): TierReading {
  if (!limits) return { tier: "normal", five_hour: null, weekly: null, until: null };
  const w = codexWindows(limits);
  const five_hour = windowState(w.five_hour, now);
  const weekly = windowState(w.weekly, now);
  if (weekly && weekly.effective_percent >= threshold) return { tier: "weekly", five_hour, weekly, until: weekly.resets_at };
  if (five_hour && five_hour.effective_percent >= threshold) return { tier: "five_hour", five_hour, weekly, until: five_hour.resets_at };
  return { tier: "normal", five_hour, weekly, until: null };
}

/**
 * The model to run for a tier. A caller who asked for one of the step-down
 * models already keeps it, so a call is never moved up a tier.
 * undefined: run what was requested (or the CLI's default).
 */
export function tierModel(tier: StepTier, requested: string | undefined, cfg: ResolvedStepDown): string | undefined {
  if (tier === "normal") return requested;
  if (tier === "weekly") return cfg.weekly_model;
  if (requested === cfg.five_hour_model || requested === cfg.weekly_model) return requested;
  return cfg.five_hour_model;
}

const pct = (w: WindowState | null) => (w ? `${Math.round(w.used_percent)}%${w.reset_passed ? " before its reset" : ""}` : "unknown");

/** "5-hour window 92% used, weekly 40% used" for messages and the ledger. */
export function describeWindows(r: Pick<TierReading, "five_hour" | "weekly">): string {
  return `5-hour window ${pct(r.five_hour)} used, weekly ${pct(r.weekly)} used`;
}

import type { CodexRateLimits, LimitWindow } from "../agents/codex.js";
import { isDisabledValue } from "./disabled.js";

/**
 * Model step-down for the codex and gemini seats (since 2026-12-14).
 * Instead of a daily call cap, AOG reads the plan's own limit windows before
 * each call and, near a limit, runs a lower-usage model:
 *
 * - 5-hour window at or above five_hour_percent (default 90): five_hour_model;
 * - weekly window at or above weekly_percent (default 90): weekly_model
 *   (lower still; wins over 5-hour);
 * - a window whose reset time has passed counts as 0%, so the call after a
 *   reset goes back to the requested model with no new reading needed.
 *
 * Where the windows come from:
 * - codex: the `rate_limits` codex writes into its rollout files (newest on
 *   this machine). Only as fresh as the last codex turn on this machine; use
 *   elsewhere shows up after AOG's next call.
 * - gemini: `agy usage --json` (live, no model call), the "Gemini Models"
 *   group's 5h and weekly buckets.
 * No reading at all: the requested model runs (fail open).
 */

export type StepTier = "normal" | "five_hour" | "weekly";
export type StepAgent = "codex" | "gemini";

export interface StepDownConfig {
  enabled?: unknown;
  threshold_percent?: unknown; // shorthand: sets both windows
  five_hour_percent?: unknown;
  weekly_percent?: unknown;
  five_hour_model?: unknown;
  weekly_model?: unknown;
}

export interface ResolvedStepDown {
  enabled: boolean;
  five_hour_percent: number;
  weekly_percent: number;
  five_hour_model: string;
  weekly_model: string;
}

/**
 * Lower-usage models from codex's own list (visibility "list"): Sol is
 * codex's "fast, go-to" model, Luna its "fast and affordable model for
 * easier tasks". Which models use least of the plan is not published; set
 * agents.codex.step_down.* to change them.
 */
/** Step down at 90% of a window unless the config says otherwise. */
export const DEFAULT_THRESHOLD_PERCENT = 90;

export const DEFAULT_STEP_DOWN: ResolvedStepDown = {
  enabled: true,
  five_hour_percent: DEFAULT_THRESHOLD_PERCENT,
  weekly_percent: DEFAULT_THRESHOLD_PERCENT,
  five_hour_model: "gpt-6.2-sol",
  weekly_model: "gpt-6-luna",
};

/**
 * Gemini: agy's default is Gemini 4 Neon (High), the newest model. agy's
 * Orchestrator plans with Carbon and hands execution to Hydrogen, and agy runs
 * its own quick reviews on Hydrogen, so the order is Neon, then Carbon, then
 * Hydrogen. agy usage says quota is "consumed proportionally to the cost of
 * the tokens"; per-model costs are not published. High effort is kept.
 */
export const DEFAULT_GEMINI_STEP_DOWN: ResolvedStepDown = {
  enabled: true,
  five_hour_percent: DEFAULT_THRESHOLD_PERCENT,
  weekly_percent: DEFAULT_THRESHOLD_PERCENT,
  five_hour_model: "gemini-4-carbon-high",
  weekly_model: "gemini-4-hydrogen-high",
};

export const STEP_DOWN_DEFAULTS: Record<StepAgent, ResolvedStepDown> = {
  codex: DEFAULT_STEP_DOWN,
  gemini: DEFAULT_GEMINI_STEP_DOWN,
};

const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
/** The gemini seat runs Gemini models only (as agy.ts enforces for calls). */
const SEAT_MODEL: Record<StepAgent, (m: string) => boolean> = {
  codex: () => true,
  gemini: (m) => m.startsWith("gemini") && !/orchestrator/i.test(m),
};

/** agents.<agent>.step_down from config. `step_down: false` (or enabled: false) turns it off. */
export function resolveStepDown(cfg: unknown, warnings: string[] = [], agent: StepAgent = "codex"): ResolvedStepDown {
  const out = { ...STEP_DOWN_DEFAULTS[agent] };
  const key = `agents.${agent}.step_down`;
  if (cfg === undefined || cfg === null) return out;
  if (typeof cfg !== "object") {
    if (isDisabledValue(cfg)) out.enabled = false;
    else if (cfg !== true) warnings.push(`${key}: "${String(cfg)}" is not a mapping or false; using the defaults.`);
    return out;
  }
  const c = cfg as StepDownConfig;
  if (isDisabledValue(c.enabled)) out.enabled = false;
  // threshold_percent sets both windows; five_hour_percent / weekly_percent win over it.
  const percent = (name: string, v: unknown, fallback: number): number => {
    if (v === undefined) return fallback;
    if (typeof v === "number" && v > 0 && v <= 100) return v;
    warnings.push(`${key}.${name}: "${String(v)}" is not a number from 1 to 100; using ${fallback}.`);
    return fallback;
  };
  const both = percent("threshold_percent", c.threshold_percent, out.five_hour_percent);
  out.five_hour_percent = percent("five_hour_percent", c.five_hour_percent, both);
  out.weekly_percent = percent("weekly_percent", c.weekly_percent, c.threshold_percent === undefined ? out.weekly_percent : both);
  for (const k of ["five_hour_model", "weekly_model"] as const) {
    const v = c[k];
    if (v === undefined) continue;
    if (typeof v === "string" && MODEL_SLUG.test(v.trim()) && SEAT_MODEL[agent](v.trim())) out[k] = v.trim();
    else warnings.push(`${key}.${k}: "${String(v)}" is not a model slug this seat can run; using ${out[k]}.`);
  }
  return out;
}

/**
 * Gemini family rank, cheapest first (gemini-4-<family>-<effort>). null when
 * the slug isn't one of these, so the step model is used.
 */
export function geminiRank(model: string): number | null {
  const family = /^gemini-[\d.]+-([a-z]+)/i.exec(model)?.[1]?.toLowerCase();
  return family === "hydrogen" ? 1 : family === "carbon" ? 2 : family === "neon" ? 3 : null;
}

export const STEP_RANK: Record<StepAgent, ((m: string) => number | null) | undefined> = {
  codex: undefined,
  gemini: geminiRank,
};

/** One window as the step-down sees it. */
export interface WindowState {
  used_percent: number; // as the provider reported it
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

export type Thresholds = Pick<ResolvedStepDown, "five_hour_percent" | "weekly_percent">;

/** Which tier the windows call for now. No reading: normal. A number sets both thresholds. */
export function readTier(limits: CodexRateLimits | null, now: number, threshold: number | Thresholds): TierReading {
  const t = typeof threshold === "number" ? { five_hour_percent: threshold, weekly_percent: threshold } : threshold;
  if (!limits) return { tier: "normal", five_hour: null, weekly: null, until: null };
  const w = codexWindows(limits);
  const five_hour = windowState(w.five_hour, now);
  const weekly = windowState(w.weekly, now);
  if (weekly && weekly.effective_percent >= t.weekly_percent) return { tier: "weekly", five_hour, weekly, until: weekly.resets_at };
  if (five_hour && five_hour.effective_percent >= t.five_hour_percent) return { tier: "five_hour", five_hour, weekly, until: five_hour.resets_at };
  return { tier: "normal", five_hour, weekly, until: null };
}

/**
 * The model to run for a tier. A call is never moved up: a caller who asked
 * for one of the step-down models already keeps it, and where the seat's
 * models can be ranked (gemini families), so does one who asked for a model
 * at or below the tier's.
 * undefined: run what was requested (or the CLI's default).
 */
export function tierModel(
  tier: StepTier,
  requested: string | undefined,
  cfg: ResolvedStepDown,
  rank?: (model: string) => number | null
): string | undefined {
  if (tier === "normal") return requested;
  const target = tier === "weekly" ? cfg.weekly_model : cfg.five_hour_model;
  if (requested && rank) {
    const r = rank(requested);
    const t = rank(target);
    if (r !== null && t !== null && r <= t) return requested;
  }
  if (tier === "five_hour" && requested === cfg.weekly_model) return requested;
  return target;
}

const pct = (w: WindowState | null) => (w ? `${Math.round(w.used_percent)}%${w.reset_passed ? " before its reset" : ""}` : "unknown");

/** "5-hour window 92% used, weekly 40% used" for messages and the ledger. */
export function describeWindows(r: Pick<TierReading, "five_hour" | "weekly">): string {
  return `5-hour window ${pct(r.five_hour)} used, weekly ${pct(r.weekly)} used`;
}

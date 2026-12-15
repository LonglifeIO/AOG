import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { AogConfig, HandoffTimeouts } from "../agents/types.js";

/**
 * Hand-off timeouts. One attempt each, never retried. In real use, Gemini
 * runs timed out at 10 min and at 29m45s, and high-effort calls needed
 * 20–30 min set by hand.
 */
export const DEFAULT_TIMEOUTS: HandoffTimeouts = {
  consult: 1_200_000, // 20 min
  consult_xhigh: 1_800_000, // 30 min, when the call asks for effort: "xhigh"
  research: 1_800_000, // 30 min
  image: 600_000, // 10 min
};

/** Hand-off timeouts in force: config `defaults.timeouts` over the built-ins. */
export function handoffTimeouts(config?: Pick<AogConfig, "defaults"> | null): HandoffTimeouts {
  const t = config?.defaults?.timeouts ?? {};
  const out = { ...DEFAULT_TIMEOUTS };
  for (const k of Object.keys(out) as (keyof HandoffTimeouts)[]) {
    const v = t[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

const DEFAULT_CONFIG: AogConfig = {
  agents: {
    claude: { enabled: true, model: "sonnet", maxTurns: 20, maxBudgetUsd: 5.0 },
    // No model pins for codex/gemini: each CLI uses its own default.
    // Claude keeps the "sonnet" alias.
    // Effort: high for codex calls, medium for images. xhigh only per call.
    codex: { enabled: true, useNativeMcp: false, disable_mcp_servers: true, effort: "high", image_effort: "medium" },
    gemini: { enabled: true, cli: "agy" },
  },
  billing: "subscription",
  // No preset here: resolveBudget falls back to "balanced", and a preset
  // injected here would be reported as set in the config file.
  budget: {},
  defaults: {
    chairman: "claude",
    timeout: 300000, // unused; see defaults.timeouts
    timeouts: { ...DEFAULT_TIMEOUTS },
    pipeline: "full-council",
    // Switchboard: one agent per call. Council only when a call passes mode: "council".
    mode: "solo",
  },
  security: {
    require_approval_before_merge: true,
    allow_permission_bypass: false,
    max_parallel_agents: 3,
    max_budget_per_task_usd: 10.0,
    audit_logging: true,
  },
  routing: {},
};

export { DEFAULT_CONFIG };

export function configPaths(root: string): string[] {
  return [join(root, "aog.config.yaml"), join(root, "aog.config.yml"), join(root, ".aog", "config.yaml")];
}

/** Which config file is in force: the first that exists, with its mtime and size. */
export async function findConfigFile(root: string): Promise<{ path: string; mtimeMs: number; size: number } | null> {
  for (const path of configPaths(root)) {
    const s = await stat(path).catch(() => null);
    if (s?.isFile()) return { path, mtimeMs: s.mtimeMs, size: s.size };
  }
  return null;
}

export interface LoadedConfig {
  /** null when the file exists but cannot be parsed. */
  config: AogConfig | null;
  /** The file read, or null when there is none (built-in defaults). */
  path: string | null;
  error: string | null;
}

/**
 * Load the first config file that exists. Unlike loadConfig, an invalid
 * file is reported (config: null) instead of silently replaced by the
 * defaults, so a caller can keep the last good config.
 */
export async function loadConfigDetailed(projectRoot?: string): Promise<LoadedConfig> {
  const root = projectRoot ?? process.cwd();
  const found = await findConfigFile(root);
  if (!found) return { config: DEFAULT_CONFIG, path: null, error: null };
  try {
    const content = await readFile(found.path, "utf-8");
    const parsed = (parseYaml(content) ?? {}) as Partial<AogConfig>;
    if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("top level is not a mapping");
    return { config: mergeConfig(DEFAULT_CONFIG, parsed), path: found.path, error: null };
  } catch (error) {
    return { config: null, path: found.path, error: `invalid ${found.path}: ${(error as Error).message.split("\n")[0]}` };
  }
}

export async function loadConfig(projectRoot?: string): Promise<AogConfig> {
  const root = projectRoot ?? process.cwd();

  for (const configPath of configPaths(root)) {
    if (existsSync(configPath)) {
      try {
        const content = await readFile(configPath, "utf-8");
        const parsed = (parseYaml(content) ?? {}) as Partial<AogConfig>;
        return mergeConfig(DEFAULT_CONFIG, parsed);
      } catch (error) {
        console.error(`[aog] Ignoring invalid ${configPath}: ${(error as Error).message}`);
      }
    }
  }

  return DEFAULT_CONFIG;
}

function mergeConfig(defaults: AogConfig, overrides: Partial<AogConfig>): AogConfig {
  return {
    agents: {
      claude: { ...defaults.agents.claude!, ...overrides.agents?.claude },
      codex: { ...defaults.agents.codex!, ...overrides.agents?.codex },
      gemini: { ...defaults.agents.gemini!, ...overrides.agents?.gemini },
    },
    billing: overrides.billing === "inherit" ? "inherit" : defaults.billing,
    budget: {
      ...defaults.budget,
      ...overrides.budget,
      max_calls_per_day: { ...defaults.budget.max_calls_per_day, ...overrides.budget?.max_calls_per_day },
      min_interval_seconds: { ...defaults.budget.min_interval_seconds, ...overrides.budget?.min_interval_seconds },
      max_concurrent: { ...defaults.budget.max_concurrent, ...overrides.budget?.max_concurrent },
    },
    defaults: {
      ...defaults.defaults,
      ...overrides.defaults,
      timeouts: { ...defaults.defaults.timeouts, ...overrides.defaults?.timeouts },
    },
    security: { ...defaults.security, ...overrides.security },
    routing: { ...defaults.routing, ...overrides.routing },
    ...(defaults.seats || overrides.seats ? { seats: { ...defaults.seats, ...overrides.seats } } : {}),
  };
}

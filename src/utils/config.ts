import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { AogConfig } from "../agents/types.js";

const DEFAULT_CONFIG: AogConfig = {
  agents: {
    claude: { enabled: true, model: "sonnet", maxTurns: 20, maxBudgetUsd: 5.0 },
    // No model pins for codex/gemini: each CLI uses its own default.
    // Claude keeps the "sonnet" alias.
    codex: { enabled: true, useNativeMcp: false, disable_mcp_servers: true },
    gemini: { enabled: true, cli: "agy" },
  },
  billing: "subscription",
  budget: { preset: "balanced" },
  defaults: {
    chairman: "claude",
    timeout: 300000,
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

export async function loadConfig(projectRoot?: string): Promise<AogConfig> {
  const root = projectRoot ?? process.cwd();

  const paths = [
    join(root, "aog.config.yaml"),
    join(root, "aog.config.yml"),
    join(root, ".aog", "config.yaml"),
  ];

  for (const configPath of paths) {
    if (existsSync(configPath)) {
      try {
        const content = await readFile(configPath, "utf-8");
        const parsed = parseYaml(content) as Partial<AogConfig>;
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
    },
    defaults: { ...defaults.defaults, ...overrides.defaults },
    security: { ...defaults.security, ...overrides.security },
    routing: { ...defaults.routing, ...overrides.routing },
  };
}

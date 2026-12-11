import { execa, type Options as ExecaOptions } from "execa";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { noticeOnce } from "./notices.js";

/**
 * Cross-platform helpers for spawning CLI binaries.
 *
 * - resolveCli: on Windows, prefer a native `<bin>.exe` on PATH; for npm
 *   `.cmd` shims, run the shim's target script with node directly. Going
 *   through cmd.exe truncates arguments at the first newline and fails
 *   above ~8 KB, which silently mangles multi-line prompts.
 * - detectCli: `<bin> --version` with a short timeout (replaces `which`).
 * - childEnv / spawnOptions: the env every AOG child process gets. In
 *   billing "subscription" mode, provider API keys are stripped so each
 *   CLI uses its own sign-in instead of a metered key.
 *   Exception: git run through simple-git (worktrees, diffs) inherits the
 *   environment. simple-git refuses an explicit env that contains EDITOR,
 *   PAGER, GIT_ASKPASS, GIT_SSH_COMMAND, GIT_CONFIG_* and similar unless
 *   its "unsafe" overrides are enabled; git itself reads no provider keys.
 */

export type BillingMode = "subscription" | "inherit";

export const STRIPPED_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

let billingMode: BillingMode = "subscription";

export function setBillingMode(mode: BillingMode): void {
  billingMode = mode;
}

export function getBillingMode(): BillingMode {
  return billingMode;
}

/**
 * Build the environment for a child process. Matching is
 * case-insensitive because Windows env names are.
 */
export function childEnv(
  extra: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
  mode: BillingMode = billingMode
): Record<string, string> {
  const env: Record<string, string> = {};
  const stripped: string[] = [];
  const strip = new Set<string>(STRIPPED_KEYS);

  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (mode === "subscription" && strip.has(key.toUpperCase())) {
      stripped.push(key.toUpperCase());
      continue;
    }
    env[key] = value;
  }

  if (stripped.length > 0) {
    noticeOnce(
      "billing-strip",
      `[aog] billing: subscription — removed ${stripped.join(", ")} from child processes so each CLI uses its own sign-in. Set billing: inherit in aog.config.yaml to keep them.`
    );
  }

  return { ...env, ...extra };
}

/**
 * Options every AOG child process should spawn with. `extendEnv: false`
 * is essential: execa otherwise merges process.env back in and the
 * stripped keys leak through.
 */
export function spawnOptions(
  opts: ExecaOptions & { extraEnv?: Record<string, string> } = {}
): ExecaOptions {
  const { extraEnv, ...rest } = opts;
  return {
    stdin: "ignore",
    ...rest,
    env: childEnv(extraEnv),
    extendEnv: false,
  };
}

export interface ResolvedCli {
  file: string;
  prefixArgs: string[];
}

const resolvedCache = new Map<string, ResolvedCli>();

/**
 * Resolve how to launch `bin`. On non-Windows this is just `bin`.
 */
export function resolveCli(
  bin: string,
  platform: NodeJS.Platform = process.platform,
  pathEnv: string = process.env.PATH ?? process.env.Path ?? ""
): ResolvedCli {
  if (platform !== "win32") return { file: bin, prefixArgs: [] };

  const cacheKey = `${bin}\u0000${pathEnv}`;
  const cached = resolvedCache.get(cacheKey);
  if (cached) return cached;

  let result: ResolvedCli = { file: bin, prefixArgs: [] };
  const dirs = pathEnv.split(delimiter).filter(Boolean);

  // 1) Native executable wins.
  const exe = dirs.map((d) => join(d, `${bin}.exe`)).find((p) => existsSync(p));
  if (exe) {
    result = { file: exe, prefixArgs: [] };
  } else {
    // 2) npm cmd-shim: run its target script with node, bypassing cmd.exe.
    const shim = dirs.map((d) => join(d, `${bin}.cmd`)).find((p) => existsSync(p));
    if (shim) {
      const script = shimTarget(shim);
      if (script) result = { file: process.execPath, prefixArgs: [script] };
    }
  }

  resolvedCache.set(cacheKey, result);
  return result;
}

/**
 * Extract the JS entry point from an npm cmd-shim, e.g.
 *   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
 */
export function shimTarget(shimPath: string, content?: string): string | null {
  let text = content;
  if (text === undefined) {
    try {
      text = readFileSync(shimPath, "utf-8");
    } catch {
      return null;
    }
  }
  const match = text.match(/"%(?:~)?dp0%\\?([^"]+?\.(?:c|m)?js)"/i);
  if (!match) return null;
  // npm cmd-shims only exist on Windows: use Windows path rules on any host.
  const script = win32.resolve(win32.dirname(shimPath), match[1].replace(/^\\/, ""));
  return content !== undefined || existsSync(script) ? script : null;
}

/** Run a CLI with AOG's standard child-process options. */
export function runCli(bin: string, args: string[], opts: ExecaOptions & { extraEnv?: Record<string, string> } = {}) {
  const { file, prefixArgs } = resolveCli(bin);
  return execa(file, [...prefixArgs, ...args], spawnOptions(opts));
}

/**
 * Detect a CLI by running `<bin> --version`. Returns the trimmed version
 * string, or null if the binary is missing, errors, or hangs.
 */
export async function detectCli(bin: string, timeoutMs = 8000): Promise<string | null> {
  try {
    const { stdout, exitCode } = await runCli(bin, ["--version"], {
      timeout: timeoutMs,
      reject: false,
    });
    if (exitCode !== 0) return null;
    const out = String(stdout ?? "").trim();
    return out || "unknown";
  } catch {
    return null;
  }
}

/** Run a shell command (tests, pipeline stages) cross-platform. */
export function runShell(command: string, opts: ExecaOptions = {}) {
  return execa(command, spawnOptions({ ...opts, shell: true }));
}

/** Test-only. */
export function _resetCliCacheForTests(): void {
  resolvedCache.clear();
}

import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { CodexRateLimits, LimitWindow } from "./codex.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpawner, AgentResult, SpawnOptions } from "./types.js";
import { detectCli, runCli } from "../utils/cli.js";
import { AUTH_RE, QUOTA_RE } from "../utils/limits.js";

/**
 * Antigravity CLI (`agy`) spawner for the "gemini" seat.
 *
 *   agy -p "<prompt>" --output-format json --print-timeout <N>s [--model gemini-…]
 *
 * Envelope (stdout, one JSON object):
 *   { conversation_id, status, response, error?, duration_seconds,
 *     num_turns, usage: { input_tokens, output_tokens, … } }
 *
 * Findings from the installed binary (agy 1.5.26), not the docs:
 * - `--mode plan` does not answer; it writes an implementation plan and
 *   asks for approval. Read-only calls therefore pass no `--mode` and run
 *   in a fresh empty temp folder that is checked afterwards.
 * - `--print-timeout` defaults to no limit; it is always passed here.
 * - A denied tool call exits 0 with a notice on stderr; stderr is surfaced
 *   as a warning.
 */

export interface AgyEnvelope {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: unknown;
  duration_seconds?: number;
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens?: number;
  };
}

const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * The gemini seat runs Gemini models only: the slug must start with
 * "gemini", and Orchestrator models (gemini-pro-orchestrator*) are refused
 * because they are routers, not a Gemini model choice.
 */
export function isAllowedGeminiModel(model: string): boolean {
  return model.startsWith("gemini") && !/orchestrator/i.test(model);
}

/** agy's own limit sits a little under the process timeout so it can return its envelope. */
export function printTimeoutSeconds(timeoutMs: number = DEFAULT_TIMEOUT_MS): number {
  return Math.max(30, Math.floor(timeoutMs / 1000) - 15);
}

export function buildAgyArgs(options: SpawnOptions): string[] {
  const args = [
    "-p",
    options.prompt,
    "--output-format",
    "json",
    "--print-timeout",
    `${printTimeoutSeconds(options.timeout)}s`,
  ];

  if (options.model) {
    args.push("--model", options.model);
  }

  if (!options.readOnly && options.allowPermissionBypass) {
    args.push("--dangerously-skip-permissions");
  }

  // Image calls only need agy's built-in image generator: keep its terminal restricted.
  if (options.purpose === "image") {
    args.push("--sandbox");
  }

  return args;
}

function firstLine(text: string, max = 200): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function errorText(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const e = error as { message?: unknown };
    if (typeof e.message === "string") return e.message;
    return JSON.stringify(error);
  }
  return String(error);
}


export type AgyErrorKind = "quota" | "auth" | "unknown";

export function classifyAgyErrorKind(text: string): AgyErrorKind {
  if (QUOTA_RE.test(text)) return "quota";
  if (AUTH_RE.test(text)) return "auth";
  return "unknown";
}

/** Turn any agy failure text into one clear line. */
export function classifyAgyError(text: string, status = "ERROR"): string {
  const line = firstLine(text) || "no error text";
  const kind = classifyAgyErrorKind(text);
  if (kind === "quota") return `agy quota exhausted: ${line}. Check \`agy usage\` and wait for the reset.`;
  if (kind === "auth") return `agy is not signed in: run \`agy\` once in a terminal to sign in. (${line})`;
  return `agy failed (${status}): ${line}`;
}

/** Find the JSON envelope in stdout (tolerates leading log lines). */
export function extractEnvelope(stdout: string): AgyEnvelope | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse().filter((l) => l.trim().startsWith("{"))];
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed && typeof parsed === "object" && ("status" in parsed || "response" in parsed)) {
        return parsed as AgyEnvelope;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function parseAgyOutput(
  run: { stdout: string; stderr: string; exitCode: number },
  options: SpawnOptions,
  duration_ms: number
): AgentResult {
  const base = {
    taskId: options.taskId,
    agent: "gemini" as const,
    model: options.model ?? "default",
    duration_ms,
    changes: null,
    tests: null,
  };
  const warnings: string[] = [];
  const stderrLine = firstLine(run.stderr);

  const envelope = extractEnvelope(run.stdout);
  if (!envelope) {
    const detail = run.stderr.trim() || run.stdout.trim() || `exit code ${run.exitCode}`;
    return {
      ...base,
      status: "failed",
      result: classifyAgyError(detail, `exit ${run.exitCode}`),
      cost: { usd: null, tokens_in: null, tokens_out: null },
      session: { id: options.taskId, resumable: false },
    };
  }

  const status = envelope.status ?? "UNKNOWN";
  const cost = {
    usd: null,
    tokens_in: envelope.usage?.input_tokens ?? null,
    tokens_out: envelope.usage?.output_tokens ?? null,
  };
  const session = {
    id: envelope.conversation_id || options.taskId,
    resumable: Boolean(envelope.conversation_id),
  };

  if (status === "SUCCESS") {
    if (stderrLine) warnings.push(`agy stderr: ${stderrLine}`);
    return {
      ...base,
      status: "completed",
      result: envelope.response ?? "",
      cost,
      session,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  const detail = errorText(envelope.error) || run.stderr.trim() || envelope.response || `status ${status}`;
  return {
    ...base,
    status: "failed",
    result: classifyAgyError(detail, status),
    cost,
    session,
  };
}

export interface AgyQuotaBucket {
  id: string;
  window: string;
  remaining_fraction: number;
  reset_time: string | null;
}

export type AgyQuota =
  | { ok: true; gemini: AgyQuotaBucket[]; exhausted: AgyQuotaBucket | null }
  // kind "auth" / "quota": a clear signed-out or out-of-quota answer.
  // kind "unknown": the output could not be read (format change, timeout…).
  | { ok: false; error: string; kind: AgyErrorKind };

/**
 * Parse `agy usage --json`. Only the "Gemini Models" group matters: the
 * gemini seat never uses the Claude/GPT group.
 */
export function parseAgyUsage(stdout: string, exitCode = 0, stderr = ""): AgyQuota {
  const env = extractEnvelope(stdout) as (AgyEnvelope & { command?: { data?: { groups?: unknown } } }) | null;
  if (!env || exitCode !== 0 || (env.status && env.status !== "SUCCESS")) {
    const detail = errorText(env?.error) || stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
    return {
      ok: false,
      error: classifyAgyError(detail, env?.status ?? `exit ${exitCode}`),
      kind: classifyAgyErrorKind(detail),
    };
  }
  const groups = Array.isArray(env.command?.data?.groups) ? (env.command!.data!.groups as Array<Record<string, unknown>>) : [];
  const group = groups.find((g) => typeof g.name === "string" && /^gemini/i.test(g.name));
  if (!group || !Array.isArray(group.buckets)) {
    return { ok: false, error: "agy usage: no Gemini quota group in the output (format changed?)", kind: "unknown" };
  }
  const gemini: AgyQuotaBucket[] = (group.buckets as Array<Record<string, unknown>>).map((b) => ({
    id: String(b.id ?? ""),
    window: String(b.window ?? ""),
    remaining_fraction: typeof b.remaining_fraction === "number" ? b.remaining_fraction : NaN,
    reset_time: typeof b.reset_time === "string" ? b.reset_time : null,
  }));
  const exhausted = gemini.find((b) => Number.isFinite(b.remaining_fraction) && b.remaining_fraction <= 0) ?? null;
  return { ok: true, gemini, exhausted };
}

/**
 * The Gemini 5-hour and weekly buckets as limit windows (used % = 1 minus the
 * remaining fraction), in the shape the step-down reads for codex too. null
 * when agy gave no usable bucket.
 */
export function agyQuotaLimits(q: AgyQuota | null): CodexRateLimits | null {
  if (!q?.ok) return null;
  const window = (minutes: number, match: RegExp): LimitWindow | null => {
    const b = q.gemini.find((x) => match.test(x.window) || match.test(x.id));
    if (!b || !Number.isFinite(b.remaining_fraction)) return null;
    const used = Math.round((1 - Math.min(1, Math.max(0, b.remaining_fraction))) * 1000) / 10;
    return { used_percent: used, window_minutes: minutes, resets_at: b.reset_time };
  };
  const primary = window(300, /(^|-)5h$/i);
  const secondary = window(10080, /weekly/i);
  if (!primary && !secondary) return null;
  return { primary, secondary, plan_type: null, reached: null };
}

/**
 * One line for aog_usage. This is the Antigravity account quota that agy
 * itself enforces (its "Gemini Models" group), not the Gemini app's limits,
 * which have their own windows and resets: say so, and give used and left.
 */
export function formatAgyQuota(q: AgyQuota): string {
  if (!q.ok) return q.error;
  return (
    "gemini seat quota (Antigravity, from `agy usage`; not the Gemini app's limits): " +
    q.gemini
      .map((b) => {
        const left = Math.min(1, Math.max(0, b.remaining_fraction)) * 100;
        const pct = Number.isFinite(b.remaining_fraction)
          ? `${(100 - left).toFixed(1)}% used, ${left.toFixed(1)}% left`
          : "unknown";
        return `${b.window || b.id} ${pct}${b.reset_time ? ` (resets ${b.reset_time})` : ""}`;
      })
      .join("; ")
  );
}

export class AgySpawner implements AgentSpawner {
  readonly name = "gemini" as const;
  readonly binary = "agy";

  async isAvailable(): Promise<boolean> {
    return (await detectCli(this.binary)) !== null;
  }

  async getVersion(): Promise<string | null> {
    return detectCli(this.binary);
  }

  /** `agy usage --json`: sign-in and Gemini quota check. No model call. */
  async quota(timeoutMs = 15_000): Promise<AgyQuota> {
    try {
      const r = await runCli(this.binary, ["usage", "--json"], { timeout: timeoutMs, reject: false, extraEnv: { NO_COLOR: "1" } });
      const run = r as unknown as { stdout?: unknown; stderr?: unknown; exitCode?: number; timedOut?: boolean };
      if (run.timedOut) return { ok: false, error: `agy usage timed out after ${Math.round(timeoutMs / 1000)}s`, kind: "unknown" };
      return parseAgyUsage(String(run.stdout ?? ""), run.exitCode ?? 1, String(run.stderr ?? ""));
    } catch (error) {
      return { ok: false, error: `agy usage failed to start: ${firstLine((error as Error).message ?? String(error))}`, kind: "unknown" };
    }
  }

  async spawn(options: SpawnOptions): Promise<AgentResult> {
    const startTime = Date.now();

    if (options.model && !isAllowedGeminiModel(options.model)) {
      return {
        taskId: options.taskId,
        agent: "gemini",
        model: options.model,
        status: "failed",
        duration_ms: 0,
        result: `agy model refused: "${options.model}". The gemini seat runs Gemini models only (slug starts with "gemini", no Orchestrator).`,
        cost: { usd: null, tokens_in: null, tokens_out: null },
        changes: null,
        tests: null,
        session: { id: options.taskId, resumable: false },
        notSpawned: true,
      };
    }

    // Read-only: run in a fresh empty folder so agy (auto mode by default)
    // has nothing of the user's to edit; verify it stayed empty.
    const scratch = options.readOnly ? await mkdtemp(join(tmpdir(), "aog-agy-")) : null;
    const cwd = scratch ?? options.cwd;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;

    let result: AgentResult;
    try {
      const run = await runCli(this.binary, buildAgyArgs(options), {
        cwd,
        timeout,
        reject: false,
        extraEnv: { NO_COLOR: "1" },
      });
      const duration_ms = Date.now() - startTime;
      const r = run as unknown as { stdout?: unknown; stderr?: unknown; exitCode?: number; timedOut?: boolean; code?: string; failed?: boolean };

      if (r.timedOut) {
        result = this.fail(options, duration_ms, "timeout", `agy timed out after ${Math.round(timeout / 1000)}s`);
      } else if (r.code === "ENOENT") {
        result = this.fail(options, duration_ms, "failed", "agy not found on PATH: install the Antigravity CLI.");
      } else {
        result = parseAgyOutput(
          { stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), exitCode: r.exitCode ?? 1 },
          options,
          duration_ms
        );
      }
    } catch (error: unknown) {
      const err = error as { code?: string; message?: string };
      const msg = err.code === "ENOENT"
        ? "agy not found on PATH: install the Antigravity CLI."
        : `agy failed to start: ${firstLine(err.message ?? String(error))}`;
      result = this.fail(options, Date.now() - startTime, "failed", msg);
    }

    if (scratch) {
      const leftovers = await readdir(scratch).catch(() => [] as string[]);
      if (leftovers.length > 0) {
        const note = `agy created files in its read-only scratch folder (left for inspection at ${scratch}): ${leftovers.slice(0, 10).join(", ")}`;
        result.warnings = [...(result.warnings ?? []), note];
      } else {
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }

    return result;
  }

  async kill(pid: number): Promise<void> {
    const treeKill = (await import("tree-kill")).default;
    return new Promise((resolve) => {
      treeKill(pid, "SIGTERM", () => resolve());
    });
  }

  private fail(options: SpawnOptions, duration_ms: number, status: "failed" | "timeout", message: string): AgentResult {
    return {
      taskId: options.taskId,
      agent: "gemini",
      model: options.model ?? "default",
      status,
      duration_ms,
      result: message,
      cost: { usd: null, tokens_in: null, tokens_out: null },
      changes: null,
      tests: null,
      session: { id: options.taskId, resumable: false },
    };
  }
}

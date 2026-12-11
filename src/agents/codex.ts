import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { EFFORT_LEVELS, type AgentSpawner, type AgentResult, type SpawnOptions, type CostInfo, type SessionInfo } from "./types.js";
import { detectCli, runCli } from "../utils/cli.js";

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME : join(homedir(), ".codex");
}

interface CodexTurnEvent {
  type: string;
  usage?: { input_tokens: number; output_tokens: number; cached_input_tokens?: number };
  message?: string | { content: Array<{ type: string; text?: string }> };
  item?: { id?: string; type?: string; text?: string };
  error?: { message?: string };
  thread_id?: string;
  threadId?: string;
}

export interface CodexArgsOptions {
  /** MCP server names to turn off for this call (-c mcp_servers.<name>.enabled=false). */
  disableMcpServers?: string[];
}

// Names that are safe as a bare TOML dotted-key segment.
const SAFE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Build `codex exec` arguments. The old auto-approve flag no longer exists (codex
 * 0.16x); writes use `--sandbox workspace-write`, read-only calls use
 * `--sandbox read-only`.
 */
export function buildCodexArgs(options: SpawnOptions, extra: CodexArgsOptions = {}): string[] {
  const args: string[] = [
    "exec",
    options.prompt,
    "--json",
    "--sandbox",
    options.readOnly ? "read-only" : "workspace-write",
    "--cd",
    options.cwd,
    "--skip-git-repo-check",
  ];

  for (const name of extra.disableMcpServers ?? []) {
    if (SAFE_KEY.test(name)) {
      args.push("-c", `mcp_servers.${name}.enabled=false`);
    }
  }

  // Reasoning effort (TOML string). Without it codex uses the user's or the
  // project's config.toml, which may be "low".
  if (options.effort && (EFFORT_LEVELS as readonly string[]).includes(options.effort)) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }

  if (options.model) {
    args.push("-m", options.model);
  }

  return args;
}

/**
 * Model and effort from a codex rollout: the first `turn_context` line.
 * `codex exec --json` does not report them; the rollout codex writes for
 * the thread does. Reads only those two fields.
 */
export function parseRolloutRunInfo(text: string): { model: string | null; effort: string | null } | null {
  for (const line of text.split(/\r?\n/)) {
    const info = turnContextInfo(line);
    if (info) return info;
  }
  return null;
}

function turnContextInfo(line: string): { model: string | null; effort: string | null } | null {
  if (!line.includes("turn_context")) return null;
  try {
    const e = JSON.parse(line);
    if (e?.type !== "turn_context" || !e.payload || typeof e.payload !== "object") return null;
    const model = typeof e.payload.model === "string" ? e.payload.model : null;
    const effort = typeof e.payload.effort === "string" ? e.payload.effort : null;
    return model || effort ? { model, effort } : null;
  } catch {
    return null;
  }
}

function dayDirs(home: string, times: number[]): string[] {
  const pad = (n: number) => String(n).padStart(2, "0");
  const dirs = new Set<string>();
  for (const t of times) {
    const d = new Date(t);
    dirs.add(join(home, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    dirs.add(join(home, "sessions", String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  return [...dirs];
}

/**
 * Find the rollout for this AOG call's own thread
 * (<home>/sessions/<yyyy>/<mm>/<dd>/rollout-*-<threadId>.jsonl, dated by
 * when the call ran) and read its model and effort. Best effort: any
 * problem gives null, never an error.
 */
export async function readCodexRunInfo(
  home: string,
  threadId: string,
  times: number[]
): Promise<{ model: string | null; effort: string | null } | null> {
  if (!/^[A-Za-z0-9-]+$/.test(threadId)) return null;
  try {
    for (const dir of dayDirs(home, times)) {
      const names = await readdir(dir).catch(() => [] as string[]);
      const name = names.find((n) => n.startsWith("rollout-") && n.endsWith(`-${threadId}.jsonl`));
      if (!name) continue;
      return await firstTurnContext(join(dir, name));
    }
  } catch {
    // best effort
  }
  return null;
}

async function firstTurnContext(path: string, maxLines = 200): Promise<{ model: string | null; effort: string | null } | null> {
  const stream = createReadStream(path, { encoding: "utf-8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of lines) {
      const info = turnContextInfo(line);
      if (info) return info;
      if (++n >= maxLines) break;
    }
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** Parse names from `codex mcp list --json`. Reads only `name`. */
export function parseMcpServerNames(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s) => s && typeof s.name === "string" && s.enabled !== false)
      .map((s) => s.name as string);
  } catch {
    return [];
  }
}

export interface ParsedCodex {
  text: string;
  threadId: string | null;
  tokensIn: number;
  tokensOut: number;
  error: string | null;
  turnCompleted: boolean;
}

/**
 * Parse `codex exec --json` JSONL. The answer is the LAST agent_message
 * (earlier ones are preambles like "I'm using the imagegen skill…").
 */
export function parseCodexEvents(stdout: string): ParsedCodex {
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const messages: string[] = [];
  let tokensIn = 0;
  let tokensOut = 0;
  let threadId: string | null = null;
  let error: string | null = null;
  let turnCompleted = false;

  for (const line of lines) {
    let event: CodexTurnEvent;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    if (event.type === "turn.completed") turnCompleted = true;
    if (event.type === "turn.completed" && event.usage) {
      tokensIn += event.usage.input_tokens ?? 0;
      tokensOut += event.usage.output_tokens ?? 0;
    }

    if (event.type === "item.completed") {
      if (event.item?.type === "agent_message" && event.item.text) {
        messages.push(event.item.text);
      } else if (!event.item?.type && event.item?.text) {
        messages.push(event.item.text);
      } else if (event.message && typeof event.message === "object") {
        const text = event.message.content
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("");
        if (text) messages.push(text);
      }
    }

    if (event.type === "error" || event.type === "turn.failed") {
      const msg = typeof event.message === "string" ? event.message : event.error?.message;
      if (msg) error = msg;
    }

    if (event.thread_id || event.threadId) {
      threadId = event.thread_id ?? event.threadId ?? null;
    }
  }

  return {
    text: messages.length ? messages[messages.length - 1] : "",
    threadId,
    tokensIn,
    tokensOut,
    error,
    turnCompleted,
  };
}

function firstLine(text: string, max = 200): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export class CodexSpawner implements AgentSpawner {
  readonly name = "codex" as const;
  private mcpNames: Promise<string[]> | null = null;

  /** Set from config (agents.codex.disable_mcp_servers, default true). */
  disableMcpServers = true;

  async isAvailable(): Promise<boolean> {
    return (await detectCli("codex")) !== null;
  }

  async getVersion(): Promise<string | null> {
    return detectCli("codex");
  }

  /** Names of the user's configured MCP servers (local call, cached). */
  private listMcpServers(): Promise<string[]> {
    if (!this.mcpNames) {
      this.mcpNames = runCli("codex", ["mcp", "list", "--json"], { timeout: 10_000, reject: false })
        .then((r) => parseMcpServerNames(String(r.stdout ?? "")))
        .catch(() => []);
    }
    return this.mcpNames;
  }

  async spawn(options: SpawnOptions): Promise<AgentResult> {
    const startTime = Date.now();
    const disable = this.disableMcpServers ? await this.listMcpServers() : [];
    const args = buildCodexArgs(options, { disableMcpServers: disable });

    try {
      const run = await runCli("codex", args, {
        cwd: options.cwd,
        timeout: options.timeout ?? 300_000,
        reject: false,
        extraEnv: { NO_COLOR: "1" },
      });
      const duration_ms = Date.now() - startTime;
      const r = run as unknown as { stdout?: unknown; stderr?: unknown; exitCode?: number; timedOut?: boolean; code?: string };

      if (r.timedOut) {
        return this.errorResult(options, duration_ms, "timeout", "Agent timed out");
      }
      if (r.code === "ENOENT") {
        return this.errorResult(options, duration_ms, "failed", "codex not found on PATH.");
      }

      const result = this.parseOutput(String(r.stdout ?? ""), String(r.stderr ?? ""), options, duration_ms, r.exitCode ?? 1);
      return await this.withRunInfo(result, [startTime, Date.now()]);
    } catch (error: unknown) {
      const duration_ms = Date.now() - startTime;
      const err = error as { stderr?: string; message?: string };
      return this.errorResult(options, duration_ms, "failed", firstLine(err.stderr ?? err.message ?? "Unknown error"));
    }
  }

  async kill(pid: number): Promise<void> {
    const treeKill = (await import("tree-kill")).default;
    return new Promise((resolve) => {
      treeKill(pid, "SIGTERM", () => resolve());
    });
  }

  /** Stamp the model and effort codex reports for this call's thread. Never throws. */
  private async withRunInfo(result: AgentResult, times: number[]): Promise<AgentResult> {
    if (!result.session.resumable) {
      return { ...result, ran: { model: null, effort: null, source: "not reported: codex gave no thread id" } };
    }
    const info = await readCodexRunInfo(this.home(), result.session.id, times).catch(() => null);
    if (!info) {
      return { ...result, ran: { model: null, effort: null, source: "not reported: no codex rollout found for the thread" } };
    }
    return {
      ...result,
      model: info.model ?? result.model,
      ran: { model: info.model, effort: info.effort, source: "codex rollout turn_context" },
    };
  }

  /** Overridable in tests. */
  home(): string {
    return codexHome();
  }

  private parseOutput(
    stdout: string,
    stderr: string,
    options: SpawnOptions,
    duration_ms: number,
    exitCode: number
  ): AgentResult {
    const parsed = parseCodexEvents(stdout);

    const cost: CostInfo = {
      usd: null,
      tokens_in: parsed.tokensIn || null,
      tokens_out: parsed.tokensOut || null,
    };

    const session: SessionInfo = {
      id: parsed.threadId ?? options.taskId,
      resumable: parsed.threadId !== null,
    };

    // A transient `error` event (e.g. reconnecting) followed by a completed
    // turn is not a failure.
    const failed = exitCode !== 0 || (parsed.error !== null && !parsed.turnCompleted);
    const result = failed
      ? `codex failed: ${firstLine(parsed.error ?? (stderr || parsed.text || `exit code ${exitCode}`))}`
      : parsed.text;

    return {
      taskId: options.taskId,
      agent: "codex",
      model: options.model ?? "default",
      status: failed ? "failed" : "completed",
      duration_ms,
      result,
      cost,
      changes: null,
      tests: null,
      session,
    };
  }

  private errorResult(
    options: SpawnOptions,
    duration_ms: number,
    status: "failed" | "timeout",
    message: string
  ): AgentResult {
    return {
      taskId: options.taskId,
      agent: "codex",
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

/**
 * Background jobs for aog_image and aog_research (`background: true`).
 *
 * Claude Code runs MCP calls that are not marked read-only one at a time, so
 * a foreground image or research call holds up the calls after it (and waits
 * for the ones before it). In the background the call returns at once with a
 * task id, the job runs inside this AOG server through the same code path as
 * a foreground call, and the caller collects the result with
 * `aog_status { task_id, wait_seconds }`, which is read-only and so runs
 * beside consults.
 *
 * The job record is `.aog/sessions/<task_id>.json` (mode "background"):
 * written before the call returns, refreshed by a heartbeat, and finally
 * holding the same result object the foreground call returns. A job lives
 * and dies with its server: a record still "running" whose server is gone
 * reads as "lost".
 *
 * Output claims: one job at a time per output path in this server
 * (foreground and background alike), so two jobs never write one file.
 */
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { loadSession, saveSession } from "../utils/session.js";

export const HEARTBEAT_MS = 30_000;
/** A running record from another server with no heartbeat for this long is lost. */
export const LOST_AFTER_MS = 3 * HEARTBEAT_MS;
export const MAX_WAIT_SECONDS = 1800;
const POLL_MS = 2_000;

/** This server's id. A record with another id belongs to another AOG server. */
export const SERVER_ID = randomUUID();

export type BackgroundTool = "aog_image" | "aog_research";
export type JobStatus = "running" | "completed" | "failed" | "lost";

export interface JobRecord {
  mode: "background";
  tool: BackgroundTool;
  task_id: string;
  status: "running" | "completed" | "failed";
  server_id: string;
  started_at: string;
  heartbeat_at: string;
  finished_at: string | null;
  out_path: string | null;
  /** The foreground call's result object, once the job has ended. */
  result: Record<string, unknown> | null;
  error: string | null;
}

/** This server's running jobs; each promise settles (never rejects) once the final record is written. */
const jobs = new Map<string, Promise<void>>();

// --- Output claims (this server only) ---------------------------------------

const claims = new Map<string, string>(); // absolute path -> owner

/** The absolute form of an output path, as the tools resolve it (against the project root). */
export function outputKey(path: string, projectRoot: string = process.cwd()): string {
  return resolve(isAbsolute(path) ? path : join(projectRoot, path));
}

/** Claim an output path for `owner`. False if another owner holds it. */
export function claimOutput(key: string, owner: string): boolean {
  const holder = claims.get(key);
  if (holder && holder !== owner) return false;
  claims.set(key, owner);
  return true;
}

export function releaseOutput(key: string, owner: string): void {
  if (claims.get(key) === owner) claims.delete(key);
}

function claimRefusal(tool: BackgroundTool, shown: string, key: string): Record<string, unknown> {
  return {
    tool,
    status: "failed",
    error: `${shown} is being written by another AOG job in this server (${claims.get(key)}); use another path or collect that job first.`,
    duration_ms: 0,
  };
}

/** Run a foreground call holding its output path, so a background job can't write the same file meanwhile. */
export async function withOutputClaim(
  tool: BackgroundTool,
  out: { shown: string; key: string } | null,
  fn: () => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  if (!out) return fn();
  const owner = `foreground ${randomUUID().slice(0, 8)}`;
  if (!claimOutput(out.key, owner)) return claimRefusal(tool, out.shown, out.key);
  try {
    return await fn();
  } finally {
    releaseOutput(out.key, owner);
  }
}

// --- Starting a job ------------------------------------------------------------

export interface JobDeps {
  now?: () => number;
  heartbeatMs?: number;
  save?: (taskId: string, data: Record<string, unknown>) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Start `run` in the background and return at once. The record is written
 * before this returns; if that write fails, nothing is started. The job
 * never rejects: any error, including a failed record write, ends up in the
 * record or, as a last resort, on stderr.
 */
export async function startJob(
  tool: BackgroundTool,
  out: { shown: string; key: string } | null,
  run: () => Promise<Record<string, unknown>>,
  deps: JobDeps = {}
): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const save = deps.save ?? saveSession;
  const log = deps.log ?? ((m: string) => console.error(m));
  const iso = () => new Date(now()).toISOString();
  const taskId = `bg-${randomUUID().slice(0, 8)}`;

  if (out && !claimOutput(out.key, taskId)) return claimRefusal(tool, out.shown, out.key);
  const release = () => {
    if (out) releaseOutput(out.key, taskId);
  };

  const record: JobRecord = {
    mode: "background",
    tool,
    task_id: taskId,
    status: "running",
    server_id: SERVER_ID,
    started_at: iso(),
    heartbeat_at: iso(),
    finished_at: null,
    out_path: out?.shown ?? null,
    result: null,
    error: null,
  };
  try {
    await save(taskId, { ...record });
  } catch (error) {
    release();
    return {
      tool,
      status: "failed",
      error: `could not write the job record, so the job was not started: ${(error as Error).message}`,
      duration_ms: 0,
    };
  }

  // One write at a time per job, so a late heartbeat never lands after the final record.
  let chain: Promise<void> = Promise.resolve();
  const write = (patch: Partial<JobRecord>): Promise<void> => {
    Object.assign(record, patch);
    const snapshot = { ...record };
    chain = chain
      .then(() => save(taskId, snapshot as unknown as Record<string, unknown>))
      .catch((error) => log(`[aog] background ${taskId}: could not write its record (${(error as Error).message})`));
    return chain;
  };

  let ended = false;
  const timer = setInterval(() => {
    if (!ended) void write({ heartbeat_at: iso() });
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref?.();

  let started: Promise<Record<string, unknown>>;
  try {
    started = run();
  } catch (error) {
    started = Promise.reject(error);
  }

  const done = started
    .then(
      (result) => {
        const ok = result.status === "completed";
        return {
          status: ok ? ("completed" as const) : ("failed" as const),
          result,
          error: ok ? null : String(result.error ?? result.status ?? "failed"),
        };
      },
      (error) => ({ status: "failed" as const, result: null, error: error instanceof Error ? error.message : String(error) })
    )
    .then((end) => {
      ended = true;
      clearInterval(timer);
      release();
      return write({ ...end, finished_at: iso(), heartbeat_at: iso() });
    })
    .catch((error) => log(`[aog] background ${taskId}: ${(error as Error)?.message ?? String(error)}`))
    .finally(() => {
      ended = true;
      clearInterval(timer);
      release();
      jobs.delete(taskId);
    });
  jobs.set(taskId, done);

  return {
    tool,
    status: "started",
    task_id: taskId,
    ...(out ? { out_path: out.shown } : {}),
    collect: `aog_status { task_id: "${taskId}", wait_seconds: 600 }`,
  };
}

// --- Reading and waiting ---------------------------------------------------------

export function isJobRecord(data: unknown): data is JobRecord {
  return Boolean(data && typeof data === "object" && (data as { mode?: unknown }).mode === "background");
}

/** A record's status now: "lost" when it says running but its server is gone. */
export function jobStatus(record: JobRecord, now: number = Date.now()): JobStatus {
  if (record.status !== "running") return record.status;
  if (record.server_id === SERVER_ID) return jobs.has(record.task_id) ? "running" : "lost";
  const beat = Date.parse(record.heartbeat_at);
  return Number.isFinite(beat) && now - beat <= LOST_AFTER_MS ? "running" : "lost";
}

/** The record and its status now, or null if there is no background job with this id. */
export async function readJob(taskId: string): Promise<{ record: JobRecord; status: JobStatus } | null> {
  const data = await loadSession(taskId);
  if (!isJobRecord(data)) return null;
  return { record: data, status: jobStatus(data) };
}

/**
 * Wait up to `seconds` for a job to end: on this server's own jobs directly,
 * otherwise by reading the record every 2 s. Returns as soon as the job
 * ends or is lost, when the time is up, or when `signal` aborts.
 */
export async function waitForJob(
  taskId: string,
  seconds: number,
  signal?: AbortSignal,
  pollMs: number = POLL_MS
): Promise<{ record: JobRecord; status: JobStatus } | null> {
  const deadline = Date.now() + Math.min(Math.max(0, seconds), MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    const job = await readJob(taskId);
    if (!job || job.status !== "running") return job;
    const left = deadline - Date.now();
    if (left <= 0 || signal?.aborted) return job;
    await pause(jobs.get(taskId) ?? null, Math.min(pollMs, left), signal);
  }
}

/** Until `job` settles, `ms` pass, or `signal` aborts; leaves no timer or listener behind. */
function pause(job: Promise<void> | null, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolveWait) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolveWait();
    };
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
    job?.then(finish, finish);
  });
}

/** For tests: wait until every job this server started has written its final record. */
export async function settleAllJobs(): Promise<void> {
  await Promise.all([...jobs.values()]);
}

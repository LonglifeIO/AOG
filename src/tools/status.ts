import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isJobRecord, jobStatus, readJob, waitForJob, type JobRecord, type JobStatus } from "./background.js";

interface StatusArgs {
  task_id?: string;
  detail_level?: "summary" | "diffs" | "full";
  wait_seconds?: number;
}

/** A background job as aog_status shows it; the result only when asked for by task_id. */
export function jobView(record: JobRecord, status: JobStatus, withResult: boolean): Record<string, unknown> {
  const end = record.finished_at ? Date.parse(record.finished_at) : null;
  return {
    taskId: record.task_id,
    mode: "background",
    tool: record.tool,
    status,
    started_at: record.started_at,
    finished_at: record.finished_at,
    duration_ms: end !== null ? end - Date.parse(record.started_at) : null,
    ...(record.out_path ? { out_path: record.out_path } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(status === "lost"
      ? {
          error:
            "The AOG server that ran this job stopped before it finished (its Claude Code session ended or the server restarted). " +
            "Its result is unknown: check out_path, then run it again if needed.",
        }
      : {}),
    ...(withResult && record.result ? { result: record.result } : {}),
  };
}

export async function handleStatus(
  args: StatusArgs,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const sessionsDir = join(process.cwd(), ".aog", "sessions");
  const detail = args.detail_level ?? "summary";

  // A background job asked for by id: wait if asked, then its record with the result.
  if (args.task_id) {
    const job = args.wait_seconds ? await waitForJob(args.task_id, args.wait_seconds, signal) : await readJob(args.task_id);
    if (job) return { sessions: [jobView(job.record, job.status, true)], total: 1 };
  }

  try {
    const files = await readdir(sessionsDir);
    const sessions: Record<string, unknown>[] = [];

    for (const file of files) {
      if (!file.endsWith(".json")) continue;

      const taskId = file.replace(".json", "");
      if (args.task_id && taskId !== args.task_id) continue;

      try {
        const raw = await readFile(join(sessionsDir, file), "utf-8");
        const data = JSON.parse(raw);

        if (isJobRecord(data)) {
          sessions.push(jobView(data, jobStatus(data), Boolean(args.task_id)));
        } else if (detail === "summary") {
          // Compact: just status, mode, duration
          sessions.push({
            taskId,
            mode: data.mode ?? data.pipeline ?? "unknown",
            status: data.status ?? "unknown",
            duration_ms: data.duration_ms ?? null,
          });
        } else if (detail === "diffs") {
          // Include diffs but not reviews or raw stdout
          const agents: Record<string, unknown> = {};
          if (data.agents) {
            for (const [id, agent] of Object.entries(data.agents as Record<string, Record<string, unknown>>)) {
              agents[id] = {
                status: agent.status,
                diff: agent.diff ?? null,
                diffSummary: agent.diffSummary ?? null,
                files_changed: agent.files_changed ?? null,
              };
            }
          }
          sessions.push({
            taskId,
            mode: data.mode,
            status: data.status,
            duration_ms: data.duration_ms,
            agents,
            synthesis: data.synthesis ?? null,
          });
        } else {
          // Full: return everything from the session file
          sessions.push({ taskId, ...data });
        }
      } catch {
        // Skip corrupt files
      }
    }

    return { sessions, total: sessions.length };
  } catch {
    return { sessions: [], total: 0 };
  }
}

import type { AgentManager } from "../agents/manager.js";
import type { WorktreeManager } from "../worktree/manager.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PipelineState } from "../agents/types.js";
import { readJob } from "./background.js";

interface CancelArgs {
  task_id: string;
  force?: boolean;
}

export async function handleCancel(
  args: CancelArgs,
  agentManager: AgentManager,
  worktreeManager: WorktreeManager
): Promise<
  | { taskId: string; status: "cancelled"; cleaned_up: { processes_killed: number; worktrees_removed: number } }
  | { taskId: string; status: "not_cancelled"; error: string }
> {
  // Background jobs can't be stopped yet: say so rather than report a cancel that didn't happen.
  const job = await readJob(args.task_id).catch(() => null);
  if (job) {
    return {
      taskId: args.task_id,
      status: "not_cancelled",
      error:
        `aog_cancel can't stop a background job yet; ${args.task_id} is ${job.status}. ` +
        `Collect it with aog_status { task_id: "${args.task_id}", wait_seconds }.`,
    };
  }
  let processesKilled = 0;
  let worktreesRemoved = 0;

  try {
    await agentManager.killAll(args.task_id);
    processesKilled++;
  } catch {
    // Best effort
  }

  const agents = ["claude", "codex", "gemini"] as const;
  for (const agent of agents) {
    try {
      await worktreeManager.remove(args.task_id, agent);
      worktreesRemoved++;
    } catch {
      // Worktree may not exist
    }
  }

  try {
    const sessionFile = join(process.cwd(), ".aog", "sessions", `${args.task_id}.json`);
    const data = await readFile(sessionFile, "utf-8");
    const state: PipelineState = JSON.parse(data);
    state.status = "cancelled";
    state.updatedAt = new Date().toISOString();
    await writeFile(sessionFile, JSON.stringify(state, null, 2), "utf-8");
  } catch {
    // Session file may not exist
  }

  return {
    taskId: args.task_id,
    status: "cancelled",
    cleaned_up: { processes_killed: processesKilled, worktrees_removed: worktreesRemoved },
  };
}

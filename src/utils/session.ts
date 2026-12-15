import { writeFile, readFile, mkdir, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const SESSIONS_DIR = join(process.cwd(), ".aog", "sessions");

/**
 * Persist full tool result to session file.
 * The tool handler returns a compact summary; full data goes here.
 */
export async function saveSession(taskId: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const filePath = join(SESSIONS_DIR, `${taskId}.json`);
  // A temp name per write: two writers (a job and its heartbeat, or two
  // servers) never share one, and a reader only ever sees a whole file.
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  await rename(tmpPath, filePath);
}

/**
 * Load full session data from disk.
 */
export async function loadSession(taskId: string): Promise<Record<string, unknown> | null> {
  try {
    const data = await readFile(join(SESSIONS_DIR, `${taskId}.json`), "utf-8");
    return JSON.parse(data);
  } catch {
    return null;
  }
}

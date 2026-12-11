import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { Effort } from "../agents/types.js";
import { handoffTimeouts } from "../utils/config.js";
import type { ProgressReporter } from "../interaction/progress.js";
import { saveSession } from "../utils/session.js";
import { codexHome } from "../agents/codex.js";
import { oneLine, resultFailure, runLabels, unavailableFailure } from "./handoff.js";

export interface ImageArgs {
  prompt: string;
  out_path: string;
  // Codex reasoning effort. Default medium (config agents.codex.image_effort).
  effort?: Effort;
  timeout?: number;
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);
export const IMAGE_TOOL_UNAVAILABLE = "IMAGE_TOOL_UNAVAILABLE";

export function buildImagePrompt(request: string): string {
  return [
    "Generate exactly one image with your built-in image generation tool.",
    `Use only the built-in tool. Do not run scripts, call any API, or use an OPENAI_API_KEY fallback. If the built-in tool is unavailable, reply with exactly ${IMAGE_TOOL_UNAVAILABLE}.`,
    "Do not copy, move or edit any files; AOG collects the generated image itself.",
    "After generating, reply with one short line describing the image.",
    "",
    "## Image request",
    request.trim(),
  ].join("\n");
}

export { codexHome };

/** Newest image file in <codexHome>/generated_images/<threadId>/, or null. */
export async function findGeneratedImage(home: string, threadId: string): Promise<string | null> {
  const dir = join(home, "generated_images", threadId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let best: { path: string; mtime: number } | null = null;
  for (const name of names) {
    if (!IMAGE_EXT.has(extname(name).toLowerCase())) continue;
    const p = join(dir, name);
    const s = await stat(p).catch(() => null);
    if (s?.isFile() && (!best || s.mtimeMs > best.mtime)) best = { path: p, mtime: s.mtimeMs };
  }
  return best?.path ?? null;
}

/**
 * aog_image — one image from Codex's built-in image tool.
 * Codex runs in an empty scratch folder; AOG copies the file out of
 * ~/.codex/generated_images/<thread_id>/ to out_path.
 */
export async function handleImage(
  args: ImageArgs,
  agentManager: AgentManager,
  progress?: ProgressReporter,
  projectRoot: string = process.cwd(),
  home: string = codexHome()
): Promise<Record<string, unknown>> {
  if (!args.prompt?.trim()) throw new Error("aog_image requires a prompt.");
  if (!args.out_path?.trim()) throw new Error("aog_image requires out_path.");

  const unavailable = unavailableFailure("codex", agentManager);
  if (unavailable) return { tool: "aog_image", ...unavailable };

  const taskId = randomUUID().slice(0, 8);
  const scratch = await mkdtemp(join(tmpdir(), "aog-img-"));
  const warnings: string[] = [];

  try {
    if (progress) await progress.notify("codex: generating image…", "image", "codex");
    const spawn = () =>
      agentManager.spawn("codex", {
        prompt: buildImagePrompt(args.prompt),
        cwd: scratch,
        taskId,
        readOnly: false, // workspace-write, confined to the empty scratch folder
        allowPermissionBypass: true,
        // One attempt, never retried (default 10 min; config defaults.timeouts.image).
        timeout: args.timeout ?? handoffTimeouts(agentManager.getConfig?.()).image,
        purpose: "image",
        ...(args.effort ? { effort: args.effort } : {}),
      });
    const result = progress ? await progress.withHeartbeat("codex", "image", spawn) : await spawn();
    const labels = runLabels(result);

    await saveSession(taskId, {
      mode: "image",
      agent: "codex",
      prompt: args.prompt,
      out_path: args.out_path,
      model: labels.model,
      effort: labels.effort,
      fullResult: result,
    }).catch(() => {});

    if (result.status !== "completed") {
      return { tool: "aog_image", taskId, ...resultFailure(result) };
    }
    if (result.result.includes(IMAGE_TOOL_UNAVAILABLE)) {
      return {
        tool: "aog_image",
        taskId,
        status: "failed",
        agent: "codex",
        error: "codex reports its built-in image tool is unavailable on this sign-in (check `codex features list` for image_generation).",
        duration_ms: result.duration_ms,
      };
    }

    const threadId = result.session.resumable ? result.session.id : null;
    const source = threadId ? await findGeneratedImage(home, threadId) : null;
    if (!source) {
      return {
        tool: "aog_image",
        taskId,
        status: "failed",
        agent: "codex",
        error: threadId
          ? `codex finished but no image was found in generated_images/${threadId}/. Reply: ${oneLine(result.result, 160)}`
          : "codex finished without a thread id, so AOG cannot locate the image.",
        duration_ms: result.duration_ms,
      };
    }

    const dest = isAbsolute(args.out_path) ? args.out_path : join(projectRoot, args.out_path);
    if (extname(dest).toLowerCase() !== extname(source).toLowerCase()) {
      warnings.push(`Image is ${extname(source)}; saved under the requested name ${args.out_path} without conversion.`);
    }
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(source, dest);
    const { size } = await stat(dest);

    const leftovers = await readdir(scratch).catch(() => [] as string[]);
    if (leftovers.length) warnings.push(`codex left files in its scratch folder (removed): ${leftovers.slice(0, 5).join(", ")}`);

    return {
      tool: "aog_image",
      taskId,
      status: "completed",
      agent: "codex",
      path: args.out_path,
      bytes: size,
      description: oneLine(result.result, 200),
      duration_ms: result.duration_ms,
      ...(warnings.length ? { warnings } : {}),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

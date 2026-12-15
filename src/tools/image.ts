import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join } from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { Effort } from "../agents/types.js";
import { handoffTimeouts } from "../utils/config.js";
import type { ProgressReporter } from "../interaction/progress.js";
import { saveSession } from "../utils/session.js";
import { codexHome } from "../agents/codex.js";
import { oneLine, resultFailure, runLabels, unavailableFailure } from "./handoff.js";

/** The seats that can make an image. codex is the default. */
export type ImageAgent = "codex" | "gemini";
export const IMAGE_AGENTS: readonly ImageAgent[] = ["codex", "gemini"];

export interface ImageArgs {
  prompt: string;
  out_path: string;
  // Which seat makes the image. Default codex (its built-in image tool);
  // gemini uses agy's built-in image generator.
  agent?: ImageAgent;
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

/** The same request for agy, whose image generator saves to the conversation's artifacts. */
export function buildGeminiImagePrompt(request: string): string {
  return [
    "Generate exactly one image with your built-in image generation.",
    `Use only the built-in image generation. Do not run terminal commands or scripts, and do not call any API. If built-in image generation is unavailable, reply with exactly ${IMAGE_TOOL_UNAVAILABLE}.`,
    "Do not create, copy, move or edit any files yourself; the image is saved to this conversation's artifacts and AOG collects it from there.",
    "After generating, reply with one short line describing the image.",
    "",
    "## Image request",
    request.trim(),
  ].join("\n");
}

export { codexHome };

/** agy's data folder; a conversation's artifacts are in brain/<conversation_id>/. */
export function agyHome(): string {
  return join(homedir(), ".gemini", "antigravity-cli");
}

/** Newest image file directly inside dir (subfolders are skipped), or null. */
async function newestImage(dir: string): Promise<string | null> {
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

/** Newest image file in <codexHome>/generated_images/<threadId>/, or null. */
export async function findGeneratedImage(home: string, threadId: string): Promise<string | null> {
  return newestImage(join(home, "generated_images", threadId));
}

/** Newest image file in <agyHome>/brain/<conversationId>/ (not its .system_generated copies), or null. */
export async function findAgyImage(home: string, conversationId: string): Promise<string | null> {
  return newestImage(join(home, "brain", conversationId));
}

/**
 * aog_image — one image from a seat's built-in image generation.
 * codex (default): AOG copies the file out of ~/.codex/generated_images/<thread_id>/.
 * gemini: agy saves it to ~/.gemini/antigravity-cli/brain/<conversation_id>/.
 * Either way the CLI runs in an empty scratch folder and AOG copies the image to out_path.
 */
export async function handleImage(
  args: ImageArgs,
  agentManager: AgentManager,
  progress?: ProgressReporter,
  projectRoot: string = process.cwd(),
  home: string = codexHome(),
  agyDir: string = agyHome()
): Promise<Record<string, unknown>> {
  if (!args.prompt?.trim()) throw new Error("aog_image requires a prompt.");
  if (!args.out_path?.trim()) throw new Error("aog_image requires out_path.");
  const agent: ImageAgent = args.agent ?? "codex";
  if (!IMAGE_AGENTS.includes(agent)) throw new Error(`aog_image: agent must be "codex" or "gemini", not "${String(agent)}".`);

  const unavailable = unavailableFailure(agent, agentManager);
  if (unavailable) return { tool: "aog_image", ...unavailable };
  if (agent === "gemini" && agentManager.binaryFor("gemini") !== "agy") {
    return {
      tool: "aog_image",
      status: "failed",
      agent,
      error: `Gemini images need the agy CLI as the gemini seat; this seat runs ${agentManager.binaryFor("gemini")}.`,
      duration_ms: 0,
    };
  }

  const taskId = randomUUID().slice(0, 8);
  const scratch = await mkdtemp(join(tmpdir(), "aog-img-"));
  const warnings: string[] = [];
  if (agent === "gemini" && args.effort) warnings.push("effort applies to codex only; ignored for gemini.");

  try {
    if (progress) await progress.notify(`${agent}: generating image…`, "image", agent);
    const spawn = () =>
      agentManager.spawn(agent, {
        prompt: agent === "codex" ? buildImagePrompt(args.prompt) : buildGeminiImagePrompt(args.prompt),
        cwd: scratch,
        taskId,
        readOnly: false, // confined to the empty scratch folder (codex workspace-write; agy --sandbox)
        allowPermissionBypass: true,
        // One attempt, never retried (default 10 min; config defaults.timeouts.image).
        timeout: args.timeout ?? handoffTimeouts(agentManager.getConfig?.()).image,
        purpose: "image",
        ...(agent === "codex" && args.effort ? { effort: args.effort } : {}),
      });
    const result = progress ? await progress.withHeartbeat(agent, "image", spawn) : await spawn();
    const labels = runLabels(result);

    await saveSession(taskId, {
      mode: "image",
      agent,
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
        agent,
        error:
          agent === "codex"
            ? "codex reports its built-in image tool is unavailable on this sign-in (check `codex features list` for image_generation)."
            : "agy reports its built-in image generation is unavailable. agy gives no reason: its image model may be out of capacity (try again later) or the sign-in may lack it.",
        duration_ms: result.duration_ms,
      };
    }

    // codex: the rollout thread id; agy: the conversation id (both are the session id when resumable).
    const runId = result.session.resumable ? result.session.id : null;
    const source = runId
      ? agent === "codex"
        ? await findGeneratedImage(home, runId)
        : await findAgyImage(agyDir, runId)
      : null;
    if (!source) {
      const where = agent === "codex" ? `generated_images/${runId}/` : `brain/${runId}/`;
      const idName = agent === "codex" ? "a thread id" : "a conversation id";
      return {
        tool: "aog_image",
        taskId,
        status: "failed",
        agent,
        error: runId
          ? `${agent === "codex" ? "codex" : "agy"} finished but no image was found in ${where}. Reply: ${oneLine(result.result, 160)}`
          : `${agent === "codex" ? "codex" : "agy"} finished without ${idName}, so AOG cannot locate the image.`,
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
    if (leftovers.length) warnings.push(`${agent} left files in its scratch folder (removed): ${leftovers.slice(0, 5).join(", ")}`);

    return {
      tool: "aog_image",
      taskId,
      status: "completed",
      agent,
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

/**
 * fal model map by task (contracts §8).
 *
 * Values are TODO placeholders. Pipeline agents pick models with the fal MCP
 * (recommend_model / search_models / get_model_schema) and MUST copy endpoint IDs exactly
 * as the MCP returns them — never guess one or prepend "fal-ai/". Every generated asset
 * records the endpoint_id actually used, so the manifest is the source of truth for what ran.
 *
 * Keys: process.env.FAL_KEY only (set in the environment); nothing in this package reads key files.
 */

export const MODEL_TASKS = [
  "llm_vision",
  "llm_text",
  "bg_removal",
  "segmentation",
  "image_gen",
  "image_edit",
  "image_to_video",
  "text_to_video",
  "tts",
  "lipsync",
  "talking_head",
  "music",
  "render",
] as const;
export type ModelTask = (typeof MODEL_TASKS)[number];

export const TODO_MODEL = "TODO" as const;

export const MODELS: Record<ModelTask, string> = {
  llm_vision: TODO_MODEL,
  llm_text: TODO_MODEL,
  bg_removal: TODO_MODEL,
  segmentation: TODO_MODEL,
  image_gen: TODO_MODEL,
  image_edit: TODO_MODEL,
  image_to_video: TODO_MODEL,
  text_to_video: TODO_MODEL,
  tts: TODO_MODEL,
  lipsync: TODO_MODEL,
  talking_head: TODO_MODEL,
  music: TODO_MODEL,
  /** Our Hyperframes endpoint once B1 deploys it (private app id, e.g. "<owner>/ripple-hyperframes/render"). */
  render: TODO_MODEL,
};

/**
 * Resolve a task to an endpoint id. Precedence: explicit overrides (e.g. per-pipeline config)
 * > env RIPPLE_MODEL_<TASK> (uppercase) > MODELS. Throws if the result is still TODO.
 */
export function resolveModel(task: ModelTask, overrides: Partial<Record<ModelTask, string>> = {}): string {
  const env = typeof process !== "undefined" ? process.env[`RIPPLE_MODEL_${task.toUpperCase()}`] : undefined;
  const id = overrides[task] ?? env ?? MODELS[task];
  if (!id || id === TODO_MODEL) {
    throw new Error(`No fal endpoint configured for task "${task}". Pick one via the fal MCP and set it in packages/core/src/models.ts or RIPPLE_MODEL_${task.toUpperCase()}.`);
  }
  return id;
}

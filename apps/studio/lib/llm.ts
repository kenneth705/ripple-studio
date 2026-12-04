/**
 * One text LLM call through fal (`openrouter/router`), for studio features that are not pipeline stages: drafting a
 * market preset and the chat assistant. Same endpoint + Claude model family the localized-broll pipeline records in
 * its models.json. FAL_KEY comes from the environment only (core's transport); nothing is logged.
 */
import { getTransport } from "@ripple/core/node";
import { loadModels } from "@ripple/localized-broll";

export const LLM_ENDPOINT = "openrouter/router";

/** Model id: RIPPLE_STUDIO_LLM_MODEL, else the localized-broll pipeline's llm_model (models.json). */
export function studioModel(): string {
  if (process.env.RIPPLE_STUDIO_LLM_MODEL) return process.env.RIPPLE_STUDIO_LLM_MODEL;
  try {
    return loadModels().llm_model;
  } catch {
    return "anthropic/claude-opus-5.5";
  }
}

/**
 * Chat model: RIPPLE_STUDIO_CHAT_MODEL, else Claude Sonnet 5 (the model pipelines/ugc/src/models.json records),
 * picked for conversational latency; market drafting keeps studioModel().
 */
export function chatModel(): string {
  return process.env.RIPPLE_STUDIO_CHAT_MODEL ?? "anthropic/claude-sonnet-5";
}

export interface LlmReply {
  text: string;
  endpoint_id: string;
  model: string;
  cost_usd?: number;
  latency_ms: number;
}

export async function callLlm(opts: { system: string; prompt: string; model?: string; maxTokens?: number; temperature?: number; signal?: AbortSignal }): Promise<LlmReply> {
  const model = opts.model ?? studioModel();
  const t0 = Date.now();
  let data: unknown;
  try {
    ({ data } = await getTransport().subscribe(LLM_ENDPOINT, {
      input: { model, system_prompt: opts.system, prompt: opts.prompt, temperature: opts.temperature ?? 0.3, max_tokens: opts.maxTokens ?? 2000, reasoning: true },
      signal: opts.signal,
    }));
  } catch (e) {
    // fal client errors can carry an empty message; surface the validation detail instead.
    const err = e as Error & { status?: number; body?: { detail?: unknown } };
    const detail = err.body?.detail ? JSON.stringify(err.body.detail).slice(0, 300) : "";
    throw new Error(`LLM call failed (${LLM_ENDPOINT}${err.status ? ` ${err.status}` : ""})${err.message ? `: ${err.message}` : ""}${detail ? ` ${detail}` : ""}`);
  }
  const d = data as { output?: unknown; usage?: { cost?: unknown }; error?: unknown };
  if (typeof d.output !== "string" || !d.output.trim()) throw new Error(`LLM returned no text${d.error ? `: ${String(d.error)}` : ""}`);
  return { text: d.output, endpoint_id: LLM_ENDPOINT, model, cost_usd: typeof d.usage?.cost === "number" ? d.usage.cost : 0.01, latency_ms: Date.now() - t0 };
}

export { extractJson } from "./llm-json";

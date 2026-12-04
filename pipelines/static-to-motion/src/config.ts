/** Model config for static-to-motion (models.json), with env overrides RIPPLE_MODEL_<TASK>. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelTask, PricingFn } from "@ripple/core";

export const PIPELINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type StepKey = "llm_vision" | "upscale" | "segmentation" | "ocr" | "bg_removal" | "image_edit" | "image_to_video";

export interface ModelsConfig {
  models: Record<StepKey, string>;
  settings: Partial<Record<StepKey, Record<string, unknown>>>;
  pricing: Record<string, { unit?: string; unit_price?: number; per_call_estimate_usd?: number }>;
}

let cached: ModelsConfig | undefined;
export function loadModelsConfig(): ModelsConfig {
  if (cached) return cached;
  const raw = JSON.parse(fs.readFileSync(path.join(PIPELINE_DIR, "models.json"), "utf8")) as ModelsConfig;
  cached = raw;
  return raw;
}

/** Endpoint for one step: env RIPPLE_MODEL_<STEP> > config override > models.json. */
export function endpointFor(step: StepKey, cfg: ModelsConfig = loadModelsConfig()): string {
  return process.env[`RIPPLE_MODEL_${step.toUpperCase()}`] ?? cfg.models[step];
}

/** The `models` override handed to core (resolveModel) for the core-known tasks. */
export function coreModelOverrides(cfg: ModelsConfig = loadModelsConfig()): Partial<Record<ModelTask, string>> {
  const out: Partial<Record<ModelTask, string>> = {};
  for (const t of ["llm_vision", "segmentation", "bg_removal", "image_edit", "image_to_video"] as const) out[t] = endpointFor(t, cfg);
  return out;
}

/** Cost when fal's response has none: OpenRouter usage.cost if present, else the per-call estimate. */
export function pricingFn(cfg: ModelsConfig = loadModelsConfig()): PricingFn {
  return ({ endpoint_id, output }) => {
    const usage = (output as { usage?: { cost?: unknown } } | undefined)?.usage;
    if (usage && typeof usage.cost === "number") return usage.cost;
    return cfg.pricing[endpoint_id]?.per_call_estimate_usd;
  };
}

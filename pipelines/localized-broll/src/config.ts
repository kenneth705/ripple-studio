import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelTask } from "@ripple/core/models";

const here = path.dirname(fileURLToPath(import.meta.url));

export interface PipelineModels {
  tasks: Partial<Record<ModelTask, string>>;
  llm_model: string;
  /** Vision model for the reference-structure analysis (openrouter/router/vision). */
  vision_model?: string;
  /** Reference-driven location shots: nano-banana edit settings; image-to-video maximum clip length. */
  edit?: { resolution: string; output_format: string };
  video_max_s?: number;
  video: { duration: number; resolution: string; prompt_expansion_mode: string };
  image: { aspect_ratio: string; resolution: string; output_format: string };
  music: { length_ms: number };
  pricing_usd_estimates: Record<string, Record<string, number>>;
}

export function loadModels(file = path.join(here, "../models.json")): PipelineModels {
  return JSON.parse(fs.readFileSync(file, "utf8")) as PipelineModels;
}

/** Rate x quantity cost estimate (USD) for an endpoint call; fal responses carry no cost field. */
/** Used as core's generate() pricing hook, so the estimate is stored with the asset and its cache entry. */
export function estimateCost(cfg: PipelineModels, endpointId: string, input: Record<string, unknown>, media?: { duration_s?: number }): number | undefined {
  const p = cfg.pricing_usd_estimates[endpointId];
  if (!p) return undefined;
  if (p.per_call !== undefined) return p.per_call;
  if (p.per_image !== undefined) return p.per_image;
  if (p.per_second !== undefined) return p.per_second * (typeof input.duration === "number" ? input.duration : media?.duration_s ?? 5);
  if (p.per_minute !== undefined) return (p.per_minute * (typeof input.music_length_ms === "number" ? input.music_length_ms : 30000)) / 60000;
  return undefined;
}

export interface MarketPreset {
  city: string;
  /** Demo copy; treated as approved localized copy for the brief. */
  localized_copy: Record<string, string>;
}
/**
 * Localized copy keys named after template variables (lower third, AI prompt bar, checklist header) go straight
 * into the composition; they are overlay text only, so the footage plans never see them (see OVERLAY_COPY_KEYS).
 */
export const OVERLAY_COPY_KEYS = new Set([
  "lower_third_title", "lower_third_subtitle", "prompt_text", "caption_2", "caption_3", "checklist_title", "checklist_subtitle",
  "checklist_item_1", "checklist_item_2", "checklist_item_3", "checklist_item_4", "checklist_done", "chart_intro", "chart_title",
  "chart_label_a", "chart_label_b", "end_line", "end_tagline",
]);
const overlay = (city: string, name: string, role: string) => ({
  lower_third_title: city,
  lower_third_subtitle: "Global HR & Payroll",
  prompt_text: `Onboard ${name} in ${city}`,
  checklist_title: `Onboarding ${name}`,
  checklist_subtitle: `${role} · ${city}`,
});
export const MARKETS: Record<string, MarketPreset> = {
  singapore: { city: "Singapore", localized_copy: { subhead: "Onboard in Singapore. Pay everywhere.", ...overlay("Singapore", "Wei Ling", "Product Designer") } },
  london: { city: "London", localized_copy: { subhead: "Onboard in London. Pay everywhere.", ...overlay("London", "Amara", "Finance Lead") } },
  tokyo: { city: "Tokyo", localized_copy: { subhead: "Onboard in Tokyo. Pay everywhere.", ...overlay("Tokyo", "Haruto", "Sales Manager") } },
};

/** Localized copy the footage/caption plans may use (overlay-only keys removed, so overlay edits never re-plan). */
export const planCopy = (copy: Record<string, string> = {}) => Object.fromEntries(Object.entries(copy).filter(([k]) => !OVERLAY_COPY_KEYS.has(k)));

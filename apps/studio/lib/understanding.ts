/**
 * What a project's ad is about (core ad-understanding): a vision LLM reads the design's text layers, the approved copy,
 * the brand and the ad image(s). Cached by content hash in data/cache/ad-understanding/, so asking twice is free.
 * The mock backend answers from the text alone (no fal).
 */
import { adFacts, fallbackUnderstanding, understandingSummary, UNDERSTANDING_ENDPOINT, UNDERSTANDING_MODEL, type AdUnderstanding } from "@ripple/core/ad-understanding";
import { understandAd } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import { BACKEND } from "./backend";
import { DATA_DIR } from "./paths";

/** Rough price of one read (vision router, a few images): shown before the first read. */
export const UNDERSTAND_USD = 0.03;

export interface ProjectUnderstanding {
  understanding: AdUnderstanding;
  summary: string;
  cache_hit: boolean;
  cost_usd: number;
  model: { endpoint_id: string; model: string };
  images: string[];
  mock?: boolean;
}

export async function understandProject(m: Manifest, o: { refresh?: boolean } = {}): Promise<ProjectUnderstanding> {
  if (BACKEND.id === "mock") {
    const u = fallbackUnderstanding(adFacts(m));
    return { understanding: u, summary: understandingSummary(u), cache_hit: true, cost_usd: 0, model: { endpoint_id: "local:text", model: "fallback" }, images: [], mock: true };
  }
  const r = await understandAd(m, { dataDir: DATA_DIR, refresh: o.refresh });
  return {
    understanding: r.understanding, summary: understandingSummary(r.understanding), cache_hit: r.cache_hit,
    cost_usd: r.cache_hit ? 0 : (r.cost_usd ?? UNDERSTAND_USD), model: r.model ?? { endpoint_id: UNDERSTANDING_ENDPOINT, model: UNDERSTANDING_MODEL },
    images: r.images.map((i) => i.label),
  };
}

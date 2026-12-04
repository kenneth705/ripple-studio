/**
 * ─── THE ADAPTER SWAP POINT ───────────────────────────────────────────────────────────────
 * Everything the studio's route handlers need from "the backend" comes through this file:
 * which Pipeline runs a workflow, and the default brand kit. All three workflows run the real
 * pipelines (fal generation + local Hyperframes render by default; RIPPLE_RENDER=agent renders in the fal Agent sandbox).
 * Set RIPPLE_BACKEND=mock to fall back to the in-repo mock (lib/mock/*, no fal calls).
 * Persistence (lib/store.ts), run orchestration + SSE (lib/runs.ts) and PATCH invalidation
 * (lib/projects.ts) follow docs/contracts.md and stay.
 * ──────────────────────────────────────────────────────────────────────────────────────────
 */
import { asPipeline } from "@ripple/core";
import { loadDefaultBrand } from "@ripple/core/node";
import { createLocalizedBroll } from "@ripple/localized-broll";
import { createUgcDefinition } from "@ripple/pipeline-ugc";
import { createStaticToMotion } from "@ripple/static-to-motion";
import { Brand, type Pipeline, type RenderQuality, type Workflow } from "@ripple/core/schema";
import { DEFAULT_BRAND } from "./seeds";
import { DATA_DIR } from "./paths";
import { mockPipelines } from "./mock/pipeline";

const useMock = process.env.RIPPLE_BACKEND === "mock";

export const BACKEND = {
  /** Shown in the studio header so nobody mistakes placeholder output for a real run. */
  id: (useMock ? "mock" : "fal") as "mock" | "fal",
  label: useMock ? "Mock pipeline" : "fal",
};

/** Render quality for studio runs: RIPPLE_RENDER_QUALITY=draft|standard|high (default standard). */
// persist:false — the studio owns manifest writes and runs/<run_id>.jsonl (lib/runs.ts); core must not write a second log.
const quality = (process.env.RIPPLE_RENDER_QUALITY ?? "standard") as RenderQuality;

function realPipelines(): Record<Workflow, Pipeline> {
  const dataDir = DATA_DIR;
  return {
    "static-to-motion": asPipeline(createStaticToMotion({ dataDir, quality }), { dataDir, persist: false }),
    "localized-broll": asPipeline(createLocalizedBroll({ dataDir, renderQuality: quality }), { dataDir, persist: false }),
    ugc: asPipeline(createUgcDefinition({ dataDir, quality }), { dataDir, persist: false }),
  };
}

let cached: Record<Workflow, Pipeline> | undefined; // module-level so dev HMR picks up pipeline edits
function pipelines(): Record<Workflow, Pipeline> {
  return (cached ??= useMock ? mockPipelines : realPipelines());
}

export function pipelineFor(workflow: Workflow): Pipeline {
  return pipelines()[workflow];
}

/** Rippling brand kit from packages/compositions/brand/brand.json (B3), else the built-in fallback. */
export async function defaultBrand(): Promise<Brand> {
  try {
    return await loadDefaultBrand();
  } catch {
    return DEFAULT_BRAND;
  }
}

/**
 * Demo CLI:
 *   npm run demo -w pipelines/static-to-motion -- --ad product-offer --treatment product --aspect 4:5
 * Options: --ad <id> | --treatment subtle|product|reinterpretation | --aspect 9:16[,4:5] (default 9:16 + native)
 *   --quality draft|standard|high (default standard) | --project <id> | --template <dir> | --stage <stage>
 *   --headline/--subhead/--body/--offer/--cta "<text>" (copy-only change: compose + render, no generation)
 *   --fresh (start a new manifest; the shared asset cache still applies) | --summary <file.json>
 * FAL_KEY comes from the environment only.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  AspectRatio, Stage, changedDependencyKeys, createFalTransport, invalidateAssets, loadDefaultBrand, loadManifest, manifestExists, projectDir, runPipeline, saveManifest,
  type FalTransport, type Manifest, type ProgressEvent, type RenderQuality,
} from "@ripple/core";
import { AD_IDS, ADS, FALLBACK_BRAND, makeManifest, type AdId } from "./fixtures";
import { createStaticToMotion, resolveTemplateDir } from "./pipeline";

const { values: a } = parseArgs({
  options: {
    ad: { type: "string", default: "product-offer" },
    treatment: { type: "string", default: "subtle" },
    aspect: { type: "string", multiple: true },
    quality: { type: "string", default: "standard" },
    project: { type: "string" },
    template: { type: "string" },
    stage: { type: "string" },
    headline: { type: "string" },
    subhead: { type: "string" },
    body: { type: "string" },
    offer: { type: "string" },
    cta: { type: "string" },
    fresh: { type: "boolean", default: false },
    summary: { type: "string" },
  },
});

const ad = a.ad as AdId;
if (!AD_IDS.includes(ad)) throw new Error(`--ad must be one of ${AD_IDS.join(", ")}`);
const treatment = a.treatment as "subtle" | "product" | "reinterpretation";
if (!["subtle", "product", "reinterpretation"].includes(treatment)) throw new Error("--treatment must be subtle|product|reinterpretation");
const aspects = [...new Set((a.aspect?.flatMap((s) => s.split(",")) ?? ["9:16", ADS[ad].native]).map((s) => AspectRatio.parse(s.trim())))];
const quality = a.quality as RenderQuality;
const stage = a.stage ? Stage.parse(a.stage) : undefined;
const id = a.project ?? `stm-${ad}-${treatment}`;

// Count real fal calls (cache hits never reach the transport).
const inner = createFalTransport();
const calls: { endpoint: string; ms: number }[] = [];
let uploads = 0;
const transport: FalTransport = {
  async subscribe(endpoint, o) {
    const t0 = Date.now();
    const r = await inner.subscribe(endpoint, o);
    calls.push({ endpoint, ms: Date.now() - t0 });
    return r;
  },
  async upload(file, o) {
    uploads++;
    return inner.upload(file, o);
  },
};

let brand = FALLBACK_BRAND;
try {
  brand = await loadDefaultBrand();
} catch {
  /* B3 brand kit not present yet */
}

let m: Manifest;
if (!a.fresh && (await manifestExists(id))) {
  m = await loadManifest(id);
  const next: Manifest = { ...m, params: { ...m.params, treatment }, aspect_ratios: aspects };
  next.brief = { ...m.brief, approved_copy: { ...m.brief.approved_copy } };
  const copy = next.brief.approved_copy;
  if (a.headline) copy.headline = a.headline;
  if (a.subhead) copy.subhead = a.subhead;
  if (a.body) copy.body = a.body;
  if (a.offer) copy.offer = a.offer;
  if (a.cta) copy.cta_text = a.cta;
  const keys = changedDependencyKeys(m, next);
  const inv = invalidateAssets(next, keys);
  m = inv.manifest;
  console.log(`loaded ${id}; changed: ${keys.join(", ") || "nothing"}; invalidated assets: ${inv.invalidated.length}`);
} else {
  m = makeManifest({ ad, treatment, aspects, id, brand });
  const copy = m.brief.approved_copy;
  if (a.headline) copy.headline = a.headline;
  await saveManifest(m);
  console.log(`created ${id}`);
}

const pipeline = createStaticToMotion({ transport, quality, templateDir: a.template });
console.log(`template: ${resolveTemplateDir({ templateDir: a.template })}`);
const stageMs: Record<string, number> = {};
const starts: Record<string, number> = {};
const onProgress = (e: ProgressEvent) => {
  if (e.status === "started") starts[e.stage] = Date.parse(e.ts);
  if (e.status === "completed" || e.status === "failed") stageMs[e.stage] = Date.parse(e.ts) - (starts[e.stage] ?? Date.parse(e.ts));
  const tag = e.status === "progress" ? "  " : "▶ ";
  console.log(`${tag}[${e.stage}] ${e.status}${e.message ? `: ${e.message}` : ""}${e.error ? ` ERROR ${e.error}` : ""}`);
};
const before = new Set(m.assets.map((x) => x.id));
const renderBefore = new Set(m.renders.map((r) => r.id));
const out = await runPipeline(pipeline, m, { stage, onProgress });

const newAssets = out.assets.filter((x) => !before.has(x.id));
const generated = newAssets.filter((x) => !x.cache_hit && !x.endpoint_id.startsWith("local:"));
const summary = {
  project: id,
  ad,
  treatment,
  aspects,
  quality,
  stage_ms: stageMs,
  fal_calls: calls.length,
  fal_call_detail: calls,
  uploads,
  new_assets: newAssets.map((x) => ({ id: x.id, role: x.role, endpoint_id: x.endpoint_id, cache_hit: x.cache_hit, latency_ms: x.latency_ms, cost_usd: x.cost_usd })),
  generation_cost_usd: Math.round(generated.reduce((s, x) => s + (x.cost_usd ?? 0), 0) * 10000) / 10000,
  project_generation_cost_usd: Math.round(out.assets.filter((x) => !x.cache_hit && x.status !== "failed").reduce((s, x) => s + (x.cost_usd ?? 0), 0) * 10000) / 10000,
  renders: out.renders.filter((r) => !renderBefore.has(r.id) || true).slice(-aspects.length).map((r) => ({
    id: r.id, aspect: r.aspect, status: r.status, path: r.local_path ? path.join(projectDir(id), r.local_path) : undefined, render_ms: r.latency_ms, reused: renderBefore.has(r.id),
  })),
  copy_check: (out.analysis as { copy_check?: unknown } | undefined)?.copy_check,
  warnings: (out.analysis as { warnings?: unknown } | undefined)?.warnings,
};
console.log(JSON.stringify(summary, null, 2));
if (a.summary) await fs.writeFile(a.summary, JSON.stringify(summary, null, 2));

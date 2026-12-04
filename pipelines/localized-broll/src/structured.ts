/**
 * Reference-driven localized B-roll (params.reference_id set): the uploaded reference video DRIVES the cut.
 *
 * analyze  : detect shots (ffmpeg, cached by sha256) -> keyframes -> vision LLM -> ReferenceStructure
 *            -> text LLM localized plan that must follow it (same shots / durations / shot types / camera moves /
 *            text beats) -> scenes shot-1..shot-N
 * generate : per shot by its locale role:
 *              location -> reference keyframe edited to the market (nano-banana edit) -> clip at the shot's length (H3)
 *              neutral  -> the reference footage itself, trimmed (local ffmpeg, no fal)
 *              card     -> nothing (title card rendered by the template)
 *            plus one music bed the reference's length.
 * compose  : generate a per-project Hyperframes template (packages/compositions/scripts/broll-structure.mjs) with
 *            the reference's shot count and timing into data/projects/<id>/template/, bind clips + text variables.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { inputHash, newAssetId, projectDir, repoRoot, templateDirFor, uploadFile, type StageContext } from "@ripple/core/node";
import { resolveModel } from "@ripple/core/models";
import type { Asset, Manifest, MarketPreset, ReferenceInput, Scene, VariableValue } from "@ripple/core/schema";
import { structuredTemplateFiles, TEMPLATE_NAME } from "../../../packages/compositions/scripts/broll-structure.mjs";
import { MARKETS, planCopy } from "./config";
import { detectReference, largeFrame, stretchToDuration, trimSegment, type DetectedReference } from "./reference";
import {
  briefFromStructure, buildStructuredShots, mergeStructure, ReferenceStructure, StructuredPlan, structuredPlanPrompt, VISION_SYSTEM, VisionStructure, visionPrompt,
  type StructuredShot,
} from "./structure";
import type { Runner } from "./pipeline";
import type { AdUnderstanding } from "@ripple/core/ad-understanding";
import { brollPlanPrompt, checkPlan, PLAN_IMAGE_TAIL, structureFromPlan, toStructuredPlan, withEndCard, type BrollPlan } from "./broll-plan";

export const STRUCTURE_TEMPLATE = TEMPLATE_NAME;
const VIDEO_RE = /\.(mp4|mov|m4v|webm)$/i;

type Params = {
  market: string; market_preset?: MarketPreset; localized_copy?: Record<string, string>; reference_id?: string;
  /** Brief fields still to be read off the reference (user edits remove them). */
  brief_from_source?: string[];
  /** Product / UI shots reuse the reference's own footage (default true). */
  use_reference_footage?: boolean;
  /**
   * Grounded B-roll (lifecycle "Make B-roll"): "plan" = no video, the LLM designs the cut from the source ad;
   * "sample" = a previous video (reference_id) gives the structure only, every shot is the source ad's world.
   */
  structure_mode?: "plan" | "sample";
  /** What the source ad is about (core ad-understanding); the grounded plan is written from it. */
  ad_understanding?: AdUnderstanding;
  /** Grounded B-roll made from an ad lineage: the master ad it comes from (its still is a `source_ad` reference). */
  source_master?: { project_id: string; reference_id?: string; product_reference_id?: string; name?: string };
};
const params = (m: Manifest) => m.params as Params;

export const STRUCTURE_DEPS = ["params.reference_id", "brief.references"];
const copyDeps = (copy?: Record<string, string>) => Object.keys(planCopy(copy)).sort().map((k) => `params.localized_copy.${k}`);
/** Everything the structured plan reads: brief + approved copy drive the plan (and so the footage), not only the market. */
export const structuredPlanDeps = (copy?: Record<string, string>) => [
  "params.reference_id", "params.market", "params.market_preset", "params.use_reference_footage", "brief.product", "brief.audience", "brief.goal", "brief.claims",
  "brief.approved_copy.headline", "brief.approved_copy.subhead", "brief.approved_copy.body", "brief.approved_copy.cta_text", "brief.approved_copy.cta_url", ...copyDeps(copy),
];

/**
 * Localized copy the plan may use: keys the user set (value differs from the market preset). Preset lines are written
 * for the preset's own brand (e.g. Rippling onboarding lines), so they only count when the brief is about that brand.
 */
export function userLocalizedCopy(m: Pick<Manifest, "params" | "brief" | "brand">): Record<string, string> {
  return planCopy(effectiveLocalizedCopy(m));
}

/**
 * All localized copy that applies to this project (overlay keys included): user-set keys always; the market preset's
 * own lines only when the brief is about the brand they were written for (pure; tested).
 */
export function effectiveLocalizedCopy(m: Pick<Manifest, "params" | "brief" | "brand">): Record<string, string> {
  const p = m.params as Params;
  const preset = MARKETS[p.market]?.localized_copy ?? p.market_preset?.localized_copy ?? {};
  const ownBrand = !!m.brand.name && m.brief.product.toLowerCase().includes(m.brand.name.toLowerCase());
  return Object.fromEntries(Object.entries(p.localized_copy ?? {}).filter(([k, v]) => ownBrand || preset[k] !== v));
}

export interface StructuredAnalysis {
  mode: "structure";
  market: string;
  city: string;
  market_notes: string;
  music_prompt: string;
  structure: ReferenceStructure;
  shots: StructuredShot[];
  plan_assets: { structure: string; plan: string };
  /** Plain-language notes for the studio (e.g. nothing in the reference shows a place, so nothing is re-shot). */
  warnings: string[];
  /** Where the cut comes from: the reference video itself, a sample video's structure, or the grounded plan alone. */
  source_mode?: "reference" | "sample" | "plan";
  /** Grounded B-roll: the plan the LLM wrote from the source ad (concept, shots, text beats, music, script). */
  broll_plan?: BrollPlan;
  llm: { vision: { endpoint: string; model: string }; text: { endpoint: string; model: string } };
}

/** The reference video a manifest follows, or undefined (legacy fixed-slot cut). Throws when it points at a non-video. */
export function structureReference(m: Manifest): ReferenceInput | undefined {
  const id = params(m).reference_id;
  if (!id) return undefined;
  const ref = m.brief.references.find((r) => r.id === id);
  if (!ref) throw new Error(`params.reference_id "${id}" is not one of the brief's references`);
  if (!VIDEO_RE.test(ref.url) && !ref.media?.content_type?.startsWith("video/")) throw new Error(`reference "${id}" is not a video; B-roll follows a reference video`);
  return ref;
}
export const isStructured = (m: Manifest) => !!params(m).reference_id || groundedMode(m) === "plan";

/** Grounded B-roll mode of a project (pure): "plan" (no video), "sample" (structure from another video) or undefined. */
export function groundedMode(m: Pick<Manifest, "params">): "plan" | "sample" | undefined {
  const p = m.params as Params;
  if (!p.ad_understanding) return undefined;
  if (p.structure_mode === "plan") return "plan";
  if (p.structure_mode === "sample" && p.reference_id) return "sample";
  return undefined;
}

/** Reference roles of a grounded B-roll made from an ad lineage: the master ad's still, and its hero / product picture. */
export const SOURCE_AD_ROLE = "source_ad";
export const SOURCE_PRODUCT_ROLE = "source_product";

/**
 * The master ad's pictures on a grounded B-roll (pure; tested). `product` is what product shots are edited from: the
 * master's hero / product picture when it has one, else the master ad itself. Undefined = no master attached (older
 * projects): every shot is text-to-image as before.
 */
export function masterImages(m: Pick<Manifest, "brief" | "params">): { still?: ReferenceInput; product?: ReferenceInput } | undefined {
  if (!groundedMode(m)) return undefined;
  const still = m.brief.references.find((r) => r.role === SOURCE_AD_ROLE);
  const product = m.brief.references.find((r) => r.role === SOURCE_PRODUCT_ROLE) ?? still;
  return still || product ? { still, product } : undefined;
}

/** Everything the grounded plan reads (the understanding, the market and the verbatim copy). */
export const GROUNDED_PLAN_DEPS = [
  "params.ad_understanding", "params.structure_mode", "params.market", "params.market_preset", "params.source_master",
  "brief.approved_copy.headline", "brief.approved_copy.subhead", "brief.approved_copy.body", "brief.approved_copy.cta_text", "brief.approved_copy.cta_url",
];

/** Local file of a reference: a project upload (inputs/<sha>.<ext>) or a repo fixture. */
export function referencePath(m: Manifest, ref: ReferenceInput, dataDir?: string): string {
  if (ref.url.startsWith("inputs/")) return path.join(projectDir(m.id, dataDir), ref.url);
  if (ref.url.startsWith("fixtures/")) return path.join(repoRoot(), ref.url);
  throw new Error(`reference ${ref.id}: only uploads and fixtures can drive a cut (got ${ref.url})`);
}

const marketCity = (p: Params) => MARKETS[p.market]?.city ?? p.market_preset?.city ?? p.market.replace(/^./, (c) => c.toUpperCase());
const primaryAspect = (m: Manifest) => m.aspect_ratios[0] ?? "9:16";
export const structuredAnalysis = (m: Manifest) => (m.analysis as Partial<StructuredAnalysis> | undefined)?.mode === "structure" ? (m.analysis as StructuredAnalysis) : undefined;

// ---- analyze -----------------------------------------------------------------------------------------------------
export async function analyzeStructured(r: Runner, ctx: StageContext): Promise<Manifest> {
  const m0 = r.m;
  const mode = groundedMode(m0);
  if (mode === "plan") return analyzePlan(r, ctx);
  const ref = structureReference(m0)!;
  const p = params(m0);
  const dataDir = r.o.dataDir ?? ctx.dataDir;
  const file = referencePath(m0, ref, dataDir);
  ctx.emit({ message: "reading the reference: shots and keyframes" });
  const det = await detectReference(file, { dataDir, sha256: ref.media?.sha256 });
  ctx.emit({ message: `reference: ${det.shots.length} shots over ${det.probe.duration_s.toFixed(1)} s` });

  const urls: string[] = [];
  for (const k of det.keyframes) urls.push(await uploadFile(k.file, { dataDir, transport: r.o.transport, signal: ctx.signal }, "image/jpeg"));
  const visionEndpoint = resolveModel("llm_vision", r.cfg.tasks);
  const visionModel = r.cfg.vision_model ?? "google/gemini-3.8-flash";
  const vision = await r.plan(
    "reference_structure", VISION_SYSTEM, visionPrompt(det), STRUCTURE_DEPS,
    (j) => mergeStructure(det, VisionStructure.parse(j), { reference_id: ref.id, endpoint_id: visionEndpoint, model: visionModel }),
    { task: "llm_vision", model: visionModel, feedback: true, extra: { image_urls: urls, temperature: 0, max_tokens: 16000, _reference_sha256: det.sha256, _detect: det.version } },
  );
  const structure = vision.plan;

  // New project from an uploaded reference: the Brief fields the user has not typed are read from the video (one-shot;
  // params.brief_from_source lists them, the studio removes a field when the user edits it).
  let m = r.m;
  if (p.brief_from_source?.length) {
    const read = briefFromStructure(structure);
    const brief = structuredClone(m.brief) as Manifest["brief"];
    const filled: string[] = [];
    for (const f of p.brief_from_source) {
      const v = read[f as keyof typeof read]?.trim();
      if (!v) continue;
      if (f.startsWith("approved_copy.")) (brief.approved_copy as Record<string, unknown>)[f.slice(14)] = v;
      else if (f === "product" || f === "audience" || f === "goal") brief[f] = v;
      else continue;
      filled.push(f);
    }
    m = { ...m, brief, params: { ...m.params, brief_from_source: [] } };
    r.m = m;
    ctx.emit({ message: filled.length ? `Brief read from the reference: ${filled.join(", ")}` : "nothing to read into the Brief" });
  }

  const custom = MARKETS[p.market] ? undefined : p.market_preset;
  const city = marketCity(p);
  const reuseFootage = p.use_reference_footage !== false;
  const ac = m.brief.approved_copy;
  const copy = { headline: ac.headline, subhead: ac.subhead, body: ac.body, cta_text: ac.cta_text, cta_url: ac.cta_url };
  const lp = structuredPlanPrompt(structure, {
    market: p.market, city, country: custom?.country, language: custom?.language, setting_hints: custom?.setting_hints, goal: m.brief.goal, copy, reuseFootage,
    product: m.brief.product, audience: m.brief.audience, approved_claims: m.brief.claims.filter((c) => c.approved).map((c) => c.text), localized_copy: userLocalizedCopy(m),
  });
  const targetPortrait = ["9:16", "4:5"].includes(primaryAspect(m));
  if (mode === "sample") return finishGrounded(r, ctx, structure, vision.asset.id);
  const plan = await r.plan(
    "shot_plan_structured", lp.system, lp.prompt, [...structuredPlanDeps(p.localized_copy), `asset:${vision.asset.id}`],
    (j) => {
      const plan = StructuredPlan.parse(j);
      return { plan, shots: buildStructuredShots(structure, plan, { targetPortrait, reuseFootage, copy }) };
    },
    { references: [vision.asset.id], feedback: true },
  );
  const shots = plan.plan.shots;
  const scenes: Scene[] = shots.map((s) => {
    const prev = r.m.scenes.find((x) => x.id === s.id);
    return {
      id: s.id, index: s.index - 1, duration_s: s.duration_s,
      description: `${s.shot_type} (${s.source === "generate" ? "re-shot for the market" : s.source === "reference" ? "reference footage" : "title card"})${s.text ? `: ${s.text.title}` : ""}`,
      params: { source: s.source, shot_type: s.shot_type, camera_move: s.camera_move, locale_dependent: s.locale_dependent, image_prompt: s.image_prompt, motion_prompt: s.motion_prompt, caption: s.text?.title ?? "" },
      asset_ids: prev?.asset_ids ?? [], depends_on: (s.locale_dependent ? ["params.market"] : []) as Scene["depends_on"],
    };
  });
  const warnings: string[] = [];
  if (!shots.some((s) => s.source === "generate"))
    warnings.push("No shot in the reference shows a place or people, so every shot reuses the reference footage; only titles and music change for this market.");
  for (const w of warnings) ctx.emit({ message: w });
  const analysis: StructuredAnalysis = {
    mode: "structure", market: p.market, city, market_notes: plan.plan.plan.market_notes, music_prompt: plan.plan.plan.music_prompt, structure, shots,
    plan_assets: { structure: vision.asset.id, plan: plan.asset.id },
    warnings,
    llm: { vision: { endpoint: visionEndpoint, model: visionModel }, text: { endpoint: resolveModel("llm_text", r.cfg.tasks), model: r.cfg.llm_model } },
  };
  return { ...r.m, scenes, analysis: analysis as unknown as Manifest["analysis"] };
}

// ---- grounded B-roll (plan / sample) ------------------------------------------------------------------------------
function planInput(m: Manifest) {
  const p = params(m);
  const custom = MARKETS[p.market] ? undefined : p.market_preset;
  const ac = m.brief.approved_copy;
  return {
    understanding: p.ad_understanding!, copy: { headline: ac.headline, subhead: ac.subhead, body: ac.body, cta_text: ac.cta_text, cta_url: ac.cta_url },
    market: p.market, city: marketCity(p), country: custom?.country, language: custom?.language, setting_hints: custom?.setting_hints, aspect: primaryAspect(m),
    ...(masterImages(m)?.product ? { product_image: true } : {}),
  };
}

/** Plan mode: one LLM call designs the whole cut from the source ad; the plan becomes the structure. */
async function analyzePlan(r: Runner, ctx: StageContext): Promise<Manifest> {
  const input = planInput(r.m);
  const textModel = { endpoint_id: resolveModel("llm_text", r.cfg.tasks), model: r.cfg.llm_model };
  ctx.emit({ message: `writing the B-roll from the source ad (${input.understanding.product.name || "product"}) for ${input.city}` });
  const lp = brollPlanPrompt(input);
  const res = await r.plan(
    "broll_plan", lp.system, lp.prompt, GROUNDED_PLAN_DEPS,
    (j) => {
      const plan = checkPlan(j, { copy: input.copy });
      const structure = structureFromPlan(plan, { aspect: input.aspect, model: textModel });
      return { plan, structure, shots: buildStructuredShots(structure, toStructuredPlan(plan), { targetPortrait: true, reuseFootage: false, copy: input.copy, titleBeat: false }) };
    },
    { feedback: true, extra: { temperature: 0.6 } },
  );
  return groundedResult(r, ctx, res.plan.structure, res.plan.plan, res.plan.shots, { structure: res.asset.id, plan: res.asset.id }, "plan");
}

/** Sample mode: the picked video's structure (already read) + the grounded plan that fills it with the source ad. */
async function finishGrounded(r: Runner, ctx: StageContext, read: ReferenceStructure, visionAssetId: string): Promise<Manifest> {
  const structure = withEndCard(read);
  const input = { ...planInput(r.m), structure };
  const lp = brollPlanPrompt(input);
  const targetPortrait = ["9:16", "4:5"].includes(input.aspect);
  const res = await r.plan(
    "broll_plan", lp.system, lp.prompt, [...GROUNDED_PLAN_DEPS, `asset:${visionAssetId}`],
    (j) => {
      const plan = checkPlan(j, { structure, copy: input.copy });
      return { plan, shots: buildStructuredShots(structure, toStructuredPlan(plan), { targetPortrait, reuseFootage: false, copy: input.copy }) };
    },
    { references: [visionAssetId], feedback: true, extra: { temperature: 0.6 } },
  );
  return groundedResult(r, ctx, structure, res.plan.plan, res.plan.shots, { structure: visionAssetId, plan: res.asset.id }, "sample");
}

function groundedResult(
  r: Runner, ctx: StageContext, structure: ReferenceStructure, plan: BrollPlan, shots: StructuredShot[], plan_assets: StructuredAnalysis["plan_assets"], source_mode: "plan" | "sample",
): Manifest {
  const p = params(r.m);
  const scenes: Scene[] = shots.map((s) => {
    const prev = r.m.scenes.find((x) => x.id === s.id);
    const ps = plan.shots[s.index - 1];
    return {
      id: s.id, index: s.index - 1, duration_s: s.duration_s,
      description: `${s.shot_type} (${s.source === "card" ? "title card" : ps?.role === "product" ? "product shot" : "scene"})${s.text ? `: ${s.text.title}` : ""}`,
      params: { source: s.source, shot_type: s.shot_type, camera_move: s.camera_move, locale_dependent: s.locale_dependent, image_prompt: s.image_prompt, motion_prompt: s.motion_prompt, caption: s.text?.title ?? "" },
      asset_ids: prev?.asset_ids ?? [], depends_on: (s.source === "card" ? [] : ["params.market"]) as Scene["depends_on"],
    };
  });
  const textEndpoint = resolveModel("llm_text", r.cfg.tasks);
  ctx.emit({ message: `B-roll plan: ${shots.length} shots, ${structure.source.duration_s.toFixed(1)} s (${source_mode === "sample" ? "sample video's structure" : "new structure"})` });
  const analysis: StructuredAnalysis = {
    mode: "structure", market: p.market, city: marketCity(p), market_notes: plan.market_notes, music_prompt: plan.music_prompt, structure, shots, plan_assets,
    warnings: [], source_mode, broll_plan: plan,
    llm: {
      vision: source_mode === "sample" ? { endpoint: resolveModel("llm_vision", r.cfg.tasks), model: r.cfg.vision_model ?? "google/gemini-3.8-flash" } : { endpoint: textEndpoint, model: r.cfg.llm_model },
      text: { endpoint: textEndpoint, model: r.cfg.llm_model },
    },
  };
  return { ...r.m, scenes, analysis: analysis as unknown as Manifest["analysis"] };
}

// ---- generate ----------------------------------------------------------------------------------------------------
export const EDIT_PREFIX =
  "Photorealistic cinematic film still. Keep the exact framing, camera angle, lens and the hero subject from the input frame. Clean frame: no text, no titles, no graphics overlays.";
/**
 * Grounded product shot edited from the master ad's own picture: the product stays the real one, the plan's
 * image_prompt sets the framing, setting and light. Anything else in the input (the ad's background, text, badges,
 * layout) is dropped so no ad copy leaks into the footage.
 */
export const PRODUCT_EDIT_PREFIX =
  "Photorealistic cinematic film still. The input image shows the real product from the ad: keep that exact product (shape, proportions, colours, materials, markings) and nothing else from the input: drop its background, layout, text, badges, labels, UI chips and logos. New shot:";
export const MOTION_TAIL = "Photorealistic, smooth natural motion, no text, no captions, no cuts.";

/** Clip length to request for a shot: its duration on a 0.1 s grid, within the model's range (pure; tested). */
export const clipDuration = (shotS: number, maxS = 15) => Math.min(maxS, Math.max(1, Math.ceil(shotS * 10) / 10));

export async function generateStructured(r: Runner, ctx: StageContext, settleAll: (r: Runner, jobs: Promise<unknown>[]) => Promise<void>): Promise<Manifest> {
  const an = structuredAnalysis(r.m);
  if (!an) throw new Error("generate: run analyze first (no reference structure in manifest.analysis)");
  const m0 = r.m;
  const grounded = groundedMode(m0);
  const ref = grounded === "plan" ? undefined : structureReference(m0)!;
  const dataDir = r.o.dataDir ?? ctx.dataDir;
  const file = ref ? referencePath(m0, ref, dataDir) : "";
  const sha = an.structure.source.sha256;
  const planId = an.plan_assets.plan;
  const aspect = primaryAspect(m0);
  const maxS = r.cfg.video_max_s ?? 15;
  // Grounded B-roll from an ad lineage: product shots are edited from the master's own product picture (uploaded once).
  const master = grounded ? masterImages(m0) : undefined;
  let productUpload: Promise<{ url: string; sha256: string }> | undefined;
  const productImage = () =>
    (productUpload ??= (async () => {
      const ref = master!.product!;
      const abs = referencePath(m0, ref, dataDir);
      const sha256 = ref.media?.sha256 ?? createHash("sha256").update(await fs.readFile(abs)).digest("hex");
      const type = ref.media?.content_type ?? (/\.png$/i.test(abs) ? "image/png" : /\.webp$/i.test(abs) ? "image/webp" : "image/jpeg");
      return { url: await uploadFile(abs, { dataDir, transport: r.o.transport, signal: ctx.signal }, type), sha256 };
    })());

  const jobs = an.shots.map(async (s) => {
    const sref = an.structure.shots[s.index - 1]!;
    if (s.source === "card") {
      r.m = { ...r.m, scenes: r.m.scenes.map((sc) => (sc.id === s.id ? { ...sc, asset_ids: [] } : sc)) };
      return;
    }
    if (s.source === "reference") {
      const clip = await ensureLocal(r, ctx, {
        role: "broll_clip", scene_id: s.id, kind: "video", depends_on: ["params.reference_id"],
        input: { op: "reference_trim_v1", reference_sha256: sha, start_s: sref.start_s, duration_s: sref.duration_s },
        make: (abs) => trimSegment(file, sref.start_s, sref.duration_s, abs), media: { duration_s: sref.duration_s, content_type: "video/mp4" },
      });
      r.m = { ...r.m, scenes: r.m.scenes.map((sc) => (sc.id === s.id ? { ...sc, asset_ids: [clip.id] } : sc)) };
      return;
    }
    const editedFrame = async () => {
      const frame = await largeFrame(file, sha, { index: s.index, start_s: sref.start_s, end_s: sref.end_s, duration_s: sref.duration_s }, dataDir);
      const frameUrl = await uploadFile(frame, { dataDir, transport: r.o.transport, signal: ctx.signal }, "image/jpeg");
      return r.ensure({
        task: "image_edit", role: "reference_image", kind: "image", scene_id: s.id,
        input: { prompt: `${EDIT_PREFIX} ${s.image_prompt}`, image_urls: [frameUrl], aspect_ratio: aspect, num_images: 1, ...(r.cfg.edit ?? { resolution: "1K", output_format: "jpeg" }) },
        depends_on: ["params.market", `scene:${s.id}`, `asset:${planId}`],
      });
    };
    // Grounded B-roll: the frame is THIS ad's world, written from scratch (a sample video's frames show another product);
    // a product shot shows the master ad's real product (edited from its picture) when the B-roll has a master.
    const isProduct = an.broll_plan?.shots[s.index - 1]?.role === "product";
    const productShot = async () => {
      const src = await productImage();
      return r.ensure({
        task: "image_edit", role: "reference_image", kind: "image", scene_id: s.id,
        input: {
          prompt: `${PRODUCT_EDIT_PREFIX} ${s.image_prompt} ${PLAN_IMAGE_TAIL}`, image_urls: [src.url], aspect_ratio: aspect, num_images: 1,
          ...(r.cfg.edit ?? { resolution: "1K", output_format: "jpeg" }), _source_sha256: src.sha256,
        },
        depends_on: ["params.market", "params.source_master", `scene:${s.id}`, `asset:${planId}`],
      });
    };
    const img = grounded && isProduct && master?.product
      ? await productShot()
      : grounded
      ? await r.ensure({
          task: "image_gen", role: "reference_image", kind: "image", scene_id: s.id,
          input: { prompt: `${s.image_prompt} ${PLAN_IMAGE_TAIL}`, num_images: 1, ...r.cfg.image, aspect_ratio: aspect },
          depends_on: ["params.market", `scene:${s.id}`, `asset:${planId}`],
        })
      : await editedFrame();
    const clip = await r.ensure({
      task: "image_to_video", role: "broll_clip", kind: "video", scene_id: s.id,
      input: { prompt: `${s.motion_prompt} ${MOTION_TAIL}`, image_url: img.output_url, ...r.cfg.video, duration: clipDuration(s.duration_s, maxS) },
      depends_on: [`asset:${img.id}`], references: [img.id],
    });
    r.m = { ...r.m, scenes: r.m.scenes.map((sc) => (sc.id === s.id ? { ...sc, asset_ids: [img.id, clip.id] } : sc)) };
  });
  const total = an.structure.source.duration_s;
  const music = r.ensure({
    task: "music", role: "music", kind: "audio",
    input: { prompt: an.music_prompt, music_length_ms: Math.min(600000, Math.max(3000, Math.round(total * 1000))), force_instrumental: true, output_format: "mp3_44100_128" },
    depends_on: [`asset:${planId}`],
  });
  await settleAll(r, [...jobs, music]);

  // Assets of shots that are no longer in the cut stop being current.
  const inCut = new Set(an.shots.map((s) => s.id));
  const dropped = (a: Asset) => a.status !== "superseded" && a.scene_id !== undefined && !inCut.has(a.scene_id);
  if (r.m.assets.some(dropped)) r.m = { ...r.m, assets: r.m.assets.map((a) => (dropped(a) ? { ...a, status: "superseded" as const } : a)) };
  return r.m;
}

/** A local derivation (no fal): reused when its input is unchanged, otherwise rebuilt into assets/gen/. */
async function ensureLocal(
  r: Runner, ctx: StageContext,
  spec: { role: string; scene_id?: string; kind: Asset["kind"]; input: Record<string, unknown>; depends_on: string[]; references?: string[]; make: (abs: string) => Promise<void>; media?: Asset["media"] },
): Promise<Asset> {
  const hash = inputHash("local:ffmpeg", spec.input);
  const pdir = projectDir(r.m.id, r.o.dataDir ?? ctx.dataDir);
  const old = r.current({ role: spec.role, scene_id: spec.scene_id, kind: spec.kind, input: spec.input, depends_on: spec.depends_on });
  const have = async (a: Asset | undefined) => !!a?.local_path && (await fs.access(path.join(pdir, a.local_path)).then(() => true, () => false));
  if (old && !old.invalidated && old.status === "succeeded" && old.input_hash === hash && (await have(old))) {
    r.stat({ role: spec.role, scene_id: spec.scene_id, asset_id: old.id, outcome: "reused", endpoint_id: "local:ffmpeg", latency_ms: 0, cost_usd: 0 });
    return old;
  }
  const id = newAssetId(spec.role, spec.scene_id);
  const rel = `assets/gen/${id}.mp4`;
  const t0 = Date.now();
  await spec.make(path.join(pdir, rel));
  const asset: Asset = {
    id, kind: spec.kind, role: spec.role, scene_id: spec.scene_id, endpoint_id: "local:ffmpeg", input: spec.input, input_hash: hash, references: spec.references ?? [],
    depends_on: spec.depends_on as Asset["depends_on"], output_url: null, local_path: rel, media: spec.media, cost_usd: 0, latency_ms: Date.now() - t0,
    status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), parent_asset_id: old?.id, invalidated: false,
  };
  r.commit(asset, old);
  r.stat({ role: spec.role, scene_id: spec.scene_id, asset_id: id, outcome: "local", endpoint_id: "local:ffmpeg", latency_ms: asset.latency_ms, cost_usd: 0 });
  return asset;
}

// ---- compose -----------------------------------------------------------------------------------------------------
/** Per-project generated template folder (the cut's shot count and timing). */
export const structuredTemplateDir = (m: Manifest, dataDir?: string) => path.join(projectDir(m.id, dataDir), "template");

/** Template plan for the generator (pure; tested). */
export const templatePlan = (shots: StructuredShot[]) => ({
  shots: shots.map((s) => ({ duration_s: s.duration_s, mode: s.source === "card" ? ("card" as const) : ("footage" as const), fit: s.fit, transition_in: s.transition_in })),
});

/** Text + framing variables of a structured cut (pure; tested). */
export function structuredVariables(shots: StructuredShot[]): Record<string, VariableValue> {
  const v: Record<string, VariableValue> = {};
  shots.forEach((s, i) => {
    const n = i + 1;
    v[`scene_${n}_kicker`] = s.text?.kicker ?? "";
    v[`scene_${n}_text`] = s.text?.title ?? "";
    v[`scene_${n}_sub`] = s.text?.sub ?? "";
    if (s.source === "card") v[`scene_${n}_cta`] = s.text?.cta ?? "";
    v[`scene_${n}_pos`] = s.text?.position ?? (s.source === "card" ? "center" : "lower_left");
    v[`scene_${n}_text_in`] = Number((s.text?.in_s ?? 0.3).toFixed(2));
    v[`scene_${n}_text_out`] = Number((s.text?.out_s ?? s.duration_s).toFixed(2));
    if (s.source !== "card") v[`scene_${n}_focus`] = s.focus;
  });
  return v;
}

/** Write the per-project template (base folder + generated roots/scenes). Returns its folder. */
export async function ensureStructuredTemplate(m: Manifest, dataDir?: string, baseDir = templateDirFor(STRUCTURE_TEMPLATE)): Promise<string> {
  const an = structuredAnalysis(m);
  if (!an) throw new Error("compose: run analyze first (no reference structure)");
  const out = structuredTemplateDir(m, dataDir);
  const { files } = structuredTemplateFiles(templatePlan(an.shots));
  await fs.rm(out, { recursive: true, force: true });
  await fs.cp(baseDir, out, { recursive: true, filter: (src) => !path.basename(src).startsWith(".") && !/[/\\]compositions[/\\]shot-\d+\.html$/.test(src) });
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(out, rel)), { recursive: true });
    await fs.writeFile(path.join(out, rel), text);
  }
  return out;
}

export async function composeStructured(
  m0: Manifest, ctx: StageContext, o: { dataDir?: string; baseDir?: string; hashDir: (d: string) => Promise<string> },
): Promise<Manifest> {
  const an = structuredAnalysis(m0);
  if (!an) throw new Error("compose: run analyze first (no reference structure in manifest.analysis)");
  const dataDir = o.dataDir ?? ctx.dataDir;
  const dir = await ensureStructuredTemplate(m0, dataDir, o.baseDir);
  const pdir = projectDir(m0.id, dataDir);
  let m = m0;
  const live = (role: string, sceneId?: string) => m.assets.find((a) => a.role === role && a.scene_id === sceneId && a.status === "succeeded" && !a.invalidated);
  const bindings: Record<string, string> = {};
  const missing: string[] = [];
  for (const s of an.shots) {
    if (s.source === "card") continue;
    let clip = live("broll_clip", s.id);
    if (!clip) {
      missing.push(s.id);
      continue;
    }
    const dur = clip.media?.duration_s;
    if (s.source === "generate" && dur !== undefined && dur < s.duration_s - 0.05 && clip.local_path) {
      // Longer shots than the model can make (> 15 s): slow the clip down (max 2x), then hold the last frame.
      const input = { _slot: `broll_clip_fit:${s.id}`, src_hash: clip.input_hash, target_s: s.duration_s, mode: "stretch_v1" };
      const hash = inputHash("local:ffmpeg", input);
      const have = m.assets.find((a) => a.input_hash === hash && a.status === "succeeded" && a.local_path);
      if (have) clip = have;
      else {
        const id = newAssetId("broll_clip_fit", s.id);
        const rel = `assets/gen/${id}.mp4`;
        const t0 = Date.now();
        const { factor } = await stretchToDuration(path.join(pdir, clip.local_path), path.join(pdir, rel), dur, s.duration_s);
        const fit: Asset = {
          id, kind: "video", role: "broll_clip_fit", scene_id: s.id, endpoint_id: "local:ffmpeg", input, input_hash: hash, references: [clip.id], depends_on: [`asset:${clip.id}`],
          output_url: null, local_path: rel, media: { ...clip.media, duration_s: s.duration_s, content_type: "video/mp4" }, cost_usd: 0, latency_ms: Date.now() - t0,
          status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
        };
        m = { ...m, assets: [...m.assets, fit] };
        ctx.emit({ asset_id: id, message: `${s.id}: clip ${dur.toFixed(2)} s slowed x${factor.toFixed(2)} to fill ${s.duration_s.toFixed(2)} s` });
        clip = fit;
      }
    }
    bindings[`scene_${s.index}_media`] = clip.id;
  }
  if (missing.length) throw new Error(`compose: footage missing or invalidated for ${missing.join(", ")}; run generate first`);
  const music = live("music");
  if (music) bindings.music_src = music.id;
  const variables = structuredVariables(an.shots);
  ctx.emit({ message: `structured cut: ${an.shots.length} shots, ${an.structure.source.duration_s.toFixed(1)} s; bound ${Object.keys(bindings).length} media` });
  return {
    ...m,
    composition: {
      ...m0.composition, template: STRUCTURE_TEMPLATE, bindings, variables, template_hash: await o.hashDir(dir), updated_at: new Date().toISOString(),
    },
  };
}

export type { DetectedReference };

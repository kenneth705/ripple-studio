/**
 * Demo 1: static-to-motion. analyze (upscale + vision layer analysis) → generate (product cutout, logo key,
 * clean background plate, reinterpretation background + clip) → compose (template variables per aspect)
 * → render (core render client, local backend for now).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  StaticToMotionParams, motionProfile, brandScopedCopy, buildBundle, createReviewStage, effectiveTagline, type AspectRatio, type RenderQa, canonicalJson, definePipeline, generate, inputHash, projectDir, regenerateAsset, render, repoRoot, uploadFile, withManifest,
  type Asset, type FalTransport, type GenerateRequest, type Manifest, type PipelineDefinition, type RenderQuality, type RunCommand, type StageContext,
} from "@ripple/core";
import { ANALYSIS_PROMPT, ANALYSIS_SYSTEM, heroProduct, parseAnalysis, type BBox, type LayerAnalysis } from "./analysis";
import { inkChecks, loadPlate, planLegibility, planVars, qaBoxes, STM_BEATS, STM_LOGO_AT, type LegibilityPlan, type Plate } from "./legibility";
import { designReviewTarget } from "./design-review";
import { assetByRole, composeErrorMessage, composeVariables, copyCheck, hashTemplate, readTemplate } from "./compose";
import { coreModelOverrides, endpointFor, loadModelsConfig, PIPELINE_DIR, pricingFn, type ModelsConfig } from "./config";
import { assignRegions } from "./to-design";
import { checkPlateFidelity, deterministicPlate, STRICT_PLATE_PROMPT, type PlateCheck, type PlateVerdict } from "./plate-fidelity";
import { blankRegions, type BlankRect, cropPng, maskRect, ocrRegions, defringe, growInkRow, overlaps, guideAlpha, imageSize, keyLogo, opaqueFraction, padRect, removeSmallComponents, samInstances, toPixelRect, trimAlpha, unionMasks, unionRect, type PixelRect } from "./image";

export interface StaticToMotionOptions {
  /** Template folder; default env RIPPLE_STM_TEMPLATE_DIR, then packages/compositions/templates/static-to-motion, then the stand-in. */
  templateDir?: string;
  brandDir?: string;
  dataDir?: string;
  transport?: FalTransport;
  fetch?: typeof fetch;
  config?: ModelsConfig;
  quality?: RenderQuality;
  fps?: 24 | 30 | 60;
  renderBackend?: "agent" | "local" | "endpoint";
  /** Override process spawning for the local renderer (tests). */
  run?: RunCommand;
}

export const STANDIN_TEMPLATE_DIR = path.join(PIPELINE_DIR, "test-fixtures/template");
export const STANDIN_BRAND_DIR = path.join(PIPELINE_DIR, "test-fixtures/brand");

/** Brand kit folder: option, else packages/compositions/brand (B3) when it exists, else the stand-in. */
export function resolveBrandDir(o: StaticToMotionOptions = {}): string {
  if (o.brandDir) return path.resolve(o.brandDir);
  const real = path.join(repoRoot(), "packages/compositions/brand");
  return fs.existsSync(path.join(real, "brand.json")) ? real : STANDIN_BRAND_DIR;
}

export function resolveTemplateDir(o: StaticToMotionOptions = {}): string {
  if (o.templateDir) return path.resolve(o.templateDir);
  if (process.env.RIPPLE_STM_TEMPLATE_DIR) return path.resolve(process.env.RIPPLE_STM_TEMPLATE_DIR);
  const real = path.join(repoRoot(), "packages/compositions/templates/static-to-motion");
  return fs.existsSync(path.join(real, "template.json")) ? real : STANDIN_TEMPLATE_DIR;
}

export interface StaticToMotionAnalysis {
  layers: LayerAnalysis;
  /** source_url: the fal storage URL the static was uploaded to (also in the upscale asset's input). */
  source: { reference_id: string; upscaled_asset_id: string; width: number; height: number; source_url?: string; sha256?: string };
  model: { endpoint_id: string; model?: unknown };
  copy_check?: ReturnType<typeof copyCheck>;
  warnings: string[];
  /** Values compose wrote last time; used to keep user edits to composition.variables. */
  composed?: Record<string, unknown>;
  /** Legibility plan per aspect (measured background under copy + logo, chosen treatment); written by compose. */
  legibility?: Partial<Record<AspectRatio, LegibilityPlan | { error: string }>>;
  /** Aspects the review stage escalated to the strongest legibility treatment (QA auto-fix). */
  legibility_boost?: Partial<Record<AspectRatio, boolean>>;
  /** Plate fidelity check of the live background plate (generate): every attempt with its model and verdict. */
  plate_check?: PlateCheckRecord;
}

const checkSummary = (c: PlateCheck) => ({ ok: c.ok, verdict: c.verdict, corr: c.corr, color_delta: c.color_delta, changed: c.changed, dropped: c.dropped.length, ...(c.reason ? { reason: c.reason } : {}) });
export interface PlateCheckRecord {
  asset_id: string;
  endpoint_id: string;
  ok: boolean;
  verdict: PlateVerdict;
  attempts: ({ asset_id: string; endpoint_id: string } & ReturnType<typeof checkSummary>)[];
  checked_at: string;
}

/** Large graphics that are interface chrome (blanked with the page colour), not decoration that belongs to the plate. */
const UI_GRAPHIC = /keyboard|status bar|interface|\bui\b|app screen|screen ?shot|phone|chat|notification|browser|window|menu|search bar|text field|input field/i;

const getAnalysis = (m: Manifest) => (m.analysis && typeof m.analysis === "object" && "layers" in (m.analysis as object) ? (m.analysis as StaticToMotionAnalysis) : undefined);

export const PLATE_PROMPT = (a: LayerAnalysis, hero: string) =>
  `This is the background of an advertisement with the text, logo and product (${hero}) already blanked out as soft patches. ` +
  `Turn it into one clean, seamless background plate: keep the same colours, gradients, halftone or grain texture and lighting (${a.background.description || "as shown"}), ` +
  `fill the blank patches so they blend invisibly, and remove any remaining text fragments, letters, emoji, icons, interface elements (status bar, buttons, keyboard), badges or sparkles. ` +
  `Extend the background naturally to fill a tall 9:16 frame. The result must contain no text, no letters, no logos, no products and no objects.`;

/** Plate for an ad without a product: the photo / scene is the picture, so people and objects stay. */
export const SCENE_PLATE_PROMPT = (a: LayerAnalysis) =>
  `This is an advertisement with its text and logo already blanked out as soft patches. ` +
  `Turn it into one clean background plate: keep the photo, scene, people, objects, colours, gradients and lighting exactly as they are (${a.background.description || "as shown"}), ` +
  `fill the blank patches so they blend invisibly, and remove any remaining text fragments, letters, logos, icons, buttons or arrows. ` +
  `Extend the picture naturally to fill a tall 9:16 frame. The result must contain no text, no letters and no logos.`;

export const ALT_PROMPT = (a: LayerAnalysis, product: string) =>
  `Reimagine this background as a bold, premium motion-design backdrop for a ${product} advertisement: flowing abstract glossy 3D ribbons and soft glowing gradient waves in this exact palette (${a.palette.join(", ")}), ` +
  `rich depth and light, with calm, lighter negative space in the upper half for copy. Tall 9:16 frame. No text, no letters, no logos, no products, no people, no objects.`;

/** Custom treatment direction appended to a prompt (unchanged prompt, so unchanged cache keys, when there is none). */
export const withNote = (prompt: string, note?: string) => (note?.trim() ? `${prompt} Creative direction: ${note.trim()}` : prompt);

export const CLIP_PROMPT =
  "Slow, smooth ambient motion of the abstract gradient ribbons: they drift and undulate gently while soft light sweeps across, subtle depth parallax. Static camera, continuous single shot. No text, no new objects.";

export function createStaticToMotion(o: StaticToMotionOptions = {}): PipelineDefinition {
  const cfg = o.config ?? loadModelsConfig();
  const tdir = () => resolveTemplateDir(o);
  const falCtx = (m: Manifest, ctx: StageContext) => ({
    projectId: m.id,
    dataDir: o.dataDir ?? ctx.dataDir,
    manifest: m,
    transport: o.transport,
    fetch: o.fetch,
    signal: ctx.signal,
    models: coreModelOverrides(cfg),
    pricing: pricingFn(cfg),
    onProgress: (message: string) => ctx.emit({ message }),
  });
  const dataDirOf = (ctx: StageContext) => o.dataDir ?? ctx.dataDir;
  const absOf = (m: Manifest, ctx: StageContext, a: Asset) => {
    if (!a.local_path) throw new Error(`asset ${a.id} has no local file`);
    return path.join(projectDir(m.id, dataDirOf(ctx)), a.local_path);
  };

  /** Newest manifest per stage call, so a stage that fails part-way hands its paid assets back (e.manifest). */
  const latest = new WeakMap<StageContext, Manifest>();
  /** Add an asset; older assets of the same role become superseded (one live asset per role). */
  const add = (m: Manifest, a: Asset, ctx: StageContext): Manifest => {
    const next = { ...m, assets: [...m.assets.map((x) => (x.role === a.role && x.status === "succeeded" && x.id !== a.id ? { ...x, status: "superseded" as const } : x)), a] };
    latest.set(ctx, next);
    return next;
  };
  /** Run a stage; on failure attach the newest manifest (including assets already paid for) to the error. */
  const guarded = (fn: (m: Manifest, ctx: StageContext) => Promise<Manifest>) => async (m: Manifest, ctx: StageContext): Promise<Manifest> => {
    latest.set(ctx, m);
    try {
      return await fn(m, ctx);
    } catch (e) {
      throw withManifest(e, latest.get(ctx) ?? m);
    } finally {
      latest.delete(ctx);
    }
  };

  async function gen(m: Manifest, ctx: StageContext, req: GenerateRequest): Promise<{ m: Manifest; a: Asset }> {
    ctx.throwIfAborted();
    const a = await generate(req, falCtx(m, ctx));
    // Event cost = spent by this call (0 on a cache hit; the asset keeps the original generation cost).
    ctx.emit({ asset_id: a.id, cache_hit: a.cache_hit, cost_usd: a.cache_hit ? 0 : a.cost_usd ?? 0, message: `${a.role}: ${a.cache_hit ? "cache hit" : `${a.endpoint_id} ${a.latency_ms} ms`}` });
    return { m: add(m, a, ctx), a };
  }

  /** A local pixel derivation recorded as an asset (endpoint "local:sharp"), cached by input hash in the manifest. */
  async function local(m: Manifest, ctx: StageContext, role: string, input: Record<string, unknown>, depends_on: string[], make: () => Promise<Buffer>): Promise<{ m: Manifest; a: Asset }> {
    const endpoint_id = "local:sharp";
    const input_hash = inputHash(endpoint_id, input);
    const prev = m.assets.find((x) => x.input_hash === input_hash && x.status === "succeeded" && !x.invalidated && x.local_path);
    if (prev && fs.existsSync(absOf(m, ctx, prev))) return { m, a: prev };
    const t0 = Date.now();
    const buf = await make();
    const id = `${role}-x-${randomBytes(3).toString("hex")}`;
    const local_path = `assets/gen/${id}.png`;
    const abs = path.join(projectDir(m.id, dataDirOf(ctx)), local_path);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, buf);
    const size = await imageSize(buf);
    const a: Asset = {
      id, kind: "image", role, endpoint_id, input, input_hash, references: [], depends_on: depends_on as Asset["depends_on"], output_url: null, local_path,
      media: { width: size.width, height: size.height, content_type: "image/png" }, cost_usd: 0, latency_ms: Date.now() - t0, status: "succeeded", cache_hit: false,
      created_at: new Date().toISOString(), invalidated: false,
    };
    ctx.emit({ asset_id: id, cache_hit: false, cost_usd: 0, message: `${role}: local` });
    return { m: add(m, a, ctx), a };
  }

  /**
   * fal URL of a reference. Uploaded only when a stage needs it (core's uploadFile caches by content sha256, so a new
   * file always gets a new URL and therefore new input hashes downstream). `inputs/...` = project-relative upload.
   */
  async function sourceUrl(m: Manifest, url: string, ctx: StageContext): Promise<string> {
    if (/^https?:\/\//.test(url)) return url;
    const p = referencePath(url, projectDir(m.id, dataDirOf(ctx)));
    return uploadFile(p, { dataDir: dataDirOf(ctx), transport: o.transport, signal: ctx.signal });
  }

  async function analyze(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    let m = m0;
    const params = StaticToMotionParams.parse(m.params);
    const ref = m.brief.references.find((r) => r.id === params.source_reference_id);
    if (!ref) throw new Error(`params.source_reference_id "${params.source_reference_id}" is not in brief.references`);

    // 1. Upscale the low-res static before anything else.
    let up = assetByRole(m, "source_upscaled");
    if (!up) {
      const image_url = await sourceUrl(m, ref.url, ctx);
      // Upscale to ~2400 px on the long side at most: the configured 4x is for the small demo statics (600 px); a
      // full-size upload at 4x becomes a 15 MB+ image that the vision step can't take. Same factor (and cache keys)
      // for the fixtures.
      const settings = { ...(cfg.settings.upscale ?? {}) } as Record<string, unknown>;
      if (!/^https?:\/\//.test(ref.url)) {
        const s = await imageSize(referencePath(ref.url, projectDir(m.id, dataDirOf(ctx))));
        settings.upscale_factor = upscaleFactor(Math.max(s.width, s.height), Number(settings.upscale_factor ?? 2));
      }
      ({ m, a: up } = await gen(m, ctx, {
        endpoint_id: endpointFor("upscale", cfg), input: { image_url, ...settings },
        role: "source_upscaled", kind: "image", references: [ref.id], depends_on: ["params.source_reference_id", "brief.references"],
      }));
    }
    const size = await imageSize(absOf(m, ctx, up));

    // 2. Layer analysis (vision LLM via fal), zod-validated; retry on bad JSON.
    let an = assetByRole(m, "layer_analysis");
    let layers: LayerAnalysis | undefined;
    if (an) {
      try { layers = parseAnalysis(an.output); } catch { an = undefined; }
    }
    const errors: string[] = [];
    for (let attempt = 0; !layers && attempt < 3; attempt++) {
      const s = cfg.settings.llm_vision ?? {};
      const req: GenerateRequest = {
        task: "llm_vision",
        input: { ...s, prompt: ANALYSIS_PROMPT, system_prompt: ANALYSIS_SYSTEM, image_urls: [up.output_url], ...(attempt ? { temperature: 0.4, _attempt: attempt } : {}) },
        role: "layer_analysis", kind: "text", references: [up.id], depends_on: [`asset:${up.id}`],
      };
      const r = await gen(m, ctx, req);
      try {
        layers = parseAnalysis(r.a.output);
        m = r.m;
        an = r.a;
      } catch (e) {
        errors.push(`attempt ${attempt + 1}: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
        ctx.emit({ message: `layer analysis invalid, retrying (${errors.at(-1)})` });
      }
    }
    if (!layers || !an) throw new Error(`layer analysis failed after 3 attempts: ${errors.join(" | ")}`);
    const prev = getAnalysis(m0);
    // New project from an uploaded static: the approved copy is what the static says (one-shot; edits stick after).
    // "empty": the user typed copy before the first run; the static only fills the fields still empty.
    // A mock analyze leaves placeholder copy (headline = the file name = brief.product): the first real read replaces it.
    const mockCopy = !!prev && String(prev.model?.endpoint_id ?? "").startsWith("mock/") && m.brief.approved_copy.headline === m.brief.product;
    if (params.copy_from_source || mockCopy) {
      const read = copyFromLayers(layers, m.brief.approved_copy);
      const approved_copy = params.copy_from_source === "empty" ? fillEmptyCopy(m.brief.approved_copy, read) : read;
      m = { ...m, brief: { ...m.brief, approved_copy }, params: { ...m.params, copy_from_source: false } };
      ctx.emit({ message: params.copy_from_source === "empty" ? "empty copy fields filled from the reference static" : "approved copy read from the reference static" });
    }
    const analysis: StaticToMotionAnalysis = {
      layers,
      source: { reference_id: ref.id, upscaled_asset_id: up.id, width: size.width, height: size.height, source_url: up.input.image_url as string | undefined, sha256: ref.media?.sha256 },
      model: { endpoint_id: an.endpoint_id, model: an.input.model },
      copy_check: copyCheck(m, layers),
      warnings: errors,
      composed: prev?.composed,
    };
    return { ...m, analysis };
  }

  async function generateStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    let m = m0;
    const A = getAnalysis(m);
    const up = assetByRole(m, "source_upscaled");
    const an = assetByRole(m, "layer_analysis");
    if (!A || !up || !an) throw new Error("generate: run analyze first (no layer analysis / upscaled source)");
    const params = StaticToMotionParams.parse(m.params);
    const upPath = absOf(m, ctx, up);
    const { width: W, height: H } = await imageSize(upPath);
    const hero = heroProduct(A.layers);
    const warnings = [...A.warnings.filter((w) => !w.startsWith("generate:"))];
    const dd = dataDirOf(ctx);

    // Locate an element precisely: SAM 3 text-prompted instance masks (all instances, stored as structured output);
    // the vision-LLM box is only the fallback (its boxes are coarse). Union rect + the kept mask URLs.
    const locate = async (role: string, prompts: string[], fallback: BBox, near?: BBox): Promise<{ rect: PixelRect; masks: string[]; dep: string[] }> => {
      const tried: string[] = [];
      let lastDep: string[] = [];
      // Text prompts first; last resort: the analysis box as a SAM box prompt (SAM 3 finds nothing by text on
      // some designs, e.g. the phone-UI gift-card ad).
      const fb = padRect(toPixelRect(fallback, W, H), W, H, 0.05);
      const attempts: Record<string, unknown>[] = [
        ...[...new Set(prompts.filter(Boolean))].map((prompt) => ({ prompt })),
        { prompt: "", box_prompts: [{ x_min: fb.left, y_min: fb.top, x_max: fb.left + fb.width, y_max: fb.top + fb.height }] },
      ];
      for (const att of attempts) {
        tried.push(att.prompt ? String(att.prompt) : "box");
        const key = canonicalJson(att);
        let seg = [...m.assets].reverse().find((x) => x.role === role && x.status === "succeeded" && !x.invalidated && canonicalJson({ prompt: x.input.prompt, ...(x.input.box_prompts ? { box_prompts: x.input.box_prompts } : {}) }) === key);
        if (!seg) {
          ({ m, a: seg } = await gen(m, ctx, {
            task: "segmentation",
            input: { image_url: up.output_url, ...att, apply_mask: false, return_multiple_masks: true, max_masks: 6, include_boxes: true, include_scores: true, output_format: "png", ...(cfg.settings.segmentation ?? {}) },
            role, kind: "text", references: [up.id], depends_on: [`asset:${up.id}`, `asset:${an.id}`],
          }));
        }
        lastDep = [`asset:${seg.id}`];
        let inst = samInstances(seg.output, 0.5);
        // Boxes missing (box prompts): measure them from the masks.
        for (const i of inst) {
          if (i.box) continue;
          const r0 = await maskRect(await unionMasks([i.url], W, H, o.fetch));
          if (r0) i.box = [(r0.left + r0.width / 2) / W, (r0.top + r0.height / 2) / H, r0.width / W, r0.height / H];
        }
        inst = inst.filter((i) => i.box);
        // With a hint box, keep only the instances that overlap it (expanded); e.g. "logo" also matches emoji.
        if (near && inst.length) {
          const n = padRect(toPixelRect(near, W, H), W, H, 0.5, 1.5);
          inst = inst.filter((i) => overlaps(unionRect([i.box!], W, H), n));
        }
        const r = inst.length ? unionRect(inst.map((i) => i.box!), W, H) : undefined;
        if (r && r.width * r.height > W * H * 0.0005 && r.width * r.height < W * H * 0.7) return { rect: r, masks: inst.map((i) => i.url), dep: lastDep };
      }
      warnings.push(`generate: ${role} found nothing plausible for ${tried.map((t) => `"${t}"`).join(", ")}; using the analysis box`);
      return { rect: toPixelRect(fallback, W, H, 0.05), masks: [], dep: lastDep };
    };

    // Product: crop original pixels around the hero, then background removal (never redrawn). The SAM instance
    // masks fill BiRefNet's holes (white product on white background) and clip away stray text.
    const prod = hero ? await locate("product_segmentation", [hero.segment_prompt ?? "", hero.name, "badge", "product"], hero.bbox, hero.bbox) : undefined;
    // No product object (lifestyle photo / type-only ad): nothing is cut out; the whole scene stays in the plate.
    if (hero && prod) {
      const cropRect = padRect(prod.rect, W, H, 0.06);
      const crop = await local(m, ctx, "product_crop", { source: up.input_hash, rect: cropRect }, [`asset:${up.id}`, ...prod.dep], () => cropPng(upPath, cropRect));
      m = crop.m;
      let raw = assetByRole(m, "product_cutout_raw");
      if (!raw || !raw.depends_on.includes(`asset:${crop.a.id}`)) {
        const image_url = await uploadFile(absOf(m, ctx, crop.a), { dataDir: dd, transport: o.transport, signal: ctx.signal }, "image/png");
        ({ m, a: raw } = await gen(m, ctx, {
          task: "bg_removal", input: { image_url, ...(cfg.settings.bg_removal ?? {}) },
          role: "product_cutout_raw", kind: "image", references: [crop.a.id], depends_on: [`asset:${crop.a.id}`],
        }));
      }
      const rawPath = absOf(m, ctx, raw);
      const cut = await local(m, ctx, "product_cutout", { source: raw.input_hash, masks: prod.masks, rect: cropRect, op: "mask_guided_defringe_trim_v6" }, [`asset:${raw.id}`, ...prod.dep], async () => {
        let buf: Buffer = await fsp.readFile(rawPath);
        if (prod.masks.length) {
          const guide = await unionMasks(prod.masks, W, H, o.fetch);
          buf = await guideAlpha(buf, await cropPng(guide, cropRect), await fsp.readFile(absOf(m, ctx, crop.a)));
        }
        const cleaned = await removeSmallComponents(buf, 0.03);
        return (await trimAlpha(await defringe(cleaned.buffer, Math.max(1, Math.round(W / 640))))).buffer;
      });
      m = cut.m;
      const frac = await opaqueFraction(await fsp.readFile(absOf(m, ctx, cut.a)));
      if (frac < 0.05 || frac > 0.97) warnings.push(`generate: product cutout opaque fraction ${frac.toFixed(2)} looks wrong`);
    } else warnings.push("generate: no product in the analysis; the scene stays in the plate");

    // Logo: SAM finds the mark; the row is grown along contiguous ink to include the wordmark; then the original
    // logo pixels are keyed off the background (no model redraw).
    let logoRect: PixelRect | undefined;
    if (A.layers.logo) {
      const lg = await locate("logo_segmentation", ["logo"], A.layers.logo.bbox, A.layers.logo.bbox);
      const lb = A.layers.logo.bbox;
      const slack = ((lb[2] - lb[0]) / 1000) * W * 0.15;
      const grown = await growInkRow(upPath, lg.rect, { minX: (lb[0] / 1000) * W - slack, maxX: (lb[2] / 1000) * W + slack });
      logoRect = grown;
      const r = padRect(grown, W, H, 0.03, 0.2);
      const logo = await local(m, ctx, "logo_cutout", { source: up.input_hash, rect: r, op: "key_logo_v3" }, [`asset:${up.id}`, ...lg.dep], async () => (await trimAlpha(await keyLogo(await cropPng(upPath, r)), 2)).buffer);
      m = logo.m;
    }

    // Clean background plate: blank the foreground locally first (text boxes, product, logo, UI graphics get a soft
    // fill of their surrounding colour) so the edit model cannot carry text over, then edit + extend to 9:16.
    // LLM boxes are coarse: pad relatively and by an absolute minimum. Large UI areas (keyboards, app chrome) get
    // the page colour instead of their surroundings so no grey slab survives into the plate.
    const grow = (r: PixelRect, px: number, py: number) => {
      const p = padRect(r, W, H, px, py);
      return padRect(p, W, H, (W * 0.03) / Math.max(1, p.width), (H * 0.01) / Math.max(1, p.height));
    };
    // Text regions come from an OCR detector (pixel-accurate); the vision-LLM boxes are the fallback.
    let ocr = assetByRole(m, "text_regions");
    if (!ocr) {
      ({ m, a: ocr } = await gen(m, ctx, {
        endpoint_id: endpointFor("ocr", cfg), input: { image_url: up.output_url },
        role: "text_regions", kind: "text", references: [up.id], depends_on: [`asset:${up.id}`],
      }));
    }
    const allRegions = ocrRegions(ocr.output);
    // Labels that belong to a decorative graphic (a country name on a map pin, a tag on a diagram: OCR text that no
    // copy block owns, inside a non-UI graphic) are part of the picture and stay in the plate.
    const graphicBoxes = A.layers.other_graphics.filter((g) => g.bbox && !UI_GRAPHIC.test(g.description ?? "")).map((g) => toPixelRect(g.bbox!, W, H));
    const owners = assignRegions(allRegions, A.layers.text_blocks.map((t) => toPixelRect(t.bbox, W, H)), W, H);
    const inside = (r: PixelRect, g: PixelRect) => r.left >= g.left && r.top >= g.top && r.left + r.width <= g.left + g.width && r.top + r.height <= g.top + g.height;
    const labelOf = (r: PixelRect & { label: string }, i: number) => owners[i] === -1 && r.label.length > 2 && graphicBoxes.some((g) => inside(r, g)) && !(A.layers.logo && overlaps(r, toPixelRect(A.layers.logo.bbox, W, H, 0.1)));
    const regions = allRegions.filter((r, i) => !labelOf(r, i));
    // OCR misses emoji, so the (coarse) analysis text boxes are blanked as well.
    const textRects: BlankRect[] = [
      ...regions.map((r) => padRect(r, W, H, 0.12, 0.35)),
      ...A.layers.text_blocks.map((t) => grow(toPixelRect(t.bbox, W, H), 0.2, 0.5)),
    ];
    // A cluster of single-character regions is an on-screen keyboard: blank its whole area with the page colour.
    const keys = regions.filter((r) => r.label.length <= 2);
    if (keys.length >= 8) {
      const k = padRect(keys.reduce<PixelRect>((u, r) => ({ left: Math.min(u.left, r.left), top: Math.min(u.top, r.top), width: Math.max(u.left + u.width, r.left + r.width) - Math.min(u.left, r.left), height: Math.max(u.top + u.height, r.top + r.height) - Math.min(u.top, r.top) }), keys[0]!), W, H, 0.1, 0.25);
      const bottom = k.top + k.height > H * 0.9 ? H : k.top + k.height;
      textRects.push({ left: 0, top: k.top, width: W, height: bottom - k.top, fill: "page" });
    }
    const blanks: BlankRect[] = [
      ...textRects,
      // Large graphics: UI chrome gets the page colour; a large decorative graphic (orbit rings, a pattern, a
      // diagram) is part of the background and stays (its text is blanked through the OCR / text boxes above).
      ...A.layers.other_graphics.filter((g) => g.bbox).flatMap((g): BlankRect[] => {
        const r = grow(toPixelRect(g.bbox!, W, H), 0.06, 0.15);
        if (r.width * r.height <= W * H * 0.12) return [r];
        return UI_GRAPHIC.test(g.description ?? "") ? [{ ...r, fill: "page" as const }] : [];
      }),
      ...(prod ? [padRect(prod.rect, W, H, 0.08)] : []),
      ...(logoRect ? [padRect(logoRect, W, H, 0.06, 0.4)] : []),
    ];
    // Page-colour fills go last so they cover any ring-filled UI pieces inside them.
    blanks.sort((a, b) => Number(a.fill === "page") - Number(b.fill === "page"));
    const plateIn = await local(m, ctx, "plate_input", { source: up.input_hash, blanks, op: "blank_v5" }, [`asset:${up.id}`, `asset:${an.id}`, `asset:${ocr.id}`, ...(prod?.dep ?? [])], () => blankRegions(upPath, blanks));
    m = plateIn.m;
    let plate = assetByRole(m, "background_plate");
    if (!plate || !plate.depends_on.includes(`asset:${plateIn.a.id}`)) {
      const image_url = await uploadFile(absOf(m, ctx, plateIn.a), { dataDir: dd, transport: o.transport, signal: ctx.signal }, "image/png");
      ({ m, a: plate } = await gen(m, ctx, {
        task: "image_edit", input: { prompt: hero ? PLATE_PROMPT(A.layers, hero.name) : SCENE_PLATE_PROMPT(A.layers), image_urls: [image_url], aspect_ratio: "9:16", ...(cfg.settings.image_edit ?? {}) }, seed: 11,
        role: "background_plate", kind: "image", references: [plateIn.a.id], depends_on: [`asset:${plateIn.a.id}`],
      }));
    }

    // Fidelity: the plate must still be the source's background outside the text / logo / product boxes (not
    // inverted, same colours, non-text graphics kept). One retry with a strict prompt, then a deterministic plate
    // (the source with those boxes filled from their surroundings), so a design is never built on a wrong plate.
    // Compared outside everything blanked on purpose (text, logo, product, small graphics, UI chrome).
    const exclude: PixelRect[] = blanks.map(({ left, top, width, height }) => ({ left, top, width, height }));
    let check = await checkPlateFidelity(upPath, absOf(m, ctx, plate), exclude);
    const attempts: PlateCheckRecord["attempts"] = [{ asset_id: plate.id, endpoint_id: plate.endpoint_id, ...checkSummary(check) }];
    if (!check.ok && plate.endpoint_id !== "local:sharp") {
      warnings.push(`generate: plate check failed (${check.reason}); retrying with a strict prompt`);
      ctx.emit({ message: `plate check: ${check.reason}; retrying` });
      try {
        const image_url = await uploadFile(absOf(m, ctx, plateIn.a), { dataDir: dd, transport: o.transport, signal: ctx.signal }, "image/png");
        ({ m, a: plate } = await gen(m, ctx, {
          task: "image_edit", input: { prompt: STRICT_PLATE_PROMPT(A.layers.background.description), image_urls: [image_url], aspect_ratio: "9:16", ...(cfg.settings.image_edit ?? {}) }, seed: 12,
          role: "background_plate", kind: "image", references: [plateIn.a.id], depends_on: [`asset:${plateIn.a.id}`],
        }));
        check = await checkPlateFidelity(upPath, absOf(m, ctx, plate), exclude);
        attempts.push({ asset_id: plate.id, endpoint_id: plate.endpoint_id, ...checkSummary(check) });
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        warnings.push(`generate: plate retry failed (${String((e as Error)?.message ?? e).slice(0, 160)})`);
      }
      if (!check.ok) {
        warnings.push(`generate: plate still failed its check (${check.reason}); using the source with its text filled in`);
        ({ m, a: plate } = await local(m, ctx, "background_plate", { source: up.input_hash, rects: exclude, op: "deterministic_plate_v1" }, [`asset:${plateIn.a.id}`, `asset:${up.id}`], () => deterministicPlate(upPath, exclude)));
        check = await checkPlateFidelity(upPath, absOf(m, ctx, plate), exclude);
        attempts.push({ asset_id: plate.id, endpoint_id: plate.endpoint_id, ...checkSummary(check) });
      }
    }
    const plateCheck: PlateCheckRecord = { asset_id: plate.id, endpoint_id: plate.endpoint_id, ok: check.ok, verdict: check.verdict, attempts, checked_at: new Date().toISOString() };

    // Reinterpretation only: an alternate background and an image-to-video ambient clip of it.
    // A custom treatment renders with its motion profile; its note steers the backdrop it generates.
    if (motionProfile(params) === "reinterpretation") {
      let alt = assetByRole(m, "background_alt");
      if (!alt) {
        ({ m, a: alt } = await gen(m, ctx, {
          task: "image_edit", input: { prompt: withNote(ALT_PROMPT(A.layers, m.brief.product), params.treatment_note), image_urls: [plate.output_url ?? (await uploadFile(absOf(m, ctx, plate), { dataDir: dd, transport: o.transport, signal: ctx.signal }, "image/png"))], aspect_ratio: "9:16", ...(cfg.settings.image_edit ?? {}) }, seed: 23,
          role: "background_alt", kind: "image", references: [plate.id], depends_on: [`asset:${plate.id}`, "brief.product"],
        }));
      }
      if (!assetByRole(m, "background_clip")) {
        ({ m } = await gen(m, ctx, {
          task: "image_to_video", input: { prompt: withNote(CLIP_PROMPT, params.treatment_note), image_url: alt.output_url, negative_prompt: "text, letters, logo, people, product, flicker, cuts, blur, distort", ...(cfg.settings.image_to_video ?? {}) },
          role: "background_clip", kind: "video", references: [alt.id], depends_on: [`asset:${alt.id}`],
        }));
      }
    }
    return { ...m, analysis: { ...A, warnings, plate_check: plateCheck } };
  }

  async function compose(m: Manifest, ctx: StageContext): Promise<Manifest> {
    const dir = tdir();
    const spec = await readTemplate(dir);
    const A = getAnalysis(m);
    const res = composeVariables(m, spec, m.aspect_ratios);
    if (res.missing.length) throw new Error(composeErrorMessage(res.missing, spec));
    // Keep user edits: a current value that differs from what compose wrote last time wins.
    const prevAuto = (A?.composed ?? {}) as Record<string, unknown>;
    const variables = { ...res.variables };
    for (const [k, v] of Object.entries(m.composition.variables)) if (k in prevAuto ? prevAuto[k] !== v : !(k in res.variables)) variables[k] = v;
    ctx.emit({ message: `composed ${Object.keys(variables).length} variables, ${Object.keys(res.bindings).length} bindings (${path.relative(repoRoot(), dir)})` });
    // Legibility by construction: measure the plate under each aspect's copy block and logo; pick tone + backing.
    const aspect_overrides = { ...res.aspect_overrides };
    const legibility: NonNullable<StaticToMotionAnalysis["legibility"]> = {};
    const declared = new Set(spec.variables.map((v) => v.id));
    const bg = res.bindings.background_src ? m.assets.find((a) => a.id === res.bindings.background_src) : undefined;
    if (declared.has("copy_treatment") && bg?.local_path) {
      let plate: Plate | undefined;
      try {
        plate = await loadPlate(absOf(m, ctx, bg), 1200);
      } catch (e) {
        ctx.emit({ message: `legibility: could not read the background (${e instanceof Error ? e.message : String(e)}); authored look kept` });
      }
      for (const aspect of m.aspect_ratios) {
        if (!plate) break;
        try {
          const plan = planLegibility(m, aspect, plate, { boost: !!A?.legibility_boost?.[aspect], video: aspect_overrides[aspect]?.use_bg_video === true });
          aspect_overrides[aspect] = { ...aspect_overrides[aspect], ...planVars(plan) };
          legibility[aspect] = plan;
          if (plan.vars.copy_treatment !== "none" || plan.vars.logo_tone !== "auto")
            ctx.emit({ message: `legibility ${aspect}: ${plan.vars.copy_tone} type, ${plan.vars.copy_treatment}${plan.vars.copy_scrim ? ` ${plan.vars.copy_scrim}` : ""}, logo ${plan.vars.logo_tone}${plan.vars.logo_backing ? " + backing" : ""}${plan.vars.bg_pos_y !== 100 ? `, focus ${plan.vars.bg_pos_y}%` : ""} (contrast ${plan.copy.contrast_raw} → ${plan.copy.contrast_after})` });
        } catch (e) {
          legibility[aspect] = { error: e instanceof Error ? e.message : String(e) };
        }
      }
    }
    return {
      ...m,
      analysis: A ? { ...A, composed: res.variables, legibility } : m.analysis,
      composition: {
        ...m.composition,
        template_hash: await hashTemplate(dir),
        variables,
        aspect_overrides,
        bindings: res.bindings,
        updated_at: new Date().toISOString(),
      },
    };
  }

  /** Design projects: the last frame is the static ad, so the poster (renders/<id>.jpg) is the settled last frame. */
  const posterFor = (m: Manifest): "early" | "end" => (m.composition.template === "design" && m.design ? "end" : "early");

  async function renderStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    let m = m0;
    for (const aspect of ctx.aspects) {
      ctx.throwIfAborted();
      const bundle = await buildBundle({ manifest: m, aspect, dataDir: dataDirOf(ctx), templateDir: tdir(), brandDir: resolveBrandDir(o), fetch: o.fetch, signal: ctx.signal });
      let rec;
      ({ manifest: m, record: rec } = await render(bundle, { fps: o.fps ?? 30, quality: o.quality ?? "standard", poster: posterFor(m) }, {
        manifest: m, dataDir: dataDirOf(ctx), backend: o.renderBackend, transport: o.transport, fetch: o.fetch, signal: ctx.signal, run: o.run, onProgress: (message) => ctx.emit({ message }),
      }));
      // The record render() returned: a reused render is not the last one in m.renders.
      ctx.emit({ render_id: rec.id, message: `rendered ${aspect} → ${rec.local_path}` });
    }
    return m;
  }

  /** One aspect: bundle + render (local by default), appended to m.renders. */
  async function renderAspect(m: Manifest, aspect: AspectRatio, ctx: StageContext): Promise<Manifest> {
    const bundle = await buildBundle({ manifest: m, aspect, dataDir: dataDirOf(ctx), templateDir: tdir(), brandDir: resolveBrandDir(o), fetch: o.fetch, signal: ctx.signal });
    const r = await render(bundle, { fps: o.fps ?? 30, quality: o.quality ?? "standard", poster: posterFor(m) }, {
      manifest: m, dataDir: dataDirOf(ctx), backend: o.renderBackend, transport: o.transport, fetch: o.fetch, signal: ctx.signal, run: o.run, onProgress: (message) => ctx.emit({ message }),
    });
    ctx.emit({ render_id: r.record.id, message: `rendered ${aspect} → ${r.record.local_path}` });
    return r.manifest;
  }

  /** QA: what should be on screen, when the copy is settled, and where the copy sits (for the free contrast check). */
  const review = createReviewStage({
    dataDir: o.dataDir,
    transport: o.transport,
    endpoint_id: endpointFor("llm_vision", cfg),
    model: (cfg.settings.llm_vision?.model as string | undefined) ?? undefined,
    target(m, aspect) {
      const profile = motionProfile(m.params as Record<string, unknown>);
      const c = brandScopedCopy(m.brief.approved_copy, m.brand);
      const vars = { ...m.composition.variables, ...(m.composition.aspect_overrides[aspect] ?? {}) };
      const plan = getAnalysis(m)?.legibility?.[aspect];
      const parts = [
        `Headline: "${c.headline}"`, c.subhead ? `Subhead: "${c.subhead.replace(/\*/g, "")}"` : "", c.body && aspect !== "1:1" ? `Body: "${c.body.replace(/\*/g, "")}"` : "",
        typeof vars.offer === "string" && vars.offer.trim() ? `Badge: "${vars.offer.trim()}"` : "", c.disclosure ? "Fine print (small legal text)" : "",
        m.brief.product ? `Product advertised: "${m.brief.product}" (every line must be about this product / offer)` : "",
        `${m.brand.name} logo (${aspect === "9:16" ? "top-left, above the headline" : "bottom-left"}): it fades in after the copy (about ${(STM_LOGO_AT[profile] ?? 4.5).toFixed(1)} s), so no logo before that is intended`,
        "From about 6.6 s a brand-colour end card floods in from the bottom edge (an intended transition, not a letterbox)",
        `End card from ~6.8 s: ${[c.extra.end_line, `${m.brand.name} logo`, effectiveTagline(c, m.brand), `CTA button "${c.cta_text}"`, c.cta_url].filter(Boolean).join(", ")}`,
      ].filter(Boolean);
      return { beats: STM_BEATS[profile] ?? STM_BEATS.product, context: parts.join("; "), boxes: qaBoxes(m, aspect, profile, vars), inks: inkChecks(m, aspect, profile, plan && "vars" in plan ? plan : undefined, vars) };
    },
    async fix(m, aspect, _qa: RenderQa, ctx) {
      const A = getAnalysis(m);
      if (!A || A.legibility_boost?.[aspect]) return undefined; // already at the strongest treatment: report, don't loop
      let next: Manifest = { ...m, analysis: { ...A, legibility_boost: { ...A.legibility_boost, [aspect]: true } } };
      next = await compose(next, ctx);
      ctx.emit({ message: `QA ${aspect}: high-severity legibility issue → panel backing + logo backing, re-rendering (local, no generation)` });
      next = await renderAspect(next, aspect, { ...ctx, aspects: [aspect] });
      return { manifest: next, applied: "strongest legibility treatment (panel behind copy, logo backing)" };
    },
  });

  /**
   * Design-doc projects: layout check, ink vs what the doc puts behind each text / logo layer (panel, pill, plate
   * pixels), rendered-frame contrast, and the vision rubric (~$0.01 per aspect; RIPPLE_QA=contrast = free checks only).
   * Unreadable copy is high severity, so Approve needs an override. No automatic fix (the doc is the user's edit).
   */
  const designReview = createReviewStage({
    dataDir: o.dataDir,
    transport: o.transport,
    endpoint_id: endpointFor("llm_vision", cfg),
    model: (cfg.settings.llm_vision?.model as string | undefined) ?? undefined,
    target: (m, aspect) => designReviewTarget(m, aspect, projectDir(m.id, o.dataDir)),
  });

  /**
   * V2 design-doc projects (composition.template "design"): the doc is the composition and renders through
   * buildBundle's design path, so analyze / generate / template compose / vision review never run (zero fal calls).
   */
  const designSkip = (stage: string, fn: (m: Manifest, ctx: StageContext) => Promise<Manifest>) => async (m: Manifest, ctx: StageContext): Promise<Manifest> => {
    if (m.composition.template !== "design" || !m.design) return fn(m, ctx);
    ctx.emit({ message: `design project: ${stage} skipped (the design doc renders as-is)` });
    return m;
  };

  return definePipeline({
    id: "static-to-motion",
    workflow: "static-to-motion",
    stages: { analyze: designSkip("analyze", guarded(analyze)), generate: designSkip("generate", guarded(generateStage)), compose: designSkip("compose", compose), render: renderStage, review: (m, ctx) => (m.composition.template === "design" && m.design ? designReview(m, ctx) : review(m, ctx)) },
    async regenerate(m, assetId, ctx) {
      // Core refuses (RegenerateRefusedError, no fal call) local derivations, invalidated assets and the analyze
      // outputs (source_upscaled, layer_analysis): their dependants can only be rebuilt by re-running analyze.
      const r = await regenerateAsset(m, assetId, { dataDir: dataDirOf(ctx), transport: o.transport, fetch: o.fetch, signal: ctx.signal, models: coreModelOverrides(cfg), pricing: pricingFn(cfg), onProgress: (message) => ctx.emit({ message }) });
      ctx.emit({ asset_id: r.asset.id, cache_hit: false, cost_usd: r.asset.cost_usd ?? 0, message: `regenerated ${assetId} -> ${r.asset.id}` });
      // Rebuild invalidated dependants (e.g. the trimmed cutout after a new background removal). If that fails, the
      // error carries the manifest with the new (paid) asset so the caller can persist it.
      return guarded(generateStage)(r.manifest, ctx).catch((e) => {
        throw withManifest(e, r.manifest);
      });
    },
  });
}

/**
 * Absolute path of a non-http reference url: `inputs/<file>` is relative to the project folder (studio uploads),
 * anything else relative to the repo root (fixtures/...). Rejects traversal out of either base.
 */
export function referencePath(url: string, projectFolder: string): string {
  const inProject = url.startsWith("inputs/");
  const base = path.resolve(inProject ? projectFolder : repoRoot());
  const p = path.resolve(base, url);
  if (url.includes("\0") || path.isAbsolute(url) || !p.startsWith(base + path.sep)) throw new Error(`reference url escapes its folder: ${url}`);
  return p;
}

/** Upscale factor so the long side lands at ≤ `target` px (1..configured, one decimal; never below 1). */
export function upscaleFactor(longSide: number, configured: number, target = 2400): number {
  const f = Math.floor((target / Math.max(1, longSide)) * 10) / 10;
  return Math.max(1, Math.min(configured, f));
}

/** `typed` with every empty field (top level and extra) taken from `read`; non-empty typed values always win. */
export function fillEmptyCopy(typed: Manifest["brief"]["approved_copy"], read: Manifest["brief"]["approved_copy"]): Manifest["brief"]["approved_copy"] {
  const has = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const out: Record<string, unknown> = { ...read, ...Object.fromEntries(Object.entries(typed).filter(([k, v]) => k !== "extra" && has(v))) };
  out.extra = { ...read.extra, ...Object.fromEntries(Object.entries(typed.extra).filter(([, v]) => has(v))) };
  // The end line read off a static is derived (offer, else headline): derive it again from the merged copy so a typed
  // headline is not followed by an end card that repeats some other text of the image.
  const extra = out.extra as Record<string, string>;
  if (!has(typed.extra.end_line)) extra.end_line = [out.offer, out.headline].find(has) as string;
  return out as Manifest["brief"]["approved_copy"];
}

/** approved_copy from the layer analysis's text blocks (by role, reading order); falls back to `base` per field. */
export function copyFromLayers(layers: LayerAnalysis, base: Manifest["brief"]["approved_copy"]): Manifest["brief"]["approved_copy"] {
  const blocks = [...layers.text_blocks].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
  const clean = (t: string) => t.replace(/\s+/g, " ").trim();
  const of = (role: string) => {
    const t = blocks.filter((b) => b.role === role).map((b) => clean(b.text)).filter(Boolean).join(" ");
    return t || undefined;
  };
  // Headline: the headline block, else the biggest non-UI type.
  const headline =
    of("headline") ??
    [...blocks].filter((b) => b.role !== "ui" && b.role !== "disclosure").sort((a, b) => (b.font_size_px ?? 0) - (a.font_size_px ?? 0))[0]?.text;
  const signoff = of("signoff");
  const extra = Object.fromEntries(Object.entries(base.extra).filter(([k]) => k !== "signoff"));
  // The template needs a value for every required copy slot; "" (never the template's placeholder copy) when the
  // static has no such text. A static with only one paragraph uses it as the subhead.
  const sub = of("subhead") ?? of("body");
  const body = of("subhead") ? of("body") : undefined;
  const offer = of("offer") ?? "";
  const h = clean(headline ?? "") || base.headline;
  return {
    ...base,
    headline: h,
    subhead: sub ?? "",
    body,
    offer,
    cta_text: of("cta") ?? base.cta_text,
    disclosure: of("disclosure") ?? base.disclosure ?? "",
    extra: { ...extra, ...(signoff ? { signoff } : {}), end_line: extra.end_line || offer || h },
  };
}

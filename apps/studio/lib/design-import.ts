/**
 * Any ad → an editable design-doc project (V2 Track B).
 *
 * - Figma frames arrive as SVG uploads. The SVG is stored privately (data/uploads/svg/<sha256>.svg, never served),
 *   parsed server-side by @ripple/design's importFigmaSvg, and only whitelisted re-serialised SVG ever reaches a
 *   renderer (sharp/librsvg: thumbnail, flattened reference, raster layers).
 * - Static images run the Static → Motion analyze + generate stages (cache hits when the same image was analysed
 *   before), then pipelines/static-to-motion's staticToDesign converts the layers. An image that already has an
 *   analysed project is converted from it with zero fal calls.
 * Imported projects are static-to-motion projects with composition.template "design", lineage.derived_via "import".
 * Relative imports only (scripts run this file with tsx).
 */
import { createHash } from "node:crypto";
import { constants as fsc, promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { applyRasterBox, importFigmaSvg, removeLayer, RIPPLE_SIZES, safeSvgDocument, SvgParseError, type CampaignDesign, type DesignFont, type SvgImportResult } from "@ripple/design";
import { CURATED_FONTS, extractPalette, NO_BRAND_PRESET_ID, type PaletteProposal } from "@ripple/core/brand";
import type { AdUnderstanding } from "@ripple/core/ad-understanding";
import { loadBrandPreset, resolveBrandFile } from "@ripple/core/node";
import { Asset, Manifest, type AspectRatio, type Brand, type ReferenceInput } from "@ripple/core/schema";
import { copyAssetFiles, staticToDesign, ToDesignError } from "@ripple/static-to-motion";
import { ApiError } from "./http";
import { INPUT_URL, cleanName, ingestUpload, getUpload, uploadRefId, uploadsDir } from "./uploads";
import { isUploadId, sniffMediaType } from "./media-types";
import { DATA_DIR, REPO_ROOT, projectDir } from "./paths";
import { baseBrief, newProject, newProjectId, PENDING_HEADLINE } from "./project-inputs";
import { createProject } from "./projects";
import { inputDef } from "./registry";
import { awaitsDesign, isDesignProject, publish, startRun, subscribe } from "./runs";
import { listManifests, loadManifest, saveManifest } from "./store";
import { editableMotion, isMotionProject, linkedMotionEdit } from "./motion-edit";
import { brandProposal, copyProposal, frameCopy, mergeAutofill, understandingProposal, type AutofillSource } from "./design-prefill";
import { understandProject } from "./understanding";

export const SVG_MAX_BYTES = 25 * 1024 * 1024;
/** Embedded images / rendered rasters: per-file cap. */
const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

const now = () => new Date().toISOString();
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------
// Assets + fonts

/** A local design asset (file already written under the project dir). */
export function localAsset(o: { id: string; role: string; kind: Asset["kind"]; local_path: string; input: Record<string, unknown>; media?: Asset["media"] }): Asset {
  return Asset.parse({
    id: o.id, kind: o.kind, role: o.role, endpoint_id: "local:design-import", input: o.input,
    input_hash: sha256(JSON.stringify({ id: o.id, ...o.input })), references: [], depends_on: [], output_url: null,
    local_path: o.local_path, media: o.media, status: "succeeded", created_at: now(), cache_hit: false, invalidated: false,
  });
}

async function writeInto(projectId: string, rel: string, data: Buffer): Promise<void> {
  const abs = path.join(projectDir(projectId), rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
}

const FAMILY_OK = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;

/**
 * The family a design layer uses for one of the brand's faces (`brand.fonts.heading` / `.body`): the face itself when
 * its file is attached or the renderer bundles it (CURATED_FONTS), else the attached fallback (Inter).
 */
export function brandFontFamily(face: string, fonts: { fontAssets: { family: string }[]; fallback: string }): string {
  const f = face.trim();
  if (fonts.fontAssets.some((a) => a.family.toLowerCase() === f.toLowerCase())) return fonts.fontAssets.find((a) => a.family.toLowerCase() === f.toLowerCase())!.family;
  const curated = (CURATED_FONTS as readonly string[]).find((c) => c.toLowerCase() === f.toLowerCase());
  return curated && FAMILY_OK.test(curated) ? curated : fonts.fallback;
}

/**
 * Font declarations for a design that uses `uses` (family → weights): one @font-face per weight for attached files
 * (variable files serve every weight), a system declaration for renderer-bundled families.
 */
export function designFonts(uses: Map<string, Set<number>>, fontAssets: { family: string; revisionId: string }[]): DesignFont[] {
  const out: DesignFont[] = [];
  for (const [family, weights] of uses) {
    const a = fontAssets.find((x) => x.family === family);
    if (a) for (const w of [...weights].sort((x, y) => x - y)) out.push({ family, revisionId: a.revisionId, weight: w });
    else out.push({ family, system: true });
  }
  return out.slice(0, 16);
}

/**
 * Font files for a design project: the kit's Inter (variable woff2, every weight) and the brand's uploaded font
 * when it has one. `fallback` is the family unknown fonts map to (the brand heading font when it is attached).
 */
export async function attachFonts(projectId: string, brand: Brand): Promise<{ assets: Asset[]; fontAssets: { family: string; revisionId: string }[]; fallback: string }> {
  const assets: Asset[] = [];
  const fontAssets: { family: string; revisionId: string }[] = [];
  const add = async (id: string, family: string, src: string) => {
    const ext = path.extname(src).slice(1).toLowerCase();
    if (!["woff2", "woff", "ttf", "otf"].includes(ext)) return;
    const rel = `assets/fonts/${id}.${ext}`;
    await fs.mkdir(path.join(projectDir(projectId), "assets/fonts"), { recursive: true });
    await fs.copyFile(src, path.join(projectDir(projectId), rel), fsc.COPYFILE_FICLONE);
    assets.push(localAsset({ id, role: "design_font", kind: "text", local_path: rel, input: { family, source: path.basename(src) } }));
    fontAssets.push({ family, revisionId: id });
  };
  let fallback = "Inter";
  if (brand.fonts.file && FAMILY_OK.test(brand.fonts.heading) && brand.fonts.heading.toLowerCase() !== "inter") {
    try {
      await add("font-brand", brand.fonts.heading, resolveBrandFile(brand.fonts.file, { dataDir: DATA_DIR }));
      fallback = brand.fonts.heading;
    } catch {
      /* missing brand font file: Inter covers it */
    }
  }
  await add("font-inter", "Inter", path.join(REPO_ROOT, "packages/compositions/brand/fonts/inter-latin-wght-normal.woff2"));
  return { assets, fontAssets, fallback };
}

// ---------------------------------------------------------------------------
// SVG uploads (private: never served)

export interface SvgUploadMeta {
  id: string;
  kind: "figma_svg";
  /** <sha256>.svg under data/uploads/svg/ (not reachable through /api/uploads). */
  file: string;
  /** <sha256>.thumb.jpg in the upload library (served): a render of the sanitised SVG. */
  thumb: string;
  bytes: number;
  width: number;
  height: number;
  aspect: string;
  layers: number;
  warnings: string[];
  original_name: string;
  uploaded_at: string;
  last_used_at: string;
}

export const svgDir = () => path.join(uploadsDir(), "svg");
const svgMetaPath = (id: string) => path.join(svgDir(), `${id}.json`);

/** Looks like an SVG document: optional BOM, XML declaration, comments and an svg DOCTYPE, then <svg. */
export function sniffSvg(head: string): boolean {
  const s = head.replace(/^﻿/, "");
  return /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>[]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(s);
}

/** Stream an SVG upload with a hard byte cap, sniff it, parse it (import dry run), store it + a thumbnail. */
export async function ingestSvg(body: ReadableStream<Uint8Array> | null, o: { declaredBytes?: number; name?: string | null }): Promise<SvgUploadMeta> {
  if (!body) throw new ApiError(400, "empty_file", "No file was sent.");
  if (o.declaredBytes && o.declaredBytes > SVG_MAX_BYTES) throw new ApiError(413, "too_large", `That SVG is over the ${SVG_MAX_BYTES / 1024 / 1024} MB limit.`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      bytes += value.length;
      if (bytes > SVG_MAX_BYTES) throw new ApiError(413, "too_large", `That SVG is over the ${SVG_MAX_BYTES / 1024 / 1024} MB limit.`);
      if (chunks.length === 0 && !sniffSvg(new TextDecoder().decode(value.subarray(0, 4096))) && value.length >= 64)
        throw new ApiError(415, "unsupported_type", "That file isn't an SVG. Export the Figma frame as SVG.");
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  const buf = Buffer.concat(chunks);
  if (!bytes) throw new ApiError(400, "empty_file", "That file is empty.");
  const text = buf.toString("utf8");
  if (!sniffSvg(text.slice(0, 4096))) throw new ApiError(415, "unsupported_type", "That file isn't an SVG. Export the Figma frame as SVG.");
  let dry: SvgImportResult;
  try {
    dry = importFigmaSvg(text);
  } catch (e) {
    throw new ApiError(422, "unreadable", e instanceof SvgParseError ? e.message : `Couldn't read that SVG: ${(e as Error).message}`);
  }
  const id = sha256(buf);
  await fs.mkdir(svgDir(), { recursive: true });
  const existing = await getSvgUpload(id);
  if (existing) {
    const touched = { ...existing, last_used_at: now() };
    await fs.writeFile(svgMetaPath(id), JSON.stringify(touched, null, 2));
    return touched;
  }
  const file = `${id}.svg`;
  await fs.writeFile(path.join(svgDir(), file), buf, { mode: 0o444 });
  const thumb = `${id}.thumb.jpg`;
  const tw = 320;
  const th = Math.max(1, Math.round((tw * dry.height) / dry.width));
  await sharp(Buffer.from(safeSvgDocument(text, { width: tw, height: th })), { limitInputPixels: 50e6 }).flatten({ background: "#ffffff" }).jpeg({ quality: 80 }).toFile(path.join(uploadsDir(), thumb));
  const meta: SvgUploadMeta = {
    id, kind: "figma_svg", file, thumb, bytes, width: dry.width, height: dry.height, aspect: dry.aspect, layers: dry.design.layers.length,
    warnings: dry.warnings, original_name: cleanName(o.name), uploaded_at: now(), last_used_at: now(),
  };
  await fs.writeFile(svgMetaPath(id), JSON.stringify(meta, null, 2));
  return meta;
}

export async function getSvgUpload(id: string): Promise<SvgUploadMeta | null> {
  if (!isUploadId(id)) return null;
  try {
    const m = JSON.parse(await fs.readFile(svgMetaPath(id), "utf8")) as SvgUploadMeta;
    await fs.access(path.join(svgDir(), m.file));
    return m;
  } catch {
    return null;
  }
}

/** Render one raster job (full frame, 2× up to 3240 px), trim to its alpha box. null = nothing visible. */
export async function rasterizeSvg(svg: string, frame: { width: number; height: number }): Promise<{ png: Buffer; box: { x: number; y: number; w: number; h: number }; width: number; height: number } | null> {
  const scale = Math.min(2, 3240 / Math.max(frame.width, frame.height));
  const { data, info } = await sharp(Buffer.from(svg), { density: 72 * scale, limitInputPixels: 60e6 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (data[(y * w + x) * c + 3]! > 3) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  if (x1 < 0) return null;
  const width = x1 - x0 + 1, height = y1 - y0 + 1;
  const png = await sharp(data, { raw: { width: w, height: h, channels: c } }).extract({ left: x0, top: y0, width, height }).png().toBuffer();
  return { png, box: { x: (x0 / w) * 100, y: (y0 / h) * 100, w: (width / w) * 100, h: (height / h) * 100 }, width, height };
}

/** Write embedded images + rendered rasters of an import into the project; returns assets and the final design. */
export async function materializeSvgMedia(projectId: string, r: SvgImportResult, source: string): Promise<{ design: CampaignDesign; assets: Asset[]; warnings: string[] }> {
  let design = r.design;
  const assets: Asset[] = [];
  const warnings: string[] = [];
  for (const m of r.media) {
    const buf = Buffer.from(m.base64, "base64");
    const t = sniffMediaType(buf.subarray(0, 32));
    if (!t || t.kind !== "image" || buf.length > MEDIA_MAX_BYTES) {
      warnings.push(`Embedded image for ${m.layerId} isn't a readable PNG/JPG/WebP; skipped`);
      design = removeLayer(design, m.layerId);
      continue;
    }
    const meta = await sharp(buf, { limitInputPixels: 60e6 }).metadata().catch(() => null);
    if (!meta?.width || !meta.height) {
      warnings.push(`Embedded image for ${m.layerId} couldn't be decoded; skipped`);
      design = removeLayer(design, m.layerId);
      continue;
    }
    const rel = `assets/design/${m.revisionId}.${t.ext}`;
    await writeInto(projectId, rel, buf);
    assets.push(localAsset({ id: m.revisionId, role: "design_layer", kind: "image", local_path: rel, input: { source, layer: m.layerId, via: "embedded" }, media: { width: meta.width, height: meta.height, content_type: t.mime } }));
  }
  for (const job of r.rasters) {
    const out = await rasterizeSvg(job.svg, { width: r.width, height: r.height }).catch((e: Error) => {
      warnings.push(`Couldn't rasterise ${job.layerId}: ${e.message}`);
      return null;
    });
    if (!out) {
      design = removeLayer(design, job.layerId);
      continue;
    }
    const rel = `assets/design/${job.revisionId}.png`;
    await writeInto(projectId, rel, out.png);
    assets.push(localAsset({ id: job.revisionId, role: "design_layer", kind: "image", local_path: rel, input: { source, layer: job.layerId, via: "raster" }, media: { width: out.width, height: out.height, content_type: "image/png" } }));
    design = applyRasterBox(design, job.layerId, out.box);
  }
  return { design, assets, warnings };
}

/**
 * Every design project carries every Ripple size (9:16, 4:5, 1:1): the master keeps its own frame and the other
 * sizes are auto-laid-out from it (packages/design reflow.ts), each editable on its own afterwards.
 */
export function allSizes(own: readonly AspectRatio[] = []): AspectRatio[] {
  const order = ["9:16", "4:5", "1:1", "16:9"];
  return [...new Set<AspectRatio>([...(RIPPLE_SIZES as readonly AspectRatio[]), ...own])].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

/** Dominant colours of a rendered frame (96 px downscale), for the brand prefill. */
async function framePalette(png: Buffer): Promise<PaletteProposal | null> {
  try {
    const { data } = await sharp(png).resize(96, 96, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return extractPalette(new Uint8Array(data.buffer, data.byteOffset, data.length), { channels: 4 });
  } catch {
    return null;
  }
}

const enriching = new Map<string, Promise<void>>();

/**
 * Second prefill pass (background, after the project exists): the ad understanding (vision LLM via
 * lib/understanding, cached; the mock backend reads the text only) fills product, audience, goal, offer and
 * claims / proof points, and a "No brand" project's brand name and tone. Untouched fields only.
 */
export async function enrichFromUnderstanding(
  projectId: string,
  source: AutofillSource,
  deps: { understand?: (m: Manifest) => Promise<{ understanding: AdUnderstanding; model?: string }> } = {},
): Promise<Manifest | null> {
  const understand = deps.understand ?? (async (m: Manifest) => {
    const r = await understandProject(m);
    return { understanding: r.understanding, model: `${r.model.endpoint_id} ${r.model.model}` };
  });
  const m0 = await loadManifest(projectId);
  if (!m0?.design) return null;
  let u: { understanding: AdUnderstanding; model?: string };
  try {
    u = await understand(m0);
  } catch (e) {
    const m = await loadManifest(projectId);
    if (!m?.autofill) return m;
    const saved = await saveManifest({ ...m, autofill: { ...m.autofill, status: "failed", error: (e as Error).message.slice(0, 300) } });
    publish(projectId, { event: "manifest", data: saved });
    return saved;
  }
  // Re-read: the user may have typed while the model was reading.
  const m = await loadManifest(projectId);
  if (!m?.design) return null;
  const copy = frameCopy(m.design);
  const brand = brandProposal({ brand: m.brand, design: m.design, palette: null, understanding: u.understanding, copy });
  const proposed = {
    ...understandingProposal(u.understanding, copy, source),
    ...(brand["brand.name"] ? { "brand.name": brand["brand.name"] } : {}),
    ...(brand["brand.tone"] ? { "brand.tone": brand["brand.tone"] } : {}),
  };
  const merged = mergeAutofill(m, proposed, { source, status: "done", model: u.model });
  const saved = await saveManifest(Manifest.parse({ ...m, brief: merged.brief, brand: merged.brand, autofill: merged.autofill, updated_at: now() }));
  publish(projectId, { event: "manifest", data: saved });
  return saved;
}

/** Fire-and-forget enrichment (one at a time per project; errors are recorded on the manifest). */
export function startEnrichment(projectId: string, source: AutofillSource): Promise<void> {
  const prev = enriching.get(projectId) ?? Promise.resolve();
  const next = prev.then(() => enrichFromUnderstanding(projectId, source)).then(() => {}, (e) => console.error(`[prefill ${projectId}]`, e));
  enriching.set(projectId, next);
  return next;
}

const DESIGN_STAGES = {
  analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" },
  render: { status: "idle" }, review: { status: "idle" },
} as const;

/** Write an import report next to the manifest (warnings / how layers were mapped). */
async function writeReport(projectId: string, report: Record<string, unknown>) {
  await fs.writeFile(path.join(projectDir(projectId), "import.json"), JSON.stringify({ at: now(), ...report }, null, 2));
}

export interface ImportResult {
  manifest: Manifest;
  warnings: string[];
  /** "ready": the design doc exists. "analyzing": a static's analyze + generate run is converting it. */
  status: "ready" | "analyzing";
  mapped?: SvgImportResult["mapped"];
}

async function brandFor(id: string | undefined, fallback: string): Promise<Brand> {
  const p = await loadBrandPreset(id ?? fallback, DATA_DIR);
  if (!p) throw new ApiError(404, "brand_not_found", `brand ${id} not found`);
  return p.brand;
}

/** Figma SVG upload → a new design project. */
export async function importSvgProject(o: { upload_sha: string; name?: string; brand_id?: string; skipEnrichment?: boolean }): Promise<ImportResult> {
  const meta = await getSvgUpload(o.upload_sha);
  if (!meta) throw new ApiError(404, "upload_not_found", "That SVG is no longer in the upload library. Upload it again.");
  const text = await fs.readFile(path.join(svgDir(), meta.file), "utf8");
  const name = (o.name?.trim() || meta.original_name.replace(/\.svg$/i, "") || "Figma frame").slice(0, 120);
  const brand = await brandFor(o.brand_id, NO_BRAND_PRESET_ID);
  const id = newProjectId("static-to-motion", name);
  try {
    await fs.mkdir(projectDir(id), { recursive: true });
    const fonts = await attachFonts(id, brand);
    const r = importFigmaSvg(text, { fontAssets: fonts.fontAssets, fallbackFont: fonts.fallback, assetPrefix: "figma", mechanism: `Imported Figma frame: ${name}`.slice(0, 200) });
    // The flattened frame becomes the project's reference static (thumbnail, and STM can still animate it).
    const { ref, png } = await flattenedReference(text, r, name);
    const brief = baseBrief("static-to-motion", name, brand);
    brief.approved_copy = { ...brief.approved_copy, headline: PENDING_HEADLINE }; // the frame's headline layer fills it
    brief.references = [ref];
    // Every size from the start: the frame's own aspect is the master, the others are auto-laid-out from it.
    const created = await createProject({ name, workflow: "static-to-motion", brief, brand, params: { source_reference_id: ref.id, treatment: "subtle" }, aspect_ratios: allSizes() }, { id });
    const media = await materializeSvgMedia(id, r, o.upload_sha);
    const warnings = [...r.warnings, ...media.warnings];
    // Prefill, first pass (instant): copy from the text layer roles, brand colours / font from the frame. The ad
    // understanding (product, audience, goal, claims) follows in the background (startEnrichment).
    const copy = frameCopy(media.design);
    const proposed = { ...copyProposal(copy), ...brandProposal({ brand, design: media.design, palette: await framePalette(png), copy }) };
    const pre = mergeAutofill({ brief: created.brief, brand: created.brand }, proposed, { source: "figma", baseline: created, status: "pending" });
    const manifest = await saveManifest(Manifest.parse({
      ...created, brief: pre.brief, brand: pre.brand, autofill: pre.autofill,
      assets: [...fonts.assets, ...media.assets], design: media.design,
      composition: { ...created.composition, template: "design" }, ad_id: id,
      lineage: { derived_via: "import", source: o.upload_sha, created_at: now() }, stages: DESIGN_STAGES, updated_at: now(),
    }));
    await writeReport(id, { kind: "figma_svg", source: o.upload_sha, warnings, mapped: r.mapped, autofill: pre.autofill.filled });
    if (!o.skipEnrichment) void startEnrichment(id, "figma");
    return { manifest, warnings, status: "ready", mapped: r.mapped };
  } catch (e) {
    if (!(await loadManifest(id).catch(() => null))) await fs.rm(projectDir(id), { recursive: true, force: true });
    throw e;
  }
}

/** Render the sanitised frame to a PNG and add it to the upload library (content-addressed) as a static reference. */
async function flattenedReference(text: string, r: SvgImportResult, name: string): Promise<{ ref: ReferenceInput; png: Buffer }> {
  const png = await sharp(Buffer.from(safeSvgDocument(text, { width: r.width, height: r.height })), { limitInputPixels: 80e6 }).flatten({ background: r.design.background.color.startsWith("#") ? r.design.background.color : "#ffffff" }).png().toBuffer();
  const def = inputDef("static-to-motion", "source")!;
  const meta = await ingestUpload(new Blob([new Uint8Array(png)]).stream(), { limits: def, declaredBytes: png.length, name: `${name}.png` });
  return { ref: { id: uploadRefId(meta.id), url: `inputs/${meta.file}`, role: def.referenceRole, description: `${name} (Figma frame)` }, png };
}

// ---------------------------------------------------------------------------
// Static images

/** Analysed statics already carry the copy they read: only fill fields that are still empty. */
function emptyOnly(brief: Manifest["brief"], proposed: Record<string, unknown>): Record<string, unknown> {
  const c = brief.approved_copy as Record<string, unknown>;
  return Object.fromEntries(Object.entries(proposed).filter(([k]) => {
    if (!k.startsWith("brief.approved_copy.")) return false;
    const v = c[k.slice("brief.approved_copy.".length)];
    return v === undefined || v === "";
  }));
}

/** Design project as a sibling of an analysed + generated STM project (no fal calls). */
export async function designFromStaticProject(
  source: Manifest,
  o: { id?: string; name?: string; adId?: string; lineageSource?: string; brand?: Brand; params?: Record<string, unknown>; enrich?: boolean; noParent?: boolean } = {},
): Promise<{ manifest: Manifest; warnings: string[] }> {
  const id = o.id ?? newProjectId("static-to-motion", `${source.name} design`);
  const name = o.name ?? `${source.name} (design)`;
  const brand = o.brand ?? source.brand;
  try {
    await fs.mkdir(projectDir(id), { recursive: true });
    const fonts = await attachFonts(id, brand);
    const res = await staticToDesign(source, { projectDir: projectDir(source.id), fontAssets: fonts.fontAssets, fontFamily: brandFontFamily(brand.fonts.heading, fonts) });
    const used = source.assets.filter((a) => res.assetIds.includes(a.id));
    const copied = await copyAssetFiles(projectDir(source.id), projectDir(id), used);
    const ref = source.brief.references.find((r) => r.id === (source.params as { source_reference_id?: string }).source_reference_id);
    const created = await createProject({ name, workflow: "static-to-motion", brief: source.brief, brand, params: { ...source.params, ...o.params }, aspect_ratios: allSizes(res.aspects) }, { id });
    // Prefill (instant pass): copy fields the analyze left empty, from the converted layers' roles.
    const pre = mergeAutofill({ brief: created.brief, brand: created.brand }, emptyOnly(created.brief, copyProposal(frameCopy(res.design))), { source: "static", baseline: created, status: "pending" });
    const manifest = await saveManifest(Manifest.parse({
      ...created, brief: pre.brief, brand: pre.brand, autofill: pre.autofill,
      assets: [...fonts.assets, ...copied], design: res.design, composition: { ...created.composition, template: "design" },
      ad_id: o.adId ?? id,
      lineage: { ...(o.noParent ? {} : { parent_project_id: source.id }), derived_via: "import", source: o.lineageSource ?? ref?.media?.sha256 ?? source.id, created_at: now() },
      stages: DESIGN_STAGES, updated_at: now(),
    }));
    await writeReport(id, { kind: "static_image", source_project: source.id, warnings: res.warnings });
    if (o.enrich !== false) void startEnrichment(id, "static");
    return { manifest, warnings: res.warnings };
  } catch (e) {
    if (!(await loadManifest(id).catch(() => null))) await fs.rm(projectDir(id), { recursive: true, force: true });
    throw e;
  }
}

/** In-place conversion of an STM project whose analyze + generate just finished. */
export async function convertInPlace(projectId: string): Promise<Manifest> {
  const m = await loadManifest(projectId);
  if (!m) throw new ApiError(404, "not_found", `project ${projectId} not found`);
  if (isDesignProject(m)) return m;
  const fonts = await attachFonts(projectId, m.brand);
  const res = await staticToDesign(m, { projectDir: projectDir(projectId), fontAssets: fonts.fontAssets, fontFamily: brandFontFamily(m.brand.fonts.heading, fonts) });
  const assets = [...m.assets.filter((a) => !fonts.assets.some((f) => f.id === a.id)), ...fonts.assets];
  const next = await saveManifest(Manifest.parse({
    ...m, assets, design: res.design, aspect_ratios: allSizes(res.aspects), composition: { ...m.composition, template: "design" },
    stages: { ...m.stages, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } }, updated_at: now(),
  }));
  await writeReport(projectId, { kind: "static_image", warnings: res.warnings });
  return next;
}

/** Projects analysed from this exact image (reference sha256) that have a plate: newest first. */
export async function analysedFor(sha: string): Promise<Manifest | undefined> {
  const all = await listManifests();
  return all
    .filter((m) => m.workflow === "static-to-motion" && m.composition.template !== "design")
    .filter((m) => m.brief.references.some((r) => r.media?.sha256 === sha))
    .filter((m) => m.analysis && m.assets.some((a) => a.role === "background_plate" && a.status === "succeeded" && !a.invalidated))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
}

/**
 * Static image upload → design project. Already analysed: a converted sibling right away (no fal calls).
 * Otherwise a new STM project runs analyze + generate (fal; cache hits for anything seen before) and is converted
 * in place when they finish; `status: "analyzing"` until then.
 */
export async function importStaticImage(o: { upload_sha: string; name?: string; brand_id?: string }, run: (projectId: string) => Promise<void>): Promise<ImportResult> {
  if (!isUploadId(o.upload_sha)) throw new ApiError(400, "invalid_input", "upload_sha must be a sha256");
  const up = await getUpload(o.upload_sha);
  if (!up || up.kind !== "image") throw new ApiError(404, "upload_not_found", "That image is no longer in the upload library. Upload it again.");
  const done = await analysedFor(o.upload_sha);
  if (done) {
    const id = newProjectId("static-to-motion", o.name?.trim() || done.name);
    const { manifest, warnings } = await designFromStaticProject(done, { id, name: o.name?.trim() || `${done.name} (design)`, lineageSource: o.upload_sha });
    return { manifest, warnings, status: "ready" };
  }
  const m = await newProject({ workflow: "static-to-motion", inputs: { source: { upload: o.upload_sha } }, name: o.name, brand_id: o.brand_id ?? NO_BRAND_PRESET_ID });
  const manifest = await saveManifest({ ...m, ad_id: m.id, lineage: { derived_via: "import", source: o.upload_sha, created_at: now() } });
  await writeReport(m.id, { kind: "static_image", source: o.upload_sha, status: "analyzing" });
  void run(m.id);
  return { manifest, warnings: [], status: "analyzing" };
}

/** Background job for a fresh static: analyze, then generate (each a normal studio run with live progress), then convert. */
export async function analyzeGenerateConvert(projectId: string): Promise<void> {
  const once = (stage: "analyze" | "generate") =>
    new Promise<void>((resolve, reject) => {
      const off = subscribe(projectId, (msg) => {
        if (msg.event !== "done") return;
        off();
        if (msg.data.status === "succeeded") resolve();
        else reject(new Error(msg.data.error ?? `${stage} ${msg.data.status}`));
      });
      startRun(projectId, { type: "run", stage }).catch((e) => {
        off();
        reject(e);
      });
    });
  try {
    await once("analyze");
    // The generate run converts the project in place when it finishes (lib/runs.ts awaitsDesign); this is the backstop.
    await once("generate");
    const m = await loadManifest(projectId);
    if (m && !isDesignProject(m)) publish(projectId, { event: "manifest", data: await convertInPlace(projectId) });
  } catch (e) {
    await writeReport(projectId, { kind: "static_image", status: "failed", error: (e as Error).message }).catch(() => {});
    console.error(`[import ${projectId}]`, e);
  }
}

// ---------------------------------------------------------------------------
// "Make editable" (Static → Motion projects made before every upload became a design master)

export interface MakeEditableResult {
  /** The design project to open: the project itself (converted in place) or its linked design master. */
  manifest: Manifest;
  /** false: it was already editable (or a linked master already existed). */
  created: boolean;
  /** "analyzing": the linked master is reading the layers off the static first (Analyze + Generate, then converted). */
  status: "ready" | "analyzing";
  warnings: string[];
}

/** The linked master made from this project, if any (ready or still analysing; newest first). */
async function linkedMaster(id: string): Promise<Manifest | undefined> {
  return (await listManifests())
    .filter((x) => x.lineage?.parent_project_id === id && x.lineage.derived_via === "import" && (isDesignProject(x) || awaitsDesign(x)))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
}

/** The driving static of a Static → Motion project as a New project input (library upload, else a sample fixture). */
async function sourceInput(m: Manifest): Promise<{ upload: string } | { fixture: string } | null> {
  const refId = (m.params as { source_reference_id?: string }).source_reference_id;
  const ref = m.brief.references.find((r) => r.id === refId);
  if (!ref) return null;
  const sha = ref.media?.sha256 ?? INPUT_URL.exec(ref.url)?.[1];
  if (sha && (await getUpload(sha))) return { upload: sha };
  if (inputDef("static-to-motion", "source")?.fixtures?.some((f) => f.id === ref.id)) return { fixture: ref.id };
  return null;
}

/**
 * A linked master that reads its layers off the same static: a new Static → Motion project (lineage import, parent =
 * this project, same brand / aspects / ad) whose Analyze + Generate run converts it to a design doc when it finishes.
 */
async function analysingMaster(m: Manifest, run: (projectId: string) => Promise<void>): Promise<Manifest> {
  const src = await sourceInput(m);
  if (!src) throw new ApiError(409, "no_source", "This project's static is no longer in the upload library. Start a new project from the image to edit it.");
  const created = await newProject({ workflow: "static-to-motion", inputs: { source: src }, name: `${m.name} (editable)`.slice(0, 120), aspect_ratios: allSizes(m.aspect_ratios), params: { treatment: (m.params as { treatment?: string }).treatment ?? "subtle" } });
  const manifest = await saveManifest({
    ...created, brand: m.brand, ad_id: m.ad_id ?? m.id,
    lineage: { parent_project_id: m.id, derived_via: "import", source: "upload" in src ? src.upload : src.fixture, created_at: now() },
  });
  await writeReport(manifest.id, { kind: "static_image", source_project: m.id, status: "analyzing" });
  void run(manifest.id);
  return manifest;
}

/**
 * One click from a Static → Motion project without a design doc → an editable one (zero fal calls).
 * - A composed motion (treatment) project gets an editable copy OF THAT MOTION ("Edit this motion", lib/motion-edit.ts).
 * - A static upload still waiting for its layers (awaitsDesign) is converted in place.
 * - Any other analysed project (V1 uploads, motion children made before V2) gets a linked design master
 *   (lineage parent = it, derived_via "import", same ad_id), so its own renders and assets stay exactly as they are.
 * Idempotent: an existing linked master is returned instead of a second copy.
 */
export async function makeEditable(projectId: string, run: (projectId: string) => Promise<void> = analyzeGenerateConvert): Promise<MakeEditableResult> {
  const m = await loadManifest(projectId);
  if (!m) throw new ApiError(404, "not_found", `project ${projectId} not found`);
  if (isDesignProject(m)) return { manifest: m, created: false, status: "ready", warnings: [] };
  if (m.workflow !== "static-to-motion") throw new ApiError(409, "not_static", "Only Static → Motion projects can be opened as editable layers.");
  if (awaitsDesign(m)) {
    try {
      const next = await convertInPlace(projectId);
      publish(projectId, { event: "manifest", data: next });
      return { manifest: next, created: true, status: "ready", warnings: [] };
    } catch (e) {
      if (e instanceof ToDesignError) throw new ApiError(409, "not_analysed", "Press Generate: the layers are read off your static first, then it turns editable.");
      throw e;
    }
  }
  // A rendered motion (treatment) project: the editable copy is OF THAT MOTION (its layers, timing, end card), not a
  // still master read off the static. Checked before linkedMaster, which may hold an older still master.
  if (isMotionProject(m)) {
    const made = await linkedMotionEdit(projectId);
    if (made) return { manifest: made, created: false, status: "ready", warnings: [] };
    const res = await editableMotion(m);
    return { manifest: res.manifest, created: true, status: "ready", warnings: res.warnings };
  }
  const existing = await linkedMaster(projectId);
  if (existing) return { manifest: existing, created: false, status: isDesignProject(existing) ? "ready" : "analyzing", warnings: [] };
  try {
    const res = await designFromStaticProject(m, { adId: m.ad_id ?? m.id, name: `${m.name} (editable)` });
    return { manifest: res.manifest, created: true, status: "ready", warnings: res.warnings };
  } catch (e) {
    // No usable layers on this project (never analysed, or mock-run): read them off the same static in a new master.
    if (!(e instanceof ToDesignError)) throw e;
    return { manifest: await analysingMaster(m, run), created: true, status: "analyzing", warnings: [] };
  }
}

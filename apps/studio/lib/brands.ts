/**
 * Brand presets for the studio: list / create / update user presets (data/config/brands/<id>/), ingest logo and font
 * files, and propose a palette from a logo or the project's reference static. Built-ins (Rippling, No brand) are
 * read-only. Brand changes on a project re-run compose + render only (never paid generation).
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { NO_BRAND_PRESET_ID, RIPPLING_PRESET_ID, extractPalette, inverseSvg, isBrandId, sanitizeSvg, SvgError, type PaletteProposal } from "@ripple/core/brand";
import { Brand, BrandObject } from "@ripple/core/schema";
import { listBrandPresets, loadBrandPreset, newBrandId, resolveBrandFile, saveBrandPreset, writeBrandFile, type BrandPreset } from "@ripple/core/node";
import { ApiError } from "./http";
import { sniffMediaType } from "./media-types";
import { DATA_DIR, REPO_ROOT, projectDir } from "./paths";
import { getProjectOr404 } from "./projects";

export const BRAND_FILE_MAX_BYTES = 5 * 1024 * 1024;
const LOGO_MAX_SIDE = 4096;

export const listBrands = () => listBrandPresets(DATA_DIR);

export async function getBrand(id: string): Promise<BrandPreset> {
  const p = await loadBrandPreset(id, DATA_DIR);
  if (!p) throw new ApiError(404, "not_found", `brand ${id} not found`);
  return p;
}

const CreateBrandBody = z.object({
  name: z.string().trim().min(1).max(60),
  /** Start from this brand (e.g. the project's current one); its user files are copied into the new preset. */
  from: BrandObject.partial().optional(),
});

/** New user preset. Files referenced from another user preset are copied in, so presets never share files. */
export async function createBrand(raw: unknown): Promise<BrandPreset> {
  const body = CreateBrandBody.parse(raw);
  const id = await newBrandId(body.name, DATA_DIR);
  const base = Brand.parse({ ...(await getBrand(NO_BRAND_PRESET_ID)).brand, ...(body.from ?? {}), name: body.name, preset_id: id });
  return saveBrandPreset(id, await adoptFiles(id, base), DATA_DIR);
}

export async function updateBrand(id: string, raw: unknown): Promise<BrandPreset> {
  if (id === RIPPLING_PRESET_ID || id === NO_BRAND_PRESET_ID) throw new ApiError(403, "builtin_brand", "Built-in brands can't be changed. Save your edits as a new brand.");
  await getBrand(id);
  const b = Brand.parse({ ...(raw as object), preset_id: id });
  return saveBrandPreset(id, await adoptFiles(id, b), DATA_DIR);
}

/** Copy any brands/<other>/<file> into brands/<id>/ and point the brand at the copies. Kit files stay as they are. */
async function adoptFiles(id: string, b: Brand): Promise<Brand> {
  const adopt = async (rel: string | undefined): Promise<string | undefined> => {
    if (!rel || !rel.startsWith("brands/") || rel.startsWith(`brands/${id}/`)) return rel;
    const data = await fs.readFile(resolveBrandFile(rel, { dataDir: DATA_DIR }));
    return writeBrandFile(id, path.basename(rel), data, DATA_DIR);
  };
  return { ...b, logo_asset: await adopt(b.logo_asset), logo_asset_inverse: await adopt(b.logo_asset_inverse), fonts: { ...b.fonts, file: await adopt(b.fonts.file) } };
}

// ---------------------------------------------------------------------------
// File ingest
// ---------------------------------------------------------------------------

export type BrandFileKind = "logo" | "logo_inverse" | "font";

/** Content-addressed file names (logo-<sha10>.png): a project's brand snapshot keeps pointing at the bytes it had. */
const named = (base: string, data: Uint8Array | string, ext: string) => `${base}-${createHash("sha256").update(data).digest("hex").slice(0, 10)}.${ext}`;

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Buffer> {
  if (!body) throw new ApiError(400, "empty_file", "No file was sent.");
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new ApiError(413, "too_large", `That file is over ${Math.round(max / 1024 / 1024)} MB.`);
    }
    chunks.push(value);
  }
  if (!n) throw new ApiError(400, "empty_file", "That file is empty.");
  return Buffer.concat(chunks);
}

type Sniffed = { kind: "png" | "webp" | "svg" } | { kind: "font"; ext: "woff2" | "woff" | "ttf" | "otf" } | null;

export function sniffBrandFile(buf: Uint8Array): Sniffed {
  const t = sniffMediaType(buf.subarray(0, 32));
  if (t?.id === "png" || t?.id === "webp") return { kind: t.id };
  const a = String.fromCharCode(...buf.subarray(0, 4));
  if (a === "wOF2") return { kind: "font", ext: "woff2" };
  if (a === "wOFF") return { kind: "font", ext: "woff" };
  if (a === "OTTO") return { kind: "font", ext: "otf" };
  if ((buf[0] === 0 && buf[1] === 1 && buf[2] === 0 && buf[3] === 0) || a === "true") return { kind: "font", ext: "ttf" };
  const head = Buffer.from(buf.subarray(0, 2048)).toString("utf8").replace(/^﻿/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return { kind: "svg" };
  return null;
}

/** White version of a raster logo: same alpha, every pixel white. */
export async function whiteRaster(png: Buffer): Promise<Buffer> {
  const img = sharp(png).ensureAlpha();
  const { width, height } = await img.metadata();
  const alpha = await img.extractChannel("alpha").toBuffer();
  return sharp({ create: { width: width!, height: height!, channels: 3, background: { r: 255, g: 255, b: 255 } } }).joinChannel(alpha).png().toBuffer();
}

/**
 * Store an uploaded logo / inverse logo / font in user preset `id` and return the updated preset. A new primary logo
 * also regenerates the inverse (white, same alpha), unless `keepInverse`. PNG / WebP / SVG logos (SVG sanitised:
 * scripts, handlers and external references stripped); WOFF2 / WOFF / TTF / OTF fonts.
 */
export async function ingestBrandFile(id: string, kind: BrandFileKind, body: ReadableStream<Uint8Array> | null, opts: { fontName?: string } = {}): Promise<BrandPreset> {
  if (!isBrandId(id) || id === RIPPLING_PRESET_ID || id === NO_BRAND_PRESET_ID) throw new ApiError(403, "builtin_brand", "Create a brand first: built-in brands can't take uploads.");
  const preset = await getBrand(id);
  const buf = await readCapped(body, BRAND_FILE_MAX_BYTES);
  const sn = sniffBrandFile(buf);
  let b = preset.brand;
  if (kind === "font") {
    if (sn?.kind !== "font") throw new ApiError(415, "unsupported_type", "Use a WOFF2, WOFF, TTF or OTF font file.");
    const file = await writeBrandFile(id, named("font", buf, sn.ext), buf, DATA_DIR);
    const name = (opts.fontName ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40) || `${b.name} font`;
    b = { ...b, fonts: { heading: name, body: name, file } };
  } else {
    if (!sn || sn.kind === "font") throw new ApiError(415, "unsupported_type", "Use a PNG, WebP or SVG logo.");
    const base = kind === "logo" ? "logo" : "logo-inverse";
    let stored: string;
    let inverse: string | undefined;
    if (sn.kind === "svg") {
      let svg: string;
      try {
        svg = sanitizeSvg(buf.toString("utf8"));
      } catch (e) {
        throw new ApiError(415, "unsupported_type", e instanceof SvgError ? e.message : "That SVG couldn't be read.");
      }
      // Must render: rasterising proves it is a sound image (and checks its size).
      const meta = await sharp(Buffer.from(svg)).metadata().catch(() => undefined);
      if (!meta?.width || !meta.height) throw new ApiError(422, "unreadable", "That SVG couldn't be drawn; export it again or use a PNG.");
      stored = await writeBrandFile(id, named(base, svg, "svg"), svg, DATA_DIR);
      if (kind === "logo") {
        const inv = inverseSvg(svg);
        inverse = await writeBrandFile(id, named("logo-inverse", inv, "svg"), inv, DATA_DIR);
      }
    } else {
      const meta = await sharp(buf).metadata().catch(() => undefined);
      if (!meta?.width || !meta.height) throw new ApiError(422, "unreadable", "Couldn't read that image; it may be damaged.");
      if (Math.max(meta.width, meta.height) > LOGO_MAX_SIDE) throw new ApiError(422, "too_big_pixels", `That logo is ${meta.width}×${meta.height}; the long side can be at most ${LOGO_MAX_SIDE} px.`);
      // Re-encode to PNG (drops metadata / anything appended) and trim transparent padding so the logo sizes by its ink.
      const png = await sharp(buf).ensureAlpha().trim({ threshold: 1 }).png().toBuffer().catch(() => sharp(buf).png().toBuffer());
      stored = await writeBrandFile(id, named(base, png, "png"), png, DATA_DIR);
      if (kind === "logo") {
        const inv = await whiteRaster(png);
        inverse = await writeBrandFile(id, named("logo-inverse", inv, "png"), inv, DATA_DIR);
      }
    }
    b = kind === "logo" ? { ...b, logo_asset: stored, logo_asset_inverse: inverse } : { ...b, logo_asset_inverse: stored };
  }
  return saveBrandPreset(id, b, DATA_DIR);
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

const PaletteBody = z.union([
  z.object({ project_id: z.string().min(1) }).strict(),
  z.object({ logo: z.string().min(1) }).strict(),
]);

/** Deterministic palette proposal from the project's reference static (first image reference) or a brand logo. */
export async function proposePalette(raw: unknown): Promise<PaletteProposal & { source: string }> {
  const body = PaletteBody.parse(raw);
  let file: string;
  let source: string;
  if ("project_id" in body) {
    const m = await getProjectOr404(body.project_id);
    const ref = m.brief.references.find((r) => /\.(png|jpe?g|webp)$/i.test(r.url) && !/^https?:/.test(r.url));
    if (!ref) throw new ApiError(404, "no_static", "This project has no reference image to read colours from.");
    file = ref.url.startsWith("fixtures/") ? path.join(REPO_ROOT, ref.url) : path.join(projectDir(m.id), ref.url);
    if (!file.startsWith(REPO_ROOT + path.sep) && !file.startsWith(projectDir(m.id) + path.sep)) throw new ApiError(400, "invalid_path", "bad reference path");
    source = ref.media?.original_name ?? ref.description ?? "reference static";
  } else {
    try {
      file = resolveBrandFile(body.logo, { kitDir: path.join(REPO_ROOT, "packages/compositions/brand"), dataDir: DATA_DIR });
    } catch {
      throw new ApiError(400, "invalid_path", "bad logo path");
    }
    source = "logo";
  }
  const bytes = await fs.readFile(file).catch(() => {
    throw new ApiError(404, "not_found", "That image is missing.");
  });
  const { data } = await sharp(bytes).ensureAlpha().resize(96, 96, { fit: "inside" }).raw().toBuffer({ resolveWithObject: true });
  return { ...extractPalette(data, { channels: 4 }), source };
}

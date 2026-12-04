/**
 * Static → editable design doc. Turns an analysed + generated Static → Motion project (layer analysis, OCR text
 * regions, clean background plate, product + logo cutouts) into a campaign-design-v1 document: plate layer aligned
 * to where the source sits inside the (9:16, outpainted) plate, cutouts at their located boxes, text layers from the
 * analysis paragraphs with boxes refined by OCR, logo. Purely local: no fal calls (only sharp on files the project
 * already has), so it can run on any project whose analyze + generate stages succeeded.
 */
import { constants as fsc } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { contrastRatio } from "@ripple/core/legibility";
import { campaignDesignSchema, coverBox, familyFor, type CampaignDesign, type DesignFont, type DesignLayerInput, type DesignLayerRole, type LayerMotion } from "@ripple/design";
import type { Asset, AspectRatio, Manifest } from "@ripple/core/schema";
import type { BBox, TextBlock } from "./analysis";
import { backingFor, findOutline, findPanel, groundOf, imageInk, isHex, legibilityPass, loadImg, mergePanels, stackTextSlots, type GroundLayer, type LegibilityLayer, type Panel, type TextSlot } from "./design-grounds";
import { checkPlateFidelity } from "./plate-fidelity";
import { cropPng, keyLogo, ocrRegions, toPixelRect, type PixelRect } from "./image";
import type { StaticToMotionAnalysis } from "./pipeline";

export interface StaticToDesignOptions {
  /** Project folder holding the assets' local files. */
  projectDir: string;
  /** Font files usable by the design (registered as assets by the caller): family → asset id. */
  fontAssets?: { family: string; revisionId: string }[];
  /** Family for every text layer (default: the first font asset, else "Inter" as a system font). */
  fontFamily?: string;
  /** Motion length in seconds (default 6). */
  duration?: number;
}

export interface StaticToDesignResult {
  design: CampaignDesign;
  /** Ripple aspects this doc renders well at: the source's own, plus 9:16 when the plate was outpainted to it. */
  aspects: AspectRatio[];
  /** Asset ids the design references (media + fonts). */
  assetIds: string[];
  warnings: string[];
}

export class ToDesignError extends Error {}

const ok = (a: Asset | undefined): a is Asset => !!a && a.status === "succeeded" && !a.invalidated && !!a.local_path;
const latest = (m: Manifest, role: string) => [...m.assets].reverse().find((a) => a.role === role && ok(a));
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface RawPixels { data: Buffer; width: number; height: number }
async function rawPixels(file: string): Promise<RawPixels> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const hexRgb = (hex: string): [number, number, number] => {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
const dist = (a: number[], b: number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

/**
 * The solid button/badge behind a text box in the source static: sample the ring just outside the text, and if it is
 * one flat colour that differs from the text, grow outward along the text's centre lines while the colour holds.
 * Returns the pill rect (source pixels), its colour and corner radius, or undefined when the text sits on a photo
 * or on the page background (then the text keeps its plain box).
 */
export function findPill(px: RawPixels, text: PixelRect, textColor: string): { rect: PixelRect; color: string; radius: number } | undefined {
  const { data, width: W, height: H } = px;
  const at = (x: number, y: number): number[] => {
    const i = (Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 3;
    return [data[i]!, data[i + 1]!, data[i + 2]!];
  };
  const m = Math.max(3, text.height * 0.25);
  const ring: number[][] = [];
  for (let k = 0; k <= 24; k++) {
    const x = text.left + (text.width * k) / 24;
    ring.push(at(x, text.top - m), at(x, text.top + text.height + m));
  }
  for (let k = 0; k <= 8; k++) {
    const y = text.top + (text.height * k) / 8;
    ring.push(at(text.left - m, y), at(text.left + text.width + m, y));
  }
  const med = [0, 1, 2].map((c) => ring.map((p) => p[c]!).sort((a, b) => a - b)[ring.length >> 1]!);
  const close = ring.filter((p) => dist(p, med) < 28).length / ring.length;
  if (close < 0.8 || dist(med, hexRgb(textColor)) < 90) return undefined;
  const cx = text.left + text.width / 2, cy = text.top + text.height / 2;
  const walk = (x: number, y: number, dx: number, dy: number) => {
    // Steps over short off-colour runs (an arrow or icon inside the button) when the fill resumes after them.
    const limit = (dx ? W : H) * 0.5;
    const gap = dx ? text.height * 1.2 : 0;
    let n = 0, miss = 0;
    for (let k = 1; k < limit; k++) {
      if (dist(at(x + dx * k, y + dy * k), med) < 40) { n = k; miss = 0; }
      else if (++miss > gap) break;
    }
    return n;
  };
  // Start the walk just outside the text so glyph pixels don't stop it.
  const left = text.left - m - walk(text.left - m, cy, -1, 0);
  const right = text.left + text.width + m + walk(text.left + text.width + m, cy, 1, 0);
  const top = text.top - m - walk(cx, text.top - m, 0, -1);
  const bottom = text.top + text.height + m + walk(cx, text.top + text.height + m, 0, 1);
  const rect = { left, top, width: right - left, height: bottom - top };
  // A "pill" that spans most of the frame is the page background, not a button.
  if (rect.width > W * 0.9 || rect.height > text.height * 6) return undefined;
  // Corner radius: how far in from the corner the fill starts along the top edge.
  let r = 0;
  while (r < rect.height / 2 && dist(at(rect.left + r, rect.top + 1), med) >= 40) r++;
  return { rect, color: toHex(med), radius: Math.min(rect.height / 2, r * 1.7) };
}
const insetRect = (r: PixelRect, f: number): PixelRect => ({ left: r.left + r.width * f, top: r.top + r.height * f, width: r.width * (1 - 2 * f), height: r.height * (1 - 2 * f) });

/**
 * Each OCR line belongs to exactly one text block: the one whose box holds its centre (or is nearest to it, within a
 * small pad). Neighbouring paragraphs no longer both claim the line between them (that stretched one block's line
 * height and pulled its box up into the paragraph above, so the two drew over each other).
 */
export function assignRegions(regions: PixelRect[], rects: PixelRect[], W: number, H: number): number[] {
  return regions.map((r) => {
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let best = -1, bestD = Infinity;
    rects.forEach((rect, i) => {
      const padX = rect.width * 0.04 + W * 0.01, padY = rect.height * 0.15 + H * 0.005;
      const dx = Math.max(0, rect.left - cx, cx - (rect.left + rect.width));
      const dy = Math.max(0, rect.top - cy, cy - (rect.top + rect.height));
      if (dx > padX || dy > padY) return;
      // Inside several boxes (overlapping analysis boxes): the one whose centre line is closest.
      const d = dx || dy ? Math.hypot(dx, dy) : -1 / (1 + Math.abs(cy - (rect.top + rect.height / 2)));
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  });
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

/** Alpha bounding box (alpha > threshold) of a PNG, in its own pixels. */
export async function alphaBox(buf: Buffer | string, threshold = 8): Promise<PixelRect | undefined> {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (data[(y * w + x) * c + 3]! > threshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? undefined : { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/**
 * Where the source static sits inside the outpainted plate: vertical (and horizontal) offset found by matching the
 * plate against the plate input (the source with its foreground blanked), on small greyscale thumbnails.
 * Returns the source rect in plate pixels.
 */
export async function locateSourceInPlate(plate: string, plateInput: string): Promise<{ rect: PixelRect; plate: { width: number; height: number }; score: number }> {
  const pm = await sharp(plate).metadata();
  const im = await sharp(plateInput).metadata();
  const PW = pm.width!, PH = pm.height!, IW = im.width!, IH = im.height!;
  // Assume the source spans the plate's full width (outpainting extends the short side); search the offset.
  const tw = 96;
  const scale = tw / PW;
  const ph = Math.round(PH * scale);
  const ih = Math.round((IH / IW) * tw);
  const P = await sharp(plate).resize(tw, ph, { fit: "fill" }).greyscale().raw().toBuffer();
  const I = await sharp(plateInput).resize(tw, ih, { fit: "fill" }).greyscale().raw().toBuffer();
  let best = { dy: Math.round((ph - ih) / 2), score: Infinity };
  if (ih <= ph) {
    for (let dy = 0; dy <= ph - ih; dy++) {
      let s = 0;
      for (let y = 0; y < ih; y++) for (let x = 0; x < tw; x++) s += Math.abs(P[(y + dy) * tw + x]! - I[y * tw + x]!);
      s /= ih * tw;
      if (s < best.score) best = { dy, score: s };
    }
  }
  const top = Math.round(best.dy / scale);
  const height = Math.round(PW * (IH / IW));
  return { rect: { left: 0, top: clamp(top, 0, Math.max(0, PH - height)), width: PW, height }, plate: { width: PW, height: PH }, score: best.score };
}

function nearestAspect(w: number, h: number): AspectRatio {
  const r = w / h;
  const opts: [AspectRatio, number][] = [["9:16", 9 / 16], ["4:5", 4 / 5], ["1:1", 1]];
  return opts.sort((a, b) => Math.abs(Math.log(r / a[1])) - Math.abs(Math.log(r / b[1])))[0]![0];
}

const TEXT_ROLE: Record<string, DesignLayerRole> = { headline: "headline", subhead: "subhead", cta: "cta", offer: "badge", disclosure: "caption" };

function weightOf(w: TextBlock["font_weight"]): number {
  if (typeof w === "number") return clamp(Math.round(w / 100) * 100, 100, 900);
  if (typeof w === "string") return /bold|black|heavy/i.test(w) ? 700 : /medium/i.test(w) ? 500 : /light/i.test(w) ? 300 : parseInt(w, 10) > 0 ? clamp(Math.round(parseInt(w, 10) / 100) * 100, 100, 900) : 400;
  return 400;
}

export async function staticToDesign(m: Manifest, o: StaticToDesignOptions): Promise<StaticToDesignResult> {
  const A = m.analysis && typeof m.analysis === "object" && "layers" in m.analysis ? (m.analysis as StaticToMotionAnalysis) : undefined;
  if (!A) throw new ToDesignError("This project has no layer analysis yet: run Analyze first.");
  const up = latest(m, "source_upscaled");
  const plate = latest(m, "background_plate");
  if (!up || !plate) throw new ToDesignError("This project has no background plate yet: run Generate first.");
  const abs = (a: Asset) => path.join(o.projectDir, a.local_path!);
  const warnings: string[] = [];
  const srcMeta = await sharp(abs(up)).metadata();
  const W = srcMeta.width!, H = srcMeta.height!;
  const baseW = 1080;
  const baseH = Math.round((baseW * H) / W);
  const minPx = Math.min(W, H);
  const srcPx = await rawPixels(abs(up));
  const pctRect = (r: PixelRect) => ({ x: r3((r.left / W) * 100), y: r3((r.top / H) * 100), w: r3((r.width / W) * 100), h: r3((r.height / H) * 100) });
  const duration = o.duration ?? 6;
  const fam = o.fontFamily ?? o.fontAssets?.[0]?.family ?? "Inter";
  const fontAsset = o.fontAssets?.find((f) => f.family.toLowerCase() === fam.toLowerCase());
  const fonts: DesignFont[] = [];
  const declare = (weight: number) => {
    if (fontAsset) {
      if (!fonts.some((f) => "revisionId" in f && f.weight === weight)) fonts.push({ family: fontAsset.family, revisionId: fontAsset.revisionId, weight });
    } else if (!fonts.length) fonts.push({ family: fam, system: true });
  };
  const enter = (preset: NonNullable<LayerMotion["enter"]>["preset"], at: number, ease: NonNullable<LayerMotion["enter"]>["ease"] = "out", dur = 0.6): LayerMotion => ({
    start: 0, end: duration, enter: { preset, at: Math.min(at, duration - 0.5), dur, ease },
  });
  const layers: DesignLayerInput[] = [];
  const used: string[] = [];
  let z = 0;

  // Plate: aligned so the source region of the (outpainted) plate lands on the frame.
  const plateIn = latest(m, "plate_input");
  let plateBox = { x: 0, y: 0, w: 100, h: 100 };
  let tallOk = false;
  const pm = await sharp(abs(plate)).metadata();
  if (plateIn) {
    const loc = await locateSourceInPlate(abs(plate), abs(plateIn));
    const k = 100 / loc.rect.height;
    plateBox = { x: 0, y: r3(-loc.rect.top * k), w: 100, h: r3(loc.plate.height * k) };
    tallOk = pm.width! / pm.height! < 0.62 && W / H > 0.62;
    if (loc.score > 40) warnings.push("The plate doesn't line up well with the source; check the plate position.");
  } else warnings.push("No plate input to align against; the plate is centred.");
  // Fidelity against the source itself (text / logo boxes excluded): its alignment also handles a plate the model
  // extended sideways; a wrong plate (inverted, other colours, graphics dropped) is reported.
  const srcExclude = [...A.layers.text_blocks.map((b) => toPixelRect(b.bbox as BBox, W, H, 0.1)), ...(A.layers.logo ? [toPixelRect(A.layers.logo.bbox as BBox, W, H, 0.15)] : [])];
  const fidelity = await checkPlateFidelity(abs(up), abs(plate), srcExclude).catch(() => undefined);
  if (fidelity && (!plateIn || fidelity.align.fit === "height" || warnings.some((w) => w.startsWith("The plate doesn't line up")))) {
    const a = fidelity.align, kx = 100 / a.width, ky = 100 / a.height;
    plateBox = { x: r3(-a.left * kx), y: r3(-a.top * ky), w: r3(pm.width! * kx), h: r3(pm.height! * ky) };
  }
  const recorded = A.plate_check?.asset_id === plate.id ? A.plate_check : undefined;
  if (recorded ? !recorded.ok : fidelity && !fidelity.ok) warnings.push(`The plate doesn't match the source: ${recorded ? recorded.attempts[recorded.attempts.length - 1]?.reason ?? recorded.verdict : fidelity!.reason}. Run Generate again to rebuild it.`);
  // The plate always covers the frame (a plate a little wider than the source would leave a band at the bottom).
  const alignedBox = plateBox;
  plateBox = coverBox(plateBox);
  layers.push({ id: "plate", role: "plate", kind: "image", z: z++, box: plateBox, src: { revisionId: plate.id }, fit: "cover", motion: enter("fade", 0, "out", 0.8) });
  used.push(plate.id);

  // Product cutout: placed from its crop rect + the alpha box of the raw cutout (the clean cutout is trimmed from it).
  const crop = latest(m, "product_crop");
  const raw = latest(m, "product_cutout_raw");
  const clean = latest(m, "product_cutout") ?? raw;
  if (clean && crop) {
    const cr = crop.input.rect as PixelRect;
    let box: PixelRect = cr;
    if (raw) {
      const rm = await sharp(abs(raw)).metadata();
      const sx = cr.width / rm.width!, sy = cr.height / rm.height!;
      const ab = await alphaBox(abs(raw));
      if (ab) {
        const pad = clean !== raw ? 6 : 0;
        const l = Math.max(0, ab.left - pad), t = Math.max(0, ab.top - pad);
        box = { left: cr.left + l * sx, top: cr.top + t * sy, width: (Math.min(rm.width!, ab.left + ab.width + pad) - l) * sx, height: (Math.min(rm.height!, ab.top + ab.height + pad) - t) * sy };
      }
    }
    layers.push({ id: "product", role: "character", kind: "image", z: z++, box: pctRect(box), src: { revisionId: clean.id }, fit: "contain", motion: enter("rise", 0.35, "expo-out", 0.8) });
    used.push(clean.id);
  } else warnings.push("No product cutout found; the product stays in the plate.");

  // Text: one layer per analysed paragraph (exact copy incl. emoji); OCR lines refine box, size and line height.
  const ocr = latest(m, "text_regions") ?? [...m.assets].reverse().find((a) => a.role === "text_regions" && a.status === "succeeded");
  const regions = ocr ? ocrRegions(ocr.output) : [];
  const ids = new Set(layers.map((l) => l.id));
  const idFor = (base: string) => {
    let id = base, i = 2;
    while (ids.has(id)) id = `${base}-${i++}`;
    ids.add(id);
    return id;
  };
  const blocks = A.layers.text_blocks.filter((b) => b.role !== "ui");
  const textLayers: DesignLayerInput[] = [];
  const sourceInks: Record<string, string> = {};
  const slots: TextSlot[] = [];
  const rects = blocks.map((b) => toPixelRect(b.bbox as BBox, W, H));
  const owner = assignRegions(regions, rects, W, H);
  blocks.forEach((b, i) => {
    const rect = rects[i]!;
    const mine = regions.filter((_, k) => owner[k] === i);
    let box: PixelRect = rect;
    let fontPx: number;
    let lineHeight = 1.2;
    if (mine.length) {
      const x0 = Math.min(...mine.map((r) => r.left)), y0 = Math.min(...mine.map((r) => r.top));
      const x1 = Math.max(...mine.map((r) => r.left + r.width)), y1 = Math.max(...mine.map((r) => r.top + r.height));
      // Analysis boxes catch emoji OCR misses: keep the union of both.
      const ux0 = Math.min(x0, rect.left), uy0 = Math.min(y0, rect.top);
      box = { left: ux0, top: uy0, width: Math.max(x1, rect.left + rect.width) - ux0, height: Math.max(y1, rect.top + rect.height) - uy0 };
      // Rows: OCR regions whose vertical centres differ by more than half a line height.
      const hs = median(mine.map((r) => r.height));
      const tops = [...new Set(mine.map((r) => Math.round((r.top + r.height / 2) / (hs * 0.5))))].sort((a, c) => a - c);
      const rows: number[] = [];
      for (const t of tops) if (!rows.length || t - rows[rows.length - 1]! > 1) rows.push(t);
      fontPx = hs / 1.12;
      if (rows.length > 1) lineHeight = clamp(((y1 - y0 - hs) / (rows.length - 1)) / fontPx, 0.9, 2);
    } else if (b.font_size_px) {
      fontPx = ((b.font_size_px / 1000) * H) / 0.72;
    } else fontPx = rect.height / 1.2;
    const role = TEXT_ROLE[b.role] ?? "other";
    const weight = weightOf(b.font_weight);
    declare(weight);
    // Box: a little slack to the right (wrapping matches the source), height from the measured lines.
    const wide = { ...box, left: box.left - fontPx * 0.05, width: box.width * 1.06 + fontPx * 0.3, top: box.top - fontPx * 0.1, height: box.height + fontPx * 0.3 };
    // Buttons / badges: the clean plate erased their pill, so rebuild it from the source static's pixels.
    const pill = role === "cta" || role === "badge" ? findPill(srcPx, box, b.color ?? m.brand.colors.text) : undefined;
    // An outlined button (a thin line around the label on the page) keeps its button shape: an inset ring.
    const outline = !pill && (role === "cta" || role === "badge") ? findOutline(srcPx, box, b.color) : undefined;
    const btn = pill?.rect ?? outline?.rect;
    slots.push({ box: btn ?? wide, fontPx, lineHeight, lines: Math.max(1, b.text.trim().split("\n").length), rigid: !!btn });
    const motion = role === "headline" ? enter("rise", 0.5, "expo-out", 0.7) : role === "subhead" ? enter("rise", 0.8) : role === "cta" ? enter("pop", 1.4, "back-out") : enter("fade", Math.min(2.2, 1 + i * 0.12));
    const id = idFor(role === "other" || role === "caption" || role === "badge" ? (b.role === "other" ? "text" : b.role) : role);
    if (isHex(b.color)) sourceInks[id] = b.color.toUpperCase();
    textLayers.push({
      id, role, kind: "text", z: 0, box: pctRect(btn ?? wide), text: b.text.trim(), motion,
      style: {
        fontFamily: fam, fontWeight: weight, fontSize: r3(clamp((fontPx / minPx) * 100, 0.3, 60)), lineHeight: r3(lineHeight), color: (b.color ?? m.brand.colors.text).toUpperCase(),
        ...(pill
          ? { background: pill.color, borderRadius: r3(clamp((pill.radius / minPx) * 100, 0, 100)), textAlign: "center" as const, verticalAlign: "middle" as const }
          : outline
            ? {
                background: outline.fill, boxShadow: `inset 0 0 0 ${r3(clamp((Math.max(2.5, outline.width) / minPx) * 100, 0.1, 2))}cqmin ${outline.color}`,
                borderRadius: r3(clamp((outline.radius / minPx) * 100, 0, 100)), textAlign: "center" as const, verticalAlign: "middle" as const,
              }
            : { textAlign: "left" as const, verticalAlign: "top" as const }),
      },
    });
    if (pill) warnings.push(`Rebuilt the ${role} background (${pill.color}) from the source.`);
    if (outline) warnings.push(`Rebuilt the ${role} outline (${outline.color}) from the source.`);
  });
  if (!blocks.length) warnings.push("No text blocks in the analysis.");
  // Text layers never overlap each other: slack trimmed, a block whose lines reach into the next pushes it down.
  stackTextSlots(slots).forEach((r, i) => {
    const before = textLayers[i]!.box;
    textLayers[i]!.box = pctRect(r);
    if (textLayers[i]!.box.y - before.y > 0.3) warnings.push(`Moved ${textLayers[i]!.id} down so it doesn't overlap the text above it.`);
  });
  // Backing panels: a card / box the copy or logo sits on in the source (the clean plate erased it) becomes a shape.
  const found: Panel[] = [];
  blocks.forEach((b, i) => {
    if (textLayers[i]!.style?.background) return; // a pill already rebuilt from the source
    const p = findPanel(srcPx, slots[i]!.box, { ink: b.color });
    if (p) found.push(p);
  });

  // Logo: re-key the same crop the pipeline keyed (deterministic, local) to find where the trimmed logo sits.
  const logo = latest(m, "logo_cutout");
  let logoLayer: DesignLayerInput | undefined;
  if (logo && typeof logo.input.rect === "object") {
    const r = logo.input.rect as PixelRect;
    let box: PixelRect = r;
    try {
      const ab = await alphaBox(await keyLogo(await cropPng(abs(up), r)), 8);
      if (ab) {
        const l = Math.max(0, ab.left - 2), t = Math.max(0, ab.top - 2);
        box = { left: r.left + l, top: r.top + t, width: Math.min(r.width, ab.left + ab.width + 2) - l, height: Math.min(r.height, ab.top + ab.height + 2) - t };
      }
    } catch {
      warnings.push("Couldn't re-measure the logo; using its crop box.");
    }
    logoLayer = { id: "logo", role: "logo", kind: "image", z: 0, box: pctRect(box), src: { revisionId: logo.id }, fit: "contain", motion: enter("fade", 0.2) };
    used.push(logo.id);
    const p = findPanel(srcPx, box);
    if (p) found.push(p);
  }

  // Panels go right above the plate (under the product, copy and logo), unless the plate still shows them.
  const plateImg = await loadImg(abs(plate), 720);
  const plateLayer = layers[0]! as GroundLayer;
  const frame = { width: baseW, height: baseH };
  const onPlate = { layer: plateLayer, img: plateImg };
  const panels = mergePanels(found).filter((p) => {
    const g = groundOf([plateLayer], { id: "probe", kind: "shape", role: "shape", z: 99, box: pctRect(insetRect(p.rect, 0.15)) }, frame, onPlate, "#000000");
    return !g.colors.every((c) => dist(hexRgb(c), hexRgb(p.color)) < 40);
  });
  panels.forEach((p, i) => {
    layers.splice(1 + i, 0, {
      id: idFor(i ? `panel-${i + 1}` : "panel"), role: "shape", kind: "shape", z: 0, box: pctRect(p.rect), motion: enter("fade", 0.15, "out", 0.6),
      style: { background: p.color, borderRadius: r3(clamp((p.radius / minPx) * 100, 0, 100)) },
    });
    warnings.push(`Rebuilt the ${p.color} panel behind the copy from the source (the plate doesn't have it).`);
  });
  for (const t of textLayers) layers.push(t);
  if (logoLayer) layers.push(logoLayer);
  const renumber = () => layers.forEach((l, i) => (l.z = i));
  renumber();

  // Every text / logo layer must read on what is actually behind it (panel, pill or plate): else a deterministic fix.
  const pageColor = A.layers.background.colors[0] ?? m.brand.colors.background;
  const ground = (l: DesignLayerInput) => groundOf(layers as GroundLayer[], l as GroundLayer, frame, onPlate, pageColor);
  if (logoLayer && logo) {
    const ink = await imageInk(abs(logo)).catch(() => undefined);
    const g = ground(logoLayer);
    if (ink && Math.min(...g.colors.map((c) => contrastRatio(ink, c))) < 3) {
      // A logo can't be recoloured: give it a small backing in the colour it reads on.
      const b = logoLayer.box, padY = b.h * 0.5, padX = padY * (baseH / baseW);
      const h = b.h + 2 * padY;
      layers.splice(layers.indexOf(logoLayer), 0, {
        id: idFor("logo-backing"), role: "shape", kind: "shape", z: 0, box: { x: r3(b.x - padX), y: r3(b.y - padY), w: r3(b.w + 2 * padX), h: r3(h) },
        motion: logoLayer.motion, style: { background: backingFor(ink), borderRadius: r3(clamp((((h / 100) * baseH) / 2 / Math.min(baseW, baseH)) * 100, 0, 100)) },
      });
      renumber();
      warnings.push(`The logo didn't read on its ${g.kind}; added a ${backingFor(ink)} backing behind it.`);
    }
  }
  // Text: the source's colour when it reads on the real pixels behind it (texture counts), else a readable ink,
  // else a backing panel in a brand colour.
  const pass = legibilityPass(layers as unknown as LegibilityLayer[], { frame, plate: onPlate, background: pageColor, brand: m.brand.colors, sourceInks });
  layers.splice(0, layers.length, ...(pass.layers as unknown as DesignLayerInput[]));
  warnings.push(...pass.warnings);

  // 9:16: the plate was outpainted to 9:16, so the tall layout is the same layout on the full plate.
  const family = familyFor(baseW, baseH);
  const aspect = nearestAspect(W, H);
  const variants: Record<string, { width: number; height: number; layers?: Record<string, { box: { x: number; y: number; w: number; h: number } }> }> = { [family]: { width: baseW, height: baseH } };
  const aspects: AspectRatio[] = [aspect];
  if (tallOk && plateIn && family !== "tall") {
    // In the tall frame the plate fills the frame and the source layout becomes a band centred vertically (where
    // the outpaint put the source is often the top; centring keeps the composition balanced on the soft plate).
    const band = 100 / (alignedBox.h / 100); // source height as % of the tall frame
    const off = (100 - band) / 2;
    const map = (b: { x: number; y: number; w: number; h: number }) => ({ x: b.x, y: r3(off + (b.y / 100) * band), w: b.w, h: r3((b.h / 100) * band) });
    const over: Record<string, { box: { x: number; y: number; w: number; h: number } }> = { plate: { box: { x: 0, y: 0, w: 100, h: 100 } } };
    for (const l of layers) if (l.id !== "plate") over[l.id] = { box: map(l.box) };
    variants.tall = { width: 1080, height: 1920, layers: over };
    aspects.push("9:16");
  }
  if (!fonts.length) fonts.push({ family: fam, system: true });
  const design = campaignDesignSchema.parse({
    format: "campaign-design-v1",
    mechanism: `Static ad rebuilt as layers${A.layers.style ? `: ${A.layers.style}`.slice(0, 180) : ""}`.slice(0, 200),
    seed: 1, fps: 30, duration,
    background: { color: (A.layers.background.colors[0] ?? m.brand.colors.background).toUpperCase() },
    base: { width: baseW, height: baseH },
    fonts, layers, variants,
  });
  const assetIds = [...new Set([...used, ...fonts.flatMap((f) => ("revisionId" in f ? [f.revisionId] : []))])];
  return { design, aspects, assetIds, warnings };
}

/** Copy project-relative asset files into another project (APFS clone when possible); returns the new local paths. */
export async function copyAssetFiles(fromDir: string, toDir: string, assets: Asset[], sub = "assets/design"): Promise<Asset[]> {
  const out: Asset[] = [];
  for (const a of assets) {
    if (!a.local_path) continue;
    const local_path = `${sub}/${path.basename(a.local_path)}`;
    await fs.mkdir(path.join(toDir, sub), { recursive: true });
    await fs.copyFile(path.join(fromDir, a.local_path), path.join(toDir, local_path), fsc.COPYFILE_FICLONE);
    out.push({ ...a, local_path });
  }
  return out;
}

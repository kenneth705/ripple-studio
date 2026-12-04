/**
 * What sits behind a design layer, and the backings an imported static needs to stay readable (pure apart from
 * `loadImg` / `imageInk`, which read local files with sharp; no fal calls).
 *
 *  - findPanel: the flat card / panel / box a text or logo sits on in the SOURCE static (a white letter card on a
 *    purple ad). Flood-fills the colour right around the box; a panel is a compact, mostly-filled region with a sharp
 *    edge to what surrounds it (a gradient page background floods to the frame, or fades out without an edge).
 *  - groundOf: the colours behind a layer in a design doc: a shape layer under it, its own background (a CTA pill),
 *    else the plate's pixels under its box (object-fit cover mapping), else the doc's background colour.
 *  - stackTextSlots: text boxes that never overlap each other (slack trimmed first, then the lower block pushed down).
 *  - inkFor: the text colour that reads on a ground (the layer's own colour when it already does).
 */
import sharp from "sharp";
import { contrastRatio, LEGIBILITY, minContrast, pickInk, regionStats, relLuminance, requiredContrast, type Rgb } from "@ripple/core/legibility";
import type { PixelRect } from "./image";

export interface RawPixels { data: Buffer; width: number; height: number }
export interface Panel { rect: PixelRect; color: string; radius: number }

const dist = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
const toHex = (c: ArrayLike<number>) => `#${[c[0]!, c[1]!, c[2]!].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
const hexRgb = (hex: string): Rgb => {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export const isHex = (s: unknown): s is string => typeof s === "string" && /^#[0-9a-f]{6}$/i.test(s.trim());

/**
 * The flat panel (card, box, banner) a box of text / logo sits on in the source pixels, or undefined when it sits on
 * the page background, a photo or a gradient. `ink` = the content's own colour (a ring of that colour is the content,
 * not a backing).
 */
export function findPanel(px: RawPixels, box: PixelRect, o: { ink?: string; tol?: number } = {}): Panel | undefined {
  const { data, width: W, height: H } = px;
  const tol = o.tol ?? 40;
  const at = (x: number, y: number): number[] => {
    const i = (Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 3;
    return [data[i]!, data[i + 1]!, data[i + 2]!];
  };
  // Ring just outside the box: one flat colour (the backing) or not.
  const m = Math.max(3, Math.min(box.height * 0.25, Math.min(W, H) * 0.02));
  const ring: [number, number][] = [];
  for (let k = 0; k <= 24; k++) {
    const x = box.left + (box.width * k) / 24;
    ring.push([x, box.top - m], [x, box.top + box.height + m]);
  }
  for (let k = 0; k <= 12; k++) {
    const y = box.top + (box.height * k) / 12;
    ring.push([box.left - m, y], [box.left + box.width + m, y]);
  }
  const cols = ring.map(([x, y]) => at(x, y));
  const med = [0, 1, 2].map((c) => cols.map((p) => p[c]!).sort((a, b) => a - b)[cols.length >> 1]!);
  if (cols.filter((p) => dist(p, med) < tol).length / cols.length < 0.7) return undefined;
  if (o.ink && isHex(o.ink) && dist(med, hexRgb(o.ink)) < 90) return undefined;

  // Flood fill on a coarse grid (≈ 450 px on the short side) from the ring pixels that match.
  const s = Math.max(1, Math.round(Math.min(W, H) / 450));
  const GW = Math.ceil(W / s), GH = Math.ceil(H / s);
  const seen = new Uint8Array(GW * GH);
  const match = (gx: number, gy: number) => dist(at(gx * s, gy * s), med) < tol;
  const stack: number[] = [];
  for (const [x, y] of ring) {
    const gx = Math.round(x / s), gy = Math.round(y / s);
    if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) continue;
    const i = gy * GW + gx;
    if (!seen[i] && match(gx, gy)) { seen[i] = 1; stack.push(i); }
  }
  let x0 = GW, y0 = GH, x1 = -1, y1 = -1, n = 0;
  while (stack.length) {
    const i = stack.pop()!;
    const gx = i % GW, gy = (i - gx) / GW;
    n++;
    if (gx < x0) x0 = gx;
    if (gx > x1) x1 = gx;
    if (gy < y0) y0 = gy;
    if (gy > y1) y1 = gy;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = gx + dx, ny = gy + dy;
      if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
      const j = ny * GW + nx;
      if (!seen[j] && match(nx, ny)) { seen[j] = 1; stack.push(j); }
    }
  }
  if (x1 < 0) return undefined;
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  // The page itself (floods most of the frame), or a blob that isn't a box.
  if ((bw >= GW * 0.9 && bh >= GH * 0.9) || bw * bh >= GW * GH * 0.75) return undefined;
  if (n / (bw * bh) < 0.55) return undefined;
  // It must actually hold the box (not a sliver beside it).
  const g = { left: box.left / s, top: box.top / s, right: (box.left + box.width) / s, bottom: (box.top + box.height) / s };
  if (g.left < x0 - 2 || g.right > x1 + 2 || g.top < y0 - 2 || g.bottom > y1 + 2) return undefined;
  // A sharp edge all round: just outside the region the colour differs clearly (a gradient fades by `tol` only).
  let out = 0, diff = 0;
  const probe = (gx: number, gy: number) => {
    if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) return;
    out++;
    if (dist(at(gx * s, gy * s), med) > tol * 1.75) diff++;
  };
  for (let k = 1; k < 16; k++) {
    const gx = x0 + Math.round((bw * k) / 16), gy = y0 + Math.round((bh * k) / 16);
    probe(gx, y0 - 3); probe(gx, y1 + 3); probe(x0 - 3, gy); probe(x1 + 3, gy);
  }
  if (out && diff / out < 0.6) return undefined;
  // Corner radius from the four diagonals (median: a corner under a photo / gradient doesn't count).
  const diag = (cx: number, cy: number, dx: number, dy: number) => {
    let k = 0;
    const lim = Math.min(bw, bh) / 2;
    while (k < lim && !seen[(cy + dy * k) * GW + (cx + dx * k)]) k++;
    return k / (1 - Math.SQRT1_2);
  };
  const rs = [diag(x0, y0, 1, 1), diag(x1, y0, -1, 1), diag(x0, y1, 1, -1), diag(x1, y1, -1, -1)].sort((a, b) => a - b);
  const radius = Math.min(Math.min(bw, bh) / 2, (rs[1]! + rs[2]!) / 2) * s;
  return { rect: { left: x0 * s, top: y0 * s, width: Math.min(W - x0 * s, bw * s), height: Math.min(H - y0 * s, bh * s) }, color: toHex(med), radius };
}

/** Panels found for several boxes, merged: the same card found from each of its paragraphs is one panel. */
export function mergePanels(panels: Panel[]): Panel[] {
  const out: Panel[] = [];
  const overlap = (a: PixelRect, b: PixelRect) => {
    const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
    const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? (w * h) / Math.min(a.width * a.height, b.width * b.height) : 0;
  };
  for (const p of panels) {
    const same = out.find((q) => overlap(q.rect, p.rect) > 0.6 && dist(hexRgb(q.color), hexRgb(p.color)) < 30);
    if (!same) { out.push({ ...p, rect: { ...p.rect } }); continue; }
    const l = Math.min(same.rect.left, p.rect.left), t = Math.min(same.rect.top, p.rect.top);
    same.rect = { left: l, top: t, width: Math.max(same.rect.left + same.rect.width, p.rect.left + p.rect.width) - l, height: Math.max(same.rect.top + same.rect.height, p.rect.top + p.rect.height) - t };
    same.radius = Math.max(same.radius, p.radius);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text boxes that never overlap

export interface TextSlot {
  box: PixelRect;
  /** Line box = fontPx × lineHeight per line. */
  fontPx: number;
  lineHeight: number;
  lines: number;
  /** A pill / button: its box is its rendered height. */
  rigid?: boolean;
}

const rendered = (s: TextSlot) => (s.rigid ? s.box.height : s.lines * s.fontPx * s.lineHeight);

/**
 * Boxes for the slots such that no two text blocks that share a column overlap: every box is at least as tall as
 * its lines render; where a block's box reaches into the next block, its slack is trimmed; where its lines do, the
 * next block moves down (and everything below it follows).
 */
export function stackTextSlots(slots: TextSlot[]): PixelRect[] {
  const out = slots.map((s) => ({ ...s.box, height: Math.max(s.box.height, rendered(s)) }));
  const order = slots.map((_, i) => i).sort((a, b) => out[a]!.top - out[b]!.top || out[a]!.left - out[b]!.left);
  const xOverlap = (a: PixelRect, b: PixelRect) => Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left) > 0;
  const placed: number[] = [];
  for (const i of order) {
    const b = out[i]!;
    for (const j of placed) {
      const a = out[j]!;
      if (!xOverlap(a, b) || a.top + a.height <= b.top) continue;
      if (a.top >= b.top) continue; // same top (side by side columns are handled by xOverlap)
      const need = a.top + rendered(slots[j]!);
      if (need > b.top) b.top = need; // its lines reach into the next block: push the next block down
      a.height = Math.max(1, b.top - a.top); // trim the upper box to where the next block starts
    }
    placed.push(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ground under a design layer

export interface Img { data: Buffer; width: number; height: number; channels: number }
export async function loadImg(file: string, maxW = 720): Promise<Img> {
  const { data, info } = await sharp(file).removeAlpha().resize({ width: maxW, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/** Mean colour of an image's opaque pixels (a logo cutout's ink). */
export async function imageInk(file: string): Promise<string | undefined> {
  const { data, info } = await sharp(file).ensureAlpha().resize({ width: 400, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i + 3]! < 160) continue;
    r += data[i]!; g += data[i + 1]!; b += data[i + 2]!; n++;
  }
  return n ? toHex([r / n, g / n, b / n]) : undefined;
}

export interface GroundLayer {
  id: string;
  kind: string;
  role: string;
  z: number;
  visible?: boolean;
  box: { x: number; y: number; w: number; h: number };
  fit?: string;
  style?: { background?: string; color?: string; fontSize?: number };
  src?: { revisionId?: string };
}

export interface Ground {
  /** Colours the content sits on (#RRGGBB): one for a flat backing, the 10th / 90th luminance percentile of a plate. */
  colors: string[];
  kind: "shape" | "own" | "plate" | "background";
  /** Plate grounds: edge density of the pixels behind the box (0..1; > 0.03 = textured, > 0.2 = very busy). */
  edge?: number;
  /** Plate grounds: mean colour and mean relative luminance (0..1) behind the box. */
  mean?: string;
  luminance?: number;
  /** Shape layer id when kind = shape. */
  ref?: string;
}

/**
 * What a layer sits on, in a frame of `frame` px: the topmost flat shape below it that covers it, its own background
 * (text pills), else the plate's pixels under its box, else the doc's background colour.
 */
export function groundOf(layers: GroundLayer[], target: GroundLayer, frame: { width: number; height: number }, plate: { layer: GroundLayer; img: Img } | undefined, background: string): Ground {
  if (target.kind === "text" && isHex(target.style?.background)) return { colors: [target.style!.background!.toUpperCase()], kind: "own" };
  const t = target.box;
  const covered = (b: GroundLayer["box"]) => {
    const w = Math.min(t.x + t.w, b.x + b.w) - Math.max(t.x, b.x);
    const h = Math.min(t.y + t.h, b.y + b.h) - Math.max(t.y, b.y);
    return w > 0 && h > 0 ? (w * h) / (t.w * t.h) : 0;
  };
  const shape = layers
    .filter((l) => l.kind === "shape" && l.visible !== false && l.z < target.z && isHex(l.style?.background) && covered(l.box) >= 0.8)
    .sort((a, b) => b.z - a.z)[0];
  if (shape) return { colors: [shape.style!.background!.toUpperCase()], kind: "shape", ref: shape.id };
  if (plate) {
    const pb = plate.layer.box;
    const bx = (pb.x / 100) * frame.width, by = (pb.y / 100) * frame.height, bw = (pb.w / 100) * frame.width, bh = (pb.h / 100) * frame.height;
    const { width: iw, height: ih } = plate.img;
    const sc = plate.layer.fit === "contain" ? Math.min(bw / iw, bh / ih) : plate.layer.fit === "fill" ? NaN : Math.max(bw / iw, bh / ih);
    const sx = Number.isNaN(sc) ? bw / iw : sc, sy = Number.isNaN(sc) ? bh / ih : sc;
    const dx = bx + (bw - iw * sx) / 2, dy = by + (bh - ih * sy) / 2;
    const rect = { x: ((t.x / 100) * frame.width - dx) / sx, y: ((t.y / 100) * frame.height - dy) / sy, w: ((t.w / 100) * frame.width) / sx, h: ((t.h / 100) * frame.height) / sy };
    const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y), x1 = Math.min(iw, rect.x + rect.w), y1 = Math.min(ih, rect.y + rect.h);
    if (x1 - x0 >= 2 && y1 - y0 >= 2) {
      const st = regionStats(plate.img.data, iw, ih, plate.img.channels, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      return { colors: [...new Set([toHex(st.p10_rgb), toHex(st.p90_rgb)])], kind: "plate", edge: Math.round(st.edge * 1000) / 1000, mean: toHex(st.mean_rgb), luminance: Math.round(st.mean * 1000) / 1000 };
    }
  }
  return { colors: [background.toUpperCase()], kind: "background" };
}

/** Contrast a text layer needs: large display type 3:1, else 4.5:1 (WCAG AA). fontSize is % of the min side. */
export function textTarget(l: Pick<GroundLayer, "role" | "style">, minSidePx = 1080): number {
  const px = ((l.style?.fontSize ?? 0) / 100) * minSidePx;
  return l.role === "headline" || px >= 40 ? 3 : 4.5;
}

/** The ink that reads on `ground`: the layer's own colour when it does, else white / the brand's text colour / near-black. */
export function inkFor(color: string, ground: string[], need: number, brandText?: string): { color: string; contrast: number; changed: boolean } {
  const own = minContrast(color, ground);
  if (own >= need) return { color, contrast: own, changed: false };
  const cands = [color, "#FFFFFF", ...(isHex(brandText) ? [brandText] : []), "#111111"];
  const p = pickInk(cands, ground, need);
  return { color: p.color.toUpperCase(), contrast: p.contrast, changed: p.color.toLowerCase() !== color.toLowerCase() };
}

/** A flat backing for a graphic (logo) of `ink`: white, or near-black when white doesn't read. */
export function backingFor(ink: string): string {
  return contrastRatio(ink, "#FFFFFF") >= contrastRatio(ink, "#111111") ? "#FFFFFF" : "#111111";
}

// ---------------------------------------------------------------------------
// Outlined buttons, backings, the legibility pass

/**
 * An OUTLINED button around a text box in the source (a thin line of one colour on the page, like a white-outlined
 * "See details" pill on black): from the text's centre lines, walk out until a pixel clearly unlike the page shows on
 * all four sides within a button's reach, and the line holds along the top and bottom edges. Returns the outline's
 * rect (source pixels), line colour, line width and corner radius; undefined for plain text or filled pills.
 */
export function findOutline(px: RawPixels, text: PixelRect, textColor?: string): { rect: PixelRect; color: string; fill: string; width: number; radius: number } | undefined {
  const { data, width: W, height: H } = px;
  const at = (x: number, y: number): number[] => {
    const i = (Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 3;
    return [data[i]!, data[i + 1]!, data[i + 2]!];
  };
  const cx = text.left + text.width / 2, cy = text.top + text.height / 2;
  // Page = the colour right outside the text box (median of a ring).
  const m = Math.max(2, text.height * 0.15);
  const ring: number[][] = [];
  for (let k = 0; k <= 16; k++) {
    const x = text.left + (text.width * k) / 16;
    ring.push(at(x, text.top - m), at(x, text.top + text.height + m));
  }
  const page = [0, 1, 2].map((c) => ring.map((p) => p[c]!).sort((a, b) => a - b)[ring.length >> 1]!);
  if (ring.filter((p) => dist(p, page) < 40).length / ring.length < 0.7) return undefined; // not a flat page around it
  const reachY = text.height * 1.6, reachX = Math.max(text.height * 3, text.width * 0.45);
  const walk = (x: number, y: number, dx: number, dy: number, lim: number): { d: number; c: number[] } | undefined => {
    for (let k = 1; k < lim; k++) {
      const c = at(x + dx * k, y + dy * k);
      if (dist(c, page) > 110) {
        // Anti-aliased edge first: the line's colour is the strongest pixel a few steps further on.
        let best = c;
        for (let j = 1; j <= 6; j++) {
          const n = at(x + dx * (k + j), y + dy * (k + j));
          if (dist(n, page) > dist(best, page)) best = n;
        }
        return { d: k, c: best };
      }
    }
    return undefined;
  };
  const up = walk(cx, text.top - m, 0, -1, reachY), down = walk(cx, text.top + text.height + m, 0, 1, reachY);
  const left = walk(text.left - m, cy, -1, 0, reachX), right = walk(text.left + text.width + m, cy, 1, 0, reachX);
  if (!up || !down || !left || !right) return undefined;
  const line = up.c;
  if ([down, left, right].some((h) => dist(h.c, line) > 90)) return undefined;
  if (textColor && isHex(textColor) && dist(line, hexRgb(textColor)) > 200) return undefined; // e.g. a photo edge
  const top = text.top - m - up.d, bottom = text.top + text.height + m + down.d;
  const l = text.left - m - left.d, r = text.left + text.width + m + right.d;
  // The line runs along the top and bottom edges (not a lone dot above the text).
  let hits = 0, n = 0;
  for (let k = 1; k < 12; k++) {
    const x = cx + ((r - l) * 0.35 * (k - 6)) / 6;
    for (const y of [top, bottom]) {
      n++;
      if ([-2, -1, 0, 1, 2].some((d) => dist(at(x, y + d), line) < 90)) hits++;
    }
  }
  if (hits / n < 0.75) return undefined;
  // Line width: run of line-coloured pixels inward from the top hit.
  let lw = 0;
  for (let d = -1; d <= Math.min(12, text.height / 2); d++) if (dist(at(cx, top + d), line) < 120) lw++;
  lw = Math.max(1, lw);
  // Corner radius: how far along the top edge from the left end the line starts.
  let rad = 0;
  while (rad < (bottom - top) / 2 && dist(at(l + rad, top + lw / 2), line) >= 90) rad++;
  return { rect: { left: l, top, width: r - l, height: bottom - top }, color: toHex(line), fill: toHex(page), width: lw, radius: Math.min((bottom - top) / 2, rad * 1.7) };
}

/** Brand colours a backing panel may use, most on-brand first. */
export interface BrandInks { primary?: string; secondary?: string; accent?: string; background?: string; text?: string }

/**
 * A backing for text of `ink` that must reach `need`: the first brand colour it reads on (ink kept), else the brand
 * colour (or near-black / white) with the ink that reads on it.
 */
export function pickBacking(ink: string, need: number, brand: BrandInks = {}): { background: string; ink: string; contrast: number } {
  const cands = [brand.primary, brand.background, brand.text, brand.secondary, brand.accent, "#111111", "#FFFFFF"].filter(isHex).map((c) => c.toUpperCase());
  for (const c of cands) {
    const k = contrastRatio(ink, c);
    if (k >= need) return { background: c, ink: ink.toUpperCase(), contrast: Math.round(k * 100) / 100 };
  }
  const bg = backingFor(ink);
  const p = pickInk([ink, "#FFFFFF", "#111111", ...(isHex(brand.text) ? [brand.text] : [])], [bg], need);
  return { background: bg, ink: p.color.toUpperCase(), contrast: Math.round(p.contrast * 100) / 100 };
}

export interface LegibilityLayer extends GroundLayer {
  text?: string;
  motion?: unknown;
  style?: GroundLayer["style"] & { boxShadow?: string; borderRadius?: number; [k: string]: unknown };
}

export interface LegibilityOptions {
  frame: { width: number; height: number };
  plate?: { layer: GroundLayer; img: Img };
  /** Doc background colour (ground when nothing else is behind a layer). */
  background: string;
  brand?: BrandInks;
  /** The source static's own text colour per layer id: preferred when it reads on the real pixels. */
  sourceInks?: Record<string, string | undefined>;
  /** Logo ink per logo layer id (mean of its opaque pixels), for the tone report. */
  logoInks?: Record<string, string | undefined>;
}

export interface LegibilityResult<L> {
  layers: L[];
  warnings: string[];
  /** Layer ids whose colour changed, and backing shapes added (id of the shape). */
  recolored: string[];
  backings: string[];
  /**
   * Per logo layer: the luminance actually behind it and the logo tone that reads there ("light" = white / inverse
   * mark on a dark ground, "dark" = the coloured / dark mark on a light ground), and whether its current ink reads.
   */
  logos: { id: string; luminance: number; tone: "light" | "dark"; reads?: boolean }[];
}

/**
 * Every visible text layer must read on the pixels actually behind it: the plate's 10th / 90th luminance
 * percentiles AND its texture (edge density) count, not just a mean colour. Per layer:
 *  1. the source's own text colour when it reaches the target on that ground (textured grounds ask for more);
 *  2. else the best of the current colour / white / brand text / near-black when one reaches it and the ground isn't
 *     very busy;
 *  3. else a backing panel right under the text in a brand colour the ink reads on (deterministic).
 * Logos aren't recoloured: the result says which tone reads (the caller picks the brand vs inverse file).
 * Pure apart from the plate pixels passed in; z order is renumbered when backings are inserted.
 */
export function legibilityPass<L extends LegibilityLayer>(input: L[], o: LegibilityOptions): LegibilityResult<L> {
  const layers: L[] = [...input].sort((a, b) => a.z - b.z).map((l) => ({ ...l, style: l.style ? { ...l.style } : l.style }) as L);
  const warnings: string[] = [], recolored: string[] = [], backings: string[] = [];
  const minSide = Math.min(o.frame.width, o.frame.height);
  const ids = new Set(layers.map((l) => l.id));
  const renumber = () => layers.forEach((l, i) => (l.z = i));
  renumber();
  for (const l of [...layers]) {
    if (l.kind !== "text" || l.visible === false || !l.text?.trim() || !isHex(l.style?.color)) continue;
    const g = groundOf(layers, l, o.frame, o.plate, o.background);
    const target = textTarget(l, minSide);
    const edge = g.kind === "plate" ? g.edge ?? 0 : 0;
    const need = Math.min(7, requiredContrast(edge, target));
    const veryBusy = edge > LEGIBILITY.busy_edge;
    const cur = l.style!.color!.toUpperCase();
    const src = o.sourceInks?.[l.id];
    const set = (c: string, why: string) => {
      if (c.toUpperCase() === cur) return;
      l.style = { ...l.style, color: c.toUpperCase() };
      recolored.push(l.id);
      warnings.push(`${l.id}: ${cur} → ${c.toUpperCase()} (${why}).`);
    };
    if (!veryBusy) {
      if (isHex(src) && minContrast(src, g.colors) >= need) { set(src, `the source's colour reads on its ${g.kind}`); continue; }
      if (minContrast(cur, g.colors) >= need) continue;
      const fix = inkFor(cur, g.colors, need, o.brand?.text);
      if (fix.contrast >= need) { set(fix.color, `${cur} didn't read on its ${g.kind} (${g.colors.join("/")})`); continue; }
    }
    // Busy or nothing reads: a backing panel right under the text.
    const ink = isHex(src) ? src : cur;
    const b = pickBacking(ink, target, o.brand);
    const fontPx = ((l.style?.fontSize ?? 3) / 100) * minSide;
    const padX = ((fontPx * 0.45) / o.frame.width) * 100, padY = ((fontPx * 0.3) / o.frame.height) * 100;
    let id = `${l.id}-backing`, k = 2;
    while (ids.has(id)) id = `${l.id}-backing-${k++}`;
    ids.add(id);
    const h = l.box.h + 2 * padY;
    const shape = {
      id, role: "shape", kind: "shape", z: 0, visible: true, opacity: 1, rotation: 0,
      box: { x: r3(l.box.x - padX), y: r3(l.box.y - padY), w: r3(l.box.w + 2 * padX), h: r3(h) },
      ...(l.motion ? { motion: l.motion } : {}),
      style: { background: b.background, borderRadius: r3(Math.min(100, ((fontPx * 0.35) / minSide) * 100)) },
    } as unknown as L;
    layers.splice(layers.indexOf(l), 0, shape);
    renumber();
    backings.push(id);
    set(b.ink, `${veryBusy ? "very busy" : "unreadable"} ${g.kind} behind it; added a ${b.background} backing`);
    if (b.ink.toUpperCase() === cur) warnings.push(`${l.id}: added a ${b.background} backing (the ${g.kind} behind it is ${veryBusy ? "very busy" : "unreadable"}).`);
  }
  const logos: LegibilityResult<L>["logos"] = [];
  for (const l of layers) {
    if (l.role !== "logo" || l.kind !== "image" || l.visible === false) continue;
    const g = groundOf(layers, l, o.frame, o.plate, o.background);
    const lum = g.luminance ?? (g.colors.length ? g.colors.reduce((s, c) => s + relLuminance(c), 0) / g.colors.length : 0);
    const ink = o.logoInks?.[l.id];
    const light = (1.05 / (lum + 0.05)) >= (lum + 0.05) / (relLuminance("#111111") + 0.05);
    logos.push({ id: l.id, luminance: r3(lum), tone: light ? "light" : "dark",...(ink ? { reads: minContrast(ink, g.colors) >= 3 } : {}) });
  }
  return { layers, warnings, recolored, backings, logos };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Local pixel derivations (sharp). These never redraw anything: they crop, key and trim original pixels. */
import sharp from "sharp";
import type { BBox } from "./analysis";

export interface PixelRect { left: number; top: number; width: number; height: number }

/** 0..1000 box → pixel rect, padded by `pad` (fraction of the box size), clamped to the image. */
export function toPixelRect(b: BBox, w: number, h: number, pad: number | [number, number] = 0): PixelRect {
  const [px, py] = typeof pad === "number" ? [pad, pad] : pad;
  const bw = ((b[2] - b[0]) / 1000) * w;
  const bh = ((b[3] - b[1]) / 1000) * h;
  const x0 = Math.max(0, Math.floor((b[0] / 1000) * w - bw * px));
  const y0 = Math.max(0, Math.floor((b[1] / 1000) * h - bh * py));
  const x1 = Math.min(w, Math.ceil((b[2] / 1000) * w + bw * px));
  const y1 = Math.min(h, Math.ceil((b[3] / 1000) * h + bh * py));
  return { left: x0, top: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

export async function imageSize(file: string | Buffer): Promise<{ width: number; height: number }> {
  const m = await sharp(file).metadata();
  return { width: m.width ?? 0, height: m.height ?? 0 };
}

export async function cropPng(file: string | Buffer, r: PixelRect): Promise<Buffer> {
  return sharp(file).extract(r).png().toBuffer();
}

/** Trim fully transparent borders (alpha <= 8) of an RGBA image, keeping a small margin. */
export async function trimAlpha(buf: Buffer, margin = 6): Promise<{ buffer: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * c + 3]! > 8) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) throw new Error("cutout is empty (fully transparent)");
  const left = Math.max(0, x0 - margin), top = Math.max(0, y0 - margin);
  const width = Math.min(w, x1 + margin + 1) - left, height = Math.min(h, y1 + margin + 1) - top;
  const out = await sharp(buf).extract({ left, top, width, height }).png().toBuffer();
  return { buffer: out, width, height };
}

/** Fraction of pixels with alpha > 128 (sanity check for cutouts). */
export async function opaqueFraction(buf: Buffer): Promise<number> {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let n = 0;
  for (let i = 3; i < data.length; i += info.channels) if (data[i]! > 128) n++;
  return n / (info.width * info.height);
}

/**
 * Key a logo off its background: the background is estimated per column from the crop's top and bottom rows
 * (interpolated vertically, so gradients behind the logo are handled), alpha from colour distance to that
 * background relative to the ink, colour un-premultiplied. Keeps the original logo pixels (no redraw).
 */
export async function keyLogo(crop: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(crop).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const px = (x: number, y: number) => [data[(y * w + x) * 3]!, data[(y * w + x) * 3 + 1]!, data[(y * w + x) * 3 + 2]!];
  const rows = Math.max(1, Math.floor(h * 0.06));
  const avg = (x: number, ys: number[]) => [0, 1, 2].map((k) => ys.reduce((s, y) => s + px(x, y)[k]!, 0) / ys.length);
  const topRows = Array.from({ length: rows }, (_, i) => i);
  const botRows = Array.from({ length: rows }, (_, i) => h - 1 - i);
  // Smooth the per-column estimates horizontally (median of a window) so stray ink in a border row is ignored.
  const rawTop = Array.from({ length: w }, (_, x) => avg(x, topRows));
  const rawBot = Array.from({ length: w }, (_, x) => avg(x, botRows));
  const win = Math.max(3, Math.floor(w * 0.04));
  const smooth = (arr: number[][], x: number) => [0, 1, 2].map((k) => {
    const v: number[] = [];
    for (let i = Math.max(0, x - win); i <= Math.min(w - 1, x + win); i++) v.push(arr[i]![k]!);
    return v.sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
  });
  const top = Array.from({ length: w }, (_, x) => smooth(rawTop, x));
  const bot = Array.from({ length: w }, (_, x) => smooth(rawBot, x));
  const bgAt = (x: number, y: number) => { const t = h > 1 ? y / (h - 1) : 0; return [0, 1, 2].map((k) => top[x]![k]! * (1 - t) + bot[x]![k]! * t); };
  const dist = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);
  const ds: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ds.push(dist(px(x, y), bgAt(x, y)));
  const ink = [...ds].sort((a, b) => a - b)[Math.floor(ds.length * 0.97)]! || 1;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = px(x, y);
    const bg = bgAt(x, y);
    const a = Math.max(0, Math.min(1, (dist(p, bg) / ink - 0.15) / 0.75));
    const i = (y * w + x) * 4;
    for (let k = 0; k < 3; k++) out[i + k] = a > 0 ? Math.max(0, Math.min(255, Math.round(bg[k]! + (p[k]! - bg[k]!) / Math.max(a, 0.35)))) : 0;
    out[i + 3] = Math.round(a * 255);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

/**
 * Drop small disconnected islands from a cutout (stray text fragments caught by a padded crop):
 * connected components of alpha > 32 smaller than `minFrac` of the largest component are made transparent.
 */
export async function removeSmallComponents(buf: Buffer, minFrac = 0.03): Promise<{ buffer: Buffer; removed: number }> {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  const label = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== -1 || data[i * c + 3]! <= 32) continue;
    const id = sizes.length;
    let n = 0;
    label[i] = id;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      n++;
      const x = p % w, y = (p - x) / w;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (label[q] === -1 && data[q * c + 3]! > 32) { label[q] = id; stack.push(q); }
      }
    }
    sizes.push(n);
  }
  if (!sizes.length) return { buffer: buf, removed: 0 };
  const max = Math.max(...sizes);
  const keep = sizes.map((s) => s >= max * minFrac);
  let removed = 0;
  for (let i = 0; i < w * h; i++) {
    const l = label[i]!;
    if (l >= 0 && !keep[l]) { data[i * c + 3] = 0; removed++; }
  }
  // Also clear faint alpha (<=32) that is not adjacent to kept pixels: leave as is (edge antialiasing).
  const out = await sharp(data, { raw: { width: w, height: h, channels: c } }).png().toBuffer();
  return { buffer: out, removed };
}

/** Bounding rect of the "on" pixels of a mask (alpha if the mask has varying alpha, else luminance > 127). */
export async function maskRect(file: string | Buffer): Promise<PixelRect | undefined> {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  let alphaVaries = false;
  for (let i = 3; i < data.length; i += c * 97) if (data[i]! < 250) { alphaVaries = true; break; }
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * c;
    const on = alphaVaries ? data[i + 3]! > 127 : (data[i]! + data[i + 1]! + data[i + 2]!) / 3 > 127;
    if (on) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return undefined;
  return { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** Pad a pixel rect by fractions of its size (clamped to w x h). */
export function padRect(r: PixelRect, w: number, h: number, px: number, py = px): PixelRect {
  const left = Math.max(0, Math.floor(r.left - r.width * px));
  const top = Math.max(0, Math.floor(r.top - r.height * py));
  const right = Math.min(w, Math.ceil(r.left + r.width * (1 + px)));
  const bottom = Math.min(h, Math.ceil(r.top + r.height * (1 + py)));
  return { left, top, width: right - left, height: bottom - top };
}

export interface SamInstance { url: string; score: number; box?: [number, number, number, number] }

/** Instances from a fal-ai/sam-3/image response (masks + metadata boxes [cx,cy,w,h] normalised). */
export function samInstances(data: unknown, minScore = 0.5): SamInstance[] {
  const d = data as { masks?: { url: string }[]; metadata?: { index?: number; score?: number; box?: number[] }[]; boxes?: (number[] | null)[]; scores?: (number | null)[] } | undefined;
  if (!d?.masks?.length) return [];
  const out: SamInstance[] = [];
  d.masks.forEach((mk, i) => {
    const box = (d.boxes?.[i] ?? d.metadata?.[i]?.box) as number[] | undefined | null;
    const score = d.scores?.[i] ?? d.metadata?.[i]?.score ?? 1;
    out.push({ url: mk.url, score, box: box && box.length === 4 ? (box as SamInstance["box"]) : undefined });
  });
  const best = Math.max(0, ...out.map((o) => o.score));
  return out.filter((o) => o.score >= Math.min(minScore, best)).sort((a, b) => b.score - a.score);
}

/** Union of normalised [cx,cy,w,h] boxes as a pixel rect. */
export function unionRect(boxes: [number, number, number, number][], w: number, h: number): PixelRect {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const [cx, cy, bw, bh] of boxes) {
    x0 = Math.min(x0, cx - bw / 2); y0 = Math.min(y0, cy - bh / 2);
    x1 = Math.max(x1, cx + bw / 2); y1 = Math.max(y1, cy + bh / 2);
  }
  const left = Math.max(0, Math.floor(x0 * w)), top = Math.max(0, Math.floor(y0 * h));
  return { left, top, width: Math.max(1, Math.min(w, Math.ceil(x1 * w)) - left), height: Math.max(1, Math.min(h, Math.ceil(y1 * h)) - top) };
}

/** Download instance masks and OR them into one greyscale w x h PNG. */
export async function unionMasks(urls: string[], w: number, h: number, f: typeof fetch = fetch): Promise<Buffer> {
  const acc = new Uint8Array(w * h);
  for (const u of urls) {
    const res = await f(u);
    if (!res.ok) throw new Error(`mask download failed (${res.status})`);
    const { data, info } = await sharp(Buffer.from(await res.arrayBuffer())).resize(w, h, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const c = info.channels;
    let alphaVaries = false;
    for (let i = 3; i < data.length; i += c * 97) if (data[i]! < 250) { alphaVaries = true; break; }
    for (let i = 0; i < w * h; i++) {
      const v = alphaVaries ? data[i * c + 3]! : Math.round((data[i * c]! + data[i * c + 1]! + data[i * c + 2]!) / 3);
      if (v > acc[i]!) acc[i] = v;
    }
  }
  return sharp(Buffer.from(acc), { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
}

/**
 * Combine a soft cutout with an instance mask of the same size: inside the eroded mask alpha is forced opaque
 * (fills holes), outside the dilated mask alpha is cleared (drops stray text/background), the band between keeps
 * the cutout's soft edge.
 */
export async function guideAlpha(cutout: Buffer, mask: Buffer, original: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(cutout).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  const orig = await sharp(original).resize(w, h, { fit: "fill" }).removeAlpha().raw().toBuffer();
  const base = () => sharp(mask).resize(w, h, { fit: "fill" }).greyscale().threshold(128);
  const inner = await base().erode(4).raw().toBuffer();
  const outer = await base().dilate(5).raw().toBuffer();
  const ic = inner.length / (w * h), oc = outer.length / (w * h);
  for (let i = 0; i < w * h; i++) {
    if (inner[i * ic]! > 127) {
      // Hole fill: the cutout's colour is unreliable where it was transparent; use the original pixels.
      if (data[i * c + 3]! < 128) for (let k = 0; k < 3; k++) data[i * c + k] = orig[i * 3 + k]!;
      data[i * c + 3] = 255;
    }
    else if (outer[i * oc]! < 128) data[i * c + 3] = 0;
  }
  return sharp(data, { raw: { width: w, height: h, channels: c } }).png().toBuffer();
}

/**
 * Grow a rect horizontally along its row band over columns that contain the mark's own ink colour, bridging gaps
 * up to 1.5x the rect height and never past [minX, maxX]: turns a logo-mark box into mark + wordmark.
 */
export async function growInkRow(file: string, r: PixelRect, limits: { minX?: number; maxX?: number } = {}): Promise<PixelRect> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const y0 = Math.max(0, Math.floor(r.top - r.height * 0.1)), y1 = Math.min(h, Math.ceil(r.top + r.height * 1.1));
  const px = (x: number, y: number) => [data[(y * w + x) * 3]!, data[(y * w + x) * 3 + 1]!, data[(y * w + x) * 3 + 2]!];
  const d = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);
  // Background: the row just above the band; ink: the mark pixels farthest from it.
  const above = Math.max(0, y0 - 3);
  const bgS: number[][] = [];
  for (let x = r.left; x < r.left + r.width; x++) bgS.push(px(x, above));
  const med = (arr: number[][], i: number) => arr.map((p) => p[i]!).sort((a, b) => a - b)[Math.floor(arr.length / 2)]!;
  const bg = [med(bgS, 0), med(bgS, 1), med(bgS, 2)];
  const markPx: number[][] = [];
  for (let y = r.top; y < r.top + r.height; y++) for (let x = r.left; x < r.left + r.width; x++) markPx.push(px(x, y));
  markPx.sort((p, q) => d(q, bg) - d(p, bg));
  const top = markPx.slice(0, Math.max(1, Math.floor(markPx.length * 0.1)));
  const ink = [med(top, 0), med(top, 1), med(top, 2)];
  const inkCol = (x: number) => {
    for (let y = y0; y < y1; y++) { const p = px(x, y); if (d(p, ink) < 130 && d(p, bg) > 60) return true; }
    return false;
  };
  const gap = Math.ceil(r.height * 1.5);
  const maxX = Math.min(w - 1, limits.maxX ?? w - 1), minX = Math.max(0, limits.minX ?? 0);
  let right = r.left + r.width - 1, miss = 0;
  for (let x = right + 1; x <= maxX && miss <= gap; x++) { if (inkCol(x)) { right = x; miss = 0; } else miss++; }
  let left = r.left; miss = 0;
  for (let x = left - 1; x >= minX && miss <= gap; x--) { if (inkCol(x)) { left = x; miss = 0; } else miss++; }
  return { left, top: r.top, width: right - left + 1, height: r.height };
}

/**
 * Remove the background-coloured halo a matte leaves on a cutout: the alpha edge is pulled in by `px` pixels and
 * softened, and edge pixels take the colour of the nearest solid interior (no new detail is invented).
 */
export async function defringe(buf: Buffer, px = 2): Promise<Buffer> {
  const img = sharp(buf).ensureAlpha();
  const { width: w, height: h } = await img.metadata().then((m) => ({ width: m.width!, height: m.height! }));
  const alpha = await sharp(buf).ensureAlpha().extractChannel(3).erode(px).blur(0.8).raw().toBuffer();
  const rgb = await sharp(buf).removeAlpha().raw().toBuffer();
  const a0 = await sharp(buf).ensureAlpha().extractChannel(3).raw().toBuffer();
  // Interior colour: RGB of pixels that are solid, spread outwards by a few dilation passes (nearest-solid fill).
  const fill = Buffer.from(rgb);
  const solid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) solid[i] = a0[i]! > 240 ? 1 : 0;
  for (let pass = 0; pass < px + 4; pass++) {
    const next = Uint8Array.from(solid);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (solid[i]) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (solid[j]) { for (let k = 0; k < 3; k++) fill[i * 3 + k] = fill[j * 3 + k]!; next[i] = 1; break; }
      }
    }
    solid.set(next);
  }
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const edge = a0[i]! <= 240;
    for (let k = 0; k < 3; k++) out[i * 4 + k] = edge ? fill[i * 3 + k]! : rgb[i * 3 + k]!;
    out[i * 4 + 3] = Math.min(a0[i]!, alpha[i]!);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

export const overlaps = (a: PixelRect, b: PixelRect) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/**
 * Blank rectangles with the median colour of a ring just outside each one, feathered, so an edit model sees no
 * text or product there (it only has to blend soft patches).
 */
export type BlankRect = PixelRect & { fill?: "ring" | "page" };

/** Most common colour of the image (5-bit quantised), i.e. the page background of a mostly-flat design. */
function pageColour(data: Buffer, w: number, h: number): number[] {
  const counts = new Map<number, number>();
  for (let i = 0; i < w * h; i += 7) {
    const k = ((data[i * 3]! >> 3) << 10) | ((data[i * 3 + 1]! >> 3) << 5) | (data[i * 3 + 2]! >> 3);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const k = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  return [((k >> 10) & 31) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4];
}

export async function blankRegions(file: string, rects: BlankRect[]): Promise<Buffer> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const out = Buffer.from(data);
  const mask = new Uint8Array(w * h);
  const page = pageColour(data, w, h);
  for (const r of rects) {
    const ring: number[][] = [];
    const m = Math.max(4, Math.round(Math.min(r.width, r.height) * 0.08));
    for (let y = Math.max(0, r.top - m); y < Math.min(h, r.top + r.height + m); y++) for (let x = Math.max(0, r.left - m); x < Math.min(w, r.left + r.width + m); x++) {
      const inside = x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height;
      if (!inside && (x + y) % 3 === 0) ring.push([data[(y * w + x) * 3]!, data[(y * w + x) * 3 + 1]!, data[(y * w + x) * 3 + 2]!]);
    }
    const med = (k: number) => ring.map((p) => p[k]!).sort((a, b) => a - b)[Math.floor(ring.length / 2)] ?? 255;
    const c = r.fill === "page" ? page : [med(0), med(1), med(2)];
    for (let y = r.top; y < Math.min(h, r.top + r.height); y++) for (let x = r.left; x < Math.min(w, r.left + r.width); x++) {
      const i = y * w + x;
      for (let k = 0; k < 3; k++) out[i * 3 + k] = c[k]!;
      mask[i] = 255;
    }
  }
  // Feather: blend the filled image over the original with a blurred mask.
  const soft = await sharp(Buffer.from(mask), { raw: { width: w, height: h, channels: 1 } }).blur(Math.max(2, w / 200)).raw().toBuffer();
  const res = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const a = Math.max(soft[i]!, mask[i]!) / 255;
    for (let k = 0; k < 3; k++) res[i * 3 + k] = Math.round(out[i * 3 + k]! * a + data[i * 3 + k]! * (1 - a));
  }
  return sharp(res, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

/** Text regions from fal-ai/florence-2-large/ocr-with-region ({results:{quad_boxes:[{x,y,w,h,label}]}}), in pixels. */
export function ocrRegions(data: unknown): (PixelRect & { label: string })[] {
  const q = (data as { results?: { quad_boxes?: { x: number; y: number; w: number; h: number; label?: string }[] } } | undefined)?.results?.quad_boxes;
  if (!Array.isArray(q)) return [];
  return q
    .filter((b) => [b.x, b.y, b.w, b.h].every((n) => typeof n === "number" && Number.isFinite(n)) && b.w > 1 && b.h > 1)
    .map((b) => ({ left: Math.max(0, Math.floor(b.x)), top: Math.max(0, Math.floor(b.y)), width: Math.ceil(b.w), height: Math.ceil(b.h), label: String(b.label ?? "").replace(/<\/?s>/g, "").trim() }));
}

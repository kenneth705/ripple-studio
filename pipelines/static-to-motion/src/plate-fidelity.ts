/**
 * Plate fidelity: does a generated background plate still show the SOURCE static's background (minus its text,
 * logo and product)? Purely local (sharp on small thumbnails), deterministic, no fal calls.
 *
 * The edit model sometimes returns something else: an inverted plate (black page with white rings → white page with
 * black rings), a different palette, or a plate that dropped the non-text graphics (badges, pills, icons). Compared
 * outside the excluded boxes (text / logo / product, in source pixels):
 *
 *  - alignment: the source spans the plate's full width (outpaint extended the height) or full height (outpaint
 *    extended the width); the offset with the smallest difference wins.
 *  - corr: luminance correlation (Pearson) of the two thumbnails; the inverted source's correlation is -corr.
 *  - inversion: the plate's mean luminance sits where the inverted source's would (and far from the source's), or
 *    the plate correlates clearly with the inverted source.
 *  - colour drift: mean colour distance of the two thumbnails (cell means, blurred).
 *  - dropped graphics: cells where the source has something that isn't the page (a pill, a badge, an icon) and the
 *    plate shows the page colour instead (each cell may match any neighbour, so a small shift isn't a drop); a
 *    connected group of such cells bigger than `dropArea` of the frame is a dropped element.
 *
 * `deterministicPlate`: the fallback when the model's plate fails twice: the source itself with the excluded boxes
 * filled from their surroundings (feathered), so the master is never built on a wrong plate.
 */
import sharp from "sharp";
import { blankRegions, type BlankRect, type PixelRect } from "./image";

export type PlateVerdict = "ok" | "inverted" | "drifted" | "dropped_graphics";

export interface PlateCheck {
  ok: boolean;
  verdict: PlateVerdict;
  /** Luminance correlation with the source outside the excluded boxes (-1..1; the inverted source scores -corr). */
  corr: number;
  /** Mean luminance (0..255) of source and plate outside the excluded boxes. */
  source_luma: number;
  plate_luma: number;
  /** Mean per-cell colour distance (0..441). */
  color_delta: number;
  /** Fraction of compared cells whose colour changed clearly. */
  changed: number;
  /** Source elements missing from the plate: rects in source pixels with their share of the frame. */
  dropped: { rect: PixelRect; area: number }[];
  /** Where the source sits in the plate (plate pixels). */
  align: { left: number; top: number; width: number; height: number; fit: "width" | "height" };
  /** Plain-language reason when not ok. */
  reason?: string;
}

export interface PlateCheckOptions {
  /** Thumbnail width of the source (default 96). */
  thumb?: number;
  /** Mean colour distance above which the plate drifted (default 70). */
  maxColorDelta?: number;
  /** Changed-cell fraction above which the plate drifted (default 0.22). */
  maxChanged?: number;
  /** A dropped element at least this share of the frame fails the check (default 0.002). */
  dropArea?: number;
}

const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

interface Thumb { data: Buffer; w: number; h: number }
async function thumb(img: string | Buffer, w: number, h: number): Promise<Thumb> {
  const data = await sharp(img).removeAlpha().resize(w, h, { fit: "fill" }).blur(0.6).raw().toBuffer();
  return { data, w, h };
}

/** Page colour of a thumbnail: the most common coarse colour bucket (median of it). */
function pageColour(t: Thumb, mask: Uint8Array): [number, number, number] {
  const buckets = new Map<number, number[][]>();
  for (let i = 0; i < t.w * t.h; i++) {
    if (!mask[i]) continue;
    const c = [t.data[i * 3]!, t.data[i * 3 + 1]!, t.data[i * 3 + 2]!];
    const k = (c[0]! >> 5) * 64 + (c[1]! >> 5) * 8 + (c[2]! >> 5);
    const b = buckets.get(k) ?? [];
    b.push(c);
    buckets.set(k, b);
  }
  const best = [...buckets.values()].sort((a, b) => b.length - a.length)[0] ?? [[0, 0, 0]];
  const med = (k: number) => best.map((p) => p[k]!).sort((a, b) => a - b)[best.length >> 1]!;
  return [med(0), med(1), med(2)];
}

/**
 * Compare a generated plate with the source static outside `exclude` (source pixels). `sourceSize` = the source's
 * pixel size (the space `exclude` is in).
 */
export async function checkPlateFidelity(source: string | Buffer, plate: string | Buffer, exclude: PixelRect[], o: PlateCheckOptions = {}): Promise<PlateCheck> {
  const sm = await sharp(source).metadata();
  const pm = await sharp(plate).metadata();
  const SW = sm.width!, SH = sm.height!, PW = pm.width!, PH = pm.height!;
  const tw = o.thumb ?? 96;
  const th = Math.max(8, Math.round((SH / SW) * tw));
  const src = await thumb(source, tw, th);
  // Mask: 1 = compare (outside every excluded box, grown by a thumbnail pixel).
  const mask = new Uint8Array(tw * th).fill(1);
  const sx = tw / SW, sy = th / SH;
  for (const r of exclude) {
    const x0 = Math.max(0, Math.floor(r.left * sx) - 1), y0 = Math.max(0, Math.floor(r.top * sy) - 1);
    const x1 = Math.min(tw, Math.ceil((r.left + r.width) * sx) + 1), y1 = Math.min(th, Math.ceil((r.top + r.height) * sy) + 1);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask[y * tw + x] = 0;
  }
  // Plate at the same scale: full width (outpaint extended the height) or full height (extended the width).
  const candidates: { fit: "width" | "height"; t: Thumb; range: number }[] = [];
  const phW = Math.max(th, Math.round((PH / PW) * tw));
  candidates.push({ fit: "width", t: await thumb(plate, tw, phW), range: phW - th });
  const pwH = Math.max(tw, Math.round((PW / PH) * th));
  if (pwH > tw) candidates.push({ fit: "height", t: await thumb(plate, pwH, th), range: pwH - tw });
  let best = { score: Infinity, fit: "width" as "width" | "height", t: candidates[0]!.t, off: 0 };
  for (const c of candidates) {
    for (let off = 0; off <= c.range; off++) {
      let s = 0, n = 0;
      for (let y = 0; y < th; y += 2) for (let x = 0; x < tw; x += 2) {
        const i = y * tw + x;
        if (!mask[i]) continue;
        const j = c.fit === "width" ? (y + off) * c.t.w + x : y * c.t.w + x + off;
        s += Math.abs(luma(src.data[i * 3]!, src.data[i * 3 + 1]!, src.data[i * 3 + 2]!) - luma(c.t.data[j * 3]!, c.t.data[j * 3 + 1]!, c.t.data[j * 3 + 2]!));
        n++;
      }
      // Inversions score badly at every offset; the alignment then is just the least-bad one (the verdict fails anyway).
      if (n && s / n < best.score) best = { score: s / n, fit: c.fit, t: c.t, off };
    }
  }
  const P = best.t;
  const pAt = (x: number, y: number) => (best.fit === "width" ? (Math.min(P.h - 1, Math.max(0, y + best.off)) * P.w + Math.min(P.w - 1, Math.max(0, x))) : (Math.min(P.h - 1, Math.max(0, y)) * P.w + Math.min(P.w - 1, Math.max(0, x + best.off))));

  // Global statistics outside the mask.
  let n = 0, ms = 0, mp = 0;
  const ls: number[] = [], lp: number[] = [];
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const i = y * tw + x;
    if (!mask[i]) continue;
    const j = pAt(x, y);
    const a = luma(src.data[i * 3]!, src.data[i * 3 + 1]!, src.data[i * 3 + 2]!), b = luma(P.data[j * 3]!, P.data[j * 3 + 1]!, P.data[j * 3 + 2]!);
    ls.push(a); lp.push(b); ms += a; mp += b; n++;
  }
  ms /= Math.max(1, n); mp /= Math.max(1, n);
  let cov = 0, vs = 0, vp = 0;
  for (let k = 0; k < n; k++) { cov += (ls[k]! - ms) * (lp[k]! - mp); vs += (ls[k]! - ms) ** 2; vp += (lp[k]! - mp) ** 2; }
  const corr = vs > 1e-6 && vp > 1e-6 ? cov / Math.sqrt(vs * vp) : vs <= 1e-6 && vp <= 1e-6 ? 1 : 0;

  // Cells (3×3 thumbnail px): colour change and dropped elements (source ≠ page, plate ≈ page, no neighbour match).
  const C = 3, cw = Math.floor(tw / C), ch = Math.floor(th / C);
  const page = pageColour(src, mask);
  const cellMean = (t: Thumb, cx: number, cy: number, plateSide: boolean): number[] | undefined => {
    let r = 0, g = 0, b = 0, k = 0;
    for (let y = cy * C; y < cy * C + C; y++) for (let x = cx * C; x < cx * C + C; x++) {
      if (!plateSide && !mask[y * tw + x]) continue;
      const i = plateSide ? pAt(x, y) : y * tw + x;
      r += t.data[i * 3]!; g += t.data[i * 3 + 1]!; b += t.data[i * 3 + 2]!; k++;
    }
    return k >= (plateSide ? 1 : 6) ? [r / k, g / k, b / k] : undefined;
  };
  const d3 = (a: number[], b: number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
  const dropped = new Uint8Array(cw * ch);
  let cells = 0, changed = 0, delta = 0;
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    const s = cellMean(src, cx, cy, false);
    if (!s) continue;
    const p = cellMean(P, cx, cy, true)!;
    cells++;
    delta += d3(s, p);
    // Best match among the 3×3 neighbourhood: a small shift of the plate is not a change.
    let near = Infinity;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
      near = Math.min(near, d3(s, cellMean(P, nx, ny, true)!));
    }
    if (near > 60) {
      changed++;
      if (d3(s, page) > 60 && d3(p, page) < 45) dropped[cy * cw + cx] = 1;
    }
  }
  const color_delta = cells ? delta / cells : 0;
  const changedFrac = cells ? changed / cells : 0;
  // Connected groups of dropped cells.
  const groups: { rect: PixelRect; area: number }[] = [];
  const seen = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) {
    if (!dropped[i] || seen[i]) continue;
    const st = [i];
    seen[i] = 1;
    let x0 = cw, y0 = ch, x1 = -1, y1 = -1, k = 0;
    while (st.length) {
      const c = st.pop()!;
      const x = c % cw, y = (c - x) / cw;
      k++;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]] as const) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        const j = ny * cw + nx;
        if (dropped[j] && !seen[j]) { seen[j] = 1; st.push(j); }
      }
    }
    const area = k / (cw * ch);
    groups.push({ rect: { left: Math.round((x0 * C) / sx), top: Math.round((y0 * C) / sy), width: Math.round(((x1 - x0 + 1) * C) / sx), height: Math.round(((y1 - y0 + 1) * C) / sy) }, area: Math.round(area * 10000) / 10000 });
  }
  const dropArea = o.dropArea ?? 0.002;
  const big = groups.filter((g) => g.area >= dropArea).sort((a, b) => b.area - a.area);

  const sc = best.fit === "width" ? PW / tw : PH / th;
  const align = best.fit === "width"
    ? { left: 0, top: Math.round(best.off * sc), width: PW, height: Math.round(th * sc), fit: "width" as const }
    : { left: Math.round(best.off * sc), top: 0, width: Math.round(tw * sc), height: PH, fit: "height" as const };
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const base = { corr: r2(corr), source_luma: Math.round(ms), plate_luma: Math.round(mp), color_delta: Math.round(color_delta), changed: r2(changedFrac), dropped: big, align };

  // Inversion: the plate's brightness is where the inverted source's would be, far from the source's own; or the
  // plate clearly follows the inverted source's pattern.
  const invLuma = 255 - ms;
  const inverted = (Math.abs(mp - ms) > 90 && Math.abs(mp - invLuma) < 45) || (corr < -0.25 && -corr > 0.25);
  if (inverted) return { ok: false, verdict: "inverted", ...base, reason: `the plate is inverted (source brightness ${Math.round(ms)}, plate ${Math.round(mp)}, correlation ${r2(corr)})` };
  if (color_delta > (o.maxColorDelta ?? 70) || changedFrac > (o.maxChanged ?? 0.22))
    return { ok: false, verdict: "drifted", ...base, reason: `the plate's colours drifted from the source (mean difference ${Math.round(color_delta)}, ${Math.round(changedFrac * 100)}% of the background changed)` };
  if (big.length) return { ok: false, verdict: "dropped_graphics", ...base, reason: `the plate dropped ${big.length} graphic element${big.length > 1 ? "s" : ""} the source shows (largest ${Math.round(big[0]!.area * 1000) / 10}% of the frame)` };
  return { ok: true, verdict: "ok", ...base };
}

/** The fallback plate: the source with `rects` (text, logo, product; source pixels) filled from their surroundings. */
export async function deterministicPlate(source: string, rects: BlankRect[]): Promise<Buffer> {
  return blankRegions(source, rects.map((r) => ({ ...r, fill: "ring" as const })));
}

/** Plate prompt for the retry after a failed fidelity check: keep everything that isn't text, exactly. */
export const STRICT_PLATE_PROMPT = (description: string) =>
  `This is an advertisement with its text, logo and product blanked out as soft patches. ` +
  `Keep the background EXACTLY as it is: the same colours (do not invert or change light and dark), the same page colour, ` +
  `the same shapes, lines, rings, patterns, pills, badges, icons, glows and their positions (${description || "as shown"}). ` +
  `Only fill the blank patches so they blend invisibly with what surrounds them and remove any remaining letters or words. ` +
  `Extend the background naturally to fill a tall 9:16 frame. Do not add anything new.`;

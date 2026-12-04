/**
 * Legibility by construction (pure, browser-safe). Measures the background under a text block and picks the text
 * tone and the lightest treatment that makes the copy readable:
 *
 *   none    calm ground with enough contrast: the layout is left exactly as authored
 *   shadow  nearly there: a soft halo/shadow lifts the type off a mildly textured ground
 *   scrim   busy or low-contrast: a soft gradient band (light behind dark type, plum-black behind light type)
 *   panel   very busy: a tinted, slightly frosted card behind the copy block
 *
 * Contrast follows WCAG 2.x (relative luminance, ratio (L1 + 0.05) / (L2 + 0.05)). Worst case = the text against the
 * 10th / 90th luminance percentile of the ground, so a bright cloud behind dark type counts, not just the mean.
 * "Busy" = luminance spread or edge density above what reads as a calm ground (photographic plates, game scenes).
 */

export type Rgb = [number, number, number];
export type TextTone = "dark" | "light";
export type TextTreatment = "none" | "shadow" | "scrim" | "panel";
export const TREATMENT_ORDER: readonly TextTreatment[] = ["none", "shadow", "scrim", "panel"];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RegionStats {
  /** Mean relative luminance 0..1. */
  mean: number;
  /** 10th / 90th percentile relative luminance. */
  p10: number;
  p90: number;
  /** Standard deviation of sRGB luma (0..1): tonal spread. */
  std: number;
  /** Edge density 0..1: share of pixels with a visible luma step (> 0.06) 2 px away: texture / structure. */
  edge: number;
  /** Mean colour (sRGB 0..255) and the colours at the luminance percentiles. */
  mean_rgb: Rgb;
  p10_rgb: Rgb;
  p90_rgb: Rgb;
  samples: number;
}

export interface TreatmentDecision {
  tone: TextTone;
  /** Text colour per element for the chosen tone and backing (the first of its candidates that reads). */
  inks: Record<string, string>;
  treatment: TextTreatment;
  /** Opacity of the scrim / panel fill (0 for none/shadow). */
  strength: number;
  /** Worst-case contrast of the chosen tone on the raw ground, and after the treatment (estimate). */
  contrast_raw: number;
  contrast_after: number;
  busy: boolean;
}

/**
 * Thresholds, tuned on the demo plates (pixel-scale edge density of the light Rippling grounds incl. their halftone
 * grain: 0–0.08 under the main copy; the San Francisco game plate: 0.1–0.26).
 */
export const LEGIBILITY = {
  /** Contrast needed on a calm ground: WCAG AA body text 4.5:1, large display type 3:1. */
  target: 4.5,
  target_large: 3,
  /** Edge density that still reads as calm; above it every 0.01 of texture asks for 0.5 more contrast. */
  calm_edge: 0.03,
  edge_penalty: 50,
  /** Above this the ground is very busy: the copy gets a panel, not a fog. */
  busy_edge: 0.2,
  /** Weakest scrim used at all. */
  min_scrim: 0.5,
  /** Max scrim opacity before a panel reads better than a fog. */
  max_scrim: 0.82,
  /** A failing element within this share of its requirement on a calm-ish ground gets a soft shadow instead of a scrim. */
  shadow_band: 0.85,
} as const;

export function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const lin = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

/** WCAG relative luminance of an sRGB colour (0..255 channels or #rrggbb). */
export function relLuminance(c: Rgb | string): number {
  const [r, g, b] = typeof c === "string" ? hexToRgb(c) : c;
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio of two relative luminances (order-free), 1..21. */
export function contrastOfLuminance(a: number, b: number): number {
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

export function contrastRatio(a: Rgb | string, b: Rgb | string): number {
  return contrastOfLuminance(relLuminance(a), relLuminance(b));
}

/** sRGB alpha blend of `top` over `under`. */
export function blend(under: Rgb, top: Rgb, alpha: number): Rgb {
  return [0, 1, 2].map((i) => under[i]! * (1 - alpha) + top[i]! * alpha) as Rgb;
}

const EDGE_D = 2;
const EDGE_STEP = 0.06;

/**
 * Stats of `rect` (pixel coords, clamped to the image) in a packed RGB/RGBA buffer `w`×`h` with `channels` per pixel.
 * Strides so at most ~40k pixels are visited.
 */
export function regionStats(buf: Uint8Array | Buffer, w: number, h: number, channels: number, rect: Rect): RegionStats {
  const x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(w, Math.ceil(rect.x + rect.w)), y1 = Math.min(h, Math.ceil(rect.y + rect.h));
  if (x1 - x0 < 2 || y1 - y0 < 2) throw new Error(`region outside the image: ${JSON.stringify(rect)} in ${w}x${h}`);
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 40000)));
  const lums: { l: number; i: number }[] = [];
  let sumR = 0, sumG = 0, sumB = 0, sumY = 0, sumY2 = 0, edge = 0, edgeN = 0, n = 0;
  const luma = (i: number) => (0.2126 * buf[i]! + 0.7152 * buf[i + 1]! + 0.0722 * buf[i + 2]!) / 255;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * w + x) * channels;
      const r = buf[i]!, g = buf[i + 1]!, b = buf[i + 2]!;
      const yv = luma(i);
      sumR += r; sumG += g; sumB += b; sumY += yv; sumY2 += yv * yv; n++;
      lums.push({ l: relLuminance([r, g, b]), i });
      // Edge density: share of samples with a visible luma step to the pixel EDGE_D px right / below (structure such
      // as towers, foliage, window grids), at pixel scale rather than stride scale. Smooth gradients score ~0.
      if (x + EDGE_D < x1) { edge += Math.abs(yv - luma(i + EDGE_D * channels)) > EDGE_STEP ? 1 : 0; edgeN++; }
      if (y + EDGE_D < y1) { edge += Math.abs(yv - luma(i + EDGE_D * w * channels)) > EDGE_STEP ? 1 : 0; edgeN++; }
    }
  }
  lums.sort((a, b) => a.l - b.l);
  const at = (q: number) => lums[Math.min(lums.length - 1, Math.max(0, Math.round(q * (lums.length - 1))))]!;
  const px = (i: number): Rgb => [buf[i]!, buf[i + 1]!, buf[i + 2]!];
  const meanY = sumY / n;
  const lo = at(0.1), hi = at(0.9);
  return {
    mean: lums.reduce((s, v) => s + v.l, 0) / n,
    p10: lo.l,
    p90: hi.l,
    std: Math.sqrt(Math.max(0, sumY2 / n - meanY * meanY)),
    edge: edgeN ? edge / edgeN : 0,
    mean_rgb: [sumR / n, sumG / n, sumB / n].map(Math.round) as Rgb,
    p10_rgb: px(lo.i),
    p90_rgb: px(hi.i),
    samples: n,
  };
}

/** Worst-case contrast of `text` on a ground described by `s` (against its darkest and brightest decile). */
export function worstContrast(text: Rgb | string, s: Pick<RegionStats, "p10" | "p90">): number {
  const lt = relLuminance(text);
  return Math.min(contrastOfLuminance(lt, s.p10), contrastOfLuminance(lt, s.p90));
}

/** Contrast a ground of this texture needs: 4.5:1 on a calm ground, more as the edge density rises. */
export function requiredContrast(edge: number, target: number = LEGIBILITY.target): number {
  return target + LEGIBILITY.edge_penalty * Math.max(0, edge - LEGIBILITY.calm_edge);
}
export const isBusy = (s: Pick<RegionStats, "edge">) => s.edge > LEGIBILITY.calm_edge;
export const isVeryBusy = (s: Pick<RegionStats, "edge">) => s.edge > LEGIBILITY.busy_edge;

// ---------------------------------------------------------------------------
// Ink (text colour) against its backing
// ---------------------------------------------------------------------------

const toHex = (c: Rgb) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
/** sRGB mix of two #rrggbb colours (t = share of b). */
export function mixHex(a: string, b: string, t: number): string {
  return toHex(blend(hexToRgb(a), hexToRgb(b), t));
}

/**
 * Ink candidates for dark (brand) type, in preference order: the colour itself, then it darkened in steps (stays in
 * the brand's hue), then `fallbacks` (brand text colour) and near-black. Deduplicated.
 */
export function darkInks(color: string, ...fallbacks: (string | undefined)[]): string[] {
  const steps = [0, 0.15, 0.3, 0.45, 0.6].map((t) => (t ? mixHex(color, "#000000", t) : color.toLowerCase()));
  return [...steps, ...fallbacks.filter((f): f is string => !!f).map((f) => f.toLowerCase()), "#111111"].filter((c, i, a) => a.indexOf(c) === i);
}

/** Lowest contrast of `ink` against any of the backing colours. */
export function minContrast(ink: string, backings: (Rgb | string)[]): number {
  return Math.min(...backings.map((b) => contrastRatio(ink, b)));
}

/**
 * The first candidate that meets `need` against every backing colour; else (`floor`, e.g. the flat WCAG target when
 * `need` carries a texture penalty no colour can meet) the first that meets `floor`; else the candidate with the best
 * worst-case contrast. `ok` = `need` is met.
 */
export function pickInk(candidates: string[], backings: (Rgb | string)[], need: number, floor?: number): { color: string; contrast: number; ok: boolean; index: number } {
  if (!candidates.length) throw new Error("pickInk: no candidates");
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const scored = candidates.map((color, index) => ({ color, index, contrast: minContrast(color, backings) }));
  const hit = scored.find((c) => c.contrast >= need);
  if (hit) return { ...hit, contrast: r3(hit.contrast), ok: true };
  const fl = floor !== undefined ? scored.find((c) => c.contrast >= floor) : undefined;
  const best = fl ?? scored.reduce((a, c) => (c.contrast > a.contrast + 1e-9 ? c : a));
  return { ...best, contrast: r3(best.contrast), ok: false };
}

/** One text element over its ground: its colour in each tone. */
export interface ElementGround {
  element: string;
  stats: RegionStats;
  /**
   * Text colour in the dark (brand) tone, e.g. plum headline / ink body; or candidates in preference order (see
   * darkInks): the first that reads on the chosen backing is used.
   */
  dark: string | string[];
  /** Text colour in the light tone (default white). */
  light?: string;
  /** Large display type (headline ≥ ~60 px at 1080) needs 3:1 on a calm ground, body copy 4.5:1. */
  large?: boolean;
}

export interface DecideOptions {
  /** Scrim/panel fill per tone: behind dark text (light fill) and behind light text (dark fill). */
  fill_for_dark?: string;
  fill_for_light?: string;
  /** Force at least this treatment (QA boost). */
  min_treatment?: TextTreatment;
  /** Calm-ground contrast targets (default LEGIBILITY.target / target_large). */
  target?: number;
  target_large?: number;
}

/** The backing colours an element's type sits on: the ground's dark / bright decile, under a fill of `alpha`. */
export function backingColors(stats: Pick<RegionStats, "p10_rgb" | "p90_rgb">, fill?: Rgb, alpha = 0): Rgb[] {
  return alpha && fill ? [blend(stats.p10_rgb, fill, alpha), blend(stats.p90_rgb, fill, alpha)] : [stats.p10_rgb, stats.p90_rgb];
}

/**
 * Pick one tone + treatment for a copy block from its elements' grounds. Every element readable as authored → the
 * authored look (dark tone, none). Otherwise the tone with the better worst-element margin, and the lightest
 * treatment that makes every element meet its texture-adjusted requirement: a soft shadow when only slightly short on
 * a calm-ish ground, else the weakest scrim that does it, a panel on very busy grounds or when a scrim would need to
 * be nearly opaque. The ink is checked against the actual backing (plate, or scrim / panel fill over it): an element
 * with several dark candidates gets the first that reads there (e.g. a darkened brand orange on a white panel).
 */
export function decideTreatment(elements: ElementGround[], o: DecideOptions = {}): TreatmentDecision {
  if (!elements.length) throw new Error("decideTreatment: no elements");
  const target = o.target ?? LEGIBILITY.target;
  const fills: Record<TextTone, Rgb> = { dark: hexToRgb(o.fill_for_dark ?? "#ffffff"), light: hexToRgb(o.fill_for_light ?? "#140612") };
  const cands = (e: ElementGround, t: TextTone): string[] => (t === "dark" ? (Array.isArray(e.dark) ? e.dark : [e.dark]) : [e.light ?? "#ffffff"]);
  /** Element e in tone t under a fill of alpha: its ink, contrast and texture-adjusted requirement. */
  const evalEl = (e: ElementGround, t: TextTone, alpha: number) => {
    // Texture fades slower than linearly to the eye (strong edges stay visible through a light veil).
    const edge = alpha ? e.stats.edge * Math.sqrt(1 - alpha) : e.stats.edge;
    const flat = e.large ? (o.target_large ?? LEGIBILITY.target_large) : target;
    const need = requiredContrast(edge, flat);
    // On a texture no colour beats, keep the brand-most ink that still meets the flat WCAG target on the backing.
    const ink = pickInk(cands(e, t), backingColors(e.stats, fills[t], alpha), need, flat);
    return { ink: ink.color, contrast: ink.contrast, need };
  };
  /** Worst ratio contrast / required over the elements after a fill of alpha (1 = just meets). */
  const margin = (t: TextTone, alpha: number) => Math.min(...elements.map((e) => { const r = evalEl(e, t, alpha); return r.contrast / r.need; }));
  const worstC = (t: TextTone, alpha: number) => Math.min(...elements.map((e) => evalEl(e, t, alpha).contrast));
  const busy = elements.some((e) => isBusy(e.stats));
  const veryBusy = elements.some((e) => isVeryBusy(e.stats));
  const minIdx = TREATMENT_ORDER.indexOf(o.min_treatment ?? "none");
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const out = (tone: TextTone, treatment: TextTreatment, strength: number): TreatmentDecision => {
    const alpha = treatment === "scrim" || treatment === "panel" ? strength : 0;
    return {
      tone, treatment, strength: Math.round(strength * 100) / 100,
      inks: Object.fromEntries(elements.map((e) => [e.element, evalEl(e, tone, alpha).ink])),
      contrast_raw: r3(worstC(tone, 0)), contrast_after: r3(worstC(tone, alpha)), busy,
    };
  };

  if (minIdx === 0 && margin("dark", 0) >= 1) return out("dark", "none", 0);
  // The brand's dark tone unless light type is clearly better on this ground.
  const tone: TextTone = margin("light", 0) > margin("dark", 0) * 1.15 ? "light" : "dark";
  const panelA = tone === "dark" ? 0.86 : 0.74;
  if (minIdx >= 3 || veryBusy) return out(tone, "panel", panelA);
  if (minIdx <= 1 && margin(tone, 0) >= LEGIBILITY.shadow_band && !elements.some((e) => e.stats.edge > LEGIBILITY.calm_edge * 2)) return out(tone, "shadow", 0);
  // A scrim starts at min_scrim: a faint haze reads as a mistake, not a design choice.
  for (let a = Math.max(LEGIBILITY.min_scrim, minIdx >= 2 ? 0.6 : 0); a <= LEGIBILITY.max_scrim + 1e-9; a += 0.04) if (margin(tone, a) >= 1) return out(tone, "scrim", a);
  return out(tone, "panel", panelA);
}

/** Logo on a ground: brand (coloured) mark or the white inverse, plus a subtle backing when the ground is busy. */
export function decideLogo(s: RegionStats, o: { brand: string; inverse?: string; target?: number }): { tone: "brand" | "inverse"; backing: boolean; contrast: number } {
  const need = requiredContrast(s.edge, o.target ?? 3); // a logo is a graphic: WCAG non-text 3:1, more on texture
  const cb = worstContrast(o.brand, s);
  const ci = worstContrast(o.inverse ?? "#ffffff", s);
  const tone = cb >= need ? "brand" : ci > cb * 1.15 ? "inverse" : "brand";
  const c = tone === "brand" ? cb : ci;
  return { tone, backing: c < need, contrast: Math.round(c * 100) / 100 };
}

/**
 * Where a frame pixel lands on an image laid out with CSS `object-fit: cover` in a box (box in frame px), with
 * `object-position: posX% posY%`. Returns the image-space rect for a frame-space rect.
 */
export function coverMap(img: { w: number; h: number }, box: Rect, pos: { x: number; y: number } = { x: 50, y: 100 }) {
  const s = Math.max(box.w / img.w, box.h / img.h);
  const offX = box.x + (box.w - img.w * s) * (pos.x / 100);
  const offY = box.y + (box.h - img.h * s) * (pos.y / 100);
  return {
    scale: s,
    toImage: (r: Rect): Rect => ({ x: (r.x - offX) / s, y: (r.y - offY) / s, w: r.w / s, h: r.h / s }),
  };
}

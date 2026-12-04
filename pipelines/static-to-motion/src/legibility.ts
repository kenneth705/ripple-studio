/**
 * Legibility by construction for the static-to-motion template: at compose time, measure the actual background plate
 * where each aspect's copy block and logo land, and pick copy tone / backing / logo tone / background focus
 * (template variables copy_tone, copy_treatment, copy_scrim, logo_tone, logo_backing, bg_pos_y).
 *
 * The layout boxes mirror the template's per-aspect CSS (templates/static-to-motion/index.html `--ad-*` vars and the
 * brand type scale). The copy height is an estimate from the copy length (the template sizes the actual scrim/panel
 * from the laid-out block); the estimate errs tall so the sampled ground covers every line.
 */
import sharp from "sharp";
import { badgeCopy } from "./badge";
import {
  ASPECTS, backingColors, brandInk, coverMap, darkInks, decideLogo, effectiveTagline, decideTreatment, endCardInks, hexToRgb, mixHex, pickInk, regionStats, requiredContrast, TREATMENT_ORDER, type ElementGround, type QaInkCheck,
  type AspectRatio, type Manifest, type QaTextBox, type Rect, type RegionStats, type TextTreatment, type TreatmentDecision, type VariableValue,
} from "@ripple/core";

interface AspectLayout {
  copy: { l: number; t: number; w: number };
  head_fs: number;
  body_fs: number;
  body_shown: boolean;
  logo: Rect;
}

/** Mirrors index.html (--ad-copy-*, --ad-logo-*, --ad-head-fs) and brand.css type scale. Logo PNG is ~7:1. */
export const LAYOUT: Record<AspectRatio, AspectLayout> = {
  "9:16": { copy: { l: 84, t: 330, w: 1080 - 168 }, head_fs: 116, body_fs: 46, body_shown: true, logo: { x: 84, y: 196, w: 300, h: 43 } },
  "4:5": { copy: { l: 72, t: 64, w: 610 }, head_fs: 88, body_fs: 40, body_shown: true, logo: { x: 72, y: 1350 - 64 - 47, w: 330, h: 47 } },
  "1:1": { copy: { l: 64, t: 60, w: 560 }, head_fs: 80, body_fs: 36, body_shown: false, logo: { x: 64, y: 1080 - 56 - 39, w: 270, h: 39 } },
};

/**
 * Lines a text wraps to at font size `fs` in `w` px: greedy word wrap with an average glyph advance of `em` (Inter:
 * ~0.6 em bold display, ~0.52 em body). Errs on more lines (the sampled ground then covers every line).
 */
export function wrapLines(text: string, fs: number, w: number, em: number): number {
  const words = text.replace(/\*/g, "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const cap = w / (fs * em);
  let lines = 1, cur = 0;
  for (const word of words) {
    const len = [...word].length;
    if (cur === 0) cur = len;
    else if (cur + 1 + len <= cap) cur += 1 + len;
    else { lines++; cur = len; }
    while (cur > cap) { lines++; cur -= cap; }
  }
  return lines;
}
const lines = wrapLines;

/** Estimated frame-px boxes of the copy block's parts (headline, subhead, body, fine print) for one aspect. */
export function copyBoxes(m: Pick<Manifest, "brief">, aspect: AspectRatio): { element: string; rect: Rect }[] {
  const L = LAYOUT[aspect];
  const c = m.brief.approved_copy;
  const out: { element: string; rect: Rect }[] = [];
  let y = L.copy.t;
  const push = (element: string, text: string | undefined, fs: number, em: number, lh: number, after: number) => {
    const n = lines(text ?? "", fs, L.copy.w, em);
    if (!n) return;
    const h = n * fs * lh;
    out.push({ element, rect: { x: L.copy.l, y, w: L.copy.w, h } });
    y += h + after * fs;
  };
  push("headline", c.headline, L.head_fs, 0.6, 1.04, 0.32);
  push("subhead", c.subhead, L.body_fs, 0.53, 1.22, 0.62);
  if (L.body_shown) push("body", c.body, L.body_fs, 0.53, 1.22, 0.62);
  push("fine print", c.disclosure, 28, 0.5, 1.35, 0);
  return out;
}

export function unionRect(rs: Rect[]): Rect {
  const x0 = Math.min(...rs.map((r) => r.x)), y0 = Math.min(...rs.map((r) => r.y));
  const x1 = Math.max(...rs.map((r) => r.x + r.w)), y1 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export interface Plate {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

/** Decode a plate image to RGB at ≤ `maxW` px wide (enough for region statistics). */
export async function loadPlate(file: string, maxW = 720): Promise<Plate> {
  const { data, info } = await sharp(file).removeAlpha().resize({ width: maxW, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/** Stats of a frame-px rect over the plate as the template lays it out (#ad-bg-move inset -4%, cover, 50% posY%). */
export function plateStats(plate: Plate, aspect: AspectRatio, rect: Rect, posY: number, wash?: { rgb: [number, number, number]; alpha: number }): RegionStats {
  const { width: W, height: H } = ASPECTS[aspect];
  const map = coverMap({ w: plate.width, h: plate.height }, { x: -0.04 * W, y: -0.04 * H, w: 1.08 * W, h: 1.08 * H }, { x: 50, y: posY });
  // A few px of margin around the type: the ground right next to the letters matters too.
  const pad = 16;
  const r = map.toImage({ x: rect.x - pad, y: rect.y - pad, w: rect.w + pad * 2, h: rect.h + pad * 2 });
  let buf = plate.data;
  if (wash) {
    buf = Buffer.from(plate.data);
    for (let i = 0; i < buf.length; i += plate.channels) for (let k = 0; k < 3; k++) buf[i + k] = Math.round(buf[i + k]! * (1 - wash.alpha) + wash.rgb[k]! * wash.alpha);
  }
  return regionStats(buf, plate.width, plate.height, plate.channels, r);
}

/** Ink variables (template colours that read on their backing; "" = the template's authored colour). */
export interface InkVars {
  headline_ink: string;
  copy_ink: string;
  kinetic_ink: string;
  kinetic_hl_ink: string;
  kinetic_over_ink: string;
  kinetic_over_shadow: boolean;
}

export interface LegibilityPlan {
  vars: { copy_tone: "dark" | "light"; copy_treatment: TextTreatment; copy_scrim: number; logo_tone: "auto" | "brand" | "inverse"; logo_backing: boolean; bg_pos_y: number } & InkVars;
  copy: TreatmentDecision & { rect: Rect; elements: { element: string; stats: RegionStats }[] };
  /** Kinetic lines (reinterpretation): white-ish type on the brand ground, then line 2 over the scene's top band. */
  kinetic: { ground: string[]; ink: string; hl: string; over: { ink: string; contrast: number; need: number; shadow: boolean; stats: RegionStats; rect: Rect } };
  logo: { tone: "brand" | "inverse"; backing: boolean; contrast: number; stats: RegionStats; rect: Rect };
  boost: boolean;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const slimStats = (s: RegionStats): RegionStats => ({ ...s, mean: round3(s.mean), p10: round3(s.p10), p90: round3(s.p90), std: round3(s.std), edge: round3(s.edge) });

/** Background focus candidates (object-position y %): the authored bottom anchor first, then up to 30 % higher. */
export const POS_CANDIDATES = [100, 90, 80, 70];

/**
 * Plan one aspect. `boost` (set by the QA auto-fix) forces the strongest copy backing (panel) and a logo backing.
 * `video` = the reinterpretation background video plays under its own white top scrim (measured as a white wash).
 */
export function planLegibility(m: Pick<Manifest, "brief" | "brand">, aspect: AspectRatio, plate: Plate, o: { boost?: boolean; video?: boolean } = {}): LegibilityPlan {
  // Main copy decides; fine print sits where the source static put it and is not allowed to force a backing.
  const boxes = copyBoxes(m, aspect).filter((b) => b.element !== "fine print");
  const copyRect = unionRect(boxes.map((b) => b.rect));
  const logoRect = LAYOUT[aspect].logo;
  const wash = o.video ? { rgb: [255, 255, 255] as [number, number, number], alpha: 0.75 } : undefined;
  const decide = (posY: number) => {
    const els: ElementGround[] = boxes.map((b) => ({ element: b.element, stats: plateStats(plate, aspect, b.rect, posY, wash), dark: inkCandidates(m.brand, b.element), large: b.element === "headline" }));
    return { posY, els, d: decideTreatment(els, { min_treatment: o.boost ? "panel" : undefined, fill_for_dark: COPY_FILL_DARK, fill_for_light: brandInk(m.brand) }) };
  };
  // Calmest focus that needs the lightest backing; ties keep the authored anchor (no change for calm plates).
  let best = decide(100);
  if (!o.video && !o.boost) {
    for (const posY of POS_CANDIDATES.slice(1)) {
      if (best.d.treatment === "none") break;
      const c = decide(posY);
      if (TREATMENT_ORDER.indexOf(c.d.treatment) < TREATMENT_ORDER.indexOf(best.d.treatment)) best = c;
    }
  }
  const logoStats = plateStats(plate, aspect, logoRect, best.posY, wash);
  // In 9:16 the logo sits just above the copy: a scrim/panel already covers it, so it follows the copy tone.
  const coveredByBacking = aspect === "9:16" && (best.d.treatment === "scrim" || best.d.treatment === "panel");
  const lg = coveredByBacking
    ? { tone: best.d.tone === "light" ? ("inverse" as const) : ("brand" as const), backing: false, contrast: best.d.contrast_after }
    : decideLogo(logoStats, { brand: m.brand.colors.primary });
  const logoBacking = lg.backing || (!!o.boost && !coveredByBacking);
  const untouched = best.d.treatment === "none" && best.d.tone === "dark" && lg.tone === "brand" && !logoBacking && best.posY === 100;
  // Inks: the headline's pick, and one colour for subhead + body (the darker pick of the two, so both read).
  const C = inkCandidates(m.brand, "subhead");
  const copyInk = ["subhead", "body"].map((e) => best.d.inks[e]).filter((x): x is string => !!x).sort((a, b) => C.indexOf(b) - C.indexOf(a))[0] ?? (best.d.tone === "light" ? "#ffffff" : m.brand.colors.text);
  const kin = planKinetic(m, aspect, plate, best.posY, wash);
  return {
    vars: {
      headline_ink: best.d.inks.headline ?? (best.d.tone === "light" ? "#ffffff" : m.brand.colors.primary),
      copy_ink: copyInk,
      kinetic_ink: kin.ink,
      kinetic_hl_ink: kin.hl,
      kinetic_over_ink: kin.over.ink,
      kinetic_over_shadow: kin.over.shadow,
      copy_tone: best.d.tone,
      copy_treatment: best.d.treatment,
      copy_scrim: best.d.strength,
      // Plates that need nothing keep the template's own logo logic (e.g. the reinterpretation inverse logo).
      logo_tone: untouched ? "auto" : lg.tone,
      logo_backing: logoBacking,
      bg_pos_y: best.posY,
    },
    copy: { ...best.d, rect: copyRect, elements: best.els.map((e) => ({ element: e.element, stats: slimStats(e.stats) })) },
    logo: { ...lg, backing: logoBacking, stats: slimStats(logoStats), rect: logoRect },
    kinetic: { ...kin, over: { ...kin.over, stats: slimStats(kin.over.stats) } },
    boost: !!o.boost,
  };
}

/** The panel / scrim fill behind dark type (template: rgba(255, 255, 255, a)). */
export const COPY_FILL_DARK = "#ffffff";

/**
 * Dark-tone ink candidates per element, preference first: the headline is the brand primary, then it darkened (a
 * deeper shade of the brand colour), then the brand text colour; body copy is the brand text colour, then darker.
 */
export function inkCandidates(brand: Pick<Manifest["brand"], "colors">, element: string): string[] {
  return element === "headline" ? darkInks(brand.colors.primary, brand.colors.text) : darkInks(brand.colors.text);
}

/** Kinetic type size (brand.css --rp-fs-hero per aspect) and the top band line 2 lifts into (ad.html kTop). */
const KIN = { "9:16": { fs: 150, top: 0.11 }, "4:5": { fs: 132, top: 0.07 }, "1:1": { fs: 120, top: 0.07 } } as const;

/**
 * Kinetic lines (reinterpretation). Beats 1-2 sit on the brand ground (primary with an accent glow): white type
 * unless it falls under 3:1 there, then the brand text colour; the *highlight* word in the secondary colour, else the
 * accent, else the line colour. Line 2 then sits over the scene's top band: the brand primary (or darker / text /
 * white) that meets the texture-adjusted 3:1 there; when nothing does, the best one with a soft backing shadow.
 */
export function planKinetic(m: Pick<Manifest, "brief" | "brand">, aspect: AspectRatio, plate: Plate, posY: number, wash?: { rgb: [number, number, number]; alpha: number }) {
  const c = m.brand.colors;
  const ground = [c.primary.toLowerCase(), mixHex(c.primary, c.accent, 0.2)];
  const ink = pickInk(["#ffffff", c.text.toLowerCase(), "#111111"], ground, 3).color;
  const hl = pickInk([c.secondary.toLowerCase(), c.accent.toLowerCase(), ink], ground, 3).color;
  const { width: W, height: H } = ASPECTS[aspect];
  const k = KIN[aspect];
  const text = m.brief.approved_copy.offer?.trim() || m.brief.approved_copy.cta_text;
  const n = Math.max(1, wrapLines(text, k.fs, W - 168, 0.62));
  const rect: Rect = { x: 84, y: H * k.top, w: W - 168, h: n * k.fs * 0.98 };
  const stats = plateStats(plate, aspect, rect, posY, wash);
  const need = requiredContrast(stats.edge, 3);
  const over = pickInk([...darkInks(c.primary, c.text), "#ffffff"], backingColors(stats), need, 3);
  return { ground, ink, hl, over: { ink: over.color, contrast: over.contrast, need: Math.round(need * 100) / 100, shadow: !over.ok, stats, rect } };
}

/**
 * Colour-vs-backing checks for the free QA pre-check (no frames needed): each text element's ink against the
 * backing it was planned on (scrim / panel fill over the plate's dark and bright decile, or the plate itself), the
 * kinetic lines against the brand ground, and the end card's type against the brand ground.
 */
export function inkChecks(m: Pick<Manifest, "brief" | "brand">, aspect: AspectRatio, profile: string, plan: LegibilityPlan | undefined, vars: Record<string, VariableValue>): QaInkCheck[] {
  const [from, to] = COPY_WINDOW[profile] ?? COPY_WINDOW.product!;
  const out: QaInkCheck[] = [];
  const hex = (rgb: [number, number, number]) => "#" + rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  if (plan) {
    const light = plan.vars.copy_tone === "light";
    const alpha = plan.vars.copy_treatment === "scrim" || plan.vars.copy_treatment === "panel" ? plan.vars.copy_scrim : 0;
    const fill = hexToRgb(light ? brandInk(m.brand) : COPY_FILL_DARK);
    const what = alpha ? `${plan.vars.copy_treatment} ${alpha}` : "background";
    for (const e of plan.copy.elements) {
      const color = e.element === "headline" ? String(vars.headline_ink || plan.vars.headline_ink) : String(vars.copy_ink || plan.vars.copy_ink);
      out.push({ element: e.element, color, backings: backingColors(e.stats, fill, alpha).map(hex), large: e.element === "headline", t: from, t_end: to, backing: what });
    }
    if (profile === "reinterpretation") {
      out.push({ element: "kinetic line", color: plan.vars.kinetic_ink, backings: plan.kinetic.ground, large: true, t: 0.4, t_end: 2.3, backing: "brand ground" });
      if (!plan.vars.kinetic_over_shadow) out.push({ element: "kinetic line 2", color: plan.vars.kinetic_over_ink, backings: backingColors(plan.kinetic.over.stats).map(hex), large: true, t: 2.9, t_end: 3.3, backing: "background" });
    }
  }
  const ec = endCardInks(m.brand);
  const c = m.brief.approved_copy;
  const full = (m.brand as { end_card?: string }).end_card !== "cta";
  if (full && c.extra.end_line?.trim()) out.push({ element: "end card line", color: ec.line, backings: [ec.ground], large: true, t: 7.6, t_end: 10, backing: "brand ground" });
  if (full && effectiveTagline(c, m.brand).trim()) out.push({ element: "end card tagline", color: ec.tagline, backings: [ec.ground], t: 7.6, t_end: 10, backing: "brand ground" });
  out.push({ element: "CTA", color: ec.cta_fg, backings: [ec.cta_bg], large: true, t: 7.6, t_end: 10, backing: "CTA button" });
  if (c.cta_url?.trim()) out.push({ element: "CTA URL", color: ec.url, backings: [ec.ground], t: 7.6, t_end: 10, backing: "brand ground" });
  return out;
}

/** Template variables for one aspect's plan. */
export const planVars = (p: LegibilityPlan): Record<string, VariableValue> => ({ ...p.vars });

/** When the copy is fully revealed and still on screen, per motion profile (template ad.html timings; end card at 6.6 s). */
export const COPY_WINDOW: Record<string, [number, number]> = { subtle: [2.6, 6.4], product: [4.2, 6.4], reinterpretation: [5.0, 6.4] };

/** When the ad-scene logo has faded in, per motion profile (revealCopy start + 2.2 s, x0.6 when fast). */
export const STM_LOGO_AT: Record<string, number> = { subtle: 2.9, product: 4.9, reinterpretation: 5.4 };

/** Beats worth sampling besides the 0.5 s grid: reveals, holds and the end card, per motion profile. */
export const STM_BEATS: Record<string, number[]> = {
  subtle: [0.4, 1.4, 2.6, 4.5, 6.4, 7.6, 9.6],
  product: [0.9, 2.3, 3.2, 4.4, 6.4, 7.6, 9.6],
  reinterpretation: [1.0, 1.9, 2.8, 3.6, 4.4, 5.4, 6.4, 7.6, 9.6],
};

/** Product rest box per aspect (index.html --ad-prod-*); without a badge 9:16 / 4:5 centre it horizontally. */
export function productBox(aspect: AspectRatio, hasBadge: boolean): Rect {
  const W = 1080;
  const b = { "9:16": { r: 40, t: 1310, w: 660, h: 560 }, "4:5": { r: 10, t: 780, w: 500, h: 442 }, "1:1": { r: 8, t: 520, w: 470, h: 415 } }[aspect];
  const x = !hasBadge && aspect !== "1:1" ? (W - b.w) / 2 : W - b.r - b.w;
  // The product treatment drifts it up ~46 px; include that.
  return { x, y: b.t - 50, w: b.w, h: b.h + 50 };
}

/** Boxes for the deterministic rendered-frame check (headline + subhead + logo), coloured as the plan renders them. */
export function qaBoxes(m: Pick<Manifest, "brief" | "brand">, aspect: AspectRatio, profile: string, vars: Record<string, VariableValue>): QaTextBox[] {
  const [from, to] = COPY_WINDOW[profile] ?? COPY_WINDOW.product!;
  const light = vars.copy_tone === "light";
  const out: QaTextBox[] = [];
  // Badge = the fitted badge text compose wrote (a long offer is shortened or dropped, compose.ts fitBadge).
  const prod = productBox(aspect, !!(typeof vars.offer === "string" ? vars.offer : badgeCopy(m.brief.approved_copy.offer).offer).trim());
  for (const b of copyBoxes(m, aspect)) {
    if (b.element !== "headline" && b.element !== "subhead") continue;
    // Keep the product out of the sampled ground (it can reach into the copy column's right edge).
    if (b.rect.y + b.rect.h > prod.y && b.rect.y < prod.y + prod.h && prod.x < b.rect.x + b.rect.w) b.rect.w = Math.max(80, prod.x - 12 - b.rect.x);
    const ink = b.element === "headline" ? vars.headline_ink : vars.copy_ink;
    const color = typeof ink === "string" && /^#[0-9a-f]{6}$/i.test(ink) ? ink.toLowerCase() : light ? "#ffffff" : b.element === "headline" ? m.brand.colors.primary : m.brand.colors.text;
    out.push({ element: b.element, rect: b.rect, color, from, to, large: b.element === "headline" });
  }
  return out;
}

/**
 * Motion → editable design doc. Turns a rendered Static → Motion *treatment* project (template "static-to-motion":
 * subtle / product / reinterpretation) into a campaign-design-v1 document that reproduces THAT motion, not the
 * still master: the same plate, product cutout, copy, logo, badge, kinetic lines, background clip and end card, at
 * the template's per-size positions, with the template's GSAP timeline mapped onto design motion (entrances,
 * keyframes, sweeps, exits). One layout per rendered size: the 1:1 layout is the base (when rendered), 4:5 is the
 * `square` variant and 9:16 the `tall` variant (see design.ts resolveForFrame: both square-family sizes keep their
 * own layout).
 *
 * The geometry mirrors packages/compositions/templates/static-to-motion (index.html per-aspect custom properties,
 * compositions/ad.html timeline, assets/brand/brand.css type tokens, blocks/end-card.html). Text heights are
 * estimated from Inter advance widths (the template lays copy out as a flowing column); text boxes get slack so the
 * compiler's fit-text never shrinks them. Purely local: sharp reads image sizes, no fal calls.
 *
 * Template elements the design model can't draw are left out and reported: drop shadows on the product and logo, the end card's radial tints (a linear gradient stands in).
 */
import path from "node:path";
import sharp from "sharp";
import {
  campaignDesignSchema, type CampaignDesign, type DesignBox, type DesignEase, type DesignFont, type DesignKeyframe, type DesignLayerInput, type LayerMotion, type VariantLayerOverride,
} from "@ripple/design";
import type { Asset, AspectRatio, Manifest } from "@ripple/core/schema";

export class MotionToDesignError extends Error {}

export interface MotionToDesignOptions {
  /** Folder holding the project's asset files (asset.local_path is relative to it). */
  projectDir: string;
  /** Font files usable by the design: family → asset id. */
  fontAssets?: { family: string; revisionId: string }[];
  /** Family for every text layer (default: the first font asset, else "Inter" as a system font). */
  fontFamily?: string;
  /**
   * Brand logo files registered as assets by the caller (the template shows brand.logo_asset / logo_asset_inverse when
   * no logo cutout is bound). `file` is an absolute path, used to read the logo's proportions.
   */
  brandLogos?: { logo?: { id: string; file: string }; inverse?: { id: string; file: string } };
}

export interface MotionToDesignResult {
  design: CampaignDesign;
  aspects: AspectRatio[];
  /** Asset ids the design references (media + fonts + brand logos). */
  assetIds: string[];
  treatment: Treatment;
  warnings: string[];
}

type Treatment = "subtle" | "product" | "reinterpretation";
type Vars = Record<string, unknown>;

const W = 1080;
const FRAME_H: Record<AspectRatio, number> = { "9:16": 1920, "4:5": 1350, "1:1": 1080 };
/** #ad-glow per size (index*.html --ad-glow-r/t/w/h, px; right-anchored). */
const GLOW: Record<AspectRatio, { r: number; t: number; w: number; h: number }> = {
  "9:16": { r: -200, t: 950, w: 1060, h: 1000 }, "4:5": { r: -180, t: 640, w: 820, h: 780 }, "1:1": { r: -160, t: 400, w: 760, h: 720 },
};
const END = 7.15; // the ad scene's length; the end card starts at 6.6
const EC_START = 6.6;
const DURATION = 10;

/** index.html per-aspect custom properties (px). r* = right / b* = bottom anchors. */
const LAYOUT: Record<AspectRatio, {
  logo: { l: number; t?: number; b?: number; w: number };
  copy: { l: number; t: number; w: number; headFs?: number; fineW?: number; body: boolean };
  prod: { r: number; t: number; w: number; h: number };
  badge: { l: number; t: number; s: number; fs: number };
}> = {
  "9:16": { logo: { l: 84, t: 196, w: 300 }, copy: { l: 84, t: 330, w: W - 168, headFs: 116, body: true }, prod: { r: 40, t: 1310, w: 660, h: 560 }, badge: { l: 70, t: 1530, s: 270, fs: 54 } },
  "4:5": { logo: { l: 72, b: 64, w: 330 }, copy: { l: 72, t: 64, w: 610, fineW: 480, body: true }, prod: { r: 10, t: 780, w: 500, h: 442 }, badge: { l: W - 520 - 250, t: 960, s: 250, fs: 44 } },
  "1:1": { logo: { l: 64, b: 56, w: 270 }, copy: { l: 64, t: 60, w: 560, body: false }, prod: { r: 8, t: 520, w: 470, h: 415 }, badge: { l: W - 70 - 250, t: 110, s: 250, fs: 46 } },
};
/** brand.css type tokens per aspect (px). */
const TYPE: Record<AspectRatio, { hero: number; h1: number; h3: number; body: number; small: number; fine: number; pad: number; safeTop: number; safeBottom: number; ecLogoW: number; ecGap: number }> = {
  "9:16": { hero: 150, h1: 104, h3: 52, body: 46, small: 30, fine: 28, pad: 84, safeTop: 190, safeBottom: 420, ecLogoW: 720, ecGap: 110 },
  "4:5": { hero: 132, h1: 88, h3: 46, body: 40, small: 28, fine: 28, pad: 72, safeTop: 72, safeBottom: 96, ecLogoW: 620, ecGap: 80 },
  "1:1": { hero: 120, h1: 80, h3: 42, body: 36, small: 28, fine: 28, pad: 64, safeTop: 60, safeBottom: 72, ecLogoW: 540, ecGap: 60 },
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const str = (v: unknown) => (v == null ? "" : String(v)).trim();
const HEX = /^#[0-9a-fA-F]{6}$/;
const hex = (v: unknown, fb: string) => (HEX.test(str(v)) ? str(v) : fb);

// ---------------------------------------------------------------------------
// Text measuring (Inter advance widths in em, regular weight; bold ≈ +5 %)

const ADV: Record<string, number> = {
  " ": 0.28, a: 0.55, b: 0.6, c: 0.55, d: 0.6, e: 0.57, f: 0.35, g: 0.6, h: 0.59, i: 0.25, j: 0.25, k: 0.54, l: 0.25, m: 0.88, n: 0.59,
  o: 0.59, p: 0.6, q: 0.6, r: 0.38, s: 0.52, t: 0.36, u: 0.59, v: 0.53, w: 0.79, x: 0.53, y: 0.53, z: 0.52,
  A: 0.68, B: 0.64, C: 0.7, D: 0.7, E: 0.58, F: 0.56, G: 0.72, H: 0.72, I: 0.27, J: 0.5, K: 0.65, L: 0.54, M: 0.87, N: 0.73, O: 0.75,
  P: 0.62, Q: 0.75, R: 0.64, S: 0.62, T: 0.62, U: 0.72, V: 0.67, W: 0.97, X: 0.65, Y: 0.64, Z: 0.62,
  ".": 0.27, ",": 0.27, ":": 0.27, ";": 0.27, "!": 0.3, "?": 0.5, "'": 0.2, "’": 0.2, "\"": 0.4, "-": 0.4, "–": 0.55, "—": 0.85, "/": 0.4,
  "&": 0.66, "@": 0.95, "%": 0.82, "*": 0.45, "(": 0.35, ")": 0.35, "+": 0.6, "#": 0.65, "$": 0.6, "→": 0.8, "·": 0.27,
};
const advance = (ch: string) => ADV[ch] ?? (/\d/.test(ch) ? 0.62 : ch.codePointAt(0)! > 0x2000 ? 1.15 : 0.6);

/** Width in px of one run of text (tracking in em, as letter-spacing). */
export function textWidth(text: string, fs: number, weight = 400, tracking = 0): number {
  const k = 1 + Math.max(0, weight - 400) / 300 * 0.05;
  let w = 0;
  for (const ch of text) w += (advance(ch) * k + tracking) * fs;
  return w;
}

/** Lines a text wraps to in a column of `width` px (greedy by words; explicit line breaks kept). */
export function lineCount(text: string, fs: number, width: number, weight = 400, tracking = 0): number {
  let n = 0;
  for (const para of text.split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) { n += 1; continue; }
    let line = "";
    n += 1;
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && textWidth(next, fs, weight, tracking) > width) { n += 1; line = w; }
      else line = next;
    }
  }
  return n;
}

const wordsOf = (t: string) => t.split(/\s+/).filter(Boolean).length;
/** The template marks emphasis with *asterisks*; a design text layer has one style, so the marks are dropped. */
const plain = (t: string) => t.replace(/\*/g, "");

// ---------------------------------------------------------------------------
// Colour

const rgbOf = (h: string) => { const n = parseInt(h.replace("#", "").slice(0, 6), 16) || 0; return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const; };
function luminance(h: string): number {
  const [r, g, b] = rgbOf(h).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}
const mix = (a: string, b: string, t: number) => {
  const A = rgbOf(a), B = rgbOf(b);
  return `#${A.map((v, i) => Math.round(v + (B[i]! - v) * t).toString(16).padStart(2, "0")).join("")}`;
};
/** RP.inkRgb: the gradient floor pushed toward black. */
const inkRgb = (deep: string) => (deep.toLowerCase() === "#4a0039" ? "20, 6, 18" : rgbOf(deep).map((v) => Math.round(v * 0.27 + 4)).join(", "));

// ---------------------------------------------------------------------------
// Project reading

const usable = (a: Asset | undefined): a is Asset => !!a && a.status === "succeeded" && !a.invalidated && !!a.local_path;
const isMock = (a: Asset) => a.endpoint_id.startsWith("mock/");

/** A rendered (or at least composed) Static → Motion treatment project: what "Edit this motion" converts. */
export function isMotionProject(m: Pick<Manifest, "workflow" | "composition" | "assets" | "design">): boolean {
  if (m.workflow !== "static-to-motion" || m.design || m.composition.template !== "static-to-motion") return false;
  const b = m.composition.bindings ?? {};
  const id = (b as Record<string, string>).background_src ?? (b as Record<string, string>).product_src;
  return !!id && usable(m.assets.find((a) => a.id === id));
}

function varsFor(m: Manifest, aspect: AspectRatio): Vars {
  const c = m.composition;
  const v: Vars = { treatment: (m.params as { treatment?: string }).treatment ?? "subtle", ...c.variables, ...(c.aspect_overrides?.[aspect] ?? {}) };
  const colors = m.brand.colors as Record<string, string | undefined>;
  for (const k of ["primary", "secondary", "accent", "background", "text", "primary_deep", "primary_light"]) if (v[`brand_${k}`] == null && colors[k]) v[`brand_${k}`] = colors[k];
  return v;
}

async function ratioOf(file: string): Promise<number> {
  const md = await sharp(file).metadata();
  return md.width && md.height ? md.height / md.width : 0.25;
}

// ---------------------------------------------------------------------------
// Conversion

interface Ctx {
  aspect: AspectRatio;
  H: number;
  T: Treatment;
  v: Vars;
  fam: string;
  media: { plate?: string; product?: string; productVideo?: string; bgVideo?: string; logo?: { id: string; ratio: number }; logoInv?: { id: string; ratio: number }; clip?: string };
}

type L = DesignLayerInput & { visible: boolean };

const motion = (start: number, end: number, extra: Partial<LayerMotion> = {}): LayerMotion => ({ start, end, ...extra }) as LayerMotion;
const enter = (preset: NonNullable<LayerMotion["enter"]>["preset"], at: number, dur: number, ease: DesignEase = "out", stagger?: number) =>
  ({ preset, at: r3(at), dur: r3(dur), ease, ...(stagger !== undefined ? { stagger } : {}) }) as NonNullable<LayerMotion["enter"]>;
/** Per-word reveal of `text`: each word `unit` s, `stagger` s apart (dur = total, as the split presets take it). */
const words = (preset: "words-blur" | "words-up", text: string, at: number, unit: number, stagger: number, ease: DesignEase) =>
  enter(preset, at, unit + stagger * Math.max(0, wordsOf(text) - 1), ease, stagger);

function build(c: Ctx): L[] {
  const { aspect, H, T, v, fam } = c;
  const lay = LAYOUT[aspect], ty = TYPE[aspect];
  const box = (l: number, t: number, w: number, h: number): DesignBox => ({ x: r3((l / W) * 100), y: r3((t / H) * 100), w: r3((w / W) * 100), h: r3((h / H) * 100) });
  const fsz = (px: number) => r3((px / Math.min(W, H)) * 100);
  const yPct = (px: number) => r3((px / H) * 100);
  const out: L[] = [];

  const primary = hex(v.brand_primary, "#7a005d"), secondary = hex(v.brand_secondary, "#e7afef"), accent = hex(v.brand_accent, "#f0a030");
  const text = hex(v.brand_text, "#1b1b1f"), deep = hex(v.brand_primary_deep, "#4a0039"), light = hex(v.brand_primary_light, "#a8327f");
  const TONE = v.copy_tone === "light" ? "light" : "dark";
  const FX = str(v.copy_treatment) || "none";
  const FXA = clamp(Number(v.copy_scrim) || 0, 0, 1);
  const shadow = FX === "none" ? undefined : TONE === "light"
    ? "0 2px 6px rgba(0, 0, 0, 0.45), 0 4px 26px rgba(0, 0, 0, 0.45)"
    : "0 0 12px rgba(255, 255, 255, 0.85), 0 0 30px rgba(255, 255, 255, 0.55)";
  const lightInk = TONE === "light" ? "#ffffff" : undefined;
  const headInk = HEX.test(str(v.headline_ink)) ? str(v.headline_ink) : (lightInk ?? primary);
  const copyInk = HEX.test(str(v.copy_ink)) ? str(v.copy_ink) : (lightInk ?? text);

  // Timeline anchors per treatment (ad.html): copy reveal, fine print, badge, product, sweeps.
  const reveal = T === "product" ? { at: 2.25, k: 1 } : T === "reinterpretation" ? { at: 3.55, k: 0.6 } : { at: 0.25, k: 1 };
  const fineAt = T === "product" ? 2.7 : T === "reinterpretation" ? 3.9 : 0.6;
  const badgeAt = T === "product" ? 2.9 : T === "reinterpretation" ? 4.2 : 2.4;

  // ---- background plate (#ad-bg-move: inset -4 %, object-fit cover, bottom-anchored) ----
  if (c.media.plate) {
    const kf: DesignKeyframe[] = T === "product"
      ? [{ t: 0, y: yPct(30), scale: 1.04 }, { t: END, y: yPct(-30), scale: 1, ease: "linear" }]
      : T === "reinterpretation"
        ? [{ t: 0, scale: 1.18 }, { t: 2.3, scale: 1.18 }, { t: 4.5, scale: 1, ease: "expo-out" }]
        : [{ t: 0, y: yPct(24), scale: 1.08 }, { t: END, y: 0, scale: 1, ease: "in-out" }];
    const posY = Number(v.bg_pos_y);
    out.push({
      id: "plate", role: "plate", kind: "image", z: 0, visible: true, box: { x: -4, y: -4, w: 108, h: 108 }, src: { revisionId: c.media.plate }, fit: "cover",
      style: { objectPosition: `50% ${Number.isFinite(posY) ? clamp(posY, 0, 100) : 100}%` },
      motion: motion(0, END, { keyframes: kf }),
    });
  }
  // ---- image-to-video background (reinterpretation, use_bg_video) + its white wash ----
  if (c.media.bgVideo) {
    const on = v.use_bg_video === true;
    out.push({ id: "background-clip", role: "footage", kind: "video", z: 0, visible: on, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: c.media.bgVideo }, fit: "cover", sound: { muted: true }, motion: motion(0, END) });
    out.push({
      id: "clip-wash", role: "shape", kind: "shape", z: 0, visible: on, box: { x: 0, y: 0, w: 100, h: 100 },
      style: { background: "linear-gradient(180deg, rgba(255, 255, 255, 0.92) 0%, rgba(255, 255, 255, 0.75) 38%, rgba(255, 255, 255, 0) 62%)" },
      motion: motion(0, END),
    });
  }

  // ---- copy column (flex column: headline, subhead, body, sign-off, fine print) ----
  const colL = lay.copy.l, colW = lay.copy.w;
  let y = lay.copy.t;
  const headline = plain(str(v.headline));
  const headFs = lay.copy.headFs ?? ty.h1;
  const copyLayers: L[] = [];
  /** One copy slot; empty copy is left out (copy is the same in every size), `show` false = laid out of this size. */
  const addText = (id: string, role: L["role"], t: string, fs: number, lh: number, weight: number, tracking: number, color: string, width: number, m: LayerMotion, gapAfter: number, gapBefore = 0, show = true) => {
    if (!t) return;
    if (show) y += gapBefore;
    const lines = lineCount(t, fs, width, weight, tracking);
    const h = lines * fs * lh;
    copyLayers.push({
      id, role, kind: "text", z: 0, visible: show, text: t, box: box(colL, y, width, h + fs * lh * 0.45),
      style: { fontFamily: fam, fontWeight: weight, fontSize: fsz(fs), lineHeight: lh, letterSpacing: tracking, color, textAlign: "left", verticalAlign: "top", ...(shadow ? { textShadow: shadow } : {}) },
      motion: m,
    });
    if (show) y += h + gapAfter;
  };
  const r = reveal, k = r.k;
  addText("headline", "headline", headline, headFs, 1.04, 700, -0.035, headInk, colW, motion(0, END, { enter: words("words-blur", headline, r.at, 0.2, 0.08 * k, "expo-out") }), 0.32 * headFs);
  const sub = plain(str(v.subhead));
  addText("subhead", "subhead", sub, ty.body, 1.22, 450, -0.015, copyInk, colW, motion(0, END, { enter: words("words-blur", sub, r.at + 0.5 * k, 0.16, 0.035 * k, "out") }), 0.62 * ty.body);
  const body = plain(str(v.body));
  addText("body", "other", body, ty.body, 1.22, 450, -0.015, copyInk, colW, motion(0, END, { enter: words("words-blur", body, r.at + 1.2 * k, 0.16, 0.03 * k, "out") }), 0.62 * ty.body, 0, lay.copy.body);
  const signoff = str(v.signoff);
  addText("signoff", "other", signoff, ty.body, 1.2, 720, -0.02, lightInk ?? text, colW, motion(0, END, { enter: enter("rise", r.at + 2.0 * k, 0.5, "expo-out") }), 0);
  const fine = str(v.disclosure);
  addText("fine-print", "caption", fine, ty.fine, 1.35, 400, 0, lightInk ?? "#4a4550", Math.min(colW, lay.copy.fineW ?? 420), motion(0, END, { enter: enter("fade", fineAt, 0.5, "out") }), 0, 1.6 * ty.fine);
  const copyTop = lay.copy.t, copyBot = y;

  // ---- logo (brand colour, or the white inverse on a dark ground) ----
  const logoTone = str(v.logo_tone) || "auto";
  const onDark = logoTone === "inverse" ? true : logoTone === "brand" ? false : T === "reinterpretation" && aspect !== "9:16";
  const showLogo = v.brand_show_logo !== false;
  const logoLayers: L[] = [];
  const logoAt = r.at + 2.2 * k;
  let logoBox: { t: number; b: number } | undefined;
  for (const [id, m, want] of [["logo", c.media.logo, !onDark || !c.media.logoInv], ["logo-inverse", c.media.logoInv, onDark]] as const) {
    if (!m) continue;
    const w = lay.logo.w, h = w * m.ratio;
    const t = lay.logo.t ?? H - (lay.logo.b ?? 64) - h;
    const vis = showLogo && want;
    if (vis) logoBox = { t, b: t + h };
    logoLayers.push({
      id, role: "logo", kind: "image", z: 0, visible: vis, box: box(lay.logo.l, t, w, h), src: { revisionId: m.id }, fit: "contain",
      motion: motion(0, END, { enter: enter("blur-in", logoAt, 0.45, "out") }),
    });
  }
  // ---- legibility backing behind the copy (scrim band from the top edge, or a panel) ----
  const backAt = Math.max(0, r.at - 0.2);
  const FILL = TONE === "light" ? inkRgb(deep) : "255, 255, 255";
  if (FX === "scrim") {
    const solid = copyBot + 30, feather = Math.round(H * 0.14);
    const stop = Math.round((solid / (solid + feather)) * 100);
    out.push({
      id: "copy-scrim", role: "shape", kind: "shape", z: 0, visible: true, box: box(0, 0, W, solid + feather),
      style: { background: `linear-gradient(180deg, rgba(${FILL}, ${FXA}) 0%, rgba(${FILL}, ${FXA}) ${stop}%, rgba(${FILL}, 0) 100%)` },
      motion: motion(0, END, { enter: enter("fade", backAt, 0.45, "out") }),
    });
  } else if (FX === "panel") {
    let top = copyTop, left = colL;
    // The logo just above the copy joins the panel (ad.html lgShown).
    if (logoBox && Math.abs(copyTop - logoBox.b) < 220) { top = Math.min(top, logoBox.t); left = Math.min(left, lay.logo.l); }
    const pad = Math.round(W * 0.04);
    out.push({
      id: "copy-panel", role: "shape", kind: "shape", z: 0, visible: true,
      box: box(Math.max(16, left - pad), Math.max(16, top - pad), Math.min(W - 32, colL + colW - left + pad * 2), copyBot - top + pad * 2),
      style: { background: `rgba(${FILL}, ${FXA})`, borderRadius: fsz(44) },
      motion: motion(0, END, { enter: enter("fade", backAt, 0.45, "out") }),
    });
  }

  // ---- product (cutout, or a bound product clip) ----
  const hasBadge = !!str(v.offer);
  const p = lay.prod;
  const pl = !hasBadge && aspect !== "1:1" ? (W - p.w) / 2 : W - p.r - p.w;
  const productMotion: LayerMotion = T === "product"
    ? motion(0, END, {
      enter: enter("focus-in", 0, 0.9, "expo-out"),
      keyframes: [
        { t: 0, center: 1, y: 5, scale: 1.75, opacity: 0 },
        { t: 0.9, center: 1, y: 0, scale: 1.55, opacity: 1, ease: "expo-out" },
        { t: 1.7, center: 1, y: 0, scale: 1.55, opacity: 1 },
        { t: 2.7, center: 0, y: 0, scale: 1, ease: "in-out" },
        { t: END, y: -3, ease: "linear" },
      ],
      sweep: { at: 0.55, dur: 1.0 },
    })
    : T === "reinterpretation"
      ? motion(0, END, {
        keyframes: [
          { t: 0, center: 1, y: 28, scale: 1.3, opacity: 0 },
          { t: 2.3, center: 1, y: 28, scale: 1.3, opacity: 0 },
          { t: 3.0, center: 1, y: 8, scale: 1.3, opacity: 1, ease: "expo-out" },
          { t: 3.35, center: 1, y: 8, scale: 1.3, opacity: 1 },
          { t: 4.15, center: 0, y: 0, scale: 1, ease: "in-out" },
        ],
        sweep: { at: 5.2, dur: 1.0 },
      })
      : motion(0, END, { enter: enter("rise", 1.0, 1.3, "expo-out") });
  const productSrc = c.media.productVideo ?? c.media.product;
  // ---- warm bloom behind the product (ad.html #ad-glow-b): blooms in as the product lands (product treatment) ----
  if (productSrc && T === "product") {
    const g = GLOW[aspect];
    // No badge (9:16, 4:5): the template slides the glow with the product to the row centre.
    const gl = !hasBadge && aspect !== "1:1" ? W - g.r - g.w + (pl - (W - p.r - p.w)) : W - g.r - g.w;
    out.push({
      id: "bloom", role: "shape", kind: "shape", z: 0, visible: true, box: box(gl, g.t, g.w, g.h),
      style: { background: "radial-gradient(circle closest-side, rgba(255, 244, 228, 0.95) 0%, rgba(255, 220, 190, 0.45) 50%, rgba(255, 255, 255, 0) 100%)" },
      motion: motion(0, END, { keyframes: [{ t: 0, opacity: 0, scale: 0.7 }, { t: 2.1, opacity: 0, scale: 0.7 }, { t: 3.0, opacity: 1, scale: 1, ease: "out" }] }),
    });
  }
  if (productSrc) {
    out.push({
      id: "product", role: c.media.productVideo ? "footage" : "character", kind: c.media.productVideo ? "video" : "image", z: 0, visible: true,
      box: box(pl, p.t, p.w, p.h), src: { revisionId: productSrc }, fit: "contain", ...(c.media.productVideo ? { sound: { muted: true } } : {}),
      motion: productMotion,
    });
  }
  // A generated clip of the product the rendered motion did not show: kept in the layer list (hidden) so it can be
  // switched on, swapped or regenerated from the editor.
  if (c.media.clip && c.media.clip !== productSrc) {
    out.push({ id: "motion-clip", role: "footage", kind: "video", z: 0, visible: false, box: box(pl, p.t, p.w, p.h), src: { revisionId: c.media.clip }, fit: "contain", sound: { muted: true }, motion: productMotion });
  }

  for (const t of copyLayers) out.push(t);
  for (const l of logoLayers) out.push(l);

  // ---- incentive badge (round sticker, rotated -8°, pops in) ----
  if (hasBadge) {
    const b = lay.badge, s = b.s;
    const offer = str(v.offer), detail = str(v.offer_detail);
    const detailFs = 28, inner = s * 0.76;
    const offerLines = lineCount(offer, b.fs, inner, 800, -0.02);
    const detailLines = detail ? lineCount(detail, detailFs, inner, 600) : 0;
    const offerH = offerLines * b.fs * 0.95, detailH = detail ? 0.35 * detailFs + detailLines * detailFs * 1.1 : 0;
    const stackTop = b.t + (s - offerH - detailH) / 2;
    const vis = true;
    const badgeMotion = motion(0, END, { enter: enter("spin-in", badgeAt, 0.55, "back-out") });
    out.push({
      id: "badge", role: "badge", kind: "text", z: 0, visible: vis, text: offer || " ", rotation: -8, box: box(b.l, b.t, s, s),
      style: {
        fontFamily: fam, fontWeight: 800, fontSize: fsz(b.fs), lineHeight: 0.95, letterSpacing: -0.02, color: "#ffffff", textAlign: "center", verticalAlign: "middle",
        background: `linear-gradient(160deg, ${light} 0%, ${primary} 55%, ${deep} 100%)`, borderRadius: fsz(s / 2), boxShadow: `0 0 0 7px ${accent}`,
        padding: [fsz(s * 0.12), fsz(s * 0.12), fsz(s * 0.12 + detailH), fsz(s * 0.12)],
      },
      motion: badgeMotion,
    });
    // The small line sits under the offer inside the rotated sticker: its centre is rotated with the badge.
    const cxB = b.l + s / 2, cyB = b.t + s / 2;
    const dy = stackTop + offerH + 0.35 * detailFs + (detailLines * detailFs * 1.1) / 2 - cyB;
    const th = (-8 * Math.PI) / 180;
    const dcx = cxB - dy * Math.sin(th), dcy = cyB + dy * Math.cos(th);
    out.push({
      id: "badge-detail", role: "badge", kind: "text", z: 0, visible: vis && !!detail, text: detail || " ", rotation: -8, box: box(dcx - inner / 2, dcy - (detailLines * detailFs * 1.1) / 2 - detailFs * 0.2, inner, detailLines * detailFs * 1.1 + detailFs * 0.4),
      style: { fontFamily: fam, fontWeight: 600, fontSize: fsz(detailFs), lineHeight: 1.1, color: "#ffffff", textAlign: "center", verticalAlign: "middle" },
      motion: { ...badgeMotion, anchor: "badge" },
    });
  }

  // ---- kinetic opening (reinterpretation): brand ground, line 1, line 2 lifting to the top band ----
  if (T === "reinterpretation") {
    const kinInk = hex(v.kinetic_ink, "#ffffff");
    const l1 = plain(str(v.kinetic_line_1) || headline);
    const l2 = plain(str(v.kinetic_line_2) || str(v.offer) || str(v.cta_text));
    const innerW = W - ty.pad * 2;
    const kinStyle = { fontFamily: fam, fontWeight: 800, fontSize: fsz(ty.hero), lineHeight: 0.98, letterSpacing: -0.045, color: kinInk, textAlign: "center" as const, verticalAlign: "middle" as const };
    out.push({
      id: "kinetic-ground", role: "shape", kind: "shape", z: 0, visible: true, box: { x: 0, y: 0, w: 100, h: 100 },
      style: { background: `linear-gradient(0deg, ${mix(primary, accent, 0.2)} 0%, ${primary} 32%, ${primary} 100%)` },
      motion: motion(0, 3.0, { exit: { preset: "fade", at: 2.5, dur: 0.5, ease: "in" } }),
    });
    if (l1) out.push({
      id: "kinetic-1", role: "headline", kind: "text", z: 0, visible: true, text: l1, box: box(ty.pad, 0, innerW, H), style: kinStyle,
      motion: motion(0, 1.75, { enter: words("words-blur", l1, 0, 0.32, 0.14, "expo-out"), exit: { preset: "blur-out", at: 1.45, dur: 0.28, ease: "in" } }),
    });
    const l2H = lineCount(l2, ty.hero, innerW, 800, -0.045) * ty.hero * 0.98;
    const kTop = H * (aspect === "9:16" ? 0.11 : 0.07);
    const overShadow = "0 2px 6px rgba(0, 0, 0, 0.45), 0 4px 26px rgba(0, 0, 0, 0.45)";
    if (l2) out.push({
      id: "kinetic-2", role: "other", kind: "text", z: 0, visible: true, text: l2, box: box(ty.pad, kTop - l2H * 0.1, innerW, l2H * 1.2),
      style: { ...kinStyle, textShadow: overShadow },
      motion: motion(0, 3.8, {
        enter: words("words-blur", l2, 1.6, 0.34, 0.1, "expo-out"),
        keyframes: [{ t: 0, center: 1 }, { t: 2.1, center: 1 }, { t: 2.7, center: 0, ease: "in-out" }],
        exit: { preset: "slide-left", at: 3.3, dur: 0.45, ease: "in" },
      }),
    });
  }

  // ---- end card (blocks/end-card.html): brand ground floods up; line, logo, tagline, CTA, URL ----
  {
    const full = str(v.brand_end_card) !== "cta";
    const white = contrast(primary, "#ffffff");
    const ink = [text, "#1b1b1f"].sort((a, b) => contrast(primary, b) - contrast(primary, a))[0]!;
    const inkC = contrast(primary, ink);
    const useInk = white < 3 || (white < 4.5 && inkC >= 4.5 && inkC > white);
    const fg = useInk ? ink : "#ffffff";
    const soft = (a: number) => (useInk ? ink : contrast(primary, mix(primary, "#ffffff", a)) < 4.5 ? "#ffffff" : mix(primary, "#ffffff", a));
    out.push({
      id: "end-ground", role: "shape", kind: "shape", z: 0, visible: true, box: { x: 0, y: 0, w: 100, h: 100 },
      style: { background: `linear-gradient(200deg, ${mix(primary, accent, 0.16)} 0%, ${primary} 40%, ${primary} 62%, ${mix(primary, secondary, 0.28)} 100%)` },
      motion: motion(EC_START, DURATION, { enter: enter("wipe-up", EC_START, 0.55, "in-out") }),
    });
    const innerW = W - ty.pad * 2;
    const line = full ? str(v.end_line) : "";
    const lineW = Math.min(innerW, 15 * 0.62 * ty.h1);
    const lineH = line ? lineCount(line, ty.h1, lineW, 700, -0.035) * ty.h1 * 1.04 : 0;
    const ecLogo = useInk ? (c.media.logo ?? c.media.logoInv) : (c.media.logoInv ?? c.media.logo);
    const logoOn = full && showLogo && !!ecLogo;
    const logoH = logoOn ? ty.ecLogoW * ecLogo!.ratio : 0;
    const tagline = full ? str(v.end_tagline) : "";
    const tagH = tagline ? ty.small * 1.2 : 0;
    const cta = str(v.cta_text);
    const ctaFs = ty.h3, ctaLabel = cta ? `${cta} →` : "";
    const ctaH = cta ? ctaFs * 2.28 : 0, ctaW = cta ? textWidth(ctaLabel, ctaFs, 650, -0.01) + ctaFs * 2.6 : 0;
    const url = str(v.cta_url);
    const urlH = url ? ty.small * 1.2 : 0;
    // The stack (flex column, centred between the safe areas). CSS margins, which stay even when the neighbour is
    // hidden: the line's margin-bottom, the tagline's margin-top, the CTA row's margin-top; the URL sits in the row
    // under the CTA with a flex gap.
    const m = { line: line ? ty.ecGap : 0, tag: tagline ? 0.9 * ty.small : 0, row: cta || url ? ty.ecGap * 1.1 : 0, url: cta && url ? 0.55 * ty.small : 0 };
    const total = lineH + m.line + logoH + m.tag + tagH + m.row + ctaH + m.url + urlH;
    let ey = ty.safeTop + (H - ty.safeTop - ty.safeBottom - total) / 2;
    const step = (i: number) => { ey += [0, 0, m.tag, m.row, cta ? m.url : 0][i]!; if (i === 4 && !cta) ey += m.row; };
    const center = (w: number) => (W - w) / 2;
    const ec = (o: Partial<L> & Pick<L, "id" | "role" | "kind">, at: number, e: NonNullable<LayerMotion["enter"]>): L =>
      ({ z: 0, visible: true, ...o, motion: motion(EC_START, DURATION, { enter: { ...e, at: r3(at) } }) }) as L;
    if (line) {
      step(0);
      out.push(ec({ id: "end-line", role: "headline", kind: "text", text: line, box: box(center(lineW), ey, lineW, lineH + ty.h1 * 0.4), style: { fontFamily: fam, fontWeight: 700, fontSize: fsz(ty.h1), lineHeight: 1.04, letterSpacing: -0.035, color: fg, textAlign: "center", verticalAlign: "top" } },
        EC_START + 0.58, words("words-blur", line, 0, 0.22, 0.08, "expo-out")));
      ey += lineH + m.line;
    }
    if (logoOn) {
      step(1);
      out.push(ec({ id: "end-logo", role: "logo", kind: "image", src: { revisionId: ecLogo!.id }, fit: "contain", box: box(center(ty.ecLogoW), ey, ty.ecLogoW, logoH) }, EC_START + 0.8, enter("wipe", 0, 0.7, "expo-out")));
      ey += logoH;
    }
    if (tagline) {
      step(2);
      out.push(ec({ id: "end-tagline", role: "caption", kind: "text", text: tagline, box: box(ty.pad, ey, innerW, tagH * 1.4), style: { fontFamily: fam, fontWeight: 500, fontSize: fsz(ty.small), lineHeight: 1.2, letterSpacing: 0.01, color: soft(0.86), textAlign: "center", verticalAlign: "top" } },
        EC_START + 1.0, enter("rise", 0, 0.5, "expo-out")));
      ey += tagH;
    }
    if (cta) {
      step(3);
      out.push(ec({
        id: "end-cta", role: "cta", kind: "text", text: ctaLabel, box: box(center(ctaW), ey, ctaW, ctaH),
        style: { fontFamily: fam, fontWeight: 650, fontSize: fsz(ctaFs), lineHeight: 1, letterSpacing: -0.01, color: primary, background: useInk ? ink : "#ffffff", borderRadius: fsz(ctaH), textAlign: "center", verticalAlign: "middle", boxShadow: "0 14px 34px rgba(0, 0, 0, 0.22)" },
      }, EC_START + 1.1, enter("rise", 0, 0.6, "expo-out")));
      ey += ctaH;
    }
    if (url) {
      step(4);
      out.push(ec({ id: "end-url", role: "caption", kind: "text", text: url, box: box(ty.pad, ey, innerW, urlH * 1.4), style: { fontFamily: fam, fontWeight: 500, fontSize: fsz(ty.small), lineHeight: 1.2, color: soft(0.78), textAlign: "center", verticalAlign: "top" } },
        EC_START + 1.25, enter("fade", 0, 0.4, "out")));
    }
  }
  return out;
}

/** Families: 1:1 is the base when rendered, 4:5 the square variant, 9:16 the tall variant. */
function planFrames(aspects: AspectRatio[]): { base: AspectRatio; square?: AspectRatio; tall?: AspectRatio } {
  const has = (a: AspectRatio) => aspects.includes(a);
  const base: AspectRatio = has("1:1") ? "1:1" : has("4:5") ? "4:5" : "9:16";
  return { base, ...(base === "1:1" && has("4:5") ? { square: "4:5" as const } : {}), ...(base !== "9:16" && has("9:16") ? { tall: "9:16" as const } : {}) };
}

function overrides(base: L[], other: L[]): Record<string, VariantLayerOverride> {
  const out: Record<string, VariantLayerOverride> = {};
  for (const b of base) {
    const o = other.find((x) => x.id === b.id);
    const ov: VariantLayerOverride = {};
    if (!o) ov.visible = false;
    else {
      ov.box = o.box;
      if (o.style?.fontSize !== undefined && o.style.fontSize !== b.style?.fontSize) ov.fontSize = o.style.fontSize;
      if (o.visible !== b.visible) ov.visible = o.visible;
      if ((o.rotation ?? 0) !== (b.rotation ?? 0)) ov.rotation = o.rotation;
    }
    out[b.id] = ov;
  }
  return out;
}

export async function motionToDesign(m: Manifest, o: MotionToDesignOptions): Promise<MotionToDesignResult> {
  if (!isMotionProject(m)) throw new MotionToDesignError("This project has no composed Static → Motion treatment to convert.");
  const warnings: string[] = [];
  const bindings = (m.composition.bindings ?? {}) as Record<string, string>;
  const byId = new Map(m.assets.map((a) => [a.id, a] as const));
  const bound = (k: string) => { const a = bindings[k] ? byId.get(bindings[k]!) : undefined; return usable(a) ? a : undefined; };
  const abs = (a: Asset) => path.join(o.projectDir, a.local_path!);
  const aspects = (["9:16", "4:5", "1:1"] as AspectRatio[]).filter((a) => m.aspect_ratios.includes(a));
  if (!aspects.length) throw new MotionToDesignError("This project renders none of 9:16, 4:5 or 1:1.");
  const treatment = (["subtle", "product", "reinterpretation"].includes(String(varsFor(m, aspects[0]!).treatment)) ? String(varsFor(m, aspects[0]!).treatment) : "subtle") as Treatment;

  // Media: what the template showed (bindings), brand logos when no logo cutout is bound.
  const used: string[] = [];
  const media: Ctx["media"] = {};
  const plate = bound("background_src"), product = bound("product_src");
  if (plate) media.plate = plate.id;
  if (product) media.product = product.id;
  // A product clip bound by a newer template (any *_src variable bound to a video asset other than the background clip).
  const productVideo = Object.entries(bindings).map(([k]) => (k !== "bg_video_src" ? bound(k) : undefined)).find((a) => a?.kind === "video" && !isMock(a));
  if (productVideo) media.productVideo = productVideo.id;
  const bgVideo = bound("bg_video_src");
  if (bgVideo && bgVideo.kind === "video") media.bgVideo = bgVideo.id;
  const clip = [...m.assets].reverse().find((a) => a.role === "motion_clip" && usable(a) && !isMock(a));
  if (clip && clip.id !== media.productVideo) {
    media.clip = clip.id;
    warnings.push("The generated motion clip wasn't in the rendered motion: it's in the layers (hidden), ready to switch on or regenerate.");
  }
  const logoCut = bound("logo_src");
  if (logoCut) media.logo = { id: logoCut.id, ratio: await ratioOf(abs(logoCut)) };
  else if (o.brandLogos?.logo) media.logo = { id: o.brandLogos.logo.id, ratio: await ratioOf(o.brandLogos.logo.file) };
  const invBound = bound("logo_inverse_src");
  if (invBound) media.logoInv = { id: invBound.id, ratio: await ratioOf(abs(invBound)) };
  else if (o.brandLogos?.inverse) media.logoInv = { id: o.brandLogos.inverse.id, ratio: await ratioOf(o.brandLogos.inverse.file) };
  if (!plate) warnings.push("No background plate is bound; the design starts on the brand background.");

  const fam = o.fontFamily ?? o.fontAssets?.[0]?.family ?? "Inter";
  const fonts: DesignFont[] = [];
  const fontAsset = o.fontAssets?.find((f) => f.family.toLowerCase() === fam.toLowerCase());
  if (fontAsset) fonts.push({ family: fontAsset.family, revisionId: fontAsset.revisionId });
  else fonts.push({ family: fam, system: true });

  const plan = planFrames(aspects);
  const layouts = new Map<AspectRatio, L[]>();
  for (const aspect of aspects) layouts.set(aspect, build({ aspect, H: FRAME_H[aspect], T: treatment, v: varsFor(m, aspect), fam, media }));
  const baseLayers = layouts.get(plan.base)!;
  // Colours / text are shared across sizes in a design: say so when the template's per-size legibility differed.
  for (const aspect of aspects) {
    if (aspect === plan.base) continue;
    const diff = layouts.get(aspect)!.filter((l) => l.kind === "text").some((l) => { const b = baseLayers.find((x) => x.id === l.id); return b && (b.style?.color !== l.style?.color || b.style?.textShadow !== l.style?.textShadow); });
    if (diff) warnings.push(`${aspect} used different copy colours for legibility; the editable version uses the ${plan.base} colours in every size.`);
  }
  const layers: DesignLayerInput[] = baseLayers.map((l, i) => ({ ...l, z: i }));
  const variants: Record<string, { width: number; height: number; layers: Record<string, VariantLayerOverride> }> = {};
  if (plan.square) variants.square = { width: W, height: FRAME_H[plan.square], layers: overrides(baseLayers, layouts.get(plan.square)!) };
  if (plan.tall) variants.tall = { width: W, height: FRAME_H[plan.tall], layers: overrides(baseLayers, layouts.get(plan.tall)!) };

  warnings.push("Left out (the design can't draw them): the product / logo drop shadows.");
  const v0 = varsFor(m, plan.base);
  const design = campaignDesignSchema.parse({
    format: "campaign-design-v1",
    mechanism: `Static → Motion ${treatment} treatment, as editable layers`,
    seed: 1, fps: 30, duration: DURATION,
    background: { color: hex(v0.brand_background, "#ffffff") },
    base: { width: W, height: FRAME_H[plan.base] },
    fonts, layers, variants,
  });
  for (const l of design.layers) if (l.src?.revisionId) used.push(l.src.revisionId);
  const assetIds = [...new Set([...used, ...fonts.flatMap((f) => ("revisionId" in f ? [f.revisionId] : []))])];
  return { design, aspects, assetIds, treatment, warnings };
}

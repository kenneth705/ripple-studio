/**
 * Brand presets + per-project brand helpers (pure, browser-safe). Import from `@ripple/core/brand`.
 *
 * A project's `brand` is a snapshot of a preset (`preset_id`) plus any per-project edits. Presets:
 *  - `rippling` (built-in, packages/compositions/brand/brand.json, read-only),
 *  - `none` (built-in "No brand": neutral colours, no logo, CTA-only end card),
 *  - user presets saved in data/config/brands/<id>/brand.json with their logo / font files next to it.
 * File paths in a brand (`logo_asset`, `logo_asset_inverse`, `fonts.file`) are either relative to the brand kit
 * (packages/compositions/brand/, built-in files) or `brands/<id>/<file>` (relative to data/config/, user files).
 * Brand edits never trigger paid generation: they re-run compose + render only (policy.GENERATION_TRIGGER_KEYS).
 */
import { contrastRatio, hexToRgb as legHexToRgb, type Rgb } from "./legibility";
import { RIPPLING_PRESET_ID, RIPPLING_TAGLINE, RIPPLING_WEBSITE } from "./schema";
import type { ApprovedCopy, Brand } from "./schema";

export { contrastRatio };

export { RIPPLING_PRESET_ID, RIPPLING_TAGLINE, RIPPLING_WEBSITE } from "./schema";
export const NO_BRAND_PRESET_ID = "none";
export const BUILTIN_PRESET_IDS = [RIPPLING_PRESET_ID, NO_BRAND_PRESET_ID] as const;


/** Fonts the renderer resolves by name (Hyperframes 0.9.13 bundled set; Inter ships in the brand kit). */
export const CURATED_FONTS = [
  "Inter", "Poppins", "Montserrat", "Outfit", "Roboto", "Open Sans", "Lato", "Nunito", "Oswald", "Archivo Black",
  "Playfair Display", "EB Garamond", "Space Mono",
] as const;

/** "No brand": neutral graphite end card, no logo, CTA only. */
export const NO_BRAND: Brand = {
  preset_id: NO_BRAND_PRESET_ID,
  name: "No brand",
  colors: { primary: "#1f1f24", secondary: "#c9c9d1", accent: "#8a8a96", background: "#ffffff", text: "#1b1b1f", primary_deep: "#0d0d10", primary_light: "#3a3a42" },
  fonts: { heading: "Inter", body: "Inter" },
  tone: "Clear, plain-spoken and direct.",
  end_card: "cta",
};

// ---------------------------------------------------------------------------
// Colour maths (sRGB, deterministic)
// ---------------------------------------------------------------------------

// hexToRgb / contrastRatio / Rgb are legibility.ts's (one implementation of the WCAG maths for the whole core).
const hexToRgb = (hex: string): Rgb => legHexToRgb(hex.slice(0, 7));
export function rgbToHex([r, g, b]: Rgb): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}
/** Mix a toward b by t (0..1). */
export function mix(a: string, b: string, t: number): string {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}
/** The candidate with the best contrast on `bg` (first wins ties). Legibility code picks brand colours with this. */
export function pickReadable(bg: string, candidates: string[]): string {
  let best = candidates[0] ?? "#ffffff";
  let score = -1;
  for (const c of candidates) {
    const s = contrastRatio(bg, c);
    if (s > score + 1e-9) {
      best = c;
      score = s;
    }
  }
  return best;
}

/** Gradient floor / dark scrim derived from primary when a brand does not set one. */
export const derivePrimaryDeep = (primary: string) => mix(primary, "#000000", 0.4);
/** Gradient highlight derived from primary when a brand does not set one. */
export const derivePrimaryLight = (primary: string) => mix(primary, "#ffffff", 0.22);

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}

// ---------------------------------------------------------------------------
// Template variables
// ---------------------------------------------------------------------------

/** True when the brand has a logo to show (and the end card is the full one for the end-card lockup). */
export const brandHasLogo = (b: Pick<Brand, "logo_asset">) => !!b.logo_asset;

/**
 * Template variables a brand contributes (lowest priority: copy, composition edits and bindings win).
 * Ids follow contracts §4; templates ignore ids they do not declare.
 */
export function brandVariables(b: Brand): Record<string, string | boolean> {
  const c = b.colors;
  return {
    brand_primary: c.primary,
    brand_secondary: c.secondary,
    brand_accent: c.accent,
    brand_background: c.background,
    brand_text: c.text,
    brand_primary_deep: c.primary_deep ?? derivePrimaryDeep(c.primary),
    brand_primary_light: c.primary_light ?? derivePrimaryLight(c.primary),
    brand_show_logo: brandHasLogo(b),
    brand_end_card: b.end_card ?? "full",
    end_tagline: b.tagline ?? "",
    cta_url: b.website ?? "",
  };
}

/** CSS font stack for a brand (uploaded font first under a fixed alias, then the named family, then Inter). */
export const BRAND_FONT_ALIAS = "Ripple Brand Font";
export function brandFontStack(b: Pick<Brand, "fonts">): string {
  const q = (s: string) => `"${s.replace(/["\\<>{};]/g, "")}"`;
  const fams = [...(b.fonts.file ? [BRAND_FONT_ALIAS] : []), b.fonts.heading, "Inter", "Noto Sans JP"].filter((f, i, a) => a.indexOf(f) === i);
  return `${fams.map(q).join(", ")}, system-ui, sans-serif`;
}

/**
 * Per-project brand stylesheet written into every bundle as assets/brand/project.css (brand.css @imports it):
 * the uploaded font's @font-face and the font stack. Only the font lives here; colours are template variables.
 */
export function brandCss(b: Pick<Brand, "fonts">): string {
  const out = ["/* Generated per project by the compose stage (core brandCss). Do not edit. */"];
  if (b.fonts.file) {
    const ext = b.fonts.file.split(".").pop()?.toLowerCase();
    const fmt = ext === "woff2" ? "woff2" : ext === "woff" ? "woff" : ext === "otf" ? "opentype" : "truetype";
    out.push(`@font-face { font-family: "${BRAND_FONT_ALIAS}"; src: url("${b.fonts.file}") format("${fmt}"); font-weight: 100 900; font-display: block; }`);
  }
  out.push(`:root { --brand_font_stack: ${brandFontStack(b)}; }`);
  // A literal rule so the renderer's font resolver sees the named family (it scans font-family declarations).
  out.push(`.rp-brand-font { font-family: ${brandFontStack(b)}; }`);
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Brand-level copy precedence
// ---------------------------------------------------------------------------

export const isRipplingBrand = (b: Pick<Brand, "preset_id">) => b.preset_id === RIPPLING_PRESET_ID;
const sameText = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.toLowerCase();

/** Rippling's brand-level copy that older project creation seeded into every project (2026-12-01 New project flow). */
export const RIPPLING_SEED_COPY = { tagline: RIPPLING_TAGLINE, website: RIPPLING_WEBSITE, cta_text: "Book a demo" } as const;

/**
 * Brand-level end-card fields (tagline, website) come from the project's brand; `approved_copy.extra.tagline` /
 * `cta_url` override them per project. A value that is exactly Rippling's default in a project whose brand is NOT
 * Rippling was seeded, not typed (old New-project flow, fixture copy, a brand switch from No brand): it is no
 * override, so it is dropped here and the brand's own value flows in. Rippling projects are returned unchanged.
 */
export function brandScopedCopy<C extends Pick<ApprovedCopy, "cta_url" | "extra">>(copy: C, brand: Pick<Brand, "preset_id" | "website">): C {
  if (isRipplingBrand(brand)) return copy;
  const leakTag = sameText(copy.extra?.tagline, RIPPLING_SEED_COPY.tagline);
  const leakUrl = sameText(copy.cta_url, RIPPLING_SEED_COPY.website);
  if (!leakTag && !leakUrl) return copy;
  const out = { ...copy, extra: { ...copy.extra } };
  if (leakTag) delete out.extra.tagline;
  if (leakUrl) {
    if (brand.website) out.cta_url = brand.website;
    else delete out.cta_url;
  }
  return out;
}

/** The end-card tagline a project shows: its explicit override ("" hides it), else the brand's tagline. */
export function effectiveTagline(copy: Pick<ApprovedCopy, "cta_url" | "extra">, brand: Pick<Brand, "preset_id" | "website" | "tagline">): string {
  const c = brandScopedCopy(copy, brand);
  return typeof c.extra?.tagline === "string" ? c.extra.tagline : brand.tagline ?? "";
}

// ---------------------------------------------------------------------------
// Inks (text colours) that read on a given backing
// ---------------------------------------------------------------------------

/** Brand ink for dark scrims / backings (mirror of motion.js RP.inkRgb): the gradient floor pushed toward black. */
export function brandInk(b: Pick<Brand, "colors">): string {
  const deep = (b.colors.primary_deep ?? derivePrimaryDeep(b.colors.primary)).toLowerCase();
  if (deep === "#4a0039") return "#140612";
  const [r, g, bl] = hexToRgb(deep);
  return rgbToHex([r * 0.27 + 4, g * 0.27 + 4, bl * 0.27 + 4]);
}

/**
 * End-card colours as the brand end-card block (packages/compositions/brand/blocks/end-card.html) picks them at
 * render time: white type on the brand ground when it reads (line ≥ 3:1 large type; tagline / URL ≥ 4.5:1, solid
 * white when the translucent white falls short), else the brand text colour (dark card) when that reads better.
 * Kept in step with the block's script; the QA ink check uses it.
 */
export function endCardInks(b: Pick<Brand, "colors">): { ground: string; line: string; tagline: string; url: string; cta_bg: string; cta_fg: string; dark: boolean } {
  const ground = b.colors.primary;
  const white = contrastRatio(ground, "#ffffff");
  const ink = pickReadable(ground, [b.colors.text, "#1b1b1f"]);
  const inkC = contrastRatio(ground, ink);
  if (white < 3 || (white < 4.5 && inkC >= 4.5 && inkC > white)) return { ground, line: ink, tagline: ink, url: ink, cta_bg: ink, cta_fg: ground, dark: true };
  const soft = (a: number) => mix(ground, "#ffffff", a);
  return {
    ground, line: "#ffffff",
    tagline: contrastRatio(ground, soft(0.86)) >= 4.5 ? soft(0.86) : "#ffffff",
    url: contrastRatio(ground, soft(0.78)) >= 4.5 ? soft(0.78) : "#ffffff",
    cta_bg: "#ffffff", cta_fg: ground, dark: false,
  };
}

// Migration lives in schema.ts (Brand parses through it); re-exported here.
export { migrateBrand } from "./schema";

// ---------------------------------------------------------------------------
// Brand file paths
// ---------------------------------------------------------------------------

/** User preset ids: lowercase slug. */
export const BRAND_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const isBrandId = (s: unknown): s is string => typeof s === "string" && BRAND_ID.test(s);
/** A user brand file path: brands/<id>/<file> (no traversal). */
export const USER_BRAND_FILE = /^brands\/([a-z0-9][a-z0-9-]{0,47})\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/;
/** A built-in kit file path (logo/…, fonts/…). */
export const KIT_FILE = /^(logo|fonts)\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
export const isBrandFilePath = (p: unknown): p is string => typeof p === "string" && (USER_BRAND_FILE.test(p) || KIT_FILE.test(p)) && !p.includes("..");

export function slugBrandId(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "brand";
}

// ---------------------------------------------------------------------------
// SVG sanitising
// ---------------------------------------------------------------------------

export class SvgError extends Error {}

/**
 * Make an uploaded SVG logo inert: drop scripts, foreignObject, event handlers, external references (href / xlink:href
 * / url() / @import to anything but an in-document #id or an embedded raster data:image), DOCTYPE / entities, and
 * processing instructions. Throws SvgError when the text is not an <svg> document. Deterministic; the output is what
 * gets stored and rendered.
 */
export function sanitizeSvg(input: string): string {
  let s = input.replace(/^\uFEFF/, "");
  if (/<!ENTITY/i.test(s)) throw new SvgError("SVG entities aren't allowed.");
  s = s.replace(/<\?[\s\S]*?\?>/g, "").replace(/<!DOCTYPE[\s\S]*?>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  s = s.trim();
  if (!/^<svg[\s>]/i.test(s) || !/<\/svg>\s*$/i.test(s)) throw new SvgError("That file isn't an SVG image.");
  // Elements that can run code, embed documents or pull other files.
  for (const tag of ["script", "foreignObject", "iframe", "object", "embed", "audio", "video", "handler", "listener"]) {
    s = s.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "").replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }
  // Event handler attributes (onload=…, onclick=…), quoted or not.
  s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // href / xlink:href / src: keep only #fragment and data:image/(png|jpeg|webp|gif) values.
  s = s.replace(/\s+((?:xlink:)?href|src)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (all, _attr, _q, a, b, c) => {
    const v = String(a ?? b ?? c ?? "").trim();
    return /^#[A-Za-z][\w.-]*$/.test(v) || /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(v) ? all : "";
  });
  // CSS: no @import, no url() except #fragment, no expression()/javascript:.
  s = s.replace(/@import[^;]*;?/gi, "");
  s = s.replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (all, _q, v) => (/^#[A-Za-z][\w.-]*$/.test(String(v).trim()) ? all : "none"));
  s = s.replace(/javascript\s*:/gi, "").replace(/expression\s*\(/gi, "(");
  return s;
}

/** A white version of an (already sanitised) SVG logo: same shape, every painted pixel white (SVG filter). */
export function inverseSvg(svg: string): string {
  const open = /^<svg\b[^>]*>/i.exec(svg);
  if (!open) throw new SvgError("not an svg");
  const body = svg.slice(open[0].length).replace(/<\/svg>\s*$/i, "");
  return `${open[0]}<defs><filter id="rp-white" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feFlood flood-color="#ffffff"/><feComposite in2="SourceAlpha" operator="in"/></filter></defs><g filter="url(#rp-white)">${body}</g></svg>`;
}

// ---------------------------------------------------------------------------
// Palette extraction (deterministic)
// ---------------------------------------------------------------------------

export interface PaletteProposal {
  /** Dominant colours, most prominent first (≤ 6). */
  swatches: string[];
  colors: Brand["colors"];
  /** 0..1: how sure the extraction is (a colourful, clearly dominant hue = high; a grey / white image = low). */
  confidence: number;
}

/**
 * Brand colours from raw RGBA pixels (e.g. a 96x96 downscale of the static or the logo). Deterministic: a fixed
 * 4-bit-per-channel histogram, buckets merged by distance, ranked by population weighted by saturation (brand colours
 * are the saturated ones; white/grey grounds and text are background / text roles).
 */
export function extractPalette(rgba: Uint8Array | Uint8ClampedArray, opts: { channels?: 3 | 4 } = {}): PaletteProposal {
  const ch = opts.channels ?? 4;
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let total = 0;
  for (let i = 0; i + ch - 1 < rgba.length; i += ch) {
    if (ch === 4 && rgba[i + 3]! < 128) continue; // transparent logo pixels
    const r = rgba[i]!, g = rgba[i + 1]!, b = rgba[i + 2]!;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const e = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n++;
    e.r += r;
    e.g += g;
    e.b += b;
    buckets.set(key, e);
    total++;
  }
  if (!total) return { swatches: [], colors: { ...NO_BRAND.colors }, confidence: 0 };
  // Bucket means, sorted by population then key (stable tie-break).
  let cols = [...buckets.entries()]
    .map(([k, e]) => ({ k, n: e.n, rgb: [e.r / e.n, e.g / e.n, e.b / e.n] as Rgb }))
    .sort((a, b) => b.n - a.n || a.k - b.k);
  // Merge near colours (greedy, in rank order).
  const merged: { n: number; rgb: Rgb }[] = [];
  for (const c of cols) {
    const near = merged.find((m) => dist(m.rgb, c.rgb) < 42);
    if (near) {
      const t = near.n + c.n;
      near.rgb = [(near.rgb[0] * near.n + c.rgb[0] * c.n) / t, (near.rgb[1] * near.n + c.rgb[1] * c.n) / t, (near.rgb[2] * near.n + c.rgb[2] * c.n) / t];
      near.n = t;
    } else merged.push({ n: c.n, rgb: c.rgb });
  }
  cols = [];
  // Chroma (max-min), not HSL saturation: pale sky / cream areas have high HSL saturation but little colour.
  // Primary is the brand ground of the end card (white type on it), so colours that hold white text score higher.
  const ranked = merged
    .map((m) => {
      const [, s, l] = rgbToHsl(m.rgb);
      const chroma = (Math.max(...m.rgb) - Math.min(...m.rgb)) / 255;
      const share = m.n / total;
      const hex = rgbToHex(m.rgb);
      const holdsWhite = contrastRatio(hex, "#ffffff") >= 3 ? 1.6 : 1;
      return { hex, share, s, l, chroma, score: chroma * chroma * Math.sqrt(share) * holdsWhite };
    })
    .filter((x) => x.share >= 0.004);
  const swatches = [...ranked].sort((a, b) => b.share - a.share).slice(0, 6).map((x) => x.hex);
  const brandish = ranked.filter((x) => x.chroma >= 0.22 && x.l > 0.1 && x.l < 0.9).sort((a, b) => b.score - a.score || a.hex.localeCompare(b.hex));
  const lights = ranked.filter((x) => x.l >= 0.85).sort((a, b) => b.share - a.share);
  const darks = ranked.filter((x) => x.l <= 0.22).sort((a, b) => b.share - a.share);

  // No colourful candidate (a monochrome logo): its most common non-light colour.
  const solid = ranked.filter((x) => x.l < 0.85).sort((a, b) => b.share - a.share || a.hex.localeCompare(b.hex));
  const primary = brandish[0]?.hex ?? solid[0]?.hex ?? NO_BRAND.colors.primary;
  const accent = brandish.find((x) => hueGap(x.hex, primary) > 40)?.hex ?? brandish[1]?.hex ?? mix(primary, "#ffffff", 0.35);
  const secondary = brandish.find((x) => x.hex !== primary && x.hex !== accent)?.hex ?? mix(primary, "#ffffff", 0.7);
  const background = lights[0]?.hex ?? "#ffffff";
  const text = pickReadable(background, [darks[0]?.hex ?? "#1b1b1f", "#1b1b1f", "#ffffff"]);
  const top = brandish[0];
  const conf = top ? Math.min(1, top.chroma * 0.6 + Math.min(top.share, 0.3) * 1.5 + (brandish[1] ? Math.max(0, (top.score - brandish[1].score) / top.score) * 0.3 : 0.3)) : 0.1;
  return {
    swatches,
    colors: { primary, secondary, accent, background, text, primary_deep: derivePrimaryDeep(primary), primary_light: derivePrimaryLight(primary) },
    confidence: Math.round(conf * 100) / 100,
  };
}

function dist(a: Rgb, b: Rgb): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
function hueGap(a: string, b: string): number {
  const ha = rgbToHsl(hexToRgb(a))[0];
  const hb = rgbToHsl(hexToRgb(b))[0];
  const d = Math.abs(ha - hb) % 360;
  return d > 180 ? 360 - d : d;
}

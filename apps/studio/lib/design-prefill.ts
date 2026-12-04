/**
 * Prefill the early fields of an imported frame (Figma SVG / static): Copy (headline, subhead, CTA, URL, offer,
 * disclosure) from the design's text layer roles, Brief (product, audience, goal, claims / proof points) from the
 * ad understanding (vision LLM, cached; the mock backend answers from the text alone), and — for projects on the
 * "No brand" preset only — brand colours from the frame's dominant fills and the font when it maps to a curated one.
 *
 * Never overwrites what the user typed: `manifest.autofill.values[path]` records what the studio wrote; a later pass
 * only touches a field whose current value is still exactly that. Pure helpers here; `enrichFromUnderstanding` is the
 * one server step (load → understand → merge → save → publish).
 */
import { CURATED_FONTS, NO_BRAND_PRESET_ID, contrastRatio, derivePrimaryDeep, derivePrimaryLight, type PaletteProposal } from "@ripple/core/brand";
import type { AdUnderstanding } from "@ripple/core/ad-understanding";
import type { Brand, Brief, Claim, Manifest } from "@ripple/core/schema";
import type { CampaignDesign, DesignLayer } from "@ripple/design";

export type AutofillSource = "figma" | "static";
export type Autofill = NonNullable<Manifest["autofill"]>;

const clean = (t?: string) => (t ?? "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
const URL_RE = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?$/i;
const OFFER_RE = /(\d+\s?%\s*off|\bfree\b|\bsave\b|\bdiscount\b|\bdeal\b|\boffer\b|\btrial\b|[$€£]\s?\d)/i;
const DISCLOSURE_RE = /(terms|conditions|\bt&c|restrictions apply|disclaimer|©|\*\s?\w|see .* for details|eligib)/i;
const ARROW_RE = /\s*[→›»>]+\s*$/;

/** What the frame's own text says, by role (pure). */
export interface FrameCopy {
  headline?: string;
  subhead?: string;
  cta_text?: string;
  cta_url?: string;
  offer?: string;
  disclosure?: string;
  /** Short facts shown on the frame ("4K", "<1s", "600+ models"). */
  proof: string[];
  /** Short labels (eyebrows / badges such as "NOW ON FAL"). */
  labels: string[];
}

function overlapsLine(a: DesignLayer, b: DesignLayer): boolean {
  const top = Math.max(a.box.y, b.box.y);
  const bottom = Math.min(a.box.y + a.box.h, b.box.y + b.box.h);
  return bottom - top > Math.min(a.box.h, b.box.h) * 0.5 && b.box.x >= a.box.x - 1 && b.box.x <= a.box.x + a.box.w + 1;
}

export function frameCopy(design: CampaignDesign): FrameCopy {
  const texts = design.layers.filter((l) => l.kind === "text" && l.visible && clean(l.text));
  const first = (role: string) => texts.find((l) => l.role === role);
  const used = new Set<string>();
  const take = (l: DesignLayer | undefined) => {
    if (!l) return undefined;
    used.add(l.id);
    return clean(l.text);
  };
  const out: FrameCopy = { proof: [], labels: [] };
  out.headline = take(first("headline"));
  const sub = first("subhead");
  if (sub) {
    // Inline highlights set as their own text runs on the subhead's last line ("Pay per output, *scale to zero.*").
    const runs = texts.filter((l) => l.id !== sub.id && l.role === "other" && overlapsLine(sub, l)).sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    out.subhead = [take(sub), ...runs.map((r) => take(r))].filter(Boolean).join(" ");
  }
  const cta = take(first("cta"));
  if (cta) out.cta_text = cta.replace(ARROW_RE, "");
  for (const l of texts) {
    if (used.has(l.id)) continue;
    const t = clean(l.text);
    if (!out.cta_url && URL_RE.test(t) && !/\s/.test(t)) {
      out.cta_url = t;
      used.add(l.id);
    } else if (!out.disclosure && DISCLOSURE_RE.test(t) && t.length >= 12) {
      out.disclosure = t;
      used.add(l.id);
    } else if (!out.offer && OFFER_RE.test(t) && t.length <= 80) {
      out.offer = t;
      used.add(l.id);
    }
  }
  for (const l of texts) {
    if (used.has(l.id)) continue;
    const t = clean(l.text);
    if (t.length <= 28 && /\d/.test(t)) out.proof.push(t);
    else if (t.length <= 32 && t === t.toUpperCase() && /[A-Z]/.test(t)) out.labels.push(t);
  }
  return out;
}

/** Product name from a URL ("fal.ai/models" → "fal"). */
export function productFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const host = url.replace(/^https?:\/\//i, "").split("/")[0]!.replace(/^www\./i, "");
  const root = host.split(".")[0];
  return root && root.length >= 2 ? root : undefined;
}

/** The family a curated font maps to (case-insensitive), else undefined. */
export function curatedFont(family?: string): string | undefined {
  if (!family) return undefined;
  return CURATED_FONTS.find((f) => f.toLowerCase() === family.trim().toLowerCase());
}

const HEX6 = /^#[0-9a-fA-F]{6}$/;

/** Brand colours from the frame: the palette of the flattened frame, with the design's own ground and text inks. */
export function frameColors(design: CampaignDesign, palette: PaletteProposal | null, base: Brand["colors"]): Brand["colors"] | null {
  const headline = design.layers.find((l) => l.role === "headline" && l.kind === "text");
  const ground = HEX6.test(design.background.color) ? design.background.color.toLowerCase() : undefined;
  const ink = headline?.style.color && HEX6.test(headline.style.color) ? headline.style.color.toLowerCase() : undefined;
  // Accent: a saturated text colour on the frame (a highlighted run, a coloured label), else the palette's.
  const accentInk = design.layers
    .filter((l) => l.kind === "text" && l.style.color && HEX6.test(l.style.color))
    .map((l) => l.style.color!.toLowerCase())
    .find((c) => c !== ink && saturation(c) > 0.35);
  if (!palette && !ground && !ink) return null;
  const p = palette && palette.confidence >= 0.15 ? palette.colors : null;
  const primary = (accentInk && saturation(accentInk) > 0.35 ? accentInk : undefined) ?? p?.primary ?? base.primary;
  const background = ground ?? p?.background ?? base.background;
  const text = ink && contrastRatio(ink, background) >= 3 ? ink : (p?.text ?? base.text);
  return {
    ...base,
    primary,
    secondary: p?.secondary ?? base.secondary,
    accent: p?.accent && p.accent.toLowerCase() !== primary ? p.accent : (accentInk ?? base.accent),
    background,
    text,
    primary_deep: derivePrimaryDeep(primary),
    primary_light: derivePrimaryLight(primary),
  };
}

function saturation(hex: string): number {
  const n = parseInt(hex.slice(1, 7), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

// ---------------------------------------------------------------------------
// Field paths + merge

type Getter = (m: Pick<Manifest, "brief" | "brand">) => unknown;
const GET: Record<string, Getter> = {
  "brief.product": (m) => m.brief.product,
  "brief.audience": (m) => m.brief.audience,
  "brief.goal": (m) => m.brief.goal,
  "brief.claims": (m) => m.brief.claims,
  "brief.approved_copy.headline": (m) => m.brief.approved_copy.headline,
  "brief.approved_copy.subhead": (m) => m.brief.approved_copy.subhead ?? "",
  "brief.approved_copy.cta_text": (m) => m.brief.approved_copy.cta_text,
  "brief.approved_copy.cta_url": (m) => m.brief.approved_copy.cta_url ?? "",
  "brief.approved_copy.offer": (m) => m.brief.approved_copy.offer ?? "",
  "brief.approved_copy.disclosure": (m) => m.brief.approved_copy.disclosure ?? "",
  "brand.name": (m) => m.brand.name,
  "brand.colors": (m) => m.brand.colors,
  "brand.fonts": (m) => m.brand.fonts,
  "brand.tone": (m) => m.brand.tone,
  "brand.website": (m) => m.brand.website ?? "",
};
export const AUTOFILL_PATHS = Object.keys(GET);

function setPath(m: { brief: Brief; brand: Brand }, path: string, v: unknown): void {
  const [root, a, b] = path.split(".");
  if (root === "brief" && a === "approved_copy" && b) (m.brief.approved_copy as Record<string, unknown>)[b] = v;
  else if (root === "brief" && a) (m.brief as Record<string, unknown>)[a] = v;
  else if (root === "brand" && a) (m.brand as Record<string, unknown>)[a] = v;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * Write proposed values into a manifest's brief / brand. A path is written only when the field is untouched: its
 * current value equals what the studio last wrote (`prev.values`), or — on the first pass — it equals the value the
 * project was created with (`baseline`). Returns the new brief / brand and the updated autofill record.
 */
export function mergeAutofill(
  m: Pick<Manifest, "brief" | "brand" | "autofill">,
  proposed: Record<string, unknown>,
  o: { source: AutofillSource; baseline?: Pick<Manifest, "brief" | "brand">; status?: Autofill["status"]; model?: string; at?: string },
): { brief: Brief; brand: Brand; autofill: Autofill } {
  const next = { brief: structuredClone(m.brief), brand: structuredClone(m.brand) };
  const prev = m.autofill;
  const values: Record<string, unknown> = { ...(prev?.values ?? {}) };
  const filled = new Set(prev?.filled ?? []);
  for (const [path, value] of Object.entries(proposed)) {
    const get = GET[path];
    if (!get || isEmpty(value)) continue;
    const cur = get(m);
    const untouched = path in values ? same(cur, values[path]) : o.baseline ? same(cur, GET[path]!(o.baseline)) : true;
    if (!untouched) continue;
    setPath(next, path, value);
    values[path] = get(next);
    filled.add(path);
  }
  // Record the current value of every managed path, so later passes can tell user edits apart.
  for (const path of AUTOFILL_PATHS) if (!(path in values)) values[path] = GET[path]!(next);
  return {
    ...next,
    autofill: {
      source: o.source,
      status: o.status ?? prev?.status ?? "done",
      values,
      filled: [...filled].sort(),
      ...(o.model ?? prev?.model ? { model: o.model ?? prev?.model } : {}),
      at: o.at ?? new Date().toISOString(),
    },
  };
}

/** Paths whose current value is still what the studio filled in (the "from Figma" tags). */
export function autofilledPaths(m: Pick<Manifest, "brief" | "brand" | "autofill">): Set<string> {
  const a = m.autofill;
  if (!a) return new Set();
  return new Set(a.filled.filter((p) => GET[p] && same(GET[p]!(m), a.values[p])));
}

// ---------------------------------------------------------------------------
// Proposals

/** Copy fields from the frame's text layers. */
export function copyProposal(c: FrameCopy): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (c.headline) p["brief.approved_copy.headline"] = c.headline;
  if (c.subhead) p["brief.approved_copy.subhead"] = c.subhead;
  if (c.cta_text) p["brief.approved_copy.cta_text"] = c.cta_text;
  if (c.cta_url) p["brief.approved_copy.cta_url"] = c.cta_url;
  if (c.offer) p["brief.approved_copy.offer"] = c.offer;
  if (c.disclosure) p["brief.approved_copy.disclosure"] = c.disclosure;
  const product = productFromUrl(c.cta_url);
  if (product) p["brief.product"] = product;
  return p;
}

const claimsOf = (texts: string[], source: string): Claim[] =>
  [...new Set(texts.map(clean).filter(Boolean))].slice(0, 8).map((text, i) => ({ id: `figma-claim-${i + 1}`, text, approved: true, source }));

/** The product / brand name as the ad shows it, without the model's asides ("fal (FAL)" → "fal"). */
export function productName(u: AdUnderstanding): string {
  return clean(u.product.name.replace(/\s*\([^)]*\)/g, ""));
}

/** Brief fields from an ad understanding (and the frame's own proof points). */
export function understandingProposal(u: AdUnderstanding, c: FrameCopy, source: AutofillSource): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  const label = source === "figma" ? "From the Figma frame" : "From the uploaded static";
  const name = productName(u);
  if (name) p["brief.product"] = u.product.category && u.product.category.length <= 48 ? `${name} (${u.product.category})` : name;
  if (u.audience) p["brief.audience"] = u.audience;
  if (u.message) p["brief.goal"] = u.message;
  if (u.offer && !c.offer) p["brief.approved_copy.offer"] = u.offer;
  const claims = claimsOf([...u.claims, ...u.proof_points, ...c.proof], label);
  if (claims.length) p["brief.claims"] = claims;
  return p;
}

/** Brand fields for a "No brand" project: the frame's colours, font and (from the understanding) name and tone. */
export function brandProposal(o: { brand: Brand; design: CampaignDesign; palette: PaletteProposal | null; understanding?: AdUnderstanding; copy: FrameCopy }): Record<string, unknown> {
  if (o.brand.preset_id !== NO_BRAND_PRESET_ID) return {};
  const p: Record<string, unknown> = {};
  const colors = frameColors(o.design, o.palette, o.brand.colors);
  if (colors) p["brand.colors"] = colors;
  const headline = o.design.layers.find((l) => l.role === "headline" && l.kind === "text");
  const body = o.design.layers.find((l) => l.role === "subhead" && l.kind === "text") ?? headline;
  const heading = curatedFont(headline?.style.fontFamily);
  if (heading) p["brand.fonts"] = { heading, body: curatedFont(body?.style.fontFamily) ?? heading };
  const name = (o.understanding && productName(o.understanding)) || productFromUrl(o.copy.cta_url);
  if (name) p["brand.name"] = name;
  if (o.understanding?.tone) p["brand.tone"] = o.understanding.tone;
  if (o.copy.cta_url) p["brand.website"] = o.copy.cta_url.replace(/^https?:\/\//i, "").split("/")[0];
  return p;
}

/**
 * V3 reference ad → recreate with our brand (pure, browser-safe; tested). The server half is lib/reference-recreate.ts.
 *
 * A competitor's static is imported as layers (plate, product cutout, text, logo). Recreating it:
 * - an audit (vision LLM) names the competitor and flags its branding / UI in the plate or the product picture;
 * - every text layer gets new copy (text LLM) in the same role, line count and length, in our brand's voice, using
 *   the user's own lines where given; competitor names never survive (scrubbed in code after the model);
 * - the reference palette maps onto the brand's colour tokens (pills / CTA → primary, highlights → primary or
 *   accent, neutral ink → the brand ink with the best contrast on what sits under it), so a later brand change can
 *   re-map them token for token (lib/design-binding.ts).
 */
import { z } from "zod";
import { contrastRatio, derivePrimaryDeep, derivePrimaryLight } from "@ripple/core/brand";
import { hexToRgb } from "@ripple/core/legibility";
import type { Brand } from "@ripple/core/schema";
import { LAYOUT_FAMILIES, type CampaignDesign, type DesignLayer, type DesignOpInput } from "@ripple/design";

export const RECREATE_VERSION = "reference-recreate-v2";
export const AUDIT_ENDPOINT = "openrouter/router/vision";
export const COPY_ENDPOINT = "openrouter/router";
/** Rough price of the LLM steps (audit + copy + final check) for the estimate; image edits are priced per job. */
export const RECREATE_LLM_USD = 0.08;

const clean = (t?: string) => (t ?? "").replace(/\s+/g, " ").trim();
const URL_RE = /^(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:\/\S*)?$/i;
const ARROW_RE = /\s*[→›»>]+\s*$/;

// ---------------------------------------------------------------------------------------------------------------
// Text layers of the reference
// ---------------------------------------------------------------------------------------------------------------

export interface RefTextLayer {
  id: string;
  role: string;
  text: string;
  /** Explicit lines in the layer text (the layout wraps the rest). */
  lines: number;
  chars: number;
  /** Characters of the longest line. */
  max_line: number;
  /** "url": a web address (always our website); "arrow": a CTA ending in an arrow (kept). */
  kind?: "url";
}

export function referenceTextLayers(design: Pick<CampaignDesign, "layers">): RefTextLayer[] {
  return design.layers
    .filter((l) => l.kind === "text" && l.visible && clean(l.text))
    .map((l) => {
      const lines = l.text!.split("\n").map((s) => s.trim()).filter(Boolean);
      const t = clean(l.text);
      return {
        id: l.id, role: l.role, text: lines.join("\n"), lines: lines.length, chars: t.length, max_line: Math.max(...lines.map((s) => s.length)),
        ...(URL_RE.test(t) && !/\s/.test(t) ? { kind: "url" as const } : {}),
      };
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Audit (vision)
// ---------------------------------------------------------------------------------------------------------------

const s = (max: number) => z.string().trim().max(max).catch("");
const flag = z.object({ has_competitor_branding: z.boolean().catch(false), notes: s(400) }).catch({ has_competitor_branding: false, notes: "" });
const pct = z.number().min(0).max(100);

export const ReferenceAudit = z.object({
  /** Every brand / product / company name of the advertiser (and its sub-brands) the ad shows or implies. */
  competitor_names: z.array(z.string().trim().min(2).max(60)).max(8).catch([]),
  /** One sentence: what the ad sells and the promise it makes (in neutral words). */
  message: s(400),
  /** How the copy is built: hook, proof, offer, CTA, in a few words. */
  structure: s(300),
  audience: s(200),
  plate: flag,
  product: flag,
  /** Where the competitor's logo sits on the frame (% of the frame), when there is one. */
  logo_box: z.object({ x: pct, y: pct, w: pct, h: pct }).nullable().catch(null).optional(),
  /** V4: the idea and the grammar to keep (never coordinates); the layout family our redesign must avoid. */
  idea: z
    .object({
      hook: s(300), angle: s(300), offer: s(200), proof: s(300), energy: s(120), density: s(120), palette_roles: s(300), type_contrast: s(200),
      layout_family: z.enum(LAYOUT_FAMILIES).nullable().catch(null),
      has_legal: z.boolean().catch(false),
    })
    .optional()
    .catch(undefined),
});
export type ReferenceAudit = z.infer<typeof ReferenceAudit>;

export const AUDIT_SYSTEM = `You audit a competitor's static ad so a designer can recreate it for a different brand. Be literal and concrete. Reply with one JSON object only, no prose.`;

export function auditPrompt(o: { layers: RefTextLayer[]; images: string[]; brandName: string }): string {
  return [
    `Images, in order: ${o.images.map((l, i) => `${i + 1}. ${l}`).join("; ")}.`,
    `Text read off the ad, by layer role:`,
    ...o.layers.map((l) => `- ${l.role}: ${JSON.stringify(l.text)}`),
    ``,
    `The ad will be recreated for "${o.brandName}". Return JSON:`,
    `{"competitor_names": [every brand, company or product name of the ADVERTISER shown or written anywhere, including in UI screenshots and URLs, e.g. "Acme", "Acme Pay"; never "${o.brandName}"],`,
    ` "message": "what the ad sells and promises, one neutral sentence",`,
    ` "structure": "how the copy is built (hook / proof / offer / CTA)",`,
    ` "audience": "who it targets",`,
    ` "plate": {"has_competitor_branding": true if the background picture (text already removed) still shows the advertiser's logo, name, wordmark or product UI, "notes": "what and where"},`,
    ` "product": {"has_competitor_branding": true if the product picture shows the advertiser's logo, name or branded UI, "notes": "what and where"},`,
    ` "logo_box": {"x","y","w","h"} percent of the full ad frame where the advertiser's main logo sits, or null,`,
    ` "idea": {"hook": "what stops the scroll, in neutral words", "angle": "the persuasion angle", "offer": "the offer, or empty", "proof": "the proof it gives, or empty",`,
    `   "energy": "calm / urgent / playful … in a few words", "density": "how many words and elements, in a few words",`,
    `   "palette_roles": "the colour ROLES (e.g. dark ground, one loud accent on the offer, white ink), no hex",`,
    `   "type_contrast": "e.g. a huge bold headline at ~3x the body, heavy vs light",`,
    `   "layout_family": one of ${JSON.stringify(LAYOUT_FAMILIES)} that best describes the ad's layout,`,
    `   "has_legal": true if it carries a legal / terms line}}`,
  ].join("\n");
}

export function parseAudit(text: string, brandName: string): ReferenceAudit {
  const a = ReferenceAudit.parse(extractFirstJson(text));
  const own = brandName.trim().toLowerCase();
  return { ...a, competitor_names: [...new Set(a.competitor_names.filter((n) => n.trim().toLowerCase() !== own))] };
}

/** First JSON object in a reply (tolerates code fences and prose). */
export function extractFirstJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  return JSON.parse(body.slice(start, end + 1));
}

/** Competitor names to scrub: the audit's, plus the root of any web address on the ad that isn't ours. */
export function competitorNames(audit: Pick<ReferenceAudit, "competitor_names">, layers: RefTextLayer[], brand: Pick<Brand, "name" | "website">): string[] {
  const own = new Set([brand.name.toLowerCase(), ...(brand.website ? [hostRoot(brand.website) ?? ""] : [])].filter(Boolean));
  const out = new Set<string>();
  for (const n of audit.competitor_names) if (!own.has(n.trim().toLowerCase())) out.add(n.trim());
  for (const l of layers) {
    for (const word of l.text.split(/\s+/)) {
      const root = URL_RE.test(word) ? hostRoot(word) : undefined;
      if (root && root.length >= 3 && !own.has(root.toLowerCase())) out.add(root);
    }
  }
  // Longest first, so "Acme Pay" is scrubbed before "Acme".
  return [...out].filter((n) => n.length >= 2).sort((a, b) => b.length - a.length);
}

function hostRoot(url: string): string | undefined {
  const m = URL_RE.exec(url.trim());
  if (!m) return undefined;
  const parts = m[1]!.toLowerCase().split(".");
  return parts.length >= 2 ? parts[parts.length - 2] : undefined;
}

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const nameRe = (n: string) => new RegExp(`(?<![A-Za-z0-9])${esc(n)}(?:'s|’s)?(?:\\.(?:com|io|co|ai|app|net|org)\\b)?(?![A-Za-z0-9])`, "gi");

/** The first competitor name a text mentions (case-insensitive, whole word; "Acme's" and "acme.com" count). */
export function mentionsCompetitor(text: string, names: string[]): string | undefined {
  return names.find((n) => nameRe(n).test(text));
}

/** Replace competitor names with ours (possessive kept), then tidy spacing. */
export function scrubCompetitors(text: string, names: string[], brandName: string): string {
  let out = text;
  for (const n of names) out = out.replace(nameRe(n), (m) => (/(?:'s|’s)$/i.test(m) ? `${brandName}'s` : brandName));
  return out.replace(/[ \t]{2,}/g, " ");
}

// ---------------------------------------------------------------------------------------------------------------
// New copy (text LLM)
// ---------------------------------------------------------------------------------------------------------------

export interface CopyRequest {
  layers: RefTextLayer[];
  competitors: string[];
  brand: Pick<Brand, "name" | "tone" | "tagline" | "website" | "cta_text">;
  /** The user's brief for the recreate ("Promote payroll to SF startups"). */
  brief?: string;
  /** Lines the user wants on the ad, verbatim ("Hey, SF startups", "$500 off your first bill"). */
  lines?: string[];
  /** What we know of our product (project brief product / goal / approved claims). */
  product?: string;
  claims?: string[];
  audit?: Pick<ReferenceAudit, "message" | "structure" | "audience">;
}

export const COPY_SYSTEM = `You are a senior performance copywriter. You rewrite a competitor's well-performing static ad for a different brand, keeping what makes it work (its structure, rhythm and the job of each line) while every word becomes the new brand's. You never mention the competitor, never invent numbers, prices, awards or customer names unless the brief or the user's lines give them, and you keep each line about as long as the original so the layout holds. Reply with one JSON object only.`;

export function copyPrompt(r: CopyRequest): string {
  const editable = r.layers.filter((l) => l.kind !== "url");
  return [
    `BRAND: ${r.brand.name}${r.brand.tone ? `. Voice: ${r.brand.tone}` : ""}${r.brand.tagline ? `. Tagline: "${r.brand.tagline}"` : ""}${r.brand.website ? `. Website: ${r.brand.website}` : ""}.`,
    r.product ? `OUR PRODUCT: ${r.product}` : "",
    r.claims?.length ? `CLAIMS WE MAY USE (only these facts): ${r.claims.map((c) => JSON.stringify(c)).join("; ")}` : "",
    r.brief ? `BRIEF FROM THE USER: ${r.brief}` : "",
    r.lines?.length
      ? `USER LINES (must appear verbatim, each in the layer whose role fits best: a greeting or hook → headline/eyebrow, a price or discount → offer/badge/subhead, an action → cta): ${r.lines.map((x) => JSON.stringify(x)).join(", ")}`
      : "",
    r.audit?.message ? `THE REFERENCE AD (competitor) says: ${r.audit.message}${r.audit.structure ? ` Structure: ${r.audit.structure}.` : ""}${r.audit.audience ? ` Audience: ${r.audit.audience}.` : ""}` : "",
    r.competitors.length ? `NEVER WRITE these names or anything that identifies them: ${r.competitors.join(", ")}.` : "",
    ``,
    `LAYERS of the reference (rewrite each one; keep its role, its number of lines and about its length):`,
    ...editable.map((l) => `- id "${l.id}" (${l.role}, ${l.lines} line${l.lines > 1 ? "s" : ""}, ${l.chars} chars, longest line ${l.max_line}): ${JSON.stringify(l.text)}`),
    ``,
    `Rules: use "\\n" for line breaks and give each layer exactly its line count; each line within ±20% of the original line's length; a CTA stays a short imperative (keep a trailing arrow if the original has one); sentence case unless the original is all caps.`,
    `Return: {"layers": {${editable.map((l) => `"${l.id}": "…"`).join(", ")}}, "goal": "one sentence: what our ad must make the viewer do", "audience": "who it is for"}`,
  ]
    .filter((x) => x !== "")
    .join("\n");
}

export const CopyReply = z.object({
  layers: z.record(z.string(), z.string()),
  goal: z.string().trim().max(400).optional().catch(undefined),
  audience: z.string().trim().max(300).optional().catch(undefined),
});

export interface ParsedCopy {
  texts: Record<string, string>;
  goal?: string;
  audience?: string;
  warnings: string[];
}

/**
 * Validate the model's copy against the reference layers: every editable layer must get text; line counts are
 * restored (rebalanced) when the model changed them; web addresses become our website; competitor names are
 * scrubbed. Throws when most layers are missing (the caller retries once with the error).
 */
export function parseCopyReply(text: string, r: CopyRequest): ParsedCopy {
  const reply = CopyReply.parse(extractFirstJson(text));
  const warnings: string[] = [];
  const texts: Record<string, string> = {};
  const editable = r.layers.filter((l) => l.kind !== "url");
  const missing = editable.filter((l) => !clean(reply.layers[l.id]));
  if (editable.length && missing.length > editable.length / 2) throw new Error(`copy for ${missing.map((l) => l.id).join(", ")} is missing`);
  for (const l of r.layers) {
    if (l.kind === "url") {
      texts[l.id] = r.brand.website ?? "";
      continue;
    }
    let t = (reply.layers[l.id] ?? "").replace(/\\n/g, "\n").trim();
    if (!clean(t)) {
      warnings.push(`no new copy for ${l.id}; it is hidden`);
      texts[l.id] = "";
      continue;
    }
    const lines = t.split("\n").map((x) => x.trim()).filter(Boolean);
    if (lines.length !== l.lines) t = rebalanceLines(lines.join(" "), l.lines);
    else t = lines.join("\n");
    if (l.role === "cta" && ARROW_RE.test(l.text) && !ARROW_RE.test(t)) t = `${t} ${ARROW_RE.exec(l.text)![0].trim()}`;
    const hit = mentionsCompetitor(t, r.competitors);
    if (hit) {
      warnings.push(`${l.id}: the model wrote "${hit}"; replaced with ${r.brand.name}`);
      t = scrubCompetitors(t, r.competitors, r.brand.name);
    }
    if (clean(t).length > l.chars * 1.4 + 6) warnings.push(`${l.id} is ${clean(t).length} chars vs ${l.chars} in the reference; check the fit`);
    texts[l.id] = t;
  }
  for (const line of r.lines ?? []) {
    if (!Object.values(texts).some((t) => clean(t).toLowerCase().includes(clean(line).toLowerCase()))) warnings.push(`your line "${line}" isn't on the ad verbatim`);
  }
  const scrub = (x?: string) => (x ? scrubCompetitors(x, r.competitors, r.brand.name) : undefined);
  return { texts, goal: scrub(reply.goal), audience: scrub(reply.audience), warnings };
}

/** Split words into `n` lines of balanced length (greedy on the running target). */
export function rebalanceLines(text: string, n: number): string {
  const words = clean(text).split(" ").filter(Boolean);
  if (n <= 1 || words.length <= 1) return words.join(" ");
  const total = words.join(" ").length;
  const lines: string[][] = [[]];
  let done = 0;
  for (const w of words) {
    const cur = lines[lines.length - 1]!;
    const target = (total * lines.length) / n;
    if (cur.length && lines.length < n && done + w.length / 2 > target) lines.push([w]);
    else cur.push(w);
    done += w.length + 1;
  }
  return lines.map((l) => l.join(" ")).join("\n");
}

/** Deterministic copy without a model (mock backend): the user's lines first, then the brand's own words. */
export function fallbackCopy(r: CopyRequest): ParsedCopy {
  const user = [...(r.lines ?? [])];
  const texts: Record<string, string> = {};
  for (const l of r.layers) {
    if (l.kind === "url") texts[l.id] = r.brand.website ?? "";
    else if (l.role === "cta") texts[l.id] = r.brand.cta_text ?? "Learn more";
    else texts[l.id] = user.shift() ?? (l.role === "headline" ? (r.brand.tagline ?? r.brand.name) : scrubCompetitors(l.text, r.competitors, r.brand.name));
  }
  return { texts, goal: r.brief, warnings: ["mock copy (no model call)"] };
}

// ---------------------------------------------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------------------------------------------

const HEX6 = /^#[0-9a-fA-F]{6}$/;

export function saturation(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

export type BrandColors = Brand["colors"];
const tokens = (c: BrandColors) => ({ ...c, primary_deep: c.primary_deep ?? derivePrimaryDeep(c.primary), primary_light: c.primary_light ?? derivePrimaryLight(c.primary) });
const up = (h: string) => h.toUpperCase();

/** The brand colour a highlight / neutral ink becomes on `backing`. */
export function brandInk(original: string | undefined, backing: string, colors: BrandColors): string {
  const c = tokens(colors);
  if (original && HEX6.test(original) && saturation(original) > 0.35) {
    const hi = [c.primary, c.accent, c.primary_light, c.secondary].find((x) => contrastRatio(x, backing) >= 3);
    if (hi) return up(hi);
  }
  const neutrals = [c.text, c.background, "#FFFFFF", "#111111"];
  const ok = neutrals.find((x) => contrastRatio(x, backing) >= 4.5);
  return up(ok ?? neutrals.sort((a, b) => contrastRatio(b, backing) - contrastRatio(a, backing))[0]!);
}

/** Pill / button fill: the primary, unless it vanishes on the backing (then the accent or the deep stop). */
export function brandFill(backing: string, colors: BrandColors): string {
  const c = tokens(colors);
  return up([c.primary, c.accent, c.primary_deep, c.primary_light].find((x) => contrastRatio(x, backing) >= 1.6) ?? c.primary);
}

/** Nearest brand token to a colour (RGB distance), for the design's ground. */
export function nearestToken(hex: string, colors: BrandColors): string {
  const c = tokens(colors);
  const [r, g, b] = hexToRgb(hex);
  const d = (x: string) => {
    const [x0, x1, x2] = hexToRgb(x);
    return (x0 - r) ** 2 + (x1 - g) ** 2 + (x2 - b) ** 2;
  };
  return up([c.background, c.primary_deep, c.primary, c.primary_light, c.secondary, c.text].sort((a, b2) => d(a) - d(b2))[0]!);
}

/** Does a plate already sit in the brand palette (its mean colour close to a ground token)? Then no recolour. */
export function plateFitsBrand(meanHex: string, colors: BrandColors): boolean {
  const near = nearestToken(meanHex, colors);
  const [r, g, b] = hexToRgb(meanHex);
  const [x, y, z2] = hexToRgb(near);
  return Math.sqrt((x - r) ** 2 + (y - g) ** 2 + (z2 - b) ** 2) < 48;
}

/**
 * setStyle ops that move every text / shape layer onto the brand's tokens. `backing(layer)` is the colour under the
 * layer (sampled from the plate by the caller). Pills (text with a solid background) get the brand fill and a
 * readable ink on it.
 */
export function recolorOps(design: Pick<CampaignDesign, "layers">, colors: BrandColors, backing: (l: DesignLayer) => string): DesignOpInput[] {
  const ops: DesignOpInput[] = [];
  for (const l of design.layers) {
    if (!l.visible) continue;
    const bg = l.style.background;
    if (l.kind === "text") {
      const under = backing(l);
      if (bg && HEX6.test(bg)) {
        const fill = brandFill(under, colors);
        const c = tokens(colors);
        const ink = [c.background, "#FFFFFF", c.text, "#111111"].find((x) => contrastRatio(x, fill) >= 4.5) ?? "#FFFFFF";
        ops.push({ op: "setStyle", layerId: l.id, style: { background: fill, color: up(ink) } });
      } else ops.push({ op: "setStyle", layerId: l.id, style: { color: brandInk(l.style.color, under, colors) } });
    } else if (l.kind === "shape" && bg && HEX6.test(bg)) {
      ops.push({ op: "setStyle", layerId: l.id, style: { background: saturation(bg) > 0.35 ? brandFill(backing(l), colors) : nearestToken(bg, colors) } });
    }
  }
  return ops;
}

// ---------------------------------------------------------------------------------------------------------------
// Image edit prompts (Nano Banana Pro edit)
// ---------------------------------------------------------------------------------------------------------------

/** Replaces the editor's default "keep every letter" clause: a rebrand must be allowed to remove marks. */
export const REBRAND_KEEP =
  "Keep the composition, framing, camera, lighting, scale and proportions of everything else exactly as they are. Do not add any new text, words, letters, numbers, logos or watermarks";

function paletteWords(b: Pick<Brand, "name" | "colors">): string {
  const c = tokens(b.colors);
  return `${b.name}'s palette: primary ${c.primary}, deep ${c.primary_deep}, light ${c.primary_light}, accent ${c.accent}, ground ${c.background}`;
}

export function platePrompt(o: { brand: Pick<Brand, "name" | "colors">; competitors: string[]; audit?: Pick<ReferenceAudit, "plate">; recolor: boolean }): string {
  const remove = o.audit?.plate.has_competitor_branding
    ? `Remove every logo, wordmark, brand name and branded interface${o.competitors.length ? ` of ${o.competitors.join(" / ")}` : ""}${o.audit.plate.notes ? ` (${o.audit.plate.notes})` : ""}; where a screen or card showed it, leave a clean, neutral, unbranded surface. `
    : "";
  const recolor = o.recolor ? `Recolour the background, glows and accent shapes into ${paletteWords(o.brand)}; keep the same light and dark values so text placed on top stays readable. ` : "";
  return `${remove}${recolor}`.trim() || "Clean up the background.";
}

export function productPrompt(o: { brand: Pick<Brand, "name" | "colors">; competitors: string[]; audit: Pick<ReferenceAudit, "product"> }): string {
  return `Remove every logo, wordmark, brand name and branded interface element${o.competitors.length ? ` of ${o.competitors.join(" / ")}` : ""} from this product picture${o.audit.product.notes ? ` (${o.audit.product.notes})` : ""}; replace them with clean, neutral, unbranded shapes. Shift its accent colours (bars, buttons, highlights) toward ${paletteWords(o.brand)}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Final check (vision on the recreated still)
// ---------------------------------------------------------------------------------------------------------------

export const CheckReply = z.object({
  clean: z.boolean().catch(false),
  found: z.array(z.string().trim().max(120)).max(12).catch([]),
});
export type CheckReply = z.infer<typeof CheckReply>;

export const CHECK_SYSTEM = `You check a recreated ad for leftover branding of the competitor it was based on. Reply with one JSON object only.`;

export function checkPrompt(o: { competitors: string[]; brandName: string }): string {
  return `This ad must show only "${o.brandName}". Look for any of these names or their logos: ${o.competitors.length ? o.competitors.join(", ") : "(none known)"}, and for any other advertiser's logo or wordmark (including inside screenshots or UI). Incidental marks of everyday products in a photo (a laptop or phone maker's logo, a car badge) are fine: don't report them. Return {"clean": true|false, "found": ["what you see and where"]}.`;
}

export function parseCheck(text: string): CheckReply {
  return CheckReply.parse(extractFirstJson(text));
}

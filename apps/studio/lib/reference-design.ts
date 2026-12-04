/**
 * V4 competitor recreate = an on-brand REDESIGN (pure planning; the server half is lib/reference-recreate.ts).
 *
 * The audit (vision) extracts the reference's idea and grammar: hook, angle, offer, proof, energy, density, palette
 * roles, type contrast and its layout family (never coordinates). The design plan (text LLM, Opus by default, the
 * distilled guide packages/design/skills/ad-design.md in its system prompt) picks a layout ARCHETYPE from our library
 * (packages/design archetypes) for OUR hook, a LOOK made only of brand tokens, copy written for the archetype's own
 * slots, and a brief for a fresh picture. `validatePlan` rejects a plan that reuses the reference's layout family,
 * uses an off-brand colour, has unreadable ink, names a competitor or drops the user's lines; the caller asks for one
 * revision with the problems listed, then snaps whatever is still off (nearest brand token, scrubbed names).
 * `fallbackPlan` is the deterministic plan for the mock backend / no text model.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Brand } from "@ripple/core/schema";
import {
  ARCHETYPES,
  archetypeById,
  archetypeCatalogue,
  brandPalette,
  contrast,
  LAYOUT_FAMILIES,
  relLuminance,
  SLOT_IDS,
  type Archetype,
  type ArchetypeBrand,
  type ArchetypeLook,
  type LayoutFamily,
  type SlotId,
} from "@ripple/design";
import { REPO_ROOT } from "./paths";
import { extractFirstJson, mentionsCompetitor, scrubCompetitors, type ReferenceAudit } from "./reference-plan";

export const DESIGN_ENDPOINT = "openrouter/router";
export const DEFAULT_DESIGN_MODEL = "anthropic/claude-opus-5.5";
export const recreateDesignModel = () => process.env.RIPPLE_RECREATE_DESIGN_MODEL ?? DEFAULT_DESIGN_MODEL;

const GUIDE_FILE = () => path.join(REPO_ROOT, "packages/design/skills/ad-design.md");
let guideCache: string | undefined;
/** The distilled ad-design guide (our words; sources in packages/design/skills/README.md). */
export async function adDesignGuide(): Promise<string> {
  guideCache ??= await fs.readFile(GUIDE_FILE(), "utf8").catch(() => "");
  return guideCache;
}

// ---------------------------------------------------------------------------------------------------------------
// Brand → archetype brand / tokens
// ---------------------------------------------------------------------------------------------------------------

export type PlanBrand = Pick<Brand, "name" | "colors" | "fonts" | "tone" | "tagline" | "website" | "cta_text">;

export function archetypeBrand(b: Pick<Brand, "colors" | "fonts">, fontFamily: (face: string) => string = (f) => f): ArchetypeBrand {
  return { colors: { ...b.colors }, fonts: { heading: fontFamily(b.fonts.heading), body: fontFamily(b.fonts.body) } };
}

/** "primary #7A005D, deep #4A0039, …" (role → hex), for prompts. */
export function paletteRoles(b: Pick<Brand, "colors">): string {
  const c = b.colors;
  const rows: [string, string | undefined][] = [
    ["primary", c.primary], ["primary_deep", c.primary_deep], ["primary_light", c.primary_light], ["secondary", c.secondary],
    ["accent", c.accent], ["background", c.background], ["text", c.text], ["white", "#FFFFFF"],
  ];
  return rows.filter(([, v]) => v).map(([k, v]) => `${k} ${v!.toUpperCase()}`).join(", ");
}

// ---------------------------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------------------------

const Hex = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "a #RRGGBB hex");
const txt = (max: number) => z.string().trim().max(max).catch("");

export const DesignPlanReply = z.object({
  archetype: z.string().trim().min(1),
  why: txt(500),
  look: z.object({
    ground: Hex,
    ink: Hex,
    accent: Hex,
    surface: Hex,
    display_weight: z.coerce.number().int().min(300).max(900).catch(800),
    body_weight: z.coerce.number().int().min(300).max(700).catch(400),
    scale_ratio: z.coerce.number().min(1.15).max(1.8).catch(1.5),
    cta_shape: z.enum(["pill", "rounded", "square"]).catch("rounded"),
    cta_fill: Hex.optional().catch(undefined),
  }),
  copy: z.record(z.string(), z.string()),
  plate: z
    .object({ subject: txt(400), setting: txt(300), light: txt(200), mood: txt(200), palette: txt(200), composition: txt(300) })
    .nullable()
    .optional()
    .catch(null),
  offer_source: z
    .object({ basis: z.enum(["brief", "user_lines", "claims", "reference_adapted", "none"]).catch("none"), note: txt(300) })
    .nullable()
    .optional()
    .catch(null),
  banned: z.array(z.string().trim().max(200)).max(14).catch([]),
  critique: txt(900),
});

export type PlateBrief = { subject: string; setting: string; light?: string; mood: string; palette?: string; composition: string };

export interface DesignPlan {
  archetype: Archetype;
  why: string;
  look: ArchetypeLook;
  copy: Partial<Record<SlotId, string>>;
  /** Every archetype has a picture: the brief for it. */
  plate?: PlateBrief;
  /** Where the offer's meaning (the label under the number) came from, as the planner reported it. */
  offerSource?: { basis: "brief" | "user_lines" | "claims" | "reference_adapted" | "none"; note: string };
  banned: string[];
  critique: string;
}

export interface PlanContext {
  brand: PlanBrand;
  competitors: string[];
  audit?: Pick<ReferenceAudit, "message" | "structure" | "audience" | "idea">;
  brief?: string;
  lines?: string[];
  product?: string;
  claims?: string[];
  /** Archetypes already tried (a trace-check redesign excludes them). */
  exclude?: string[];
  /** Whether the brand has a logo file (always placed). */
  hasLogo?: boolean;
}

const norm = (k: string) => k.trim().toLowerCase().replace(/_/g, "-");
const clean = (t?: string) => (t ?? "").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

/** The reference's layout family (as the audit read it), or undefined. */
export const referenceFamily = (ctx: Pick<PlanContext, "audit">): LayoutFamily | undefined => ctx.audit?.idea?.layout_family ?? undefined;

export const DESIGN_SYSTEM_HEAD = `You are a senior art director at a performance-creative studio. You turn a competitor's well-performing static ad into a NEW ad for a different brand: same reason to click, entirely our own design. You never trace the reference. You reply with one JSON object only, no prose.`;

export async function designSystemPrompt(ctx: Pick<PlanContext, "exclude">): Promise<string> {
  return [DESIGN_SYSTEM_HEAD, "", "# Design guide", await adDesignGuide(), "", "# Layout archetypes (pick exactly one by id)", archetypeCatalogue(ctx.exclude ?? [])].join("\n");
}

export function designPrompt(ctx: PlanContext): string {
  const b = ctx.brand;
  const idea = ctx.audit?.idea;
  const fam = referenceFamily(ctx);
  return [
    `OUR BRAND: ${b.name}.${b.tone ? ` Voice: ${b.tone}` : ""}${b.tagline ? ` Tagline: "${b.tagline}".` : ""}${b.website ? ` Website: ${b.website}.` : ""}`,
    `BRAND PALETTE (the ONLY colours you may use): ${paletteRoles(b)}.`,
    `BRAND FONTS: display = ${b.fonts.heading}, body = ${b.fonts.body}. Pick weights only.`,
    `BRAND CTA: "${b.cta_text ?? "Learn more"}"${ctx.hasLogo === false ? ". The brand has no logo file." : ". Our logo is placed by the layout."}`,
    ctx.product ? `OUR PRODUCT: ${ctx.product}` : "",
    ctx.claims?.length ? `FACTS WE MAY USE (only these): ${ctx.claims.map((c) => JSON.stringify(c)).join("; ")}` : "",
    ctx.brief ? `BRIEF FROM THE USER: ${ctx.brief}` : "",
    ctx.lines?.length ? `USER LINES (each must appear verbatim in the slot whose job it fits): ${ctx.lines.map((l) => JSON.stringify(l)).join(", ")}` : "",
    "",
    `THE REFERENCE (a competitor's ad that performed). Keep its reason to click, never its look:`,
    ctx.audit?.message ? `- message: ${ctx.audit.message}` : "",
    ctx.audit?.structure ? `- copy structure: ${ctx.audit.structure}` : "",
    ctx.audit?.audience ? `- audience: ${ctx.audit.audience}` : "",
    idea?.hook ? `- hook: ${idea.hook}` : "",
    idea?.angle ? `- angle: ${idea.angle}` : "",
    idea?.offer ? `- offer: ${idea.offer}` : "",
    idea?.proof ? `- proof: ${idea.proof}` : "",
    idea?.energy || idea?.density ? `- energy / density: ${[idea.energy, idea.density].filter(Boolean).join("; ")}` : "",
    idea?.palette_roles ? `- palette ROLES (roles only; their colours are banned): ${idea.palette_roles}` : "",
    idea?.type_contrast ? `- type contrast: ${idea.type_contrast}` : "",
    fam ? `- its layout family is "${fam}": that family is FORBIDDEN for our ad.` : "",
    idea?.has_legal ? `- it carries a legal line; give us one if our offer needs it.` : "",
    ctx.competitors.length ? `NEVER WRITE these names or anything that identifies them: ${ctx.competitors.join(", ")}.` : "",
    ctx.exclude?.length ? `ALREADY TRIED (too close to the reference; pick a different archetype): ${ctx.exclude.join(", ")}.` : "",
    "",
    `Return JSON:`,
    `{"archetype": "<id from the catalogue>", "why": "why this archetype fits OUR hook (one sentence)",`,
    ` "look": {"ground": "#hex", "ink": "#hex", "accent": "#hex", "surface": "#hex", "display_weight": 800, "body_weight": 400, "scale_ratio": 1.5, "cta_shape": "pill|rounded|square", "cta_fill": "#hex (the button's fill; NOT the accent when the accent already fills a panel, block, rule or chip)"},`,
    ` "copy": {"<slot id>": "text", …} for the chosen archetype's slots (use "\\n" only for a deliberate line break between phrases; "cta" always; "offer-label" whenever there is an "offer": what the number IS),`,
    ` "plate": {"subject": "…", "setting": "…", "light": "…", "mood": "…", "palette": "which brand colours appear in it and where", "composition": "…, with the area the copy covers kept calm"} a fresh picture for OUR message (ALWAYS: every archetype has a picture),`,
    ` "offer_source": {"basis": "brief|user_lines|claims|reference_adapted|none", "note": "which words say what the number is; reference_adapted = you adapted the reference's offer TYPE (credit, discount, savings) to us because nothing we were given says it"},`,
    ` "banned": ["defaults and reference traits this ad must not use"],`,
    ` "critique": "what you revised after asking 'would I do this for any similar brief?', and the one element you removed"}`,
    `Every hex must be one of the brand palette values above; ink must read on ground at 4.5:1 or more. The accent goes on ONE element only.`,
    `A number or offer is never bare: its label says what it is, from the brief, the user's lines or the facts. If none of them says, adapt the reference's offer type to us, keep the asterisk and a "*Terms apply." legal line, and report basis "reference_adapted" (the user is asked to confirm it). Never invent anything beyond that.`,
  ]
    .filter((x) => x !== "")
    .join("\n");
}

/** Nearest brand palette colour (RGB distance). */
export function snapToPalette(hex: string, b: Pick<Brand, "colors">): string {
  const pal = brandPalette(archetypeBrand({ colors: b.colors, fonts: { heading: "x", body: "x" } }));
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [r, g, bl] = rgb(hex.toUpperCase());
  return pal.sort((p, q) => {
    const d = (x: string) => {
      const [a, c, e] = rgb(x);
      return (a! - r!) ** 2 + (c! - g!) ** 2 + (e! - bl!) ** 2;
    };
    return d(p) - d(q);
  })[0]!;
}

/** Plan from a model reply (throws on bad JSON / unknown archetype; content problems come from validatePlan). */
export function parseDesignPlan(text: string, ctx: PlanContext): DesignPlan {
  const r = DesignPlanReply.parse(extractFirstJson(text));
  const archetype = archetypeById(r.archetype.trim().toLowerCase());
  if (!archetype) throw new Error(`unknown archetype "${r.archetype}" (pick one of ${ARCHETYPES.map((a) => a.id).join(", ")})`);
  const copy: Partial<Record<SlotId, string>> = {};
  for (const [k, v] of Object.entries(r.copy)) {
    const id = norm(k) as SlotId;
    if ((SLOT_IDS as readonly string[]).includes(id) && clean(v)) copy[id] = clean(v.replace(/\\n/g, "\n"));
  }
  return {
    archetype, why: r.why,
    look: {
      ground: r.look.ground.toUpperCase(), ink: r.look.ink.toUpperCase(), accent: r.look.accent.toUpperCase(), surface: r.look.surface.toUpperCase(),
      displayWeight: r.look.display_weight, bodyWeight: r.look.body_weight, scaleRatio: r.look.scale_ratio, ctaShape: r.look.cta_shape,
      ...(r.look.cta_fill ? { ctaFill: r.look.cta_fill.toUpperCase() } : {}),
    },
    copy,
    ...(r.plate && r.plate.subject ? { plate: r.plate } : {}),
    ...(r.offer_source ? { offerSource: r.offer_source } : {}),
    banned: r.banned, critique: r.critique,
  };
}

/** Content problems of a plan (empty = good). Fed back to the model for its one revision. */
export function validatePlan(p: DesignPlan, ctx: PlanContext): string[] {
  const out: string[] = [];
  const pal = new Set(brandPalette(archetypeBrand(ctx.brand)));
  for (const k of ["ground", "ink", "accent", "surface"] as const) if (!pal.has(p.look[k])) out.push(`look.${k} ${p.look[k]} is not a brand colour`);
  if (pal.has(p.look.ground) && pal.has(p.look.ink) && contrast(p.look.ink, p.look.ground) < 4.5) out.push(`ink ${p.look.ink} reads at only ${contrast(p.look.ink, p.look.ground).toFixed(1)}:1 on ground ${p.look.ground} (need 4.5:1)`);
  if (p.look.surface === p.look.ground) out.push(`surface must differ from the ground`);
  const fam = referenceFamily(ctx);
  if (fam && p.archetype.family === fam) out.push(`archetype ${p.archetype.id} is in the reference's own layout family "${fam}": pick another family`);
  if (ctx.exclude?.includes(p.archetype.id)) out.push(`archetype ${p.archetype.id} was already tried`);
  const offerHasWords = !!clean(p.copy.offer) && !isBareNumber(clean(p.copy.offer)); // "$5,000 in credits": enforce splits it
  for (const [id, spec] of Object.entries(p.archetype.slots)) {
    if (id === "offer-label" && offerHasWords) continue;
    if (!spec!.optional && !clean(p.copy[id as SlotId])) out.push(`copy for the required "${id}" slot is missing`);
  }
  for (const id of Object.keys(p.copy)) if (!(id in p.archetype.slots)) out.push(`"${id}" is not a slot of ${p.archetype.id}`);
  for (const [id, t] of Object.entries(p.copy)) {
    const hit = mentionsCompetitor(t!, ctx.competitors);
    if (hit) out.push(`${id} names the competitor "${hit}"`);
  }
  const all = [...Object.values(p.copy), [p.copy.offer, p.copy["offer-label"]].filter(Boolean).join(" ")].join("\n").toLowerCase().replace(/\s+/g, " ");
  for (const l of ctx.lines ?? []) if (!all.includes(clean(l).toLowerCase())) out.push(`the user's line "${l}" is not on the ad verbatim`);
  const head = clean(p.copy.headline);
  if (head && words(head) > 16) out.push(`the headline has ${words(head)} words; cut it to 12 or fewer`);
  const cta = clean(p.copy.cta);
  if (cta && words(cta) > 5) out.push(`the CTA has ${words(cta)} words; 2-4 please`);
  if (!p.plate) out.push(`${p.archetype.id} has a picture: give a plate brief (subject, setting, light, mood, palette, composition)`);
  // A number is never bare: the offer slot needs a label saying what it is.
  const offer = clean(p.copy.offer);
  if (offer && "offer-label" in p.archetype.slots && !clean(p.copy["offer-label"]) && isBareNumber(offer)) out.push(`"${offer}" is a bare number: write the "offer-label" slot saying what it is (from the brief / lines / facts, else adapt the reference's offer type and report basis "reference_adapted")`);
  if (offer && !("offer-label" in p.archetype.slots) && isBareNumber(offer)) out.push(`the offer "${offer}" is a bare number: say what it is in the same slot ("${offer} off your first year")`);
  // One accent per frame: a plan CTA in the accent while the archetype fills a panel / rule with it.
  if (p.look.ctaFill && p.look.ctaFill === p.look.accent && accentDecor(p.archetype)) out.push(`the accent ${p.look.accent} already fills the ${accentDecor(p.archetype)}; give the CTA another fill (the ink or the deep primary)`);
  return out;
}

/** "$5,000", "50%", "10x" — a number with no words saying what it is. */
export function isBareNumber(t: string): boolean {
  const rest = t.replace(/[$€£¥%*+.,:;!?()\-–—\s]/g, "").replace(/\d+(?:[.,]\d+)?(?:k|m|bn|x)?/gi, "");
  return /\d/.test(t) && rest.length === 0;
}

/** The archetype's decor that is filled with the accent (any size), if any. */
export function accentDecor(a: Archetype): string | undefined {
  for (const s of Object.values(a.sizes)) {
    const d = (s.decor ?? []).find((x) => x.fill === "accent");
    if (d) return `${d.id} (${a.name})`;
  }
  return undefined;
}

const STOP = new Set(["your", "with", "from", "that", "this", "have", "first", "every", "into", "more", "than", "when", "what", "will", "only", "just", "free", "apply", "terms"]);
const contentWords = (t: string) => (t.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP.has(w));

/**
 * Is the offer's meaning an assumption? True when the planner said it adapted the reference's offer type, or when
 * the label's words are not in anything the user gave us (brief, lines, approved claims, product). Returns the note
 * for the "confirm the offer" issue, or undefined when the offer is grounded (or there is no offer).
 */
export function offerAssumption(p: Pick<DesignPlan, "copy" | "offerSource">, ctx: Pick<PlanContext, "brief" | "lines" | "claims" | "product"> & { brand?: Pick<Brand, "name"> }): string | undefined {
  const offer = clean(p.copy.offer);
  if (!offer) return undefined;
  const label = clean(p.copy["offer-label"]);
  const said = [ctx.brief, ...(ctx.lines ?? []), ...(ctx.claims ?? []), ctx.product].filter(Boolean).join(" ").toLowerCase();
  const brandWords = new Set(contentWords(ctx.brand?.name ?? ""));
  const words = contentWords(label || offer).filter((w) => !brandWords.has(w));
  const grounded = words.length === 0 ? !isBareNumber(offer) : words.filter((w) => said.includes(w.replace(/s$/, ""))).length * 2 >= words.length;
  if (p.offerSource?.basis !== "reference_adapted" && grounded) return undefined;
  const what = label ? `"${offer} ${label.replace(/\*$/, "")}"` : `"${offer}"`;
  return `The offer ${what} is an assumption (adapted from the reference's offer type${p.offerSource?.note ? `: ${p.offerSource.note.slice(0, 140)}` : ""}). Confirm it's a real offer we can make, or change it.`;
}

/** Make a plan safe whatever the model left: brand colours only, readable ink, no competitor names, slot copy only. */
export function enforcePlan(p: DesignPlan, ctx: PlanContext): { plan: DesignPlan; fixes: string[] } {
  const fixes: string[] = [];
  const look = { ...p.look };
  for (const k of ["ground", "ink", "accent", "surface"] as const) {
    const s = snapToPalette(look[k], ctx.brand);
    if (s !== look[k]) {
      fixes.push(`${k} ${look[k]} → brand ${s}`);
      look[k] = s;
    }
  }
  if (contrast(look.ink, look.ground) < 4.5) {
    const pal = brandPalette(archetypeBrand(ctx.brand));
    const best = pal.sort((a, b) => contrast(b, look.ground) - contrast(a, look.ground))[0]!;
    fixes.push(`ink ${look.ink} → ${best} (contrast)`);
    look.ink = best;
  }
  if (look.surface === look.ground) {
    const c = ctx.brand.colors;
    const alt = [c.secondary, c.background, "#FFFFFF", c.primary_light, c.primary].map((x) => x!.toUpperCase()).find((x) => x !== look.ground && Math.abs(relLuminance(x) - relLuminance(look.ground)) > 0.08);
    if (alt) {
      fixes.push(`surface → ${alt}`);
      look.surface = alt;
    }
  }
  const copy: Partial<Record<SlotId, string>> = {};
  for (const [id, t] of Object.entries(p.copy)) {
    if (!(id in p.archetype.slots)) continue;
    const s = scrubCompetitors(t!, ctx.competitors, ctx.brand.name);
    if (s !== t) fixes.push(`${id}: competitor name replaced`);
    copy[id as SlotId] = s;
  }
  if (!clean(copy.cta)) copy.cta = ctx.brand.cta_text ?? "Learn more";
  if (!clean(copy.headline) && "headline" in p.archetype.slots) copy.headline = ctx.brand.tagline ?? ctx.brand.name;
  // One accent per frame: the CTA never repeats an accent the archetype already spends on a panel / rule.
  if (look.ctaFill) {
    const s = snapToPalette(look.ctaFill, ctx.brand);
    if (s !== look.ctaFill) fixes.push(`cta fill ${look.ctaFill} → brand ${s}`);
    look.ctaFill = s;
  }
  if (accentDecor(p.archetype) && (look.ctaFill ?? look.accent) === look.accent) {
    const pal = brandPalette(archetypeBrand(ctx.brand));
    const deep = (ctx.brand.colors.primary_deep ?? ctx.brand.colors.primary).toUpperCase();
    const alt = [look.ink, deep, ...pal].find((x) => x !== look.accent && contrast(x, look.ground) >= 1.5) ?? look.ink;
    if (look.ctaFill) fixes.push(`cta fill ${look.ctaFill} → ${alt} (the accent already fills the ${accentDecor(p.archetype)})`);
    look.ctaFill = alt;
  }
  // A number is never bare; an assumed offer keeps its asterisk and the terms line.
  if (clean(copy.offer) && "offer-label" in p.archetype.slots && !clean(copy["offer-label"])) {
    // "$5,000 in credits" in the number slot: the number stays the hero, its words become the label.
    const m = /^([$€£¥]?\s?[\d.,]+\s?(?:k|m|%)?)\s+(.+)$/i.exec(clean(copy.offer));
    if (m) {
      copy.offer = m[1]!.trim();
      copy["offer-label"] = m[2]!.trim();
    }
  }
  if (clean(copy.offer) && "offer-label" in p.archetype.slots && !clean(copy["offer-label"])) {
    copy["offer-label"] = offerLabelFromReference(ctx) ?? "limited-time offer*";
    fixes.push(`offer-label: the number had no label; "${copy["offer-label"]}" (assumed)`);
  }
  let offerSource = p.offerSource;
  if (clean(copy.offer) && !offerSource && fixes.some((f) => f.startsWith("offer-label"))) offerSource = { basis: "reference_adapted", note: "no label in the plan" };
  if (clean(copy.offer) && offerAssumption({ copy, offerSource }, ctx)) {
    const k: SlotId = clean(copy["offer-label"]) ? "offer-label" : "offer";
    if (!/\*\s*$/.test(copy[k]!)) copy[k] = `${copy[k]!.replace(/\s+$/, "")}*`;
    if ("legal" in p.archetype.slots && !clean(copy.legal)) copy.legal = "*Terms apply.";
  }
  return { plan: { ...p, look, copy, ...(offerSource ? { offerSource } : {}) }, fixes };
}

/** The reference's offer TYPE with its amount and names taken out ("$500 in platform credits" → "in platform credits*"). */
export function offerLabelFromReference(ctx: Pick<PlanContext, "audit" | "competitors" | "brand">): string | undefined {
  const o = ctx.audit?.idea?.offer;
  if (!o) return undefined;
  const t = scrubCompetitors(o, ctx.competitors, ctx.brand.name)
    .replace(/\(.*?\)/g, "")
    .replace(/[$€£¥]\s?[\d.,]+\s?(?:k|m)?|\b\d[\d.,]*\s?%?/gi, "")
    .replace(/\b(?:get|claim|earn|win|up to|terms apply|t&c apply)\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:;-]+|[\s,.:;*-]+$/g, "")
    .trim();
  if (!t || t.split(" ").length > 8) return undefined;
  return `${t}*`;
}

// ---------------------------------------------------------------------------------------------------------------
// Fallback (no model)
// ---------------------------------------------------------------------------------------------------------------

const OFFER_RE = /[$€£¥]\s?\d|\d+\s?%|\b\d[\d,.]*\s?(?:off|free|credits?)\b/i;
const CALLOUT_RE = /^(?:hey|hi|attention|calling)\b|,\s*(?:this|i'm|we're)\b|!$/i;

/** Deterministic plan: archetype by what the user's lines are (offer → number-led, call-out → callout, else a statement). */
export function fallbackPlan(ctx: PlanContext): DesignPlan {
  const fam = referenceFamily(ctx);
  const lines = [...(ctx.lines ?? [])].map(clean).filter(Boolean);
  const offer = lines.find((l) => OFFER_RE.test(l));
  const callout = lines.find((l) => l !== offer && CALLOUT_RE.test(l));
  const prefs = [offer ? "offer-hero" : undefined, callout ? "audience-callout" : undefined, "big-statement", "question-hook", "benefit-list", "note-card"].filter((x): x is string => !!x);
  const archetype = prefs.map((id) => archetypeById(id)!).find((a) => a.family !== fam && !ctx.exclude?.includes(a.id)) ?? ARCHETYPES.find((a) => a.family !== fam && !ctx.exclude?.includes(a.id)) ?? ARCHETYPES[0]!;
  const c = ctx.brand.colors;
  const deep = (c.primary_deep ?? c.primary).toUpperCase();
  const ground = relLuminance(deep) < 0.2 ? deep : c.primary.toUpperCase();
  const pal = brandPalette(archetypeBrand(ctx.brand));
  const ink = ["#FFFFFF", c.background.toUpperCase(), c.text.toUpperCase()].find((x) => contrast(x, ground) >= 4.5) ?? pal.sort((a, b) => contrast(b, ground) - contrast(a, ground))[0]!;
  const accent = [c.accent, c.secondary, c.primary_light ?? c.primary].map((x) => x.toUpperCase()).find((x) => contrast(x, ground) >= 3) ?? ink;
  const surface = [c.secondary, c.background, "#FFFFFF"].map((x) => x.toUpperCase()).find((x) => x !== ground) ?? "#FFFFFF";
  const rest = lines.filter((l) => l !== offer && l !== callout);
  const copy: Partial<Record<SlotId, string>> = {};
  const slots = archetype.slots;
  if (offer && "offer" in slots) {
    copy.offer = offer;
    // "$5,000" alone says nothing: keep the user's words after the number, else adapt the reference's offer type.
    const m = /^([$€£¥]?\s?[\d.,]+\s?(?:k|m|%)?)\s+(.+)$/i.exec(offer);
    if ("offer-label" in slots) {
      if (m) {
        copy.offer = m[1]!.trim();
        copy["offer-label"] = m[2]!.trim();
      } else copy["offer-label"] = offerLabelFromReference(ctx) ?? "limited-time offer*";
    }
  }
  if (callout && "eyebrow" in slots) copy.eyebrow = callout;
  copy.headline = rest.shift() ?? (callout && !("eyebrow" in slots) ? callout : undefined) ?? ctx.brand.tagline ?? ctx.brand.name;
  if (offer && !("offer" in slots)) rest.unshift(offer);
  if ("subhead" in slots && rest.length) copy.subhead = rest.shift();
  copy.cta = ctx.brand.cta_text ?? "Learn more";
  if (offer && "legal" in slots && (ctx.audit?.idea?.has_legal || /\*/.test(offer))) copy.legal = "*Terms apply.";
  for (const k of Object.keys(copy) as SlotId[]) copy[k] = scrubCompetitors(copy[k]!, ctx.competitors, ctx.brand.name);
  return {
    archetype, why: "deterministic fallback (no design model)",
    look: { ground, ink, accent, surface, displayWeight: 800, bodyWeight: 400, scaleRatio: 1.5, ctaShape: "rounded" },
    copy,
    plate: { subject: `${ctx.product ?? ctx.brand.name} at work for the people it serves`, setting: "a real, bright workplace", light: "soft daylight", mood: "bright, calm", palette: "neutral, with the brand colours as small touches", composition: "one clear subject with generous calm margins" },
    banned: ["tracing the reference layout", "the competitor's palette"], critique: "",
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Plate brief
// ---------------------------------------------------------------------------------------------------------------

/** Prompt for a fresh picture (text-to-image) in the brand palette, with the copy zones kept calm. */
export function platePromptFromPlan(p: Pick<DesignPlan, "plate" | "look">, b: Pick<Brand, "name" | "colors">, zones: { x: number; y: number; w: number; h: number }[], energy?: string): string {
  const pl = p.plate;
  const subject = [pl?.subject, pl?.setting].filter(Boolean).join(", ") || `an image that expresses ${b.name}'s promise`;
  const where = zones.length
    ? ` Keep these areas plain, flat and low-detail because copy sits on them (percent of the picture): ${zones.map((z) => `x ${Math.round(z.x)}–${Math.round(z.x + z.w)}%, y ${Math.round(z.y)}–${Math.round(z.y + z.h)}%`).join("; ")}.`
    : "";
  return [
    `Advertising photograph: ${subject}.`,
    pl?.composition ? `Composition: ${pl.composition}.` : "Composition: one clear subject with generous margins.",
    pl?.light ? `Light: ${pl.light}.` : "",
    pl?.mood ? `Mood: ${pl.mood}.` : "",
    pl?.palette ? `Palette: ${pl.palette}.` : "",
    energy ? `Energy: ${energy}.` : "",
    `Colour palette in harmony with ${paletteRoles(b)}; the accent ${p.look.accent} appears only as a small touch.${where}`,
    `No text, no letters, no numbers, no logos, no watermarks, no user interface, no brand marks.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export { LAYOUT_FAMILIES };

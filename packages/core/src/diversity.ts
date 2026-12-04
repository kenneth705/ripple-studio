/**
 * Creative diversity (pure, browser-safe). Import from `@ripple/core/diversity`.
 *
 * One winning static (a design doc) → N variant SPECS that carry the SAME message (headline / subhead / CTA text
 * unchanged, except a brand-rule lint fix) through genuinely different creatives. Meta's Creative Diversity score
 * punishes colour-tweaked copies, so the axes are structural:
 *   - composition family (product hero, split, type-led, proof-led, message card, offer badge, minimal logo-led),
 *   - proof visual (the master's plate, a new scene plate cast from the copy's claim, the product cutout on a new
 *     ground, or type only),
 *   - colour world (brand palette only), type scale / alignment / placement.
 *
 * Rules enforced in code (Tracy's static generator): no repeated (composition, visual) pair in a batch and no
 * background used twice in a batch. `enforceDiversity` repairs a plan that breaks them; `buildVariantDoc` turns one
 * spec into a valid CampaignDesign (zod-validated) with layers reflowed for the family, the headline fitted from a
 * size ladder, every text ink picked against its real backing (legibility.ts) and the 9:16 safe area respected.
 *
 * The node runner (node/diversity.ts) calls the LLM planner, generates plates, renders stills and runs the judge.
 */
import { z } from "zod";
import { campaignDesignSchema, type CampaignDesign, type DesignBox, type DesignLayer, type DesignLayerInput } from "@ripple/design";
import { contrastRatio, mixHex, pickInk, relLuminance } from "./legibility";
import { lintFix, type BrandRules, DEFAULT_BRAND_RULES } from "./brand-rules";
import type { Brand } from "./schema";

// ---------------------------------------------------------------------------
// Axes

export const COMPOSITION_FAMILIES = ["product-hero", "split", "type-led", "proof-led", "note-card", "offer-badge", "minimal-logo"] as const;
export type CompositionFamily = (typeof COMPOSITION_FAMILIES)[number];

export const FAMILY_LABEL: Record<CompositionFamily, string> = {
  "product-hero": "Product hero",
  split: "Split",
  "type-led": "Type-led",
  "proof-led": "Proof visual",
  "note-card": "Message card",
  "offer-badge": "Offer badge",
  "minimal-logo": "Minimal, logo-led",
};

/** One-line description of each family for the planner. */
export const FAMILY_HINT: Record<CompositionFamily, string> = {
  "product-hero": "the product big and centred, headline above or below it",
  split: "half colour panel with all the copy, half visual",
  "type-led": "the headline IS the visual, huge type on a ground, product small or absent",
  "proof-led": "a full-bleed photo that shows the promise coming true, copy on a card at the bottom",
  "note-card": "the message set on a card like a short note from the brand (no quotation marks, never a testimonial)",
  "offer-badge": "a bold round badge with the approved offer next to the product",
  "minimal-logo": "almost empty, logo-led, the message small and calm with lots of space",
};

export const VISUAL_KINDS = ["master-plate", "scene", "cutout-on-ground", "type-only"] as const;
export type VisualKind = (typeof VISUAL_KINDS)[number];

export const PALETTE_KEYS = ["primary", "secondary", "accent", "background", "text", "primary_deep", "primary_light"] as const;
export type PaletteKey = (typeof PALETTE_KEYS)[number];

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

export const VariantSpec = z.object({
  id: slug,
  family: z.enum(COMPOSITION_FAMILIES),
  /** One line: the creative idea of this card ("the gift arrives on your desk"). */
  angle: z.string().min(1).max(200),
  visual: z.object({
    kind: z.enum(VISUAL_KINDS),
    /** scene only: stable id of the scene (two specs with the same scene id share one plate = same background). */
    scene_id: slug.optional(),
    /** scene only: image prompt for a NEW plate that literally shows what the copy claims. */
    scene_prompt: z.string().min(8).max(1200).optional(),
    /** scene only: put the product cutout over the plate ("composite") or let the plate carry no product ("none"). */
    product: z.enum(["composite", "none"]).default("composite"),
    /** What the viewer sees as proof of the claim. */
    proof: z.string().max(200).optional(),
  }),
  color: z.object({
    ground: z.enum(PALETTE_KEYS),
    /** Second stop: the ground becomes a gradient. */
    gradient_to: z.enum(PALETTE_KEYS).optional(),
    /** CTA / badge / panel colour. */
    accent: z.enum(PALETTE_KEYS),
  }),
  type: z.object({
    scale: z.enum(["m", "l", "xl"]).default("l"),
    align: z.enum(["left", "center"]).default("left"),
    placement: z.enum(["top", "bottom"]).default("top"),
  }),
  rationale: z.string().max(400).default(""),
});
export type VariantSpec = z.infer<typeof VariantSpec>;
export type VariantSpecInput = z.input<typeof VariantSpec>;

export const VariantPlan = z.object({ variants: z.array(z.unknown()).min(1).max(16), notes: z.string().max(600).optional() });

// ---------------------------------------------------------------------------
// Master analysis

/** What the master offers to build variants from (layers by role; copy is taken verbatim from its text layers). */
export interface MasterParts {
  headline?: DesignLayer;
  subhead?: DesignLayer;
  cta?: DesignLayer;
  logo?: DesignLayer;
  product?: DesignLayer;
  plate?: DesignLayer;
}

export function masterParts(master: CampaignDesign): MasterParts {
  const first = (pred: (l: DesignLayer) => boolean) => master.layers.find((l) => l.visible !== false && pred(l));
  return {
    headline: first((l) => l.role === "headline" && l.kind === "text"),
    subhead: first((l) => l.role === "subhead" && l.kind === "text"),
    cta: first((l) => l.role === "cta" && l.kind === "text"),
    logo: first((l) => l.role === "logo" && l.kind === "image"),
    product: first((l) => (l.role === "character" || l.role === "image") && l.kind === "image"),
    plate: first((l) => l.role === "plate" && (l.kind === "image" || l.kind === "video")),
  };
}

export interface DiversityContext {
  parts: MasterParts;
  /** Approved offer string ("FREE Earbuds"): the only text an offer badge may show. */
  offer?: string;
}

/** Families this master can support (a badge needs an approved offer, a logo-led card a logo …). */
export function allowedFamilies(ctx: DiversityContext): CompositionFamily[] {
  return COMPOSITION_FAMILIES.filter((f) => {
    if (f === "offer-badge") return !!ctx.offer?.trim();
    if (f === "minimal-logo") return !!ctx.parts.logo;
    if (f === "product-hero") return !!ctx.parts.product;
    return true;
  });
}

/** Visual kinds a family accepts, given what the master has. */
export function allowedVisuals(family: CompositionFamily, ctx: DiversityContext): VisualKind[] {
  const has = { plate: !!ctx.parts.plate, product: !!ctx.parts.product };
  const all: VisualKind[] = [];
  if (has.plate) all.push("master-plate");
  all.push("scene");
  if (has.product) all.push("cutout-on-ground");
  all.push("type-only");
  const by: Record<CompositionFamily, VisualKind[]> = {
    "product-hero": ["master-plate", "scene", "cutout-on-ground"],
    split: ["master-plate", "scene", "cutout-on-ground"],
    "type-led": ["cutout-on-ground", "type-only", "scene"],
    "proof-led": ["scene", "master-plate"],
    "note-card": ["type-only", "scene", "master-plate"],
    "offer-badge": ["cutout-on-ground", "scene", "master-plate"],
    "minimal-logo": ["type-only", "scene"],
  };
  return by[family].filter((k) => all.includes(k));
}

// ---------------------------------------------------------------------------
// Uniqueness keys (Tracy's rules)

type KeyVisual = { visual: { kind: VisualKind; scene_id?: string } };
export const visualKey = (s: KeyVisual) => (s.visual.kind === "scene" ? `scene:${s.visual.scene_id ?? "?"}` : s.visual.kind);
export const pairKey = (s: KeyVisual & { family: CompositionFamily }) => `${s.family}|${visualKey(s)}`;
/** The ad's background: a plate (master / scene id) or a ground colour (+ gradient stop). */
export function backgroundKey(s: KeyVisual & { color: { ground: PaletteKey; gradient_to?: PaletteKey } }): string {
  if (s.visual.kind === "master-plate") return "plate:master";
  if (s.visual.kind === "scene") return `plate:${s.visual.scene_id ?? "?"}`;
  return `ground:${s.color.ground}${s.color.gradient_to ? `>${s.color.gradient_to}` : ""}`;
}

export interface DiversityReport {
  specs: VariantSpec[];
  /** Human-readable repairs made to the plan (for the batch log / UI). */
  repairs: string[];
}

/** Ground colours worth using, from the brand palette (calm first: background / light tints, then deep / primary). */
export function groundOptions(brand: Brand): { ground: PaletteKey; gradient_to?: PaletteKey }[] {
  return [
    { ground: "background" },
    { ground: "secondary" },
    { ground: "primary_deep" },
    { ground: "primary" },
    { ground: "background", gradient_to: "secondary" },
    { ground: "primary", gradient_to: "primary_deep" },
    { ground: "primary_light", gradient_to: "primary" },
    { ground: "secondary", gradient_to: "background" },
    { ground: "accent" },
    { ground: "text" },
  ].filter((g) => !!paletteHex(brand, g.ground as PaletteKey)) as { ground: PaletteKey; gradient_to?: PaletteKey }[];
}

/**
 * Enforce the batch rules on a plan: valid family/visual for this master, unique (composition, visual) pairs,
 * unique backgrounds, unique ids, scene specs carry a prompt. Repairs instead of rejecting where it can (another
 * family, another ground); drops a spec only when nothing fits. Deterministic.
 */
export function enforceDiversity(input: VariantSpec[], ctx: DiversityContext, brand: Brand, n = input.length): DiversityReport {
  const repairs: string[] = [];
  const families = allowedFamilies(ctx);
  const pairs = new Set<string>();
  const bgs = new Set<string>();
  const ids = new Set<string>();
  const scenePrompts = new Set<string>();
  const out: VariantSpec[] = [];
  const grounds = groundOptions(brand);
  const famUse = new Map<CompositionFamily, number>();

  for (const raw of input) {
    if (out.length >= n) break;
    let s: VariantSpec = structuredClone(raw);
    if (!families.includes(s.family)) {
      const alt = [...families].sort((a, b) => (famUse.get(a) ?? 0) - (famUse.get(b) ?? 0))[0]!;
      repairs.push(`${s.id}: ${s.family} needs parts this master lacks → ${alt}`);
      s.family = alt;
    }
    // A scene without a prompt cannot be generated.
    if (s.visual.kind === "scene" && !s.visual.scene_prompt) {
      repairs.push(`${s.id}: scene without a prompt → product on ground`);
      s.visual = { kind: ctx.parts.product ? "cutout-on-ground" : "type-only", product: "composite" };
    }
    if (s.visual.kind === "scene" && s.visual.scene_prompt) {
      const norm = s.visual.scene_prompt.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (scenePrompts.has(norm)) {
        repairs.push(`${s.id}: same scene prompt as an earlier card → product on ground`);
        s.visual = { kind: ctx.parts.product ? "cutout-on-ground" : "type-only", product: "composite" };
      } else scenePrompts.add(norm);
    }
    if (s.visual.kind === "scene" && !s.visual.scene_id) s.visual.scene_id = `scene-${out.length + 1}`;
    let vis = allowedVisuals(s.family, ctx);
    if (!vis.includes(s.visual.kind)) {
      const alt = vis[0];
      if (!alt) { repairs.push(`${s.id}: no visual fits ${s.family}; dropped`); continue; }
      repairs.push(`${s.id}: ${s.visual.kind} does not fit ${s.family} → ${alt}`);
      s.visual = alt === "scene" ? { ...s.visual, kind: alt } : { kind: alt, product: "composite" };
      if (alt === "scene" && !s.visual.scene_prompt) { repairs.push(`${s.id}: dropped (scene needs a prompt)`); continue; }
    }
    // Unique (composition, visual) pair: try another family that accepts this visual, then another visual.
    if (pairs.has(pairKey(s))) {
      const famAlt = families.filter((f) => allowedVisuals(f, ctx).includes(s.visual.kind) && !pairs.has(pairKey({ family: f, visual: s.visual })))
        .sort((a, b) => (famUse.get(a) ?? 0) - (famUse.get(b) ?? 0))[0];
      if (famAlt) { repairs.push(`${s.id}: repeated pair ${pairKey(s)} → ${famAlt}`); s.family = famAlt; }
      else {
        vis = allowedVisuals(s.family, ctx).filter((k) => k !== "scene" && !pairs.has(pairKey({ family: s.family, visual: { kind: k } })));
        if (!vis[0]) { repairs.push(`${s.id}: repeated pair ${pairKey(s)}; dropped`); continue; }
        repairs.push(`${s.id}: repeated pair ${pairKey(s)} → ${vis[0]}`);
        s.visual = { kind: vis[0], product: "composite" };
      }
    }
    // Unique background: plates can't be re-coloured, so a reused plate becomes a ground; grounds move to an unused one.
    if (bgs.has(backgroundKey(s))) {
      if (s.visual.kind === "master-plate" || s.visual.kind === "scene") {
        const kind: VisualKind = ctx.parts.product && allowedVisuals(s.family, ctx).includes("cutout-on-ground") ? "cutout-on-ground" : "type-only";
        repairs.push(`${s.id}: background ${backgroundKey(s)} already used → ${kind}`);
        s.visual = { kind, product: "composite" };
      }
      if (bgs.has(backgroundKey(s)) || pairs.has(pairKey(s))) {
        const g = grounds.find((g) => !bgs.has(backgroundKey({ visual: s.visual, color: { ...s.color, ...g, gradient_to: g.gradient_to } })));
        if (!g || pairs.has(pairKey(s))) { repairs.push(`${s.id}: no unused background left; dropped`); continue; }
        repairs.push(`${s.id}: background reused → ${g.ground}${g.gradient_to ? `>${g.gradient_to}` : ""}`);
        s.color = { ...s.color, ground: g.ground, gradient_to: g.gradient_to };
      }
    }
    let id = s.id;
    for (let i = 2; ids.has(id); i++) id = `${s.id.slice(0, 28)}-${i}`;
    s.id = id;
    ids.add(id);
    pairs.add(pairKey(s));
    bgs.add(backgroundKey(s));
    famUse.set(s.family, (famUse.get(s.family) ?? 0) + 1);
    out.push(VariantSpec.parse(s));
  }
  return { specs: out, repairs };
}

/** The batch rules, as a check (tests, judge report). */
export function diversityViolations(specs: Pick<VariantSpec, "id" | "family" | "visual" | "color">[]): string[] {
  const out: string[] = [];
  const pairs = new Map<string, string>();
  const bgs = new Map<string, string>();
  for (const s of specs) {
    const p = pairKey(s), b = backgroundKey(s);
    if (pairs.has(p)) out.push(`${s.id} repeats pair ${p} of ${pairs.get(p)}`);
    if (bgs.has(b)) out.push(`${s.id} reuses background ${b} of ${bgs.get(b)}`);
    pairs.set(p, s.id);
    bgs.set(b, s.id);
  }
  return out;
}

/**
 * Deterministic plan (no LLM): rotate families × visuals × grounds. Used when the planner fails, to top up a short
 * plan, and for regenerating a near-duplicate. `used` holds pair / background keys already in the batch.
 */
export function fallbackSpecs(ctx: DiversityContext, brand: Brand, n: number, used: { pairs?: Iterable<string>; bgs?: Iterable<string>; ids?: Iterable<string>; families?: Iterable<CompositionFamily> } = {}): VariantSpec[] {
  const pairs = new Set(used.pairs ?? []);
  const bgs = new Set(used.bgs ?? []);
  const ids = new Set(used.ids ?? []);
  const grounds = groundOptions(brand);
  const accents: PaletteKey[] = ["primary", "accent", "secondary", "primary_deep", "background"];
  const scales = ["xl", "l", "m"] as const;
  const out: VariantSpec[] = [];
  // Families the batch uses least come first (a regenerated near-duplicate should become a different kind of ad).
  const famCount = new Map<CompositionFamily, number>();
  for (const f of used.families ?? []) famCount.set(f, (famCount.get(f) ?? 0) + 1);
  const fams = allowedFamilies(ctx).map((f, i) => ({ f, i })).sort((a, b) => (famCount.get(a.f) ?? 0) - (famCount.get(b.f) ?? 0) || a.i - b.i).map((x) => x.f);
  let gi = 0, k = 0;
  for (let round = 0; round < 4 && out.length < n; round++) {
    for (const family of fams) {
      if (out.length >= n) break;
      for (const kind of allowedVisuals(family, ctx)) {
        if (kind === "scene") continue; // fallback never invents scene prompts
        const visual = { kind, product: "composite" as const };
        if (pairs.has(pairKey({ family, visual }))) continue;
        let color: VariantSpec["color"] | undefined;
        if (kind === "master-plate") {
          if (bgs.has("plate:master")) continue;
          color = { ground: "background", accent: "primary" };
        } else {
          for (let j = 0; j < grounds.length; j++) {
            const g = grounds[(gi + j) % grounds.length]!;
            const key = backgroundKey({ visual, color: g });
            if (!bgs.has(key)) { gi = (gi + j + 1) % grounds.length; color = { ground: g.ground, gradient_to: g.gradient_to, accent: "primary" }; break; }
          }
        }
        if (!color) continue;
        const ground = paletteHex(brand, color.ground)!;
        color.accent = accents.find((a) => a !== color!.ground && paletteHex(brand, a) && contrastRatio(paletteHex(brand, a)!, ground) >= 1.6) ?? "primary";
        let id = `v${out.length + 1 + k}`;
        while (ids.has(id)) id = `v${out.length + 1 + ++k}`;
        const spec = VariantSpec.parse({
          id, family, angle: `${FAMILY_LABEL[family]} with ${kind.replace(/-/g, " ")}`, visual, color,
          type: { scale: scales[out.length % 3], align: out.length % 2 ? "center" : "left", placement: out.length % 4 === 3 ? "bottom" : "top" },
          rationale: "fallback rotation",
        });
        pairs.add(pairKey(spec)); bgs.add(backgroundKey(spec)); ids.add(id);
        out.push(spec);
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Planner prompt + parsing (the LLM call itself lives in node/diversity.ts)

export const PLANNER_SYSTEM = "You are a senior performance-creative director. You return only valid JSON, no prose, no markdown.";

export function plannerPrompt(o: { copy: { headline: string; subhead?: string; cta?: string; offer?: string }; brief: { product: string; audience: string; goal: string; notes?: string }; brand: Brand; ctx: DiversityContext; n: number; mechanism?: string; avoid?: string[] }): string {
  const pal = PALETTE_KEYS.map((k) => `${k} ${paletteHex(o.brand, k) ?? "-"}`).join(", ");
  const fams = allowedFamilies(o.ctx).map((f) => `${f}: ${FAMILY_HINT[f]} (visuals: ${allowedVisuals(f, o.ctx).join(" | ")})`).join("\n- ");
  return `Meta's Creative Diversity score now punishes ads that are the same creative with colour tweaks. Plan ${o.n} GENUINELY different static ads that all carry the SAME message. A viewer scrolling past two of them should think they are different ads, yet remember the same promise.

THE MESSAGE (fixed, never rewrite it):
Headline: "${o.copy.headline}"
${o.copy.subhead ? `Subhead: "${o.copy.subhead}"\n` : ""}${o.copy.cta ? `CTA: "${o.copy.cta}"\n` : ""}${o.copy.offer ? `Approved offer: "${o.copy.offer}"\n` : ""}
Product: ${o.brief.product}. Audience: ${o.brief.audience}. Goal: ${o.brief.goal}.${o.brief.notes ? ` Notes: ${o.brief.notes}` : ""}
Brand: ${o.brand.name}. Tone: ${o.brand.tone || "not stated"}. Palette (use ONLY these keys): ${pal}.
The winning master: ${o.mechanism ?? "a static ad"}. It has ${[o.ctx.parts.plate && "a background plate", o.ctx.parts.product && "a product cutout", o.ctx.parts.logo && "a logo"].filter(Boolean).join(", ") || "only text"}.

Axes to vary, every card must differ from every other on at least TWO:
1. family: the composition. Allowed for this master:
- ${fams}
2. visual (the proof): "master-plate" reuses the master's background; "scene" is a NEW photographic plate generated from your scene_prompt; "cutout-on-ground" puts the product cutout on a brand-colour ground; "type-only" has no imagery.
   A scene must literally SHOW what the copy promises (an offer of a free product shows that product being received / used / unboxed; a time-saving claim shows the time saved). Never pad with a pretty but irrelevant scene. Only plan as many scenes as there are genuinely different, on-message proof ideas (usually 2–4).
   scene_prompt rules: photographic, calm and uncluttered, soft light, colours that sit with the palette (name the hues in words, not hex); keep the area where the copy goes quiet (say where: "upper third empty", "left half plain"); NO text, letters, logos, UI, watermarks or people's faces in close-up. If visual.product is "composite" the product cutout is laid over the scene, so the scene must leave an empty surface for it and NOT show the product itself; with "none" the scene itself is the proof and may show the product.
3. color: ground (+ optional gradient_to) and accent (CTA / badge / panel), palette keys only. Calm grounds; dark grounds are fine for contrast. Every card a different background.
4. type: scale m | l | xl, align left | center, placement top | bottom.

Hard rules (checked in code, a plan that breaks them is repaired):
- No two cards share the same (family, visual) pair. Two scenes count as the same visual only if they share a scene_id.
- No background is used twice (the master plate at most once; each scene_id once; each ground colour combination once).
- Only the approved offer may appear in a badge; no new claims, numbers or words anywhere.
${o.avoid?.length ? `- Already in the batch, do not repeat: ${o.avoid.join("; ")}\n` : ""}
Return ONE JSON object:
{"variants": [{"id": "v1", "family": "...", "angle": "<the creative idea in one line>", "visual": {"kind": "...", "scene_id": "<slug, scene only>", "scene_prompt": "<scene only>", "product": "composite|none", "proof": "<what the viewer sees as proof>"}, "color": {"ground": "<key>", "gradient_to": "<key or omit>", "accent": "<key>"}, "type": {"scale": "...", "align": "...", "placement": "..."}, "rationale": "<why this is a different ad>"}], "notes": "<one line>"}
Exactly ${o.n} variants, ids v1..v${o.n}.`;
}

/** Parse a planner reply: tolerant JSON extraction, each spec validated on its own (bad ones are dropped + noted). */
export function parsePlan(text: string): { specs: VariantSpec[]; dropped: string[]; notes?: string } {
  const t = text.replace(/```(?:json)?/gi, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("planner reply holds no JSON object");
  const plan = VariantPlan.parse(JSON.parse(t.slice(a, b + 1)));
  const specs: VariantSpec[] = [];
  const dropped: string[] = [];
  for (const [i, raw] of plan.variants.entries()) {
    const r = VariantSpec.safeParse(normaliseSpec(raw, i));
    if (r.success) specs.push(r.data);
    else dropped.push(`variant ${i + 1}: ${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
  }
  return { specs, dropped, notes: plan.notes };
}

function normaliseSpec(raw: unknown, i: number): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = structuredClone(raw) as Record<string, any>;
  r.id = typeof r.id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(r.id) ? r.id : `v${i + 1}`;
  if (r.visual && typeof r.visual === "object") {
    if (typeof r.visual.scene_id === "string") r.visual.scene_id = r.visual.scene_id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "s").slice(0, 32);
    if (r.visual.kind !== "scene") { delete r.visual.scene_id; delete r.visual.scene_prompt; }
  }
  if (r.color && r.color.gradient_to === null) delete r.color.gradient_to;
  if (r.color && r.color.gradient_to === r.color.ground) delete r.color.gradient_to;
  return r;
}

// ---------------------------------------------------------------------------
// Spec → design doc

export function paletteHex(brand: Brand, key: PaletteKey): string | undefined {
  const c = brand.colors as Record<string, string | undefined>;
  if (key === "primary_deep") return c.primary_deep ?? mixHex(c.primary!, "#000000", 0.4);
  if (key === "primary_light") return c.primary_light ?? mixHex(c.primary!, "#ffffff", 0.22);
  return c[key];
}

export interface BuildContext {
  brand: Brand;
  rules?: BrandRules;
  /** Approved offer text for the badge. */
  offer?: string;
  /** scene specs: the generated plate's asset id. */
  plateAssetId?: string;
  /** Asset id of the brand's inverse (light) logo, used on dark grounds when present. */
  logoInverseAssetId?: string;
  /** Asset id of the brand kit's primary logo (crisper than a logo cut from the master); default the master's logo layer. */
  logoAssetId?: string;
  /** Force solid backing panels behind text over imagery (the legibility pass's fallback). */
  textPanels?: boolean;
}

type Fmt = "square" | "tall";
type Boxes = Partial<Record<string, DesignBox>>;
/** 9:16 safe area (Tracy): x 65–1015, y 269–1248 of 1080×1920, in frame percent. */
export const TALL_SAFE = { x0: 6, x1: 94, y0: 14, y1: 65 } as const;

const PX = { square: { w: 1080, h: 1080 }, tall: { w: 1080, h: 1920 } } as const;

/** Rough rendered width of `text` at fontSize px (Inter bold ≈ 0.55 em per glyph; wide glyphs / emoji 1 em). */
export function textWidthPx(text: string, fs: number, weight = 700): number {
  let w = 0;
  for (const ch of text) w += /\p{Extended_Pictographic}/u.test(ch) ? 1.1 : /[A-Z@#%&MW]/.test(ch) ? 0.68 : /[ il.,'!|:;]/.test(ch) ? 0.3 : 0.54;
  return w * fs * (weight >= 600 ? 1.04 : 1);
}

/** Greedy word wrap at `maxW` px: number of lines. */
export function wrapLines(text: string, fs: number, maxW: number, weight = 700): number {
  let lines = 0;
  for (const para of text.split(/\n/)) {
    let cur = "";
    lines++;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = cur ? `${cur} ${word}` : word;
      if (cur && textWidthPx(next, fs, weight) > maxW) { lines++; cur = word; } else cur = next;
    }
  }
  return lines;
}

/**
 * Tracy's fitHeadline ladder, in frame px of a 1080-wide frame: 2 lines at 116–104, 3 lines at 96–92, 4 lines at
 * 84–72; scaled by the spec's type scale and capped by the box. Returns fontSize in cqmin (% of the frame's min side).
 */
export function fitHeadline(text: string, box: DesignBox, fmt: Fmt, scale: "m" | "l" | "xl" = "l", lineHeight = 1.06): number {
  const k = scale === "xl" ? 1.22 : scale === "m" ? 0.8 : 1;
  const ladder: [number, number][] = [
    ...[116, 112, 108, 104].map((p) => [p, 2] as [number, number]),
    ...[96, 92].map((p) => [p, 3] as [number, number]),
    ...[84, 80, 76, 72, 66, 60, 54].map((p) => [p, 4] as [number, number]),
  ];
  const { w, h } = PX[fmt];
  const bw = (box.w / 100) * w, bh = (box.h / 100) * h;
  const short = text.length <= 18;
  for (const [p, maxLines] of ladder) {
    const fs = p * k * (short ? 1.25 : 1);
    const lines = wrapLines(text, fs, bw * 0.96);
    if (lines <= (short ? 2 : maxLines) && lines * fs * lineHeight <= bh) return round(fs / 10.8);
  }
  // Nothing fits: the largest size whose height fits (the compiler's fit script shrinks further if needed).
  for (let fs = 50; fs >= 24; fs -= 2) if (wrapLines(text, fs, bw * 0.96) * fs * lineHeight <= bh) return round(fs / 10.8);
  return round(24 / 10.8);
}

/** Largest size (cqmin, ≤ 7.5) at which every word fits `w` px unbroken and the lines fit `h` px. */
export function fitWords(text: string, w: number, h: number): number {
  const words = text.split(/\s+/).filter(Boolean);
  for (let fs = 81; fs >= 24; fs -= 1) {
    if (words.some((x) => textWidthPx(x, fs) > w)) continue;
    if (wrapLines(text, fs, w) * fs * 1.05 <= h) return round(fs / 10.8);
  }
  return round(24 / 10.8);
}

/** Body text size (cqmin) that fits `box` in at most `maxLines`. */
function fitBody(text: string, box: DesignBox, fmt: Fmt, base: number, maxLines = 3, weight = 400): number {
  const { w, h } = PX[fmt];
  const bw = (box.w / 100) * w * 0.96, bh = (box.h / 100) * h;
  for (let fs = base * 10.8; fs >= 22; fs -= 1) {
    const lines = wrapLines(text, fs, bw, weight);
    if (lines <= maxLines && lines * fs * 1.25 <= bh) return round(fs / 10.8);
  }
  return round(22 / 10.8);
}

const round = (v: number) => Math.round(v * 100) / 100;

/** Layout per family: boxes by slot for each format. Slots: headline, subhead, cta, logo, product, plate, panel, badge, rule, scrim (+ scrim2 for a second text zone), logochip. */
export function familyLayout(family: CompositionFamily, spec: Pick<VariantSpec, "type" | "visual">): Record<Fmt, Boxes> {
  const bottom = spec.type.placement === "bottom";
  const full = { x: 0, y: 0, w: 100, h: 100 };
  switch (family) {
    case "product-hero":
      return bottom
        ? {
            square: { plate: full, logo: { x: 6, y: 6, w: 22, h: 6 }, product: { x: 14, y: 12, w: 72, h: 48 }, headline: { x: 6, y: 61, w: 88, h: 17 }, subhead: { x: 8, y: 78.5, w: 84, h: 8 }, cta: { x: 35, y: 88, w: 30, h: 7 }, scrim: { x: 0, y: 56, w: 100, h: 44 } },
            tall: { plate: full, logo: { x: 6, y: 14.5, w: 26, h: 3 }, product: { x: 12, y: 19, w: 76, h: 20 }, headline: { x: 6, y: 40, w: 88, h: 11 }, subhead: { x: 8, y: 52, w: 84, h: 5.5 }, cta: { x: 30, y: 59.5, w: 40, h: 4.2 }, scrim: { x: 0, y: 37, w: 100, h: 63 } },
          }
        : {
            square: { plate: full, logo: { x: 6, y: 6, w: 22, h: 6 }, headline: { x: 6, y: 14, w: 88, h: 18 }, product: { x: 14, y: 33, w: 72, h: 42 }, subhead: { x: 8, y: 76, w: 84, h: 9 }, cta: { x: 35, y: 87, w: 30, h: 7 }, scrim: { x: 0, y: 0, w: 100, h: 34 }, scrim2: { x: 0, y: 70, w: 100, h: 30 } },
            tall: { plate: full, logo: { x: 6, y: 14.5, w: 26, h: 3 }, headline: { x: 6, y: 19, w: 88, h: 10 }, product: { x: 12, y: 30, w: 76, h: 22 }, subhead: { x: 8, y: 52.5, w: 84, h: 5.5 }, cta: { x: 30, y: 59.5, w: 40, h: 4.2 }, scrim: { x: 0, y: 0, w: 100, h: 31 }, scrim2: { x: 0, y: 49, w: 100, h: 51 } },
          };
    case "split":
      return {
        square: { panel: { x: 0, y: 0, w: 54, h: 100 }, plate: { x: 54, y: 0, w: 46, h: 100 }, product: { x: 52, y: 18, w: 46, h: 64 }, logo: { x: 6, y: 7, w: 26, h: 6 }, headline: { x: 6, y: 19, w: 44, h: 38 }, subhead: { x: 6, y: 59, w: 43, h: 18 }, cta: { x: 6, y: 82, w: 32, h: 7 } },
        tall: { panel: { x: 0, y: 0, w: 100, h: 47 }, plate: { x: 0, y: 47, w: 100, h: 53 }, product: { x: 15, y: 48, w: 70, h: 16.5 }, logo: { x: 6, y: 14.5, w: 26, h: 3 }, headline: { x: 6, y: 19, w: 88, h: 13 }, subhead: { x: 6, y: 33, w: 88, h: 6.5 }, cta: { x: 6, y: 40.5, w: 40, h: 4.2 } },
      };
    case "type-led":
      return bottom
        ? {
            square: { plate: full, logo: { x: 6, y: 6, w: 22, h: 6 }, product: { x: 62, y: 4, w: 34, h: 34 }, headline: { x: 6, y: 36, w: 88, h: 36 }, subhead: { x: 6, y: 73, w: 62, h: 11 }, cta: { x: 6, y: 87, w: 32, h: 7 } },
            tall: { plate: full, logo: { x: 6, y: 14.5, w: 26, h: 3 }, product: { x: 58, y: 14, w: 36, h: 12 }, headline: { x: 6, y: 27, w: 88, h: 20 }, subhead: { x: 6, y: 48, w: 88, h: 6 }, cta: { x: 6, y: 56, w: 40, h: 4.2 } },
          }
        : {
            square: { plate: full, logo: { x: 6, y: 6, w: 22, h: 6 }, headline: { x: 6, y: 16, w: 88, h: 44 }, subhead: { x: 6, y: 63, w: 56, h: 13 }, cta: { x: 6, y: 86, w: 32, h: 7 }, product: { x: 62, y: 60, w: 34, h: 36 } },
            tall: { plate: full, logo: { x: 6, y: 14.5, w: 26, h: 3 }, headline: { x: 6, y: 19, w: 88, h: 22 }, subhead: { x: 6, y: 42, w: 54, h: 8 }, cta: { x: 6, y: 52, w: 40, h: 4.2 }, product: { x: 60, y: 42, w: 34, h: 15 } },
          };
    case "proof-led":
      return {
        square: { plate: full, product: { x: 50, y: 8, w: 44, h: 50 }, logo: { x: 6.5, y: 6, w: 21, h: 6 }, panel: { x: 5, y: 62, w: 90, h: 33 }, headline: { x: 9, y: 65, w: 82, h: 15 }, subhead: { x: 9, y: 80.5, w: 56, h: 11 }, cta: { x: 67, y: 83, w: 24, h: 7 } },
        tall: { plate: full, product: { x: 40, y: 14, w: 54, h: 24 }, logo: { x: 7, y: 14.5, w: 29, h: 3.2 }, panel: { x: 5, y: 40, w: 90, h: 25 }, headline: { x: 9, y: 41.5, w: 82, h: 10 }, subhead: { x: 9, y: 52, w: 82, h: 6 }, cta: { x: 9, y: 59.3, w: 40, h: 4.2 } },
      };
    case "note-card":
      return {
        square: { plate: full, panel: { x: 8, y: 10, w: 84, h: 64 }, rule: { x: 14, y: 19, w: 9, h: 1.3 }, headline: { x: 14, y: 24, w: 72, h: 35 }, subhead: { x: 14, y: 60, w: 72, h: 11 }, logo: { x: 8, y: 82, w: 24, h: 7 }, cta: { x: 62, y: 82, w: 30, h: 7 } },
        tall: { plate: full, panel: { x: 6, y: 14, w: 88, h: 39 }, rule: { x: 10, y: 18, w: 10, h: 0.75 }, headline: { x: 10, y: 21, w: 80, h: 19 }, subhead: { x: 10, y: 41, w: 80, h: 8 }, logo: { x: 6, y: 56, w: 30, h: 3.4 }, cta: { x: 54, y: 55.6, w: 40, h: 4.2 } },
      };
    case "offer-badge":
      return {
        square: { plate: full, logo: { x: 6, y: 6, w: 22, h: 6 }, headline: { x: 6, y: 14, w: 54, h: 18 }, product: { x: 4, y: 32, w: 58, h: 48 }, badge: { x: 60, y: 22, w: 34, h: 34 }, subhead: { x: 6, y: 80, w: 56, h: 13 }, cta: { x: 64, y: 84, w: 30, h: 7 } },
        tall: { plate: full, logo: { x: 6, y: 14.5, w: 26, h: 3 }, headline: { x: 6, y: 19, w: 88, h: 9 }, product: { x: 4, y: 29, w: 56, h: 23 }, badge: { x: 60, y: 31, w: 34, h: 19.13 }, subhead: { x: 6, y: 53, w: 88, h: 5.5 }, cta: { x: 6, y: 59.5, w: 40, h: 4.2 } },
      };
    case "minimal-logo":
      return {
        square: { plate: full, logo: { x: 28, y: 24, w: 44, h: 12 }, headline: { x: 12, y: 42, w: 76, h: 20 }, subhead: { x: 16, y: 63, w: 68, h: 10 }, cta: { x: 35, y: 79, w: 30, h: 7 } },
        tall: { plate: full, logo: { x: 25, y: 18, w: 50, h: 5 }, headline: { x: 8, y: 26, w: 84, h: 13 }, subhead: { x: 10, y: 40, w: 80, h: 6 }, cta: { x: 30, y: 51, w: 40, h: 4.2 } },
      };
  }
}

const hex6 = (c: string) => c.slice(0, 7);
const withAlpha = (c: string, a: number) => `${hex6(c)}${Math.round(a * 255).toString(16).padStart(2, "0")}`;

/** Text inks the brand allows (brand text, white, the primary pair). */
function inkCandidates(brand: Brand, prefer?: string): string[] {
  const c = brand.colors;
  return [...(prefer ? [prefer] : []), c.text, "#ffffff", c.primary, paletteHex(brand, "primary_deep")!].filter((x, i, a) => a.indexOf(x) === i);
}

/** Ink for text on `backings`: headline prefers the brand primary when it reads (3:1 large), body needs 4.5:1. */
export function inkFor(brand: Brand, backings: string[], o: { large?: boolean; prefer?: string } = {}): { color: string; contrast: number; ok: boolean } {
  const need = o.large ? 3 : 4.5;
  if (o.prefer) {
    const p = pickInk([o.prefer], backings, need);
    if (p.ok) return { color: p.color, contrast: p.contrast, ok: true };
  }
  // Otherwise the strongest of the brand's inks (black on magenta passes 3:1 but white reads far better).
  const best = inkCandidates(brand).map((c) => pickInk([c], backings, need)).reduce((a, b) => (b.contrast > a.contrast + 0.05 ? b : a));
  return { color: best.color, contrast: best.contrast, ok: best.ok };
}

const isDark = (c: string) => relLuminance(c) < 0.2;

/** Families whose text sits on imagery (needs a scrim or panel) for a visual kind. */
function textOverImagery(family: CompositionFamily, kind: VisualKind): boolean {
  if (kind !== "master-plate" && kind !== "scene") return false;
  return family === "product-hero" || family === "type-led" || family === "offer-badge" || family === "minimal-logo";
}

/**
 * Build one variant design doc from the master and a spec. Text strings come verbatim from the master's layers
 * (headline lint-fixed with fixCopy only); media ids are the master's (plate / product / logo) or the scene plate.
 * Returns a zod-validated CampaignDesign whose base is 1:1 with a 9:16 `tall` variant inside the safe area.
 */
export function buildVariantDoc(master: CampaignDesign, spec: VariantSpec, b: BuildContext): CampaignDesign {
  const parts = masterParts(master);
  const brand = b.brand;
  const rules = b.rules ?? DEFAULT_BRAND_RULES;
  const L = familyLayout(spec.family, spec);
  const sq = L.square, tl = L.tall;
  const ground = paletteHex(brand, spec.color.ground) ?? brand.colors.background;
  const ground2 = spec.color.gradient_to ? paletteHex(brand, spec.color.gradient_to) : undefined;
  let accent = paletteHex(brand, spec.color.accent) ?? brand.colors.primary;
  if (contrastRatio(accent, ground) < 1.5) accent = [brand.colors.primary, paletteHex(brand, "primary_deep")!, brand.colors.accent, brand.colors.background].find((c) => contrastRatio(c, ground) >= 1.5) ?? accent;
  const groundFill = ground2 ? `linear-gradient(160deg, ${hex6(ground)} 0%, ${hex6(ground2)} 100%)` : hex6(ground);
  const groundBackings = ground2 ? [ground, ground2, mixHex(ground, ground2, 0.5)] : [ground];
  const plateSrc = spec.visual.kind === "master-plate" ? parts.plate?.src?.revisionId : spec.visual.kind === "scene" ? b.plateAssetId : undefined;
  if ((spec.visual.kind === "master-plate" || spec.visual.kind === "scene") && !plateSrc) throw new Error(`${spec.id}: ${spec.visual.kind} has no plate asset`);
  const showProduct = !!parts.product?.src?.revisionId && (spec.visual.kind === "cutout-on-ground" || ((spec.visual.kind === "master-plate" || spec.visual.kind === "scene") && spec.visual.product !== "none")) && !!sq.product;
  const overImagery = textOverImagery(spec.family, spec.visual.kind);
  const panels = b.textPanels === true;
  const fontFamily = brand.fonts.heading || "Inter";
  const bodyFamily = brand.fonts.body || fontFamily;

  const layers: DesignLayerInput[] = [];
  const tallBoxes: Record<string, { box: DesignBox; fontSize?: number }> = {};
  const add = (l: Omit<DesignLayerInput, "box">, slot: string, tallFont?: number) => {
    layers.push({ ...l, box: sq[slot]! } as DesignLayerInput);
    if (tl[slot]) tallBoxes[l.id] = { box: tl[slot]!, ...(tallFont !== undefined ? { fontSize: tallFont } : {}) };
  };
  let zi = 0;
  const enter = (i: number, preset: "fade" | "rise" | "scale-in" | "slide-left" = "rise") => ({ start: 0, end: master.duration, enter: { preset, at: round(0.15 + i * 0.18), dur: 0.6, ease: "out" as const } });
  const still = { start: 0, end: master.duration };

  // Ground (always): the full-frame colour world. Split / proof / note put a panel over it.
  layers.push({ id: "ground", role: "shape", kind: "shape", z: zi++, box: { x: 0, y: 0, w: 100, h: 100 }, style: { background: groundFill }, motion: still });

  // Imagery
  let textBack: string[] = groundBackings;
  if (plateSrc && sq.plate) {
    add({ id: "plate", role: "plate", kind: "image", z: zi++, src: { revisionId: plateSrc }, fit: "cover", motion: { start: 0, end: master.duration, keyframes: [{ t: 0, scale: 1.04 }, { t: master.duration, scale: 1 }] } }, "plate");
  } else if (spec.family === "split" && sq.plate) {
    // Split without a plate: the visual half is the accent colour world.
    add({ id: "plate-fill", role: "shape", kind: "shape", z: zi++, style: { background: hex6(mixHex(accent, ground, 0.15)) }, motion: still }, "plate");
  }

  // Panels / scrims that carry the text
  if (spec.family === "split") {
    add({ id: "panel", role: "shape", kind: "shape", z: zi++, style: { background: groundFill }, motion: still }, "panel");
    textBack = groundBackings;
  } else if (spec.family === "proof-led" || spec.family === "note-card") {
    let cardFill = ground;
    if (spec.family === "note-card") {
      if (plateSrc) cardFill = isDark(ground) ? ground : "#ffffff";
      else if (isDark(ground)) cardFill = mixHex(ground, "#ffffff", 0.1);
      else cardFill = relLuminance(ground) > 0.9 ? mixHex(brand.colors.secondary, "#ffffff", 0.55) : "#ffffff";
    }
    add({ id: "panel", role: "shape", kind: "shape", z: zi++, style: { background: hex6(cardFill), borderRadius: 3, boxShadow: "0 1cqmin 4cqmin #00000026" }, motion: enter(0, "fade") }, "panel");
    textBack = [cardFill];
  } else if (overImagery && plateSrc) {
    const scrimC = hex6(ground);
    const dir = spec.type.placement === "bottom" ? "0deg" : "180deg";
    // A soft scrim in the colour world; when the measured still shows it is not enough, a solid band of the same colour.
    const background = panels ? withAlpha(scrimC, 0.96) : `linear-gradient(${dir}, ${withAlpha(scrimC, 0.92)} 0%, ${withAlpha(scrimC, 0.8)} 55%, ${withAlpha(scrimC, 0)} 100%)`;
    add({ id: panels ? "text-band" : "scrim", role: "shape", kind: "shape", z: zi++, style: { background }, motion: still }, sq.scrim ? "scrim" : "plate");
    if (sq.scrim2) {
      // Second text zone (subhead + CTA at the other end of the frame), scrim running the other way.
      const dir2 = dir === "180deg" ? "0deg" : "180deg";
      const background2 = panels ? withAlpha(scrimC, 0.96) : `linear-gradient(${dir2}, ${withAlpha(scrimC, 0.92)} 0%, ${withAlpha(scrimC, 0.8)} 55%, ${withAlpha(scrimC, 0)} 100%)`;
      add({ id: panels ? "text-band-2" : "scrim-2", role: "shape", kind: "shape", z: zi++, style: { background: background2 }, motion: still }, "scrim2");
    }
    textBack = [ground];
  }
  // A logo that sits straight on a photo gets a small chip in the colour world (so it always reads).
  const scrimUnderLogo = layers.some((l) => l.id === "scrim" || l.id === "text-band") && spec.type.placement !== "bottom";
  const logoOnImagery = !!plateSrc && (spec.family === "proof-led" || spec.family === "note-card" || (overImagery && !scrimUnderLogo));
  const chipFill = hex6(isDark(ground) ? ground : "#ffffff");
  if (logoOnImagery && parts.logo && sq.logo) {
    const chip = (bx: DesignBox, fmt: Fmt): DesignBox => {
      const py = fmt === "tall" ? 0.9 : 1.5;
      return { x: round(bx.x - 1.5), y: round(bx.y - py), w: round(bx.w + 3), h: round(bx.h + 2 * py) };
    };
    sq.logochip = chip(sq.logo, "square");
    if (tl.logo) tl.logochip = chip(tl.logo, "tall");
    add({ id: "logo-chip", role: "shape", kind: "shape", z: zi++, style: { background: chipFill, borderRadius: 2 }, motion: enter(0, "fade") }, "logochip");
  }

  if (showProduct) {
    add({ id: "product", role: "character", kind: "image", z: zi++, src: { revisionId: parts.product!.src!.revisionId! }, fit: "contain", motion: enter(1, "scale-in") }, "product");
  }

  // Logo: the inverse logo on dark backings when the brand has one.
  const logoBack = logoOnImagery ? [chipFill] : spec.family === "note-card" ? groundBackings : textBack;
  if (parts.logo?.src?.revisionId && sq.logo) {
    const dark = logoBack.every(isDark) || contrastRatio(brand.colors.primary, logoBack[0]!) < 2.2;
    const rev = dark && b.logoInverseAssetId ? b.logoInverseAssetId : (b.logoAssetId ?? parts.logo.src.revisionId);
    add({ id: "logo", role: "logo", kind: "image", z: zi++, src: { revisionId: rev }, fit: "contain", style: { objectPosition: spec.family === "minimal-logo" || (spec.type.align === "center" && spec.family === "product-hero") ? "center" : "left center" }, motion: enter(0, "fade") }, "logo");
  }

  // Text
  const align = spec.family === "minimal-logo" || spec.family === "note-card" ? "center" : spec.family === "split" || spec.family === "proof-led" || spec.family === "offer-badge" ? "left" : spec.type.align;
  const textAlign = spec.family === "note-card" ? "left" : align;
  if (spec.family === "note-card" && sq.rule) {
    // A short accent rule above the message (no quotation marks: this is the brand speaking, not a testimonial).
    const rule = contrastRatio(accent, textBack[0]!) >= 1.5 ? accent : brand.colors.primary;
    add({ id: "accent-rule", role: "shape", kind: "shape", z: zi++, style: { background: hex6(rule), borderRadius: 1 }, motion: enter(1, "fade") }, "rule");
  }
  if (parts.headline?.text) {
    const text = lintFix(parts.headline.text, "headline", rules);
    const fsSq = fitHeadline(text, sq.headline!, "square", spec.type.scale);
    const fsTl = fitHeadline(text, tl.headline!, "tall", spec.type.scale);
    const back = textBack;
    const ink = inkFor(brand, back, { large: true, prefer: brand.colors.primary });
    add({ id: "headline", role: "headline", kind: "text", z: zi++, text, style: { fontFamily, fontWeight: 800, fontSize: Math.min(fsSq, 16), lineHeight: 1.06, letterSpacing: -0.02, color: ink.color, textAlign: textAlign, verticalAlign: spec.family === "type-led" && spec.type.placement === "bottom" ? "bottom" : spec.family === "proof-led" ? "top" : "middle" }, motion: enter(2) }, "headline", Math.min(fsTl, 16));
  }
  if (parts.subhead?.text && sq.subhead) {
    const text = lintFix(parts.subhead.text, "subhead", rules);
    const back = textBack;
    const fsSq = fitBody(text, sq.subhead, "square", spec.family === "minimal-logo" ? 3.5 : 3.3, spec.family === "split" ? 5 : 3);
    const fsTl = fitBody(text, tl.subhead!, "tall", 3.1, 3);
    const ink = inkFor(brand, back, { prefer: brand.colors.text });
    add({ id: "subhead", role: "subhead", kind: "text", z: zi++, text, style: { fontFamily: bodyFamily, fontWeight: 500, fontSize: fsSq, lineHeight: 1.25, color: ink.color, textAlign: textAlign, verticalAlign: "top" }, motion: enter(3) }, "subhead", fsTl);
  }
  if (spec.family === "offer-badge" && b.offer && sq.badge) {
    const offer = b.offer.trim();
    const badgeFill = hex6(accent);
    const ink = inkFor(brand, [badgeFill], { large: true });
    const fs = fitWords(offer, (sq.badge.w / 100) * 1080 * 0.68, (sq.badge.h / 100) * 1080 * 0.6);
    add({ id: "badge", role: "badge", kind: "text", z: zi++, text: offer, style: { fontFamily, fontWeight: 800, fontSize: Math.min(fs, 7.5), lineHeight: 1.02, color: ink.color, background: badgeFill, borderRadius: 100, textAlign: "center", verticalAlign: "middle", padding: 4, boxShadow: "0 1cqmin 3cqmin #00000033" }, motion: enter(4, "scale-in") }, "badge", Math.min(fs, 7.5));
  }
  if (parts.cta?.text && sq.cta) {
    const ctaBack = textBack[0]!;
    let fill = accent;
    if (contrastRatio(fill, ctaBack) < 1.5) fill = [brand.colors.primary, paletteHex(brand, "primary_deep")!, "#ffffff", brand.colors.text].find((c) => contrastRatio(c, ctaBack) >= 1.5) ?? fill;
    const ink = inkFor(brand, [fill], { prefer: "#ffffff" });
    add({ id: "cta", role: "cta", kind: "text", z: zi++, text: parts.cta.text, style: { fontFamily, fontWeight: 700, fontSize: 2.7, color: ink.color, background: hex6(fill), borderRadius: 100, textAlign: "center", verticalAlign: "middle", padding: [0.8, 2] }, motion: enter(5, "scale-in") }, "cta", 2.9);
  }

  const fonts = [...new Set([fontFamily, bodyFamily])].map((family) => ({ family, system: true as const }));
  return campaignDesignSchema.parse({
    format: "campaign-design-v1",
    mechanism: `${FAMILY_LABEL[spec.family]}: ${spec.angle}`.slice(0, 200),
    seed: master.seed,
    fps: master.fps,
    duration: master.duration,
    background: { color: hex6(ground) },
    base: { width: 1080, height: 1080 },
    fonts,
    layers,
    audio: [],
    variants: {
      square: { width: 1080, height: 1080 },
      tall: { width: 1080, height: 1920, layers: Object.fromEntries(Object.entries(tallBoxes).map(([id, o]) => [id, { box: o.box, ...(o.fontSize !== undefined ? { fontSize: o.fontSize } : {}) }])) },
    },
  });
}

/** Text the message is made of (for "message preserved" checks): headline, subhead, CTA. */
export function messageOf(design: CampaignDesign): { headline?: string; subhead?: string; cta?: string } {
  const p = masterParts(design);
  return { headline: p.headline?.text, subhead: p.subhead?.text, cta: p.cta?.text };
}

/** Layers of the tall variant that leave the 9:16 safe area (text, logo, CTA, badge only; imagery may bleed). */
export function safeAreaViolations(design: CampaignDesign): string[] {
  const tall = design.variants.tall;
  if (!tall) return [];
  const out: string[] = [];
  for (const l of design.layers) {
    if (!["headline", "subhead", "cta", "logo", "badge"].includes(l.role)) continue;
    const b = { ...l.box, ...(tall.layers[l.id]?.box ?? {}) };
    if (b.x < TALL_SAFE.x0 - 0.01 || b.x + b.w > TALL_SAFE.x1 + 0.01 || b.y < TALL_SAFE.y0 - 0.5 || b.y + b.h > TALL_SAFE.y1 + 0.01) out.push(`${l.id} (${b.x},${b.y},${b.w},${b.h})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cost

export const DIVERSITY_PRICES = { llm_call: 0.02, plate: 0.15, judge_call: 0.01 } as const;

/** Estimate before Apply: one planner call, one plate per scene spec, the judge (once + once after regeneration). */
export function estimateVariantCost(specs: Pick<VariantSpec, "visual">[] | number): { usd: number; image_gens: number; llm_calls: number; judge_calls: number } {
  const scenes = typeof specs === "number" ? Math.min(4, Math.ceil(specs / 2)) : new Set(specs.filter((s) => s.visual.kind === "scene").map((s) => visualKey(s))).size;
  const llm = 1, judge = 2;
  return { usd: round(llm * DIVERSITY_PRICES.llm_call + scenes * DIVERSITY_PRICES.plate + judge * DIVERSITY_PRICES.judge_call), image_gens: scenes, llm_calls: llm, judge_calls: judge };
}

/** Prompt sent to the plate model for a scene spec: the planner's scene plus the brand palette and calm-zone rules. */
/** Aspect of a scene plate, matched to the zone it fills in the square layout (split = a tall half). */
export function plateAspect(spec: Pick<VariantSpec, "family">): "1:1" | "9:16" {
  return spec.family === "split" ? "9:16" : "1:1";
}

const PLATE_FRAMING: Partial<Record<CompositionFamily, string>> = {
  "proof-led": "Frame the subject in the upper half of the image; keep the lower 40% a plain, softly lit surface (copy goes there).",
  split: "Vertical framing with the subject centred, filling the middle of the frame.",
  "product-hero": "Keep the top third plain and calm (copy goes there).",
  "type-led": "Mostly plain and calm, a large quiet area across the middle; the subject small, near one corner.",
  "note-card": "Soft and out of focus at the centre where a card sits; texture only at the edges.",
  "minimal-logo": "Very plain and airy, almost empty, the subject small at the bottom edge.",
  "offer-badge": "Keep the top third plain and calm (copy goes there).",
};

export function scenePlatePrompt(spec: VariantSpec, brand: Brand): string {
  const hues = (["primary", "secondary", "accent", "background"] as PaletteKey[]).map((k) => paletteHex(brand, k)).filter(Boolean).join(", ");
  const product = spec.visual.product === "composite" ? " Leave a clear, empty surface in the middle of the frame where a product will be placed later; do not show the product itself." : "";
  return `${spec.visual.scene_prompt}${product} ${PLATE_FRAMING[spec.family] ?? ""} Photographic advertising background, bright and airy (high-key, never dark or moody), calm and uncluttered, soft natural daylight, shallow depth of field, colour palette in harmony with ${hues}. Keep the areas for copy quiet and plain. No text, no letters, no logos, no watermarks, no UI.`;
}

// ---------------------------------------------------------------------------
// Diversity judge (vision)

export const JUDGE_SYSTEM = "You are a strict paid-social creative reviewer. You return only valid JSON, no prose, no markdown.";

export function judgePrompt(o: { ids: string[]; headline: string; cols: number }): string {
  return `The attached contact sheet shows ${o.ids.length} static ads in reading order (left to right, top to bottom, ${o.cols} per row), labelled ${o.ids.join(", ")}.
They are meant to carry the same message ("${o.headline}") through GENUINELY different creatives, as Meta's Creative Diversity score requires. Same layout with different colours counts as near-duplicate.
For every pair score visual similarity 0–10 (0 = completely different ads, 10 = the same ad; 7+ = a viewer would see the same creative twice).
For every ad: legible (can every word of the headline, subhead and CTA be read on a phone?), on_brand (consistent with the other ads' brand look, no broken or garbled elements), and short issues.
Return ONE JSON object: {"pairs": [{"a": "<id>", "b": "<id>", "similarity": <0-10>}], "ads": [{"id": "<id>", "legible": true|false, "on_brand": true|false, "issues": ["..."]}], "summary": "<one sentence>"}`;
}

export const JudgeReply = z.object({
  pairs: z.array(z.object({ a: z.string(), b: z.string(), similarity: z.coerce.number().min(0).max(10) })).default([]),
  ads: z.array(z.object({ id: z.string(), legible: z.boolean().default(true), on_brand: z.boolean().default(true), issues: z.array(z.string()).default([]) })).default([]),
  summary: z.string().optional(),
});
export type JudgeReply = z.infer<typeof JudgeReply>;

export function parseJudge(text: string): JudgeReply {
  const t = text.replace(/```(?:json)?/gi, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("judge reply holds no JSON object");
  return JudgeReply.parse(JSON.parse(t.slice(a, b + 1)));
}

export const NEAR_DUPLICATE = 7;

/** Batch score 0–100 (100 = every pair completely different) and the near-duplicate ids to regenerate (later one of each pair). */
export function scoreBatch(j: JudgeReply, ids: string[]): { score: number; near_duplicates: string[]; illegible: string[]; mean_similarity: number } {
  const known = new Set(ids);
  const pairs = j.pairs.filter((p) => known.has(p.a) && known.has(p.b) && p.a !== p.b);
  const mean = pairs.length ? pairs.reduce((s, p) => s + p.similarity, 0) / pairs.length : 0;
  const dup = new Set<string>();
  for (const p of pairs) if (p.similarity >= NEAR_DUPLICATE) dup.add(ids.indexOf(p.a) > ids.indexOf(p.b) ? p.a : p.b);
  return { score: Math.round(100 * (1 - mean / 10)), near_duplicates: [...dup], illegible: j.ads.filter((a) => known.has(a.id) && !a.legible).map((a) => a.id), mean_similarity: round(mean) };
}

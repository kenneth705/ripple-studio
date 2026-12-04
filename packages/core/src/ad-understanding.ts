/**
 * Ad understanding (browser-safe, pure; tested): what a source ad is about, read by a vision LLM from everything the
 * project knows — the design doc's text layers by role, the approved copy, the brand and the ad image(s) — so later
 * stages (B-roll, UGC) craft their content from the ad itself instead of a sample brief.
 *
 * The node runner (`node/ad-understanding.ts`) gathers the images, calls `openrouter/router/vision` and caches the
 * result by content hash. The headline and CTA are always the ad's own words: `parseUnderstanding` overwrites
 * whatever the model returns for `must_keep` with the verbatim text from the facts.
 */
import { z } from "zod";
import type { Manifest } from "./schema";

export const UNDERSTANDING_VERSION = "ad-understanding-v1";
export const UNDERSTANDING_ENDPOINT = "openrouter/router/vision";
export const UNDERSTANDING_MODEL = "anthropic/claude-opus-5.5";

const s = (max: number) => z.string().trim().max(max).catch("");
const list = (n: number, max = 200) =>
  z
    .array(z.string().trim().min(1).max(max))
    .max(n)
    .catch([])
    .default([]);

export const AdUnderstanding = z.object({
  /** One sentence: what this ad is about and what it wants the viewer to do. */
  message: s(400),
  product: z
    .object({
      /** Brand + product name as the ad shows it ("fal", "Rippling"). */
      name: s(120),
      /** What kind of thing it is ("generative media API for developers"). */
      category: s(160),
      /** What it does for the buyer, one sentence. */
      what_it_is: s(400),
    })
    .catch({ name: "", category: "", what_it_is: "" }),
  /** The concrete offer, if any ("FREE Earbuds after your first demo"); "" when none. */
  offer: s(200),
  /** What the ad claims, close to its own words. */
  claims: list(8),
  /** Numbers / facts that back the claims, exactly as shown ("4K", "<1s", "600+ models"). */
  proof_points: list(8, 120),
  audience: s(300),
  tone: s(200),
  visual_world: z
    .object({
      /** Places the ad's world lives in (a developer's desk at night, a modern office …). */
      settings: list(6),
      props: list(8),
      people: s(300),
      /** Colour words or hex values that define the ad's look. */
      colors: list(6, 60),
      /** The look in a few words (dark neon tech, warm editorial photography …). */
      style: s(200),
    })
    .catch({ settings: [], props: [], people: "", colors: [], style: "" }),
  /** Text that must stay verbatim in any derived piece (code-enforced from the ad's own layers). */
  must_keep: z
    .object({ headline: s(200), cta: s(80), other: list(6, 120) })
    .catch({ headline: "", cta: "", other: [] }),
  /** What B-roll / video of this ad should show to land the message (the model's suggestion; the user may edit it). */
  broll_direction: s(600),
  /** What a derived piece must not show or invent (competitors, fake UI numbers, claims the ad does not make). */
  avoid: list(6),
});
export type AdUnderstanding = z.infer<typeof AdUnderstanding>;

/** Everything textual the project knows about the ad (the images are attached separately). */
export interface AdFacts {
  project_name: string;
  brand: { name: string; colors: Record<string, string>; tone?: string; website?: string };
  /** Text layers of the design doc, in layer order, by role (headline / subhead / cta / other …). */
  text_layers: { role: string; text: string }[];
  copy: { headline?: string; subhead?: string; body?: string; cta_text?: string; cta_url?: string; offer?: string; disclosure?: string };
  /** Brief fields when the user (or an analyze) set them; a placeholder (= the file name) is dropped. */
  product?: string;
  audience?: string;
  goal?: string;
  approved_claims: string[];
  /** The design's own one-line description, when it has one. */
  mechanism?: string;
}

const clean = (t?: string) => (t ?? "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
const PLACEHOLDER_AUDIENCE = /^general audience$/i;
const PLACEHOLDER_GOAL = /^get viewers to act on the call to action$/i;

/** Gather the textual facts of a project (pure). The design doc's text wins over the brief (it is what the ad shows). */
export function adFacts(m: Pick<Manifest, "name" | "brief" | "brand" | "design">): AdFacts {
  const layers = (m.design?.layers ?? []).filter((l) => l.kind === "text" && l.visible !== false && clean(l.text)).map((l) => ({ role: String(l.role), text: clean(l.text) }));
  const byRole = (role: string) => layers.find((l) => l.role === role)?.text;
  const c = m.brief.approved_copy;
  const product = clean(m.brief.product);
  const looksLikeFile = !product || product === clean(m.name) || /^[a-z0-9]+(?:[-_][a-z0-9]+){2,}$/i.test(product);
  return {
    project_name: m.name,
    brand: { name: m.brand.name, colors: { ...m.brand.colors } as Record<string, string>, tone: m.brand.tone, website: (m.brand as { website?: string }).website },
    text_layers: layers,
    copy: {
      headline: byRole("headline") ?? (clean(c.headline) || undefined),
      subhead: byRole("subhead") ?? (clean(c.subhead) || undefined),
      body: clean(c.body) || undefined,
      cta_text: byRole("cta") ?? (clean(c.cta_text) || undefined),
      cta_url: clean(c.cta_url) || undefined,
      offer: clean(c.offer) || undefined,
      disclosure: clean(c.disclosure) || undefined,
    },
    ...(looksLikeFile ? {} : { product }),
    ...(m.brief.audience && !PLACEHOLDER_AUDIENCE.test(m.brief.audience.trim()) ? { audience: m.brief.audience.trim() } : {}),
    ...(m.brief.goal && !PLACEHOLDER_GOAL.test(m.brief.goal.trim()) ? { goal: m.brief.goal.trim() } : {}),
    approved_claims: m.brief.claims.filter((x) => x.approved).map((x) => x.text),
    ...(m.design?.mechanism ? { mechanism: m.design.mechanism } : {}),
  };
}

export const UNDERSTANDING_SYSTEM =
  "You are a senior creative strategist. You read one finished ad (its image and its exact text) and explain precisely what it sells, to whom, how it looks and what it proves, so a production team can make B-roll and video versions that carry the same message. You describe only what the ad shows or says; you never invent claims, numbers, features or offers. You output strict JSON.";

/** Prompt for the vision LLM; `images` says, in order, what each attached image is. */
export function understandingPrompt(f: AdFacts, images: string[]): string {
  const layers = f.text_layers.length ? f.text_layers.map((l) => `- [${l.role}] "${l.text}"`).join("\n") : "(no editable layers; read the text off the image)";
  const known = [
    f.product && `Product (from the brief): ${f.product}`,
    f.audience && `Audience (from the brief): ${f.audience}`,
    f.goal && `Goal (from the brief): ${f.goal}`,
    f.approved_claims.length && `Approved claims: ${JSON.stringify(f.approved_claims)}`,
    f.mechanism && `Design note: ${f.mechanism}`,
  ].filter(Boolean);
  return `Attached images, in order: ${images.map((d, i) => `image ${i + 1} = ${d}`).join("; ") || "none"}.

Brand on the project: ${f.brand.name}${f.brand.website ? ` (${f.brand.website})` : ""}; colours ${JSON.stringify(f.brand.colors)}${f.brand.tone ? `; tone: ${f.brand.tone}` : ""}.
Note: the project's brand can be a placeholder ("No brand"); trust the ad's own logo and text for the real brand.

Exact text of the ad, by layer role:
${layers}

Approved copy: ${JSON.stringify(f.copy)}
${known.join("\n")}

Explain the ad:
- message: one sentence, what it is about and what it asks the viewer to do.
- product: name (brand + product as the ad shows it, e.g. from the logo), category, what_it_is (what it does for the buyer).
- offer: the concrete offer if one is shown, else "".
- claims: what the ad claims, close to its own words.
- proof_points: numbers or facts it shows as proof, exactly as shown.
- audience: who it is for (infer from product, copy and visual language).
- tone: voice and attitude in a few words.
- visual_world: settings (places this ad's world lives in — including ones a video could plausibly show for this product), props, people (who appears or would appear; "none" if the ad has no people), colors (the defining colours), style (the look in a few words).
- must_keep: headline and cta verbatim, other = any other line that must stay word for word (product names, numbers, URL).
- broll_direction: 2 to 3 sentences on what live-action or product B-roll should show so it lands this message for this audience (concrete scenes, not slogans).
- avoid: things a derived video must not show or invent.

Return ONLY one JSON object:
{"message":"...","product":{"name":"...","category":"...","what_it_is":"..."},"offer":"","claims":["..."],"proof_points":["..."],"audience":"...","tone":"...",
 "visual_world":{"settings":["..."],"props":["..."],"people":"...","colors":["..."],"style":"..."},
 "must_keep":{"headline":"...","cta":"...","other":["..."]},"broll_direction":"...","avoid":["..."]}`;
}

/** First JSON object in a model reply (tolerates code fences / prose). Local copy: schema.ts imports this module. */
function firstJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("reply contains no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * Validate a reply and enforce the verbatim lines: the headline and CTA come from the ad's own text (design layers,
 * then approved copy), never from the model. Throws when the reply is not usable (no message and no product).
 */
export function parseUnderstanding(text: string, f: AdFacts): AdUnderstanding {
  const u = AdUnderstanding.parse(firstJson(text));
  if (!u.message && !u.product.name && !u.product.what_it_is) throw new Error("understanding has no message and no product");
  return enforceVerbatim(u, f);
}

export function enforceVerbatim(u: AdUnderstanding, f: AdFacts): AdUnderstanding {
  const headline = f.copy.headline ?? u.must_keep.headline;
  const cta = f.copy.cta_text ?? u.must_keep.cta;
  return { ...u, must_keep: { ...u.must_keep, headline, cta }, offer: u.offer || f.copy.offer || "" };
}

/** Deterministic understanding from the text alone (mock backend / offline), so the flow works without fal. */
export function fallbackUnderstanding(f: AdFacts): AdUnderstanding {
  const name = f.product ?? f.brand.name;
  const lines = [f.copy.headline, f.copy.subhead].filter(Boolean) as string[];
  return enforceVerbatim(
    AdUnderstanding.parse({
      message: lines.join(" ") || f.project_name,
      product: { name, category: "", what_it_is: f.copy.subhead ?? f.copy.body ?? "" },
      offer: f.copy.offer ?? "",
      claims: [...f.approved_claims, ...(f.copy.subhead ? [f.copy.subhead] : [])].slice(0, 8),
      proof_points: f.text_layers.filter((l) => /\d/.test(l.text) && l.text.length <= 40).map((l) => l.text).slice(0, 8),
      audience: f.audience ?? "",
      tone: f.brand.tone ?? "",
      visual_world: { settings: [], props: [], people: "", colors: Object.values(f.brand.colors).slice(0, 4), style: "" },
      must_keep: { headline: "", cta: "", other: [] },
      broll_direction: "",
      avoid: [],
    }),
    f,
  );
}

/** Plain-language summary for the studio (one short paragraph per aspect). */
export function understandingSummary(u: AdUnderstanding): string {
  const vw = u.visual_world;
  return [
    u.message,
    u.product.name && `Product: ${u.product.name}${u.product.category ? ` (${u.product.category})` : ""}${u.product.what_it_is ? ` — ${u.product.what_it_is}` : ""}`,
    u.offer && `Offer: ${u.offer}`,
    u.proof_points.length && `Proof: ${u.proof_points.join(", ")}`,
    u.audience && `For: ${u.audience}`,
    u.tone && `Tone: ${u.tone}`,
    (vw.settings.length || vw.style) && `Look: ${[vw.style, vw.settings.join("; ")].filter(Boolean).join(" — ")}`,
    u.broll_direction && `B-roll: ${u.broll_direction}`,
  ]
    .filter(Boolean)
    .join("\n");
}

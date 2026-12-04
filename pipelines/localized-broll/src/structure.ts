/**
 * Reference structure (what a reference video does, shot by shot) and the localized plan that follows it.
 *
 * 1. `reference.ts` detects shots locally (time ranges are authoritative: they come from the video, not the LLM).
 * 2. A vision LLM (openrouter/router/vision) reads keyframes per shot and returns `VisionStructure`: shot type,
 *    subject/action, camera move, lighting/mood, setting, on-screen text (content, role, position, timing),
 *    whether the shot shows a place that should change per market, pacing, music/sfx mood, concept.
 *    `mergeStructure` joins it with the detected shots -> `ReferenceStructure` (stored in manifest.analysis.structure).
 * 3. A text LLM writes `StructuredPlan` for the target market; `buildStructuredShots` enforces that it follows the
 *    structure (same shots, same durations, same shot types / camera moves / text beats, localized content).
 */
import { z } from "zod";
import type { DetectedReference } from "./reference";

export const TEXT_POSITIONS = ["top", "upper_left", "center", "lower_left", "bottom"] as const;
export type TextPosition = (typeof TEXT_POSITIONS)[number];
const POSITION_ALIASES: Record<string, TextPosition> = {
  top: "top", top_center: "top", upper_center: "top", upper_left: "upper_left", top_left: "upper_left", upper_right: "top", top_right: "top",
  center: "center", middle: "center", centre: "center", lower_left: "lower_left", bottom_left: "lower_left", lower_right: "bottom",
  bottom_right: "bottom", bottom: "bottom", lower_center: "bottom", bottom_center: "bottom", lower_third: "lower_left",
};
export const normalizePosition = (p: string): TextPosition => POSITION_ALIASES[p.trim().toLowerCase().replace(/[\s-]+/g, "_")] ?? "lower_left";

/**
 * What the shot is in the localized cut:
 * - "location": shows a place, people or setting that should look like the target market -> regenerated there.
 * - "neutral": product / screen recording / close-up with nothing market-specific -> the reference footage is reused.
 * - "card": text or logo on a plain ground -> rebuilt as a title card with localized copy.
 */
export const LocaleRole = z.enum(["location", "neutral", "card"]);
export type LocaleRole = z.infer<typeof LocaleRole>;

const str = (max: number) => z.string().trim().min(1).max(max);
const TextItem = z.object({
  content: str(160),
  role: z.enum(["title", "kicker", "subline", "label", "caption", "cta", "logo"]).catch("caption"),
  position: z.string().trim().min(1).max(40).transform(normalizePosition),
  /** Seconds from the start of the shot. */
  start_s: z.coerce.number().min(0),
  end_s: z.coerce.number().min(0),
});
export type TextItem = z.infer<typeof TextItem>;

export const VisionShot = z.object({
  index: z.coerce.number().int().min(1),
  shot_type: str(60),
  subject_action: str(400),
  camera_move: str(160),
  lighting_mood: str(200),
  setting: str(300),
  locale_role: LocaleRole,
  /** Horizontal centre of interest, 0 (left) .. 1 (right): where a vertical crop should sit. */
  focus_x: z.coerce.number().min(0).max(1).catch(0.5),
  transition_in: z.enum(["cut", "fade", "dissolve"]).catch("cut"),
  on_screen_text: z.array(TextItem).max(6).default([]),
});
export type VisionShot = z.infer<typeof VisionShot>;

export const VisionStructure = z.object({
  concept: str(600),
  subject: str(300),
  setting: str(300),
  pacing: str(300),
  music_mood: str(300),
  sfx_mood: z.string().trim().max(300).default(""),
  text_style: str(300),
  /** What the reference advertises, inferred from what it shows and says (pre-fills an uploaded project's Brief). */
  brief: z
    .object({
      product: z.string().trim().max(300).default(""),
      audience: z.string().trim().max(300).default(""),
      goal: z.string().trim().max(300).default(""),
      headline: z.string().trim().max(120).default(""),
      subhead: z.string().trim().max(200).default(""),
      cta_text: z.string().trim().max(60).default(""),
    })
    .default({ product: "", audience: "", goal: "", headline: "", subhead: "", cta_text: "" }),
  shots: z.array(VisionShot).min(1),
});
export type VisionStructure = z.infer<typeof VisionStructure>;

export const StructureShot = VisionShot.extend({
  id: z.string(),
  start_s: z.number().min(0),
  end_s: z.number().positive(),
  duration_s: z.number().positive(),
});
export type StructureShot = z.infer<typeof StructureShot>;

export const ReferenceStructure = z.object({
  source: z.object({ reference_id: z.string(), sha256: z.string(), duration_s: z.number().positive(), width: z.number(), height: z.number(), fps: z.number(), detect_version: z.string() }),
  concept: z.string(),
  subject: z.string(),
  setting: z.string(),
  pacing: z.string(),
  music_mood: z.string(),
  sfx_mood: z.string(),
  text_style: z.string(),
  brief: z.object({ product: z.string(), audience: z.string(), goal: z.string(), headline: z.string(), subhead: z.string(), cta_text: z.string() }).optional(),
  cuts_s: z.array(z.number()),
  shots: z.array(StructureShot).min(1),
  model: z.object({ endpoint_id: z.string(), model: z.string() }),
});
export type ReferenceStructure = z.infer<typeof ReferenceStructure>;

/** Structure-driven shot ids: shot-1..shot-N (also the template's scene ids). */
export const shotId = (index: number) => `shot-${index}`;

/** Join detected shots (timing) with the vision reply (content). Throws on a shot mismatch (pure; tested). */
export function mergeStructure(det: DetectedReference, vision: VisionStructure, ref: { reference_id: string; endpoint_id: string; model: string }): ReferenceStructure {
  const byIndex = new Map<number, VisionShot>();
  for (const s of vision.shots) {
    if (byIndex.has(s.index)) throw new Error(`vision reply: duplicate shot ${s.index}`);
    byIndex.set(s.index, s);
  }
  const missing = det.shots.filter((d) => !byIndex.has(d.index)).map((d) => d.index);
  if (missing.length) throw new Error(`vision reply: missing shot(s) ${missing.join(", ")} of ${det.shots.length}`);
  const extra = vision.shots.filter((s) => s.index > det.shots.length).map((s) => s.index);
  if (extra.length) throw new Error(`vision reply: unknown shot(s) ${extra.join(", ")} (there are ${det.shots.length})`);
  const shots = det.shots.map((d) => {
    const v = byIndex.get(d.index)!;
    const text = v.on_screen_text
      .map((t) => {
        const start = Math.min(Math.max(0, t.start_s), Math.max(0, d.duration_s - 0.3));
        return { ...t, start_s: round2(start), end_s: round2(Math.min(d.duration_s, Math.max(start + 0.3, t.end_s || d.duration_s))) };
      })
      .sort((a, b) => a.start_s - b.start_s);
    return { ...v, on_screen_text: text, id: shotId(d.index), start_s: d.start_s, end_s: d.end_s, duration_s: d.duration_s };
  });
  return ReferenceStructure.parse({
    source: { reference_id: ref.reference_id, sha256: det.sha256, duration_s: det.probe.duration_s, width: det.probe.width, height: det.probe.height, fps: det.probe.fps, detect_version: det.version },
    concept: vision.concept, subject: vision.subject, setting: vision.setting, pacing: vision.pacing, music_mood: vision.music_mood, sfx_mood: vision.sfx_mood,
    text_style: vision.text_style, brief: vision.brief, cuts_s: det.cuts_s, shots, model: { endpoint_id: ref.endpoint_id, model: ref.model },
  });
}
const round2 = (n: number) => Number(n.toFixed(2));

export const VISION_SYSTEM =
  "You are a senior film editor breaking down a reference ad shot by shot so it can be remade for other markets. You describe only what the frames show. You output strict JSON.";

/** Prompt for the vision LLM; `frames` lists, in image order, which shot and time each attached image shows. */
export function visionPrompt(det: DetectedReference): string {
  const table = det.shots.map((s) => `- shot ${s.index}: ${s.start_s.toFixed(2)}-${s.end_s.toFixed(2)} s (${s.duration_s.toFixed(2)} s)`).join("\n");
  const frames = det.keyframes.map((k, i) => `image ${i + 1} = shot ${k.shot_index} at ${k.t_s.toFixed(2)} s`).join("; ");
  return `This reference video is ${det.probe.duration_s.toFixed(1)} s, ${det.probe.width}x${det.probe.height}. Its cuts were detected automatically; these are the shots (keep exactly these, do not merge or split):
${table}

Attached keyframes, in order: ${frames}.

For EVERY shot describe:
- shot_type: framing + kind, e.g. "extreme wide establishing", "low-angle hero", "macro product detail", "screen recording of software UI", "title card".
- subject_action: what the subject is and does.
- camera_move: e.g. "static", "slow push in", "orbit left", "handheld follow", "crane up"; infer from how the keyframes differ.
- lighting_mood: light and mood in a few words.
- setting: where it takes place.
- locale_role (this decides what gets re-shot for each market, so be strict):
  "location" = ANY shot where a real or rendered environment is visible around the subject: landscape, desert, sky over ground, sea, city, street, building, room, office, vehicle interior, crowd or people. Even an empty desert or a sky behind the subject counts: the market version moves the subject into that market's place.
  "neutral" = ONLY shots with no environment at all: software UI / screen recordings, a product or object on a seamless studio or flat grey/black backdrop, extreme macro details that fill the frame. These are reused as is.
  "card" = mostly text or a logo on a plain ground (rebuilt with localized copy).
- focus_x: horizontal centre of the main subject, 0 = left edge, 1 = right edge.
- transition_in: "cut", "fade" (from black) or "dissolve" into this shot.
- on_screen_text: every burned-in text element, verbatim (keep case and punctuation), with role (title | kicker | subline | label | caption | cta | logo), position (top | upper_left | center | lower_left | bottom), and start_s / end_s in seconds FROM THE START OF THE SHOT (estimate from the keyframes; a title visible in all frames of the shot spans the whole shot). Empty array when there is none.

Then "brief": what the video advertises, inferred from what it shows and says: product (name + what it is), audience (who it is for), goal (what the ad should make them do), headline (the main product title as shown), subhead (its second line), cta_text (a call to action if one is shown, else "").

Then the whole piece: concept (one or two sentences: what the ad is and how it is built), subject (the hero product/thing/person, specific), setting (where the reference is set), pacing (rhythm of the cut), music_mood and sfx_mood (infer from genre and pacing), text_style (how titles look: plate, colour, case, font feel).

Return ONLY one JSON object:
{"concept":"...","subject":"...","setting":"...","pacing":"...","music_mood":"...","sfx_mood":"...","text_style":"...",
 "brief":{"product":"...","audience":"...","goal":"...","headline":"...","subhead":"...","cta_text":""},
 "shots":[{"index":1,"shot_type":"...","subject_action":"...","camera_move":"...","lighting_mood":"...","setting":"...","locale_role":"location","focus_x":0.5,"transition_in":"cut","on_screen_text":[{"content":"...","role":"title","position":"lower_left","start_s":0.5,"end_s":4.0}]}, ...one per shot]}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Localized plan (text LLM)

const PlanText = z.object({
  kicker: z.string().trim().max(60).default(""),
  title: z.string().trim().max(90).default(""),
  sub: z.string().trim().max(140).default(""),
});
export const PlanShot = z.object({
  index: z.coerce.number().int().min(1),
  /** Location shots: edit instruction applied to the reference keyframe (same framing, new market setting). */
  image_prompt: z.string().trim().max(1200).default(""),
  /** Location shots: motion for the image-to-video model, matching the reference camera move. */
  motion_prompt: z.string().trim().max(600).default(""),
  /** Localized on-screen text for shots whose reference has text (location and card shots). */
  text: PlanText.nullable().optional(),
});
export const StructuredPlan = z.object({
  market_notes: z.string().trim().min(5).transform((s) => s.slice(0, 500)),
  music_prompt: z.string().trim().min(10).transform((s) => s.slice(0, 1500)),
  shots: z.array(PlanShot).min(1),
});
export type StructuredPlan = z.infer<typeof StructuredPlan>;

export interface StructuredText {
  kicker: string;
  title: string;
  sub: string;
  cta?: string;
  position: TextPosition;
  in_s: number;
  out_s: number;
}
export const StructuredShot = z.object({
  id: z.string(),
  index: z.number().int().min(1),
  start_s: z.number().min(0),
  duration_s: z.number().positive(),
  source: z.enum(["generate", "reference", "card"]),
  shot_type: z.string(),
  camera_move: z.string(),
  locale_dependent: z.boolean(),
  image_prompt: z.string(),
  motion_prompt: z.string(),
  fit: z.enum(["cover", "contain"]),
  focus: z.number().min(0).max(100),
  transition_in: z.enum(["cut", "fade"]),
  text: z.object({ kicker: z.string(), title: z.string(), sub: z.string(), cta: z.string().default(""), position: z.enum(TEXT_POSITIONS), in_s: z.number(), out_s: z.number() }).nullable(),
  /** Reference text kept verbatim in reused footage (burned in, not overlaid). */
  burned_in_text: z.array(z.string()),
});
export type StructuredShot = z.infer<typeof StructuredShot>;

const SOURCE_FOR: Record<LocaleRole, StructuredShot["source"]> = { location: "generate", neutral: "reference", card: "card" };

/**
 * The approved copy always wins over the reference's own wording (pure; tested):
 * - a beat that shows the reference's product title (its first title) shows the approved headline, and its second line
 *   the approved subhead;
 * - the closing title card shows headline + subhead + the CTA (text and url).
 */
export function applyApprovedCopy(
  text: StructuredText & { cta?: string }, refText: StructuredText | null, structure: ReferenceStructure, copy: ApprovedCopyIn, closingCard: boolean, titleBeat = true,
): StructuredText & { cta: string } {
  const refHead = titleBeat ? norm(copyFromStructure(structure).headline ?? "") : "";
  const out = { ...text, cta: text.cta ?? "" };
  const showsTitle = !!refHead && (norm(refText?.title ?? "") === refHead || norm(text.title) === refHead);
  if ((showsTitle || closingCard) && copy.headline?.trim()) out.title = copy.headline.trim();
  if ((showsTitle || closingCard) && copy.subhead?.trim()) out.sub = copy.subhead.trim();
  if (closingCard && copy.cta_text?.trim()) out.cta = [copy.cta_text.trim(), copy.cta_url?.trim()].filter(Boolean).join(" · ");
  return out;
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Reference text beats of a shot as one kicker / title / sub block + position + timing. */
export function referenceTextBlock(s: StructureShot): StructuredText | null {
  const items = s.on_screen_text.filter((t) => t.role !== "logo");
  if (!items.length) return null;
  const pick = (...roles: TextItem["role"][]) => items.find((t) => roles.includes(t.role))?.content ?? "";
  const title = pick("title") || pick("caption", "cta", "label") || items[0]!.content;
  const kicker = items.find((t) => t.role === "kicker" && t.content !== title)?.content ?? "";
  const sub = items.find((t) => (t.role === "subline" || t.role === "caption") && t.content !== title)?.content ?? "";
  const main = items.find((t) => t.content === title) ?? items[0]!;
  return {
    kicker, title, sub, position: main.position,
    in_s: Math.min(...items.map((t) => t.start_s)),
    out_s: Math.max(...items.map((t) => t.end_s)),
  };
}

/** A reused shot is framed by `contain` when cropping it to the target aspect would cut off a screen / text. */
/**
 * Crop focus (0-100) for reused footage: the subject's centre, pulled left when the shot carries burned-in text on the
 * left (labels, title plates) so a vertical crop keeps them readable instead of cutting them in half (pure; tested).
 */
export const referenceFocus = (s: StructureShot, fit: "cover" | "contain" = "cover") => {
  const f = Math.round(s.focus_x * 100);
  if (!s.on_screen_text.some((t) => t.position === "upper_left" || t.position === "lower_left")) return f;
  // Visible share of a 16:9 frame's width in a 9:16 canvas: cover ~0.32, band framing ~0.51. Move the crop as far left as
  // the subject allows (its centre stays inside the frame with a margin).
  const w = fit === "contain" ? 0.51 : 0.32;
  const start = Math.max(0, s.focus_x - 0.6 * w);
  return Math.min(f, Math.round((100 * start) / (1 - w)));
};

/** Reused screen / UI footage keeps more of its width in a vertical cut (band framing) instead of a hard centre crop. */
const needsContain = (s: StructureShot) => /screen|\bui\b|interface|recording|software|desktop|dashboard|chart|diagram/i.test(s.shot_type);

/**
 * Merge the plan into the structure: shots, durations, shot types, camera moves and text beats (position, timing)
 * always come from the structure; the plan only supplies localized prompts and copy. Throws with a precise message
 * when the plan does not follow the structure (pure; tested).
 */
export interface ApprovedCopyIn {
  headline?: string;
  subhead?: string;
  cta_text?: string;
  cta_url?: string;
}

export function buildStructuredShots(
  structure: ReferenceStructure, plan: StructuredPlan,
  /** titleBeat false: only the closing card gets the approved copy (a plan's own beats are not a reference's product title). */
  opts: { targetPortrait?: boolean; reuseFootage?: boolean; copy?: ApprovedCopyIn; titleBeat?: boolean } = {},
): StructuredShot[] {
  const byIndex = new Map<number, StructuredPlan["shots"][number]>();
  for (const p of plan.shots) {
    if (byIndex.has(p.index)) throw new Error(`plan: duplicate shot ${p.index}`);
    byIndex.set(p.index, p);
  }
  const extra = plan.shots.filter((p) => p.index < 1 || p.index > structure.shots.length).map((p) => p.index);
  if (extra.length) throw new Error(`plan: unknown shot(s) ${extra.join(", ")} (the reference has ${structure.shots.length})`);
  const refPortrait = structure.source.height > structure.source.width;
  const reuse = opts.reuseFootage !== false;
  const lastCard = structure.shots.map((s) => s.locale_role).lastIndexOf("card");
  return structure.shots.map((s, i) => {
    const source = s.locale_role === "neutral" && !reuse ? "generate" : SOURCE_FOR[s.locale_role];
    const p = byIndex.get(i + 1);
    if (!p) throw new Error(`plan: missing shot ${i + 1} (${s.shot_type})`);
    if (source === "generate") {
      if (p.image_prompt.length < 30) throw new Error(`plan: shot ${i + 1} (${s.locale_role}) needs an image_prompt`);
      if (p.motion_prompt.length < 10) throw new Error(`plan: shot ${i + 1} (${s.locale_role}) needs a motion_prompt`);
    }
    const refText = referenceTextBlock(s);
    let text: (StructuredText & { cta?: string }) | null = null;
    if (source !== "reference" && refText) {
      const t = p.text;
      if (!t || !(t.title || t.kicker || t.sub)) throw new Error(`plan: shot ${i + 1} has on-screen text in the reference ("${refText.title}") but no localized text`);
      text = {
        kicker: refText.kicker ? t.kicker : "", title: t.title || t.kicker || t.sub, sub: refText.sub ? t.sub : "",
        position: refText.position, in_s: refText.in_s, out_s: Math.min(s.duration_s, refText.out_s),
      };
    }
    if (source === "card" && !text) text = { kicker: "", title: p.text?.title || structure.subject.slice(0, 60), sub: p.text?.sub ?? "", position: "center", in_s: 0.2, out_s: s.duration_s };
    if (text && opts.copy) text = applyApprovedCopy(text, refText, structure, opts.copy, i === lastCard, opts.titleBeat !== false);
    const cropLoses = !refPortrait && opts.targetPortrait !== false;
    const fit: "cover" | "contain" = source === "reference" && cropLoses && needsContain(s) ? "contain" : "cover";
    return StructuredShot.parse({
      id: s.id, index: i + 1, start_s: s.start_s, duration_s: s.duration_s, source, shot_type: s.shot_type, camera_move: s.camera_move,
      locale_dependent: source !== "reference",
      image_prompt: source === "generate" ? p.image_prompt : "", motion_prompt: source === "generate" ? p.motion_prompt : "",
      fit,
      focus: source === "reference" ? referenceFocus(s, fit) : 50,
      transition_in: s.transition_in === "cut" ? "cut" : "fade",
      text,
      burned_in_text: source === "reference" ? s.on_screen_text.map((t) => t.content) : [],
    });
  });
}

export interface PlanPromptInput {
  goal?: string;
  copy?: ApprovedCopyIn & { body?: string };
  /** false: neutral (product / UI) shots are re-shot too instead of reusing the reference footage. */
  reuseFootage?: boolean;
  market: string;
  city: string;
  country?: string;
  language?: string;
  setting_hints?: string;
  product: string;
  audience: string;
  approved_claims: string[];
  localized_copy: Record<string, string>;
}

/** Prompt for the localized plan: the structure is the brief; content moves to the market (pure; tested). */
export function structuredPlanPrompt(structure: ReferenceStructure, i: PlanPromptInput): { system: string; prompt: string } {
  const reuse = i.reuseFootage !== false;
  const copy = i.copy ?? {};
  const shots = structure.shots
    .map((s) => {
      const text = s.on_screen_text.length ? ` | on-screen text: ${s.on_screen_text.map((t) => `"${t.content}" (${t.role}, ${t.position}, ${t.start_s}-${t.end_s} s)`).join("; ")}` : "";
      return `- shot ${s.id.replace("shot-", "")} [${s.locale_role}] ${s.duration_s.toFixed(2)} s | ${s.shot_type} | ${s.subject_action} | camera: ${s.camera_move} | light: ${s.lighting_mood} | setting: ${s.setting}${text}`;
    })
    .join("\n");
  const where = [i.city, i.country].filter(Boolean).join(", ");
  return {
    system: "You are a senior commercial director and localisation copywriter. You remake a proven reference ad for a new market without changing its structure. You output strict JSON.",
    prompt: `Reference concept: ${structure.concept}
Hero subject: ${structure.subject}
Reference setting: ${structure.setting}
Pacing: ${structure.pacing}
Title style: ${structure.text_style}
Product / brief: ${i.product}
Audience: ${i.audience}${i.goal ? `\nGoal: ${i.goal}` : ""}
Approved copy (the user's words; use verbatim where the reference shows the product title or a closing line): ${JSON.stringify({ headline: copy.headline, subhead: copy.subhead, body: copy.body, cta_text: copy.cta_text, cta_url: copy.cta_url })}
Target market: ${i.market} (${where})${i.language ? `\nOn-screen language: ${i.language}` : ""}${i.setting_hints?.trim() ? `\nSetting hints for ${i.city} (illustrative): ${i.setting_hints.trim()}` : ""}
Market copy from the market preset (use a line only if it fits this reference's subject; otherwise ignore it): ${JSON.stringify(i.localized_copy)}
Approved claims you may echo (only if they are about this subject): ${JSON.stringify(i.approved_claims)}

The reference, shot by shot (keep every shot, its order, duration, framing, camera move and text beats):
${shots}

Write the ${i.city} version:
- [location] shots: the hero subject and action stay; the place, landscape, architecture, people and light become unmistakably ${where}. image_prompt is an EDIT INSTRUCTION for an image model that receives the reference frame of that shot: keep the same framing, camera angle, lens and subject placement; replace the setting with a specific ${i.city} setting (name the kind of place, not a replica of a landmark); keep the hero subject identical; the result is a clean frame with no text, titles or graphics overlays (never ask to remove watermarks or logos). 40 to 90 words. motion_prompt: the same camera move and subject action as the reference, for an image-to-video model lasting the shot's duration, 15 to 40 words, no cuts, no text.
${reuse ? "- [neutral] shots are reused from the reference as they are: give empty prompts and null text." : "- [neutral] shots are re-shot too: image_prompt is an edit instruction that keeps the subject, framing and backdrop of the reference frame but restages it cleanly for the brief (no text); motion_prompt as above; text as for location shots."}
- [card] shots: text only.
- text: for every ${reuse ? "[location] or [card]" : "[location], [neutral] or [card]"} shot that has on-screen text in the reference, write the localized version with the same role and length (kicker / title / sub; leave a field "" when the reference has no such element). Where the reference names its product, use the approved headline; keep model names and numbers exactly. Adapt wording to ${i.city} only where it is natural (e.g. a location line); otherwise keep the reference wording${i.language ? `, translated to ${i.language}` : ""}. Never invent claims, statistics or features.
- music_prompt: an instrumental music brief matching the reference's music mood (${structure.music_mood}) and pacing, with a ${i.city} flavour only if it fits; no vocals.

Return ONLY one JSON object:
{"market_notes":"one sentence on how ${i.city} shows up",
 "music_prompt":"...",
 "shots":[{"index":1,"image_prompt":"...","motion_prompt":"...","text":{"kicker":"","title":"...","sub":""}}, ...one per shot, in order]}`,
  };
}

/** Approved copy read from the reference's text beats (copy_from_source): the first title and its second line. */
export function copyFromStructure(structure: ReferenceStructure): { headline?: string; subhead?: string; product: string } {
  const blocks = structure.shots.map(referenceTextBlock).filter((b): b is StructuredText => !!b);
  const head = blocks.find((b) => b.title);
  return { headline: head?.title, subhead: head?.sub || undefined, product: structure.subject };
}

/** Brief fields a reference can pre-fill (`params.brief_from_source` lists the ones still to fill). */
export const SOURCE_FILL_FIELDS = ["product", "audience", "goal", "approved_copy.headline", "approved_copy.subhead", "approved_copy.cta_text"] as const;

/** Brief values read off the reference: the vision model's inferred brief, falling back to the titles (pure; tested). */
export function briefFromStructure(structure: ReferenceStructure): Record<(typeof SOURCE_FILL_FIELDS)[number], string> {
  const t = copyFromStructure(structure);
  const b = structure.brief;
  return {
    product: b?.product || structure.subject,
    audience: b?.audience || "",
    goal: b?.goal || "",
    "approved_copy.headline": b?.headline || t.headline || "",
    "approved_copy.subhead": b?.subhead || t.subhead || "",
    "approved_copy.cta_text": b?.cta_text || "",
  };
}

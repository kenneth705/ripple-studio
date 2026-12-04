/**
 * B-roll plan grounded in the source ad (params.ad_understanding; pure, tested).
 *
 * The lifecycle "Make B-roll" passes what the ad is about (product, claims, proof, audience, tone, visual world, the
 * verbatim headline / CTA). A text LLM writes the B-roll from that, in one of two shapes:
 *
 * - "plan"   (no sample video): the LLM also decides the cut — N shots with durations, shot types, camera moves,
 *            scene prompts, on-screen text beats — and `structureFromPlan` turns it into a `ReferenceStructure` so the
 *            rest of the structured pipeline (per-project N-shot template, cards, music) runs unchanged.
 * - "sample" (a previous video picked as the structure sample): the sample's detected shots / timing / framing / text
 *            beats are kept (vision structure, cached); the LLM fills every shot with THIS ad's world. Nothing of the
 *            sample's footage or subject is reused: every footage shot is generated text-to-image → image-to-video.
 *
 * Either way the closing card shows the ad's own headline / subhead / CTA (code-enforced in buildStructuredShots).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AdUnderstanding } from "@ripple/core/ad-understanding";
import { ReferenceStructure, StructuredPlan, TEXT_POSITIONS, normalizePosition, type ApprovedCopyIn, type StructureShot } from "./structure";

export const PLAN_VERSION = "broll-plan-v1";

const txt = (max: number) => z.string().trim().max(max).catch("");
const PlanText = z.object({ kicker: txt(60).default(""), title: txt(90).default(""), sub: txt(140).default("") });

export const BrollPlanShot = z.object({
  index: z.coerce.number().int().min(1),
  /** Plan mode: the shot's length. Sample mode: ignored (the sample's timing wins). */
  duration_s: z.coerce.number().min(1).max(10).catch(3),
  /** scene = the ad's world (people, places); product = product / object / screen close-up; card = text on a brand ground. */
  role: z.enum(["scene", "product", "card"]).catch("scene"),
  shot_type: txt(80),
  camera_move: txt(120),
  subject_action: txt(300),
  setting: txt(200),
  /** Text-to-image prompt for the first frame (framing, subject, setting, light, lens). "" for cards. */
  image_prompt: z.string().trim().max(1200).default(""),
  /** Image-to-video prompt: camera move + action over the shot's length. "" for cards. */
  motion_prompt: z.string().trim().max(600).default(""),
  text: PlanText.nullable().optional(),
  position: z.string().trim().max(40).transform(normalizePosition).catch("lower_left").optional(),
});
export type BrollPlanShot = z.infer<typeof BrollPlanShot>;

export const BrollPlan = z.object({
  /** One or two sentences: how this B-roll tells the ad's message. */
  concept: z.string().trim().min(10).max(600),
  market_notes: z.string().trim().min(3).transform((s) => s.slice(0, 500)),
  music_prompt: z.string().trim().min(10).transform((s) => s.slice(0, 1500)),
  /** Optional spoken line (VO) carrying the message; stored for the user, not voiced by this template. */
  script: txt(600).default(""),
  shots: z.array(BrollPlanShot).min(2).max(16),
});
export type BrollPlan = z.infer<typeof BrollPlan>;

export interface BrollPlanInput {
  understanding: AdUnderstanding;
  copy: ApprovedCopyIn & { body?: string };
  market: string;
  city: string;
  country?: string;
  language?: string;
  setting_hints?: string;
  /** Primary aspect of the project ("9:16" …): the frames are composed for it. */
  aspect: string;
  /** Sample mode: the picked video's structure (the plan follows its shots exactly). */
  structure?: ReferenceStructure;
  /** Plan mode: total length to aim for (default 20 s). */
  target_s?: number;
  /** The master ad's own product picture is handed to the image model for role "product" shots. */
  product_image?: boolean;
}

/** Extra rule when the real product picture is available (absent otherwise, so older plans keep their cache key). */
const productRule = (i: BrollPlanInput, plan: boolean) =>
  i.product_image
    ? `\n- The real product picture from the source ad is given to the image model for every role "product" shot: ${plan ? "include at least one product shot (two at most), and " : 'use role "product" for the footage shot(s) that best show a product or object, and '}write its image_prompt as the framing, setting, light and action around the product, naming the product briefly (its look comes from the picture).`
    : "";

const RULES = `Rules:
- Return ONLY one JSON object, no prose, no markdown.
- image_prompt: a single photoreal still for a text-to-image model, composed for the given aspect: framing and lens, subject, action, setting, light, colour, mood. 40 to 90 words. It must show THIS ad's product world (its audience, its settings, its props, its colours) — never a generic stock scene.
- motion_prompt: what moves over the shot (camera move + subject action) for an image-to-video model; 15 to 40 words; no cuts.
- Never put text, logos, brand names, watermarks or legible screens / UI numbers in image or motion prompts (on-screen text is added by the template). Screens may glow with abstract, unreadable content.
- On-screen text (text.kicker / title / sub): short, sentence case, built ONLY from the ad's own message, claims and proof points. Never invent numbers, awards, customers, features or offers. Keep product names and numbers exactly as the ad writes them.
- The market changes places, people and light where the ad's world has them; product and screen shots stay neutral.`;

function adBlock(i: BrollPlanInput): string {
  const u = i.understanding;
  const where = [i.city, i.country].filter(Boolean).join(", ");
  return `THE SOURCE AD (what the B-roll must carry):
Message: ${u.message}
Product: ${u.product.name}${u.product.category ? ` — ${u.product.category}` : ""}${u.product.what_it_is ? `. ${u.product.what_it_is}` : ""}
Offer: ${u.offer || "none"}
Claims: ${JSON.stringify(u.claims)}
Proof points (exact): ${JSON.stringify(u.proof_points)}
Audience: ${u.audience}
Tone: ${u.tone}
Visual world: settings ${JSON.stringify(u.visual_world.settings)}; props ${JSON.stringify(u.visual_world.props)}; people: ${u.visual_world.people || "unspecified"}; colours ${JSON.stringify(u.visual_world.colors)}; look: ${u.visual_world.style}
Direction for B-roll: ${u.broll_direction || "(none given)"}
Avoid: ${JSON.stringify(u.avoid)}
Verbatim lines: headline "${i.copy.headline ?? u.must_keep.headline}", CTA "${i.copy.cta_text ?? u.must_keep.cta}"${u.must_keep.other.length ? `, also ${JSON.stringify(u.must_keep.other)}` : ""}
Approved copy: ${JSON.stringify({ headline: i.copy.headline, subhead: i.copy.subhead, body: i.copy.body, cta_text: i.copy.cta_text, cta_url: i.copy.cta_url })}

MARKET: ${i.market} (${where})${i.language ? `; on-screen language ${i.language}` : ""}${i.setting_hints?.trim() ? `; setting hints: ${i.setting_hints.trim()}` : ""}
ASPECT: ${i.aspect}`;
}

/** Prompt for the grounded B-roll plan (pure; tested). */
export function brollPlanPrompt(i: BrollPlanInput): { system: string; prompt: string } {
  const system =
    "You are a senior commercial director and copywriter. You turn one finished static ad into a short B-roll film that carries exactly the same message, for the same audience, in the same visual world. You output strict JSON.";
  if (i.structure) {
    const st = i.structure;
    const shots = st.shots
      .map((s) => {
        const text = s.on_screen_text.length ? ` | text beats: ${s.on_screen_text.map((t) => `${t.role} "${t.content}" (${t.position})`).join("; ")}` : "";
        return `- shot ${s.index} [${s.locale_role === "card" ? "card" : "footage"}] ${s.duration_s.toFixed(2)} s | ${s.shot_type} | camera: ${s.camera_move} | light: ${s.lighting_mood}${text}`;
      })
      .join("\n");
    return {
      system,
      prompt: `${adBlock(i)}

THE SAMPLE VIDEO (a previous video picked as the structure sample; it advertises something else — "${st.subject}"):
Concept: ${st.concept}
Pacing: ${st.pacing}
Title style: ${st.text_style}
Shots (keep every shot, its order, duration, framing / shot type, camera move and text beats; replace ALL content):
${shots}

Write the B-roll for the source ad on the sample's structure:
- For every [footage] shot: the same shot type, framing and camera move as the sample, but the subject, setting, props and people come from the SOURCE AD's world (never the sample's product or subject). role = "scene" for people / places, "product" for product, object or screen close-ups. image_prompt and motion_prompt as in the rules.
- For every shot that has text beats in the sample (footage or card): text in the same roles and length (kicker / title / sub; "" where the sample has no such element), saying the source ad's message beat by beat. The last card closes with the headline and the CTA.
- [card] shots: text only, empty prompts, role "card".${productRule(i, false)}
- music_prompt: instrumental brief matching the sample's pacing (${st.music_mood}) and the source ad's tone; no vocals.
- script: one optional spoken line carrying the message (or "").

${RULES}
Return ONLY:
{"concept":"...","market_notes":"one sentence on how ${i.city} shows up (or why it does not)","music_prompt":"...","script":"...",
 "shots":[{"index":1,"role":"scene","shot_type":"...","camera_move":"...","subject_action":"...","setting":"...","image_prompt":"...","motion_prompt":"...","text":{"kicker":"","title":"...","sub":""}}, ...exactly ${st.shots.length} shots, in order]}`,
    };
  }
  const target = i.target_s ?? 20;
  return {
    system,
    prompt: `${adBlock(i)}

Design the B-roll cut yourself (no sample video): about ${target} s in total (between ${Math.round(target * 0.75)} and ${Math.round(target * 1.4)} s), 5 to 8 shots, each 2 to 5 s.
- Open on the ad's world (its audience in a setting from the visual world, localised to ${i.city} where people and places appear), build to the proof points, show the product or its effect, and end on ONE card (role "card", 3 to 4 s) with the headline and the CTA.
- Every footage shot: role ("scene" for people / places, "product" for product, object or screen close-ups), shot_type, camera_move, subject_action, setting, image_prompt, motion_prompt, and text (a short on-screen beat: kicker / title / sub, or null for no text). Give each shot with text a position: top | upper_left | center | lower_left | bottom.
- Use the proof points as on-screen beats where they fit (exact wording). At least half the footage shots carry no text, so the film breathes.${productRule(i, true)}
- music_prompt: instrumental brief matching the ad's tone and the cut's pacing; no vocals.
- script: one optional spoken line carrying the message (or "").

${RULES}
Return ONLY:
{"concept":"...","market_notes":"one sentence on how ${i.city} shows up","music_prompt":"...","script":"...",
 "shots":[{"index":1,"duration_s":3,"role":"scene","shot_type":"...","camera_move":"...","subject_action":"...","setting":"...","image_prompt":"...","motion_prompt":"...","text":null,"position":"lower_left"}, ...,
          {"index":N,"duration_s":3.5,"role":"card","shot_type":"end card","camera_move":"static","subject_action":"headline and CTA","setting":"brand ground","image_prompt":"","motion_prompt":"","text":{"kicker":"","title":"<headline>","sub":"<subhead>"},"position":"center"}]}`,
  };
}

/**
 * Validate a plan against the mode (pure; tested): shot indices 1..N in order; footage shots need prompts; sample mode
 * needs exactly the sample's shot count; plan mode ends on a card (one is appended when the model forgot).
 */
export function checkPlan(raw: unknown, o: { structure?: ReferenceStructure; copy?: ApprovedCopyIn } = {}): BrollPlan {
  const plan = BrollPlan.parse(raw);
  const shots = [...plan.shots].sort((a, b) => a.index - b.index).map((s, i) => ({ ...s, index: i + 1 }));
  if (o.structure && shots.length !== o.structure.shots.length) throw new Error(`plan has ${shots.length} shots; the sample has ${o.structure.shots.length}: return exactly one per sample shot`);
  const isCard = (s: BrollPlanShot, i: number) => (o.structure ? o.structure.shots[i]!.locale_role === "card" : s.role === "card");
  shots.forEach((s, i) => {
    if (isCard(s, i)) return;
    if (s.image_prompt.length < 30) throw new Error(`plan: shot ${i + 1} needs an image_prompt (40-90 words)`);
    if (s.motion_prompt.length < 10) throw new Error(`plan: shot ${i + 1} needs a motion_prompt`);
  });
  if (!o.structure && shots[shots.length - 1]!.role !== "card") {
    shots.push({
      index: shots.length + 1, duration_s: 3.5, role: "card", shot_type: "end card", camera_move: "static", subject_action: "headline and CTA", setting: "brand ground",
      image_prompt: "", motion_prompt: "", text: { kicker: "", title: o.copy?.headline ?? "", sub: o.copy?.subhead ?? "" }, position: "center",
    });
  }
  return { ...plan, shots };
}

const ASPECT_PX: Record<string, [number, number]> = { "9:16": [1080, 1920], "4:5": [1080, 1350], "1:1": [1080, 1080], "16:9": [1920, 1080] };
const r2 = (n: number) => Number(n.toFixed(2));
const or = (s: string, d: string) => (s.trim() ? s.trim() : d);

/** Plan mode: the plan IS the structure (pure; tested). Durations are clamped to 1.5-6 s (cards ≥ 2.5 s). */
export function structureFromPlan(plan: BrollPlan, o: { aspect: string; model: { endpoint_id: string; model: string } }): ReferenceStructure {
  let t = 0;
  const shots: StructureShot[] = plan.shots.map((s, i) => {
    const card = s.role === "card";
    const d = r2(Math.min(6, Math.max(card ? 2.5 : 1.5, s.duration_s)));
    const start = r2(t);
    t += d;
    const text = s.text && (s.text.title || s.text.kicker || s.text.sub) ? s.text : null;
    const pos = (s.position ?? (card ? "center" : "lower_left")) as (typeof TEXT_POSITIONS)[number];
    const items = text
      ? ([
          text.kicker && { content: text.kicker, role: "kicker" as const },
          (text.title || text.kicker || text.sub) && { content: text.title || text.sub || text.kicker, role: "title" as const },
          text.sub && text.title && { content: text.sub, role: "subline" as const },
        ].filter(Boolean) as { content: string; role: "kicker" | "title" | "subline" }[]).map((x) => ({ ...x, position: pos, start_s: r2(Math.min(0.3, d / 4)), end_s: r2(d) }))
      : [];
    return {
      index: i + 1, id: `shot-${i + 1}`, start_s: start, end_s: r2(start + d), duration_s: d,
      shot_type: or(s.shot_type, card ? "title card" : "b-roll"), subject_action: or(s.subject_action, card ? "text on a brand ground" : "as described"),
      camera_move: or(s.camera_move, "static"), lighting_mood: "as described in the prompt", setting: or(s.setting, card ? "brand ground" : "as described"),
      locale_role: card ? "card" : "location", focus_x: 0.5, transition_in: i === 0 ? "fade" : "cut", on_screen_text: items,
    };
  });
  const [width, height] = ASPECT_PX[o.aspect] ?? ASPECT_PX["9:16"]!;
  const sha = createHash("sha256").update(JSON.stringify({ v: PLAN_VERSION, plan })).digest("hex");
  return ReferenceStructure.parse({
    source: { reference_id: "plan", sha256: sha, duration_s: r2(t), width, height, fps: 30, detect_version: PLAN_VERSION },
    concept: plan.concept, subject: plan.shots.find((s) => s.role === "product")?.subject_action ?? plan.concept.slice(0, 200), setting: plan.market_notes,
    pacing: `${plan.shots.length} shots over ${r2(t)} s`, music_mood: plan.music_prompt.slice(0, 280), sfx_mood: "", text_style: "brand titles",
    cuts_s: shots.slice(1).map((s) => s.start_s), shots, model: o.model,
  });
}

/**
 * Sample mode: an ad ends on its headline + CTA. A sample whose last shot is not a title card gets one appended
 * (3.5 s), so the closing card always carries the source ad's own lines (pure; tested).
 */
export function withEndCard(st: ReferenceStructure, seconds = 3.5): ReferenceStructure {
  if (st.shots[st.shots.length - 1]!.locale_role === "card") return st;
  const start = st.source.duration_s;
  const index = st.shots.length + 1;
  const card: StructureShot = {
    index, id: `shot-${index}`, start_s: start, end_s: r2(start + seconds), duration_s: seconds, shot_type: "end card", subject_action: "headline and call to action",
    camera_move: "static", lighting_mood: "brand ground", setting: "brand ground", locale_role: "card", focus_x: 0.5, transition_in: "fade",
    on_screen_text: [{ content: "headline", role: "title", position: "center", start_s: 0.2, end_s: seconds }, { content: "call to action", role: "cta", position: "center", start_s: 0.6, end_s: seconds }],
  };
  return { ...st, source: { ...st.source, duration_s: r2(start + seconds) }, cuts_s: [...st.cuts_s, start], shots: [...st.shots, card] };
}

/** The plan in the shape buildStructuredShots merges (pure). */
export function toStructuredPlan(plan: BrollPlan): StructuredPlan {
  return {
    market_notes: plan.market_notes,
    music_prompt: plan.music_prompt,
    shots: plan.shots.map((s) => ({ index: s.index, image_prompt: s.role === "card" ? "" : s.image_prompt, motion_prompt: s.role === "card" ? "" : s.motion_prompt, text: s.text ?? null })),
  };
}

/** Style tail for text-to-image frames of a grounded plan (no house style: the ad's own look is in each prompt). */
export const PLAN_IMAGE_TAIL = "Photorealistic cinematic film still, natural light, shallow depth of field. No text, no captions, no logos, no watermark, no legible signage or screen text.";

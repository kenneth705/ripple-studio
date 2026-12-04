/**
 * Shot skeleton + zod schemas for the analyze stage.
 *
 * The skeleton (which shots exist, which depend on the market) is fixed in code so that
 * invalidation is predictable; the LLM only fills prompts and caption copy. Modelled on
 * "Your World on Command": establishing city, commute, worker at window, typing/face/eye
 * close-ups, screen glow, closing skyline.
 */
import { z } from "zod";

export interface SkeletonShot {
  id: string;
  kind: string;
  /** true: the footage shows the target market (depends on params.market). */
  locale_dependent: boolean;
  brief: string;
}

export const SKELETON: SkeletonShot[] = [
  { id: "s1", kind: "establishing_city", locale_dependent: true, brief: "Wide aerial or window-framed establishing shot of the city skyline in soft morning light." },
  { id: "s2", kind: "commute", locale_dependent: true, brief: "Street-level commute moment that feels unmistakably like the city (transit, crowds, street furniture), no readable text." },
  { id: "s3", kind: "office_wide", locale_dependent: true, brief: "A professional working at a desk by a large window, the city skyline of the market behind them." },
  { id: "s4", kind: "typing_closeup", locale_dependent: false, brief: "Extreme close-up of hands typing on a keyboard, shallow depth of field." },
  { id: "s5", kind: "face_closeup", locale_dependent: false, brief: "Close-up of a focused professional's face lit by screen glow." },
  { id: "s6", kind: "eye_closeup", locale_dependent: false, brief: "Macro close-up of an eye with a soft reflection of a screen." },
  { id: "s7", kind: "screen_glow", locale_dependent: false, brief: "Over-the-shoulder view of a monitor with an abstract soft-focus interface glow (no legible UI text)." },
  { id: "s8", kind: "closing_skyline", locale_dependent: true, brief: "Closing skyline at golden hour or dusk, slow push-in, hopeful mood." },
];

/**
 * The real template (packages/compositions/templates/localized-broll) has 5 media slots:
 * s1 establishing aerial (location chip) · s2 desk (AI prompt bar) · s3 detail (onboarding checklist) ·
 * s4 team/street (chart card) · s5 skyline reprise (headline). Skeleton shots in slot order:
 * 3 market shots (city, street, skyline) and 2 market-independent close-ups (face by screen glow, typing hands).
 * The LLM plans still cover all 8 skeleton ids, so plans and footage are shared with the 6..8 shot cuts.
 */
export const TEMPLATE_SLOT_SHOTS = ["s1", "s5", "s4", "s2", "s8"] as const;

/** 5 = the real template's slot order (above); 6 to 8: 8 = all, 7 drops the eye close-up (s6), 6 also drops the commute (s2). */
export function pickSkeleton(sceneCount: number): SkeletonShot[] {
  if (sceneCount === 5) return TEMPLATE_SLOT_SHOTS.map((id) => SKELETON.find((s) => s.id === id)!);
  if (!Number.isInteger(sceneCount) || sceneCount < 6 || sceneCount > 8) throw new Error(`scene_count must be 5..8 for localized-broll (got ${sceneCount})`);
  const drop = sceneCount === 8 ? [] : sceneCount === 7 ? ["s6"] : ["s6", "s2"];
  return SKELETON.filter((s) => !drop.includes(s.id));
}

const prompt = (min: number) => z.string().trim().min(min).max(900);
const caption = z.string().trim().min(2).max(70);

const ShotPrompts = z.object({ id: z.string(), image_prompt: prompt(40), motion_prompt: prompt(20) });

export const UiOverlay = z.object({
  title: z.string().trim().min(2).max(60),
  subtitle: z.string().trim().min(2).max(60),
  items: z.array(z.string().trim().min(2).max(48)).length(4),
  done: z.string().trim().min(2).max(40),
});
export type UiOverlay = z.infer<typeof UiOverlay>;

export const GenericPlan = z.object({ shots: z.array(ShotPrompts).min(1), ui_overlay: UiOverlay });
export type GenericPlan = z.infer<typeof GenericPlan>;

export const LocalPlan = z.object({
  city_notes: z.string().trim().min(5).max(400),
  shots: z.array(ShotPrompts).min(1),
  captions: z.record(z.string(), caption),
});
export type LocalPlan = z.infer<typeof LocalPlan>;

export const Shot = z.object({
  id: z.string(),
  index: z.number().int().min(1),
  kind: z.string(),
  locale_dependent: z.boolean(),
  image_prompt: prompt(40),
  motion_prompt: prompt(20),
  caption,
});
export type Shot = z.infer<typeof Shot>;

export const ShotList = z.array(Shot).min(5).max(8);

/** Merge the two LLM plans into one ordered, validated shot list. Throws with a precise message on mismatch. */
export function buildShotList(skeleton: SkeletonShot[], generic: GenericPlan, local: LocalPlan): Shot[] {
  const byId = <T extends { id: string }>(plan: { shots: T[] }, name: string) => {
    const m = new Map<string, T>();
    for (const s of plan.shots) {
      if (m.has(s.id)) throw new Error(`${name}: duplicate shot ${s.id}`);
      m.set(s.id, s);
    }
    return m;
  };
  const g = byId(generic, "generic plan");
  const l = byId(local, "local plan");
  const out = skeleton.map((sk, i) => {
    const src = (sk.locale_dependent ? l : g).get(sk.id);
    if (!src) throw new Error(`${sk.locale_dependent ? "local" : "generic"} plan is missing shot ${sk.id} (${sk.kind})`);
    const cap = local.captions[sk.id];
    if (!cap) throw new Error(`local plan is missing a caption for ${sk.id}`);
    return { id: sk.id, index: i + 1, kind: sk.kind, locale_dependent: sk.locale_dependent, image_prompt: src.image_prompt, motion_prompt: src.motion_prompt, caption: cap };
  });
  return ShotList.parse(out);
}

/** Extract a JSON object from an LLM reply (handles code fences and leading prose). */
export function parseJsonReply(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("LLM reply contains no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

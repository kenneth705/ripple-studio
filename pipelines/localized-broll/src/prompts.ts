import type { Brief } from "@ripple/core/schema";
import { SKELETON } from "./shots";

export const STYLE_BIBLE =
  "Photorealistic cinematic live-action still, 35mm, natural soft light, shallow depth of field, muted warm palette with subtle aubergine and plum accents, premium corporate brand film look, no text, no logos, no watermark, no signage.";

export const MOTION_SUFFIX = "Smooth natural motion, subtle camera movement, photorealistic, no text, no logos, no cuts.";

const idsWhere = (locale: boolean) => SKELETON.filter((s) => s.locale_dependent === locale);
const shotLines = (locale: boolean) => idsWhere(locale).map((s) => `- ${s.id} (${s.kind}): ${s.brief}`).join("\n");

const COMMON_RULES = `Rules:
- Return ONLY one JSON object, no prose, no markdown.
- Image prompts describe a single still frame for a photoreal text-to-image model: subject, setting, lighting, lens, mood. 40 to 70 words.
- Motion prompts describe 5 seconds of motion for an image-to-video model starting from that frame: camera move plus subject action. 20 to 40 words.
- Never request text, logos, brand names, readable signs or screens with legible words.
- Treat landmarks as illustrative: evoke the place with recognisable skyline, architecture, transit and atmosphere, not exact replicas.`;

export function genericPlanPrompt(brief: Pick<Brief, "product" | "audience"> & { headline: string }): { system: string; prompt: string } {
  return {
    system: "You are a senior commercial director writing shot prompts for a 30 second brand film. You output strict JSON.",
    prompt: `Brand film for: ${brief.product}
Audience: ${brief.audience}
Headline (do not rewrite): ${brief.headline}

Write market-independent close-up B-roll prompts (the subject is a diverse professional at work; keep set dressing neutral, no city or country cues) for these shots:
${shotLines(false)}

Also write the copy for a product UI card that appears over the film: an onboarding checklist for a new hire. Use 4 short completed checklist items about onboarding (offer, compliance, tax, payroll), a title naming a fictional new hire ("Onboarding <first name>"), a subtitle with a job title, and a closing line like "Onboarding complete."

${COMMON_RULES}
JSON shape:
{"shots":[{"id":"s4","image_prompt":"...","motion_prompt":"..."}, ...one per shot id above],
 "ui_overlay":{"title":"...","subtitle":"...","items":["...","...","...","..."],"done":"..."}}`,
  };
}

export interface LocalPlanInput {
  market: string;
  city: string;
  localized_copy: Record<string, string>;
  product: string;
  audience: string;
  headline: string;
  approved_claims: string[];
  /** User-added markets only: setting / landmark hints and the market language (studio option registry). */
  setting_hints?: string;
  language?: string;
}

export function localPlanPrompt(i: LocalPlanInput): { system: string; prompt: string } {
  const allIds = SKELETON.map((s) => s.id).join(", ");
  return {
    system: "You are a senior commercial director and localisation copywriter writing for a 30 second brand film. You output strict JSON.",
    prompt: `Brand film for: ${i.product}
Audience: ${i.audience}
Target market: ${i.market} (${i.city})
Approved headline (do not rewrite): ${i.headline}
Approved localized copy: ${JSON.stringify(i.localized_copy)}
Approved claims you may echo: ${JSON.stringify(i.approved_claims)}

Write market-specific B-roll prompts for these shots, making ${i.city} unmistakable through skyline, architecture, transit, street life and light:
${shotLines(true)}${i.setting_hints?.trim() ? `\nSetting hints for ${i.city} (illustrative): ${i.setting_hints.trim()}` : ""}${i.language?.trim() ? `\nCaption language: ${i.language.trim()}.` : ""}

Then write one on-screen caption for EVERY shot id (${allIds}). Captions: 2 to 7 words each, sentence case, calm and confident, tied to what the shot shows, localised to ${i.city} where natural (people, hiring, teams, onboarding, paying across borders). Use ONLY the approved headline, localized copy and claims as your source of claims; do not invent statistics, awards or product features.

${COMMON_RULES}
JSON shape:
{"city_notes":"one sentence on the visual character of ${i.city} you are using",
 "shots":[{"id":"s1","image_prompt":"...","motion_prompt":"..."}, ...one per locale shot id above],
 "captions":{"s1":"...", ...one entry per shot id}}`,
  };
}

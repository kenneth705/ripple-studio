/** Script + storyboard schema and the content-rule validator (contracts: approved claims only, no testimonials). */
import { z } from "zod";
import type { Manifest } from "@ripple/core/schema";

export type UgcFormat = "2015-vs-2026" | "direct-to-camera" | "creator-with-broll";
/** Template spelling of the format enum (ugc template: `2015-vs-2026 | direct-to-camera | creator-with-broll`). */
export const TEMPLATE_FORMAT: Record<UgcFormat, string> = { "2015-vs-2026": "2015-vs-2026", "direct-to-camera": "direct-to-camera", "creator-with-broll": "creator-with-broll" };

/** creator-with-broll: odd beats (2nd, 4th) are B-roll cutaways; the creator's voice continues over the footage. */
export const isCutawayIndex = (i: number, beatCount: number) => beatCount >= 2 && i % 2 === 1;

/** Template beats are 4 s: about 9 spoken words fit with room for the jump cut. */
export const MIN_LINE_WORDS = 5;
export const MAX_LINE_WORDS = 9;
/** The last beat plays over the product insert (caption visible ~1 s). */
export const MAX_LAST_LINE_WORDS = 6;
export const MAX_LAST_CAPTION_WORDS = 3;
export const MAX_CAPTION_WORDS = 9;

export const Beat = z.object({
  /** a = the 2015 presenter (or the only presenter), b = the 2026 presenter. */
  presenter: z.enum(["a", "b"]),
  side: z.enum(["2015", "2026", "none"]),
  /** Spoken line (TTS). */
  line: z.string().min(3).max(160),
  /** On-screen caption text for the beat (usually the line, may be shortened). */
  caption: z.string().min(2).max(90),
  /** Shot/performance direction used for the clip's motion prompt. */
  shot: z.string().min(3).max(240),
  /** Ids of approved brief claims this beat leans on. */
  claim_ids: z.array(z.string()).default([]),
  /** creator-with-broll: the B-roll shot id shown on this beat (voice-over continues); null = creator on camera. */
  cutaway: z.string().max(64).nullish(),
});
export type Beat = z.infer<typeof Beat>;

export const Storyboard = z.object({
  title: z.string().min(2).max(80),
  /** Big on-screen headline (top of frame). */
  headline: z.string().min(2).max(70),
  beats: z.array(Beat).min(2).max(8),
});
export type Storyboard = z.infer<typeof Storyboard>;

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const BANNED_TESTIMONIAL = /\b(testimonial|our customers?|customers? (say|tell|love)|real customers?|as a customer|i('| a)?m a (real )?customer|verified (user|customer)|five[- ]star|rated)\b/i;
const SUPERLATIVE = /(#1|\bnumber one\b|\bbest\b|\bfastest\b|\bguarantee[sd]?\b|\b100 ?%|\bonly (platform|tool|solution)\b)/i;

function approvedCorpus(m: Pick<Manifest, "brief">): string {
  const c = m.brief.approved_copy;
  return [c.headline, c.subhead, c.body, c.cta_text, c.offer, c.disclosure, ...Object.values(c.extra), ...m.brief.claims.filter((x) => x.approved).map((x) => x.text), m.brief.product]
    .filter(Boolean)
    .join(" \n ")
    .toLowerCase();
}

/** Returns a list of human-readable problems (empty = valid). */
export function validateStoryboard(sb: Storyboard, m: Pick<Manifest, "brief">, format: UgcFormat, beatCount: number, opts: { shots?: string[] } = {}): string[] {
  const issues: string[] = [];
  const approved = new Set(m.brief.claims.filter((c) => c.approved).map((c) => c.id));
  const corpus = approvedCorpus(m);
  if (sb.beats.length !== beatCount) issues.push(`expected exactly ${beatCount} beats, got ${sb.beats.length}`);
  const texts: [string, string][] = [["headline", sb.headline], ...sb.beats.flatMap((b, i) => [[`beat ${i + 1} line`, b.line], [`beat ${i + 1} caption`, b.caption]] as [string, string][])];
  sb.beats.forEach((b, i) => {
    const n = i + 1;
    // The last beat of the 4-beat template plays over the product insert; not with B-roll cutaways (no insert there).
    const last = i === sb.beats.length - 1 && sb.beats.length <= 4 && format !== "creator-with-broll";
    const maxWords = last ? MAX_LAST_LINE_WORDS : MAX_LINE_WORDS;
    if (words(b.line).length > maxWords) issues.push(`beat ${n}: line has ${words(b.line).length} words (max ${maxWords})`);
    if (last && words(b.caption).length > MAX_LAST_CAPTION_WORDS) issues.push(`beat ${n}: caption must be ${MAX_LAST_CAPTION_WORDS} words or fewer (it shows for about one second)`);
    if (words(b.caption).length > MAX_CAPTION_WORDS * 2) issues.push(`beat ${n}: caption too long`);
    for (const id of b.claim_ids) if (!approved.has(id)) issues.push(`beat ${n}: claim "${id}" is not an approved claim`);
    if (format === "2015-vs-2026") {
      const want = i % 2 === 0 ? "2015" : "2026";
      if (b.side !== want) issues.push(`beat ${n}: side must be ${want} (skit alternates, starting with 2015)`);
      if (b.presenter !== (want === "2015" ? "a" : "b")) issues.push(`beat ${n}: presenter must be ${want === "2015" ? "a" : "b"}`);
    } else if (format === "creator-with-broll") {
      if (b.side !== "none") issues.push(`beat ${n}: side must be "none"`);
      if (b.presenter !== "a") issues.push(`beat ${n}: presenter must be "a"`);
      const shots = opts.shots ?? [];
      if (isCutawayIndex(i, beatCount)) {
        if (!b.cutaway || !shots.includes(b.cutaway)) issues.push(`beat ${n}: cutaway must be one of the B-roll shot ids (${shots.join(", ")})`);
      } else if (b.cutaway) issues.push(`beat ${n}: the creator is on camera here, so cutaway must be null`);
    } else {
      if (b.side !== "none") issues.push(`beat ${n}: side must be "none" for direct-to-camera`);
      if (b.presenter !== "a") issues.push(`beat ${n}: presenter must be "a"`);
    }
  });
  for (const [where, t] of texts) {
    if (BANNED_TESTIMONIAL.test(t)) issues.push(`${where}: testimonial / real-customer framing is not allowed`);
    const sup = t.match(SUPERLATIVE);
    if (sup && !corpus.includes(sup[0].toLowerCase())) issues.push(`${where}: unapproved superlative/guarantee "${sup[0]}"`);
    for (const num of t.match(/\$?\d[\d,.]*\s?%?/g) ?? []) {
      const n = num.trim();
      if (n === "2015" || n === "2026") continue;
      if (!corpus.includes(n.toLowerCase())) issues.push(`${where}: number "${n}" does not appear in approved copy or claims`);
    }
  }
  return issues;
}

/** Extract a JSON object from LLM text (handles code fences / leading prose). */
export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1]! : t;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in LLM output");
  return JSON.parse(body.slice(start, end + 1));
}

export function parseStoryboard(text: string): Storyboard {
  return Storyboard.parse(parseJsonLoose(text));
}

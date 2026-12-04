/**
 * Brand copy rules as code (pure, browser-safe). Import from `@ripple/core/brand-rules`.
 *
 * Defaults are the paid-social copy rules from Tracy's static generator: a 5–15-word headline, no call to action in
 * the headline (the platform button does that), any number in the headline must be a verified figure, and a
 * sentence-case / punctuation clean-up (`fixCopy`). A brand can override any of them with a `rules` block in its
 * preset file (data/config/brands/<id>/brand.json or the built-in kit's brand.json). The Brand zod schema strips
 * unknown keys, so the block is read from the raw preset JSON (see node/brand-rules.ts) and never stored on the
 * manifest.
 */
import { z } from "zod";
import type { Claim } from "./schema";

export const BrandRules = z.object({
  headline_words: z.object({ min: z.number().int().min(1).max(40), max: z.number().int().min(1).max(60) }).default({ min: 5, max: 15 }),
  /** Phrases that make a headline a CTA (case-insensitive, whole words). */
  cta_phrases: z.array(z.string().min(1).max(60)).max(40).default(["sign up", "get started", "try now", "try it now", "learn more", "click", "book a demo", "shop now", "buy now"]),
  /** Numbers / percentages / prices in a headline must match an approved claim. */
  numbers_need_claim: z.boolean().default(true),
  /** Markdown emphasis markers (*FREE*, _new_) are a paste artefact, not styling. */
  no_markdown_marks: z.boolean().default(true),
  /** Terms whose casing is fixed by fixCopy (`ai` → `AI`). */
  casing: z.record(z.string().min(1).max(30), z.string().min(1).max(30)).default({ ai: "AI", api: "API" }),
  /** One-phrase lines drop a trailing period / exclamation; multi-sentence copy keeps / gets one. */
  fix_terminal_punctuation: z.boolean().default(true),
  /** Capitalise the first letter. */
  sentence_case: z.boolean().default(true),
});
export type BrandRules = z.infer<typeof BrandRules>;
export type BrandRulesInput = z.input<typeof BrandRules>;

export const DEFAULT_BRAND_RULES: BrandRules = BrandRules.parse({});

/** Merge a preset's raw `rules` block over the defaults; an invalid block is ignored (defaults win) with a note. */
export function resolveBrandRules(raw: unknown): { rules: BrandRules; note?: string } {
  if (raw === undefined || raw === null) return { rules: DEFAULT_BRAND_RULES };
  const r = BrandRules.safeParse(raw);
  if (r.success) return { rules: r.data };
  return { rules: DEFAULT_BRAND_RULES, note: `brand rules ignored: ${r.error.issues[0]?.message ?? "invalid"}` };
}

export interface CopyWarning {
  /** Which copy field (headline, subhead, cta …). */
  field: string;
  rule: "headline_length" | "cta_in_headline" | "unverified_number" | "markdown_marks" | "fixable";
  message: string;
  /** A corrected string when the rule can fix it mechanically. */
  fix?: string;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const wordCount = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Numbers that need a source: 3x, 50%, $20, 1,000+, 10 hours. Plain ordinals in words are not counted. */
export function numbersIn(s: string): string[] {
  return [...s.matchAll(/\$\s?\d[\d,.]*|\d[\d,.]*\s?(?:x|%|\+)?/gi)].map((m) => m[0].trim()).filter((n) => /\d/.test(n));
}

/** Tracy's fixCopy with configurable casing / punctuation. Idempotent. */
export function fixCopy(input: string, rules: BrandRules = DEFAULT_BRAND_RULES): string {
  let s = input.trim().replace(/\s+/g, " ");
  if (!s) return s;
  for (const [from, to] of Object.entries(rules.casing)) s = s.replace(new RegExp(`\\b${esc(from)}\\b`, "gi"), to);
  s = s.replace(/\b(\d)(\d{3})\s*\+/g, "$1,$2+");
  if (rules.sentence_case) s = s[0]!.toUpperCase() + s.slice(1);
  if (rules.fix_terminal_punctuation) {
    const sentences = s.split(/[.!?]\s+/).filter(Boolean).length;
    if (sentences <= 1 && /[.!]$/.test(s) && !/\.\.\.$/.test(s)) s = s.replace(/[.!]+$/, "");
    // Only a line that ends on a word gets a period (emoji, quotes, brackets end it as they are).
    if (sentences > 1 && /[\p{L}\p{N}]$/u.test(s)) s += ".";
  }
  return s;
}

/** Strip markdown emphasis marks (*FREE* → FREE) when the brand rule is on. */
export function stripMarkdownMarks(text: string, rules: BrandRules = DEFAULT_BRAND_RULES): string {
  return rules.no_markdown_marks ? text.replace(/(^|\s)([*_])([^*_\s][^*_]*?)\2(?=\s|$|[.,!?;:])/g, "$1$3") : text;
}

/** The mechanical lint fixes a variant may apply to approved copy (never rewording): markdown marks, then fixCopy on headlines. */
export function lintFix(text: string, field: string, rules: BrandRules = DEFAULT_BRAND_RULES): string {
  const t = stripMarkdownMarks(text, rules);
  return field === "headline" ? fixCopy(t, rules) : t;
}

/** Warnings for one headline (Tracy's copyWarnings, brand-configurable). */
export function headlineWarnings(hl: string, rules: BrandRules = DEFAULT_BRAND_RULES, claims: Pick<Claim, "text" | "approved">[] = []): CopyWarning[] {
  const out: CopyWarning[] = [];
  const w = wordCount(hl);
  const { min, max } = rules.headline_words;
  if (w < min || w > max) out.push({ field: "headline", rule: "headline_length", message: `Headline is ${w} word${w === 1 ? "" : "s"}; the brand rules want ${min}–${max}.` });
  const cta = rules.cta_phrases.find((p) => new RegExp(`\\b${esc(p).replace(/\s+/g, "\\s+")}\\b`, "i").test(hl));
  if (cta) out.push({ field: "headline", rule: "cta_in_headline", message: `Headlines carry no CTA ("${cta}"); the button does that.` });
  if (rules.numbers_need_claim) {
    const approved = claims.filter((c) => c.approved).map((c) => c.text);
    for (const n of numbersIn(hl)) {
      const digits = n.replace(/[^\d.]/g, "");
      if (!approved.some((c) => c.replace(/[^\d.]/g, " ").split(/\s+/).includes(digits)))
        out.push({ field: "headline", rule: "unverified_number", message: `"${n}" in the headline must be a real, verified figure (add it as an approved claim).` });
    }
  }
  return out;
}

/** Every warning for a set of copy fields: headline rules plus markdown marks and mechanical fixes on every field. */
export function copyWarnings(copy: Record<string, string | undefined>, rules: BrandRules = DEFAULT_BRAND_RULES, claims: Pick<Claim, "text" | "approved">[] = []): CopyWarning[] {
  const out: CopyWarning[] = [];
  for (const [field, text] of Object.entries(copy)) {
    if (!text?.trim()) continue;
    if (field === "headline") out.push(...headlineWarnings(text, rules, claims));
    if (rules.no_markdown_marks && /(^|\s)([*_])[^*_\s][^*_]*\2(?=\s|$|[.,!?])/.test(text))
      out.push({ field, rule: "markdown_marks", message: `${field} has markdown emphasis marks (*like this*); they print as-is.`, fix: stripMarkdownMarks(text, rules) });
    // Casing / punctuation (fixCopy) is a headline rule; the fix shown includes the markdown strip.
    if (field === "headline") {
      const fixed = lintFix(text, field, rules);
      if (fixed !== stripMarkdownMarks(text.trim().replace(/\s+/g, " "), rules)) out.push({ field, rule: "fixable", message: "Headline: casing/punctuation fix available.", fix: fixed });
    }
  }
  return out;
}

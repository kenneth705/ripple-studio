import { describe, expect, it } from "vitest";
import { copyWarnings, DEFAULT_BRAND_RULES, fixCopy, headlineWarnings, lintFix, resolveBrandRules, stripMarkdownMarks } from "../src/brand-rules";

describe("brand copy rules (Tracy's defaults)", () => {
  it("headline length 5–15 words", () => {
    expect(headlineWarnings("Hey there! 👋").map((w) => w.rule)).toContain("headline_length");
    expect(headlineWarnings("Run payroll for your whole team in minutes").map((w) => w.rule)).not.toContain("headline_length");
    expect(headlineWarnings(Array(16).fill("word").join(" ")).map((w) => w.rule)).toContain("headline_length");
  });

  it("no CTA in the headline", () => {
    expect(headlineWarnings("Sign up today and run payroll in minutes").map((w) => w.rule)).toContain("cta_in_headline");
    expect(headlineWarnings("Payroll that finally runs itself every single month").map((w) => w.rule)).not.toContain("cta_in_headline");
  });

  it("numbers need an approved claim", () => {
    const hl = "Close your books 3x faster with one system";
    expect(headlineWarnings(hl).map((w) => w.rule)).toContain("unverified_number");
    expect(headlineWarnings(hl, DEFAULT_BRAND_RULES, [{ text: "Customers close books 3x faster", approved: true }]).map((w) => w.rule)).not.toContain("unverified_number");
    expect(headlineWarnings(hl, DEFAULT_BRAND_RULES, [{ text: "Customers close books 3x faster", approved: false }]).map((w) => w.rule)).toContain("unverified_number");
  });

  it("fixCopy: casing, sentence case, terminal punctuation; idempotent", () => {
    expect(fixCopy("  your ai   api partner.  ")).toBe("Your AI API partner");
    expect(fixCopy("one system. every team")).toBe("One system. every team.");
    expect(fixCopy("Hey there! 👋")).toBe("Hey there! 👋");
    expect(fixCopy("Ready?")).toBe("Ready?");
    expect(fixCopy("trusted by 1000+ teams")).toBe("Trusted by 1,000+ teams");
    for (const s of ["  your ai partner.", "One. two", "Hey there! 👋"]) expect(fixCopy(fixCopy(s))).toBe(fixCopy(s));
  });

  it("markdown marks are flagged and stripped", () => {
    expect(stripMarkdownMarks("We send a *FREE* pair")).toBe("We send a FREE pair");
    expect(lintFix("get *free* ai tools.", "headline")).toBe("Get free AI tools");
    expect(lintFix("keep *this* as is.", "subhead")).toBe("keep this as is.");
    const w = copyWarnings({ subhead: "We send a *FREE* pair" });
    expect(w.find((x) => x.rule === "markdown_marks")?.fix).toBe("We send a FREE pair");
  });

  it("per-brand overrides merge over defaults; a bad block falls back", () => {
    const r = resolveBrandRules({ headline_words: { min: 2, max: 8 }, cta_phrases: ["apply now"] });
    expect(r.rules.headline_words).toEqual({ min: 2, max: 8 });
    expect(r.rules.numbers_need_claim).toBe(true);
    expect(headlineWarnings("Hey there friend", r.rules)).toEqual([]);
    expect(headlineWarnings("Apply now for payroll", r.rules).map((w) => w.rule)).toContain("cta_in_headline");
    const bad = resolveBrandRules({ headline_words: "lots" });
    expect(bad.rules).toEqual(DEFAULT_BRAND_RULES);
    expect(bad.note).toMatch(/ignored/);
  });
});

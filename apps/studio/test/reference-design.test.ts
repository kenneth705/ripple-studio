import { describe, expect, it } from "vitest";
import { ARCHETYPES, campaignDesignSchema, contrast } from "@ripple/design";
import type { Brand } from "@ripple/core/schema";
import {
  designPrompt,
  designSystemPrompt,
  enforcePlan,
  fallbackPlan,
  offerAssumption,
  parseDesignPlan,
  platePromptFromPlan,
  validatePlan,
  type PlanContext,
} from "@/lib/reference-design";
import { brandFontFamily, designFonts } from "@/lib/design-import";
import { filterAdvisory, layoutOverlap, parseTrace } from "@/lib/design-quality";

const BRAND = {
  name: "Acme Pay",
  tone: "Plain, warm.",
  tagline: "Payroll that runs itself",
  website: "acmepay.example",
  cta_text: "Try Acme Pay",
  colors: { primary: "#1F3A93", secondary: "#E8EEFB", accent: "#FF6B35", background: "#FFFFFF", text: "#14161F", primary_deep: "#0E1C4D", primary_light: "#4F6FD1" },
  fonts: { heading: "Poppins", body: "Inter" },
} as unknown as Brand;

const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  brand: BRAND,
  competitors: ["Payzo"],
  audit: { message: "payroll chaos", structure: "", audience: "founders", idea: { hook: "payroll is chaos", angle: "", offer: "$5,000", proof: "", energy: "loud", density: "sparse", palette_roles: "dark ground, mint offer", type_contrast: "one size", layout_family: "type-led", has_legal: false } } as never,
  lines: ["Founders, listen up", "$5,000 in credits"],
  hasLogo: true,
  ...over,
});

const good = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    archetype: "offer-hero",
    why: "the credit amount is the hook",
    look: { ground: "#0E1C4D", ink: "#FFFFFF", accent: "#FF6B35", surface: "#E8EEFB", display_weight: 800, body_weight: 400, scale_ratio: 1.5, cta_shape: "pill" },
    copy: { eyebrow: "Founders, listen up", offer: "$5,000 in credits", headline: "Run payroll in minutes", cta: "Claim credits" },
    plate: { subject: "a founder closing a laptop at 5pm", setting: "small bright office", light: "late sun", mood: "relieved", palette: "navy and warm orange touches", composition: "subject right, calm left" },
    banned: ["mint pill"],
    critique: "removed the subhead",
    ...over,
  });

describe("design plan parser", () => {
  it("parses a good plan (in a code fence) into an archetype + LOOK + slot copy", () => {
    const p = parseDesignPlan("```json\n" + good() + "\n```", ctx());
    expect(p.archetype.id).toBe("offer-hero");
    expect(p.look).toMatchObject({ ground: "#0E1C4D", ink: "#FFFFFF", displayWeight: 800, ctaShape: "pill" });
    expect(p.copy.offer).toBe("$5,000 in credits");
    expect(validatePlan(p, ctx())).toEqual([]);
  });

  it("rejects bad JSON and unknown archetypes (the caller retries)", () => {
    expect(() => parseDesignPlan("no json here", ctx())).toThrow();
    expect(() => parseDesignPlan(good({ archetype: "mystery-layout" }), ctx())).toThrow(/unknown archetype/);
    // snake_case slot keys are normalised; non-slot keys dropped.
    const p = parseDesignPlan(good({ copy: { eyebrow: "Founders, listen up", offer: "$5,000 in credits", headline: "x", cta: "Go", item_1: "a", nonsense: "b" } }), ctx());
    expect(Object.keys(p.copy)).toContain("item-1");
    expect(Object.keys(p.copy)).not.toContain("nonsense");
  });

  it("flags off-brand colours, low contrast, the reference's family, missing user lines and competitor names", () => {
    const p = parseDesignPlan(
      good({ archetype: "big-statement", look: { ground: "#00FF99", ink: "#FFFFFF", accent: "#FF6B35", surface: "#00FF99" }, copy: { headline: "Payzo is slow", cta: "Go" } }),
      ctx(),
    );
    const problems = validatePlan(p, ctx()).join("\n");
    expect(problems).toMatch(/#00FF99 is not a brand colour/);
    expect(problems).toMatch(/surface must differ/);
    expect(problems).toMatch(/reference's own layout family "type-led"/);
    expect(problems).toMatch(/"Founders, listen up" is not on the ad verbatim/);
    expect(problems).toMatch(/names the competitor "Payzo"/);
  });

  it("enforce: snaps to brand colours, guarantees ink contrast, scrubs competitor names, adds a CTA", () => {
    const p = parseDesignPlan(good({ look: { ground: "#0F1D50", ink: "#1F3A93", accent: "#FF6A30", surface: "#0F1D50" }, copy: { offer: "$5,000", headline: "Leave Payzo behind" } }), ctx());
    const { plan, fixes } = enforcePlan(p, ctx());
    expect(plan.look.ground).toBe("#0E1C4D");
    expect(plan.look.accent).toBe("#FF6B35");
    expect(contrast(plan.look.ink, plan.look.ground)).toBeGreaterThanOrEqual(4.5);
    expect(plan.look.surface).not.toBe(plan.look.ground);
    expect(plan.copy.headline).toBe("Leave Acme Pay behind");
    expect(plan.copy.cta).toBe("Try Acme Pay");
    expect(fixes.length).toBeGreaterThan(0);
  });

  it("fallback (no model): picks by the user's lines, never the reference's family or an excluded archetype", () => {
    const p = fallbackPlan(ctx());
    expect(p.archetype.id).toBe("offer-hero");
    // The user's "$5,000 in credits": the number is the hero, its words are the label (never a bare number).
    expect(p.copy.offer).toBe("$5,000");
    expect(p.copy["offer-label"]).toBe("in credits");
    expect(validatePlan(enforcePlan(p, ctx()).plan, ctx()).filter((x) => /brand colour|contrast|family|verbatim|bare|picture/.test(x))).toEqual([]);
    const q = fallbackPlan(ctx({ exclude: ["offer-hero"] }));
    expect(q.archetype.id).not.toBe("offer-hero");
    expect(q.archetype.family).not.toBe("type-led");
  });

  it("prompts: the catalogue minus excluded archetypes, the guide, the user's lines and the never-write list", async () => {
    const sys = await designSystemPrompt({ exclude: ["hero-top"] });
    expect(sys).toContain("- offer-hero [family");
    expect(sys).not.toContain("- hero-top [family");
    expect(sys).toMatch(/BANNED|banned/);
    const pr = designPrompt(ctx());
    expect(pr).toContain("$5,000 in credits");
    expect(pr).toContain("Payzo");
    expect(pr).not.toMatch(/#00FF99/);
  });

  it("plate prompt: brand palette, calm copy zones, no text", () => {
    const p = parseDesignPlan(good({ archetype: "hero-top", plate: { subject: "a founder at a desk", setting: "loft", mood: "calm", composition: "subject right" } }), ctx());
    const s = platePromptFromPlan(p, BRAND, [{ x: 0, y: 60, w: 100, h: 40 }]);
    expect(s).toContain("a founder at a desk");
    expect(s).toMatch(/y 60–100%/);
    expect(s).toMatch(/No text/);
    expect(s).not.toMatch(/Payzo/);
  });

  it("every plan needs a picture brief; light + palette reach the plate prompt", () => {
    const p = parseDesignPlan(good({ plate: null }), ctx());
    expect(validatePlan(p, ctx()).join("\n")).toMatch(/give a plate brief/);
    const q = parseDesignPlan(good(), ctx());
    const s = platePromptFromPlan(q, BRAND, []);
    expect(s).toMatch(/Light: late sun/);
    expect(s).toMatch(/Palette: navy/);
  });

  it("a bare number needs a label; an adapted offer is an assumption with an asterisk and a terms line", () => {
    const bare = parseDesignPlan(good({ copy: { eyebrow: "Founders, listen up", offer: "$5,000", headline: "Run payroll", cta: "Go" } }), ctx({ lines: ["Founders, listen up", "$5,000"] }));
    expect(validatePlan(bare, ctx({ lines: ["Founders, listen up", "$5,000"] })).join("\n")).toMatch(/bare number/);
    // Enforce: never ships a bare number (the reference's offer type, assumed).
    const e = enforcePlan(bare, ctx({ lines: ["Founders, listen up", "$5,000"], audit: { ...ctx().audit!, idea: { ...ctx().audit!.idea!, offer: "$500 in platform credits (terms apply)" } } }));
    expect(e.plan.copy["offer-label"]).toBe("in platform credits*");
    expect(e.plan.copy.legal).toBe("*Terms apply.");
    expect(offerAssumption(e.plan, ctx({ lines: ["$5,000"] }))).toMatch(/assumption/);
    // Grounded in the user's words: no note.
    const grounded = parseDesignPlan(good({ copy: { offer: "$5,000", "offer-label": "in credits", headline: "x", cta: "Go" }, offer_source: { basis: "user_lines", note: "" } }), ctx());
    expect(offerAssumption(grounded, ctx())).toBeUndefined();
    const adapted = parseDesignPlan(good({ copy: { offer: "$5,000", "offer-label": "in credits", headline: "x", cta: "Go" }, offer_source: { basis: "reference_adapted", note: "credit type" } }), ctx());
    expect(offerAssumption(adapted, ctx())).toMatch(/Confirm/);
  });

  it("one accent: a CTA in the accent while the archetype fills a block with it is flagged and re-filled", () => {
    const p = parseDesignPlan(good({ look: { ground: "#0E1C4D", ink: "#FFFFFF", accent: "#FF6B35", surface: "#E8EEFB", cta_fill: "#FF6B35" } }), ctx());
    expect(p.look.ctaFill).toBe("#FF6B35");
    expect(validatePlan(p, ctx()).join("\n")).toMatch(/accent #FF6B35 already fills/);
    const { plan } = enforcePlan(p, ctx());
    expect(plan.look.ctaFill).not.toBe("#FF6B35");
    expect(contrast(plan.look.ctaFill!, plan.look.ground)).toBeGreaterThanOrEqual(1.5);
  });
});

describe("design quality", () => {
  it("trace reply: blocking at similarity 7+ or trace=true", () => {
    expect(parseTrace('{"similarity": 8, "trace": false, "same": ["layout"]}').blocking).toBe(true);
    expect(parseTrace('{"similarity": 3, "trace": false}').blocking).toBe(false);
    expect(parseTrace('{"similarity": 2, "trace": true}').blocking).toBe(true);
  });

  it("layout overlap: the same design reads as a trace, an archetype does not", () => {
    const d = campaignDesignSchema.parse({ format: "campaign-design-v1", mechanism: "t", seed: 1, duration: 6, background: { color: "#000000" }, base: { width: 1080, height: 1350 },
      layers: [{ id: "headline", role: "headline", kind: "text", z: 1, box: { x: 5, y: 60, w: 80, h: 20 }, text: "x", style: {} }] });
    expect(layoutOverlap(d, d)).toBeGreaterThanOrEqual(0.6);
    expect(ARCHETYPES.length).toBe(10);
  });

  it("advisory: drops 'overused font' findings for the brand's own fonts", () => {
    const f = [
      { rule: "overused-font", name: "Overused font", severity: "warning", note: "font-family: Poppins" },
      { rule: "overused-font", name: "Overused font", severity: "warning", note: "font-family: Roboto" },
      { rule: "side-tab", name: "Side tab", severity: "warning", note: "" },
    ];
    expect(filterAdvisory(f, ["Poppins", "Inter"]).map((x) => x.note || x.rule)).toEqual(["font-family: Roboto", "side-tab"]);
  });
});

describe("brand fonts (no hard-coded Inter)", () => {
  const attached = { fontAssets: [{ family: "Acme Sans", revisionId: "font-brand" }, { family: "Inter", revisionId: "font-inter" }], fallback: "Acme Sans" };
  it("uses the attached brand face, else a curated family by name, else the fallback", () => {
    expect(brandFontFamily("acme sans", attached)).toBe("Acme Sans");
    expect(brandFontFamily("Poppins", { fontAssets: [], fallback: "Inter" })).toBe("Poppins");
    expect(brandFontFamily("Some Unknown Face", { fontAssets: [], fallback: "Inter" })).toBe("Inter");
  });
  it("declares one face per weight for attached files, system for renderer-bundled ones", () => {
    const out = designFonts(new Map([["Acme Sans", new Set([800, 400])], ["Poppins", new Set([700])]]), attached.fontAssets);
    expect(out).toEqual([
      { family: "Acme Sans", revisionId: "font-brand", weight: 400 },
      { family: "Acme Sans", revisionId: "font-brand", weight: 800 },
      { family: "Poppins", system: true },
    ]);
  });
});

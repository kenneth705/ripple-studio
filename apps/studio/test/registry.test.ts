import { describe, expect, it } from "vitest";
import { WORKFLOW_PARAMS, motionProfile, ugcFormatProfile } from "@ripple/core/schema";
import { resolveOptionParams } from "@/lib/option-params";
import { WORKFLOW_DEFS, mergeOptions, optionsFor, slugify, workflowDef, type CustomOptions } from "@/lib/registry";

const ireland = {
  id: "ireland",
  label: "Ireland",
  description: "Dublin docklands",
  preset: { city: "Dublin", language: "English", setting_hints: "Georgian doors", localized_copy: { subhead: "Onboard in Dublin. Pay everywhere.", lower_third_title: "Dublin" } },
};
const custom: CustomOptions = {
  "localized-broll": { market: [ireland] },
  "static-to-motion": { treatment: [{ id: "cinematic-push", label: "Cinematic push", description: "Slow dolly-in, night mood", profile: "reinterpretation" }] },
  ugc: { format: [{ id: "day-in-the-life", label: "Day in the life", description: "Morning to evening", profile: "direct-to-camera" }] },
};

describe("registry", () => {
  it("every workflow has at least one option group with built-ins", () => {
    for (const w of WORKFLOW_DEFS) {
      expect(w.groups.length).toBeGreaterThan(0);
      for (const g of w.groups) expect(g.builtins.length).toBeGreaterThan(0);
    }
  });

  it("built-ins come first and a custom option never shadows a built-in id", () => {
    const g = workflowDef("localized-broll").groups[0];
    const merged = mergeOptions(g, [ireland, { id: "london", label: "Fake London" }]);
    expect(merged.map((o) => o.id)).toEqual(["singapore", "london", "tokyo", "ireland"]);
    expect(merged.find((o) => o.id === "london")?.label).toBe("London");
    expect(merged.find((o) => o.id === "ireland")?.builtin).toBe(false);
    expect(optionsFor("localized-broll", "market", custom).map((o) => o.id)).toContain("ireland");
  });

  it("slugify makes option ids the param schemas accept", () => {
    expect(slugify("Cinematic push!")).toBe("cinematic-push");
    expect(slugify("  Côte d’Ivoire ")).toBe("cote-d-ivoire");
    expect(slugify("2015 vs 2026")).toBe("2015-vs-2026");
  });
});

describe("resolveOptionParams", () => {
  it("keeps existing manifests' built-in params unchanged and valid", () => {
    const stm = { source_reference_id: "product-offer", treatment: "subtle" };
    expect(resolveOptionParams("static-to-motion", stm, custom)).toEqual(stm);
    expect(() => WORKFLOW_PARAMS["static-to-motion"].parse(stm)).not.toThrow();
    const ugc = { format: "2015-vs-2026", presenter: "Fictional manager", synthetic_disclosure: true };
    expect(WORKFLOW_PARAMS.ugc.parse(resolveOptionParams("ugc", ugc, custom))).toMatchObject(ugc);
  });

  it("a custom treatment brings its motion profile and note", () => {
    const p = resolveOptionParams("static-to-motion", { source_reference_id: "product-offer", treatment: "cinematic-push" }, custom);
    expect(p).toMatchObject({ treatment: "cinematic-push", treatment_profile: "reinterpretation", treatment_note: "Slow dolly-in, night mood" });
    const parsed = WORKFLOW_PARAMS["static-to-motion"].parse(p);
    expect(motionProfile(parsed)).toBe("reinterpretation");
  });

  it("a custom UGC format resolves to its structure", () => {
    const p = WORKFLOW_PARAMS.ugc.parse(resolveOptionParams("ugc", { format: "day-in-the-life", presenter: "x" }, custom));
    expect(ugcFormatProfile(p)).toBe("direct-to-camera");
    expect(p).toMatchObject({ format_note: "Morning to evening" });
  });

  it("a custom market carries its preset; switching back to a built-in drops it", () => {
    const p = resolveOptionParams("localized-broll", { market: "ireland", localized_copy: {} }, custom);
    expect(p.market_preset).toEqual(ireland.preset);
    expect(() => WORKFLOW_PARAMS["localized-broll"].parse(p)).not.toThrow();
    const back = resolveOptionParams("localized-broll", { ...p, market: "tokyo" }, custom);
    expect(back.market_preset).toBeUndefined();
  });

  it("rejects options that are not in the registry", () => {
    expect(() => resolveOptionParams("localized-broll", { market: "atlantis" }, custom)).toThrow(/Unknown market "atlantis"/);
    expect(() => resolveOptionParams("static-to-motion", { source_reference_id: "a", treatment: "cinematic-push" }, {})).toThrow(/Unknown treatment/);
  });

  it("the core schema still refuses a custom treatment without a profile (pipeline-only callers)", () => {
    expect(() => WORKFLOW_PARAMS["static-to-motion"].parse({ source_reference_id: "a", treatment: "cinematic-push" })).toThrow();
  });
});

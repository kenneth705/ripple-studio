import { describe, expect, it } from "vitest";
import { campaignDesignSchema, compileDesign, resolveVariant } from "@ripple/design";
import {
  allowedFamilies, allowedVisuals, backgroundKey, buildVariantDoc, COMPOSITION_FAMILIES, diversityViolations, enforceDiversity, estimateVariantCost,
  fallbackSpecs, fitHeadline, masterParts, messageOf, pairKey, parseJudge, parsePlan, safeAreaViolations, scoreBatch, VariantSpec, type VariantSpecInput,
} from "../src/diversity";
import { lintFix } from "../src/brand-rules";
import { contrastRatio } from "../src/legibility";
import type { Brand } from "../src/schema";

const brand: Brand = {
  preset_id: "rippling", name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f", primary_deep: "#4a0039", primary_light: "#a8327f" },
  fonts: { heading: "Inter", body: "Inter" }, tone: "Confident", end_card: "full",
};

const HEADLINE = "Book a Rippling demo, get *FREE* Earbuds on us";
const master = campaignDesignSchema.parse({
  format: "campaign-design-v1", mechanism: "product hero", seed: 1, duration: 6,
  background: { color: "#ffffff" }, base: { width: 1080, height: 1080 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-1" } },
    { id: "product", role: "character", kind: "image", z: 1, box: { x: 40, y: 30, w: 50, h: 50 }, src: { revisionId: "product-1" }, fit: "contain" },
    { id: "headline", role: "headline", kind: "text", z: 2, box: { x: 6, y: 10, w: 80, h: 14 }, text: HEADLINE },
    { id: "subhead", role: "subhead", kind: "text", z: 3, box: { x: 6, y: 80, w: 80, h: 8 }, text: "We’ll send you a *FREE* pair after your first demo." },
    { id: "logo", role: "logo", kind: "image", z: 4, box: { x: 6, y: 4, w: 20, h: 5 }, src: { revisionId: "logo-1" }, fit: "contain" },
    { id: "cta", role: "cta", kind: "text", z: 5, box: { x: 6, y: 90, w: 30, h: 6 }, text: "Book a demo" },
  ],
});
const ctx = { parts: masterParts(master), offer: "FREE Earbuds" };

const spec = (o: Partial<VariantSpecInput> & { id: string }): VariantSpec =>
  VariantSpec.parse({ family: "product-hero", angle: "a", visual: { kind: "cutout-on-ground" }, color: { ground: "background", accent: "primary" }, type: {}, ...o });

describe("batch rules (Tracy): unique (composition, visual) pairs and backgrounds", () => {
  it("repairs a plan that repeats a pair and a background", () => {
    const plan = [
      spec({ id: "v1", family: "product-hero", visual: { kind: "cutout-on-ground" }, color: { ground: "background", accent: "primary" } }),
      spec({ id: "v2", family: "product-hero", visual: { kind: "cutout-on-ground" }, color: { ground: "primary", accent: "accent" } }),
      spec({ id: "v3", family: "split", visual: { kind: "cutout-on-ground" }, color: { ground: "background", accent: "primary" } }),
      spec({ id: "v4", family: "proof-led", visual: { kind: "master-plate" }, color: { ground: "text", accent: "accent" } }),
      spec({ id: "v5", family: "split", visual: { kind: "master-plate" }, color: { ground: "secondary", accent: "primary" } }),
      spec({ id: "v6", family: "type-led", visual: { kind: "scene", scene_id: "desk", scene_prompt: "Earbuds on a desk after a call" }, color: { ground: "secondary", accent: "primary" } }),
      spec({ id: "v7", family: "note-card", visual: { kind: "scene", scene_id: "desk", scene_prompt: "Earbuds on a desk after a call" }, color: { ground: "primary_deep", accent: "accent" } }),
    ];
    expect(diversityViolations(plan).length).toBeGreaterThan(0);
    const r = enforceDiversity(plan, ctx, brand, 8);
    expect(diversityViolations(r.specs)).toEqual([]);
    expect(r.repairs.length).toBeGreaterThan(0);
    expect(new Set(r.specs.map(pairKey)).size).toBe(r.specs.length);
    expect(new Set(r.specs.map(backgroundKey)).size).toBe(r.specs.length);
    expect(r.specs.length).toBeGreaterThanOrEqual(6);
  });

  it("never lets a family use a part the master lacks", () => {
    const noOffer = { parts: ctx.parts };
    expect(allowedFamilies(noOffer)).not.toContain("offer-badge");
    const r = enforceDiversity([spec({ id: "v1", family: "offer-badge" })], noOffer, brand);
    expect(r.specs[0]!.family).not.toBe("offer-badge");
    const noPlate = { parts: { ...ctx.parts, plate: undefined }, offer: "x" };
    expect(allowedVisuals("proof-led", noPlate)).toEqual(["scene"]);
  });

  it("fallback rotation is valid and unique for 8 cards", () => {
    const specs = fallbackSpecs(ctx, brand, 8);
    expect(specs).toHaveLength(8);
    expect(diversityViolations(specs)).toEqual([]);
    expect(new Set(specs.map((s) => s.family)).size).toBeGreaterThanOrEqual(6);
  });

  it("estimates cost from distinct scenes", () => {
    const c = estimateVariantCost([spec({ id: "a", visual: { kind: "scene", scene_id: "x", scene_prompt: "a scene prompt" } }), spec({ id: "b" })]);
    expect(c.image_gens).toBe(1);
    expect(c.usd).toBeGreaterThan(0.15);
  });
});

describe("spec → design doc", () => {
  const visualsFor = (f: (typeof COMPOSITION_FAMILIES)[number]) => allowedVisuals(f, ctx);
  for (const family of COMPOSITION_FAMILIES) {
    for (const kind of visualsFor(family)) {
      it(`${family} / ${kind}: valid doc, message kept, safe area, legible inks`, () => {
        const s = spec({ id: "v1", family, visual: kind === "scene" ? { kind, scene_id: "s1", scene_prompt: "a quiet desk scene" } : { kind }, color: { ground: family === "note-card" ? "primary_deep" : "secondary", accent: "primary" } });
        const doc = buildVariantDoc(master, s, { brand, offer: ctx.offer, plateAssetId: kind === "scene" ? "plate-new" : undefined, logoInverseAssetId: "logo-inv" });
        expect(() => campaignDesignSchema.parse(doc)).not.toThrow();
        // Message preserved: same strings, only the mechanical lint fix applied.
        const msg = messageOf(doc);
        expect(msg.headline).toBe(lintFix(HEADLINE, "headline"));
        expect(msg.headline).toBe("Book a Rippling demo, get FREE Earbuds on us");
        expect(msg.subhead).toBe("We’ll send you a FREE pair after your first demo.");
        expect(msg.cta).toBe("Book a demo");
        // No new copy: every text layer is the message, the approved offer or a quote mark.
        for (const l of doc.layers.filter((x) => x.kind === "text")) expect([msg.headline, msg.subhead, msg.cta, "FREE Earbuds", "“"]).toContain(l.text);
        expect(safeAreaViolations(doc)).toEqual([]);
        // Every text on a flat backing reaches its target.
        const cta = doc.layers.find((l) => l.role === "cta")!;
        expect(contrastRatio(cta.style.color!, cta.style.background!)).toBeGreaterThanOrEqual(4.5);
        // Compiles for both families.
        for (const fam of ["square", "tall"] as const) expect(compileDesign(resolveVariant(doc, fam), { target: "render", mode: "video", mediaUrl: (id) => `assets/${id}.png`, fontUrl: () => "" })).toContain("data-composition-id");
      });
    }
  }

  it("headline ink on a flat ground meets 3:1; dark grounds use the inverse logo", () => {
    const doc = buildVariantDoc(master, spec({ id: "v2", family: "type-led", visual: { kind: "type-only" }, color: { ground: "primary_deep", accent: "accent" } }), { brand, logoInverseAssetId: "logo-inv" });
    const hl = doc.layers.find((l) => l.role === "headline")!;
    expect(contrastRatio(hl.style.color!, "#4a0039")).toBeGreaterThanOrEqual(3);
    expect(doc.layers.find((l) => l.role === "logo")!.src!.revisionId).toBe("logo-inv");
  });

  it("text over imagery gets a scrim, and a solid band in text-panels mode", () => {
    const s = spec({ id: "v3", family: "product-hero", visual: { kind: "master-plate" } });
    expect(buildVariantDoc(master, s, { brand }).layers.map((l) => l.id)).toContain("scrim");
    const band = buildVariantDoc(master, s, { brand, textPanels: true }).layers.find((l) => l.id === "text-band")!;
    expect(band.style.background).toMatch(/^#[0-9a-f]{8}$/);
  });

  it("fitHeadline follows the ladder: short lines big, long lines smaller", () => {
    const box = { x: 6, y: 10, w: 88, h: 30 };
    const short = fitHeadline("Payroll, done.", box, "square");
    const long = fitHeadline("Run payroll, benefits and devices for a global team from one system in minutes", box, "square");
    expect(short).toBeGreaterThan(long);
    expect(long).toBeGreaterThanOrEqual(24 / 10.8);
  });
});

describe("planner + judge parsing", () => {
  it("parses a fenced plan, drops invalid specs and normalises ids", () => {
    const reply = "```json\n" + JSON.stringify({ variants: [
      { id: "V1!", family: "split", angle: "x", visual: { kind: "scene", scene_id: "Desk Scene", scene_prompt: "Earbuds on a desk", product: "none" }, color: { ground: "background", accent: "primary" }, type: { scale: "xl", align: "left", placement: "top" } },
      { id: "v2", family: "not-a-family", angle: "x", visual: { kind: "type-only" }, color: { ground: "background", accent: "primary" }, type: {} },
    ] }) + "\n```";
    const r = parsePlan(reply);
    expect(r.specs).toHaveLength(1);
    expect(r.specs[0]!.id).toBe("v1");
    expect(r.specs[0]!.visual.scene_id).toBe("desk-scene");
    expect(r.dropped).toHaveLength(1);
  });

  it("scores a batch and picks the later card of each near-duplicate pair", () => {
    const j = parseJudge(JSON.stringify({ pairs: [{ a: "v1", b: "v2", similarity: 8 }, { a: "v1", b: "v3", similarity: 2 }, { a: "v2", b: "v3", similarity: 2 }], ads: [{ id: "v3", legible: false, issues: ["subhead"] }] }));
    const s = scoreBatch(j, ["v1", "v2", "v3"]);
    expect(s.near_duplicates).toEqual(["v2"]);
    expect(s.illegible).toEqual(["v3"]);
    expect(s.score).toBe(60);
  });
});

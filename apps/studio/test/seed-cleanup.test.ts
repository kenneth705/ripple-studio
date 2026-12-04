import { describe, expect, it } from "vitest";
import { NO_BRAND, RIPPLING_TAGLINE } from "@ripple/core/brand";
import { Brand, Manifest, type Workflow } from "@ripple/core/schema";
import { copyForBrand } from "@/lib/brand-change";
import { baseBrief } from "@/lib/project-inputs";
import { cleanSeededRippling } from "@/lib/seed-cleanup";
import { NEUTRAL_BRIEF, SEED_PROJECTS } from "@/lib/seeds";

const PIXEL = Brand.parse({ ...NO_BRAND, preset_id: "pixel", name: "Pixel", tagline: "A platform adventure", website: "playpixel.com", cta_text: "Play now", end_card: "full" });
const RIPPLING = Brand.parse({ name: "Rippling", colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" }, fonts: { heading: "Inter", body: "Inter" }, tone: "" });
const ripplingText = (o: unknown) => /rippling|Global HR|Book a demo|HR and finance leaders/i.test(JSON.stringify(o));

describe("new projects never seed Rippling copy into another brand", () => {
  for (const w of ["static-to-motion", "localized-broll", "ugc"] as Workflow[]) {
    it(`${w}: Pixel / No brand get the brand's CTA + website and a neutral brief`, () => {
      for (const brand of [PIXEL, NO_BRAND]) {
        const b = baseBrief(w, "Pixel’s adventure", brand);
        expect(b.approved_copy.extra.tagline).toBeUndefined();
        expect(b.approved_copy.cta_text).toBe(brand.cta_text ?? "Learn more");
        expect(b.approved_copy.cta_url).toBe(brand.website);
        expect(b.claims).toEqual([]);
        expect(b).toMatchObject({ product: "Pixel’s adventure", ...NEUTRAL_BRIEF });
        expect(ripplingText({ ...b.approved_copy, product: b.product, audience: b.audience, claims: b.claims })).toBe(false);
      }
    });
  }
  it("Rippling keeps its seed", () => {
    expect(baseBrief("static-to-motion", "X", RIPPLING)).toMatchObject({ product: "Rippling", audience: SEED_PROJECTS["static-to-motion"].brief.audience });
  });
  it("a brand switch from No brand drops a seeded Rippling tagline / website", () => {
    const c = { headline: "H", cta_text: "Play", cta_url: "rippling.com", extra: { tagline: RIPPLING_TAGLINE, end_line: "E" } };
    expect(copyForBrand(c, NO_BRAND, PIXEL)).toEqual({ headline: "H", cta_text: "Play", cta_url: "playpixel.com", extra: { end_line: "E" } });
  });
});

describe("seed cleanup migration", () => {
  const now = new Date().toISOString();
  const seeded = (brand: Brand) =>
    Manifest.parse({
      schema_version: 1, id: "p", name: "Pixel’s adventure", created_at: now, updated_at: now, workflow: "static-to-motion", brand,
      brief: {
        ...SEED_PROJECTS["static-to-motion"].brief, product: "Rippling", references: [],
        claims: SEED_PROJECTS["static-to-motion"].brief.claims.filter((c) => c.approved),
        approved_copy: { headline: "Pixel’s adventure", subhead: "Typed", cta_text: "Play Now", cta_url: "Playpixel.com", offer: "", disclosure: "", extra: { tagline: RIPPLING_TAGLINE, end_line: "Typed end" } },
      },
      params: { source_reference_id: "r", treatment: "product" }, composition: { template: "static-to-motion" },
      stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "succeeded" }, review: { status: "succeeded" } },
    });
  it("clears exact Rippling defaults, keeps what the user typed, marks compose/render stale", () => {
    const r = cleanSeededRippling(seeded(PIXEL));
    expect(r.changes).toEqual(["copy.extra.tagline", "brief.product", "brief.audience", "brief.goal", "brief.claims"]);
    const b = r.manifest.brief;
    expect(b.approved_copy).toMatchObject({ cta_text: "Play Now", cta_url: "Playpixel.com", subhead: "Typed", extra: { end_line: "Typed end" } });
    expect(b.approved_copy.extra.tagline).toBeUndefined();
    expect(b).toMatchObject({ product: "Pixel’s adventure", ...NEUTRAL_BRIEF, claims: [] });
    expect(r.manifest.stages.compose.status).toBe("stale");
    expect(cleanSeededRippling(r.manifest).changes).toEqual([]); // idempotent
  });
  it("Rippling projects are never touched", () => {
    const m = seeded(RIPPLING);
    expect(cleanSeededRippling(m)).toEqual({ manifest: m, changes: [], invalidated: [] });
  });
});

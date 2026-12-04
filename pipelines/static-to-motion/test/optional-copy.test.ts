/** Optional copy on the real static-to-motion template: a generic ad without offer / fine print / end line composes;
 *  only the essentials (headline, CTA) are required, with a plain-language error; typed copy + fill-empty from source. */
import { describe, expect, it } from "vitest";
import { Manifest, NO_BRAND, RIPPLING_TAGLINE, missingRequiredCopy, requiredCopyFields, type Asset } from "@ripple/core";
import { parseAnalysis } from "../src/analysis";
import { composeErrorMessage, composeVariables, readTemplate } from "../src/compose";
import { makeManifest } from "../src/fixtures";
import { copyFromLayers, fillEmptyCopy, resolveTemplateDir } from "../src/pipeline";

const TDIR = resolveTemplateDir();

function asset(role: string, id: string): Asset {
  return {
    id, kind: "image", role, endpoint_id: "x", input: {}, input_hash: "0".repeat(64), references: [], depends_on: [], output_url: `https://fal.test/${id}.png`,
    local_path: `assets/gen/${id}.png`, latency_ms: 0, status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
  };
}

const layers = parseAnalysis(
  JSON.stringify({
    aspect: "16:9",
    text_blocks: [
      { text: "A/D Move  Space Jump", role: "ui", box_2d: [18, 16, 68, 325], font_size_px: 24 },
      { text: "SAN FRANCISCO", role: "other", box_2d: [386, 739, 410, 821], font_size_px: 16 },
      { text: "Only on desktop. Terms apply.", role: "disclosure", box_2d: [940, 300, 970, 700], font_size_px: 10 },
    ],
    products: [{ name: "Character", segment_prompt: "toy character", box_2d: [471, 451, 616, 565] }],
    palette: ["#f38031", "#4c92ea", "#76b82a"],
  }),
);

/** Real case: a generic (non-Rippling) static, copy typed before the first run, no offer / fine print / end line. */
function genericManifest(copy: Record<string, unknown>) {
  const m = makeManifest({ ad: "product-offer", treatment: "product", aspects: ["9:16", "4:5", "1:1"] });
  return Manifest.parse({
    ...m,
    brief: { ...m.brief, approved_copy: { headline: "Pixel’s San Francisco Platform Adventure", cta_text: "Play Now", extra: { tagline: "T" }, ...copy } },
    analysis: { layers },
    assets: [asset("product_cutout", "product_cutout-x-aaaaaa"), asset("background_plate", "background_plate-x-bbbbbb")],
  });
}

describe("optional copy (real template)", () => {
  it("only headline and CTA are required copy", async () => {
    const spec = await readTemplate(TDIR);
    expect(requiredCopyFields(spec).map((f) => f.field).sort()).toEqual(["cta_text", "headline"]);
    for (const id of ["subhead", "offer", "offer_detail", "disclosure", "end_line", "end_tagline", "cta_url", "body", "signoff"])
      expect(spec.variables.find((v) => v.id === id)!.required, id).toBe(false);
  });

  it("composes an ad without offer, fine print, sub-copy or end line: those slots are empty strings, never placeholders", async () => {
    const spec = await readTemplate(TDIR);
    const r = composeVariables(genericManifest({ subhead: undefined, cta_url: "Playpixel.com" }), spec, ["9:16", "4:5", "1:1"]);
    expect(r.missing).toEqual([]);
    for (const id of ["subhead", "offer", "offer_detail", "disclosure", "end_line", "body"]) expect(r.variables[id], id).toBe("");
    expect(r.variables.headline).toBe("Pixel’s San Francisco Platform Adventure");
    expect(r.variables.cta_text).toBe("Play Now");
    expect(JSON.stringify(r.variables)).not.toMatch(/Earbuds|Save hours every week/);
  });

  it("end-card tagline: the brand's unless the project overrides it; a seeded Rippling tagline is no override", async () => {
    const spec = await readTemplate(TDIR);
    const pixel = { ...NO_BRAND, preset_id: "pixel", name: "Pixel", tagline: "A platform adventure", website: "playpixel.com", end_card: "full" as const };
    const withBrand = (extra: Record<string, string>) => Manifest.parse({ ...genericManifest({ extra }), brand: pixel });
    expect(composeVariables(withBrand({ tagline: RIPPLING_TAGLINE }), spec, ["9:16"]).variables.end_tagline).toBe("A platform adventure");
    expect(composeVariables(withBrand({}), spec, ["9:16"]).variables.end_tagline).toBe("A platform adventure");
    expect(composeVariables(withBrand({ tagline: "Own line" }), spec, ["9:16"]).variables.end_tagline).toBe("Own line");
    expect(composeVariables(withBrand({ tagline: "" }), spec, ["9:16"]).variables.end_tagline).toBe("");
    // Rippling (fixture) keeps its tagline.
    const rip = makeManifest({ ad: "product-offer", treatment: "product", aspects: ["9:16"] });
    expect(composeVariables(Manifest.parse({ ...rip, assets: genericManifest({}).assets }), spec, ["9:16"]).variables.end_tagline).toBe(RIPPLING_TAGLINE);
  });

  it("keeps supplied optional copy unchanged (existing demo projects)", async () => {
    const spec = await readTemplate(TDIR);
    const m = genericManifest({ offer: "Free Earbuds", disclosure: "Terms apply.", extra: { end_line: "Save hours every week.", offer_detail: "after your demo" } });
    const r = composeVariables(m, spec, ["9:16"]);
    expect(r.variables).toMatchObject({ offer: "Free Earbuds", disclosure: "Terms apply.", end_line: "Save hours every week.", offer_detail: "after your demo" });
  });

  it("missing essentials fail with a plain message naming the field", async () => {
    const spec = await readTemplate(TDIR);
    expect(missingRequiredCopy({ headline: " ", cta_text: "Go", extra: {} }, spec).map((f) => f.label)).toEqual(["Headline"]);
    expect(missingRequiredCopy({ headline: "", cta_text: "", extra: {} }, spec).map((f) => f.label)).toEqual(["Headline", "CTA"]);
    expect(composeErrorMessage(["headline"], spec)).toBe("Add a Headline on the Copy tab: the video can't be built without it.");
    expect(composeErrorMessage(["headline", "cta_text", "product_src"], spec)).toBe(
      "Add the Headline and CTA on the Copy tab: the video can't be built without them. Product cutout (transparent) is missing: run Generate again to produce it.",
    );
    expect(composeErrorMessage(["headline"], spec)).not.toMatch(/template variable|compose:/);
  });
});

describe("copy_from_source: \"empty\" (copy typed before the first run)", () => {
  it("fills only empty fields from the static; typed values win; end line follows the typed headline", () => {
    const typed = { headline: "Pixel’s San Francisco Platform Adventure", subhead: "See what Pixel gets up to.", cta_text: "Play Now", cta_url: "Playpixel.com", extra: { tagline: "T" } };
    const c = fillEmptyCopy(typed, copyFromLayers(layers, typed));
    expect(c).toMatchObject({ headline: typed.headline, subhead: typed.subhead, cta_text: "Play Now", cta_url: "Playpixel.com", disclosure: "Only on desktop. Terms apply.", offer: "" });
    expect(c.extra).toMatchObject({ tagline: "T", end_line: typed.headline });
    expect(JSON.stringify(c)).not.toMatch(/SAN FRANCISCO|A\/D Move/);
  });

  it("a typed field is never overwritten, a typed end line is kept, a whitespace-only one is filled", () => {
    const typed = { headline: "H", cta_text: "C", disclosure: "Mine", offer: " ", extra: { end_line: "Mine too" } };
    const read = { headline: "SRC", cta_text: "SRC", disclosure: "Src terms", offer: "50% off", extra: { end_line: "SRC", signoff: "S" } };
    const c = fillEmptyCopy(typed, read);
    expect(c).toMatchObject({ headline: "H", cta_text: "C", disclosure: "Mine", offer: "50% off" });
    expect(c.extra).toEqual({ end_line: "Mine too", signoff: "S" });
  });
});

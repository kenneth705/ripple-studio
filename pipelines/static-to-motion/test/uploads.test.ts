import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@ripple/core";
import { parseAnalysis } from "../src/analysis";
import { ADS } from "../src/fixtures";
import { copyFromLayers, referencePath, upscaleFactor } from "../src/pipeline";

describe("uploaded statics", () => {
  it("upscale factor: fixtures keep 4x (same cache keys), big uploads land near 2400 px", () => {
    expect(upscaleFactor(600, 4)).toBe(4);
    expect(upscaleFactor(1152, 4)).toBe(2);
    expect(upscaleFactor(1500, 4)).toBe(1.6);
    expect(upscaleFactor(4000, 4)).toBe(1);
    expect(upscaleFactor(300, 2)).toBe(2);
  });

  it("reference paths: inputs/ under the project, fixtures under the repo, nothing escapes", () => {
    const proj = "/data/projects/stm-x";
    expect(referencePath(`inputs/${"a".repeat(64)}.png`, proj)).toBe(path.join(proj, "inputs", `${"a".repeat(64)}.png`));
    expect(referencePath("fixtures/reference-ads/product-offer.jpg", proj)).toBe(path.join(repoRoot(), "fixtures/reference-ads/product-offer.jpg"));
    for (const bad of ["inputs/../../other/manifest.json", "../secret.png", "/etc/passwd", "fixtures/../../x"]) expect(() => referencePath(bad, proj)).toThrow();
  });

  it("copy read off the static fills every required template slot (never the template's placeholder copy)", () => {
    const layers = parseAnalysis(
      JSON.stringify({
        aspect: "4:5",
        text_blocks: [
          { text: "Book your first Rippling demo and we'll send you a FREE $50 Coffee gift card.", role: "body", box_2d: [300, 80, 520, 700], font_size_px: 30 },
          { text: "Coffee's on us ☕", role: "headline", box_2d: [80, 80, 260, 520], font_size_px: 90 },
          { text: "FREE $50 card", role: "offer", box_2d: [600, 340, 660, 460], font_size_px: 20 },
          { text: "The team @Rippling", role: "signoff", box_2d: [880, 780, 930, 920] },
          { text: "Additional terms at app.rippling.com/legal/promoterms.", role: "disclosure", box_2d: [960, 280, 980, 720] },
          { text: "9:41", role: "ui", box_2d: [0, 0, 20, 60] },
        ],
        products: [{ name: "Coffee gift card", segment_prompt: "gift card", box_2d: [600, 400, 950, 900] }],
        palette: ["#4a1f3d", "#f26b3a", "#f6efe2"],
      }),
    );
    const base = { ...ADS["product-offer"].brief.approved_copy, headline: "Coffee card offer", subhead: "", offer: "", disclosure: "", extra: { tagline: "T" } };
    const c = copyFromLayers(layers, base);
    expect(c.headline).toBe("Coffee's on us ☕");
    expect(c.subhead).toMatch(/^Book your first Rippling demo/); // only paragraph → subhead
    expect(c.body).toBeUndefined();
    expect(c.offer).toBe("FREE $50 card");
    expect(c.disclosure).toMatch(/^Additional terms/);
    expect(c.extra).toMatchObject({ signoff: "The team @Rippling", tagline: "T", end_line: "FREE $50 card" });
    expect(c.cta_text).toBe(base.cta_text);
    expect(JSON.stringify(c)).not.toMatch(/Earbuds|9:41/);
  });
});

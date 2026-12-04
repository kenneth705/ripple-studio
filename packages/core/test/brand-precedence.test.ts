import { describe, expect, it } from "vitest";
import { NO_BRAND, RIPPLING_TAGLINE, brandScopedCopy, effectiveTagline, endCardInks } from "../src/brand";
import { darkInks, decideTreatment, minContrast, pickInk, type RegionStats } from "../src/legibility";
import { inkIssues } from "../src/qa";
import { resolveVariables } from "../src/node/bundle";
import { Brand } from "../src/schema";
import { makeManifest } from "./helpers";

const PIXEL = Brand.parse({ ...NO_BRAND, preset_id: "pixel", name: "Pixel", colors: { ...NO_BRAND.colors, primary: "#f59533", text: "#1b1b1f" }, tagline: "A platform adventure", website: "playpixel.com", end_card: "full" });
const RIPPLING = Brand.parse({ name: "Rippling", colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" }, fonts: { heading: "Inter", body: "Inter" }, tone: "" });
const copy = (extra: Record<string, string>, cta_url?: string) => ({ headline: "H", cta_text: "Play", ...(cta_url !== undefined ? { cta_url } : {}), extra });

describe("brand-level copy precedence", () => {
  it("a Rippling tagline / website seeded into a non-Rippling project is no override: the brand's values win", () => {
    const c = copy({ tagline: RIPPLING_TAGLINE, end_line: "E" }, "rippling.com");
    expect(brandScopedCopy(c, PIXEL)).toEqual(copy({ end_line: "E" }, "playpixel.com"));
    expect(effectiveTagline(c, PIXEL)).toBe("A platform adventure");
    // No brand: no tagline, no website.
    expect(effectiveTagline(c, NO_BRAND)).toBe("");
    expect(brandScopedCopy(c, NO_BRAND).cta_url).toBeUndefined();
  });
  it("explicit per-project overrides stay (incl. \"\" = hide); Rippling projects are untouched", () => {
    expect(effectiveTagline(copy({ tagline: "Own line" }), PIXEL)).toBe("Own line");
    expect(effectiveTagline(copy({ tagline: "" }), PIXEL)).toBe("");
    expect(brandScopedCopy(copy({}, "Playpixel.com"), PIXEL).cta_url).toBe("Playpixel.com");
    const r = copy({ tagline: RIPPLING_TAGLINE }, "rippling.com");
    expect(brandScopedCopy(r, RIPPLING)).toBe(r);
  });
  it("resolveVariables (bundle) applies the same precedence", () => {
    const m = makeManifest({ brand: PIXEL });
    const m2 = { ...m, brief: { ...m.brief, approved_copy: { ...m.brief.approved_copy, cta_url: "Playpixel.com", extra: { tagline: RIPPLING_TAGLINE } } } };
    expect(resolveVariables(m2, "9:16", {}, new Set(["end_tagline", "cta_url"]))).toEqual({ end_tagline: "A platform adventure", cta_url: "Playpixel.com" });
  });
});

const flat = (rgb: [number, number, number], edge = 0): RegionStats => ({ mean: 0, p10: 0, p90: 0, std: 0, edge, mean_rgb: rgb, p10_rgb: rgb, p90_rgb: rgb, samples: 1 });

describe("ink vs backing", () => {
  it("pickInk: first candidate that reads, else the floor, else the best", () => {
    const c = darkInks("#f59533", "#1b1b1f");
    expect(c[0]).toBe("#f59533");
    const p = pickInk(c, ["#ffffff"], 3);
    expect(p.ok).toBe(true);
    expect(p.index).toBeGreaterThan(0); // orange itself is 2.3:1 on white
    expect(minContrast(p.color, ["#ffffff"])).toBeGreaterThanOrEqual(3);
    expect(pickInk(c, ["#ffffff"], 30, 3).color).toBe(p.color);
    expect(pickInk(c, ["#ffffff"], 30).color).toBe("#111111");
  });
  it("decideTreatment checks the candidate inks against the panel fill, not only the plate", () => {
    // Very busy mid-grey ground → panel; the orange headline would read 2.3:1 on it, the decision picks a darker shade.
    const g = flat([128, 128, 128], 0.3);
    const d = decideTreatment([{ element: "headline", stats: g, dark: darkInks("#f59533", "#1b1b1f"), large: true }, { element: "subhead", stats: g, dark: darkInks("#1b1b1f") }]);
    expect(d.treatment).toBe("panel");
    expect(d.tone).toBe("dark");
    expect(d.inks.headline).not.toBe("#f59533");
    const panel = [Math.round(128 * 0.14 + 255 * 0.86)].map((v) => `#${v.toString(16).repeat(3)}`);
    expect(minContrast(d.inks.headline!, panel)).toBeGreaterThanOrEqual(3);
    expect(minContrast(d.inks.subhead!, panel)).toBeGreaterThanOrEqual(4.5);
    // A single colour keeps the old behaviour (the authored colour, whatever its contrast).
    const one = decideTreatment([{ element: "headline", stats: g, dark: "#f59533", large: true }, { element: "subhead", stats: g, dark: "#1b1b1f" }]);
    expect(one.inks.headline).toBe(one.tone === "dark" ? "#f59533" : "#ffffff");
  });
  it("end-card inks: dark card on a light primary, white card on plum", () => {
    expect(endCardInks(PIXEL).dark).toBe(true);
    expect(endCardInks(RIPPLING).dark).toBe(false);
    // A mid primary (white 3..4.5:1): the small rows go solid white or the card turns dark, never < 4.5:1.
    const mid = endCardInks({ colors: { ...PIXEL.colors, primary: "#e0662a" } });
    expect(Math.min(...[mid.tagline, mid.url].map((c) => minContrast(c, [mid.ground])))).toBeGreaterThanOrEqual(4.5);
  });
  it("inkIssues flags colours below their target on the backing", () => {
    const issues = inkIssues([
      { element: "headline", color: "#f59533", backings: ["#ffffff", "#f4f4f4"], large: true, t: 4.2, t_end: 6.4, backing: "panel 0.86" },
      { element: "subhead", color: "#1b1b1f", backings: ["#ffffff"], t: 4.2 },
      { element: "tagline", color: "#ffffff", backings: ["#f59533"], t: 7.6 },
    ]);
    expect(issues.map((i) => [i.element, i.severity])).toEqual([["headline", "high"], ["tagline", "high"]]);
    expect(issues[0]!.note).toContain("panel 0.86");
  });
});

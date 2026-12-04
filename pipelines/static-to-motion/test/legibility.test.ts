import { describe, expect, it } from "vitest";
import type { Manifest } from "@ripple/core";
import { contrastRatio, endCardInks, inkIssues, minContrast, type Manifest as M } from "@ripple/core";
import { copyBoxes, inkChecks, planLegibility, planVars, productBox, qaBoxes, wrapLines, type Plate } from "../src/legibility";

const brand = {
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" },
  fonts: { heading: "Inter", body: "Inter" }, logo_asset: "logo/rippling-logo.png", tone: "",
} as Manifest["brand"];
const brief = (headline: string, subhead = "", offer = "") =>
  ({ product: "", audience: "", goal: "", approved_copy: { headline, subhead, offer, cta_text: "Go", extra: {} }, claims: [], references: [] }) as unknown as Manifest["brief"];

function plate(w: number, h: number, px: (x: number, y: number) => [number, number, number]): Plate {
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(px(x, y), (y * w + x) * 3);
  return { data, width: w, height: h, channels: 3 };
}
const noise = (x: number, y: number) => ((x * 73856093) ^ (y * 19349663)) & 255;

describe("wrapLines", () => {
  it("greedy word wrap at the glyph estimate", () => {
    // 9:16 headline: 912 px at 116 px * 0.6 em ≈ 13 chars per line.
    expect(wrapLines("Pixel’s San Francisco Platform Adventure", 116, 912, 0.6)).toBe(4);
    expect(wrapLines("Hey there!", 116, 912, 0.6)).toBe(1);
    expect(wrapLines("", 46, 912, 0.53)).toBe(0);
    expect(wrapLines("Supercalifragilisticexpialidocious", 116, 600, 0.6)).toBeGreaterThan(1);
  });
  it("copy boxes stack headline then subhead from the layout's top", () => {
    const b = copyBoxes({ brief: brief("Hello world", "A short line of supporting copy.") }, "9:16");
    expect(b.map((x) => x.element)).toEqual(["headline", "subhead"]);
    expect(b[0]!.rect.y).toBe(330);
    expect(b[1]!.rect.y).toBeGreaterThan(b[0]!.rect.y + b[0]!.rect.h);
  });
});

describe("planLegibility", () => {
  const m = { brief: brief("Pixel’s San Francisco Platform Adventure", "See what wacky adventures Pixel gets up to in San Francisco."), brand };

  it("calm light plate: authored look, template logo logic untouched", () => {
    const p = planLegibility(m, "4:5", plate(400, 720, () => [248, 244, 252]));
    expect(p.vars).toMatchObject({ copy_tone: "dark", copy_treatment: "none", copy_scrim: 0, logo_tone: "auto", logo_backing: false, bg_pos_y: 100 });
    // Authored colours read here, so the inks are exactly the authored ones (pixel-identical render).
    expect(p.vars).toMatchObject({ headline_ink: "#7a005d", copy_ink: "#1b1b1f", kinetic_ink: "#ffffff", kinetic_hl_ink: "#e7afef" });
  });

  it("busy photographic plate: a backing behind the copy and a visible logo", () => {
    const p = planLegibility(m, "1:1", plate(400, 720, (x, y) => { const v = 50 + (noise(x, y) % 170); return [v, v * 0.85, v * 0.6]; }));
    expect(["scrim", "panel"]).toContain(p.vars.copy_treatment);
    expect(p.copy.contrast_after).toBeGreaterThan(p.copy.contrast_raw);
    expect(p.vars.logo_tone).not.toBe("auto");
    expect(p.vars.logo_backing).toBe(true);
  });

  it("prefers a calmer background focus when it removes the need for a backing", () => {
    // Calm sky in the top 45 % of a tall plate, busy scene below: on a wide aspect the bottom anchor puts the copy
    // on the scene, a higher focus puts it on the sky.
    const pl = plate(400, 900, (x, y) => (y < 520 ? [170, 205, 245] : (() => { const v = 40 + (noise(x, y) % 190); return [v, v, v] as [number, number, number]; })()));
    const p = planLegibility({ brief: brief("Big sale", "Short line."), brand }, "1:1", pl);
    expect(p.vars.bg_pos_y).toBeLessThan(100);
  });

  it("QA boost forces the panel", () => {
    const p = planLegibility(m, "9:16", plate(400, 720, () => [250, 250, 250]), { boost: true });
    expect(p.vars.copy_treatment).toBe("panel");
    expect(p.boost).toBe(true);
  });
});

describe("qaBoxes", () => {
  it("colours follow the tone and the product is kept out of the sampled ground", () => {
    const m = { brief: brief("Pixel’s San Francisco Platform Adventure", "See what wacky adventures Pixel gets up to in San Francisco."), brand };
    const dark = qaBoxes(m, "1:1", "product", { copy_tone: "dark" });
    expect(dark.map((b) => b.color)).toEqual(["#7a005d", "#1b1b1f"]);
    expect(qaBoxes(m, "1:1", "product", { copy_tone: "light" }).every((b) => b.color === "#ffffff")).toBe(true);
    const prod = productBox("1:1", false);
    for (const b of dark) if (b.rect.y + b.rect.h > prod.y) expect(b.rect.x + b.rect.w).toBeLessThanOrEqual(prod.x);
    expect(dark[0]!.from).toBeGreaterThan(3);
  });
});

// A light brand primary (a light orange) on the white panel of a busy plate: the 2026-12-01 bug (2.3:1).
const pixel = {
  preset_id: "pixel", name: "Pixel",
  colors: { primary: "#f59533", secondary: "#c48042", accent: "#79b7f7", background: "#fff8f0", text: "#1b1b1f", primary_deep: "#93591f", primary_light: "#f7ac60" },
  fonts: { heading: "Poppins", body: "Poppins" }, tone: "", tagline: "A platform adventure", website: "playpixel.com", end_card: "full",
} as M["brand"];
const busy = (x: number, y: number): [number, number, number] => { const v = 140 + (noise(x, y) % 115); return [v * 0.85, v * 0.92, v]; }; // bright, busy (sky + city)

describe("ink vs backing", () => {
  const m = { brief: brief("Pixel’s San Francisco Platform Adventure", "See what wacky adventures Pixel gets up to in San Francisco."), brand: pixel };

  it("orange headline on a white panel is swapped for a readable brand ink (≥ 3:1 large, ≥ 4.5:1 body)", () => {
    for (const aspect of ["9:16", "4:5", "1:1"] as const) {
      const p = planLegibility(m, aspect, plate(400, 720, busy));
      expect(p.vars.copy_tone).toBe("dark");
      expect(["scrim", "panel"]).toContain(p.vars.copy_treatment);
      expect(contrastRatio("#f59533", "#ffffff")).toBeLessThan(3);
      expect(p.vars.headline_ink).not.toBe("#f59533");
      const checks = inkChecks(m, aspect, "product", p, planVars(p));
      for (const c of checks.filter((c) => c.element === "headline" || c.element === "subhead")) expect(minContrast(c.color, c.backings)).toBeGreaterThanOrEqual(c.large ? 3 : 4.5);
      expect(inkIssues(checks)).toEqual([]);
    }
  });

  it("a headline ink that stays the brand hue: the first darker shade of the primary that reads", () => {
    const p = planLegibility(m, "4:5", plate(400, 720, busy));
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(p.vars.headline_ink.slice(i, i + 2), 16));
    expect(r).toBeGreaterThan(g!); // still orange-brown, not the text colour
    expect(g).toBeGreaterThan(b!);
  });

  it("kinetic lines: white on orange fails, the brand text colour is used; the highlight reads too", () => {
    const p = planLegibility(m, "9:16", plate(400, 720, busy));
    expect(p.vars.kinetic_ink).toBe("#1b1b1f");
    expect(minContrast(p.vars.kinetic_hl_ink, p.kinetic.ground)).toBeGreaterThanOrEqual(3);
    expect(inkIssues(inkChecks(m, "9:16", "reinterpretation", p, planVars(p)))).toEqual([]);
  });

  it("end card on a light primary: dark type everywhere, CTA readable", () => {
    const ec = endCardInks(pixel);
    expect(ec.dark).toBe(true);
    for (const c of [ec.line, ec.tagline, ec.url]) expect(contrastRatio(c, ec.ground)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ec.cta_fg, ec.cta_bg)).toBeGreaterThanOrEqual(3);
    // Rippling plum keeps the authored white card with translucent white small rows.
    const rp = endCardInks(brand);
    expect(rp).toMatchObject({ dark: false, line: "#ffffff" });
    expect(rp.tagline).not.toBe("#ffffff");
  });

  it("QA pre-check catches the old colour: brand orange on the white panel is a high-severity legibility issue", () => {
    const p = planLegibility(m, "4:5", plate(400, 720, busy));
    const old = inkChecks(m, "4:5", "product", p, { ...p.vars, headline_ink: "#f59533" });
    const issues = inkIssues(old);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ element: "headline", kind: "legibility", severity: "high", source: "contrast" });
  });
});

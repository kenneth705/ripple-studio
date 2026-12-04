import { describe, expect, it } from "vitest";
import {
  contrastRatio, coverMap, decideLogo, decideTreatment, regionStats, relLuminance, requiredContrast, LEGIBILITY,
  type ElementGround, type RegionStats,
} from "../src/legibility";

/** w×h RGB buffer from a pixel function. */
function img(w: number, h: number, px: (x: number, y: number) => [number, number, number]) {
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set(px(x, y), (y * w + x) * 3);
  return b;
}
const stats = (px: (x: number, y: number) => [number, number, number]) => regionStats(img(200, 120, px), 200, 120, 3, { x: 0, y: 0, w: 200, h: 120 });
/** Deterministic pseudo-noise so tests never depend on Math.random. */
const noise = (x: number, y: number) => ((x * 73856093) ^ (y * 19349663)) & 255;

const PLUM = "#7a005d";
const INK = "#1b1b1f";
const el = (element: string, s: RegionStats, large = false): ElementGround => ({ element, stats: s, dark: large ? PLUM : INK, large });

describe("contrast math (WCAG)", () => {
  it("black on white is 21:1, same colour is 1:1", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#7a005d", "#7a005d")).toBe(1);
    expect(relLuminance("#ffffff")).toBeCloseTo(1, 6);
  });
  it("brand plum on white passes AA", () => {
    expect(contrastRatio(PLUM, "#ffffff")).toBeGreaterThan(4.5);
  });
  it("texture raises the requirement; calm grounds need the base target", () => {
    expect(requiredContrast(0)).toBe(LEGIBILITY.target);
    expect(requiredContrast(LEGIBILITY.calm_edge)).toBe(LEGIBILITY.target);
    expect(requiredContrast(0.13)).toBeCloseTo(LEGIBILITY.target + LEGIBILITY.edge_penalty * 0.1, 6);
  });
});

describe("regionStats", () => {
  it("flat white: no spread, no edges", () => {
    const s = stats(() => [255, 255, 255]);
    expect(s.std).toBeCloseTo(0, 6);
    expect(s.edge).toBe(0);
    expect(s.p10).toBeCloseTo(1, 5);
  });
  it("a smooth gradient has tonal spread but no edges (not busy)", () => {
    const s = stats((x) => [255 - x / 2, 255 - x / 2, 255]);
    expect(s.std).toBeGreaterThan(0.05);
    expect(s.edge).toBeLessThan(0.01);
  });
  it("noisy photo-like ground is edge-dense", () => {
    const s = stats((x, y) => { const v = noise(x, y); return [v, v, v]; });
    expect(s.edge).toBeGreaterThan(LEGIBILITY.busy_edge);
  });
});

describe("decideTreatment", () => {
  it("calm light ground keeps the authored look (dark type, no backing)", () => {
    const g = stats(() => [250, 247, 252]);
    const d = decideTreatment([el("headline", g, true), el("subhead", g)]);
    expect(d).toMatchObject({ tone: "dark", treatment: "none", strength: 0 });
  });
  it("a smooth gradient (Rippling demo grounds) stays untouched", () => {
    const g = stats((x) => [255 - x / 3, 240 - x / 3, 250]);
    expect(decideTreatment([el("headline", g, true), el("subhead", g)]).treatment).toBe("none");
  });
  it("very busy mid-tone ground gets a panel", () => {
    const g = stats((x, y) => { const v = 60 + (noise(x, y) % 160); return [v, v * 0.9, v * 0.7]; });
    const d = decideTreatment([el("headline", g, true), el("subhead", g)]);
    expect(d.treatment).toBe("panel");
    expect(d.strength).toBeGreaterThan(0.7);
    expect(d.contrast_after).toBeGreaterThan(d.contrast_raw);
  });
  it("moderately textured ground gets a scrim no weaker than min_scrim that reaches the requirement", () => {
    // Light ground with sparse structure (edge density between calm and very busy).
    const g = stats((x, y) => ((x % 12 < 1 || y % 14 < 1) ? [120, 130, 150] : [205, 215, 230]));
    expect(g.edge).toBeGreaterThan(LEGIBILITY.calm_edge);
    expect(g.edge).toBeLessThan(LEGIBILITY.busy_edge);
    const d = decideTreatment([el("headline", g, true), el("subhead", g)]);
    expect(["scrim", "shadow"]).toContain(d.treatment);
    if (d.treatment === "scrim") {
      expect(d.strength).toBeGreaterThanOrEqual(LEGIBILITY.min_scrim);
      expect(d.strength).toBeLessThanOrEqual(LEGIBILITY.max_scrim);
    }
  });
  it("dark calm ground switches to light type", () => {
    const g = stats((x, y) => { const v = 20 + (noise(x, y) % 30); return [v, v, v + 10]; });
    const d = decideTreatment([el("headline", g, true), el("subhead", g)]);
    expect(d.tone).toBe("light");
  });
  it("QA boost forces the panel even on a calm ground", () => {
    const g = stats(() => [250, 250, 250]);
    expect(decideTreatment([el("subhead", g)], { min_treatment: "panel" }).treatment).toBe("panel");
  });
  it("the worst element decides (a calm headline does not hide a busy subhead)", () => {
    const calm = stats(() => [230, 240, 255]);
    const busy = stats((x, y) => { const v = 60 + (noise(x, y) % 160); return [v, v, v]; });
    expect(decideTreatment([el("headline", calm, true), el("subhead", busy)]).treatment).not.toBe("none");
  });
});

describe("decideLogo", () => {
  it("plum logo on a calm light ground stays the brand mark, no backing", () => {
    expect(decideLogo(stats(() => [252, 250, 255]), { brand: PLUM })).toMatchObject({ tone: "brand", backing: false });
  });
  it("busy dark ground: white logo with a backing", () => {
    const g = stats((x, y) => { const v = 30 + (noise(x, y) % 120); return [v, v * 0.8, v * 0.6]; });
    expect(decideLogo(g, { brand: PLUM })).toMatchObject({ tone: "inverse", backing: true });
  });
});

describe("coverMap (object-fit: cover)", () => {
  it("bottom-anchored cover maps the frame's bottom edge to the image's bottom edge", () => {
    const m = coverMap({ w: 1000, h: 2000 }, { x: 0, y: 0, w: 1080, h: 1080 }, { x: 50, y: 100 });
    const r = m.toImage({ x: 0, y: 1079, w: 1080, h: 1 });
    expect(r.y + r.h).toBeCloseTo(2000, 0);
    expect(r.w).toBeCloseTo(1000, 0);
  });
});

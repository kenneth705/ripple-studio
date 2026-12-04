/** Import backings (panel detection), text overlap, ink guarantee and the design-project QA target. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { Asset, inkIssues, type Manifest } from "@ripple/core";
import { campaignDesignSchema } from "@ripple/design";
import { findPanel, groundOf, inkFor, mergePanels, stackTextSlots, type RawPixels } from "../src/design-grounds";
import { designReviewTarget } from "../src/design-review";
import { makeManifest } from "../src/fixtures";
import { assignRegions } from "../src/to-design";

const W = 400, H = 700;
type Rgb = [number, number, number];

/** Synthetic static: vertical plum gradient page, optional rounded card, dark "text" bars, white headline bars. */
function paint(o: { card?: { x: number; y: number; w: number; h: number; r: number; c: Rgb }; bars: { x: number; y: number; w: number; h: number; c: Rgb }[] }): RawPixels {
  const data = Buffer.alloc(W * H * 3);
  const set = (x: number, y: number, c: Rgb) => data.set(c, (y * W + x) * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, [Math.round(91 - (30 * y) / H), 0, Math.round(59 - (20 * y) / H)]);
  const k = o.card;
  if (k)
    for (let y = k.y; y < k.y + k.h; y++)
      for (let x = k.x; x < k.x + k.w; x++) {
        const cx = Math.min(Math.max(x, k.x + k.r), k.x + k.w - k.r), cy = Math.min(Math.max(y, k.y + k.r), k.y + k.h - k.r);
        if (Math.hypot(x - cx, y - cy) <= k.r) set(x, y, k.c);
      }
  for (const b of o.bars) for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) set(x, y, b.c);
  return { data, width: W, height: H };
}
const DARK: Rgb = [27, 27, 27];
const WHITE: Rgb = [255, 255, 255];
const lines = (x: number, y: number, n: number, c: Rgb) => Array.from({ length: n }, (_, i) => ({ x, y: y + i * 22, w: 180, h: 12, c }));

describe("findPanel", () => {
  const card = { x: 50, y: 200, w: 300, h: 380, r: 24, c: [254, 254, 254] as Rgb };
  const px = paint({ card, bars: [...lines(80, 230, 4, DARK), ...lines(80, 340, 5, DARK), { x: 80, y: 540, w: 120, h: 14, c: [118, 4, 65] }] });

  it("finds the card a paragraph sits on: extent, colour and corner radius", () => {
    const p = findPanel(px, { left: 80, top: 230, width: 180, height: 78 }, { ink: "#1b1b1b" })!;
    expect(p).toBeDefined();
    expect(p.color).toBe("#FEFEFE");
    expect(Math.abs(p.rect.left - card.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(p.rect.top - card.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(p.rect.width - card.w)).toBeLessThanOrEqual(3);
    expect(Math.abs(p.rect.height - card.h)).toBeLessThanOrEqual(3);
    expect(p.radius).toBeGreaterThan(12);
    expect(p.radius).toBeLessThan(40);
  });

  it("finds the same card from the logo and from each paragraph (merged into one panel)", () => {
    const a = findPanel(px, { left: 80, top: 340, width: 180, height: 100 }, { ink: "#1b1b1b" })!;
    const b = findPanel(px, { left: 80, top: 540, width: 120, height: 14 })!;
    const c = findPanel(px, { left: 80, top: 230, width: 180, height: 78 })!;
    expect(mergePanels([a, b, c])).toHaveLength(1);
  });

  it("no panel for text on the page background (a gradient floods the frame)", () => {
    const page = paint({ bars: lines(40, 60, 2, WHITE) });
    expect(findPanel(page, { left: 40, top: 60, width: 180, height: 34 }, { ink: "#ffffff" })).toBeUndefined();
  });

  it("no panel for a soft colour patch without an edge", () => {
    const data = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const v = Math.round(255 * Math.min(1, Math.hypot(x - 200, y - 350) / 260));
      data.set([v, v, 255], (y * W + x) * 3);
    }
    expect(findPanel({ data, width: W, height: H }, { left: 170, top: 330, width: 60, height: 40 })).toBeUndefined();
  });
});

describe("text layers never overlap", () => {
  it("each OCR line belongs to one block (the paragraph boundary line is not claimed twice)", () => {
    // Real numbers from the Earbuds letter ad (1332×2368): offer and body analysis boxes, the line between them.
    const offer = { left: 244, top: 907, width: 491, height: 215 };
    const body = { left: 244, top: 1151, width: 474, height: 277 };
    const thankYou = { left: 240, top: 1076, width: 474, height: 47 };
    const seeHow = { left: 240, top: 1147, width: 354, height: 50 };
    expect(assignRegions([thankYou, seeHow], [offer, body], 1332, 2368)).toEqual([0, 1]);
  });

  it("trims a box's slack, and pushes the next block down when its lines reach into it", () => {
    const [a, b] = stackTextSlots([
      { box: { left: 0, top: 0, width: 200, height: 130 }, fontPx: 20, lineHeight: 1.2, lines: 4 }, // renders 96 px
      { box: { left: 0, top: 110, width: 200, height: 50 }, fontPx: 20, lineHeight: 1.2, lines: 2 },
    ]);
    expect(b!.top).toBe(110); // only slack overlapped: next block stays
    expect(a!.top + a!.height).toBeLessThanOrEqual(b!.top);
    const [c, d] = stackTextSlots([
      { box: { left: 0, top: 0, width: 200, height: 60 }, fontPx: 20, lineHeight: 1.5, lines: 4 }, // renders 120 px
      { box: { left: 50, top: 100, width: 200, height: 50 }, fontPx: 20, lineHeight: 1.2, lines: 2 },
    ]);
    expect(d!.top).toBe(120);
    expect(c!.height).toBe(120);
  });

  it("leaves side-by-side columns alone", () => {
    const [a, b] = stackTextSlots([
      { box: { left: 0, top: 0, width: 100, height: 100 }, fontPx: 20, lineHeight: 1.2, lines: 4 },
      { box: { left: 120, top: 20, width: 100, height: 100 }, fontPx: 20, lineHeight: 1.2, lines: 4 },
    ]);
    expect(b!.top).toBe(20);
    expect(a!.height).toBe(100);
  });
});

describe("ink guarantee", () => {
  it("a shape under the text is its ground; dark text on a dark plate flips light, on a panel it stays", () => {
    const plateImg = { data: Buffer.alloc(108 * 192 * 3, 0x30), width: 108, height: 192, channels: 3 };
    const plate = { id: "plate", kind: "image", role: "plate", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, fit: "cover" };
    const panel = { id: "panel", kind: "shape", role: "shape", z: 1, box: { x: 10, y: 10, w: 80, h: 50 }, style: { background: "#FEFEFE" } };
    const onPanel = { id: "body", kind: "text", role: "other", z: 2, box: { x: 15, y: 20, w: 50, h: 10 }, style: { color: "#1B1B1B", fontSize: 2 } };
    const offPanel = { ...onPanel, id: "sign", box: { x: 15, y: 70, w: 50, h: 10 } };
    const all = [plate, panel, onPanel, offPanel];
    const g1 = groundOf(all, onPanel, { width: 1080, height: 1920 }, { layer: plate, img: plateImg }, "#000000");
    expect(g1).toMatchObject({ kind: "shape", colors: ["#FEFEFE"] });
    expect(inkFor("#1B1B1B", g1.colors, 4.5).changed).toBe(false);
    const g2 = groundOf(all, offPanel, { width: 1080, height: 1920 }, { layer: plate, img: plateImg }, "#000000");
    expect(g2.kind).toBe("plate");
    expect(inkFor("#1B1B1B", g2.colors, 4.5, "#1b1b1f")).toMatchObject({ changed: true, color: "#FFFFFF" });
  });
});

describe("design-project QA target", () => {
  it("dark copy on a dark plate is a high ink issue; the same copy on a panel passes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stm-design-qa-"));
    await fs.mkdir(path.join(dir, "assets"), { recursive: true });
    await sharp({ create: { width: 108, height: 192, channels: 3, background: "#5b003b" } }).png().toFile(path.join(dir, "assets/plate.png"));
    await sharp({ create: { width: 60, height: 12, channels: 4, background: "#760441" } }).png().toFile(path.join(dir, "assets/logo.png"));
    const asset = (id: string, p: string) => Asset.parse({ id, role: id, kind: "image", endpoint_id: "local:test", input: {}, input_hash: "a".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path: p });
    const layer = (o: Record<string, unknown>) => ({ rotation: 0, opacity: 1, visible: true, fit: "cover", style: {}, motion: { start: 0, end: 6, enter: { preset: "fade", at: 0.5, dur: 0.6, ease: "out" } }, ...o });
    const design = (panel: boolean) => campaignDesignSchema.parse({
      format: "campaign-design-v1", mechanism: "test", seed: 1, fps: 30, duration: 6, background: { color: "#5B003B" }, base: { width: 1080, height: 1920 },
      fonts: [{ family: "Inter", system: true }],
      layers: [
        layer({ id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate" } }),
        ...(panel ? [layer({ id: "panel", role: "shape", kind: "shape", z: 1, box: { x: 10, y: 30, w: 80, h: 50 }, style: { background: "#FEFEFE", borderRadius: 3 } })] : []),
        layer({ id: "body", role: "other", kind: "text", z: 2, box: { x: 15, y: 35, w: 60, h: 10 }, text: "See how Rippling replaces tools", style: { color: "#1B1B1B", fontSize: 3 } }),
        layer({ id: "logo", role: "logo", kind: "image", z: 3, box: { x: 15, y: 70, w: 20, h: 2 }, fit: "contain", src: { revisionId: "logo" } }),
      ],
    });
    const base = makeManifest({ ad: "product-offer", treatment: "subtle", aspects: ["9:16"] });
    const m = (panel: boolean): Manifest => ({ ...base, design: design(panel), composition: { ...base.composition, template: "design" }, assets: [asset("plate", "assets/plate.png"), asset("logo", "assets/logo.png")] });
    const bad = await designReviewTarget(m(false), "9:16", dir);
    const highs = inkIssues(bad.inks!).filter((i) => i.severity === "high").map((i) => i.element);
    expect(highs).toEqual(expect.arrayContaining(["body text", "logo"]));
    expect(bad.context).toContain("See how Rippling");
    const good = await designReviewTarget(m(true), "9:16", dir);
    expect(inkIssues(good.inks!)).toEqual([]);
    expect(good.boxes).toEqual([]); // text on a panel: checked by its ink, not the rendered-frame heuristic
  });
});

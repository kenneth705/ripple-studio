/** staticToDesign on a synthetic analysed + generated project (local files only, no fal). */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { Asset, type Manifest } from "@ripple/core";
import { makeManifest } from "../src/fixtures";
import { alphaBox, findPill, locateSourceInPlate, staticToDesign } from "../src/to-design";
import { parseAnalysis } from "../src/analysis";

const W = 400, H = 500;
let dir: string;
let m: Manifest;

const rect = (w: number, h: number, c: string) => sharp({ create: { width: w, height: h, channels: 4, background: c } }).png().toBuffer();
const asset = (id: string, role: string, local_path: string, input: Record<string, unknown> = {}, output?: unknown): Asset =>
  Asset.parse({ id, role, kind: local_path ? "image" : "text", endpoint_id: "local:test", input, input_hash: "a".repeat(64), status: "succeeded", created_at: new Date().toISOString(), ...(local_path ? { local_path } : {}), ...(output ? { output } : {}) });

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "stm-to-design-"));
  await fs.mkdir(path.join(dir, "assets/gen"), { recursive: true });
  const w = (f: string, b: Buffer) => fs.writeFile(path.join(dir, "assets/gen", f), b);
  // Source: vertical gradient-ish bands so the plate match has structure; logo bar bottom-left; product box.
  const bands = await sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } })
    .composite([
      { input: await rect(W, 120, "#f0c080"), left: 0, top: 200 },
      { input: await rect(W, 60, "#8c005e"), left: 0, top: 420 },
    ])
    .png().toBuffer();
  const source = await sharp(bands).composite([{ input: await rect(120, 20, "#6a004f"), left: 30, top: 460 }, { input: await rect(100, 140, "#dddddd"), left: 250, top: 300 }]).png().toBuffer();
  await w("src.png", source);
  await w("plate_input.png", bands);
  // Plate: the bands extended to 9:16 (400×711) with the source placed 100 px down.
  const plate = await sharp({ create: { width: 400, height: 711, channels: 3, background: "#ffffff" } }).composite([{ input: bands, left: 0, top: 100 }, { input: await rect(400, 111, "#8c005e"), left: 0, top: 600 }]).png().toBuffer();
  await w("plate.png", plate);
  // Product crop rect 240,290 120×160; raw cutout = crop size with the object at (10,10) 100×140.
  const raw = await sharp({ create: { width: 120, height: 160, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: await rect(100, 140, "#dddddd"), left: 10, top: 10 }]).png().toBuffer();
  await w("raw.png", raw);
  await w("cut.png", await sharp(raw).extract({ left: 4, top: 4, width: 112, height: 152 }).png().toBuffer());
  await w("logo.png", await rect(124, 24, "#6a004f"));
  m = makeManifest({ ad: "product-offer", treatment: "subtle", aspects: ["4:5"] });
  m = {
    ...m,
    analysis: {
      layers: parseAnalysis({
        aspect: "4:5", background: { description: "", colors: ["#ffffff"] }, palette: ["#6a004f", "#f0c080"],
        text_blocks: [
          { text: "Hey there! 👋", role: "headline", bbox: [75, 40, 600, 120], font_size_px: 40, font_weight: 800, color: "#6a004f" },
          { text: "A free pair of Earbuds after your demo.", role: "subhead", bbox: [75, 140, 700, 220], color: "#000000" },
        ],
        products: [{ name: "Earbuds", bbox: [600, 580, 900, 880] }],
        logo: { text: "RIPPLING", bbox: [75, 920, 375, 960] },
      }),
      source: { reference_id: "product-offer", upscaled_asset_id: "up", width: W, height: H },
      model: { endpoint_id: "x" }, warnings: [],
    },
    assets: [
      asset("up", "source_upscaled", "assets/gen/src.png"),
      asset("crop", "product_crop", "assets/gen/src.png", { rect: { left: 240, top: 290, width: 120, height: 160 } }),
      asset("raw", "product_cutout_raw", "assets/gen/raw.png"),
      asset("cut", "product_cutout", "assets/gen/cut.png"),
      asset("logo", "logo_cutout", "assets/gen/logo.png", { rect: { left: 28, top: 458, width: 124, height: 24 } }),
      asset("pin", "plate_input", "assets/gen/plate_input.png"),
      asset("plate", "background_plate", "assets/gen/plate.png"),
      asset("ocr", "text_regions", "", {}, { results: { quad_boxes: [{ x: 30, y: 22, w: 200, h: 36, label: "Hey there!" }] } }),
    ],
  };
});

describe("staticToDesign", () => {
  it("alphaBox finds the opaque area", async () => {
    expect(await alphaBox(path.join(dir, "assets/gen/raw.png"))).toEqual({ left: 10, top: 10, width: 100, height: 140 });
  });

  it("locates the source inside the outpainted plate", async () => {
    const loc = await locateSourceInPlate(path.join(dir, "assets/gen/plate.png"), path.join(dir, "assets/gen/plate_input.png"));
    expect(loc.rect.top).toBeGreaterThan(90);
    expect(loc.rect.top).toBeLessThan(110);
    expect(loc.rect.height).toBe(500);
  });

  it("builds plate, product, text and logo layers at the located boxes", async () => {
    const r = await staticToDesign(m, { projectDir: dir, fontAssets: [{ family: "Inter", revisionId: "font-inter" }] });
    const L = (id: string) => r.design.layers.find((l) => l.id === id)!;
    expect(r.design.base).toEqual({ width: 1080, height: 1350 });
    expect(r.aspects).toEqual(["4:5", "9:16"]);
    expect(L("plate").box.y).toBeCloseTo(-20, 0); // 100 px of a 500 px source
    expect(L("plate").box.h).toBeCloseTo(142.2, 0);
    // Product: raw alpha 10..110 inside crop at 240 → 250..350 (+6 px trim margin each side)
    expect(L("product").box.x).toBeCloseTo((244 / W) * 100, 1);
    expect(L("product").box.w).toBeCloseTo((112 / W) * 100, 1);
    expect(L("product").src?.revisionId).toBe("cut");
    expect(L("headline").text).toBe("Hey there! 👋");
    expect(L("headline").style.fontWeight).toBe(800);
    expect(L("headline").style.fontSize).toBeCloseTo((36 / 1.12 / W) * 100, 1);
    expect(L("subhead").role).toBe("subhead");
    expect(L("logo").box.x).toBeCloseTo((28 / W) * 100, 0);
    expect(r.design.variants.tall?.layers.headline?.box?.y).toBeGreaterThan(L("headline").box.y);
    expect(r.assetIds.sort()).toEqual(["cut", "font-inter", "logo", "plate"]);
    expect(r.design.layers.every((l) => l.id === "plate" || l.motion?.enter)).toBe(true);
  });
});

describe("findPill (button background the clean plate erased)", () => {
  const W = 400, H = 200;
  const img = (draw: (x: number, y: number) => [number, number, number]) => {
    const data = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data.set(draw(x, y), (y * W + x) * 3);
    return { data, width: W, height: H };
  };
  const text = { left: 60, top: 90, width: 120, height: 20 };
  // Purple pill 40..260 × 70..130 with a dark arrow at 220..230, dark text inside, on a near-black page.
  const button = img((x, y) => {
    const inPill = x >= 40 && x < 260 && y >= 70 && y < 130;
    if (!inPill) return [9, 8, 13];
    if ((x >= text.left && x < text.left + text.width && y >= text.top && y < text.top + text.height && x % 7 < 3) || (x >= 220 && x < 230 && y >= 95 && y < 105)) return [9, 8, 13];
    return [167, 139, 250];
  });

  it("recovers the pill rect and colour, stepping over the arrow icon", () => {
    const p = findPill(button, text, "#09080D")!;
    expect(p.color).toBe("#A78BFA");
    expect(p.rect.left).toBeCloseTo(40, -1);
    expect(p.rect.left + p.rect.width).toBeCloseTo(259, -1);
    expect(p.rect.top).toBeCloseTo(70, -1);
    expect(p.rect.height).toBeCloseTo(59, -1);
  });

  it("returns nothing for text on the page background or on a photo", () => {
    expect(findPill(img(() => [9, 8, 13]), text, "#FFFFFF")).toBeUndefined();
    expect(findPill(img((x, y) => [(x * 37) % 255, (y * 53) % 255, (x * y) % 255]), text, "#FFFFFF")).toBeUndefined();
  });
});

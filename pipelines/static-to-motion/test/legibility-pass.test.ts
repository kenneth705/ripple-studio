/** Busy-background legibility, outlined buttons, and the master-gate repair ops (fixtures: busy rings, white logo). */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { applyDesignOps, campaignDesignSchema } from "@ripple/design";
import type { Manifest } from "@ripple/core";
import { findOutline, legibilityPass, loadImg, type LegibilityLayer } from "../src/design-grounds";
import { ensureDesignLegibility, estimateTextHeight } from "../src/design-still-qa";

const W = 540, H = 960;
const busy = () => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#000"/>${Array.from({ length: 40 }, (_, i) => `<rect x="0" y="${i * 24}" width="${W}" height="6" fill="#fff"/>`).join("")}</svg>`);
const calm = () => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#000"/></svg>`);

async function plateImg(svg: Buffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "leg-"));
  const f = path.join(dir, "plate.png");
  await sharp(svg).png().toFile(f);
  return { file: f, img: await loadImg(f, 540) };
}
const plateLayer = { id: "plate", kind: "image", role: "plate", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, fit: "cover" };
const text = (color: string): LegibilityLayer => ({ id: "headline", kind: "text", role: "headline", z: 1, box: { x: 10, y: 10, w: 80, h: 10 }, text: "Hello there", style: { color, fontSize: 6 } });

describe("legibilityPass", () => {
  it("keeps the source's own colour on a calm dark plate", async () => {
    const { img } = await plateImg(calm());
    const r = legibilityPass([plateLayer, text("#1B1B1F")], { frame: { width: 1080, height: 1920 }, plate: { layer: plateLayer, img }, background: "#000000", sourceInks: { headline: "#EFFA41" } });
    expect(r.layers.find((l) => l.id === "headline")!.style!.color).toBe("#EFFA41");
    expect(r.backings).toEqual([]);
  });

  it("adds a backing panel under text on a busy plate (stripes: no ink reads on both)", async () => {
    const { img } = await plateImg(busy());
    const r = legibilityPass([plateLayer, text("#FFFFFF")], { frame: { width: 1080, height: 1920 }, plate: { layer: plateLayer, img }, background: "#000000", brand: { primary: "#7A005D" } });
    expect(r.backings).toEqual(["headline-backing"]);
    const back = r.layers.find((l) => l.id === "headline-backing")!;
    const head = r.layers.find((l) => l.id === "headline")!;
    expect(back.z).toBeLessThan(head.z);
    expect(back.style!.background).toBe("#7A005D"); // white reads on the brand colour: brand panel, ink kept
    expect(head.style!.color).toBe("#FFFFFF");
  });

  it("reports the logo tone the ground needs", async () => {
    const { img } = await plateImg(calm());
    const logo: LegibilityLayer = { id: "logo", kind: "image", role: "logo", z: 2, box: { x: 60, y: 80, w: 30, h: 5 } };
    const r = legibilityPass([plateLayer, logo], { frame: { width: 1080, height: 1920 }, plate: { layer: plateLayer, img }, background: "#000000", logoInks: { logo: "#111111" } });
    expect(r.logos).toEqual([expect.objectContaining({ id: "logo", tone: "light", reads: false })]);
  });
});

describe("findOutline", () => {
  it("finds a white-outlined pill around a label on black", async () => {
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="100%" height="100%" fill="#000"/><rect x="50" y="50" width="300" height="90" rx="45" fill="none" stroke="#fff" stroke-width="4"/><rect x="120" y="82" width="160" height="26" fill="#fff"/></svg>`);
    const { data, info } = await sharp(svg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const o = findOutline({ data, width: info.width, height: info.height }, { left: 120, top: 82, width: 160, height: 26 }, "#FFFFFF");
    expect(o).toBeDefined();
    expect(o!.color).toBe("#FFFFFF");
    expect(o!.fill).toBe("#000000");
    expect(Math.abs(o!.rect.left - 48)).toBeLessThan(6);
    expect(Math.abs(o!.rect.width - 304)).toBeLessThan(10);
  });

  it("returns nothing for plain text on the page", async () => {
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="100%" height="100%" fill="#000"/><rect x="120" y="82" width="160" height="26" fill="#fff"/></svg>`);
    const { data, info } = await sharp(svg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(findOutline({ data, width: info.width, height: info.height }, { left: 120, top: 82, width: 160, height: 26 }, "#FFFFFF")).toBeUndefined();
  });
});

describe("ensureDesignLegibility", () => {
  it("backs an invisible white logo on a white plate in every size and shrinks overflowing text", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gate-"));
    await fs.mkdir(path.join(dir, "assets"), { recursive: true });
    await sharp({ create: { width: 540, height: 960, channels: 3, background: "#ffffff" } }).png().toFile(path.join(dir, "assets/plate.png"));
    await sharp({ create: { width: 200, height: 60, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toFile(path.join(dir, "assets/logo.png"));
    const design = campaignDesignSchema.parse({
      format: "campaign-design-v1", mechanism: "test", seed: 1, fps: 30, duration: 6, background: { color: "#FFFFFF" }, base: { width: 1080, height: 1920 },
      fonts: [{ family: "Inter", system: true }],
      layers: [
        { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a" }, fit: "cover" },
        { id: "headline", role: "headline", kind: "text", z: 1, box: { x: 8, y: 10, w: 84, h: 6 }, text: "Readable", style: { color: "#111111", fontSize: 8 } },
        { id: "logo", role: "logo", kind: "image", z: 2, box: { x: 60, y: 85, w: 30, h: 5 }, src: { revisionId: "logo-a" }, fit: "contain" },
      ],
    });
    const asset = (id: string, file: string) => ({ id, kind: "image", role: id.startsWith("logo") ? "logo_cutout" : "background_plate", endpoint_id: "local:test", input: {}, input_hash: "0".repeat(64), references: [], depends_on: [], output_url: null, local_path: file, latency_ms: 0, status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false });
    const m = { id: "p", brand: { name: "Brand", colors: { primary: "#7A005D", secondary: "#FFFFFF", accent: "#F0A030", background: "#FFFFFF", text: "#1B1B1F" } }, assets: [asset("plate-a", "assets/plate.png"), asset("logo-a", "assets/logo.png")], design } as unknown as Manifest;
    const r = await ensureDesignLegibility(m, { projectDir: dir, issues: [{ t: 5, element: "headline", kind: "fit", severity: "high", source: "layout", note: 'text "Readable" overflows its box (spills bottom 12px)' }] });
    const d = applyDesignOps(design, r.ops);
    const back = d.layers.find((l) => l.id === "logo-backing")!;
    expect(back.style.background).toBe("#7A005D");
    expect(back.z).toBeLessThan(d.layers.find((l) => l.id === "logo")!.z);
    expect(d.layers.find((l) => l.id === "headline")!.style.fontSize).toBeLessThan(8);
    expect(r.applied.join(" ")).toMatch(/logo/);
  });

  it("estimates wrapped text height", () => {
    expect(estimateTextHeight("one two three four", 10000, 40)).toBeCloseTo(48);
    expect(estimateTextHeight("one two three four", 120, 40)).toBeGreaterThan(48 * 2);
  });
});

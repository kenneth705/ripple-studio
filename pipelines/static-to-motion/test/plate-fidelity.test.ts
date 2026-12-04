/** Plate fidelity (inverted / drifted / dropped graphics) on synthetic statics shaped like a real competitor-ad failure. */
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { checkPlateFidelity, deterministicPlate } from "../src/plate-fidelity";
import type { PixelRect } from "../src/image";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const W = 400, H = 760;
const rings = (stroke: string) => Array.from({ length: 6 }, (_, i) => `<circle cx="200" cy="520" r="${40 + i * 36}" fill="none" stroke="${stroke}" stroke-width="3" stroke-dasharray="8 6"/>`).join("");
const pills = (fill: string) => [[60, 420], [230, 470], [110, 560], [250, 600]].map(([x, y]) => `<rect x="${x}" y="${y}" width="90" height="28" rx="14" fill="${fill}"/><circle cx="${x! + 14}" cy="${y! + 14}" r="8" fill="#d00"/>`).join("");
const svg = (body: string, bg = "#000") => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="${bg}"/>${body}</svg>`);
// Copy: headline + subhead (yellow / white text bars) top-left; excluded from the comparison.
const TEXT: PixelRect[] = [{ left: 20, top: 120, width: 300, height: 40 }, { left: 20, top: 170, width: 300, height: 90 }];
const copy = `<rect x="24" y="126" width="280" height="28" fill="#effa41"/><rect x="24" y="176" width="260" height="20" fill="#fff"/><rect x="24" y="206" width="240" height="20" fill="#fff"/>`;

let SOURCE: Buffer;
beforeAll(async () => {
  SOURCE = await sharp(svg(rings("#fff") + pills("#fff") + copy)).png().toBuffer();
});

describe("checkPlateFidelity", () => {
  it("passes a faithful plate outpainted to 9:16 (source at an offset)", async () => {
    const clean = await sharp(svg(rings("#fff") + pills("#fff"))).png().toBuffer();
    const tall = await sharp(clean).extend({ top: 20, bottom: 60, left: 0, right: 0, background: "#000" }).png().toBuffer();
    const c = await checkPlateFidelity(SOURCE, tall, TEXT);
    expect(c.ok).toBe(true);
    expect(c.align.fit).toBe("width");
    expect(Math.abs(c.align.top - 20)).toBeLessThan(12);
  });

  it("rejects an inverted plate (white page, black rings)", async () => {
    const inverted = await sharp(svg(rings("#000") + pills("#000"), "#fff")).png().toBuffer();
    const c = await checkPlateFidelity(SOURCE, inverted, TEXT);
    expect(c.ok).toBe(false);
    expect(c.verdict).toBe("inverted");
    expect(c.reason).toMatch(/inverted/);
  });

  it("rejects a plate that dropped the non-text graphics (pills gone)", async () => {
    const noPills = await sharp(svg(rings("#fff"))).png().toBuffer();
    const c = await checkPlateFidelity(SOURCE, noPills, TEXT);
    expect(c.ok).toBe(false);
    expect(c.verdict).toBe("dropped_graphics");
    expect(c.dropped.length).toBeGreaterThanOrEqual(3);
  });

  it("rejects a plate in other colours", async () => {
    const purple = await sharp(svg(rings("#fff") + pills("#fff"), "#6a2bd8")).png().toBuffer();
    const c = await checkPlateFidelity(SOURCE, purple, TEXT);
    expect(c.ok).toBe(false);
    expect(["drifted", "inverted"]).toContain(c.verdict);
  });

  it("the deterministic fallback (source with the copy filled in) passes and has no copy left", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "plate-"));
    const src = path.join(dir, "src.png");
    await fs.writeFile(src, SOURCE);
    const det = await deterministicPlate(src, TEXT);
    const c = await checkPlateFidelity(SOURCE, det, TEXT);
    expect(c.ok).toBe(true);
    const { data } = await sharp(det).extract({ left: 30, top: 130, width: 200, height: 20 }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(Math.max(...data)).toBeLessThan(60); // the yellow headline bar is gone (filled with the black page)
  });
});

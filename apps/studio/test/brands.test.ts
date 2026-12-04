import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { NO_BRAND } from "@ripple/core/brand";
import { copyForBrand, isFullBrand, nextBrand } from "@/lib/brand-change";
import { sniffBrandFile, whiteRaster } from "@/lib/brands";
import { generationImpact } from "@/lib/impact";
import { Brand as BrandSchema, Manifest, type Brand, type Workflow } from "@ripple/core/schema";
import { SEED_PROJECTS } from "@/lib/seeds";

const now = new Date().toISOString();
const makeStudioManifest = (w: Workflow) =>
  Manifest.parse({ schema_version: 1, id: "p", created_at: now, updated_at: now, ...SEED_PROJECTS[w], brand: SEED_PROJECTS[w].brand ?? PIXEL, composition: { template: w } });

const RIPPLING = BrandSchema.parse({
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-logo.png",
  tone: "t",
});
const PIXEL: Brand = { ...NO_BRAND, preset_id: "pixel", name: "Pixel", tagline: "A platform adventure", website: "playpixel.com", end_card: "full" };

describe("applying a brand to a project", () => {
  it("a complete brand replaces; a partial one merges", () => {
    expect(isFullBrand(PIXEL)).toBe(true);
    expect(nextBrand(RIPPLING, PIXEL as unknown as Record<string, unknown>, PIXEL)).toEqual(PIXEL);
    // The replaced brand drops the old logo instead of inheriting it.
    expect(nextBrand(RIPPLING, PIXEL as unknown as Record<string, unknown>, PIXEL).logo_asset).toBeUndefined();
    const toneOnly = nextBrand(RIPPLING, { tone: "new" }, { tone: "new" });
    expect(toneOnly).toMatchObject({ name: "Rippling", tone: "new", logo_asset: "logo/rippling-logo.png" });
  });
  it("copy that repeated the old brand's tagline / website follows the new brand; typed copy stays", () => {
    const copy = { headline: "H", cta_text: "Play", cta_url: "rippling.com", extra: { tagline: RIPPLING.tagline!, end_line: "E" } };
    const out = copyForBrand(copy, RIPPLING, PIXEL);
    expect(out.extra).toEqual({ end_line: "E" });
    expect(out.cta_url).toBe("playpixel.com");
    const typed = copyForBrand({ ...copy, cta_url: "Playpixel.com", extra: { tagline: "Mine" } }, RIPPLING, PIXEL);
    expect(typed).toMatchObject({ cta_url: "Playpixel.com", extra: { tagline: "Mine" } });
    expect(copyForBrand(copy, RIPPLING, RIPPLING)).toBe(copy);
  });
  it("the studio's cost preview says a brand swap generates nothing", () => {
    for (const w of ["static-to-motion", "localized-broll", "ugc"] as const) expect(generationImpact(makeStudioManifest(w), { brand: PIXEL })).toBeNull();
  });
});

describe("brand file ingest helpers", () => {
  const ascii = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
  it("sniffs logos and fonts by content, not name", () => {
    expect(sniffBrandFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(24).fill(0)]))).toEqual({ kind: "png" });
    expect(sniffBrandFile(ascii('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toEqual({ kind: "svg" });
    expect(sniffBrandFile(ascii("wOF2xxxx"))).toEqual({ kind: "font", ext: "woff2" });
    expect(sniffBrandFile(new Uint8Array([0, 1, 0, 0, 0, 9]))).toEqual({ kind: "font", ext: "ttf" });
    expect(sniffBrandFile(ascii("<html><script>x</script></html>"))).toBeNull();
    expect(sniffBrandFile(ascii("GIF89a....."))).toBeNull();
  });
  it("whiteRaster keeps the alpha and paints every pixel white", async () => {
    const src = await sharp({ create: { width: 4, height: 2, channels: 4, background: { r: 122, g: 0, b: 93, alpha: 0.5 } } }).png().toBuffer();
    const { data, info } = await sharp(await whiteRaster(src)).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    for (let i = 0; i < data.length; i += 4) expect([data[i], data[i + 1], data[i + 2], data[i + 3]]).toEqual([255, 255, 255, 128]);
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  NO_BRAND, brandCss, brandVariables, contrastRatio, derivePrimaryDeep, extractPalette, inverseSvg, migrateBrand, pickReadable, sanitizeSvg, SvgError,
} from "../src/brand";
import { changedDependencyKeys, invalidateAssets } from "../src/invalidate";
import { buildBundle, resolveVariables } from "../src/node/bundle";
import { listBrandPresets, saveBrandPreset, writeBrandFile } from "../src/node/brands";
import { GENERATION_TRIGGER_KEYS, generationTriggers } from "../src/policy";
import { Brand, Manifest, WORKFLOW_PARAMS, type Asset, type Workflow } from "../src/schema";
import { makeManifest, tmpDir } from "./helpers";

const OLD_RIPPLING = {
  name: "Rippling",
  colors: { primary: "#7a005d", secondary: "#e7afef", accent: "#f0a030", background: "#ffffff", text: "#1b1b1f" },
  fonts: { heading: "Inter", body: "Inter" },
  logo_asset: "logo/rippling-logo.png",
  logo_asset_inverse: "logo/rippling-logo-inverse.png",
  tone: "t",
};

describe("brand schema + migration", () => {
  it("tags a pre-preset Rippling brand and fills the stops the templates used to hard-code", () => {
    const b = Brand.parse(OLD_RIPPLING);
    expect(b).toMatchObject({ preset_id: "rippling", tagline: "Global HR & Payroll · IT · Finance", website: "rippling.com", end_card: "full" });
    expect(b.colors).toMatchObject({ primary: "#7a005d", primary_deep: "#4a0039", primary_light: "#a8327f" });
    expect(Brand.parse(b)).toEqual(b); // idempotent
  });
  it("leaves other brands alone and keeps explicit values", () => {
    const other = { ...OLD_RIPPLING, name: "Acme" };
    expect(migrateBrand(other)).toBe(other);
    const tagged = Brand.parse({ ...OLD_RIPPLING, tagline: "Mine" });
    expect(tagged.tagline).toBe("Mine");
  });
  it("old manifests parse (no file rewrite needed)", () => {
    const m = makeManifest({ brand: OLD_RIPPLING });
    expect(m.brand.preset_id).toBe("rippling");
  });
  it("logo is optional (No brand) and paths cannot escape", () => {
    expect(Brand.parse(NO_BRAND).logo_asset).toBeUndefined();
    expect(() => Brand.parse({ ...NO_BRAND, logo_asset: "../secret.png" })).toThrow();
    expect(() => Brand.parse({ ...NO_BRAND, logo_asset: "/etc/passwd" })).toThrow();
    expect(Brand.parse({ ...NO_BRAND, logo_asset: "brands/acme/logo-1.png" }).logo_asset).toBe("brands/acme/logo-1.png");
  });
});

describe("brand → template variables", () => {
  it("derives gradient stops, logo flag and end-card mode", () => {
    const v = brandVariables({ ...NO_BRAND, colors: { ...NO_BRAND.colors, primary: "#336699", primary_deep: undefined, primary_light: undefined } });
    expect(v.brand_primary_deep).toBe(derivePrimaryDeep("#336699"));
    expect(v.brand_show_logo).toBe(false);
    expect(v.brand_end_card).toBe("cta");
    expect(v.end_tagline).toBe("");
  });
  it("copy beats brand defaults; brand fills what the copy leaves unset", () => {
    const m = makeManifest({ brand: { ...OLD_RIPPLING, website: "acme.com" } });
    const declared = new Set(["cta_url", "end_tagline", "brand_primary_deep", "brand_show_logo"]);
    expect(resolveVariables(m, "9:16", {}, declared)).toEqual({ cta_url: "acme.com", end_tagline: "Global HR & Payroll · IT · Finance", brand_primary_deep: "#4a0039", brand_show_logo: true });
    const m2 = { ...m, brief: { ...m.brief, approved_copy: { ...m.brief.approved_copy, cta_url: "", extra: { tagline: "Own" } } } };
    expect(resolveVariables(m2, "9:16", {}, declared)).toMatchObject({ cta_url: "", end_tagline: "Own" });
  });
  it("brandCss names the family and an uploaded font", () => {
    expect(brandCss({ fonts: { heading: "Poppins", body: "Poppins" } })).toContain('--brand_font_stack: "Poppins", "Inter"');
    const css = brandCss({ fonts: { heading: "Acme Sans", body: "Acme Sans", file: "brands/acme/font-1.woff2" } });
    expect(css).toContain('src: url("brands/acme/font-1.woff2") format("woff2")');
    expect(css).toContain('"Ripple Brand Font", "Acme Sans"');
  });
  it("legibility helpers pick between brand colours by contrast", () => {
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 0);
    expect(pickReadable("#f59533", ["#ffffff", "#1b1b1f"])).toBe("#1b1b1f");
    expect(pickReadable("#7a005d", ["#1b1b1f", "#ffffff"])).toBe("#ffffff");
  });
});

describe("sanitizeSvg", () => {
  it("strips scripts, handlers, foreignObject and external references", () => {
    const dirty = `<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 10 10">
      <script>alert(1)</script><script href="https://x/y.js"/>
      <foreignObject><iframe src="https://evil"></iframe></foreignObject>
      <style>@import url(https://evil/x.css); .a{fill:url(https://evil/p.svg#g)} .b{fill:url(#grad)}</style>
      <a href="javascript:alert(1)"><rect width="5" height="5" onclick='x()'/></a>
      <image href="https://evil/track.png"/><image xlink:href="data:image/png;base64,AAAA"/>
      <use href="#shape"/></svg>`;
    const s = sanitizeSvg(dirty);
    expect(s).not.toMatch(/script|onload|onclick|foreignObject|iframe|evil|javascript|@import/i);
    expect(s).toContain('href="#shape"');
    expect(s).toContain("url(#grad)");
    expect(s).toContain('xlink:href="data:image/png;base64,AAAA"');
    expect(s.startsWith("<svg")).toBe(true);
  });
  it("rejects entities and non-SVG text", () => {
    expect(() => sanitizeSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>')).toThrow(SvgError);
    expect(() => sanitizeSvg("<html><body>hi</body></html>")).toThrow(SvgError);
  });
  it("inverseSvg wraps the logo in a white fill filter", () => {
    const inv = inverseSvg('<svg viewBox="0 0 2 2"><rect width="2" height="2" fill="#7a005d"/></svg>');
    expect(inv).toMatch(/^<svg viewBox="0 0 2 2"><defs><filter id="rp-white"/);
    expect(inv).toContain('<g filter="url(#rp-white)"><rect');
  });
});

describe("extractPalette (deterministic)", () => {
  // 100 px: 70 white, 20 plum, 8 orange, 2 near-black.
  const px = (rgb: number[], n: number) => Array.from({ length: n }, () => [...rgb, 255]).flat();
  const img = new Uint8Array([...px([255, 255, 255], 70), ...px([122, 0, 93], 20), ...px([240, 160, 48], 8), ...px([20, 20, 22], 2)]);
  it("primary = the saturated colour that holds white text; background = the light ground", () => {
    const p = extractPalette(img);
    expect(p.colors.primary).toBe("#7a005d");
    expect(p.colors.accent).toBe("#f0a030");
    expect(p.colors.background).toBe("#ffffff");
    expect(p.swatches[0]).toBe("#ffffff");
    expect(p.confidence).toBeGreaterThan(0.4);
    expect(extractPalette(img)).toEqual(p);
  });
  it("transparent pixels are ignored; a grey image gives a low-confidence proposal", () => {
    const logo = new Uint8Array([...Array.from({ length: 50 }, () => [0, 0, 0, 0]).flat(), ...px([82, 47, 61], 50)]);
    expect(extractPalette(logo).colors.primary).toBe("#522f3d");
    expect(extractPalette(new Uint8Array(px([128, 128, 128], 100))).confidence).toBeLessThan(0.2);
  });
});

describe("brand edits never trigger generation", () => {
  const WORKFLOWS: Workflow[] = ["static-to-motion", "localized-broll", "ugc"];
  it("no generation trigger key is a brand key", () => {
    for (const w of WORKFLOWS) expect(GENERATION_TRIGGER_KEYS[w].some((k) => k.startsWith("brand"))).toBe(false);
  });
  it("a whole-brand swap invalidates no generated asset and only compose + render go stale", () => {
    const now = new Date().toISOString();
    const asset = (id: string, depends_on: string[]): Asset =>
      ({ id, kind: "image", role: "r", endpoint_id: "fal-ai/x", input: {}, input_hash: "a".repeat(64), references: [], depends_on, output_url: "https://x", status: "succeeded", cache_hit: false, latency_ms: 0, created_at: now, invalidated: false }) as Asset;
    for (const w of WORKFLOWS) {
      const m = makeManifest({
        workflow: w,
        params: WORKFLOW_PARAMS[w].parse(w === "static-to-motion" ? { source_reference_id: "s", treatment: "subtle" } : w === "ugc" ? { format: "2015-vs-2026", presenter: "p" } : { market: "london" }) as Record<string, unknown>,
        assets: [asset("a1", ["brief.approved_copy", "params.market"]), asset("a2", ["brief.product", "asset:a1"]), asset("a3", [])],
      });
      const next = Manifest.parse({ ...m, brand: { ...NO_BRAND, name: "Pixel", preset_id: "pixel", fonts: { heading: "Poppins", body: "Poppins" }, tagline: "x", website: "y" } });
      const keys = changedDependencyKeys(m, next);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((k) => k.startsWith("brand."))).toBe(true);
      expect(generationTriggers(w, keys)).toEqual([]);
      const r = invalidateAssets(next, keys);
      expect(r.invalidated).toEqual([]);
      expect(r.manifest.stages.generate.status).toBe(m.stages.generate.status);
    }
  });
});

describe("brand presets on disk + bundle", () => {
  it("lists built-ins and user presets; bundles user logo files and the project stylesheet", async () => {
    const data = await tmpDir();
    const logo = await writeBrandFile("acme", "logo-1.png", new Uint8Array([137, 80, 78, 71]), data);
    await saveBrandPreset("acme", { ...NO_BRAND, name: "Acme", logo_asset: logo, logo_asset_inverse: logo, fonts: { heading: "Poppins", body: "Poppins" } }, data);
    const presets = await listBrandPresets(data);
    expect(presets.map((p) => p.id)).toEqual(["rippling", "none", "acme"]);
    await expect(saveBrandPreset("rippling", NO_BRAND, data)).rejects.toThrow();

    const tdir = path.join(data, "tpl");
    await fs.mkdir(path.join(tdir, "assets/brand"), { recursive: true });
    await fs.writeFile(path.join(tdir, "index.html"), "<html><head></head><body></body></html>");
    await fs.writeFile(path.join(tdir, "assets/brand/brand.css"), '/* kit */\n@import url("project.css");\n:root{}');
    const m = makeManifest({ brand: presets[2]!.brand });
    await fs.mkdir(path.join(data, "projects", m.id), { recursive: true });
    const b = await buildBundle({ manifest: m, aspect: "9:16", dataDir: data, templateDir: tdir, brandDir: path.join(data, "kit") });
    expect(b.variables).toBeDefined();
    const folder = b.folder;
    await expect(fs.access(path.join(folder, "assets/brand/brands/acme/logo-1.png"))).resolves.toBeUndefined();
    const css = await fs.readFile(path.join(folder, "assets/brand/brand.css"), "utf8");
    expect(css).not.toContain("@import");
    expect(css).toContain('"Poppins"');
    expect(await fs.readFile(path.join(folder, "index.html"), "utf8")).toContain('<style id="rp-brand-font">');
  });
});

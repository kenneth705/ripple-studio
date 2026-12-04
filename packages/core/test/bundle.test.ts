import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BundleError, buildBundle, checkEntryPath, readZipEntries, validateEntryNames, validateZip, zipFolder } from "../src/node/bundle";
import { generate } from "../src/node/fal";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

describe("entry path safety", () => {
  it.each(["../x.html", "a/../b.html", "/abs.html", "C:/x.html", "a\\b.html", "a\u0000b.html", "a//b.html", "x.exe", "noext", "a/".padEnd(300, "b") + ".html"])("rejects %j", (p) => {
    expect(checkEntryPath(p)).not.toBeNull();
  });
  it.each(["index.html", "assets/gen/a-1.mp4", "assets/fonts/x.woff2", "A.PNG"])("accepts %s", (p) => {
    expect(checkEntryPath(p)).toBeNull();
  });
  it("rejects case-insensitive duplicates and too-deep paths", () => {
    expect(() => validateEntryNames(["a.html", "A.html"])).toThrow(BundleError);
    expect(() => validateEntryNames([Array(17).fill("d").join("/") + "/x.html"])).toThrow(BundleError);
  });
});

async function makeTemplate(root: string) {
  const t = path.join(root, "tpl");
  await fs.mkdir(path.join(t, "assets"), { recursive: true });
  for (const f of ["index.html", "index-4x5.html", "index-1x1.html"]) await fs.writeFile(path.join(t, f), "<html></html>");
  await fs.writeFile(path.join(t, ".DS_Store"), "x");
  await fs.writeFile(path.join(t, "assets/p.png"), "png");
  const b = path.join(root, "brand");
  await fs.mkdir(path.join(b, "logo"), { recursive: true });
  await fs.writeFile(path.join(b, "logo/l.svg"), "<svg/>");
  return { t, b };
}

describe("zipFolder / buildBundle", () => {
  it("zips with root at top level, skips hidden files, and passes validateZip", async () => {
    const root = await tmpDir();
    const { t } = await makeTemplate(root);
    const z = await zipFolder(t, path.join(root, "out"), "x");
    const names = (await readZipEntries(z.zipPath)).map((e) => e.name).sort();
    expect(names).toEqual(["assets/p.png", "index-1x1.html", "index-4x5.html", "index.html"]);
    await validateZip(z.zipPath);
    const z2 = await zipFolder(t, path.join(root, "out2"), "x");
    expect(z2.bundle_hash).toBe(z.bundle_hash); // deterministic
  });

  it("rejects symlinks and disallowed extensions", async () => {
    const root = await tmpDir();
    const { t } = await makeTemplate(root);
    await fs.symlink("/etc/passwd", path.join(t, "link.html"));
    await expect(zipFolder(t, path.join(root, "o"), "x")).rejects.toThrow(/Symlink/);
    await fs.rm(path.join(t, "link.html"));
    await fs.writeFile(path.join(t, "bad.exe"), "x");
    await expect(zipFolder(t, path.join(root, "o"), "x")).rejects.toThrow(/extension/);
  });

  it("assembles template + brand + bound assets + variables.json", async () => {
    const root = await tmpDir();
    const { t, b } = await makeTemplate(root);
    const dataDir = path.join(root, "data");
    const asset = await generate({ endpoint_id: "fal-ai/x", role: "broll_clip", kind: "image", input: { p: 1 } }, { projectId: "p1", dataDir, transport: mockTransport(), fetch: fakeFetch });
    const m = makeManifest({ assets: [asset], composition: { template: "localized-broll", variables: { headline: "Custom" }, aspect_overrides: {}, bindings: { scene_1_media: asset.id } } });
    const bundle = await buildBundle({ manifest: m, aspect: "4:5", dataDir, templateDir: t, brandDir: b });
    expect(bundle.composition).toBe("index-4x5.html");
    expect(bundle.variables.scene_1_media).toBe(`assets/gen/${asset.id}.png`);
    expect(bundle.variables.headline).toBe("Custom");
    expect(bundle.variables.brand_primary).toBe("#111111");
    expect(bundle.variables.logo_src).toBe("assets/brand/logo/l.svg");
    const names = (await readZipEntries(bundle.zipPath)).map((e) => e.name);
    expect(names).toContain(`assets/gen/${asset.id}.png`);
    expect(names).toContain("assets/brand/logo/l.svg");
    expect(names).toContain("variables.json");
    expect(path.basename(bundle.zipPath)).toBe(`4x5-${bundle.bundle_hash.slice(0, 12)}.zip`);
  });

  it("refuses invalidated bindings", async () => {
    const root = await tmpDir();
    const { t, b } = await makeTemplate(root);
    const dataDir = path.join(root, "data");
    const asset = await generate({ endpoint_id: "fal-ai/x", role: "broll_clip", kind: "image", input: { p: 1 } }, { projectId: "p1", dataDir, transport: mockTransport(), fetch: fakeFetch });
    const m = makeManifest({ assets: [{ ...asset, invalidated: true }], composition: { template: "x", variables: {}, aspect_overrides: {}, bindings: { scene_1_media: asset.id } } });
    await expect(buildBundle({ manifest: m, aspect: "9:16", dataDir, templateDir: t, brandDir: b })).rejects.toThrow(/invalidated/);
  });
});

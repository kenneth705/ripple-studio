import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { campaignDesignSchema } from "@ripple/design";
import { Manifest } from "../src/schema";
import { buildBundle, readZipEntries } from "../src/node/bundle";
import { designFamilyForAspect } from "../src/node/design-bundle";
import { makeManifest, tmpDir } from "./helpers";

const design = campaignDesignSchema.parse({
  format: "campaign-design-v1", mechanism: "test", seed: 1, duration: 6,
  background: { color: "#FFFFFF" }, base: { width: 1080, height: 1080 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "media.asset" } },
    { id: "headline", role: "headline", kind: "text", z: 1, box: { x: 5, y: 5, w: 90, h: 10 }, text: "Hello" },
  ],
});

describe("design manifest and bundle", () => {
  it("parses old manifests and a manifest with design history", () => {
    expect(makeManifest().design).toBeUndefined();
    expect(makeManifest().design_history).toEqual([]);
    const m = makeManifest({ design, design_history: [{ at: new Date().toISOString(), ops: [{ op: "setText" }], label: "Edit" }] });
    expect(Manifest.parse(m).design?.layers).toHaveLength(2);
    expect(m.design_history).toHaveLength(1);
  });

  it("maps aspects and bundles relative media under the matching root", async () => {
    expect(designFamilyForAspect("9:16")).toBe("tall");
    expect(designFamilyForAspect("4:5")).toBe("square");
    expect(designFamilyForAspect("1:1")).toBe("square");
    expect(designFamilyForAspect("16:9")).toBe("landscape");
    const dataDir = await tmpDir();
    const m = makeManifest({
      composition: { template: "design" }, design,
      assets: [{ id: "media.asset", kind: "image", role: "background_plate", endpoint_id: "local:copy", input: {},
        input_hash: "0".repeat(64), output_url: null, local_path: "assets/media.png", status: "succeeded", created_at: new Date().toISOString() }],
    });
    const source = path.join(dataDir, "projects/p1/assets/media.png");
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, "png");
    const bundle = await buildBundle({ manifest: m, aspect: "4:5", dataDir });
    expect(bundle.composition).toBe("index-4x5.html");
    const html = await fs.readFile(path.join(bundle.folder, bundle.composition), "utf8");
    expect(html).toContain('src="assets/media.asset.png"');
    expect(html).toContain('data-height="1350"');
    expect((await readZipEntries(bundle.zipPath)).map((e) => e.name)).toContain("assets/media.asset.png");
  });
});

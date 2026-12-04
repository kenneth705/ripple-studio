/** Local-only design sample built from the existing Earbuds static-to-motion project. */
import { createHash } from "node:crypto";
import path from "node:path";
import { createProject, loadManifest, manifestExists, saveManifest, cloneFile, projectDir } from "@ripple/core/node";
import { campaignDesignSchema } from "@ripple/design";

const source = await loadManifest("stm-product-offer-subtle");
const id = "design-sample";
if (await manifestExists(id)) throw new Error(`${id} already exists`);
const project = await createProject({
  name: "Earbuds design sample", workflow: "static-to-motion", brief: source.brief,
  brand: source.brand, params: source.params, aspect_ratios: ["9:16", "4:5", "1:1"],
}, { id });
const roles = ["background_plate", "product_cutout_raw", "logo_cutout"];
const assets = [];
for (const role of roles) {
  const asset = source.assets.find((a) => a.role === role && a.status === "succeeded" && a.local_path);
  if (!asset?.local_path) throw new Error(`Missing source ${role}`);
  const local_path = `assets/design/${path.basename(asset.local_path)}`;
  await cloneFile(path.join(projectDir(source.id), asset.local_path), path.join(projectDir(id), local_path));
  assets.push({ ...asset, local_path, endpoint_id: "local:copy", input: { source_project: source.id, source_asset: asset.id },
    input_hash: createHash("sha256").update(`${source.id}:${asset.id}`).digest("hex"), references: [asset.id], depends_on: [],
    output_url: null, created_at: new Date().toISOString(), cache_hit: false, invalidated: false });
}
const byRole = (role: string) => assets.find((a) => a.role === role)!.id;
const copy = source.brief.approved_copy;
const enter = (at: number) => ({ start: 0, end: 6, enter: { preset: "rise" as const, at, dur: 0.65, ease: "out" as const } });
const design = campaignDesignSchema.parse({
  format: "campaign-design-v1", mechanism: "Earbuds offer with product as hero", seed: 1, fps: 30, duration: 6,
  background: { color: source.brand.colors.background }, base: { width: 1080, height: 1080 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: byRole("background_plate") }, fit: "cover", motion: { start: 0, end: 6 } },
    { id: "product", role: "character", kind: "image", z: 2, box: { x: 47, y: 28, w: 51, h: 52 }, src: { revisionId: byRole("product_cutout_raw") }, fit: "contain", motion: enter(0.35) },
    { id: "headline", role: "headline", kind: "text", z: 3, box: { x: 7, y: 15, w: 67, h: 13 }, text: copy.headline, style: { fontSize: 7, fontWeight: 700, color: source.brand.colors.primary }, motion: enter(0.5) },
    { id: "subhead", role: "subhead", kind: "text", z: 4, box: { x: 7, y: 77, w: 86, h: 12 }, text: copy.subhead, style: { fontSize: 2.8, color: source.brand.colors.text }, motion: enter(1) },
    { id: "logo", role: "logo", kind: "image", z: 5, box: { x: 7, y: 5, w: 25, h: 7 }, src: { revisionId: byRole("logo_cutout") }, fit: "contain", motion: enter(0.2) },
    { id: "cta", role: "cta", kind: "text", z: 6, box: { x: 7, y: 91, w: 28, h: 6 }, text: copy.cta_text, style: { fontSize: 2.6, color: "#FFFFFF", background: source.brand.colors.primary, textAlign: "center" }, motion: enter(1.5) },
  ],
  variants: {
    square: { width: 1080, height: 1080 },
    tall: { width: 1080, height: 1920, layers: { product: { box: { x: 28, y: 39, w: 68, h: 40 } }, headline: { box: { x: 7, y: 20, w: 86, h: 12 } }, subhead: { box: { x: 7, y: 82, w: 85, h: 9 } }, cta: { box: { x: 7, y: 93, w: 42, h: 5 } } } },
  },
});
await saveManifest({ ...project, assets, design, composition: { ...project.composition, template: "design" }, stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } } });
console.log(`Created ${projectDir(id)}`);

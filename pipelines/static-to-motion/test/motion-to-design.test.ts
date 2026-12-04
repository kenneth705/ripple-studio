/** motionToDesign: a composed Static → Motion treatment → design layers that reproduce that motion (local files only). */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { Asset, type Manifest } from "@ripple/core";
import { compileDesign, resolveForFrame } from "@ripple/design";
import { makeManifest } from "../src/fixtures";
import { isMotionProject, lineCount, motionToDesign, MotionToDesignError } from "../src/motion-to-design";

let dir: string;
const png = (w: number, h: number, c: string) => sharp({ create: { width: w, height: h, channels: 4, background: c } }).png().toBuffer();
const asset = (id: string, role: string, local_path: string, kind: Asset["kind"] = "image", endpoint_id = "local:test"): Asset =>
  Asset.parse({ id, role, kind, endpoint_id, input: { prompt: "a slow push-in" }, input_hash: "a".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path });

const COPY = {
  headline: "Hey HR and IT teams! 👋", subhead: "We’ll send you a *FREE* pair of Earbuds after your first demo.", body: "See how one system replaces disconnected tools.",
  signoff: "The team", offer: "FREE Earbuds", offer_detail: "after your first demo", disclosure: "Additional terms apply.", cta_text: "Book a demo", cta_url: "example.com",
  end_line: "Save hours every week.", end_tagline: "HR · IT · Finance", brand_end_card: "full",
};

function project(treatment: "subtle" | "product" | "reinterpretation", extra: Partial<Manifest> = {}): Manifest {
  const m = makeManifest({ ad: "product-offer", treatment, aspects: ["9:16", "4:5", "1:1"], id: `stm-test-${treatment}` });
  const assets = [
    asset("background_plate-x-1", "background_plate", "assets/gen/plate.png"),
    asset("product_cutout-x-1", "product_cutout", "assets/gen/cut.png"),
    asset("logo_cutout-x-1", "logo_cutout", "assets/gen/logo.png"),
    asset("background_clip-x-1", "background_clip", "assets/gen/clip.mp4", "video", "fal-ai/kling-video/v2.5-turbo/pro/image-to-video"),
    asset("motion_clip-x-1", "motion_clip", "assets/gen/motion.mp4", "video", "fal-ai/minimax/hailuo-03/image-to-video"),
  ];
  const tone = { copy_tone: "dark", copy_treatment: "none", copy_scrim: 0, logo_tone: "auto", use_bg_video: treatment === "reinterpretation" };
  return {
    ...m, assets,
    composition: {
      template: "static-to-motion",
      variables: { treatment, ...COPY },
      aspect_overrides: { "9:16": tone, "4:5": tone, "1:1": tone },
      bindings: { background_src: "background_plate-x-1", product_src: "product_cutout-x-1", logo_src: "logo_cutout-x-1", ...(treatment === "reinterpretation" ? { bg_video_src: "background_clip-x-1" } : {}) },
    },
    ...extra,
  } as Manifest;
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "stm-motion-design-"));
  await fs.mkdir(path.join(dir, "assets/gen"), { recursive: true });
  const w = (f: string, b: Buffer | string) => fs.writeFile(path.join(dir, "assets/gen", f), b);
  await w("plate.png", await png(1080, 1920, "#f0c080"));
  await w("cut.png", await png(600, 500, "#dddddd"));
  await w("logo.png", await png(400, 60, "#6a004f"));
  await w("clip.mp4", "not decoded by the conversion");
  await w("motion.mp4", "not decoded by the conversion");
});

describe("motion → design", () => {
  it("only converts composed treatment projects", async () => {
    expect(isMotionProject(project("product"))).toBe(true);
    const still = { ...project("product"), composition: { template: "design" } } as Manifest;
    expect(isMotionProject(still)).toBe(false);
    await expect(motionToDesign(still, { projectDir: dir })).rejects.toBeInstanceOf(MotionToDesignError);
  });

  it("reinterpretation: the background clip is a video layer, kinetic lines, copy, logo, badge and end card", async () => {
    const r = await motionToDesign(project("reinterpretation"), { projectDir: dir, fontAssets: [{ family: "Inter", revisionId: "font-inter" }] });
    const ids = r.design.layers.map((l) => l.id);
    for (const id of ["plate", "background-clip", "product", "headline", "subhead", "body", "signoff", "fine-print", "logo", "badge", "badge-detail", "kinetic-ground", "kinetic-1", "kinetic-2", "end-ground", "end-line", "end-logo", "end-tagline", "end-cta", "end-url"])
      expect(ids, id).toContain(id);
    const clip = r.design.layers.find((l) => l.id === "background-clip")!;
    expect(clip).toMatchObject({ kind: "video", role: "footage", visible: true, src: { revisionId: "background_clip-x-1" } });
    expect(r.assetIds).toEqual(expect.arrayContaining(["background_clip-x-1", "background_plate-x-1", "product_cutout-x-1", "logo_cutout-x-1", "font-inter"]));
    // Copy comes from the template's bound copy (emphasis marks dropped), end card on the brand ground.
    expect(r.design.layers.find((l) => l.id === "subhead")!.text).toBe("We’ll send you a FREE pair of Earbuds after your first demo.");
    expect(r.design.layers.find((l) => l.id === "end-cta")!.text).toBe("Book a demo →");
    expect(r.design.layers.find((l) => l.id === "end-ground")!.motion).toMatchObject({ start: 6.6, end: 10, enter: { preset: "wipe-up" } });
    expect(r.design.duration).toBe(10);
  });

  it("one layout per size: 1:1 base, 4:5 square variant, 9:16 tall variant", async () => {
    const r = await motionToDesign(project("product"), { projectDir: dir });
    expect(r.aspects).toEqual(["9:16", "4:5", "1:1"]);
    expect(r.design.base).toEqual({ width: 1080, height: 1080 });
    expect(r.design.variants.square).toMatchObject({ width: 1080, height: 1350 });
    expect(r.design.variants.tall).toMatchObject({ width: 1080, height: 1920 });
    // 1:1 drops the body; 4:5 / 9:16 show it.
    expect(r.design.layers.find((l) => l.id === "body")!.visible).toBe(false);
    expect(r.design.variants.square!.layers.body!.visible).toBe(true);
    // Each size keeps its own place for the product and its own headline size.
    const at = (w: number, h: number) => resolveForFrame(r.design, w, h);
    const prod = (d: ReturnType<typeof at>) => d.layers.find((l) => l.id === "product")!.box;
    expect(prod(at(1080, 1080))).not.toEqual(prod(at(1080, 1350)));
    expect(prod(at(1080, 1350))).not.toEqual(prod(at(1080, 1920)));
    expect(at(1080, 1920).layers.find((l) => l.id === "headline")!.style.fontSize).toBeCloseTo((116 / 1080) * 100, 2);
    expect(at(1080, 1350).base).toEqual({ width: 1080, height: 1350 });
  });

  it("product treatment: the hero opens centred (keyframe center), travels to its place, sweeps", async () => {
    const r = await motionToDesign(project("product"), { projectDir: dir });
    const p = r.design.layers.find((l) => l.id === "product")!;
    expect(p.motion!.keyframes![0]).toMatchObject({ t: 0, center: 1, scale: 1.75, opacity: 0 });
    expect(p.motion!.keyframes!.find((k) => k.t === 2.7)).toMatchObject({ center: 0, scale: 1 });
    expect(p.motion!.sweep).toEqual({ at: 0.55, dur: 1 });
    // Compiled per size: the centring offset is resolved from that size's box.
    const html = compileDesign(resolveForFrame(r.design, 1080, 1920), { target: "render", mode: "video", mediaUrl: (id) => `assets/${id}`, fontUrl: () => "" });
    expect(html).toMatch(/tl\.fromTo\("#M-product", \{"x":-?\d/);
  });

  it("an unbound real motion clip is kept as a hidden video layer that points at the clip asset", async () => {
    const r = await motionToDesign(project("product"), { projectDir: dir });
    const clip = r.design.layers.find((l) => l.id === "motion-clip")!;
    expect(clip).toMatchObject({ kind: "video", visible: false, src: { revisionId: "motion_clip-x-1" } });
    expect(r.warnings.join(" ")).toMatch(/motion clip/);
  });

  it("a product clip bound by the template replaces the cutout as the product video, and compiles into the render", async () => {
    const m = project("product");
    m.composition.bindings = { ...m.composition.bindings, product_video_src: "motion_clip-x-1" };
    const r = await motionToDesign(m, { projectDir: dir });
    const p = r.design.layers.find((l) => l.id === "product")!;
    expect(p).toMatchObject({ kind: "video", role: "footage", src: { revisionId: "motion_clip-x-1" } });
    expect(r.design.layers.some((l) => l.id === "motion-clip")).toBe(false);
    for (const [w, h] of [[1080, 1920], [1080, 1350], [1080, 1080]] as const) {
      const html = compileDesign(resolveForFrame(r.design, w, h), { target: "render", mode: "video", mediaUrl: (id) => `assets/${id}.mp4`, fontUrl: () => "" });
      expect(html).toContain('<video id="C-product" class="C" src="assets/motion_clip-x-1.mp4"');
    }
  });

  it("mock clips are never used", async () => {
    const m = project("product");
    m.assets = m.assets.map((a) => (a.role === "motion_clip" ? { ...a, endpoint_id: "mock/image-to-video" } : a));
    const r = await motionToDesign(m, { projectDir: dir });
    expect(r.design.layers.some((l) => l.kind === "video")).toBe(false);
  });

  it("estimates wrapping like the template column", () => {
    expect(lineCount("Generate 4K frames in under a second.", 88, 610, 700, -0.035)).toBe(4);
    expect(lineCount("Hey there!", 104, 912, 700, -0.035)).toBe(1);
  });
});

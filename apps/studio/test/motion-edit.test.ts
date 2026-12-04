/**
 * "Edit this motion": a rendered Static → Motion treatment project opens an editable copy OF THAT MOTION (a linked
 * design project with the template's layers, sizes and the background clip as a video layer), not the still master.
 * Real conversion (pipelines/static-to-motion motion-to-design) on local files; mock backend, no fal calls.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Asset, type Manifest } from "@ripple/core/schema";

const png = (w: number, h: number, c: string) => sharp({ create: { width: w, height: h, channels: 4, background: c } }).png().toBuffer();

describe("Edit this motion", () => {
  let dir: string;
  let D: typeof import("@/lib/design-import");
  let ST: typeof import("@/lib/store");
  let PLAN: typeof import("@/lib/design-edit-plan");
  let ROUTE: typeof import("@/app/api/projects/[id]/design/editable/route");
  let src: Manifest;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-motion-edit-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    D = await import("@/lib/design-import");
    ST = await import("@/lib/store");
    PLAN = await import("@/lib/design-edit-plan");
    ROUTE = await import("@/app/api/projects/[id]/design/editable/route");
    const P = await import("@/lib/project-inputs");
    const base = await P.newProject({ workflow: "static-to-motion", inputs: { source: { fixture: "product-offer" } }, name: "Earbuds reinterpretation", params: { treatment: "reinterpretation" } });
    const pdir = path.join(dir, "projects", base.id);
    await fs.mkdir(path.join(pdir, "assets/gen"), { recursive: true });
    await fs.mkdir(path.join(pdir, "renders"), { recursive: true });
    await fs.writeFile(path.join(pdir, "assets/gen/plate.png"), await png(1080, 1920, "#f0c080"));
    await fs.writeFile(path.join(pdir, "assets/gen/cut.png"), await png(600, 500, "#dddddd"));
    await fs.writeFile(path.join(pdir, "assets/gen/logo.png"), await png(400, 60, "#6a004f"));
    await fs.writeFile(path.join(pdir, "assets/gen/clip.mp4"), "clip");
    await fs.writeFile(path.join(pdir, "renders/render-4x5-aaaaaa.mp4"), "the render the user liked");
    const asset = (id: string, role: string, local_path: string, kind: Asset["kind"] = "image", endpoint_id = "local:test") =>
      Asset.parse({ id, role, kind, endpoint_id, input: { prompt: "slow drift", image_url: "https://example.test/plate.png" }, input_hash: "a".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path });
    const tone = { copy_tone: "dark", copy_treatment: "none", copy_scrim: 0, logo_tone: "auto", use_bg_video: true };
    src = await ST.saveManifest({
      ...base,
      assets: [
        asset("background_plate-x-1", "background_plate", "assets/gen/plate.png"),
        asset("product_cutout-x-1", "product_cutout", "assets/gen/cut.png"),
        asset("logo_cutout-x-1", "logo_cutout", "assets/gen/logo.png"),
        asset("background_clip-x-1", "background_clip", "assets/gen/clip.mp4", "video", "fal-ai/kling-video/v2.5-turbo/pro/image-to-video"),
      ],
      composition: {
        template: "static-to-motion",
        variables: { treatment: "reinterpretation", headline: "Hey there!", subhead: "Free Earbuds after your demo.", offer: "FREE Earbuds", cta_text: "Book a demo", end_line: "Save hours every week." },
        aspect_overrides: { "9:16": tone, "4:5": tone, "1:1": tone },
        bindings: { background_src: "background_plate-x-1", product_src: "product_cutout-x-1", logo_src: "logo_cutout-x-1", bg_video_src: "background_clip-x-1" },
      },
      renders: [{ id: "render-4x5-aaaaaa", aspect: "4:5", status: "succeeded", backend: "local", endpoint_id: "local/hyperframes", input: { project_url: "file:///bundle.zip", composition: "index-4x5.html", width: 1080, height: 1350 }, bundle_hash: "b".repeat(64), local_path: "renders/render-4x5-aaaaaa.mp4", created_at: new Date().toISOString() }],
    } as unknown as Manifest);
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("POST /design/editable makes ONE linked editable motion; the motion project and its renders stay as they were", async () => {
    const before = JSON.stringify(await ST.loadManifest(src.id));
    const res = await ROUTE.POST(new Request("http://x"), { params: Promise.resolve({ id: src.id }) });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; created: boolean; status: string; manifest: Manifest };
    expect(body).toMatchObject({ created: true, status: "ready" });
    expect(body.id).not.toBe(src.id);
    const child = body.manifest;
    expect(child.composition.template).toBe("design");
    expect(child.lineage).toMatchObject({ parent_project_id: src.id, derived_via: "animate", source: "edit-motion" });
    expect(child.ad_id).toBe(src.ad_id ?? src.id);
    expect(child.aspect_ratios).toEqual(src.aspect_ratios);
    // The motion, not the master: kinetic lines, background clip as video, end card; one layout per size.
    const ids = child.design!.layers.map((l) => l.id);
    expect(ids).toEqual(expect.arrayContaining(["plate", "background-clip", "product", "headline", "kinetic-1", "kinetic-2", "badge", "end-ground", "end-cta"]));
    expect(child.design!.variants.square).toBeDefined();
    expect(child.design!.variants.tall).toBeDefined();
    // Media files are cloned into the child under the same asset ids (regenerate keeps working there).
    const clip = child.design!.layers.find((l) => l.id === "background-clip")!;
    const clipAsset = child.assets.find((a) => a.id === clip.src!.revisionId)!;
    expect(clipAsset).toMatchObject({ role: "background_clip", kind: "video", endpoint_id: "fal-ai/kling-video/v2.5-turbo/pro/image-to-video" });
    await expect(fs.stat(path.join(dir, "projects", child.id, clipAsset.local_path!))).resolves.toBeTruthy();
    expect(JSON.stringify(await ST.loadManifest(src.id))).toBe(before);
    await expect(fs.readFile(path.join(dir, "projects", src.id, "renders/render-4x5-aaaaaa.mp4"), "utf8")).resolves.toBe("the render the user liked");

    // Second click: the same copy, opened again.
    const again = await D.makeEditable(src.id);
    expect(again).toMatchObject({ created: false, status: "ready" });
    expect(again.manifest.id).toBe(child.id);
  }, 30_000);

  it("a prompt on the video layer routes to regenerating that clip", async () => {
    const child = (await D.makeEditable(src.id)).manifest;
    const design = child.design!;
    const assets = child.assets.map((a) => ({ id: a.id, kind: a.kind, role: a.role, can_regenerate: a.kind === "video", cost_usd: a.cost_usd, duration_s: 5 }));
    const selection = PLAN.resolveSelection(design, { layerIds: ["background-clip"], family: "square" });
    const plan = PLAN.planEdit({ design, selection, assets, intent: { kind: "edit", ops: [], media: [{ role: "footage", layerId: "background-clip", prompt: "slower camera" }], reply: "" } });
    expect(plan.jobs).toEqual([{ type: "video_regenerate", layerId: "background-clip", assetId: "background_clip-x-1", note: "slower camera" }]);
  });
});

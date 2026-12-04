import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import { campaignDesignSchema, compileDesign } from "@ripple/design";

/**
 * An uploaded motion ad (video) is the ad's own Motion: no master, laid out for every size (fitted over a blurred
 * fill, with its own sound), Make motion reopens it, and B-roll is cut from its own footage.
 */
describe("video ad: uploaded motion is the ad's Motion", () => {
  let dir: string;
  type L = typeof import("@/lib/lifecycle");
  type VA = typeof import("@/lib/video-ad");
  let L: L, VA: VA;
  let ad: Manifest;
  const sha = createHash("sha256").update("a motion ad").digest("hex");

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-video-ad-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    L = await import("@/lib/lifecycle");
    VA = await import("@/lib/video-ad");
    const PR = await import("@/lib/projects");
    const ST = await import("@/lib/store");
    const { materializeUpload, uploadsDir } = await import("@/lib/uploads");
    const { SEED_PROJECTS } = await import("@/lib/seeds");

    // A video in the upload library (what POST /api/uploads leaves behind).
    await fs.mkdir(uploadsDir(), { recursive: true });
    await fs.writeFile(path.join(uploadsDir(), `${sha}.mp4`), Buffer.from("not really a video"));
    await fs.writeFile(path.join(uploadsDir(), `${sha}.jpg`), Buffer.from("thumb"));
    const meta = { id: sha, type: "mp4", kind: "video", mime: "video/mp4", file: `${sha}.mp4`, thumb: `${sha}.jpg`, bytes: 18, width: 360, height: 640, duration_s: 15, original_name: "motion-ad.mp4", uploaded_at: new Date().toISOString() };
    await fs.writeFile(path.join(uploadsDir(), `${sha}.json`), JSON.stringify(meta));

    // The project importVideoAd builds (minus the background render).
    const stm = SEED_PROJECTS["static-to-motion"];
    const id = "stm-motion-ad";
    await fs.mkdir(path.join(dir, "projects", id), { recursive: true });
    const ref = await materializeUpload(id, sha, "reference_video");
    const created = await PR.createProject({ ...stm, name: "Motion ad", brief: { ...stm.brief, references: [ref] }, params: { source_kind: "video", source_reference_id: ref.id, treatment: "subtle" } }, { id });
    ad = await ST.saveManifest({
      ...created,
      design: VA.videoAdDesign({ assetId: "source-video", width: 360, height: 640, duration: 15, name: "Motion ad" }),
      composition: { ...created.composition, template: "design" },
      ad_id: id,
      lineage: { derived_via: "import", source: sha, created_at: new Date().toISOString() },
    } as Manifest);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("the design fits the video over a silent blurred fill, and only the fitted copy plays sound", () => {
    const d = campaignDesignSchema.parse(VA.videoAdDesign({ assetId: "v1", width: 361, height: 641, duration: 15, name: "x" }));
    expect(d.base).toEqual({ width: 362, height: 642 });
    expect(d.duration).toBe(15);
    expect(d.layers.map((l) => [l.id, l.fit, l.sound?.muted ?? false])).toEqual([["fill", "cover", true], ["video", "contain", false]]);
    const html = compileDesign(d, { target: "render", mode: "video", mediaUrl: (id) => `assets/${id}.mp4`, fontUrl: () => "", hasAudio: () => true });
    expect(html).toMatch(/filter:blur\(4cqmin\) brightness\(0\.55\)/);
    expect(html.match(/data-clip-sound="([a-z]+)"/g)).toEqual(['data-clip-sound="video"']);
  });

  it("the root sits in Motion and the ad has no Master stage", async () => {
    const t = await L.adTree(ad.id);
    expect(t.video_ad).toBe(true);
    expect(t.nodes.map((n) => [n.id, n.stage])).toEqual([[ad.id, "motion"]]);
    const { groupAds } = await import("@/lib/history");
    expect(groupAds([ad]).find((a) => a.ad_id === ad.id)!.nodes.map((n) => n.stage)).toEqual(["motion"]);
    expect(L.motionChoices(ad)).toEqual({ layered: false, treatments: [] });
  });

  it("Make motion reopens the ad itself; B-roll is cut from the video's own footage", async () => {
    const motion = await L.deriveProject(ad.id, { to: "animate" });
    expect(motion).toMatchObject({ projectId: ad.id, created: false });
    const broll = await L.deriveProject(ad.id, { to: "broll" });
    expect(broll.created).toBe(true);
    const b = broll.manifest;
    expect(b.workflow).toBe("localized-broll");
    expect(b).toMatchObject({ ad_id: ad.id, lineage: { derived_via: "broll", parent_project_id: ad.id } });
    expect(b.params).toMatchObject({ use_reference_footage: true });
    expect(b.brief.references.some((r) => r.media?.sha256 === sha)).toBe(true);
    const t = await L.adTree(b.id);
    expect(t.nodes.map((n) => n.stage).sort()).toEqual(["broll", "motion"]);
  });
});

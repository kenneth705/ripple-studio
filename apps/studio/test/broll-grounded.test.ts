import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import { AdUnderstanding } from "@ripple/core/ad-understanding";
import { campaignDesignSchema } from "@ripple/design";

/**
 * Lifecycle "Make B-roll" grounded in the source ad: the child carries what the ad is about (understanding), the ad's
 * real lines, and either a new structure or ANY previous video as its structure sample (render / upload / seed ad).
 */
describe("grounded B-roll: samples + derive", () => {
  let dir: string;
  let L: typeof import("@/lib/lifecycle");
  let PR: typeof import("@/lib/projects");
  let ST: typeof import("@/lib/store");
  let S: typeof import("@/lib/broll-samples");
  let U: typeof import("@/lib/uploads");
  let parent: Manifest;
  let donor: Manifest;
  let uploadSha: string;

  const understanding = AdUnderstanding.parse({
    message: "fal generates 4K frames in under a second.",
    product: { name: "fal", category: "generative media API", what_it_is: "One API for 600+ models" },
    audience: "developers",
    must_keep: { headline: "Generate 4K frames in under a second.", cta: "Start building", other: [] },
  });

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-broll-grounded-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    L = await import("@/lib/lifecycle");
    PR = await import("@/lib/projects");
    ST = await import("@/lib/store");
    S = await import("@/lib/broll-samples");
    U = await import("@/lib/uploads");
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const { inputDef } = await import("@/lib/registry");

    // A design-doc static whose brief only has placeholders (an imported Figma frame).
    const stm = SEED_PROJECTS["static-to-motion"];
    const base = await PR.createProject(
      { ...stm, name: "fal-api-launch-4x5", brief: { ...stm.brief, product: "fal-api-launch-4x5", audience: "General audience", approved_copy: { headline: "fal-api-launch-4x5", cta_text: "Learn more", extra: {} }, claims: [] } },
      { id: "fal-static" },
    );
    const design = campaignDesignSchema.parse({
      format: "campaign-design-v1", mechanism: "Imported Figma frame", seed: 1, fps: 30, duration: 1, background: { color: "#000000" }, base: { width: 1080, height: 1350 },
      layers: [
        { id: "headline", role: "headline", kind: "text", z: 2, box: { x: 6, y: 10, w: 80, h: 14 }, text: "Generate 4K frames\nin under a second." },
        { id: "subhead", role: "subhead", kind: "text", z: 3, box: { x: 6, y: 30, w: 80, h: 8 }, text: "One API for 600+ image, video and audio models." },
        { id: "cta", role: "cta", kind: "text", z: 5, box: { x: 6, y: 90, w: 30, h: 6 }, text: "Start building" },
      ],
    });
    parent = await ST.saveManifest({ ...base, design, composition: { ...base.composition, template: "design" } });

    // Another project with a rendered MP4 on disk (a render sample), and an uploaded video in the library.
    const d = await PR.createProject({ ...stm, name: "Anypainter studio" }, { id: "donor-broll" });
    const rel = "renders/render-9x16-abc123.mp4";
    await fs.mkdir(path.join(dir, "projects", d.id, "renders"), { recursive: true });
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=360x640:d=2:r=10", "-pix_fmt", "yuv420p", path.join(dir, "projects", d.id, rel)]);
    donor = await ST.saveManifest({
      ...d,
      renders: [{
        id: "render-9x16-abc123", aspect: "9:16", status: "succeeded", backend: "local", input: { project_url: "file:///x", width: 360, height: 640, fps: 30, quality: "draft" } as never, bundle_hash: "h",
        output: { video: { url: "file:///x.mp4", width: 360, height: 640, duration: 2, fps: 10, content_type: "video/mp4" }, thumbnail: { url: "file:///x.jpg" }, render_time_seconds: 1, billed_output_seconds: 2 },
        local_path: rel, latency_ms: 0, created_at: new Date().toISOString(),
      }],
    } as Manifest);
    const vid = path.join(dir, "up.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=640x360:d=2:r=10", "-pix_fmt", "yuv420p", vid]);
    const bytes = await fs.readFile(vid);
    uploadSha = (await U.ingestUpload(new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(bytes), c.close()) }), { limits: inputDef("localized-broll", "reference")!, name: "my-ad.mp4" })).id;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const load = async (id: string) => (await ST.loadManifest(id))!;

  it("lists renders (with poster, duration, project name), uploads and seed ads; the parent itself can be excluded", async () => {
    const all = await S.listSampleVideos({ excludeProject: parent.id });
    const r = all.find((x) => x.kind === "render")!;
    expect(r).toMatchObject({ id: `${donor.id}/render-9x16-abc123`, project_name: "Anypainter studio", duration_s: 2, source: "Render · Motion · 9:16" });
    expect(r.src).toContain(`/api/projects/${donor.id}/files/renders/render-9x16-abc123.mp4`);
    expect(r.poster).toBeTruthy();
    expect(all.find((x) => x.kind === "upload")).toMatchObject({ id: uploadSha, label: "my-ad.mp4", duration_s: 2 });
    expect(all.filter((x) => x.kind === "fixture").map((x) => x.id)).toContain("your-world-on-command");
    expect((await S.listSampleVideos({ excludeProject: donor.id })).some((x) => x.kind === "render")).toBe(false);
  });

  it("new structure: the ad's real lines + a product / audience from the understanding; nothing spent", async () => {
    const r = await L.deriveProject(parent.id, { to: "broll", sample: null, understanding });
    const m = await load(r.projectId);
    expect(m.params).toMatchObject({ market: "london", structure_mode: "plan" });
    expect((m.params as { reference_id?: string }).reference_id).toBeUndefined();
    expect(m.brief.approved_copy).toMatchObject({ headline: "Generate 4K frames in under a second.", subhead: "One API for 600+ image, video and audio models.", cta_text: "Start building" });
    expect(m.brief.product).toBe("fal — generative media API");
    expect(m.brief.audience).toBe("developers");
    expect(m.brief.references.map((x) => x.role)).toEqual(["source_ad"]); // the master's still (product shots use it)
    expect(m.lineage).toMatchObject({ parent_project_id: parent.id, derived_via: "broll" });
    expect(r.estimate).toMatchObject({ kind: "paid", basis: "default" });
    expect(m.assets).toEqual([]);
    // Same parent + market + structure again: the existing child comes back.
    expect((await L.deriveProject(parent.id, { to: "broll", sample: null })).created).toBe(false);
  });

  it("a seed ad as sample: referenced in place, structure only (no footage reuse); a different sample is a different child", async () => {
    const r = await L.deriveProject(parent.id, { to: "broll", options: { sample: { kind: "fixture", id: "your-world-on-command" } }, understanding });
    expect(r.created).toBe(true);
    const m = await load(r.projectId);
    expect(m.params).toMatchObject({ structure_mode: "sample", reference_id: "your-world-on-command", use_reference_footage: false, sample: { kind: "fixture", id: "your-world-on-command" } });
    expect(m.brief.references).toEqual([
      expect.objectContaining({ id: "your-world-on-command", url: "fixtures/reference-ads/your-world-on-command.mp4", role: "structure_reference" }),
      expect.objectContaining({ role: "source_ad" }),
    ]);
  });

  it("another project's render as sample: ingested into the library and cloned into the child", async () => {
    const r = await L.deriveProject(parent.id, { to: "broll", options: { market: "tokyo" }, sample: { kind: "render", id: `${donor.id}/render-9x16-abc123` }, understanding });
    const m = await load(r.projectId);
    const ref = m.brief.references[0]!;
    expect(ref.url).toMatch(/^inputs\/[a-f0-9]{64}\.mp4$/);
    expect((m.params as { reference_id: string }).reference_id).toBe(ref.id);
    await fs.access(path.join(dir, "projects", m.id, ref.url));
    expect((m.params as { sample: { label: string } }).sample.label).toBe("Anypainter studio · 9:16 render");
    const est = await L.deriveEstimate(parent, "broll", { sample: { kind: "render", id: `${donor.id}/render-9x16-abc123` } });
    expect(est.note).toMatch(/2 s/);
  });

  it("an uploaded video as sample, and a missing sample fails cleanly without leaving a folder", async () => {
    const r = await L.deriveProject(parent.id, { to: "broll", options: { market: "singapore" }, sample: { kind: "upload", id: uploadSha }, understanding });
    expect((await load(r.projectId)).brief.references[0]!.media?.sha256).toBe(uploadSha);
    const before = (await fs.readdir(path.join(dir, "projects"))).length;
    await expect(L.deriveProject(parent.id, { to: "broll", options: { market: "london" }, sample: { kind: "fixture", id: "nope" }, understanding })).rejects.toThrow(/unknown sample/);
    expect((await fs.readdir(path.join(dir, "projects"))).length).toBe(before);
  });

  it("the Rippling sample B-roll keeps its old flow; a grounded B-roll's new market keeps its understanding + sample", async () => {
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const sample = await PR.createProject(SEED_PROJECTS["localized-broll"], { id: "rippling-broll" });
    const r = await L.deriveProject(sample.id, { to: "broll", options: { market: "tokyo" } });
    const m = await load(r.projectId);
    expect(m.brief.references.map((x) => x.id)).toEqual(["your-world-on-command"]);
    expect((m.params as { structure_mode?: string }).structure_mode).toBeUndefined();
    expect((m.params as { localized_copy: Record<string, string> }).localized_copy.prompt_text).toBe("Onboard Haruto in Tokyo");

    const kids = (await ST.listManifests()).filter((x) => x.lineage?.parent_project_id === parent.id && (x.params as { structure_mode?: string }).structure_mode === "sample" && (x.params as { market?: string }).market === "tokyo");
    const g = await L.deriveProject(kids[0]!.id, { to: "broll", options: { market: "london" } });
    const gm = await load(g.projectId);
    expect(gm.params).toMatchObject({ structure_mode: "sample", sample: { kind: "render" } });
    expect((gm.params as { ad_understanding: AdUnderstanding }).ad_understanding.product.name).toBe("fal");
  });

  it("pure helpers: grounded cost and brief", () => {
    expect(L.groundedCost({ sample: false })).toBeGreaterThan(0.5);
    expect(L.groundedCost({ sample: true, duration_s: 60 })).toBeGreaterThan(L.groundedCost({ sample: true, duration_s: 15 }));
    const b = L.groundedBrief({ ...parent, brief: { ...parent.brief, product: "Real product" } }, understanding);
    expect(b.product).toBe("Real product"); // a real product is never replaced
    expect(L.DeriveBody.parse({ to: "broll", sample: null }).options.sample).toBeNull();
    // A sentence split over two Figma text layers is one line; *emphasis* markers are dropped.
    const split = campaignDesignSchema.parse({
      ...parent.design!,
      layers: [
        { id: "subhead", role: "subhead", kind: "text", z: 3, box: { x: 6, y: 30, w: 80, h: 8 }, text: "We send a *FREE* pair.\nPay per output," },
        { id: "more", role: "other", kind: "text", z: 4, box: { x: 6, y: 40, w: 80, h: 8 }, text: "scale to zero." },
      ],
    });
    expect(L.groundedBrief({ ...parent, design: split }, understanding).approved_copy.subhead).toBe("We send a FREE pair. Pay per output, scale to zero.");
  });
});

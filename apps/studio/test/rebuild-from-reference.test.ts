import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inputDef } from "@/lib/registry";

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}

/**
 * A real Tokyo run (2026-12-01): the user's video sat on the pinned sample project as a comparison reference, they edited
 * Copy / Brand / Brief there and ran Tokyo, and got the sample Rippling cut with their headline on it.
 */
describe.skipIf(!hasFfmpeg)("sample-cut B-roll project with the user's own video", () => {
  let dir: string;
  type P = typeof import("@/lib/project-inputs");
  type PR = typeof import("@/lib/projects");
  type R = typeof import("@/lib/runs");
  let P: P, PR: PR, R: R;
  let sha: string;
  let sampleId: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-rebuild-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=640x360:d=2:r=10", "-pix_fmt", "yuv420p", path.join(dir, "my-ad.mp4")]);
    vi.resetModules();
    const U = await import("@/lib/uploads");
    P = await import("@/lib/project-inputs");
    PR = await import("@/lib/projects");
    R = await import("@/lib/runs");
    const bytes = await fs.readFile(path.join(dir, "my-ad.mp4"));
    const up = await U.ingestUpload(new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(bytes), c.close()) }), { limits: inputDef("localized-broll", "reference")!, name: "my-ad.mp4" });
    sha = up.id;
    // The sample project as it was before the reference drove the cut: Rippling seed brief, the upload as comparison.
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const seed = SEED_PROJECTS["localized-broll"];
    const sample = await PR.createProject({ ...seed, params: { ...seed.params, market: "tokyo" } }, { id: "sample-broll" });
    sampleId = sample.id;
    const ref = await U.materializeUpload(sampleId, sha, "comparison_reference");
    await PR.patchProject(sampleId, { brief: { references: [...sample.brief.references, ref] } });
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("the untouched sample runs; with the user's video attached it refuses to run and says why", async () => {
    await expect(R.startRun(sampleId, { type: "run" })).rejects.toMatchObject({ status: 409, type: "needs_reference_project", message: expect.stringContaining("my-ad.mp4") });
  });

  it("typed copy is told apart from the sample's own Rippling text", async () => {
    const m = await PR.patchProject(sampleId, {
      brief: { approved_copy: { headline: "Anypainter studio", subhead: "The texturing tool you deserve", cta_text: "Try it now", cta_url: "fal.ai", extra: {} } },
    });
    expect(P.typedOnSample(m)).toEqual({ brief: {}, copy: { headline: "Anypainter studio", subhead: "The texturing tool you deserve", cta_text: "Try it now", cta_url: "fal.ai" } });
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    expect(P.typedOnSample({ brief: SEED_PROJECTS["localized-broll"].brief } as never)).toEqual({ brief: {}, copy: {} });
  });

  it("one click makes the project that follows the video: market, aspects and typed copy carried, no Rippling", async () => {
    const before = await fs.readFile(path.join(dir, "projects", sampleId, "manifest.json"), "utf8");
    const { manifest: m, created } = await P.rebuildFromReference(sampleId);
    expect(created).toBe(true);
    expect(m.id).not.toBe(sampleId);
    const ref = m.brief.references.find((r) => r.role === "reference_video")!;
    expect(ref.url).toBe(`inputs/${sha}.mp4`);
    expect(m.params).toMatchObject({ reference_id: ref.id, market: "tokyo", use_reference_footage: true });
    // Typed fields win; the rest (product, audience, goal) is read off the video on the first run.
    expect(m.brief.approved_copy).toMatchObject({ headline: "Anypainter studio", subhead: "The texturing tool you deserve", cta_text: "Try it now", cta_url: "fal.ai" });
    expect((m.params as { brief_from_source: string[] }).brief_from_source).toEqual(["product", "audience", "goal"]);
    expect(m.brand.preset_id).toBe("none");
    expect(m.brief.claims).toEqual([]);
    expect(JSON.stringify({ brief: m.brief, brand: m.brand, params: m.params })).not.toMatch(/rippling/i);
    expect(m.assets).toEqual([]);
    // The sample project is untouched.
    expect(await fs.readFile(path.join(dir, "projects", sampleId, "manifest.json"), "utf8")).toBe(before);

    // A second click opens the same project instead of making another.
    const again = await P.rebuildFromReference(sampleId);
    expect(again).toMatchObject({ created: false, manifest: { id: m.id } });
    // The new project is reference-driven: nothing left to rebuild, and it may run.
    await expect(P.rebuildFromReference(m.id)).rejects.toMatchObject({ status: 409, type: "nothing_to_rebuild" });
  });

  it("a sample project under another brand is refused too; the Rippling sample alone is not", async () => {
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const { brollCut } = await import("@/lib/broll-mode");
    const plain = await PR.createProject(SEED_PROJECTS["localized-broll"], { id: "sample-plain" });
    expect(brollCut(plain)).toMatchObject({ mode: "sample", blocked: undefined });
    const { NO_BRAND } = await import("@ripple/core/brand");
    const other = await PR.patchProject(plain.id, { brand: NO_BRAND });
    await expect(R.startRun(other.id, { type: "run" })).rejects.toMatchObject({ status: 409, type: "needs_reference_project" });
    await expect(P.rebuildFromReference(other.id)).rejects.toMatchObject({ status: 409, type: "nothing_to_rebuild" });
  });
});

/** UGC creators: build (mock portraits) -> pick -> library; upload needs consent; voice; back to a text presenter. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@ripple/core/schema";

describe("ugc creators", () => {
  let dir: string;
  let C: typeof import("@/lib/creators");
  let PR: typeof import("@/lib/projects");
  let U: typeof import("@/lib/uploads");
  let ugc: Manifest;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-creators-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    C = await import("@/lib/creators");
    PR = await import("@/lib/projects");
    U = await import("@/lib/uploads");
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    ugc = await PR.createProject({ ...SEED_PROJECTS.ugc, name: "Creator test", brief: { ...SEED_PROJECTS.ugc.brief, references: [] } }, { id: "ugc-creator-test" });
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("build: candidates land in the upload library; the pick becomes the creator and a reusable library entry", async () => {
    const r = await C.buildCandidates(ugc.id, { description: "a man in his 40s, beard, warehouse office, calm" });
    expect(r.candidates).toHaveLength(C.CANDIDATE_COUNT);
    expect(r.prompt).toMatch(/not a celebrity, public figure/);
    const pick = r.candidates[1]!;
    const m = await C.useCreator(ugc.id, { kind: "built", upload_id: pick.upload_id, description: "a man in his 40s, beard, warehouse office, calm", name: "Theo" });
    const creator = m.params.creator as { kind: string; reference_id: string; creator_id: string };
    expect(creator).toMatchObject({ kind: "built", name: "Theo" });
    const ref = m.brief.references.find((x) => x.id === creator.reference_id)!;
    expect(ref.role).toBe("creator_reference");
    expect(await fs.stat(path.join(dir, "projects", ugc.id, ref.url)).then(() => true)).toBe(true);
    const lib = await C.listCreators();
    expect(lib.map((e) => e.id)).toContain(creator.creator_id);
    const view = await C.creatorView(ugc.id);
    expect(view.disclosure).toBe("AI-generated presenter. Fictional scenario."); // the approved line, fine for a built person
    expect(view.auto_voice).toBe("Adam");
  });

  it("voice: pick one from the catalog; unknown voices are refused", async () => {
    const m = await C.useCreator(ugc.id, { kind: "voice", voice: "Jessica" });
    expect((m.params.creator as { voice?: string }).voice).toBe("Jessica");
    await expect(C.useCreator(ugc.id, { kind: "voice", voice: "Nobody" })).rejects.toThrow(/unknown voice/);
  });

  it("upload: refused without consent; a video upload uses one frame; disclosure says AI-generated video", async () => {
    const vid = path.join(dir, "person.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=720x1280:d=2:r=10", "-pix_fmt", "yuv420p", vid]);
    const meta = await U.ingestLocalFile(vid, { limits: C.CREATOR_LIMITS, name: "person.mp4" });
    await expect(C.useCreator(ugc.id, { kind: "upload", upload_id: meta.id })).rejects.toThrow();
    await expect(C.useCreator(ugc.id, { kind: "upload", upload_id: meta.id, consent: false })).rejects.toThrow();
    const m = await C.useCreator(ugc.id, { kind: "upload", upload_id: meta.id, consent: true, name: "Sam" });
    const creator = m.params.creator as { kind: string; reference_id: string; consent: boolean };
    expect(creator).toMatchObject({ kind: "upload", consent: true, name: "Sam" });
    const refs = m.brief.references.filter((r) => r.role === "creator_reference");
    expect(refs).toHaveLength(1); // the built creator's reference was replaced
    expect(refs[0]!.url).toMatch(/\.png$/); // a still, not the video
    expect(refs[0]!.media).toMatchObject({ width: 720, height: 1280 });
    expect((await C.creatorView(ugc.id)).disclosure).toBe("AI-generated video"); // a real person is never "fictional"
  });

  it("library pick and back to the text presenter", async () => {
    const [e] = await C.listCreators();
    let m = await C.useCreator(ugc.id, { kind: "library", creator_id: e!.id });
    expect(m.params.creator).toMatchObject({ kind: "built", creator_id: e!.id });
    m = await C.useCreator(ugc.id, { kind: "none" });
    expect(m.params.creator).toBeNull();
    expect(m.brief.references.some((r) => r.role === "creator_reference")).toBe(false);
    expect(String(m.params.presenter).length).toBeGreaterThan(0);
  });
});

/** Creator (uploaded / built person) + creator-with-broll format: B-roll cutaways under the creator's voice. */
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProject, projectDir, runPipeline } from "@ripple/core/node";
import { Manifest, UgcParams, ugcDisclosureText, SCHEMA_VERSION } from "@ripple/core/schema";
import { CREATOR_REFRAME_PROMPT, buildAnalyzePrompt, createUgcDefinition } from "../src/pipeline";
import { loadBrollSource } from "../src/broll";
import { FALLBACK_BRAND } from "../src/demo";
import { validateStoryboard, type Storyboard } from "../src/storyboard";
import { demoBrief, fakeFetch, fakeMedia, fakeTransport, makeTemplate, tmpData } from "./helpers";

const CREATOR_SB: Storyboard = {
  title: "One workflow",
  headline: "Onboarding, minus the chaos",
  beats: [
    { presenter: "a", side: "none", line: "Onboarding a new hire still takes five tools?", caption: "Still five tools?", shot: "raised eyebrow", claim_ids: [], cutaway: null },
    { presenter: "a", side: "none", line: "Here payroll, devices and apps run from one workflow.", caption: "One workflow", shot: "voice over", claim_ids: ["c2"], cutaway: "shot-2" },
    { presenter: "a", side: "none", line: "Change employee data once and it sticks.", caption: "Change it once", shot: "warm nod", claim_ids: ["c3"], cutaway: null },
    { presenter: "a", side: "none", line: "See it for yourself. Book a demo.", caption: "Book a demo", shot: "voice over", claim_ids: [], cutaway: "shot-1" },
  ],
};

const SHA = "a".repeat(64);

/** A rendered B-roll project on disk: 3 shots, each with a bound clip file. */
async function makeBroll(dataDir: string, id = "broll-src"): Promise<void> {
  const dir = projectDir(id, dataDir);
  await fs.mkdir(path.join(dir, "assets/gen"), { recursive: true });
  const now = new Date().toISOString();
  const assets = [1, 2, 3].map((i) => ({
    id: `broll_clip-shot-${i}-abc`, kind: "video", role: "broll_clip", scene_id: `shot-${i}`, endpoint_id: "x/video", input: {}, input_hash: String(i).repeat(64), references: [], depends_on: [],
    output_url: null, local_path: `assets/gen/clip-${i}.mp4`, media: { width: 768, height: 960, duration_s: 3.04 }, status: "succeeded", cache_hit: false, created_at: now, invalidated: false, latency_ms: 0,
  }));
  for (const i of [1, 2, 3]) await fs.writeFile(path.join(dir, `assets/gen/clip-${i}.mp4`), `clip ${i}`);
  const m = Manifest.parse({
    schema_version: SCHEMA_VERSION, id, name: "B-roll London", workflow: "localized-broll", created_at: now, updated_at: now,
    brief: demoBrief, brand: FALLBACK_BRAND, params: { market: "london", ad_understanding: undefined },
    scenes: [1, 2, 3].map((i) => ({ id: `shot-${i}`, index: i - 1, duration_s: 3, description: `shot ${i}`, params: { shot_type: i === 2 ? "screen close-up" : "wide", motion_prompt: `Camera move ${i} over the dashboard` }, asset_ids: [], depends_on: [] })),
    assets,
    composition: { template: "broll-structure", bindings: { scene_1_media: assets[0]!.id, scene_2_media: assets[1]!.id, scene_3_media: assets[2]!.id } },
  });
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2));
}

async function setup(o: { width?: number; height?: number; kind?: "upload" | "built"; broll?: string | null; sb?: Storyboard } = {}) {
  const dataDir = await tmpData();
  await makeBroll(dataDir);
  const templateDir = await makeTemplate();
  const { transport, calls } = fakeTransport(o.sb ?? CREATOR_SB);
  const def = createUgcDefinition({ transport, fetch: fakeFetch, media: fakeMedia(3.2), templateDir, dataDir, backend: "local" });
  const refId = "upload-aaaaaaaaaaaaaaaa";
  const creator = o.kind === "built"
    ? { kind: "built", reference_id: refId, description: "a woman in her 30s, curly hair, bright studio" }
    : { kind: "upload", reference_id: refId, consent: true, name: "Sam" };
  const m0 = await createProject(
    {
      name: "creator", workflow: "ugc",
      brief: { ...demoBrief, references: [{ id: refId, url: `inputs/${SHA}.png`, role: "creator_reference", media: { content_type: "image/png", bytes: 4, sha256: SHA, width: o.width ?? 1080, height: o.height ?? 1920 } }] },
      params: { format: "creator-with-broll", creator, ...(o.broll === null ? {} : { broll_source: { project_id: o.broll ?? "broll-src" } }), synthetic_disclosure: true },
      aspect_ratios: ["9:16"],
    },
    { id: "ugc-creator", dataDir, brand: FALLBACK_BRAND },
  );
  await fs.mkdir(path.join(projectDir(m0.id, dataDir), "inputs"), { recursive: true });
  await fs.writeFile(path.join(projectDir(m0.id, dataDir), `inputs/${SHA}.png`), "png");
  const run = (mm: Manifest, stage: "analyze" | "generate" | "compose") => runPipeline(def, mm, { stage, aspects: ["9:16"], dataDir });
  return { dataDir, m0, calls, run };
}

describe("creator schema", () => {
  it("needs a presenter or a creator; an uploaded person needs consent", () => {
    expect(UgcParams.safeParse({ format: "direct-to-camera" }).success).toBe(false);
    expect(UgcParams.safeParse({ format: "direct-to-camera", presenter: "a fictional man" }).success).toBe(true);
    expect(UgcParams.safeParse({ format: "creator-with-broll", creator: { kind: "upload", reference_id: "r1", consent: true } }).success).toBe(true);
    expect(UgcParams.safeParse({ format: "creator-with-broll", creator: { kind: "upload", reference_id: "r1", consent: false } }).success).toBe(false);
    expect(UgcParams.safeParse({ format: "creator-with-broll", creator: { kind: "upload", reference_id: "r1" } }).success).toBe(false);
    expect(UgcParams.safeParse({ format: "direct-to-camera", creator: { kind: "built", reference_id: "r1", description: "x" } }).success).toBe(true);
  });
  it("disclosure follows who speaks; a real person is never called fictional", () => {
    expect(ugcDisclosureText({ presenter: "x" })).toBe("AI-generated · fictional presenter");
    expect(ugcDisclosureText({ creator: { kind: "built" } })).toBe("AI-generated presenter");
    expect(ugcDisclosureText({ creator: { kind: "upload" } })).toBe("AI-generated video");
    expect(ugcDisclosureText({ creator: { kind: "upload" } }, "AI-generated presenter. Fictional scenario.")).toBe("AI-generated video");
    expect(ugcDisclosureText({ creator: { kind: "upload" } }, "Made with AI video tools")).toBe("Made with AI video tools");
  });
});

describe("creator-with-broll", () => {
  it("reads the B-roll's bound shots and validates cutaways against them", async () => {
    const dataDir = await tmpData();
    await makeBroll(dataDir);
    const src = (await loadBrollSource("broll-src", dataDir))!;
    expect(src.shots.map((s) => s.id)).toEqual(["shot-1", "shot-2", "shot-3"]);
    const brief = { brief: demoBrief };
    const shots = src.shots.map((s) => s.id);
    expect(validateStoryboard(CREATOR_SB, brief, "creator-with-broll", 4, { shots })).toEqual([]);
    const bad = structuredClone(CREATOR_SB);
    bad.beats[1]!.cutaway = "shot-9";
    bad.beats[2]!.cutaway = "shot-1";
    expect(validateStoryboard(bad, brief, "creator-with-broll", 4, { shots }).join()).toMatch(/beat 2: cutaway must be one of.*beat 3: the creator is on camera/);
  });

  it("analyze writes cutaway beats from the B-roll shot list; generate lip-syncs only on-camera beats", async () => {
    const { m0, calls, run, dataDir } = await setup();
    let m = await run(m0, "analyze");
    const prompt = String(calls.inputs.find((c) => c.endpoint === "openrouter/router")!.input.prompt);
    expect(prompt).toContain("[shot-2] screen close-up");
    expect(prompt).toContain("Sam");
    expect((m.analysis as { format: string }).format).toBe("creator-with-broll");
    expect(m.scenes.map((s) => (s.params as { cutaway?: string }).cutaway ?? null)).toEqual([null, "shot-2", null, "shot-1"]);

    m = await run(m, "generate");
    expect(calls.by["google/nano-banana-2.1"]).toBeUndefined(); // the creator photo is the presenter frame
    expect(calls.by["google/nano-banana-2.1/edit"]).toBeUndefined();
    expect(calls.by["elevenlabs/tts/eleven-v4"]).toBe(4); // the voice runs over every beat
    expect(calls.by["fal-ai/elevenlabs/speech-to-text/scribe-v2"]).toBe(4);
    expect(calls.by["heygen/avatar-6/image-to-video"]).toBe(2); // lip-sync on camera only
    const img = m.assets.find((a) => a.role === "presenter_image" && a.status !== "superseded")!;
    expect(img.endpoint_id).toBe("local:reference");
    expect(img.cost_usd).toBe(0);
    const cuts = m.assets.filter((a) => a.role === "broll_cutaway");
    expect(cuts.map((a) => a.input.shot).sort()).toEqual(["shot-1", "shot-2"]);
    for (const c of cuts) expect(await fs.readFile(path.join(projectDir(m.id, dataDir), c.local_path!), "utf8")).toMatch(/^clip \d$/);

    // idempotent
    const before = JSON.stringify(calls.by);
    m = await run(m, "generate");
    expect(JSON.stringify(calls.by)).toBe(before);

    m = await run(m, "compose");
    const b = m.composition.bindings;
    expect(m.assets.find((a) => a.id === b.scene_2_media)!.role).toBe("cutaway_fit");
    expect(m.assets.find((a) => a.id === b.scene_1_media)!.role).toMatch(/^presenter_clip/);
    expect(m.composition.variables.scene_kinds).toBe("presenter,cutaway,presenter,cutaway");
    expect(m.composition.variables.format).toBe("creator-with-broll");
    expect(m.composition.variables.disclosure).toBe("AI-generated video");
  });

  it("a non-vertical creator photo is reframed to 9:16 by an edit that keeps the person", async () => {
    const { m0, calls, run } = await setup({ width: 1200, height: 1200, kind: "built" });
    let m = await run(m0, "analyze");
    m = await run(m, "generate");
    expect(calls.by["google/nano-banana-2.1"]).toBeUndefined();
    expect(calls.by["google/nano-banana-2.1/edit"]).toBe(1);
    const edit = calls.inputs.find((c) => c.endpoint === "google/nano-banana-2.1/edit")!.input;
    expect(edit.prompt).toBe(CREATOR_REFRAME_PROMPT);
    expect(edit.aspect_ratio).toBe("9:16");
    m = await run(m, "compose");
    expect(m.composition.variables.disclosure).toBe("AI-generated presenter");
  });

  it("without usable B-roll it falls back to direct-to-camera", async () => {
    const dtc: Storyboard = { ...CREATOR_SB, beats: CREATOR_SB.beats.map((x) => ({ ...x, cutaway: null })) };
    dtc.beats[3]!.line = "Book a demo today.";
    dtc.beats[3]!.caption = "Book a demo";
    const { m0, calls, run } = await setup({ broll: "missing-project", sb: dtc });
    let m = await run(m0, "analyze");
    expect((m.analysis as { format: string }).format).toBe("direct-to-camera");
    expect(String(calls.inputs[0]!.input.prompt)).not.toContain("B-ROLL FOOTAGE");
    m = await run(m, "generate");
    expect(calls.by["heygen/avatar-6/image-to-video"]).toBe(4);
    m = await run(m, "compose");
    expect(m.composition.variables.scene_kinds).toBe("presenter,presenter,presenter,presenter");
  });

  it("the prompt keeps the fictional-actor rule for generated presenters", () => {
    const m = { brief: demoBrief, params: { format: "direct-to-camera", presenter: "a fictional man" } } as unknown as Manifest;
    expect(buildAnalyzePrompt(m, "direct-to-camera", 4).system).toContain("fictional actors");
  });
});

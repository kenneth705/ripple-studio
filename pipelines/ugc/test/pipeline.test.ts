import { describe, expect, it } from "vitest";
import { invalidateAssets } from "@ripple/core/invalidate";
import { asPipeline, createProject, runPipeline } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import { createUgcDefinition, presenterGender, presenterPrompts, voiceFor } from "../src/pipeline";
import { FALLBACK_BRAND, PRESENTER } from "../src/demo";
import { Storyboard, parseStoryboard, validateStoryboard } from "../src/storyboard";
import { demoBrief, fakeFetch, fakeMedia, fakeTransport, makeTemplate, SKIT, tmpData } from "./helpers";

const brief = { brief: demoBrief };
const bad = (patch: (s: Storyboard) => void) => {
  const s = structuredClone(SKIT);
  patch(s);
  return validateStoryboard(s, brief, "2015-vs-2026", 4);
};

describe("script validation", () => {
  it("accepts a clean skit and parses fenced JSON", () => {
    expect(validateStoryboard(SKIT, brief, "2015-vs-2026", 4)).toEqual([]);
    expect(parseStoryboard("Here you go:\n```json\n" + JSON.stringify(SKIT) + "\n```").beats).toHaveLength(4);
  });
  it("rejects invented numbers, testimonials, superlatives and unapproved claims", () => {
    expect(bad((s) => (s.beats[1]!.line = "Saves 10 hours a week on onboarding."))).toEqual(expect.arrayContaining([expect.stringContaining('number "10')]));
    expect(bad((s) => (s.beats[1]!.line = "Our customers love how simple setup is."))).toEqual(expect.arrayContaining([expect.stringContaining("testimonial")]));
    expect(bad((s) => (s.beats[3]!.line = "It is the fastest way to onboard."))).toEqual(expect.arrayContaining([expect.stringContaining("superlative")]));
    expect(bad((s) => (s.beats[1]!.claim_ids = ["c4"]))).toEqual(expect.arrayContaining([expect.stringContaining('"c4" is not an approved claim')]));
  });
  it("enforces the skit alternation, beat count and line length", () => {
    expect(bad((s) => (s.beats[0]!.side = "2026")).length).toBeGreaterThan(0);
    expect(bad((s) => s.beats.pop()).join()).toContain("expected exactly 4 beats");
    expect(bad((s) => (s.beats[2]!.line = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen")).join()).toContain("max 9");
  });
});

async function setup() {
  const dataDir = await tmpData();
  const templateDir = await makeTemplate();
  const { transport, calls } = fakeTransport();
  const def = createUgcDefinition({ transport, fetch: fakeFetch, media: fakeMedia(3.2), templateDir, dataDir, backend: "local" });
  let m = await createProject(
    { name: "t", workflow: "ugc", brief: demoBrief, params: { format: "2015-vs-2026", presenter: PRESENTER, synthetic_disclosure: true }, aspect_ratios: ["9:16"] },
    { id: "ugc-test", dataDir, brand: FALLBACK_BRAND },
  );
  const run = (mm: Manifest, stage: "analyze" | "generate" | "compose") => runPipeline(def, mm, { stage, aspects: ["9:16"], dataDir });
  m = await run(m, "analyze");
  return { dataDir, def, m, calls, run };
}

describe("ugc pipeline (mocked fal)", () => {
  it("analyze writes 4 validated scenes with a script asset; second analyze is skipped", async () => {
    const { m, calls, run } = await setup();
    expect(m.scenes.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4"]);
    expect(m.scenes[0]!.duration_s).toBe(4);
    expect(calls.by["openrouter/router"]).toBe(1);
    expect(m.assets.filter((a) => a.role === "script")).toHaveLength(1);
    await run(m, "analyze");
    expect(calls.by["openrouter/router"]).toBe(1);
  });

  it("analyze retries with feedback when the LLM invents a number", async () => {
    const dataDir = await tmpData();
    const templateDir = await makeTemplate();
    const badSb = structuredClone(SKIT);
    badSb.beats[1]!.line = "Cuts onboarding time by 80 percent, 80%.";
    const { transport, calls } = fakeTransport(badSb);
    const orig = transport.subscribe.bind(transport);
    let llm = 0;
    transport.subscribe = async (e, o) => {
      if (e === "openrouter/router" && ++llm === 2) {
        // second attempt returns the clean script
        calls.by[e] = (calls.by[e] ?? 0) + 1;
        return { data: { output: JSON.stringify(SKIT) }, requestId: "r" };
      }
      return orig(e, o);
    };
    const def = createUgcDefinition({ transport, fetch: fakeFetch, media: fakeMedia(), templateDir, dataDir });
    const m0 = await createProject({ name: "t", workflow: "ugc", brief: demoBrief, params: { format: "2015-vs-2026", presenter: PRESENTER, synthetic_disclosure: true } }, { id: "retry", dataDir, brand: FALLBACK_BRAND });
    const m = await runPipeline(def, m0, { stage: "analyze", dataDir });
    expect(llm).toBe(2);
    expect(m.scenes).toHaveLength(4);
  });

  it("generate builds the asset graph; editing one line regenerates only that beat", async () => {
    const { m: m1, calls, run, dataDir } = await setup();
    let m = await run(m1, "generate");
    // 1 + 1 (edit of presenter a) images, 4 voices, 4 transcripts, 4 clips
    expect(calls.by["google/nano-banana-2.1"]).toBe(1);
    expect(calls.by["google/nano-banana-2.1/edit"]).toBe(1);
    expect(calls.by["elevenlabs/tts/eleven-v4"]).toBe(4);
    expect(calls.by["fal-ai/elevenlabs/speech-to-text/scribe-v2"]).toBe(4);
    expect(calls.by["heygen/avatar-6/image-to-video"]).toBe(4);
    // continuity: every clip of a presenter uses that presenter's single reference image; voices consistent per presenter
    const imgA = m.assets.find((a) => a.input._slot === "presenter_image:a")!;
    const imgB = m.assets.find((a) => a.input._slot === "presenter_image:b")!;
    const clips = m.assets.filter((a) => a.role === "presenter_clip");
    expect(clips.filter((c) => c.input.image_url === imgA.output_url)).toHaveLength(2);
    expect(clips.filter((c) => c.input.image_url === imgB.output_url)).toHaveLength(2);
    // the skit is ONE (male) person in two outfits: every beat uses the same male voice, only stability differs a/b
    const vos = m.assets.filter((a) => a.role === "voiceover");
    expect(new Set(vos.map((a) => a.input.voice))).toEqual(new Set(["Adam"]));
    expect(vos.filter((a) => Number(a.scene_id!.slice(1)) % 2 === 1).every((a) => a.input.stability === 0.4)).toBe(true);
    expect(vos.filter((a) => Number(a.scene_id!.slice(1)) % 2 === 0).every((a) => a.input.stability === 0.55)).toBe(true);
    expect(imgB.input.image_urls).toEqual([imgA.output_url]);
    expect(imgB.input.seed).toBe(imgA.input.seed);

    // idempotent
    const before = JSON.stringify(calls.by);
    m = await run(m, "generate");
    expect(JSON.stringify(calls.by)).toBe(before);

    // edit s3's line: invalidate scene:s3 only
    const oldIds = new Map(m.assets.map((a) => [a.input._slot as string, a.id]));
    const edited: Manifest = { ...m, scenes: m.scenes.map((s) => (s.id === "s3" ? { ...s, params: { ...s.params, line: "Then someone moves house. Four systems, four edits.", caption: "Four systems, four edits" } } : s)) };
    const inv = invalidateAssets(edited, ["scene:s3"]);
    expect(inv.invalidated.sort()).toEqual(m.assets.filter((a) => a.scene_id === "s3").map((a) => a.id).sort());
    const callsBefore = { ...calls.by };
    m = await run(inv.manifest, "generate");
    const delta = (k: string) => (calls.by[k] ?? 0) - (callsBefore[k] ?? 0);
    expect(delta("elevenlabs/tts/eleven-v4")).toBe(1);
    expect(delta("fal-ai/elevenlabs/speech-to-text/scribe-v2")).toBe(1);
    expect(delta("heygen/avatar-6/image-to-video")).toBe(1);
    expect(delta("google/nano-banana-2.1")).toBe(0);
    expect(delta("google/nano-banana-2.1/edit")).toBe(0);
    const live = m.assets.filter((a) => a.status !== "superseded" && a.role !== "script");
    for (const a of live) {
      const slot = a.input._slot as string;
      if (slot.endsWith(":s3")) expect(a.id).not.toBe(oldIds.get(slot));
      else expect(a.id).toBe(oldIds.get(slot));
      expect(a.invalidated).toBe(false);
    }
    expect(m.assets.filter((a) => a.status === "superseded" && a.scene_id === "s3")).toHaveLength(3);
    expect(m.assets.find((a) => a.input._slot === "presenter_clip:s3" && a.status !== "superseded")!.parent_asset_id).toBe(oldIds.get("presenter_clip:s3"));
    void dataDir;
  });

  it("a caption-only edit reuses every asset (identical inputs)", async () => {
    const { m: m1, calls, run } = await setup();
    let m = await run(m1, "generate");
    const edited: Manifest = { ...m, scenes: m.scenes.map((s) => (s.id === "s2" ? { ...s, params: { ...s.params, caption: "One workflow, whole setup" } } : s)) };
    const before = JSON.stringify(calls.by);
    m = await run(invalidateAssets(edited, ["scene:s2"]).manifest, "generate");
    expect(JSON.stringify(calls.by)).toBe(before);
    expect(m.assets.every((a) => !a.invalidated)).toBe(true);
  });

  it("regenerating a presenter image rebuilds its clips (and the dependent b edit) in one call", async () => {
    const { m: m1, calls, run, def, dataDir } = await setup();
    const m = await run(m1, "generate");
    const imgA = m.assets.find((a) => a.input._slot === "presenter_image:a")!;
    const before = { ...calls.by };
    const out = await asPipeline(def, { dataDir }).regenerateAsset(m, imgA.id, { onProgress: () => undefined, signal: new AbortController().signal });
    const d = (k: string) => (calls.by[k] ?? 0) - (before[k] ?? 0);
    expect(d("google/nano-banana-2.1")).toBe(1);
    expect(d("google/nano-banana-2.1/edit")).toBe(1); // b is an edit of a: new reference, new image
    expect(d("heygen/avatar-6/image-to-video")).toBe(4); // every clip uses a presenter image
    expect(d("elevenlabs/tts/eleven-v4")).toBe(0); // voices do not depend on the face
    const newA = out.assets.find((a) => a.input._slot === "presenter_image:a" && a.status !== "superseded")!;
    expect(newA.parent_asset_id).toBe(imgA.id);
    expect(newA.input.seed).not.toBe(imgA.input.seed);
    expect(out.assets.filter((a) => a.role === "presenter_clip" && a.status !== "superseded")).toHaveLength(4);
    expect(out.assets.every((x) => x.status === "superseded" || !x.invalidated)).toBe(true);
  });

  it("compose binds clips to the template slots and holds short clips to the slot length", async () => {
    const { m: m1, run } = await setup();
    let m = await run(m1, "generate");
    m = await run(m, "compose");
    expect(Object.keys(m.composition.bindings).sort()).toEqual([1, 2, 3, 4].map((n) => `scene_${n}_media`).sort());
    const fit = m.assets.filter((a) => a.role === "presenter_clip_fit");
    expect(fit).toHaveLength(4); // mock clips are 3.2s, slot 4s
    expect(fit[0]!.endpoint_id).toBe("local:ffmpeg");
    expect(m.composition.bindings.scene_1_media).toBe(fit.find((a) => a.scene_id === "s1")!.id);
    const v = m.composition.variables;
    expect(v.format).toBe("2015-vs-2026");
    expect(String(v.disclosure)).toMatch(/AI-generated/);
    expect(JSON.parse(String(v.caption_1_words))[0]).toEqual({ w: "Day", s: 0.1, e: 0.4 });
    expect(v.caption_1).toBe("Waiting on a laptop and a login");
    expect(v.year_then).toBe("2015");
    expect(v.scene_1_text).toBeUndefined(); // stand-in variables are gone
    expect(m.composition.template_hash).toMatch(/^[0-9a-f]{64}$/);
    // compose is deterministic and idempotent: no extra fit assets
    const again = await run(m, "compose");
    expect(again.assets.filter((a) => a.role === "presenter_clip_fit")).toHaveLength(4);
  });

  it("after a line edit, generate + compose rebuilds only that scene's held clip", async () => {
    const { m: m1, run } = await setup();
    let m = await run(await run(m1, "generate"), "compose");
    const fitBefore = new Map(m.assets.filter((a) => a.role === "presenter_clip_fit" && a.status !== "superseded").map((a) => [a.scene_id!, a.id]));
    const edited: Manifest = { ...m, scenes: m.scenes.map((s) => (s.id === "s3" ? { ...s, params: { ...s.params, line: "A whole new third line here.", caption: "A whole new third line" } } : s)) };
    m = await run(await run(invalidateAssets(edited, ["scene:s3"]).manifest, "generate"), "compose");
    const fitAfter = new Map(m.assets.filter((a) => a.role === "presenter_clip_fit" && a.status !== "superseded").map((a) => [a.scene_id!, a.id]));
    for (const [sid, id] of fitBefore) expect(fitAfter.get(sid) === id).toBe(sid !== "s3");
    expect(m.composition.bindings.scene_3_media).toBe(fitAfter.get("s3"));
    expect(m.composition.variables.caption_3).toBe("A whole new third line");
  });

  it("compose refuses while a scene still has invalidated assets", async () => {
    const { m: m1, run } = await setup();
    const m = await run(m1, "generate");
    const inv = invalidateAssets(m, ["scene:s4"]).manifest;
    await expect(run(inv, "compose")).rejects.toThrow(/invalidated/);
  });

  it("clips that overrun their 4 s slot are sped up to fit and caption timings scale with them", async () => {
    const dataDir = await tmpData();
    const { transport } = fakeTransport();
    const def = createUgcDefinition({ transport, fetch: fakeFetch, media: fakeMedia(4.68), templateDir: await makeTemplate(), dataDir });
    let m = await createProject(
      { name: "t", workflow: "ugc", brief: demoBrief, params: { format: "2015-vs-2026", presenter: PRESENTER, synthetic_disclosure: true }, aspect_ratios: ["9:16"] },
      { id: "ugc-speed", dataDir, brand: FALLBACK_BRAND },
    );
    for (const s of ["analyze", "generate", "compose"] as const) m = await runPipeline(def, m, { stage: s, aspects: ["9:16"], dataDir });
    const fit = m.assets.filter((a) => a.role === "presenter_clip_fit");
    expect(fit).toHaveLength(4);
    expect(fit[0]!.input).toMatchObject({ mode: "speed_pad_v1", speed: 1.2, target_s: 4 });
    expect(JSON.parse(String(m.composition.variables.caption_1_words))[0]).toEqual({ w: "Day", s: 0.083, e: 0.333 });
  });

  it("a female presenter description gets a female voice on every beat (and her outfit edit)", async () => {
    const { m: m1, run } = await setup();
    const woman = "a fictional woman in her early 30s with shoulder-length dark hair, relaxed and approachable";
    const m = await run({ ...m1, params: { ...m1.params, presenter: woman } }, "generate");
    const vos = m.assets.filter((a) => a.role === "voiceover" && a.status !== "superseded");
    expect(vos).toHaveLength(4);
    expect(new Set(vos.map((a) => a.input.voice))).toEqual(new Set(["Rachel"]));
    expect(presenterPrompts({ ...m1, params: { ...m1.params, presenter: woman } }, "2015-vs-2026").b).toContain("put her in");
  });
});

describe("presenter voice selection", () => {
  it("derives gender from the presenter description deterministically", () => {
    expect(presenterGender(PRESENTER)).toBe("male");
    expect(presenterGender("a fictional woman in her 30s")).toBe("female");
    expect(presenterGender("A Female nurse, smiling")).toBe("female");
    expect(presenterGender("a businesswoman at her desk")).toBe("female");
    expect(presenterGender("a guy in his 40s")).toBe("male");
    expect(presenterGender("a man, she said")).toBe("male"); // first gendered word wins
    expect(presenterGender("a fictional presenter")).toBe("male"); // no gendered word -> male default
    expect(presenterGender(undefined)).toBe("male");
    // "woman"/"human"/"manager" must not read as "man"
    expect(presenterGender("a human manager, she is calm")).toBe("female");
  });
  it("maps gender to the models.json voices (overridable)", () => {
    expect(voiceFor(PRESENTER)).toBe("Adam");
    expect(voiceFor("a woman")).toBe("Rachel");
    expect(voiceFor("a woman", { male: "Brian", female: "Sarah" })).toBe("Sarah");
  });
  it("male skit outfit-edit prompt is unchanged (keeps existing presenter images cached)", () => {
    expect(presenterPrompts({ params: { presenter: PRESENTER } } as unknown as Manifest, "2015-vs-2026").b).toContain("put him in a navy quarter-zip vest");
  });
});

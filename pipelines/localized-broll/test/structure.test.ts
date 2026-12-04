/**
 * Reference-driven B-roll: scene-detect parsing, structure schema validation, plan-follows-structure,
 * N-scene template variables, and the analyze -> generate -> compose flow on a synthetic reference (real ffmpeg,
 * fake fal).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProject, runPipeline, type FalTransport } from "@ripple/core/node";
import { TemplateSpec, type Manifest } from "@ripple/core/schema";
import { shotTimings, structuredTemplateFiles } from "../../../packages/compositions/scripts/broll-structure.mjs";
import { demoBrand, demoProjectBody } from "../src/market";
import { createLocalizedBroll } from "../src/pipeline";
import { keyframeTimes, mergeCuts, parseProbe, parseScdet, shotsFromCuts, spikeCuts, type DetectedReference } from "../src/reference";
import {
  briefFromStructure, buildStructuredShots, copyFromStructure, mergeStructure, normalizePosition, referenceTextBlock, StructuredPlan, structuredPlanPrompt, VisionStructure,
  type ReferenceStructure,
} from "../src/structure";
import { clipDuration, structuredVariables, templatePlan, userLocalizedCopy } from "../src/structured";
import { brandDir, fakeProbe, tmpData } from "./helpers";

// ---------------------------------------------------------------------------------------------------------------
describe("scene detection parsing", () => {
  it("parses scdet metadata output", () => {
    const out = `frame:0    pts:73728   pts_time:6\nlavfi.scd.score=33.1\nlavfi.scd.time=6\nframe:1 pts:350208 pts_time:28.5\nlavfi.scd.time=28.5\nlavfi.scd.time=41.083333\n`;
    expect(parseScdet(out)).toEqual([6, 28.5, 41.083333]);
    expect(parseScdet("nothing here")).toEqual([]);
  });

  it("parses ffprobe json", () => {
    const p = parseProbe({ format: { duration: "70.900000" }, streams: [{ codec_type: "video", width: 1920, height: 1080, r_frame_rate: "24/1", avg_frame_rate: "24/1" }, { codec_type: "audio" }] });
    expect(p).toEqual({ duration_s: 70.9, width: 1920, height: 1080, fps: 24, has_audio: true });
    expect(() => parseProbe({ streams: [{ codec_type: "audio" }] })).toThrow(/no video/);
  });

  it("spike detector: hard cuts yes, steady camera motion no", () => {
    const fps = 10;
    // 3 s of stillness, a cut, 3 s of fast motion (diff 20 every frame), a cut into stillness.
    const d = [0, ...Array(29).fill(0.5), 120, ...Array(30).fill(20), 90, ...Array(29).fill(0.5)];
    expect(spikeCuts(d, fps)).toEqual([3, 6.1]);
  });

  it("merges cut lists and drops near-duplicates and edge cuts", () => {
    expect(mergeCuts([[6, 28.5], [6.1, 11, 28.6, 70.8]], 70.9)).toEqual([6, 11, 28.5]);
  });

  it("shotsFromCuts covers the whole video, merges short shots and caps the count", () => {
    const s = shotsFromCuts([2, 2.3, 5], 8);
    expect(s.map((x) => [x.start_s, x.end_s])).toEqual([[0, 2.3], [2.3, 5], [5, 8]]);
    expect(s.reduce((a, x) => a + x.duration_s, 0)).toBeCloseTo(8);
    const many = shotsFromCuts(Array.from({ length: 39 }, (_, i) => i + 1), 40, 0.8, 10);
    expect(many).toHaveLength(10);
    expect(many[0]!.start_s).toBe(0);
    expect(many.at(-1)!.end_s).toBe(40);
  });

  it("samples 3 keyframes per shot for short ads, fewer for long cuts", () => {
    const shots = shotsFromCuts([2, 4], 6);
    expect(keyframeTimes(shots)).toHaveLength(9);
    expect(keyframeTimes(shotsFromCuts(Array.from({ length: 19 }, (_, i) => (i + 1) * 2), 40))).toHaveLength(20);
  });
});

// ---------------------------------------------------------------------------------------------------------------
const det: DetectedReference = {
  version: "v1", sha256: "a".repeat(64), probe: { duration_s: 12, width: 1920, height: 1080, fps: 24, has_audio: true }, cuts_s: [4, 9],
  shots: [
    { index: 1, start_s: 0, end_s: 4, duration_s: 4 },
    { index: 2, start_s: 4, end_s: 9, duration_s: 5 },
    { index: 3, start_s: 9, end_s: 12, duration_s: 3 },
  ],
  keyframes: [],
};
const visionReply = () => ({
  concept: "A hero walker crosses a desert, then its texturing is shown in software.",
  subject: "T16 stilt lantern walker robot",
  setting: "desert at sunset",
  pacing: "slow, deliberate",
  music_mood: "cinematic ambient",
  text_style: "dark plate, orange accent",
  brief: { product: "", audience: "3D artists and technical artists", goal: "Try the texturing tool", headline: "", subhead: "", cta_text: "" },
  shots: [
    { index: 1, shot_type: "extreme wide establishing", subject_action: "walker stands in the desert", camera_move: "slow push in", lighting_mood: "golden sunset", setting: "desert", locale_role: "location", focus_x: 0.5, transition_in: "cut",
      on_screen_text: [{ content: "T16 STILT LANTERN", role: "title", position: "bottom left", start_s: 1, end_s: 9 }, { content: "A 43-metre walker", role: "subline", position: "lower_left", start_s: 1.2, end_s: 3.8 }] },
    { index: 2, shot_type: "screen recording of software UI", subject_action: "layers toggled", camera_move: "static", lighting_mood: "dark UI", setting: "software", locale_role: "neutral", focus_x: 0.3, transition_in: "dissolve",
      on_screen_text: [{ content: "v01 Five base materials", role: "label", position: "upper_left", start_s: 0, end_s: 5 }] },
    { index: 3, shot_type: "title card", subject_action: "end title", camera_move: "static", lighting_mood: "black", setting: "plain", locale_role: "card", focus_x: 0.5, transition_in: "fade",
      on_screen_text: [{ content: "T16 STILT LANTERN", role: "title", position: "center", start_s: 0.2, end_s: 3 }] },
  ],
});
const structure = (): ReferenceStructure => mergeStructure(det, VisionStructure.parse(visionReply()), { reference_id: "ref1", endpoint_id: "openrouter/router/vision", model: "google/gemini-3.8-flash" });
const planReply = () => ({
  market_notes: "Wild Atlantic coast and Dublin docks.",
  music_prompt: "Cinematic ambient instrumental, slow build, no vocals.",
  shots: [
    { index: 1, image_prompt: "Keep the walker and framing; replace the desert with the Cliffs of Moher at golden hour, sea mist, green turf, Atlantic swell below.", motion_prompt: "Slow push in on the walker standing on the cliff edge.", text: { kicker: "", title: "T16 STILT LANTERN", sub: "A 43-metre walker on the Atlantic coast" } },
    { index: 2, image_prompt: "", motion_prompt: "", text: null },
    { index: 3, text: { kicker: "", title: "T16 STILT LANTERN", sub: "" } },
  ],
});

describe("structure schema", () => {
  it("normalizes positions, clamps text timing to the shot, keeps detected durations", () => {
    const s = structure();
    expect(s.shots.map((x) => x.duration_s)).toEqual([4, 5, 3]);
    expect(s.shots.map((x) => x.id)).toEqual(["shot-1", "shot-2", "shot-3"]);
    expect(s.shots[0]!.on_screen_text[0]!.position).toBe("lower_left");
    expect(s.shots[0]!.on_screen_text[0]!.end_s).toBe(4); // clamped to the 4 s shot
    expect(normalizePosition("Top Right")).toBe("top");
    expect(normalizePosition("weird")).toBe("lower_left");
  });

  it("rejects a vision reply that misses or invents shots, or has a bad locale role", () => {
    const r = visionReply();
    expect(() => mergeStructure(det, VisionStructure.parse({ ...r, shots: r.shots.slice(0, 2) }), { reference_id: "x", endpoint_id: "e", model: "m" })).toThrow(/missing shot\(s\) 3/);
    expect(() => mergeStructure(det, VisionStructure.parse({ ...r, shots: [...r.shots, { ...r.shots[0], index: 4 }] }), { reference_id: "x", endpoint_id: "e", model: "m" })).toThrow(/unknown shot/);
    expect(VisionStructure.safeParse({ ...r, shots: [{ ...r.shots[0], locale_role: "somewhere" }] }).success).toBe(false);
    expect(VisionStructure.safeParse({ ...r, concept: "" }).success).toBe(false);
  });

  it("reads approved copy from the reference's titles", () => {
    expect(copyFromStructure(structure())).toEqual({ headline: "T16 STILT LANTERN", subhead: "A 43-metre walker", product: "T16 stilt lantern walker robot" });
    expect(briefFromStructure(structure())).toMatchObject({ product: "T16 stilt lantern walker robot", audience: "3D artists and technical artists", "approved_copy.headline": "T16 STILT LANTERN" });
    expect(referenceTextBlock(structure().shots[1]!)?.title).toBe("v01 Five base materials");
  });
});

describe("plan follows the structure", () => {
  it("same shots, durations, types, camera moves and text beats; localized prompts and copy", () => {
    const s = structure();
    const shots = buildStructuredShots(s, StructuredPlan.parse(planReply()));
    expect(shots).toHaveLength(s.shots.length);
    expect(shots.map((x) => x.duration_s)).toEqual(s.shots.map((x) => x.duration_s));
    expect(shots.map((x) => x.shot_type)).toEqual(s.shots.map((x) => x.shot_type));
    expect(shots.map((x) => x.camera_move)).toEqual(s.shots.map((x) => x.camera_move));
    expect(shots.map((x) => x.source)).toEqual(["generate", "reference", "card"]);
    // Text beat position + timing from the reference, copy from the plan.
    expect(shots[0]!.text).toEqual({ kicker: "", title: "T16 STILT LANTERN", sub: "A 43-metre walker on the Atlantic coast", cta: "", position: "lower_left", in_s: 1, out_s: 4 });
    // Reused screen recording: no overlay, its burned-in label is kept, framed to fit a vertical canvas.
    expect(shots[1]!.text).toBeNull();
    expect(shots[1]!.burned_in_text).toEqual(["v01 Five base materials"]);
    expect(shots[1]!.fit).toBe("contain");
    expect(shots[1]!.transition_in).toBe("fade");
    expect(shots[2]!.text?.position).toBe("center");
  });

  it("approved copy wins: product-title beats and the closing card carry the user's headline, subhead and CTA", () => {
    const shots = buildStructuredShots(structure(), StructuredPlan.parse(planReply()), { copy: { headline: "Anypainter Studio", subhead: "Texture like Substance Painter", cta_text: "Try it now", cta_url: "fal.ai" } });
    expect(shots[0]!.text).toMatchObject({ title: "Anypainter Studio", sub: "Texture like Substance Painter", cta: "" });
    expect(shots[2]!.text).toMatchObject({ title: "Anypainter Studio", sub: "Texture like Substance Painter", cta: "Try it now · fal.ai" });
  });

  it("use_reference_footage false: product / UI shots are re-shot too (and need prompts)", () => {
    const r = planReply();
    expect(() => buildStructuredShots(structure(), StructuredPlan.parse(r), { reuseFootage: false })).toThrow(/shot 2 \(neutral\) needs an image_prompt/);
    const withPrompts = { ...r, shots: [r.shots[0], { index: 2, image_prompt: "Keep the software window and framing; restage the screen recording cleanly on a calm desk.", motion_prompt: "Static shot, cursor moves.", text: { kicker: "", title: "v01 Five base materials", sub: "" } }, r.shots[2]] };
    const shots = buildStructuredShots(structure(), StructuredPlan.parse(withPrompts), { reuseFootage: false });
    expect(shots[1]!.source).toBe("generate");
    expect(shots[1]!.text?.title).toBe("v01 Five base materials");
  });

  it("market preset lines only reach the plan for the preset's own brand, user-set lines always", () => {
    const base = { brand: { name: "Rippling" } as Manifest["brand"], params: { market: "london", localized_copy: { subhead: "Onboard in London. Pay everywhere.", lower_third_title: "London" } } };
    expect(userLocalizedCopy({ ...base, brief: { product: "Anypainter Studio" } as Manifest["brief"] })).toEqual({});
    expect(userLocalizedCopy({ ...base, brief: { product: "Rippling global payroll" } as Manifest["brief"] })).toEqual({ subhead: "Onboard in London. Pay everywhere." });
    expect(userLocalizedCopy({ ...base, params: { ...base.params, localized_copy: { subhead: "Texture in London" } }, brief: { product: "Anypainter Studio" } as Manifest["brief"] })).toEqual({ subhead: "Texture in London" });
  });

  it("rejects plans that drop a shot, invent one, or skip a text beat / prompt", () => {
    const s = structure();
    const r = planReply();
    expect(() => buildStructuredShots(s, StructuredPlan.parse({ ...r, shots: r.shots.slice(0, 2) }))).toThrow(/missing shot 3/);
    expect(() => buildStructuredShots(s, StructuredPlan.parse({ ...r, shots: [...r.shots, { index: 4 }] }))).toThrow(/unknown shot/);
    expect(() => buildStructuredShots(s, StructuredPlan.parse({ ...r, shots: [{ ...r.shots[0], text: null }, r.shots[1], r.shots[2]] }))).toThrow(/no localized text/);
    expect(() => buildStructuredShots(s, StructuredPlan.parse({ ...r, shots: [{ ...r.shots[0], image_prompt: "" }, r.shots[1], r.shots[2]] }))).toThrow(/image_prompt/);
  });

  it("plan prompt carries every shot with its timing, camera move and text beats", () => {
    const p = structuredPlanPrompt(structure(), { market: "ireland", city: "Dublin", country: "Ireland", product: "T16", audience: "3D artists", approved_claims: [], localized_copy: {} });
    for (const n of [1, 2, 3]) expect(p.prompt).toContain(`- shot ${n} [`);
    expect(p.prompt).toContain("camera: slow push in");
    expect(p.prompt).toContain(`"T16 STILT LANTERN" (title, lower_left, 1-4 s)`);
  });

  it("requests clips at the shot's length within the model's range", () => {
    expect(clipDuration(4)).toBe(4);
    expect(clipDuration(5.08)).toBe(5.1);
    expect(clipDuration(17.5)).toBe(15);
    expect(clipDuration(0.5)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("N-scene template", () => {
  it("one shot scene per reference shot, frame-aligned timing, per-shot variables", () => {
    const shots = buildStructuredShots(structure(), StructuredPlan.parse(planReply()));
    const { files, spec, total_s } = structuredTemplateFiles(templatePlan(shots));
    expect(TemplateSpec.safeParse(spec).success).toBe(true);
    expect(total_s).toBe(12);
    expect(spec.scenes.map((s) => [s.id, s.start_s, s.duration_s, s.media_variable])).toEqual([
      ["shot-1", 0, 4, "scene_1_media"], ["shot-2", 4, 5, "scene_2_media"], ["shot-3", 9, 3, undefined],
    ]);
    expect(Object.keys(files).sort()).toEqual(["compositions/shot-1.html", "compositions/shot-2.html", "compositions/shot-3.html", "index-1x1.html", "index-4x5.html", "index.html", "template.json"]);
    expect(files["index.html"]).toContain(`data-duration="12"`);
    expect(files["index-4x5.html"]).toContain(`data-aspect="4x5"`);
    expect(files["compositions/shot-2.html"]).toContain("bs-contain");
    expect(files["compositions/shot-3.html"]).not.toContain("<video");

    const vars = structuredVariables(shots);
    const declared = new Set(spec.variables.map((v) => v.id));
    for (const k of Object.keys(vars)) expect(declared.has(k), k).toBe(true);
    expect(vars.scene_3_cta).toBe("");
    expect(vars).toMatchObject({ scene_1_text: "T16 STILT LANTERN", scene_1_pos: "lower_left", scene_1_text_in: 1, scene_1_text_out: 4, scene_2_text: "", scene_2_focus: 0, scene_3_pos: "center" });
  });

  it("timings never drift: boundaries are cumulative and frame-rounded", () => {
    const t = shotTimings([6, 5, 17.5, 1.3, 1.2, 41.083333 - 31, 4.2]);
    let end = 0;
    for (const s of t.shots) {
      expect(s.start_s).toBeCloseTo(end, 3);
      expect(Math.abs(s.start_s * 30 - Math.round(s.start_s * 30))).toBeLessThan(0.02); // frame grid, printed to 1 ms
      end = s.start_s + s.duration_s;
    }
    expect(t.total_s).toBeCloseTo(6 + 5 + 17.5 + 1.3 + 1.2 + 10.083333 + 4.2, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("reference-driven flow (synthetic reference, real ffmpeg, fake fal)", () => {
  it("analyze reads the reference's 3 shots; generate re-shoots location shots, reuses neutral footage; compose builds a 3-shot cut", async () => {
    const dataDir = tmpData();
    const id = "lb-structured";
    const pdir = path.join(dataDir, "projects", id);
    fs.mkdirSync(path.join(pdir, "inputs"), { recursive: true });
    const sha = "b".repeat(64);
    const ref = path.join(pdir, "inputs", `${sha}.mp4`);
    // 3 hard cuts: red 2 s, blue 3 s, green 2 s (320x180).
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:d=2:r=24", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=3:r=24", "-f", "lavfi", "-i", "color=c=green:s=320x180:d=2:r=24",
      "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0", "-pix_fmt", "yuv420p", ref]);

    const calls: { endpoint: string; input: Record<string, unknown> }[] = [];
    let n = 0;
    const transport: FalTransport = {
      async subscribe(endpoint, { input }) {
        calls.push({ endpoint, input });
        n++;
        if (endpoint === "openrouter/router/vision") {
          const r = visionReply();
          // durations are the detected ones (2/3/2), so text timings are clamped to them
          return { data: { output: JSON.stringify(r) }, requestId: `r${n}` };
        }
        if (endpoint === "openrouter/router") return { data: { output: JSON.stringify(planReply()) }, requestId: `r${n}` };
        if (endpoint === "google/nano-banana-2.1/edit") return { data: { images: [{ url: `https://fake.test/img-${n}.jpg`, content_type: "image/jpeg" }] }, requestId: `r${n}` };
        if (endpoint === "minimax/h3-max/image-to-video") return { data: { video: { url: `https://fake.test/clip-${n}.mp4`, content_type: "video/mp4" } }, requestId: `r${n}` };
        if (endpoint === "elevenlabs/music/v2.5") return { data: { audio: { url: `https://fake.test/music-${n}.mp3`, content_type: "audio/mpeg" } }, requestId: `r${n}` };
        throw new Error(`unexpected endpoint ${endpoint}`);
      },
      async upload() {
        return `https://fake.test/upload-${++n}.jpg`;
      },
    };
    const fetchFake = (async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })) as unknown as typeof fetch;
    const def = createLocalizedBroll({ dataDir, transport, fetch: fetchFake, brandDir, probe: fakeProbe });
    const body = demoProjectBody("london", await demoBrand());
    body.params = { ...body.params, reference_id: "ref1", brief_from_source: ["product", "audience", "approved_copy.headline"] };
    body.brief.approved_copy = { ...body.brief.approved_copy, subhead: "Typed by the user" };
    body.brief.references = [{ id: "ref1", url: `inputs/${sha}.mp4`, role: "reference_video", media: { content_type: "video/mp4", bytes: 1, sha256: sha } }];
    let m: Manifest = await createProject(body, { dataDir, id });

    m = await runPipeline(def, m, { dataDir, stage: "analyze" });
    const an = m.analysis as { mode: string; shots: { id: string; duration_s: number; source: string; text?: { sub?: string } | null }[]; structure: ReferenceStructure };
    expect(an.mode).toBe("structure");
    expect(an.structure.shots.map((s) => s.duration_s)).toEqual([2, 3, 2]);
    expect(m.scenes.map((s) => [s.id, s.duration_s])).toEqual([["shot-1", 2], ["shot-2", 3], ["shot-3", 2]]);
    // Brief read off the reference (vision "brief", else titles); fields the user typed are kept.
    expect(m.brief.product).toBe("T16 stilt lantern walker robot");
    expect(m.brief.audience).toBe("3D artists and technical artists");
    expect(m.brief.approved_copy.headline).toBe("T16 STILT LANTERN");
    expect(m.brief.approved_copy.subhead).toBe("Typed by the user");
    expect((m.params as { brief_from_source?: unknown }).brief_from_source).toEqual([]);
    // The approved copy wins on the product-title beat and the closing card.
    expect(an.shots[0]!.text?.sub).toBe("Typed by the user");
    const plan = calls.find((c) => c.endpoint === "openrouter/router")!;
    expect(String(plan.input.prompt)).toContain("Typed by the user");
    expect(String(plan.input.prompt)).not.toContain("Onboard in London"); // preset lines of another brand stay out
    const vision = calls.find((c) => c.endpoint === "openrouter/router/vision")!;
    expect((vision.input.image_urls as string[]).length).toBe(9); // 3 keyframes x 3 shots
    expect(vision.input.model).toBe("google/gemini-3.8-flash");

    m = await runPipeline(def, m, { dataDir, stage: "generate" });
    const count = (e: string) => calls.filter((c) => c.endpoint === e).length;
    expect(count("google/nano-banana-2.1/edit")).toBe(1); // only the location shot
    expect(count("minimax/h3-max/image-to-video")).toBe(1);
    expect(calls.find((c) => c.endpoint === "minimax/h3-max/image-to-video")!.input.duration).toBe(2);
    expect(calls.find((c) => c.endpoint === "elevenlabs/music/v2.5")!.input.music_length_ms).toBe(7000);
    const trim = m.assets.find((a) => a.scene_id === "shot-2" && a.role === "broll_clip")!;
    expect(trim.endpoint_id).toBe("local:ffmpeg");
    expect(fs.statSync(path.join(pdir, trim.local_path!)).size).toBeGreaterThan(0);

    m = await runPipeline(def, m, { dataDir, stage: "compose" });
    expect(m.composition.template).toBe("broll-structure");
    expect(Object.keys(m.composition.bindings).sort()).toEqual(["music_src", "scene_1_media", "scene_2_media"]);
    expect(m.composition.variables.scene_3_text).toBe("T16 STILT LANTERN");
    const spec = JSON.parse(fs.readFileSync(path.join(pdir, "template", "template.json"), "utf8"));
    expect(spec.duration_s).toBe(7);
    expect(fs.existsSync(path.join(pdir, "template", "assets", "brand", "brand.css"))).toBe(true);

    // Second run: everything reused, no fal calls.
    const before = calls.length;
    for (const st of ["analyze", "generate", "compose"] as const) m = await runPipeline(def, m, { dataDir, stage: st });
    expect(calls.length).toBe(before);
  }, 60000);
});

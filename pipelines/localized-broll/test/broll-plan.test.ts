/**
 * Grounded B-roll (lifecycle "Make B-roll"): the plan is written from the source ad's understanding; "plan" mode designs
 * its own cut, "sample" mode follows a previous video's structure without reusing any of its footage.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProject, runPipeline, type FalTransport } from "@ripple/core/node";
import { AdUnderstanding } from "@ripple/core/ad-understanding";
import type { Manifest } from "@ripple/core/schema";
import { demoBrand, demoProjectBody } from "../src/market";
import { createLocalizedBroll } from "../src/pipeline";
import { brollPlanPrompt, checkPlan, structureFromPlan, toStructuredPlan, withEndCard } from "../src/broll-plan";
import { buildStructuredShots } from "../src/structure";
import { groundedMode, masterImages, PRODUCT_EDIT_PREFIX, type StructuredAnalysis } from "../src/structured";
import { brandDir, fakeProbe, tmpData } from "./helpers";

const U = AdUnderstanding.parse({
  message: "fal generates 4K frames in under a second through one API; start building.",
  product: { name: "fal", category: "generative media API for developers", what_it_is: "One API for 600+ image, video and audio models, pay per output." },
  offer: "",
  claims: ["Generate 4K frames in under a second", "One API for 600+ models", "Pay per output, scale to zero"],
  proof_points: ["4K", "<1s", "600+ models"],
  audience: "Developers and AI product teams",
  tone: "fast, technical, confident",
  visual_world: { settings: ["developer desk at night", "server room"], props: ["laptop", "terminal"], people: "a developer", colors: ["black", "electric purple"], style: "dark neon tech" },
  must_keep: { headline: "model guess", cta: "model guess", other: ["fal.ai/models"] },
  broll_direction: "Developers shipping image features fast; renders appearing instantly.",
  avoid: ["fake UI numbers"],
});
const COPY = { headline: "Generate 4K frames in under a second.", subhead: "One API for 600+ image, video and audio models.", cta_text: "Start building", cta_url: "fal.ai/models" };
const long = (s: string) => `${s}, a developer at a dark desk lit by an electric purple monitor glow, shallow depth of field, 35mm lens, night city bokeh behind.`;

const planReply = (n = 4, withCard = true) => ({
  concept: "A developer ships a feature in seconds while frames render instantly.",
  market_notes: "Night-time London flat with a view of the Shard.",
  music_prompt: "Driving electronic instrumental, fast pulse, no vocals.",
  script: "Generate 4K frames in under a second.",
  shots: [
    ...Array.from({ length: n - (withCard ? 1 : 0) }, (_, i) => ({
      index: i + 1, duration_s: 3, role: i === 1 ? "product" : "scene", shot_type: "medium close-up", camera_move: "slow push in", subject_action: "developer types", setting: "London flat",
      image_prompt: long(`shot ${i + 1}`), motion_prompt: "slow push in as the developer types, monitor glow flickers", text: i === 1 || (n === 3 && i === 0) ? { kicker: "", title: "4K in <1s", sub: "" } : null, position: "lower_left",
    })),
    ...(withCard ? [{ index: n, duration_s: 3.5, role: "card", shot_type: "end card", camera_move: "static", subject_action: "headline", setting: "brand ground", image_prompt: "", motion_prompt: "", text: { kicker: "", title: "wrong headline", sub: "" }, position: "center" }] : []),
  ],
});

describe("grounded plan prompt + validation", () => {
  it("plan mode: the prompt carries the ad's product, proof points and verbatim lines, and asks for a self-designed cut", () => {
    const p = brollPlanPrompt({ understanding: U, copy: COPY, market: "london", city: "London", aspect: "9:16" });
    expect(p.prompt).toContain("generative media API for developers");
    expect(p.prompt).toContain('["4K","<1s","600+ models"]');
    expect(p.prompt).toContain('headline "Generate 4K frames in under a second."');
    expect(p.prompt).toContain('CTA "Start building"');
    expect(p.prompt).toContain("5 to 8 shots");
    expect(p.prompt).not.toMatch(/onboard|payroll|Rippling/i);
  });

  it("checkPlan appends a closing card when the model forgot it, and rejects footage shots without prompts", () => {
    const plan = checkPlan(planReply(3, false), { copy: COPY });
    expect(plan.shots).toHaveLength(4);
    expect(plan.shots[3]!.role).toBe("card");
    expect(plan.shots[3]!.text?.title).toBe(COPY.headline);
    const bad = planReply();
    bad.shots[0]!.image_prompt = "short";
    expect(() => checkPlan(bad)).toThrow(/shot 1 needs an image_prompt/);
  });

  it("structureFromPlan: the plan becomes a structure; the closing card shows the real headline + CTA", () => {
    const plan = checkPlan(planReply(), { copy: COPY });
    const st = structureFromPlan(plan, { aspect: "9:16", model: { endpoint_id: "openrouter/router", model: "m" } });
    expect(st.source.reference_id).toBe("plan");
    expect(st.source.duration_s).toBe(12.5);
    expect(st.shots.map((s) => s.locale_role)).toEqual(["location", "location", "location", "card"]);
    expect(st.shots[1]!.on_screen_text[0]!.content).toBe("4K in <1s");
    const shots = buildStructuredShots(st, toStructuredPlan(plan), { reuseFootage: false, copy: COPY, titleBeat: false });
    expect(shots[1]!.text?.title).toBe("4K in <1s"); // a plan beat is not mistaken for a product title
    expect(shots.map((s) => s.source)).toEqual(["generate", "generate", "generate", "card"]);
    expect(shots[3]!.text?.title).toBe(COPY.headline);
    expect(shots[3]!.text?.cta).toBe("Start building · fal.ai/models");
    expect(shots[0]!.text).toBeNull();
  });

  it("sample mode: the prompt lists the sample's shots and requires exactly that many", () => {
    const plan = checkPlan(planReply(), { copy: COPY });
    const st = structureFromPlan(plan, { aspect: "9:16", model: { endpoint_id: "e", model: "m" } });
    const p = brollPlanPrompt({ understanding: U, copy: COPY, market: "london", city: "London", aspect: "9:16", structure: st });
    expect(p.prompt).toContain("THE SAMPLE VIDEO");
    expect(p.prompt).toContain("exactly 4 shots");
    expect(() => checkPlan(planReply(3), { structure: st })).toThrow(/the sample has 4/);
  });

  it("withEndCard: a sample that does not end on a title card gets one (so the ad's headline + CTA close it)", () => {
    const plan = checkPlan(planReply(), { copy: COPY });
    const st = structureFromPlan(plan, { aspect: "9:16", model: { endpoint_id: "e", model: "m" } });
    expect(withEndCard(st)).toBe(st);
    const open = { ...st, shots: st.shots.slice(0, 3), source: { ...st.source, duration_s: 9 } };
    const closed = withEndCard(open);
    expect(closed.shots).toHaveLength(4);
    expect(closed.shots[3]).toMatchObject({ id: "shot-4", locale_role: "card", start_s: 9, duration_s: 3.5 });
    expect(closed.source.duration_s).toBe(12.5);
    const shots = buildStructuredShots(closed, toStructuredPlan({ ...plan, shots: [...plan.shots.slice(0, 3), { ...plan.shots[3]!, text: { kicker: "", title: "x", sub: "" } }] }), { reuseFootage: false, copy: COPY });
    expect(shots[3]!.text).toMatchObject({ title: COPY.headline, cta: "Start building · fal.ai/models" });
  });

  it("groundedMode needs an understanding", () => {
    expect(groundedMode({ params: { structure_mode: "plan" } })).toBeUndefined();
    expect(groundedMode({ params: { structure_mode: "plan", ad_understanding: U } })).toBe("plan");
    expect(groundedMode({ params: { structure_mode: "sample", ad_understanding: U } })).toBeUndefined();
    expect(groundedMode({ params: { structure_mode: "sample", ad_understanding: U, reference_id: "x" } })).toBe("sample");
  });
});

function fake(vision?: () => unknown) {
  const calls: { endpoint: string; input: Record<string, unknown> }[] = [];
  let n = 0;
  const transport: FalTransport = {
    async subscribe(endpoint, { input }) {
      calls.push({ endpoint, input });
      n++;
      if (endpoint === "openrouter/router/vision" && vision) return { data: { output: JSON.stringify(vision()) }, requestId: `r${n}` };
      if (endpoint === "openrouter/router") return { data: { output: JSON.stringify(planReply(String(input.prompt).includes("THE SAMPLE VIDEO") ? 3 : 4)) }, requestId: `r${n}` };
      if (endpoint === "google/nano-banana-2.1" || endpoint === "google/nano-banana-2.1/edit") return { data: { images: [{ url: `https://fake.test/img-${n}.jpg`, content_type: "image/jpeg" }] }, requestId: `r${n}` };
      if (endpoint === "minimax/h3-max/image-to-video") return { data: { video: { url: `https://fake.test/clip-${n}.mp4`, content_type: "video/mp4" } }, requestId: `r${n}` };
      if (endpoint === "elevenlabs/music/v2.5") return { data: { audio: { url: `https://fake.test/music-${n}.mp3`, content_type: "audio/mpeg" } }, requestId: `r${n}` };
      throw new Error(`unexpected endpoint ${endpoint}`);
    },
    async upload() {
      return `https://fake.test/upload-${++n}.jpg`;
    },
  };
  const fetchFake = (async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })) as unknown as typeof fetch;
  const count = (e: string) => calls.filter((c) => c.endpoint === e).length;
  return { calls, transport, fetchFake, count };
}

async function groundedBody(params: Record<string, unknown>) {
  const body = demoProjectBody("london", await demoBrand());
  body.brief = { ...body.brief, product: "fal", approved_copy: { ...body.brief.approved_copy, ...COPY, extra: {} }, claims: [], references: [] };
  body.params = { market: "london", localized_copy: {}, ...params };
  return body;
}

describe("grounded flows (fake fal)", () => {
  it("plan mode: one LLM call designs the cut; every footage shot is text-to-image → clip; compose builds the N-shot cut with the real end card", async () => {
    const dataDir = tmpData();
    const f = fake();
    const def = createLocalizedBroll({ dataDir, transport: f.transport, fetch: f.fetchFake, brandDir, probe: fakeProbe });
    let m: Manifest = await createProject(await groundedBody({ structure_mode: "plan", ad_understanding: U }), { dataDir, id: "lb-plan" });
    m = await runPipeline(def, m, { dataDir, stage: "analyze" });
    const an = m.analysis as unknown as StructuredAnalysis;
    expect(an.source_mode).toBe("plan");
    expect(an.broll_plan?.concept).toMatch(/developer/);
    expect(f.count("openrouter/router")).toBe(1);
    expect(f.count("openrouter/router/vision")).toBe(0);
    const prompt = String(f.calls[0]!.input.prompt);
    expect(prompt).toContain("Generate 4K frames in under a second.");
    expect(prompt).not.toMatch(/Onboard in London|payroll/i);
    expect(m.scenes.map((s) => s.id)).toEqual(["shot-1", "shot-2", "shot-3", "shot-4"]);

    m = await runPipeline(def, m, { dataDir, stage: "generate" });
    expect(f.count("google/nano-banana-2.1")).toBe(3);
    expect(f.count("google/nano-banana-2.1/edit")).toBe(0);
    expect(f.calls.find((c) => c.endpoint === "google/nano-banana-2.1")!.input.aspect_ratio).toBe(m.aspect_ratios[0]);
    expect(f.count("minimax/h3-max/image-to-video")).toBe(3);
    expect(f.calls.find((c) => c.endpoint === "elevenlabs/music/v2.5")!.input.music_length_ms).toBe(12500);

    m = await runPipeline(def, m, { dataDir, stage: "compose" });
    expect(m.composition.template).toBe("broll-structure");
    expect(m.composition.variables.scene_4_text).toBe(COPY.headline);
    expect(m.composition.variables.scene_4_cta).toBe("Start building · fal.ai/models");
    expect(m.composition.variables.scene_2_text).toBe("4K in <1s");
  }, 60000);

  it("sample mode: the sample's 3 shots are kept but no frame / footage of it is reused (neutral shots re-made too)", async () => {
    const dataDir = tmpData();
    const id = "lb-sample";
    const pdir = path.join(dataDir, "projects", id);
    fs.mkdirSync(path.join(pdir, "inputs"), { recursive: true });
    const sha = "c".repeat(64);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:d=2:r=24", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=3:r=24", "-f", "lavfi", "-i", "color=c=green:s=320x180:d=2:r=24",
      "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0", "-pix_fmt", "yuv420p", path.join(pdir, "inputs", `${sha}.mp4`)]);
    const vision = () => ({
      concept: "A robot walker crosses a desert, then software.", subject: "walker robot", setting: "desert", pacing: "slow", music_mood: "ambient", text_style: "dark plate",
      shots: [
        { index: 1, shot_type: "wide establishing", subject_action: "walker in desert", camera_move: "push in", lighting_mood: "sunset", setting: "desert", locale_role: "location", on_screen_text: [{ content: "T16", role: "title", position: "lower_left", start_s: 0.2, end_s: 2 }] },
        { index: 2, shot_type: "screen recording of software UI", subject_action: "layers", camera_move: "static", lighting_mood: "dark", setting: "software", locale_role: "neutral", on_screen_text: [] },
        { index: 3, shot_type: "title card", subject_action: "end", camera_move: "static", lighting_mood: "black", setting: "plain", locale_role: "card", on_screen_text: [{ content: "T16", role: "title", position: "center", start_s: 0.2, end_s: 2 }] },
      ],
    });
    const f = fake(vision);
    const def = createLocalizedBroll({ dataDir, transport: f.transport, fetch: f.fetchFake, brandDir, probe: fakeProbe });
    const body = await groundedBody({ structure_mode: "sample", ad_understanding: U, reference_id: "ref1", use_reference_footage: false });
    body.brief.references = [{ id: "ref1", url: `inputs/${sha}.mp4`, role: "structure_reference", media: { content_type: "video/mp4", bytes: 1, sha256: sha } }];
    let m: Manifest = await createProject(body, { dataDir, id });
    m = await runPipeline(def, m, { dataDir, stage: "analyze" });
    const an = m.analysis as unknown as StructuredAnalysis;
    expect(an.source_mode).toBe("sample");
    expect(an.shots.map((s) => s.source)).toEqual(["generate", "generate", "card"]);
    expect(an.shots.map((s) => s.duration_s)).toEqual([2, 3, 2]);
    expect(an.shots[0]!.text?.title).toBe(COPY.headline); // the sample's product title beat shows this ad's headline
    expect(an.shots[2]!.text?.cta).toBe("Start building · fal.ai/models");
    const plan = f.calls.find((c) => c.endpoint === "openrouter/router")!;
    expect(String(plan.input.prompt)).toContain("walker robot"); // told what the sample is (so it is NOT copied)

    m = await runPipeline(def, m, { dataDir, stage: "generate" });
    expect(f.count("google/nano-banana-2.1")).toBe(2);
    expect(f.count("google/nano-banana-2.1/edit")).toBe(0);
    expect(m.assets.some((a) => a.endpoint_id === "local:ffmpeg" && a.role === "broll_clip")).toBe(false);
  }, 60000);

  it("from a master ad: product shots are edited from the master's product picture, scene shots stay text-to-image", async () => {
    const dataDir = tmpData();
    const id = "lb-master";
    const pdir = path.join(dataDir, "projects", id);
    fs.mkdirSync(path.join(pdir, "inputs"), { recursive: true });
    const still = "a".repeat(64);
    const product = "b".repeat(64);
    for (const [sha, c] of [[still, "purple"], [product, "white"]] as const)
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${c}:s=400x500:d=1`, "-frames:v", "1", path.join(pdir, "inputs", `${sha}.png`)]);
    const f = fake();
    const def = createLocalizedBroll({ dataDir, transport: f.transport, fetch: f.fetchFake, brandDir, probe: fakeProbe });
    const body = await groundedBody({ structure_mode: "plan", ad_understanding: U, source_master: { project_id: "master-1", reference_id: "ref-ad", product_reference_id: "ref-product", name: "Master" } });
    body.brief.references = [
      { id: "ref-ad", url: `inputs/${still}.png`, role: "source_ad", media: { content_type: "image/png", bytes: 1, sha256: still } },
      { id: "ref-product", url: `inputs/${product}.png`, role: "source_product", media: { content_type: "image/png", bytes: 1, sha256: product } },
    ];
    let m: Manifest = await createProject(body, { dataDir, id });
    expect(masterImages(m)?.product?.id).toBe("ref-product");
    expect(masterImages({ ...m, brief: { ...m.brief, references: [m.brief.references[0]!] } })?.product?.id).toBe("ref-ad"); // no product picture: the ad itself
    m = await runPipeline(def, m, { dataDir, stage: "analyze" });
    expect(String(f.calls[0]!.input.prompt)).toMatch(/real product picture from the source ad/);
    m = await runPipeline(def, m, { dataDir, stage: "generate" });
    // planReply: shot 2 is the product shot, shots 1 + 3 are scenes, shot 4 the card.
    expect(f.count("google/nano-banana-2.1/edit")).toBe(1);
    expect(f.count("google/nano-banana-2.1")).toBe(2);
    const edit = f.calls.find((c) => c.endpoint === "google/nano-banana-2.1/edit")!;
    expect(edit.input.image_urls).toEqual([expect.stringMatching(/^https:\/\/fake\.test\/upload-/)]);
    expect(String(edit.input.prompt)).toContain(PRODUCT_EDIT_PREFIX);
    expect(String(edit.input.prompt)).toContain("shot 2");
    const asset = m.assets.find((a) => a.scene_id === "shot-2" && a.role === "reference_image")!;
    expect(asset.endpoint_id).toBe("google/nano-banana-2.1/edit");
    expect(asset.input._source_sha256).toBe(product);
    // Unchanged master: a second generate reuses everything; a project without a master never edits.
    const before = f.calls.length;
    m = await runPipeline(def, m, { dataDir, stage: "generate" });
    expect(f.calls.length).toBe(before);
    expect(masterImages({ params: { structure_mode: "plan", ad_understanding: U }, brief: { ...m.brief, references: [] } })).toBeUndefined();
  }, 60000);
});

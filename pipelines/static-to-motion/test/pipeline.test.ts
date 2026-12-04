/** Stage wiring with mocked fal (transport + fetch) and a fake renderer: no network, no Chrome. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { changedDependencyKeys, invalidateAssets, runPipeline, RegenerateRefusedError, type FalTransport, type Manifest, type ProgressEvent, type RunCommand, type SubscribeOptions } from "@ripple/core";
import { makeManifest } from "../src/fixtures";
import { createStaticToMotion } from "../src/pipeline";

const W = 200, H = 250;
let SOURCE: Buffer, CUTOUT: Buffer, MASK: Buffer, PLATE: Buffer;
let plateOverride: Buffer | undefined;

beforeAll(async () => {
  SOURCE = await sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } })
    .composite([{ input: await sharp({ create: { width: 60, height: 80, channels: 3, background: "#dddddd" } }).png().toBuffer(), left: 120, top: 140 },
      { input: await sharp({ create: { width: 60, height: 10, channels: 3, background: "#6a004f" } }).png().toBuffer(), left: 10, top: 225 }])
    .png().toBuffer();
  CUTOUT = await sharp({ create: { width: 72, height: 96, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: await sharp({ create: { width: 50, height: 70, channels: 4, background: { r: 220, g: 220, b: 220, alpha: 1 } } }).png().toBuffer(), left: 11, top: 13 }])
    .png().toBuffer();
  MASK = await sharp({ create: { width: W, height: H, channels: 3, background: "#000000" } })
    .composite([{ input: await sharp({ create: { width: 60, height: 80, channels: 3, background: "#ffffff" } }).png().toBuffer(), left: 120, top: 140 }])
    .png().toBuffer();
  PLATE = await sharp({ create: { width: 90, height: 160, channels: 3, background: "#fdfdfd" } }).png().toBuffer();
});

const ANALYSIS = JSON.stringify({
  aspect: "4:5",
  background: { description: "gradient", colors: ["#ffffff", "#f7b55c"] },
  text_blocks: [{ text: "Hey there! 👋", role: "headline", box_2d: [20, 40, 80, 500], color: "#6a004f" }],
  products: [{ name: "Earbuds", segment_prompt: "earbud", box_2d: [560, 600, 880, 900] }],
  logo: { text: "RIPPLING", box_2d: [900, 50, 940, 350] },
  palette: ["#6a004f", "#f7b55c", "#8c005e"],
});

interface Mock extends FalTransport { calls: { endpoint: string; input: Record<string, unknown> }[]; uploads: number }
function mockFal(opts: { badJsonFirst?: boolean } = {}): Mock {
  let llm = 0;
  const t: Mock = {
    calls: [],
    uploads: 0,
    async subscribe(endpoint: string, o: SubscribeOptions) {
      t.calls.push({ endpoint, input: o.input });
      const n = t.calls.length;
      if (endpoint.startsWith("openrouter/")) {
        llm++;
        return { data: { output: opts.badJsonFirst && llm === 1 ? "I cannot comply" : ANALYSIS, usage: { cost: 0.02 } }, requestId: `r${n}` };
      }
      if (endpoint.includes("upscale")) return { data: { image: { url: `https://fal.test/source-${n}.png`, content_type: "image/png" } }, requestId: `r${n}` };
      if (endpoint.includes("sam-3")) return { data: { masks: [{ url: `https://fal.test/mask-${n}.png` }], boxes: [o.input.prompt === "logo" ? [0.2, 0.92, 0.3, 0.04] : [0.75, 0.72, 0.3, 0.32]], scores: [0.95] }, requestId: `r${n}` };
      if (endpoint.includes("florence")) return { data: { results: { quad_boxes: [{ x: 10, y: 5, w: 120, h: 14, label: "</s>Hey there!" }] } }, requestId: `r${n}` };
      if (endpoint.includes("birefnet")) return { data: { image: { url: `https://fal.test/cutout-${n}.png`, content_type: "image/png" } }, requestId: `r${n}` };
      if (endpoint.includes("image-to-video")) return { data: { video: { url: `https://fal.test/clip-${n}.mp4`, content_type: "video/mp4" } }, requestId: `r${n}` };
      return { data: { images: [{ url: `https://fal.test/plate-${n}.png`, content_type: "image/png" }] }, requestId: `r${n}` };
    },
    async upload() {
      t.uploads++;
      return `https://fal.test/upload-${t.uploads}.png`;
    },
  };
  return t;
}

const fakeFetch: typeof fetch = (async (u: string | URL | Request) => {
  const url = String(u);
  const body = url.includes("/source-") ? SOURCE : url.includes("/mask-") ? MASK : url.includes("/cutout-") ? CUTOUT : url.endsWith(".mp4") ? Buffer.from([0, 0, 0, 1]) : (plateOverride ?? PLATE);
  return new Response(new Uint8Array(body), { status: 200, headers: { "content-type": url.endsWith(".mp4") ? "video/mp4" : "image/png" } });
}) as typeof fetch;

/** Fake hyperframes/ffprobe/ffmpeg: writes the output file and reports a 1080x1920 8 s video. */
const renders: string[][] = [];
const fakeRun: RunCommand = async (cmd, args) => {
  if (cmd === "npx") {
    renders.push(args);
    const out = args[args.indexOf("-o") + 1]!;
    await fs.writeFile(out, "mp4");
    return { code: 0, stdout: "", stderr: "" };
  }
  if (cmd === "ffprobe") return { code: 0, stdout: JSON.stringify({ streams: [{ width: 1080, height: 1920 }], format: { duration: "8.0" } }), stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

async function setup(treatment: "subtle" | "product" | "reinterpretation", fal = mockFal()) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "stm-"));
  const def = createStaticToMotion({ transport: fal, fetch: fakeFetch, dataDir, run: fakeRun, renderBackend: "local", quality: "draft", brandDir: path.join(dataDir, "no-brand") });
  const m = makeManifest({ ad: "product-offer", treatment, aspects: ["9:16", "4:5"] });
  return { dataDir, def, m, fal };
}

describe("static-to-motion stage wiring (mocked fal)", () => {
  it("runs analyze → generate → compose → render with the expected fal calls and renders per aspect", async () => {
    const { dataDir, def, m, fal } = await setup("subtle");
    const events: string[] = [];
    const out = await runPipeline(def, m, { dataDir, onProgress: (e) => events.push(`${e.stage}:${e.status}`) });
    const endpoints = fal.calls.map((c) => c.endpoint);
    expect(endpoints).toEqual([
      "topaz/upscale/image/precision", "openrouter/router/vision", "fal-ai/sam-3/image", "fal-ai/birefnet/v2", "fal-ai/sam-3/image", "fal-ai/florence-2-large/ocr-with-region", "fal-ai/nano-banana-pro/edit",
    ]);
    // private keys never reach fal; the plate edit asks for 9:16
    expect(fal.calls.every((c) => Object.keys(c.input).every((k) => !k.startsWith("_")))).toBe(true);
    expect(fal.calls.find((c) => c.endpoint.includes("nano-banana"))!.input.aspect_ratio).toBe("9:16");
    const roles = out.assets.filter((a) => a.status === "succeeded").map((a) => a.role).sort();
    expect(roles).toEqual(["background_plate", "layer_analysis", "logo_cutout", "logo_segmentation", "plate_input", "product_crop", "product_cutout", "product_cutout_raw", "product_segmentation", "source_upscaled", "text_regions"]);
    expect(out.composition.bindings.product_src).toMatch(/^product_cutout-/);
    expect(out.composition.template_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.renders.map((r) => [r.aspect, r.status])).toEqual([["9:16", "succeeded"], ["4:5", "succeeded"]]);
    expect(renders.at(-1)).toContain("index-4x5.html");
    expect(events).toContain("render:completed");
    // the bundle carries the cutout and resolved variables
    const vars = JSON.parse(await fs.readFile(path.join(dataDir, "projects", m.id, "build/4x5/variables.json"), "utf8"));
    expect(vars.product_src).toMatch(/^assets\/gen\/product_cutout-.*\.png$/);
    expect(vars.logo_src).toMatch(/^assets\/gen\/logo_cutout-.*\.png$/);
    expect(vars.end_line).toBe("Save hours every week.");
    expect(vars.kinetic_line_1).toBe("");
    expect(vars.headline).toBe("Hey there! 👋");
    expect(vars.treatment).toBe("subtle");
    const cut = out.assets.find((a) => a.role === "product_cutout" && a.status === "succeeded")!;
    const meta = await sharp(path.join(dataDir, "projects", m.id, cut.local_path!)).metadata();
    expect(meta.hasAlpha).toBe(true);
  });

  it("an inverted plate fails the fidelity check: one strict retry, then the deterministic plate (recorded)", async () => {
    plateOverride = await sharp({ create: { width: 90, height: 160, channels: 3, background: "#050505" } }).png().toBuffer(); // white source → black plate
    try {
      const { dataDir, def, m, fal } = await setup("subtle");
      const an = await runPipeline(def, m, { dataDir, stage: "analyze" });
      const out = await runPipeline(def, an, { dataDir, stage: "generate" });
      const edits = fal.calls.filter((c) => c.endpoint.includes("nano-banana"));
      expect(edits).toHaveLength(2);
      expect(String(edits[1]!.input.prompt)).toMatch(/EXACTLY/);
      const plate = out.assets.find((a) => a.role === "background_plate" && a.status === "succeeded")!;
      expect(plate.endpoint_id).toBe("local:sharp");
      const pc = (out.analysis as { plate_check: { ok: boolean; asset_id: string; attempts: { verdict: string; endpoint_id: string }[] } }).plate_check;
      expect(pc.ok).toBe(true);
      expect(pc.asset_id).toBe(plate.id);
      expect(pc.attempts.map((a) => a.verdict)).toEqual(["inverted", "inverted", "ok"]);
      expect(pc.attempts.map((a) => a.endpoint_id)).toEqual(["fal-ai/nano-banana-pro/edit", "fal-ai/nano-banana-pro/edit", "local:sharp"]);
    } finally {
      plateOverride = undefined;
    }
  });

  it("reinterpretation adds an alternate background and an image-to-video clip", async () => {
    const { dataDir, def, m, fal } = await setup("reinterpretation");
    const out = await runPipeline(def, m, { dataDir, stage: undefined });
    expect(fal.calls.map((c) => c.endpoint).slice(-2)).toEqual(["fal-ai/nano-banana-pro/edit", "fal-ai/kling-video/v2.5-turbo/pro/image-to-video"]);
    // B3's template (packages/compositions/templates/static-to-motion): video bg + alternate background layer
    expect(out.composition.bindings.bg_video_src).toMatch(/^background_clip-/);
    expect(out.composition.bindings.background_src).toMatch(/^background_alt-/);
    expect(out.composition.aspect_overrides["9:16"]!.use_bg_video).toBe(true);
  });

  it("a copy-only change re-runs compose + render with zero fal calls", async () => {
    const { dataDir, def, m, fal } = await setup("product");
    const first = await runPipeline(def, m, { dataDir });
    const n = fal.calls.length;
    const next: Manifest = { ...first, brief: { ...first.brief, approved_copy: { ...first.brief.approved_copy, headline: "Hello HR teams!" } } };
    const inv = invalidateAssets(next, changedDependencyKeys(first, next));
    expect(inv.invalidated).toEqual([]);
    const second = await runPipeline(def, inv.manifest, { dataDir });
    expect(fal.calls.length).toBe(n);
    const vars = JSON.parse(await fs.readFile(path.join(dataDir, "projects", m.id, "build/9x16/variables.json"), "utf8"));
    expect(vars.headline).toBe("Hello HR teams!");
    expect(second.renders.filter((r) => r.status === "succeeded")).toHaveLength(4);
  });

  it("a second project for the same ad hits the shared cache (no fal calls for upstream assets)", async () => {
    const fal = mockFal();
    const a = await setup("subtle", fal);
    await runPipeline(a.def, a.m, { dataDir: a.dataDir });
    const n = fal.calls.length;
    const m2 = makeManifest({ ad: "product-offer", treatment: "product", aspects: ["9:16"], id: "stm-second" });
    const out = await runPipeline(a.def, m2, { dataDir: a.dataDir });
    expect(fal.calls.length).toBe(n);
    expect(out.assets.filter((x) => !x.endpoint_id.startsWith("local:")).every((x) => x.cache_hit)).toBe(true);
  });

  it("retries the layer analysis on invalid JSON", async () => {
    const { dataDir, def, m, fal } = await setup("subtle", mockFal({ badJsonFirst: true }));
    const out = await runPipeline(def, m, { dataDir, stage: "analyze" });
    expect(fal.calls.filter((c) => c.endpoint.startsWith("openrouter/"))).toHaveLength(2);
    expect((out.analysis as { warnings: string[] }).warnings[0]).toMatch(/attempt 1/);
  });

  it("regenerating the cutout rebuilds its trimmed dependant", async () => {
    const { dataDir, def, m } = await setup("subtle");
    const out = await runPipeline(def, m, { dataDir, stage: undefined });
    const raw = out.assets.find((a) => a.role === "product_cutout_raw" && a.status === "succeeded")!;
    const ctx = { runId: "run-x", signal: new AbortController().signal, aspects: ["9:16" as const], dataDir, emit: () => {}, throwIfAborted: () => {} };
    const next = await def.regenerate!(out, raw.id, ctx);
    const live = next.assets.filter((a) => a.role === "product_cutout" && a.status === "succeeded" && !a.invalidated);
    expect(live).toHaveLength(1);
    expect(live[0]!.depends_on).toContain(`asset:${next.assets.find((a) => a.role === "product_cutout_raw" && a.status === "succeeded")!.id}`);
    expect(next.assets.find((a) => a.id === raw.id)!.status).toBe("superseded");
  });

  it("regenerate keeps the paid asset when rebuilding dependants fails (e.manifest)", async () => {
    const fal = mockFal();
    const { dataDir, def, m } = await setup("reinterpretation", fal);
    const out = await runPipeline(def, m, { dataDir, stage: undefined });
    const plate = out.assets.find((a) => a.role === "background_plate" && a.status === "succeeded")!;
    const inner = fal.subscribe.bind(fal);
    fal.subscribe = async (endpoint, o) => {
      if (endpoint.includes("image-to-video")) throw new Error("kling down");
      return inner(endpoint, o);
    };
    const ctx = { runId: "run-x", signal: new AbortController().signal, aspects: ["9:16" as const], dataDir, emit: () => {}, throwIfAborted: () => {} };
    const err = await def.regenerate!(out, plate.id, ctx).catch((e) => e);
    expect(err.message).toBe("kling down");
    const saved = err.manifest as Manifest;
    const fresh = saved.assets.find((a) => a.role === "background_plate" && a.status === "succeeded")!;
    expect(fresh.parent_asset_id).toBe(plate.id);
    expect(saved.assets.find((a) => a.id === plate.id)!.status).toBe("superseded");
    // The alternate background was rebuilt (paid) before the clip failed: it is in the hand-back too.
    expect(saved.assets.filter((a) => a.role === "background_alt" && a.status === "succeeded" && !a.invalidated)).toHaveLength(1);
  });

  it("regenerating an analyze output (source_upscaled) is refused before any fal call", async () => {
    const fal = mockFal();
    const { dataDir, def, m } = await setup("subtle", fal);
    const out = await runPipeline(def, m, { dataDir, stage: undefined });
    const up = out.assets.find((a) => a.role === "source_upscaled" && a.status === "succeeded")!;
    const n = fal.calls.length;
    const ctx = { runId: "run-x", signal: new AbortController().signal, aspects: ["9:16" as const], dataDir, emit: () => {}, throwIfAborted: () => {} };
    await expect(def.regenerate!(out, up.id, ctx)).rejects.toBeInstanceOf(RegenerateRefusedError);
    expect(fal.calls).toHaveLength(n);
  });

  it("a reused render reports its own render_id", async () => {
    const { dataDir, def, m } = await setup("subtle");
    const out = await runPipeline(def, m, { dataDir, stage: undefined });
    const events: ProgressEvent[] = [];
    const again = await runPipeline(def, out, { dataDir, stage: "render", onProgress: (e) => events.push(e) });
    const ids = events.filter((e) => e.render_id).map((e) => e.render_id);
    expect(again.renders).toHaveLength(2);
    expect(ids).toEqual(out.renders.map((r) => r.id));
  });
});

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createReviewStage, type ReviewStageOptions } from "../src/node/review";
import type { StageContext } from "../src/node/runner";
import type { Manifest, RenderRecord } from "../src/schema";
import { makeManifest, mockTransport, tmpDir } from "./helpers";

const hasFfmpeg = spawnSync(process.env.HYPERFRAMES_FFMPEG_PATH ?? "ffmpeg", ["-version"]).status === 0;

/** A 2 s 1080x1920 test video in <project>/renders/<id>.mp4 and its RenderRecord. */
async function fakeRender(dataDir: string, m: Manifest, id: string, color = "0xeeeeee"): Promise<RenderRecord> {
  const dir = path.join(dataDir, "projects", m.id, "renders");
  await fs.mkdir(dir, { recursive: true });
  const r = spawnSync(process.env.HYPERFRAMES_FFMPEG_PATH ?? "ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=1080x1920:d=2:r=30`, "-pix_fmt", "yuv420p", path.join(dir, `${id}.mp4`)]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  return {
    id, aspect: "9:16", status: "succeeded", backend: "local", input: { project_url: "x", composition: "index.html", fps: 30, quality: "draft", format: "mp4", variables: {}, strict_variables: true },
    bundle_hash: "h", latency_ms: 0, created_at: new Date().toISOString(), local_path: `renders/${id}.mp4`,
    output: { video: { url: "x", width: 1080, height: 1920, duration: 2, fps: 30, content_type: "video/mp4" }, thumbnail: { url: "x" }, render_time_seconds: 1, billed_output_seconds: 2 },
  } as RenderRecord;
}

function ctxFor(dataDir: string): StageContext & { messages: string[] } {
  const messages: string[] = [];
  return { runId: "r", signal: new AbortController().signal, aspects: ["9:16"], dataDir, emit: (e) => e.message && messages.push(e.message), throwIfAborted() {}, messages };
}

describe.skipIf(!hasFfmpeg)("review stage", () => {
  it("high-severity legibility → one fix + re-review; the fixed render passes; nothing loops", async () => {
    const dataDir = await tmpDir();
    let m = makeManifest({ aspect_ratios: ["9:16"] });
    m = { ...m, renders: [await fakeRender(dataDir, m, "render-9x16-aaaaaa")] };
    let visionCalls = 0;
    const transport = mockTransport((_endpoint, o) => {
      visionCalls++;
      const urls = (o.input.image_urls as string[]).join(",");
      // First render: unreadable subhead. Fixed render (different frames → different upload urls): clean.
      return visionCalls > 1 && urls.length > 0
        ? { output: '{"summary":"clean","issues":[]}', usage: { cost: 0.004 } }
        : { output: '```json\n{"summary":"subhead unreadable","issues":[{"t":1.25,"element":"subhead","kind":"legibility","severity":"high","note":"busy ground"}]}\n```', usage: { cost: 0.005 } };
    });
    let fixes = 0;
    const fix: ReviewStageOptions["fix"] = async (mm) => {
      fixes++;
      return { manifest: { ...mm, renders: [...mm.renders, await fakeRender(dataDir, mm, "render-9x16-bbbbbb", "0xdde4ff")] }, applied: "panel" };
    };
    const stage = createReviewStage({ dataDir, transport, mode: "full", target: () => ({ beats: [1.0], context: 'Headline: "Hi"' }), fix });
    const ctx = ctxFor(dataDir);
    const out = await stage(m, ctx);
    expect(fixes).toBe(1);
    const [first, second] = out.renders;
    expect(first!.qa).toMatchObject({ status: "issues", fixed_by: "render-9x16-bbbbbb", model: "google/gemini-3.8-flash", endpoint_id: "openrouter/router/vision" });
    expect(first!.qa!.issues[0]).toMatchObject({ element: "subhead", severity: "high", source: "vision" });
    expect(first!.qa!.frames).toContain(1);
    expect(first!.qa!.sheets.length).toBeGreaterThan(0);
    expect(second!.qa).toMatchObject({ status: "pass", fix: { applied: "panel", from_render_id: "render-9x16-aaaaaa" } });
    expect(first!.qa!.cost_usd).toBe(0.005);

    // Already reviewed: a second run makes no vision call.
    const before = visionCalls;
    await stage(out, ctxFor(dataDir));
    expect(visionCalls).toBe(before);
  });

  it("high issues left after the fix attempt mark the render blocking; a vision failure keeps the free checks' issues", async () => {
    const one = async (reply: string, target: Awaited<ReturnType<ReviewStageOptions["target"]>> = {}) => {
      const dataDir = await tmpDir();
      let m = makeManifest({ aspect_ratios: ["9:16"] });
      m = { ...m, renders: [await fakeRender(dataDir, m, "render-9x16-dddddd")] };
      const transport = mockTransport(() => ({ output: reply, usage: { cost: 0.003 } }));
      return (await createReviewStage({ dataDir, transport, mode: "full", layout: false, target: () => target })(m, ctxFor(dataDir))).renders[0]!.qa!;
    };
    // A medium "clipped" on the CTA → high by policy; no fix offered → blocking.
    expect(await one('{"summary":"cta cut","issues":[{"t":1,"element":"cta","kind":"clipped","severity":"medium"}]}')).toMatchObject({ status: "issues", blocking: true, issues: [{ element: "cta", severity: "high" }] });
    expect(await one('{"summary":"ok","issues":[]}')).toMatchObject({ status: "pass", blocking: false });
    // Vision fails, a free check found a high issue: reported as issues (not "failed"), blocking.
    const inks = [{ element: "headline", color: "#ffffff", backings: ["#fefefe"], large: true, t: 1 }];
    const vfail = await one("no json here", { inks });
    expect(vfail).toMatchObject({ status: "issues", blocking: true, issues: [{ element: "headline", severity: "high", source: "contrast" }] });
    expect(vfail.error).toMatch(/^vision QA/);
  });

  it("RIPPLE_QA=off skips; contrast mode makes no vision call; a broken reply is reported, not thrown", async () => {
    const dataDir = await tmpDir();
    let m = makeManifest({ aspect_ratios: ["9:16"] });
    m = { ...m, renders: [await fakeRender(dataDir, m, "render-9x16-cccccc")] };
    const transport = mockTransport(() => ({ output: "I could not decide." }));
    const off = await createReviewStage({ dataDir, transport, mode: "off", target: () => ({}) })(m, ctxFor(dataDir));
    expect(off.renders[0]!.qa).toBeUndefined();
    const cheap = await createReviewStage({ dataDir, transport, mode: "contrast", target: () => ({}) })(m, ctxFor(dataDir));
    expect(cheap.renders[0]!.qa).toMatchObject({ status: "pass", cost_usd: 0 });
    expect(transport.calls.length).toBe(0);
    const broken = await createReviewStage({ dataDir, transport, mode: "full", target: () => ({}) })(m, ctxFor(dataDir));
    expect(broken.renders[0]!.qa).toMatchObject({ status: "failed" });
    expect(broken.renders[0]!.qa!.error).toMatch(/no JSON/);
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBundle } from "../src/node/bundle";
import { generate } from "../src/node/fal";
import { render, type RunCommand } from "../src/node/render";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

async function setup() {
  const root = await tmpDir();
  const t = path.join(root, "tpl");
  await fs.mkdir(t, { recursive: true });
  for (const f of ["index.html", "index-4x5.html", "index-1x1.html"]) await fs.writeFile(path.join(t, f), "<html></html>");
  const dataDir = path.join(root, "data");
  const m = makeManifest();
  const bundle = await buildBundle({ manifest: m, aspect: "1:1", dataDir, templateDir: t, brandDir: path.join(root, "nobrand") });
  return { dataDir, m, bundle };
}

describe("render", () => {
  it("endpoint backend uploads the zip, calls the render app, downloads output, appends a record, and reuses on identical input", async () => {
    const { dataDir, m, bundle } = await setup();
    const tr = mockTransport(() => ({
      video: { url: "https://fal.test/v.mp4", width: 1080, height: 1080, duration: 9, fps: 30, content_type: "video/mp4" },
      thumbnail: { url: "https://fal.test/t.jpg" },
      render_time_seconds: 4,
      billed_output_seconds: 9,
    }));
    const r = await render(bundle, {}, { manifest: m, dataDir, backend: "endpoint", transport: tr, fetch: fakeFetch, endpointId: "me/app/render" });
    expect(tr.uploads).toBe(1);
    expect(tr.calls[0]!.endpoint).toBe("me/app/render");
    expect(tr.calls[0]!.input).toMatchObject({ project_url: "https://fal.test/upload-1.zip", composition: "index-1x1.html", fps: 30, strict_variables: true });
    expect(r.record).toMatchObject({ backend: "fal", status: "succeeded", bundle_hash: bundle.bundle_hash });
    expect(r.manifest.renders).toHaveLength(1);
    const again = await render(bundle, {}, { manifest: r.manifest, dataDir, backend: "endpoint", transport: tr, fetch: fakeFetch, endpointId: "me/app/render" });
    expect(again.record.id).toBe(r.record.id);
    expect(tr.calls).toHaveLength(1);
  });

  it("endpoint errors map the fal detail type and record a failed render", async () => {
    const { dataDir, m, bundle } = await setup();
    const tr = mockTransport(() => {
      throw Object.assign(new Error("bad"), { body: { detail: [{ type: "invalid_variables", msg: "undeclared key", ctx: { key: "x" } }] } });
    });
    const ctx = { manifest: m, dataDir, backend: "endpoint" as const, transport: tr, endpointId: "me/app/render" };
    const err = await render(bundle, {}, ctx).catch((e) => e);
    expect(err).toMatchObject({ name: "RenderFailedError", record: { status: "failed", error: { type: "invalid_variables" } } });
    // e.manifest carries the failed record (callers persist it); the caller's ctx is not mutated.
    expect(err.manifest.renders).toEqual([err.record]);
    expect(ctx.manifest).toBe(m);
  });

  it("local backend shells out to hyperframes with the contract flags", async () => {
    const { dataDir, m, bundle } = await setup();
    const calls: string[][] = [];
    const run: RunCommand = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "npx") await fs.writeFile(args[args.indexOf("-o") + 1]!, "video");
      if (cmd === "ffprobe") return { code: 0, stdout: JSON.stringify({ streams: [{ width: 1080, height: 1080 }], format: { duration: "8.04" } }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await render(bundle, { quality: "high", fps: 60 }, { manifest: m, dataDir, backend: "local", run });
    const npx = calls.find((c) => c[0] === "npx")!;
    expect(npx).toContain("hyperframes@0.9.13");
    expect(npx).toEqual(expect.arrayContaining(["-c", "index-1x1.html", "--fps", "60", "--quality", "high", "--format", "mp4", "--strict-variables"]));
    expect(r.record.backend).toBe("local");
    expect(r.record.output!.billed_output_seconds).toBe(8.1);
    expect(r.record.local_path).toMatch(/^renders\/.+\.mp4$/);
    expect(r.record.variant).toMatchObject({ workflow: m.workflow, aspect: "1:1" });
  });

  it("poster 'end' grabs the settled last frame (design projects: last frame = static), also for a reused render", async () => {
    const { dataDir, m, bundle } = await setup();
    const calls: string[][] = [];
    const run: RunCommand = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "npx") await fs.writeFile(args[args.indexOf("-o") + 1]!, "video");
      if (cmd === "ffprobe") return { code: 0, stdout: JSON.stringify({ streams: [{ width: 1080, height: 1080 }], format: { duration: "6" } }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const lastFrame = () => calls.filter((c) => c[0] === "ffmpeg" && c.includes("-sseof"));
    // Default: the early poster only.
    const early = await render(bundle, {}, { manifest: m, dataDir, backend: "local", run });
    expect(lastFrame()).toHaveLength(0);
    expect(early.record.poster_at).toBeUndefined();
    // Reused render, poster "end" requested: the last frame is re-grabbed onto the same renders/<id>.jpg, no new render.
    const reused = await render(bundle, { poster: "end" }, { manifest: early.manifest, dataDir, backend: "local", run });
    expect(reused.record.id).toBe(early.record.id);
    expect(reused.record.poster_at).toBe("end");
    expect(reused.manifest.renders.find((r) => r.id === early.record.id)!.poster_at).toBe("end");
    expect(calls.filter((c) => c[0] === "npx")).toHaveLength(1);
    const grab = lastFrame()[0]!;
    expect(grab).toEqual(expect.arrayContaining(["-sseof", "-update", "1"]));
    expect(grab.at(-1)).toMatch(new RegExp(`renders/${early.record.id}\\.jpg$`));
    // A fresh render with poster "end".
    const fresh = await render(bundle, { poster: "end", reuse: false }, { manifest: m, dataDir, backend: "local", run });
    expect(fresh.record.poster_at).toBe("end");
    expect(lastFrame().at(-1)!.at(-1)).toMatch(new RegExp(`renders/${fresh.record.id}\\.jpg$`));
  });
});

it("live smoke (RIPPLE_LIVE=1 only)", async (ctx) => {
  if (process.env.RIPPLE_LIVE !== "1") return ctx.skip();
  const dataDir = await tmpDir();
  const a = await generate({ endpoint_id: process.env.RIPPLE_LIVE_ENDPOINT ?? "fal-ai/flux/schnell", role: "reference_image", kind: "image", input: { prompt: "a red circle on white", image_size: "square" } }, { projectId: "live", dataDir });
  expect(a.output_url).toMatch(/^https:/);
  expect(a.local_path).toBeTruthy();
}, 120_000);

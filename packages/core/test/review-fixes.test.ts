/** Review fixes: regenerate refusals, manifest hand-back, cost totals, provisional cache entries. */
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { inputHash } from "../src/hash";
import { canRegenerate, generationTriggers, projectCost, regenerateBlock } from "../src/policy";
import { readCacheEntry } from "../src/node/cache";
import { generate } from "../src/node/fal";
import { regenerateAsset, RegenerateRefusedError, withManifest } from "../src/node/regenerate";
import { definePipeline, runPipeline } from "../src/node/runner";
import type { Asset, Manifest } from "../src/schema";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});

const asset = (over: Partial<Asset> & { id: string }): Asset => ({
  kind: "image", role: "reference_image", endpoint_id: "fal-ai/test", input: { prompt: over.id }, input_hash: inputHash("fal-ai/test", { prompt: over.id }),
  references: [], depends_on: [], output_url: `https://fal.test/${over.id}.png`, latency_ms: 0, status: "succeeded", cache_hit: false,
  created_at: "2026-11-30T10:00:00.000Z", invalidated: false, ...over,
});

describe("regenerate refusals (typed, before any fal call)", () => {
  const cases: [string, Partial<Asset>, Manifest["workflow"], string][] = [
    ["local derivation", { endpoint_id: "local:ffmpeg" }, "ugc", "local_or_upload"],
    ["upload", { endpoint_id: "upload" }, "ugc", "local_or_upload"],
    ["invalidated", { invalidated: true }, "ugc", "invalidated"],
    ["superseded", { status: "superseded" }, "ugc", "superseded"],
    ["analyze output (static-to-motion upscale)", { role: "source_upscaled" }, "static-to-motion", "analyze_output"],
    ["analyze output (ugc script)", { role: "script", kind: "text" }, "ugc", "analyze_output"],
  ];
  for (const [name, over, workflow, code] of cases) {
    it(name, async () => {
      const a = asset({ id: "a1", ...over });
      const m = makeManifest({ workflow, params: workflow === "ugc" ? { format: "direct-to-camera", presenter: "p", synthetic_disclosure: true } : workflow === "static-to-motion" ? { source_reference_id: "r", treatment: "subtle" } : { market: "london" }, assets: [a] });
      const t = mockTransport();
      expect(canRegenerate(a, m)).toBe(false);
      expect(regenerateBlock(a, m)?.code).toBe(code);
      const err = await regenerateAsset(m, "a1", { dataDir: dir, transport: t, fetch: fakeFetch }).catch((e) => e);
      expect(err).toBeInstanceOf(RegenerateRefusedError);
      expect(err).toMatchObject({ name: "RegenerateRefusedError", code, assetId: "a1" });
      expect(t.calls).toHaveLength(0);
    });
  }
  it("unknown asset is refused; a normal fal asset is allowed", async () => {
    const m = makeManifest({ assets: [asset({ id: "a1" })] });
    await expect(regenerateAsset(m, "nope", { dataDir: dir, transport: mockTransport() })).rejects.toMatchObject({ code: "unknown_asset" });
    expect(canRegenerate(m.assets[0], m)).toBe(true);
  });
});

describe("manifest hand-back on failure", () => {
  it("withManifest keeps a manifest the error already carries", () => {
    const a = makeManifest({ id: "a" });
    const b = makeManifest({ id: "b" });
    expect((withManifest(new Error("x"), a) as { manifest?: Manifest }).manifest?.id).toBe("a");
    expect((withManifest(Object.assign(new Error("x"), { manifest: b }), a) as { manifest?: Manifest }).manifest?.id).toBe("b");
  });

  it("runPipeline attaches the failed-stage manifest (partial work included) for persist:false callers", async () => {
    const def = definePipeline({
      id: "t", workflow: "ugc",
      stages: { generate: async (m) => { throw Object.assign(new Error("boom"), { manifest: { ...m, assets: [asset({ id: "paid" })] } }); } },
    });
    const err = await runPipeline(def, makeManifest(), { persist: false, stage: "generate" }).catch((e) => e);
    expect(err.message).toBe("boom");
    expect(err.manifest.assets.map((a: Asset) => a.id)).toEqual(["paid"]);
    expect(err.manifest.stages.generate).toMatchObject({ status: "failed", error: "boom" });
  });
});

describe("projectCost", () => {
  it("counts each live input_hash once, ignores superseded, and scopes this_run to non-cache-hit assets since a time", () => {
    const h = inputHash("fal-ai/test", { prompt: "same" });
    const m = makeManifest({
      assets: [
        asset({ id: "orig", input_hash: h, cost_usd: 1, created_at: "2026-11-30T09:00:00.000Z" }),
        asset({ id: "copy", input_hash: h, cost_usd: 1, cache_hit: true, created_at: "2026-11-30T11:00:00.000Z" }),
        asset({ id: "old", cost_usd: 5, status: "superseded", created_at: "2026-11-30T09:00:00.000Z" }),
        asset({ id: "new", cost_usd: 2, parent_asset_id: "old", created_at: "2026-11-30T11:00:00.000Z" }),
        asset({ id: "loc", endpoint_id: "local:sharp", cost_usd: 0, created_at: "2026-11-30T11:00:00.000Z" }),
      ],
    });
    expect(projectCost(m)).toEqual({ total_generated_usd: 3, this_run_usd: 8, renders_usd: 0 });
    expect(projectCost(m, { since: "2026-11-30T10:30:00.000Z" })).toEqual({ total_generated_usd: 3, this_run_usd: 2, renders_usd: 0 });
  });

  it("generationTriggers: copy-only edits trigger nothing, plan inputs do", () => {
    expect(generationTriggers("ugc", ["brief.approved_copy", "brief.approved_copy.disclosure"])).toEqual([]);
    expect(generationTriggers("ugc", ["brief.approved_copy", "brief.approved_copy.headline"])).toEqual(["brief.approved_copy.headline"]);
    expect(generationTriggers("static-to-motion", ["brief.approved_copy.headline"])).toEqual([]);
    expect(generationTriggers("localized-broll", ["params.localized_copy.lower_third_title", "params.market"])).toEqual(["params.market"]);
  });
});

describe("provisional cache entry (finding 7)", () => {
  const req = { endpoint_id: "fal-ai/test", role: "broll_clip", kind: "video" as const, scene_id: "s1", input: { prompt: "street" } };
  const failingFetch = (async () => new Response("nope", { status: 502 })) as typeof fetch;

  it("a failed download keeps the paid output; the next generate completes it without a fal call", async () => {
    const t = mockTransport(() => ({ video: { url: "https://fal.test/clip.mp4", content_type: "video/mp4" } }));
    const pricing = ({ media }: { media?: Asset["media"] }) => (media?.duration_s ?? 0) * 0.1;
    const probe = async () => ({ duration_s: 5, width: 8, height: 8 });
    await expect(generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: failingFetch, pricing, probe })).rejects.toThrow("Download failed");
    expect(t.calls).toHaveLength(1);
    const hash = inputHash("fal-ai/test", req.input);
    expect(await readCacheEntry(hash, dir)).toMatchObject({ provisional: true, output_url: "https://fal.test/clip.mp4" });

    const a = await generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch, pricing, probe });
    expect(t.calls).toHaveLength(1);
    expect(a).toMatchObject({ cache_hit: true, output_url: "https://fal.test/clip.mp4", cost_usd: 0.5, media: { duration_s: 5 } });
    await fs.access(path.join(dir, "projects/p1", a.local_path!));
    const entry = await readCacheEntry(hash, dir);
    expect(entry?.provisional).toBeUndefined();
    expect(entry?.local_file).toBeTruthy();
    expect(entry?.cost_usd).toBe(0.5);
  });

  it("a successful call rewrites the provisional entry with the local file", async () => {
    const t = mockTransport();
    const a = await generate({ ...req, kind: "image" }, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    const entry = await readCacheEntry(a.input_hash, dir);
    expect(entry?.provisional).toBeUndefined();
    expect(entry?.local_file).toContain(a.id);
  });
});

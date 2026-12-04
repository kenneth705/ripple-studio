import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { inputHash } from "../src/hash";
import { generate, stripPrivateKeys } from "../src/node/fal";
import { regenerateAsset } from "../src/node/regenerate";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});

const req = { endpoint_id: "fal-ai/test", role: "reference_image", kind: "image" as const, scene_id: "s1", input: { prompt: "a street", _nonce: 7 } };

describe("generate", () => {
  it("strips _ keys from the request but keeps them in the hash", () => {
    expect(stripPrivateKeys({ a: 1, _nonce: 2 })).toEqual({ a: 1 });
  });

  it("calls fal once, records asset fields, downloads the file, sends no _ keys", async () => {
    const t = mockTransport();
    const a = await generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.input).toEqual({ prompt: "a street" });
    expect(a.input).toEqual({ prompt: "a street", _nonce: 7 });
    expect(a.input_hash).toBe(inputHash("fal-ai/test", a.input));
    expect(a.cache_hit).toBe(false);
    expect(a.output_url).toBe("https://fal.test/out-1.png");
    expect(a.local_path).toMatch(/^assets\/gen\/.+\.png$/);
    await fs.access(path.join(dir, "projects/p1", a.local_path!));
    expect(a.status).toBe("succeeded");
  });

  it("cache miss then disk-cache hit (other project) makes no second fal call", async () => {
    const t = mockTransport();
    const first = await generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    const second = await generate(req, { projectId: "p2", dataDir: dir, transport: t, fetch: fakeFetch });
    expect(t.calls).toHaveLength(1);
    expect(second.cache_hit).toBe(true);
    expect(second.latency_ms).toBe(0);
    expect(second.id).not.toBe(first.id);
    expect(second.output_url).toBe(first.output_url);
    await fs.access(path.join(dir, "projects/p2", second.local_path!));
  });

  it("manifest hit works without the disk cache", async () => {
    const t = mockTransport();
    const first = await generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    await fs.rm(path.join(dir, "cache"), { recursive: true });
    const m = makeManifest({ assets: [first] });
    const hit = await generate(req, { projectId: "p1", dataDir: dir, transport: t, manifest: m });
    expect(hit.cache_hit).toBe(true);
    expect(t.calls).toHaveLength(1);
  });

  it("different input is a miss", async () => {
    const t = mockTransport();
    await generate(req, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    await generate({ ...req, input: { prompt: "other" } }, { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch });
    expect(t.calls).toHaveLength(2);
  });

  it("text assets keep structured output and download nothing", async () => {
    const t = mockTransport(() => ({ output: "{\"a\":1}" }));
    const a = await generate({ ...req, kind: "text", role: "script" }, { projectId: "p1", dataDir: dir, transport: t });
    expect(a.output).toEqual({ output: "{\"a\":1}" });
    expect(a.output_url).toBeNull();
    expect(a.local_path).toBeUndefined();
  });
});

describe("regenerateAsset", () => {
  it("creates a lineage child with a new nonce, supersedes the old, repoints and invalidates dependants", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const ref = await generate({ ...req, depends_on: ["params.market"] }, ctx);
    const clip = await generate({ ...req, role: "broll_clip", kind: "video", input: { image_url: ref.output_url }, depends_on: [`asset:${ref.id}`] }, { ...ctx, transport: mockTransport(() => ({ video: { url: "https://fal.test/v.mp4" } })) });
    const m0 = makeManifest({
      assets: [ref, clip],
      scenes: [{ id: "s1", index: 0, duration_s: 3, description: "", params: {}, asset_ids: [ref.id, clip.id], depends_on: [] }],
      composition: { template: "localized-broll", bindings: { scene_1_ref: ref.id }, variables: {}, aspect_overrides: {} },
    });
    const r = await regenerateAsset(m0, ref.id, ctx);
    expect(r.asset.parent_asset_id).toBe(ref.id);
    expect(r.asset.cache_hit).toBe(false);
    expect(r.asset.input._nonce).not.toBe(7);
    expect(r.asset.input_hash).not.toBe(ref.input_hash);
    expect(r.manifest.assets.find((a) => a.id === ref.id)!.status).toBe("superseded");
    expect(r.manifest.scenes[0]!.asset_ids).toEqual([r.asset.id, clip.id]);
    expect(r.manifest.composition.bindings.scene_1_ref).toBe(r.asset.id);
    expect(r.invalidated).toEqual([clip.id]);
    expect(r.manifest.assets.find((a) => a.id === clip.id)!.invalidated).toBe(true);
    expect(r.manifest.stages.generate.status).toBe("stale");
    expect(t.calls).toHaveLength(2); // original + regenerate; the clip used its own transport
  });

  it("seeded endpoints get a new seed", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const a = await generate({ ...req, input: { prompt: "x" }, seed: 5 }, ctx);
    const r = await regenerateAsset(makeManifest({ assets: [a] }), a.id, ctx);
    expect(r.asset.seed).not.toBe(5);
    expect(r.asset.input.seed).toBe(r.asset.seed);
    expect(r.asset.input._nonce).toBeUndefined();
  });
});

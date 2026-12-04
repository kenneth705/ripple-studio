import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { generate, lineageInput } from "../src/node/fal";
import { regenerateAsset } from "../src/node/regenerate";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});

const plain = { endpoint_id: "fal-ai/test", role: "reference_image", kind: "image" as const, scene_id: "s1", input: { prompt: "a street" } };

describe("regeneration lineage (later passes keep the regenerated result)", () => {
  it("a later generate with the original input returns the regenerated output, not the pre-regeneration cache entry", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate(plain, ctx);
    const r = await regenerateAsset(makeManifest({ assets: [orig] }), orig.id, ctx);
    expect(t.calls).toHaveLength(2);
    // The pipeline's next generate pass asks for the same input (no _nonce): lineage wins over the disk cache.
    const again = await generate(plain, { ...ctx, manifest: r.manifest });
    expect(t.calls).toHaveLength(2);
    expect(again.cache_hit).toBe(true);
    expect(again.output_url).toBe(r.asset.output_url);
    expect(again.input._nonce).toBe(r.asset.input._nonce);
    expect(lineageInput("fal-ai/test", plain.input, r.manifest)).toEqual(r.asset.input);
  });

  it("follows the newest regeneration in a chain and works for seeded endpoints", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate({ ...plain, seed: 5 }, ctx);
    const r1 = await regenerateAsset(makeManifest({ assets: [orig] }), orig.id, ctx);
    const r2 = await regenerateAsset(r1.manifest, r1.asset.id, ctx);
    const again = await generate({ ...plain, seed: 5 }, { ...ctx, manifest: r2.manifest });
    expect(again.cache_hit).toBe(true);
    expect(again.seed).toBe(r2.asset.seed);
    expect(again.output_url).toBe(r2.asset.output_url);
  });

  it("a caller-supplied _nonce is an explicit variation and is respected", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate(plain, ctx);
    const r = await regenerateAsset(makeManifest({ assets: [orig] }), orig.id, ctx);
    const v = await generate({ ...plain, input: { ...plain.input, _nonce: 99 } }, { ...ctx, manifest: r.manifest });
    expect(v.input._nonce).toBe(99);
    expect(v.cache_hit).toBe(false);
    expect(t.calls).toHaveLength(3);
  });

  it("a changed input is not affected by another asset's regeneration", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate(plain, ctx);
    const r = await regenerateAsset(makeManifest({ assets: [orig] }), orig.id, ctx);
    const other = await generate({ ...plain, input: { prompt: "another street" } }, { ...ctx, manifest: r.manifest });
    expect(other.input._nonce).toBeUndefined();
    expect(other.cache_hit).toBe(false);
  });

  it("superseded (non-regenerated) assets still serve as cache entries", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const a = await generate(plain, ctx);
    await fs.rm(path.join(dir, "cache"), { recursive: true });
    const m = makeManifest({ assets: [{ ...a, status: "superseded" }] });
    const hit = await generate(plain, { ...ctx, manifest: m });
    expect(hit.cache_hit).toBe(true);
    expect(t.calls).toHaveLength(1);
  });
});

describe("media probe + pricing hook", () => {
  it("fills duration_s for audio/video via the probe and passes endpoint + input to pricing; cost is cached", async () => {
    const t = mockTransport(() => ({ video: { url: "https://fal.test/v.mp4", content_type: "video/mp4" } }));
    const seen: unknown[] = [];
    const ctx = {
      projectId: "p1",
      dataDir: dir,
      transport: t,
      fetch: fakeFetch,
      probe: async () => ({ duration_s: 5.04, width: 768, height: 768 }),
      pricing: (q: { endpoint_id: string; input: Record<string, unknown>; media?: { duration_s?: number } }) => {
        seen.push(q.input);
        return q.endpoint_id === "fal-ai/vid" ? 0.1 * (q.media?.duration_s ?? 0) : undefined;
      },
    };
    const vreq = { endpoint_id: "fal-ai/vid", role: "broll_clip", kind: "video" as const, input: { prompt: "p", duration: 5 } };
    const a = await generate(vreq, ctx);
    expect(a.media?.duration_s).toBe(5.04);
    expect(a.media?.width).toBe(768);
    expect(a.cost_usd).toBeCloseTo(0.504);
    expect(seen).toEqual([{ prompt: "p", duration: 5 }]);
    const hit = await generate(vreq, { ...ctx, projectId: "p2" });
    expect(hit.cache_hit).toBe(true);
    expect(hit.cost_usd).toBeCloseTo(0.504);
    expect(hit.media?.duration_s).toBe(5.04);
  });
});

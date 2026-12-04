import { beforeEach, describe, expect, it } from "vitest";
import { generate, withFreshGeneration } from "../src/node/fal";
import { fakeFetch, makeManifest, mockTransport, tmpDir } from "./helpers";

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});

const plain = { endpoint_id: "fal-ai/test", role: "reference_image", kind: "image" as const, scene_id: "s1", input: { prompt: "a street" } };

describe("Rerun (withFreshGeneration)", () => {
  it("skips the cache, makes a new take, and later plain runs keep the new take", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate({ ...plain, seed: 7 }, ctx);
    const m1 = makeManifest({ assets: [orig] });
    const fresh = await withFreshGeneration(() => generate({ ...plain, seed: 7 }, { ...ctx, manifest: m1 }));
    expect(t.calls).toHaveLength(2);
    expect(fresh.cache_hit).toBeFalsy();
    expect(fresh.seed).not.toBe(7);
    expect(fresh.parent_asset_id).toBe(orig.id);
    const m2 = makeManifest({ assets: [orig, fresh] });
    const again = await generate({ ...plain, seed: 7 }, { ...ctx, manifest: m2 });
    expect(t.calls).toHaveLength(2);
    expect(again.cache_hit).toBe(true);
    expect(again.output_url).toBe(fresh.output_url);
  });

  it("seedless endpoints get a new _nonce", async () => {
    const t = mockTransport();
    const ctx = { projectId: "p1", dataDir: dir, transport: t, fetch: fakeFetch };
    const orig = await generate(plain, ctx);
    const fresh = await withFreshGeneration(() => generate(plain, { ...ctx, manifest: makeManifest({ assets: [orig] }) }));
    expect(typeof fresh.input._nonce).toBe("string");
    expect(t.calls).toHaveLength(2);
  });
});

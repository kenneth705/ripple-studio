/** Review fixes: deterministic plan retries, allSettled generate, regenerate pricing + hand-back. */
import { describe, expect, it } from "vitest";
import { asPipeline, createProject, inputHash, runPipeline, type SubscribeOptions } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import { demoBrand, demoProjectBody } from "../src/market";
import { createLocalizedBroll } from "../src/pipeline";
import { brandDir, fakeFal, fakeProbe, templateDir, tmpData } from "./helpers";

const IMG = "google/nano-banana-2.1";
const VID = "minimax/h3-max/image-to-video";
const MUS = "elevenlabs/music/v2.5";
const LLM = "openrouter/router";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(dataDir = tmpData()) {
  const fal = fakeFal();
  const def = createLocalizedBroll({ dataDir, transport: fal.transport, fetch: fal.fetch, templateDir, brandDir, probe: fakeProbe });
  return { dataDir, fal, def };
}
const live = (m: Manifest, role: string) => m.assets.filter((a) => a.role === role && a.status === "succeeded" && !a.invalidated);

describe("plan retry nonce (finding 4)", () => {
  it("attempt 0 has no _nonce; the retry uses _nonce 1, so a rerun is served from the cache", async () => {
    const t = setup();
    t.fal.llmOverride.push("not json at all");
    const p = await createProject(demoProjectBody("london", await demoBrand()), { dataDir: t.dataDir, id: "lb-a" });
    const out = await runPipeline(t.def, p, { dataDir: t.dataDir, stage: "analyze" });
    expect(t.fal.count(LLM)).toBe(3);
    const plans = out.assets.filter((a) => a.role.startsWith("shot_plan_"));
    const retried = plans.find((a) => "_nonce" in a.input)!;
    expect(retried.input._nonce).toBe(1);
    const first = plans.find((a) => a.role === retried.role && !("_nonce" in a.input))!;
    expect(first.input_hash).toBe(inputHash(LLM, first.input)); // unchanged attempt-0 hash shape
    expect(Object.keys(first.input).sort()).toEqual(["max_tokens", "model", "prompt", "reasoning", "system_prompt", "temperature"]);

    // Same request in another project (shared cache): the bad reply and the retry are both cache hits.
    const p2 = await createProject(demoProjectBody("london", await demoBrand()), { dataDir: t.dataDir, id: "lb-b" });
    await runPipeline(t.def, p2, { dataDir: t.dataDir, stage: "analyze" });
    expect(t.fal.count(LLM)).toBe(3);
  });
});

describe("generate waits for sibling fal calls (finding 6)", () => {
  it("one failed clip: siblings finish, their assets are handed back on e.manifest", async () => {
    const t = setup();
    const inner = t.fal.transport.subscribe.bind(t.fal.transport);
    let vids = 0;
    t.fal.transport.subscribe = async (endpoint: string, o: SubscribeOptions) => {
      if (endpoint === VID && ++vids === 1) throw new Error("video endpoint 500");
      if (endpoint === VID) await sleep(30); // siblings still running when the first one fails
      return inner(endpoint, o);
    };
    let m = await createProject(demoProjectBody("singapore", await demoBrand()), { dataDir: t.dataDir, id: "lb-fail" });
    m = await runPipeline(t.def, m, { dataDir: t.dataDir, stage: "analyze" });
    const err = await runPipeline(t.def, m, { dataDir: t.dataDir, stage: "generate", persist: false }).catch((e) => e);
    expect(err.message).toBe("video endpoint 500");
    const saved = err.manifest as Manifest;
    expect(live(saved, "reference_image")).toHaveLength(5);
    expect(live(saved, "broll_clip")).toHaveLength(4);
    expect(live(saved, "music")).toHaveLength(1);
    expect(t.fal.count(VID)).toBe(4); // the failed call never reached the fake; 4 completed
    expect(saved.stages.generate.status).toBe("failed");

    // The next run only makes the missing clip.
    const before = t.fal.calls.length;
    const done = await runPipeline(t.def, saved, { dataDir: t.dataDir, stage: "generate" });
    expect(t.fal.calls.slice(before).map((c) => c.endpoint)).toEqual([VID]);
    expect(live(done, "broll_clip")).toHaveLength(5);
  });
});

describe("regenerate (findings 1 + 5)", () => {
  it("prices the regenerated asset and hands it back when its dependant fails", async () => {
    const t = setup();
    let m = await createProject(demoProjectBody("singapore", await demoBrand()), { dataDir: t.dataDir, id: "lb-regen" });
    for (const stage of ["analyze", "generate"] as const) m = await runPipeline(t.def, m, { dataDir: t.dataDir, stage });
    const ref = live(m, "reference_image").find((a) => a.scene_id === "s4")!;
    const inner = t.fal.transport.subscribe.bind(t.fal.transport);
    t.fal.transport.subscribe = async (endpoint: string, o: SubscribeOptions) => {
      if (endpoint === VID) throw new Error("video endpoint 500");
      return inner(endpoint, o);
    };
    const events: { asset_id?: string; cache_hit?: boolean; cost_usd?: number }[] = [];
    const p = asPipeline(t.def, { dataDir: t.dataDir });
    const err = await p.regenerateAsset(m, ref.id, { onProgress: (e) => events.push(e), signal: new AbortController().signal }).catch((e) => e);
    expect(err.message).toBe("video endpoint 500");
    const saved = err.manifest as Manifest;
    const fresh = live(saved, "reference_image").find((a) => a.scene_id === "s4")!;
    expect(fresh.parent_asset_id).toBe(ref.id);
    expect(fresh.cost_usd).toBeGreaterThan(0);
    expect(saved.assets.find((a) => a.id === ref.id)!.status).toBe("superseded");
    expect(events.find((e) => e.asset_id === fresh.id)).toMatchObject({ cache_hit: false, cost_usd: fresh.cost_usd });
    expect(t.fal.count(IMG)).toBe(6);
    expect(t.fal.count(MUS)).toBe(1);
  });
});

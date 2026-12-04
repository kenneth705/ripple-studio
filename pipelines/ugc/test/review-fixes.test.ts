/** Review fixes: worker pool waits for in-flight beats, regenerate pricing + hand-back, narrow script deps. */
import { describe, expect, it } from "vitest";
import { changedDependencyKeys, invalidateAssets } from "@ripple/core/invalidate";
import { asPipeline, createProject, runPipeline, type SubscribeOptions } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import { createUgcDefinition } from "../src/pipeline";
import { FALLBACK_BRAND, PRESENTER } from "../src/demo";
import { demoBrief, fakeFetch, fakeMedia, fakeTransport, makeTemplate, tmpData } from "./helpers";

const CLIP = "heygen/avatar-6/image-to-video";
const TTS = "elevenlabs/tts/eleven-v4";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const dataDir = await tmpData();
  const templateDir = await makeTemplate();
  const { transport, calls } = fakeTransport();
  const def = createUgcDefinition({ transport, fetch: fakeFetch, media: fakeMedia(3.2), templateDir, dataDir, backend: "local" });
  let m = await createProject(
    { name: "t", workflow: "ugc", brief: demoBrief, params: { format: "2015-vs-2026", presenter: PRESENTER, synthetic_disclosure: true }, aspect_ratios: ["9:16"] },
    { id: "ugc-fix", dataDir, brand: FALLBACK_BRAND },
  );
  const run = (mm: Manifest, stage: "analyze" | "generate" | "compose", persist = true) => runPipeline(def, mm, { stage, aspects: ["9:16"], dataDir, persist });
  m = await run(m, "analyze");
  return { dataDir, def, m, calls, run, transport };
}
const live = (m: Manifest, role: string) => m.assets.filter((a) => a.role === role && a.status === "succeeded" && !a.invalidated);

describe("generate worker pool (finding 6)", () => {
  it("a failed clip waits for in-flight beats and hands back every paid asset", async () => {
    const { m, run, transport, calls } = await setup();
    const inner = transport.subscribe.bind(transport);
    let clips = 0;
    transport.subscribe = async (endpoint: string, o: SubscribeOptions) => {
      if (endpoint === CLIP && ++clips === 1) throw new Error("heygen 500");
      if (endpoint === CLIP) await sleep(30); // other beats' clips still running when the first fails
      return inner(endpoint, o);
    };
    const err = await run(m, "generate", false).catch((e) => e);
    expect(err.message).toBe("heygen 500");
    const saved = err.manifest as Manifest;
    // Concurrency 3: three beats were in flight; the failing one still keeps its voice + transcript.
    expect(live(saved, "voiceover")).toHaveLength(3);
    expect(live(saved, "transcript")).toHaveLength(3);
    expect(live(saved, "presenter_clip")).toHaveLength(2);
    expect(calls.by[CLIP]).toBe(2);
    expect(calls.by[TTS]).toBe(3); // no new beat started after the failure

    // The next run reuses everything paid and makes only what is missing.
    const before = { ...calls.by };
    const done = await run(saved, "generate");
    const d = (k: string) => (calls.by[k] ?? 0) - (before[k] ?? 0);
    expect(d(TTS)).toBe(1);
    expect(d(CLIP)).toBe(2);
    expect(live(done, "presenter_clip")).toHaveLength(4);
  });
});

describe("regenerate (findings 1 + 5)", () => {
  it("prices the regenerated asset and hands it back when rebuilding dependants fails", async () => {
    const { m: m1, run, def, dataDir, transport } = await setup();
    const m = await run(m1, "generate");
    const voice = m.assets.find((a) => a.input._slot === "voiceover:s1" && a.status === "succeeded")!;
    const inner = transport.subscribe.bind(transport);
    transport.subscribe = async (endpoint: string, o: SubscribeOptions) => {
      if (endpoint === CLIP) throw new Error("heygen 500");
      return inner(endpoint, o);
    };
    const events: { asset_id?: string; cache_hit?: boolean; cost_usd?: number }[] = [];
    const err = await asPipeline(def, { dataDir }).regenerateAsset(m, voice.id, { onProgress: (e) => events.push(e), signal: new AbortController().signal }).catch((e) => e);
    expect(err.message).toBe("heygen 500");
    const saved = err.manifest as Manifest;
    const fresh = saved.assets.find((a) => a.input._slot === "voiceover:s1" && a.status === "succeeded")!;
    expect(fresh.parent_asset_id).toBe(voice.id);
    expect(fresh.cost_usd).toBeGreaterThan(0);
    expect(events.find((e) => e.asset_id === fresh.id)).toMatchObject({ cache_hit: false, cost_usd: fresh.cost_usd });
    expect(saved.assets.find((a) => a.id === voice.id)!.status).toBe("superseded");
  });
});

describe("copy edits (finding 3)", () => {
  it("a disclosure edit does not invalidate the script; a headline edit does", async () => {
    const { m: m1, run } = await setup();
    const m = await run(m1, "generate");
    const edit = (patch: Partial<Manifest["brief"]["approved_copy"]>) => {
      const next: Manifest = { ...m, brief: { ...m.brief, approved_copy: { ...m.brief.approved_copy, ...patch } } };
      return invalidateAssets(next, changedDependencyKeys(m, next)).invalidated;
    };
    expect(edit({ disclosure: "AI-generated presenter. Not a real customer." })).toEqual([]);
    const script = m.assets.find((a) => a.role === "script" && a.status === "succeeded")!;
    expect(edit({ headline: "Something else" })).toContain(script.id);
  });

  it("an invalidated script with an unchanged LLM request is kept (no re-plan, no new calls)", async () => {
    const { m: m1, run, calls } = await setup();
    const m = await run(m1, "generate");
    const script = m.assets.find((a) => a.role === "script" && a.status === "succeeded")!;
    // Simulate a project saved before the narrow depends_on: a disclosure edit invalidated the script.
    const stale: Manifest = { ...m, assets: m.assets.map((a) => (a.id === script.id ? { ...a, invalidated: true, depends_on: ["brief.approved_copy"] } : a)) };
    const before = JSON.stringify(calls.by);
    const out = await run(stale, "analyze");
    expect(JSON.stringify(calls.by)).toBe(before);
    const kept = out.assets.find((a) => a.id === script.id)!;
    expect(kept.invalidated).toBe(false);
    expect(kept.depends_on).toContain("brief.approved_copy.headline");
    expect(kept.depends_on).not.toContain("brief.approved_copy");
    expect(out.scenes).toEqual(m.scenes);
  });
});

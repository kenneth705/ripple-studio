import { beforeAll, describe, expect, it } from "vitest";
import { createProject, runPipeline, type PipelineDefinition } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import { demoBrand, demoProjectBody, switchMarket } from "../src/market";
import { createLocalizedBroll, type RunStats } from "../src/pipeline";
import { brandDir, fakeFal, fakeProbe, templateDir, tmpData, type FakeFal } from "./helpers";

const IMG = "google/nano-banana-2.1";
const VID = "minimax/h3-max/image-to-video";
const MUS = "elevenlabs/music/v2.5";
const LLM = "openrouter/router";

function setup() {
  const dataDir = tmpData();
  const fal = fakeFal();
  const stats: RunStats = { events: [] };
  const def: PipelineDefinition = createLocalizedBroll({ dataDir, transport: fal.transport, fetch: fal.fetch, templateDir, brandDir, stats, probe: fakeProbe });
  return { dataDir, fal, stats, def };
}
const run = (def: PipelineDefinition, m: Manifest, dataDir: string, stage?: "analyze" | "generate" | "compose") => runPipeline(def, m, { dataDir, stage, onProgress: () => undefined });
const cur = (m: Manifest, role: string) => m.assets.filter((a) => a.role === role && a.status !== "superseded");

describe("localized-broll invalidation", () => {
  let fx: ReturnType<typeof setup>;
  let m: Manifest;
  beforeAll(async () => {
    fx = setup();
    m = await createProject(demoProjectBody("singapore", await demoBrand()), { dataDir: fx.dataDir, id: "lb-test" });
  });

  it("first run generates everything once", async () => {
    for (const s of ["analyze", "generate", "compose"] as const) m = await run(fx.def, m, fx.dataDir, s);
    expect(fx.fal.count(LLM)).toBe(2); // generic + local plan
    expect(fx.fal.count(IMG)).toBe(5);
    expect(fx.fal.count(VID)).toBe(5);
    expect(fx.fal.count(MUS)).toBe(1);
    expect(Object.keys(m.composition.bindings).filter((k) => /^scene_\d_media$/.test(k))).toHaveLength(5);
    expect(m.composition.bindings.music_src).toBeDefined();
    expect(m.composition.bindings.caption_2).toBeDefined();
    expect(m.composition.bindings.checklist_item_1).toBeDefined();
    expect(m.composition.variables.checklist_title).toBe("Onboarding Wei Ling");
    expect(m.composition.variables.prompt_text).toBe("Onboard Wei Ling in Singapore");
    expect(m.composition.bindings.caption_1).toBeUndefined(); // not declared by the real template
  });

  it("declares market dependencies correctly", () => {
    const dep = (role: string, sceneId?: string) => cur(m, role).find((a) => a.scene_id === sceneId)!.depends_on;
    expect(dep("reference_image", "s1")).toContain("params.market");
    expect(dep("reference_image", "s4")).not.toContain("params.market");
    expect(cur(m, "music")[0]!.depends_on).toEqual([]);
    expect(dep("broll_clip", "s1")[0]).toMatch(/^asset:reference_image-s1-/);
    expect(cur(m, "caption")[0]!.depends_on).toContain("params.localized_copy.subhead");
    expect(cur(m, "ui_text").every((a) => a.depends_on.every((d) => d.startsWith("asset:shot_plan_generic")))).toBe(true);
  });

  it("market switch invalidates only location-dependent assets and regenerates only those", async () => {
    const before = fx.fal.calls.length;
    const sw = switchMarket(m, "tokyo");
    expect(sw.changedKeys).toContain("params.market");
    const invalidatedRoles = sw.invalidated.map((id) => sw.manifest.assets.find((a) => a.id === id)!);
    expect(invalidatedRoles.filter((a) => a.role === "music" || a.role === "ui_text" || a.role === "shot_plan_generic")).toHaveLength(0);
    const imgs = invalidatedRoles.filter((a) => a.role === "reference_image").map((a) => a.scene_id).sort();
    const clips = invalidatedRoles.filter((a) => a.role === "broll_clip").map((a) => a.scene_id).sort();
    expect(imgs).toEqual(["s1", "s2", "s8"]);
    expect(clips).toEqual(imgs); // transitive via asset:<ref>

    fx.stats.events.length = 0;
    m = sw.manifest;
    for (const s of ["analyze", "generate", "compose"] as const) m = await run(fx.def, m, fx.dataDir, s);
    const calls = fx.fal.calls.slice(before);
    const count = (e: string) => calls.filter((c) => c.endpoint === e).length;
    expect(count(LLM)).toBe(1); // local plan only
    expect(count(IMG)).toBe(3);
    expect(count(VID)).toBe(3);
    expect(count(MUS)).toBe(0);
    const reused = fx.stats.events.filter((e) => e.outcome === "reused").map((e) => e.role);
    expect(reused).toContain("music");
    expect(reused).toContain("ui_text");
    expect(reused.filter((r) => r === "reference_image")).toHaveLength(2);
    expect(reused.filter((r) => r === "broll_clip")).toHaveLength(2);
    expect(m.analysis).toMatchObject({ market: "tokyo" });
  });

  it("switching back to singapore is served entirely from cache", async () => {
    const before = fx.fal.calls.length;
    fx.stats.events.length = 0;
    m = switchMarket(m, "singapore").manifest;
    for (const s of ["analyze", "generate", "compose"] as const) m = await run(fx.def, m, fx.dataDir, s);
    expect(fx.fal.calls.length).toBe(before);
    const hits = fx.stats.events.filter((e) => e.outcome === "cache_hit").map((e) => e.role);
    expect(hits.filter((r) => r === "broll_clip")).toHaveLength(3);
    expect(hits.filter((r) => r === "reference_image")).toHaveLength(3);
    expect(hits).toContain("shot_plan_local");
    expect(fx.stats.events.some((e) => e.outcome === "fal_call")).toBe(false);
  });

  it("composition-only edits never trigger generation", async () => {
    const before = fx.fal.calls.length;
    m = { ...m, composition: { ...m.composition, variables: { ...m.composition.variables, headline: "Edited headline" } } };
    for (const s of ["analyze", "generate", "compose"] as const) m = await run(fx.def, m, fx.dataDir, s);
    expect(fx.fal.calls.length).toBe(before);
  });

  it("regenerating a reference image rebuilds its clip only", async () => {
    const fal: FakeFal = fx.fal;
    const before = fal.calls.length;
    const ref = cur(m, "reference_image").find((a) => a.scene_id === "s4")!;
    const out = await (await import("@ripple/core/node")).asPipeline(fx.def, { dataDir: fx.dataDir }).regenerateAsset(m, ref.id, { onProgress: () => undefined, signal: new AbortController().signal });
    const calls = fal.calls.slice(before);
    expect(calls.map((c) => c.endpoint).sort()).toEqual([IMG, VID]);
    expect(cur(out, "reference_image").find((a) => a.scene_id === "s4")!.parent_asset_id).toBe(ref.id);
    expect(out.assets.find((a) => a.id === ref.id)!.status).toBe("superseded");
    expect(out.scenes.find((s) => s.id === "s4")!.asset_ids).toHaveLength(2);
  });

  it("retries once when the LLM returns invalid JSON", async () => {
    const t = setup();
    t.fal.llmOverride.push("not json at all");
    const p = await createProject(demoProjectBody("london", await demoBrand()), { dataDir: t.dataDir, id: "lb-retry" });
    const out = await run(t.def, p, t.dataDir, "analyze");
    expect(t.fal.count(LLM)).toBe(3); // one bad + retry + the other plan
    expect(cur(out, "shot_plan_generic").length + cur(out, "shot_plan_local").length).toBe(2);
  });
});

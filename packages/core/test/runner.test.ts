import { describe, expect, it } from "vitest";
import { createMockPipeline } from "../src/node/mock";
import { definePipeline, runPipeline } from "../src/node/runner";
import { createProject, loadManifest, listProjects, readEvents, saveManifest } from "../src/node/store";
import type { ProgressEvent } from "../src/schema";
import { makeManifest, tmpDir } from "./helpers";

describe("runPipeline", () => {
  it("runs stages in order, emits started/completed per stage, saves after each stage", async () => {
    const dataDir = await tmpDir();
    const order: string[] = [];
    const def = definePipeline({
      id: "t",
      workflow: "ugc",
      stages: Object.fromEntries(["analyze", "generate", "compose", "render"].map((s) => [s, async (m: any) => (order.push(s), m)])),
    });
    const events: ProgressEvent[] = [];
    await saveManifest(makeManifest(), dataDir);
    const out = await runPipeline(def, makeManifest(), { dataDir, runId: "r1", onProgress: (e) => events.push(e) });
    expect(order).toEqual(["analyze", "generate", "compose", "render"]);
    expect(events.map((e) => `${e.stage}:${e.status}`)).toEqual(["analyze:started", "analyze:completed", "generate:started", "generate:completed", "compose:started", "compose:completed", "render:started", "render:completed", "review:skipped"]);
    expect(out.stages.render.status).toBe("succeeded");
    expect((await loadManifest("p1", dataDir)).stages.render.status).toBe("succeeded");
    expect((await readEvents("p1", "r1", dataDir)).length).toBe(9);
  });

  it("a single stage runs alone; missing handlers are skipped", async () => {
    const order: string[] = [];
    const def = definePipeline({ id: "t", workflow: "ugc", stages: { compose: async (m) => (order.push("compose"), m) } });
    const events: ProgressEvent[] = [];
    await runPipeline(def, makeManifest(), { persist: false, onProgress: (e) => events.push(e) });
    expect(order).toEqual(["compose"]);
    expect(events.filter((e) => e.status === "skipped").map((e) => e.stage)).toEqual(["analyze", "generate", "render", "review"]);
    const only = await runPipeline(def, makeManifest(), { persist: false, stage: "compose" });
    expect(only.stages.compose.status).toBe("succeeded");
  });

  it("abort mid-run rejects with AbortError and marks the stage failed", async () => {
    const dataDir = await tmpDir();
    const ac = new AbortController();
    const order: string[] = [];
    const def = definePipeline({
      id: "t",
      workflow: "ugc",
      stages: {
        analyze: async (m) => m,
        generate: async (m, ctx) => {
          order.push("generate");
          ac.abort();
          ctx.throwIfAborted();
          return m;
        },
        compose: async (m) => (order.push("compose"), m),
      },
    });
    await saveManifest(makeManifest(), dataDir);
    await expect(runPipeline(def, makeManifest(), { dataDir, signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(order).toEqual(["generate"]);
    const saved = await loadManifest("p1", dataDir);
    expect(saved.stages.generate).toMatchObject({ status: "failed", error: "aborted" });
    expect(saved.stages.analyze.status).toBe("succeeded");
  });

  it("abort before a stage starts fails that stage", async () => {
    const ac = new AbortController();
    const def = definePipeline({ id: "t", workflow: "ugc", stages: { analyze: async (m) => (ac.abort(), m), generate: async (m) => m } });
    await expect(runPipeline(def, makeManifest(), { persist: false, signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stage errors mark the stage failed and rethrow", async () => {
    const def = definePipeline({ id: "t", workflow: "ugc", stages: { analyze: async () => { throw new Error("boom"); } } });
    const events: ProgressEvent[] = [];
    await expect(runPipeline(def, makeManifest(), { persist: false, onProgress: (e) => events.push(e) })).rejects.toThrow("boom");
    expect(events.at(-1)).toMatchObject({ stage: "analyze", status: "failed", error: "boom" });
  });
});

describe("mock pipeline + store", () => {
  it("produces placeholder assets and renders with no fal calls", async () => {
    const dataDir = await tmpDir();
    const m = await createProject(
      { name: "Demo", workflow: "localized-broll", brief: makeManifest().brief, brand: makeManifest().brand, params: { market: "london" } },
      { dataDir },
    );
    const p = createMockPipeline("localized-broll", { delayMs: 0, dataDir });
    const events: ProgressEvent[] = [];
    const out = await p.run(m, { onProgress: (e) => events.push(e), signal: new AbortController().signal });
    expect(out.assets.length).toBe(3);
    expect(out.assets.every((a) => a.endpoint_id === "mock:placeholder")).toBe(true);
    expect(out.renders.map((r) => r.aspect)).toEqual(["9:16", "4:5", "1:1"]);
    expect(events.some((e) => e.status === "progress" && e.asset_id)).toBe(true);
    expect((await listProjects(dataDir)).map((x) => x.id)).toEqual([m.id]);
  });
});

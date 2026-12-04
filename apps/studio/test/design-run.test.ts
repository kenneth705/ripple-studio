/** A run on a design-doc project (composition.template "design"): compose (validation) + render only, no fal stages. */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaignDesignSchema } from "@ripple/design";
import type { Manifest, ProgressEvent } from "@ripple/core/schema";

const design = campaignDesignSchema.parse({
  format: "campaign-design-v1",
  mechanism: "test",
  seed: 1,
  duration: 6,
  background: { color: "#101010" },
  base: { width: 1080, height: 1080 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a" } },
    { id: "headline", role: "headline", kind: "text", z: 3, box: { x: 5, y: 10, w: 60, h: 12 }, text: "Hello", style: { fontSize: 6 } },
  ],
  audio: [],
  variants: {},
});

describe("design project runs", () => {
  let dir: string;
  let R: typeof import("@/lib/runs");
  let ST: typeof import("@/lib/store");
  const id = "design-run-test";

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-design-run-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    const PR = await import("@/lib/projects");
    const S = await import("@/lib/seeds");
    ST = await import("@/lib/store");
    R = await import("@/lib/runs");
    const m = await PR.createProject(S.SEED_PROJECTS["static-to-motion"], { id });
    const sharp = (await import("sharp")).default;
    await fs.mkdir(path.join(dir, "projects", id, "assets"), { recursive: true });
    await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } }).png().toFile(path.join(dir, "projects", id, "assets/plate-a.png"));
    const plate = { id: "plate-a", kind: "image", role: "background_plate", endpoint_id: "local:copy", input: {}, input_hash: "0".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path: "assets/plate-a.png", media: { width: 64, height: 64 } };
    await ST.saveManifest({ ...m, assets: [plate] as never, design, composition: { ...m.composition, template: "design" } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const runToEnd = (req: Parameters<typeof R.startRun>[1]) =>
    new Promise<{ status: string; error?: string; events: ProgressEvent[] }>((resolve, reject) => {
      const events: ProgressEvent[] = [];
      const off = R.subscribe(id, (msg) => {
        if (msg.event === "progress") events.push(msg.data);
        if (msg.event === "done") {
          off();
          resolve({ ...msg.data, events });
        }
      });
      R.startRun(id, req).catch((e) => (off(), reject(e)));
    });

  it("a full run (Generate/Render) only composes and renders", async () => {
    const r = await runToEnd({ type: "run" });
    expect(r.status, r.error).toBe("succeeded");
    expect([...new Set(r.events.map((e) => e.stage))]).toEqual(["compose", "render", "review"]);
    const m = (await ST.loadManifest(id)) as Manifest;
    expect(m.stages.analyze.status).toBe("idle");
    expect(m.stages.generate.status).toBe("idle");
    expect(m.stages.compose.status).toBe("succeeded");
    expect(m.stages.render.status).toBe("succeeded");
    // No generated assets: the plate is still the only one.
    expect(m.assets.map((a) => a.id)).toEqual(["plate-a"]);
  });

  it("refuses analyze / generate on a design project (review = free layout QA only)", async () => {
    for (const stage of ["analyze", "generate"] as const) await expect(R.startRun(id, { type: "run", stage })).rejects.toMatchObject({ status: 400, type: "design_stage" });
  });

  it("compose fails in plain words when a layer's media is missing", async () => {
    const m = (await ST.loadManifest(id)) as Manifest;
    await ST.saveManifest({ ...m, assets: [] });
    const r = await runToEnd({ type: "run" });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/layer plate: its media \(plate-a\) is missing/);
    expect((await ST.loadManifest(id))!.stages.compose.status).toBe("failed");
  });
});

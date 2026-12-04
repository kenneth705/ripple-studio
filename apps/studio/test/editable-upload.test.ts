/**
 * Every static ad is editable: a Setup upload in Static → Motion is its own design master (converted in place once
 * analyze + generate have run), and older Static → Motion projects get one-click "Make editable" (a linked master).
 * The conversion itself (pipelines/static-to-motion to-design) is tested in its package; here it is stubbed so the
 * studio wiring runs on the mock backend with no fal calls.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest, ProgressEvent } from "@ripple/core/schema";

vi.mock("@ripple/static-to-motion", async (importOriginal) => {
  const real = await importOriginal<typeof import("@ripple/static-to-motion")>();
  const { campaignDesignSchema } = await import("@ripple/design");
  return {
    ...real,
    staticToDesign: vi.fn(async (m: Manifest) => {
      if (!m.analysis) throw new real.ToDesignError("This project has no layer analysis yet: run Analyze first.");
      const design = campaignDesignSchema.parse({
        format: "campaign-design-v1", mechanism: "test", seed: 1, duration: 6, background: { color: "#101010" }, base: { width: 1080, height: 1350 },
        layers: [{ id: "headline", role: "headline", kind: "text", z: 1, box: { x: 5, y: 10, w: 80, h: 12 }, text: "Hello there", style: { fontSize: 6 }, motion: { start: 0, end: 6, enter: { preset: "rise", at: 0.4, dur: 0.6, ease: "out" } } }],
        audio: [], variants: {},
      });
      return { design, aspects: ["4:5"], assetIds: [], warnings: [] };
    }),
  };
});

const stream = (b: Uint8Array) => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(b), c.close()) });

describe("uploaded statics become editable design projects", () => {
  let dir: string;
  let P: typeof import("@/lib/project-inputs");
  let R: typeof import("@/lib/runs");
  let D: typeof import("@/lib/design-import");
  let ST: typeof import("@/lib/store");
  let U: typeof import("@/lib/uploads");
  let REG: typeof import("@/lib/registry");
  let sha: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-editable-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    P = await import("@/lib/project-inputs");
    R = await import("@/lib/runs");
    D = await import("@/lib/design-import");
    ST = await import("@/lib/store");
    U = await import("@/lib/uploads");
    REG = await import("@/lib/registry");
    const png = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#663399" } }).png().toBuffer();
    sha = (await U.ingestUpload(stream(new Uint8Array(png)), { limits: REG.inputDef("static-to-motion", "source")!, name: "my ad.png" })).id;
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const runToEnd = (id: string) =>
    new Promise<{ status: string; error?: string; events: ProgressEvent[] }>((resolve, reject) => {
      const events: ProgressEvent[] = [];
      const off = R.subscribe(id, (msg) => {
        if (msg.event === "progress") events.push(msg.data);
        if (msg.event === "done") {
          off();
          resolve({ ...msg.data, events });
        }
      });
      R.startRun(id, { type: "run" }).catch((e) => (off(), reject(e)));
    });

  it("a Setup upload is its own design master (lineage import, no parent)", async () => {
    const m = await P.newProject({ workflow: "static-to-motion", inputs: { source: { upload: sha } } });
    expect(m.lineage).toMatchObject({ derived_via: "import", source: sha });
    expect(m.lineage?.parent_project_id).toBeUndefined();
    expect(m.ad_id).toBe(m.id);
    expect(R.awaitsDesign(m)).toBe(true);
    // A sample static (fixture) stays a plain V1 project.
    const sample = await P.newProject({ workflow: "static-to-motion", inputs: { source: { fixture: "product-offer" } } });
    expect(sample.lineage).toBeUndefined();
    expect(R.awaitsDesign(sample)).toBe(false);
  });

  it("Generate converts the upload in place after analyze + generate, then only composes + renders the design", async () => {
    const m = await P.newProject({ workflow: "static-to-motion", inputs: { source: { upload: sha } }, name: "Run me" });
    const r = await runToEnd(m.id);
    expect(r.status, r.error).toBe("succeeded");
    expect([...new Set(r.events.map((e) => e.stage))]).toEqual(["analyze", "generate", "compose", "render", "review"]);
    expect(r.events.some((e) => /editable: 1 layers/.test(e.message ?? ""))).toBe(true);
    const after = (await ST.loadManifest(m.id)) as Manifest;
    expect(after.composition.template).toBe("design");
    expect(after.design?.layers.map((l) => l.id)).toEqual(["headline"]);
    expect(R.isDesignProject(after)).toBe(true);
    expect(after.stages.review.status).toBe("succeeded"); // free layout QA of the design render
    expect(after.renders.length).toBeGreaterThan(0);
  }, 120_000);

  it("Make editable: an old analysed project gets ONE linked master; the project itself is untouched", async () => {
    const old = await P.newProject({ workflow: "static-to-motion", inputs: { source: { fixture: "product-offer" } }, name: "Old V1" });
    const analysed = await ST.saveManifest({ ...old, analysis: { layers: {} } as never });
    const run = vi.fn(async () => {});
    const a = await D.makeEditable(old.id, run);
    expect(run).not.toHaveBeenCalled();
    expect(a).toMatchObject({ created: true, status: "ready" });
    expect(a.manifest.id).not.toBe(old.id);
    expect(a.manifest.composition.template).toBe("design");
    expect(a.manifest.lineage).toMatchObject({ parent_project_id: old.id, derived_via: "import" });
    expect(a.manifest.ad_id).toBe(old.id);
    const b = await D.makeEditable(old.id);
    expect(b).toMatchObject({ created: false });
    expect(b.manifest.id).toBe(a.manifest.id);
    const same = (await ST.loadManifest(old.id)) as Manifest;
    expect(same.design).toBeUndefined();
    expect(same.composition.template).toBe(analysed.composition.template);
  });

  it("Make editable without usable layers (never analysed / mock run): a linked master reads them off the same static", async () => {
    const old = await P.newProject({ workflow: "static-to-motion", inputs: { source: { upload: sha } }, name: "Mock run" });
    // Pre-V2 project: no import lineage, nothing analysed.
    await ST.saveManifest({ ...old, lineage: undefined, ad_id: undefined });
    const run = vi.fn(async () => {});
    const a = await D.makeEditable(old.id, run);
    expect(a).toMatchObject({ created: true, status: "analyzing" });
    expect(a.manifest.id).not.toBe(old.id);
    expect(a.manifest.lineage).toMatchObject({ parent_project_id: old.id, derived_via: "import", source: sha });
    expect(a.manifest.ad_id).toBe(old.id);
    expect(R.awaitsDesign(a.manifest)).toBe(true);
    expect(run).toHaveBeenCalledWith(a.manifest.id);
    // Clicking again opens the same master instead of starting a second analysis.
    const b = await D.makeEditable(old.id, run);
    expect(b).toMatchObject({ created: false, status: "analyzing", manifest: { id: a.manifest.id } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(((await ST.loadManifest(old.id)) as Manifest).lineage).toBeUndefined();
  });

  it("Make editable on a waiting upload converts in place; on a design project returns it", async () => {
    const m = await P.newProject({ workflow: "static-to-motion", inputs: { source: { upload: sha } }, name: "Waiting" });
    await ST.saveManifest({ ...m, analysis: { layers: {} } as never });
    const res = await D.makeEditable(m.id);
    expect(res.manifest.id).toBe(m.id);
    expect(res.manifest.composition.template).toBe("design");
    expect(await D.makeEditable(m.id)).toMatchObject({ created: false, manifest: { id: m.id } });
  });

  it("POST /design/editable: 201 when made, 200 when it already exists, 409 for other workflows", async () => {
    const { POST } = await import("@/app/api/projects/[id]/design/editable/route");
    const old = await P.newProject({ workflow: "static-to-motion", inputs: { source: { fixture: "product-offer" } }, name: "Route" });
    await ST.saveManifest({ ...old, analysis: { layers: {} } as never });
    const call = (id: string) => POST(new Request(`http://x/api/projects/${id}/design/editable`, { method: "POST" }), { params: Promise.resolve({ id }) });
    const first = await call(old.id);
    expect(first.status).toBe(201);
    const body = (await first.json()) as { id: string; created: boolean };
    expect(body.created).toBe(true);
    const again = await call(old.id);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(body.id);
    const broll = await P.newProject({ workflow: "localized-broll", inputs: {} });
    expect((await call(broll.id)).status).toBe(409);
    expect((await call("nope-missing")).status).toBe(404);
  });
});

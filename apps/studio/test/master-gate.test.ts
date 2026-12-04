import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaignDesignSchema } from "@ripple/design";
import type { Manifest, QaIssue, RenderRecord } from "@ripple/core/schema";

/**
 * Master gate: an imported master is rendered + reviewed before anything is built on it. Blocking QA (or the editor's
 * overflow flags) → "Needs work · N issues", and Variants / Motion / B-roll / UGC refuse with 409 unless overridden.
 * A competitor recreate whose QA still blocks after the one repair pass ends "needs_work", never "done" / clean.
 */
describe("master gate", () => {
  let dir: string;
  let G: typeof import("@/lib/master-gate");
  let L: typeof import("@/lib/lifecycle");
  let PR: typeof import("@/lib/projects");
  let ST: typeof import("@/lib/store");
  let RR: typeof import("@/lib/reference-recreate");
  let PI: typeof import("@/lib/project-inputs");
  let U: typeof import("@/lib/uploads");
  let REG: typeof import("@/lib/registry");
  let master: Manifest;


  const asset = (id: string, role: string, local_path: string) => ({
    id, kind: "image" as const, role, endpoint_id: "local:test", input: {}, input_hash: createHash("sha256").update(id).digest("hex"),
    references: [], depends_on: [], output_url: null, local_path, cost_usd: 0, latency_ms: 0, status: "succeeded" as const,
    cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
  });
  const issue = (element: string, kind: QaIssue["kind"] = "legibility"): QaIssue => ({ t: 1, element, kind, severity: "high", note: `${element} unreadable`, source: "contrast" });
  const render = (id: string, aspect: "4:5" | "1:1" | "9:16", issues: QaIssue[]): RenderRecord =>
    ({
      id, aspect, status: "succeeded", backend: "local", bundle_hash: "0".repeat(64), latency_ms: 0, created_at: new Date().toISOString(), local_path: `renders/${id}.mp4`,
      input: { project_url: "file://x", composition: "index.html", fps: 30, quality: "draft", format: "mp4", variables: {}, strict_variables: true },
      qa: { status: issues.length ? "issues" : "pass", checked_at: new Date().toISOString(), frames: [], issues, sheets: [], cost_usd: 0, ...(issues.length ? { blocking: true } : {}) },
    }) as unknown as RenderRecord;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-gate-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    G = await import("@/lib/master-gate");
    L = await import("@/lib/lifecycle");
    PR = await import("@/lib/projects");
    ST = await import("@/lib/store");
    RR = await import("@/lib/reference-recreate");
    PI = await import("@/lib/project-inputs");
    U = await import("@/lib/uploads");
    REG = await import("@/lib/registry");
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const stm = SEED_PROJECTS["static-to-motion"];
    const base = await PR.createProject({ ...stm, name: "Gate master" }, { id: "gate-master" });
    await fs.mkdir(path.join(dir, "projects", base.id, "assets/design"), { recursive: true });
    await sharp({ create: { width: 108, height: 135, channels: 3, background: "#f4f4f4" } }).png().toFile(path.join(dir, "projects", base.id, "assets/design/plate.png"));
    await sharp({ create: { width: 80, height: 20, channels: 4, background: { r: 122, g: 0, b: 93, alpha: 1 } } }).png().toFile(path.join(dir, "projects", base.id, "assets/design/logo.png"));
    const design = campaignDesignSchema.parse({
      format: "campaign-design-v1", mechanism: "test", seed: 1, fps: 30, duration: 2, background: { color: "#ffffff" }, base: { width: 1080, height: 1350 },
      layers: [
        { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a1" } },
        // Near-white ink on a near-white plate: unreadable until repaired.
        { id: "headline", role: "headline", kind: "text", z: 1, box: { x: 7, y: 15, w: 80, h: 13 }, text: "Run payroll in minutes", style: { fontSize: 7, color: "#eeeeee" } },
        { id: "subhead", role: "subhead", kind: "text", z: 2, box: { x: 7, y: 40, w: 80, h: 8 }, text: "One system for HR", style: { fontSize: 4, color: "#1b1b1f" } },
        { id: "logo", role: "logo", kind: "image", z: 3, box: { x: 7, y: 5, w: 25, h: 7 }, src: { revisionId: "logo-b2" }, fit: "contain" },
      ],
    });
    master = await ST.saveManifest({
      ...base, ad_id: base.id, lineage: { derived_via: "import", source: "a".repeat(64), created_at: new Date().toISOString() },
      assets: [asset("plate-a1", "background_plate", "assets/design/plate.png"), asset("logo-b2", "logo_cutout", "assets/design/logo.png")] as never,
      design, composition: { ...base.composition, template: "design" }, aspect_ratios: ["4:5", "1:1"],
      renders: [render("r-45", "4:5", [issue("headline text"), issue("logo", "logo")]), render("r-11", "1:1", [])],
    });
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads the gate off the newest renders' QA: blocking → Needs work · N issues; none → Not checked / Ready", () => {
    const g = G.gateOf(master);
    expect(g.status).toBe("needs_work");
    expect(g.label).toBe("Needs work · 2 issues");
    expect(g.issues.map((i) => i.aspect)).toEqual(["4:5", "4:5"]);
    expect(G.gateOf({ ...master, renders: [] }).status).toBe("unchecked");
    expect(G.gateOf({ ...master, renders: [render("r-ok", "4:5", [])] }).status).toBe("ready");
    // A recreate still running, or a gate job, is "Checking…".
    const rec = { ...master, params: { ...master.params, reference: { sha: "a".repeat(64), kind: "competitor", status: "recreating", step: { n: 4, of: 5, label: "Rebranding" } } } } as Manifest;
    expect(G.gateOf(rec)).toMatchObject({ status: "checking", label: "Checking…", step: "step 4 of 5: Rebranding" });
    expect(G.gateOf({ ...master, renders: [] }, { running: { started_at: new Date().toISOString() } }).status).toBe("checking");
  });

  it("counts the editor's overflow flags as high issues while the design is unchanged", async () => {
    const clean = await ST.saveManifest({ ...master, id: "gate-overflow", ad_id: "gate-overflow", renders: [render("r-ok", "4:5", [])] });
    expect((await G.masterGate(clean.id)).status).toBe("ready");
    const g = await G.reportEditorOverflow(clean.id, "4:5", ["subhead", "not-a-layer"]);
    expect(g).toMatchObject({ status: "needs_work", label: "Needs work · 1 issue" });
    expect(g.issues[0]).toMatchObject({ element: "subhead text", kind: "fit", source: "editor", severity: "high", aspect: "4:5" });
    // Fixed in the editor → cleared; an edit of the design makes an old report stale.
    expect((await G.reportEditorOverflow(clean.id, "4:5", [])).status).toBe("ready");
    await G.reportEditorOverflow(clean.id, "4:5", ["subhead"]);
    const edited = { ...clean, design: { ...clean.design!, layers: clean.design!.layers.map((l) => (l.id === "subhead" ? { ...l, text: "Shorter" } : l)) } };
    expect(G.gateOf(edited, await G.readGateFile(clean.id)).status).toBe("ready");
  });

  it("derive (motion / B-roll / UGC) from a master that needs work → 409 master_needs_work; override makes it", async () => {
    await expect(L.deriveProject(master.id, { to: "animate" })).rejects.toMatchObject({ status: 409, type: "master_needs_work", message: expect.stringMatching(/^Fix the master first: 2 issues/) });
    await expect(L.deriveProject(master.id, { to: "ugc" })).rejects.toMatchObject({ status: 409, type: "master_needs_work" });
    const made = await L.deriveProject(master.id, { to: "animate", override: true });
    expect(made.created).toBe(true);
    // A child of the master (motion) checks the master too: B-roll from it is refused the same way.
    await expect(L.deriveProject(made.projectId, { to: "ugc" })).rejects.toMatchObject({ status: 409, type: "master_needs_work" });
  });

  it("variants of a master that needs work → 409 before any spend (plan and apply)", async () => {
    const plan = await import("@/app/api/projects/[id]/variants/route");
    const res = await plan.POST(new Request("http://x/api/projects/gate-master/variants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: 4 }) }), { params: Promise.resolve({ id: master.id }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatchObject({ type: "master_needs_work", message: expect.stringContaining("Fix the master first") });
    await expect(G.assertMasterReady(master, await ST.listManifests(), { override: true })).resolves.toBeUndefined();
  });

  it("runMasterGate renders + reviews (injected) and records a failed render as a blocking issue", async () => {
    const ok = await ST.saveManifest({ ...master, id: "gate-run", ad_id: "gate-run", renders: [] });
    let calls = 0;
    const g = await G.runMasterGate(ok.id, {
      check: async (id) => {
        calls++;
        const m = (await ST.loadManifest(id))!;
        await ST.saveManifest({ ...m, renders: [render("r-new", "4:5", [])] });
        return { status: "succeeded" };
      },
    });
    expect(calls).toBe(1);
    expect(g.status).toBe("ready");
    const bad = await G.runMasterGate(ok.id, { check: async () => ({ status: "failed", error: "compose failed: missing media" }) });
    expect(bad.status).toBe("needs_work");
    expect(bad.issues[0]).toMatchObject({ kind: "render", note: expect.stringContaining("compose failed") });
    // Run from inside a recreate (status still "recreating"): the result is the QA verdict, not "Checking…".
    const m = (await ST.loadManifest(ok.id))!;
    await ST.saveManifest({ ...m, params: { ...m.params, reference: { sha: "c".repeat(64), kind: "competitor", status: "recreating" } } });
    const inRecreate = await G.runMasterGate(ok.id, {
      check: async (id) => {
        const x = (await ST.loadManifest(id))!;
        await ST.saveManifest({ ...x, renders: [render("r-blk", "4:5", [issue("headline text")])] });
        return { status: "succeeded" };
      },
    });
    expect(inRecreate.status).toBe("needs_work");
    expect(G.gateOf((await ST.loadManifest(ok.id))!).status).toBe("checking"); // the chip still says Checking… until the recreate ends
  });

  it("recreate: QA still blocking after the one repair pass → status needs_work, check not clean, repair recorded", async () => {
    const id = "gate-recreate";
    await fs.cp(path.join(dir, "projects", master.id, "assets"), path.join(dir, "projects", id, "assets"), { recursive: true });
    await ST.saveManifest({
      ...master, id, ad_id: id, renders: [], design_history: [],
      params: { ...master.params, reference: { sha: "b".repeat(64), kind: "competitor", status: "recreating" } },
    });
    const vision: import("@/lib/reference-recreate").VisionFn = async ({ prompt }) =>
      prompt.includes("clean")
        ? { text: '{"clean": true, "found": []}', endpoint_id: "openrouter/router/vision", model: "mock", cost_usd: 0 }
        : { text: JSON.stringify({ competitor_names: ["Acme"], plate: { has_competitor_branding: false }, product: { has_competitor_branding: false } }), endpoint_id: "openrouter/router/vision", model: "mock", cost_usd: 0 };
    const text: import("@/lib/reference-recreate").TextFn = async () => ({ text: JSON.stringify({ layers: { headline: "Run payroll in minutes", subhead: "One system for HR" } }), endpoint_id: "openrouter/router", model: "mock", cost_usd: 0 });
    const blocking = (n: number): import("@/lib/master-gate").MasterGate => ({
      project_id: id, status: "needs_work", label: `Needs work · ${n} issue${n === 1 ? "" : "s"}`,
      issues: Array.from({ length: n }, () => ({ aspect: "4:5", element: "headline text", kind: "legibility" as const, note: "unreadable", source: "contrast" as const, severity: "high" as const })),
    });
    let gates = 0;
    let repaired = 0;
    const res = await RR.recreateReference(id, {
      vision, text, still: async () => null,
      gate: async () => blocking(++gates === 1 ? 2 : 1),
      repair: async () => (repaired++, { ops: [{ op: "setStyle", layerId: "headline", style: { color: "#111111" } }], applied: ["headline: ink → #111111"] }),
    });
    expect(gates).toBe(2);
    expect(repaired).toBe(1);
    const ref = res.manifest.params.reference as Record<string, unknown> & { check: { clean: boolean; qa: { status: string; issues: unknown[]; repair?: { applied: string[] } } } };
    expect(ref.status).toBe("needs_work");
    expect(ref.step).toBeUndefined();
    expect(ref.check.clean).toBe(false);
    expect(ref.check.qa).toMatchObject({ status: "needs_work", issues: [expect.objectContaining({ element: "headline text" })], repair: { applied: ["headline: ink → #111111"] } });
    expect(res.manifest.design!.layers.find((l) => l.id === "headline")!.style.color).toBe("#111111");
    expect(res.manifest.design_history.at(-1)!.label).toBe("Automatic QA repair");

    // Same recreate, QA passes → done and clean.
    await ST.saveManifest({ ...res.manifest, params: { ...res.manifest.params, reference: { sha: "b".repeat(64), kind: "competitor", status: "recreating" } } });
    const ok = await RR.recreateReference(id, { vision, text, still: async () => null, gate: async () => ({ project_id: id, status: "ready", label: "Ready", issues: [] }) });
    expect((ok.manifest.params.reference as { status: string }).status).toBe("done");
  });

  it("the studio's fallback repair makes unreadable ink read and backs a flagged logo", async () => {
    const { localRepair } = await import("@/lib/master-repair");
    const r = await localRepair(master as Manifest & { design: NonNullable<Manifest["design"]> }, {
      projectDir: path.join(dir, "projects", master.id),
      issues: [{ element: "logo", kind: "logo", note: "", source: "vision", severity: "high" }, { element: "subhead text", kind: "fit", note: "", source: "editor", severity: "high" }],
    });
    const head = r.ops.find((o) => o.op === "setStyle" && o.layerId === "headline") as { style: { color: string } } | undefined;
    expect(head?.style.color).not.toBe("#eeeeee");
    const sub = r.ops.find((o) => o.op === "setStyle" && o.layerId === "subhead") as { style: { fontSize: number } } | undefined;
    expect(sub?.style.fontSize).toBeLessThan(master.design!.layers.find((l) => l.id === "subhead")!.style.fontSize!);
    expect(r.ops.some((o) => o.op === "addLayer")).toBe(true);
  });

  it("an imported file's name is the project title, never its headline", async () => {
    const png = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#663399" } }).png().toBuffer();
    const sha = (await U.ingestUpload(new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array(png)), c.close()) }), { limits: REG.inputDef("static-to-motion", "source")!, name: "Screenshot 2026-12-03 at 9.55.18 AM Topaz.png" })).id;
    const m = await PI.newProject({ workflow: "static-to-motion", inputs: { source: { upload: sha } } });
    expect(m.name).toMatch(/^Screenshot 2026-12-03/);
    expect(m.brief.approved_copy.headline).toBe(PI.PENDING_HEADLINE);
    const imp = await RR.importReferenceAd({ upload_sha: sha, brand_id: "rippling" }, async () => {});
    expect(imp.status).toBe("analyzing");
    expect(imp.manifest.name).toMatch(/^Screenshot 2026-12-03/);
    expect(imp.manifest.brief.approved_copy.headline).not.toMatch(/Screenshot/);
    expect((imp.manifest.params.reference as { step?: { n: number } }).step?.n).toBe(1);
  });
});

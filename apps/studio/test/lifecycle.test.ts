import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import sharp from "sharp";
import { campaignDesignSchema, endStateViolations, MOTION_TREATMENTS } from "@ripple/design";
import { parseAnalysis } from "@ripple/static-to-motion";

/**
 * V2 lifecycle: one ad = master static → motion → B-roll / UGC with the same message. Every derive copies the
 * message (brief, approved copy, claims), brand and aspects, sets ad_id + lineage, and spends nothing.
 */
describe("ad lifecycle: adTree + derive", () => {
  let dir: string;
  type L = typeof import("@/lib/lifecycle");
  type PR = typeof import("@/lib/projects");
  type ST = typeof import("@/lib/store");
  let L: L, PR: PR, ST: ST;
  let master: Manifest;
  let legacy: Manifest;
  let layeredStatic: Manifest;
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a70000000049454e44ae426082", "hex");

  const asset = (id: string, role: string, local_path: string) => ({
    id, kind: "image" as const, role, endpoint_id: "local:test", input: {}, input_hash: createHash("sha256").update(id).digest("hex"),
    references: [], depends_on: [], output_url: null, local_path, cost_usd: 0.05, latency_ms: 0, status: "succeeded" as const,
    cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
  });

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-lifecycle-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    L = await import("@/lib/lifecycle");
    PR = await import("@/lib/projects");
    ST = await import("@/lib/store");
    const { SEED_PROJECTS } = await import("@/lib/seeds");

    // A design-doc master static (what Track B's import / make-design-sample produce).
    const stm = SEED_PROJECTS["static-to-motion"];
    const base = await PR.createProject({ ...stm, name: "Earbuds master", brief: { ...stm.brief, notes: "Keep it warm" } }, { id: "master-static" });
    for (const f of ["plate.png", "logo.png"]) {
      await fs.mkdir(path.join(dir, "projects", base.id, "assets/design"), { recursive: true });
      await fs.writeFile(path.join(dir, "projects", base.id, "assets/design", f), PNG);
    }
    const design = campaignDesignSchema.parse({
      format: "campaign-design-v1", mechanism: "offer with product as hero", seed: 1, fps: 30, duration: 1,
      background: { color: "#ffffff" }, base: { width: 1080, height: 1080 },
      layers: [
        { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a1" } },
        { id: "headline", role: "headline", kind: "text", z: 2, box: { x: 7, y: 15, w: 67, h: 13 }, text: base.brief.approved_copy.headline, style: { fontSize: 7, color: "#7a005d" } },
        { id: "subhead", role: "subhead", kind: "text", z: 3, box: { x: 7, y: 77, w: 86, h: 12 }, text: base.brief.approved_copy.subhead! },
        { id: "logo", role: "logo", kind: "image", z: 4, box: { x: 7, y: 5, w: 25, h: 7 }, src: { revisionId: "logo-b2" }, fit: "contain" },
        { id: "cta", role: "cta", kind: "text", z: 5, box: { x: 7, y: 91, w: 28, h: 6 }, text: "Book a demo", style: { background: "#7a005d", color: "#ffffff" } },
      ],
    });
    master = await ST.saveManifest({
      ...base,
      assets: [asset("plate-a1", "background_plate", "assets/design/plate.png"), asset("logo-b2", "logo_cutout", "assets/design/logo.png")],
      design,
      composition: { ...base.composition, template: "design" },
    });
    // A V1 project: no ad_id, no lineage, no design.
    legacy = await PR.createProject({ ...stm, name: "Console legacy" }, { id: "legacy-stm" });

    // A flat (non-design) STM static whose analyze + generate finished: source, plate, product cutout, logo.
    const flat = await PR.createProject({ ...stm, name: "Gift card flat" }, { id: "flat-stm" });
    const gen = path.join(dir, "projects", flat.id, "assets/gen");
    await fs.mkdir(gen, { recursive: true });
    const rect = (w: number, h: number, c: string) => sharp({ create: { width: w, height: h, channels: 4, background: c } }).png().toBuffer();
    const W = 400, H = 500;
    const bands = await sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } }).composite([{ input: await rect(W, 120, "#f0c080"), left: 0, top: 200 }]).png().toBuffer();
    await fs.writeFile(path.join(gen, "src.png"), await sharp(bands).composite([{ input: await rect(100, 140, "#dddddd"), left: 250, top: 300 }]).png().toBuffer());
    await fs.writeFile(path.join(gen, "plate.png"), bands);
    const raw = await sharp({ create: { width: 120, height: 160, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: await rect(100, 140, "#dddddd"), left: 10, top: 10 }]).png().toBuffer();
    await fs.writeFile(path.join(gen, "raw.png"), raw);
    await fs.writeFile(path.join(gen, "logo.png"), await rect(124, 24, "#6a004f"));
    const a = (id: string, role: string, file: string, input: Record<string, unknown> = {}) => ({ ...asset(id, role, `assets/gen/${file}`), input });
    layeredStatic = await ST.saveManifest({
      ...flat,
      analysis: {
        layers: parseAnalysis({
          aspect: "4:5", background: { description: "", colors: ["#ffffff"] }, palette: ["#6a004f", "#f0c080"],
          text_blocks: [
            { text: "Your team, gifted.", role: "headline", bbox: [75, 40, 600, 120], font_size_px: 40, font_weight: 800, color: "#6a004f" },
            { text: "A gift card after your first demo.", role: "subhead", bbox: [75, 140, 700, 220], color: "#000000" },
            { text: "Book a demo", role: "cta", bbox: [75, 820, 400, 880], color: "#000000" },
          ],
          products: [{ name: "Gift card", bbox: [600, 580, 900, 880] }],
          logo: { text: "BRAND", bbox: [75, 920, 375, 960] },
        }),
        source: { reference_id: "product-offer", upscaled_asset_id: "up", width: W, height: H },
        model: { endpoint_id: "x" }, warnings: [],
      },
      assets: [
        a("up", "source_upscaled", "src.png"),
        a("crop", "product_crop", "src.png", { rect: { left: 240, top: 290, width: 120, height: 160 } }),
        a("raw", "product_cutout_raw", "raw.png"),
        a("logo", "logo_cutout", "logo.png", { rect: { left: 28, top: 458, width: 124, height: 24 } }),
        a("plate", "background_plate", "plate.png"),
      ],
    });
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const load = async (id: string) => (await ST.loadManifest(id))!;
  const expectMessage = (child: Manifest, parent: Manifest) => {
    expect(child.brief.product).toBe(parent.brief.product);
    expect(child.brief.audience).toBe(parent.brief.audience);
    expect(child.brief.goal).toBe(parent.brief.goal);
    expect(child.brief.approved_copy).toEqual(parent.brief.approved_copy);
    expect(child.brief.claims).toEqual(parent.brief.claims);
    expect(child.brand).toEqual(parent.brand);
    expect(child.aspect_ratios).toEqual(parent.aspect_ratios);
  };

  it("a legacy project without ad_id is its own root and master", async () => {
    const t = await L.adTree(legacy.id);
    expect(t).toMatchObject({ ad_id: legacy.id, root_id: legacy.id, current_id: legacy.id });
    expect(t.nodes.map((n) => [n.id, n.stage, n.derived_via])).toEqual([[legacy.id, "master", "root"]]);
    expect(t.source?.label).toMatch(/Earbuds/);
  });

  it("animate (design parent): STM design project, same layers, motion that ends on the static, lineage set, nothing spent", async () => {
    const before = await fs.readFile(path.join(dir, "projects", master.id, "manifest.json"), "utf8");
    expect((await L.deriveEstimate(master, "animate")).usd).toBe(0);
    const r = await L.deriveProject(master.id, { to: "animate" });
    expect(r.created).toBe(true);
    expect(r.projectId).toMatch(/^v2-animate-earbuds-master-[0-9a-f]{6}$/);
    expect(r.estimate).toMatchObject({ usd: 0, kind: "free" });
    const m = await load(r.projectId);
    expect(m.workflow).toBe("static-to-motion");
    expect(m.composition.template).toBe("design");
    expect(m.ad_id).toBe(master.id);
    expect(m.lineage).toMatchObject({ parent_project_id: master.id, derived_via: "animate" });
    expectMessage(m, master);
    expect(m.brief.notes).toBe("Keep it warm");
    // Same static: boxes, text, style, media untouched; only motion + duration added; last frame = static.
    const strip = (d: NonNullable<Manifest["design"]>) => d.layers.map(({ motion: _m, ...l }) => l);
    expect(strip(m.design!)).toEqual(strip(master.design!));
    expect(m.design!.duration).toBe(6);
    expect(endStateViolations(m.design!)).toEqual([]);
    // A layered treatment, recorded on the child and in its name.
    expect(MOTION_TREATMENTS).toContain((m.params as { motion_treatment: string }).motion_treatment);
    expect(m.name).toMatch(/^Earbuds master · /);
    // Media carried as cached copies (never re-billed), files cloned into the child.
    expect(m.assets.map((a) => [a.id, a.cache_hit, a.cost_usd])).toEqual([["plate-a1", true, 0], ["logo-b2", true, 0]]);
    await expect(fs.stat(path.join(dir, "projects", m.id, "assets/design/plate.png"))).resolves.toBeTruthy();
    // Ready to Run (render), nothing generated or rendered.
    expect(m.stages.render.status).toBe("idle");
    expect(m.renders).toEqual([]);
    // The parent is never modified.
    expect(await fs.readFile(path.join(dir, "projects", master.id, "manifest.json"), "utf8")).toBe(before);
    // Deriving again returns the same child.
    const again = await L.deriveProject(master.id, { to: "animate" });
    expect(again).toMatchObject({ created: false, projectId: r.projectId });
  });

  it("broll: localized-broll project from the message, default market London, one project per market asked for", async () => {
    const r = await L.deriveProject(master.id, { to: "broll" });
    const m = await load(r.projectId);
    expect(m.workflow).toBe("localized-broll");
    expect(m.params).toMatchObject({ market: "london" });
    expect(m.ad_id).toBe(master.id);
    expect(m.lineage).toMatchObject({ parent_project_id: master.id, derived_via: "broll" });
    expectMessage(m, master);
    // Grounded in the ad (mock backend: understanding from the text): a new structure, no Rippling sample cut; the
    // master's still rides along for the product shots.
    expect(m.brief.references.map((x) => x.role)).toEqual(["source_ad"]);
    expect(m.params).toMatchObject({ structure_mode: "plan", source_master: { project_id: master.id, reference_id: m.brief.references[0]!.id, name: master.name } });
    expect((m.params as { ad_understanding?: { must_keep: { headline: string } } }).ad_understanding?.must_keep.headline).toBe(master.brief.approved_copy.headline);
    expect(m.assets).toEqual([]);

    const two = await L.deriveProject(master.id, { to: "broll", options: { markets: ["london", "tokyo"] } });
    expect(two.projectIds).toHaveLength(1); // London exists already: only Tokyo is made
    expect((await load(two.projectIds[0]!)).params).toMatchObject({ market: "tokyo" });
  });

  it("ugc: direct-to-camera project with the message as the script seed", async () => {
    const r = await L.deriveProject(master.id, { to: "ugc" });
    const m = await load(r.projectId);
    expect(m.workflow).toBe("ugc");
    expectMessage(m, master);
    expect(m.ad_id).toBe(master.id);
    expect(m.lineage).toMatchObject({ parent_project_id: master.id, derived_via: "ugc" });
    const p = m.params as { format: string; presenter: string; script: string; synthetic_disclosure: boolean };
    expect(p.format).toBe("direct-to-camera");
    expect(p.synthetic_disclosure).toBe(true);
    expect(p.presenter.length).toBeGreaterThan(0);
    expect(p.script).toContain(master.brief.approved_copy.headline);
    expect(p.script).toContain(master.brief.approved_copy.cta_text);
    expect(p.script).not.toContain("fastest HR platform"); // unapproved claim stays out
    expect(r.estimate.kind).toBe("paid");
    expect(m.brief.references).toEqual([]); // never the seed's reference ad
  });

  it("ugc: with a rendered B-roll in the ad, the creator talks over it (creator-with-broll, no seed script)", async () => {
    const tree = await L.adTree(master.id);
    const brollId = tree.nodes.find((n) => n.stage === "broll")!.id;
    const b = await load(brollId);
    await ST.saveManifest({
      ...b,
      renders: [{
        id: "render-4x5-bbb111", aspect: "4:5", status: "succeeded", backend: "local", input: { project_url: "file:///x", width: 360, height: 450, fps: 30, quality: "draft" } as never, bundle_hash: "h",
        output: { video: { url: "file:///x.mp4", width: 360, height: 450, duration: 2, fps: 10, content_type: "video/mp4" }, thumbnail: { url: "file:///x.jpg" }, render_time_seconds: 1, billed_output_seconds: 2 },
        local_path: "renders/render-4x5-bbb111.mp4", latency_ms: 0, created_at: new Date().toISOString(),
      }],
    } as Manifest);
    const r = await L.deriveProject(master.id, { to: "ugc" });
    expect(r.created).toBe(true); // the old direct-to-camera child is another kind
    const m = await load(r.projectId);
    const p = m.params as { format: string; broll_source?: { project_id: string }; script?: string; presenter: string };
    expect(p.format).toBe("creator-with-broll");
    expect(p.broll_source?.project_id).toBe(brollId);
    expect(p.script).toBeUndefined();
    expect(p.presenter).toBe(L.UGC_DEFAULT_PRESENTER);
    expect(m.brief.references).toEqual([]);
    expect(r.estimate.note).toMatch(/B-roll/);
    // asking again returns the same project
    expect((await L.deriveProject(master.id, { to: "ugc" })).projectId).toBe(r.projectId);
    // restore: later tests count stages on an unrendered B-roll
    await ST.saveManifest({ ...(await load(brollId)), renders: [] });
  });

  it("a grandchild keeps the root's ad_id; adTree from any member groups the whole ad by stage", async () => {
    const tree0 = await L.adTree(master.id);
    const motion = tree0.nodes.find((n) => n.stage === "motion")!;
    const g = await L.deriveProject(motion.id, { to: "ugc", options: { format: "2015-vs-2026" } });
    const gm = await load(g.projectId);
    expect(gm.ad_id).toBe(master.id);
    expect(gm.lineage?.parent_project_id).toBe(motion.id);

    const t = await L.adTree(g.projectId);
    expect(t).toMatchObject({ ad_id: master.id, root_id: master.id, current_id: g.projectId });
    const stages = (s: string) => t.nodes.filter((n) => n.stage === s).length;
    expect([stages("master"), stages("motion"), stages("broll"), stages("ugc")]).toEqual([1, 1, 2, 3]); // ugc: direct-to-camera, creator-with-broll, the grandchild
    expect(t.nodes.find((n) => n.id === master.id)).toMatchObject({ derived_via: "root", design: true, status: "ready" });
    expect(t.nodes.find((n) => n.id === master.id)!.thumbnail).toMatch(/assets\/design\/plate\.png/);
    // The legacy project is not part of this ad.
    expect(t.nodes.some((n) => n.id === legacy.id)).toBe(false);
  });

  it("groupAdTree: a member whose id is the ad_id is the root even when lineage-less members are older", () => {
    const mk = (id: string, created_at: string, extra: Partial<Manifest> = {}) => ({ ...master, id, created_at, design: undefined, renders: [], ...extra }) as Manifest;
    const ms = [
      mk("x-old", "2026-01-01T00:00:00.000Z", { ad_id: "ad-root" }),
      mk("ad-root", "2026-02-01T00:00:00.000Z"),
      mk("x-var", "2026-03-01T00:00:00.000Z", { ad_id: "ad-root", lineage: { derived_via: "variant", parent_project_id: "ad-root" } }),
      mk("other", "2026-01-01T00:00:00.000Z"),
    ];
    const t = L.groupAdTree(ms, "x-var");
    expect(t.root_id).toBe("ad-root");
    expect(t.nodes.map((n) => [n.id, n.stage])).toEqual([["x-old", "variants"], ["ad-root", "master"], ["x-var", "variants"]]);
  });

  it("animate with a treatment: one child per treatment, named after it; asking again returns it", async () => {
    const r = await L.deriveProject(master.id, { to: "animate", options: { treatment: "kinetic" } });
    expect(r.created).toBe(true);
    const m = await load(r.projectId);
    expect(m.params).toMatchObject({ motion_treatment: "kinetic" });
    expect(m.name).toBe("Earbuds master · Kinetic type");
    const h = m.design!.layers.find((l) => l.id === "headline")!.motion!;
    expect(h.enter!.preset).toBe("words-up");
    expect(h.keyframes![0]!.scale!).toBeGreaterThan(1);
    expect(endStateViolations(m.design!)).toEqual([]);
    expect(await L.deriveProject(master.id, { to: "animate", options: { treatment: "kinetic" } })).toMatchObject({ created: false, projectId: r.projectId });
    const choices = L.motionChoices(master);
    expect(choices.layered).toBe(true);
    expect(choices.treatments.map((t) => t.id)).toEqual([...MOTION_TREATMENTS]);
    expect(MOTION_TREATMENTS).toContain(choices.recommended);
  });

  it("animate (flat STM static with layers analysed): rebuilt as a design doc and animated; no legacy zoom, nothing spent", async () => {
    expect(L.motionChoices(layeredStatic).layered).toBe(true);
    expect(await L.deriveEstimate(layeredStatic, "animate")).toMatchObject({ usd: 0, kind: "free" });
    const before = await fs.readFile(path.join(dir, "projects", layeredStatic.id, "manifest.json"), "utf8");
    const r = await L.deriveProject(layeredStatic.id, { to: "animate", options: { treatment: "assemble" } });
    expect(r.note).toBeUndefined();
    const m = await load(r.projectId);
    expect(m.composition.template).toBe("design");
    expect(m.design).toBeDefined();
    expect(m.params).toMatchObject({ motion_treatment: "assemble", layers_from: layeredStatic.id });
    expect(m.lineage).toMatchObject({ parent_project_id: layeredStatic.id, derived_via: "animate" });
    expect(m.ad_id).toBe(layeredStatic.id);
    expectMessage({ ...m, aspect_ratios: layeredStatic.aspect_ratios }, layeredStatic);
    const roles = m.design!.layers.map((l) => l.role);
    expect(roles).toEqual(expect.arrayContaining(["plate", "character", "headline", "subhead", "logo"]));
    expect(endStateViolations(m.design!)).toEqual([]);
    // Layers actually move (not a camera on a flat image): the product and the copy have their own motion.
    const product = m.design!.layers.find((l) => l.role === "character")!;
    expect(product.motion!.enter ?? product.motion!.keyframes).toBeTruthy();
    expect(m.design!.layers.find((l) => l.role === "headline")!.motion!.enter!.preset).toBe("lines-up");
    // Media copied into the child as cached (free) assets + fonts; every design asset resolves to a file.
    for (const id of new Set(m.design!.layers.flatMap((l) => (l.src?.revisionId ? [l.src.revisionId] : [])))) {
      const asset = m.assets.find((x) => x.id === id)!;
      expect(asset.cache_hit).toBe(true);
      await expect(fs.stat(path.join(dir, "projects", m.id, asset.local_path!))).resolves.toBeTruthy();
    }
    expect(m.assets.some((x) => x.role === "design_font")).toBe(true);
    expect(m.stages.render.status).toBe("idle");
    expect(await fs.readFile(path.join(dir, "projects", layeredStatic.id, "manifest.json"), "utf8")).toBe(before);
  });

  it("animate (legacy STM parent that can't be split into layers): flat-image motion with a clear reason", async () => {
    expect(L.motionChoices(legacy).layered).toBe(false);
    const r = await L.deriveProject(legacy.id, { to: "animate" });
    expect(r.note).toMatch(/can't be split into layers: it hasn't been analysed yet/);
    const m = await load(r.projectId);
    expect(m.workflow).toBe("static-to-motion");
    expect(m.composition.template).toBe("static-to-motion");
    expect(m.params).toMatchObject({ source_reference_id: "product-offer", treatment: "product" });
    expect(m.brief.references).toEqual(legacy.brief.references);
    expectMessage(m, legacy);
    expect(m.ad_id).toBe(legacy.id);
    expect(m.lineage).toMatchObject({ parent_project_id: legacy.id, derived_via: "animate" });
    expect(r.estimate.kind).toBe("paid");
  });

  it("B-roll from a motion child is made from the master: its still + product picture, its understanding; one per master + market", async () => {
    const all = await ST.listManifests();
    const motion = all.find((m) => m.lineage?.parent_project_id === layeredStatic.id && m.lineage.derived_via === "animate")!;
    expect(L.brollMaster(motion, all).id).toBe(layeredStatic.id);
    expect(L.brollMaster(layeredStatic, all).id).toBe(layeredStatic.id);
    // An old seed-cut B-roll of this ad (no structure_mode) is never picked, and sorts after the ad's own in the strip.
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const old = await PR.createProject({ ...SEED_PROJECTS["localized-broll"], name: "old sample cut" }, { id: "old-seed-broll" });
    await ST.saveManifest({ ...old, ad_id: layeredStatic.id, lineage: { parent_project_id: layeredStatic.id, derived_via: "broll", created_at: old.created_at } });

    const r = await L.deriveProject(motion.id, { to: "broll" });
    expect(r.created).toBe(true);
    const m = await load(r.projectId);
    expect(m.lineage).toMatchObject({ parent_project_id: motion.id, derived_via: "broll" });
    expect(m.name).toBe(`${layeredStatic.name} · B-roll example 2`);
    expect(m.brief.references.map((x) => x.role)).toEqual(["source_ad", "source_product"]);
    const [still, product] = m.brief.references;
    expect(still!.url).toBe(layeredStatic.brief.references.find((x) => x.id === "product-offer")!.url); // a fixture stays in place
    expect(product!.url).toMatch(/^inputs\/[a-f0-9]{64}\.png$/);
    await expect(fs.stat(path.join(dir, "projects", m.id, product!.url))).resolves.toBeTruthy();
    expect(m.params).toMatchObject({ structure_mode: "plan", source_master: { project_id: layeredStatic.id, reference_id: still!.id, product_reference_id: product!.id } });
    expect((m.params as { ad_understanding: { must_keep: { headline: string } } }).ad_understanding.must_keep.headline).toBe(layeredStatic.brief.approved_copy.headline);

    // From the master (or the motion again): the same B-roll comes back, not a duplicate and not the old sample cut.
    expect(await L.deriveProject(layeredStatic.id, { to: "broll" })).toMatchObject({ created: false, projectId: m.id });
    expect(await L.deriveProject(motion.id, { to: "broll" })).toMatchObject({ created: false, projectId: m.id });
    // Another market from the B-roll itself keeps the master and its pictures.
    const t = await L.deriveProject(m.id, { to: "broll", options: { market: "tokyo" } });
    const tm = await load(t.projectId);
    expect((tm.params as { source_master: { project_id: string } }).source_master.project_id).toBe(layeredStatic.id);
    expect(tm.brief.references.map((x) => x.role)).toEqual(["source_ad", "source_product"]);
    await expect(fs.stat(path.join(dir, "projects", tm.id, product!.url))).resolves.toBeTruthy();
    expect(await L.deriveProject(motion.id, { to: "broll", options: { market: "tokyo" } })).toMatchObject({ created: false, projectId: tm.id });

    const tree = await L.adTree(motion.id);
    const brolls = tree.nodes.filter((n) => n.stage === "broll");
    expect(brolls.find((n) => n.id === old.id)?.legacy_broll).toBe(true);
    expect(brolls.find((n) => n.id === m.id)?.legacy_broll).toBeUndefined();
    const { brollCut } = await import("@/lib/broll-mode");
    expect(brollCut(m)?.mode).toBe("plan");
  });
});

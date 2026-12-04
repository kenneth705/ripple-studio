import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaignDesignSchema, type CampaignDesign } from "@ripple/design";
import { isLogoQualityPrompt, layersInRect, planEdit, resolveSelection, type DesignEditIntent, type PlanAsset } from "@/lib/design-edit-plan";

const design: CampaignDesign = campaignDesignSchema.parse({
  format: "campaign-design-v1",
  mechanism: "test",
  seed: 1,
  duration: 6,
  background: { color: "#101010" },
  base: { width: 1080, height: 1080 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a" } },
    { id: "product", role: "character", kind: "image", z: 2, box: { x: 50, y: 30, w: 40, h: 50 }, src: { revisionId: "product-a" }, fit: "contain" },
    { id: "clip", role: "footage", kind: "video", z: 1, box: { x: 0, y: 60, w: 40, h: 40 }, src: { revisionId: "clip-a" } },
    { id: "headline", role: "headline", kind: "text", z: 3, box: { x: 5, y: 10, w: 60, h: 12 }, text: "Hello", style: { fontSize: 6 } },
    { id: "logo", role: "logo", kind: "image", z: 5, box: { x: 5, y: 2, w: 20, h: 6 }, src: { revisionId: "logo-a" }, fit: "contain" },
  ],
  audio: [{ id: "vo", role: "vo", revisionId: "vo-a" }],
  variants: { square: { width: 1080, height: 1080 }, tall: { width: 1080, height: 1920, layers: { headline: { box: { x: 5, y: 20 } } } } },
});

const assets: PlanAsset[] = [
  { id: "plate-a", kind: "image", role: "background_plate", can_regenerate: false },
  { id: "product-a", kind: "image", role: "product_cutout", can_regenerate: false },
  { id: "logo-a", kind: "image", role: "logo_cutout", can_regenerate: false },
  { id: "clip-a", kind: "video", role: "broll_clip", can_regenerate: true, cost_usd: 0.25, duration_s: 5 },
  { id: "vo-a", kind: "audio", role: "voiceover", can_regenerate: true, cost_usd: 0.04 },
];

const plan = (sel: Parameters<typeof resolveSelection>[1], intent: DesignEditIntent) => planEdit({ design, selection: resolveSelection(design, sel), intent, assets });

describe("design edit routing table (LLM intent mocked)", () => {
  it("text / style / layout / visibility → free design ops", () => {
    const p = plan({ layerIds: ["headline"] }, { kind: "edit", ops: [{ op: "setStyle", layerId: "headline", style: { color: "#FFFFFF" } }, { op: "setBox", layerId: "headline", box: { y: 8 } }, { op: "setVisible", layerId: "headline", visible: true }], media: [], reply: "" });
    expect(p.route).toBe("design_ops");
    expect(p.jobs).toEqual([]);
    expect(p.ops).toHaveLength(3);
    expect(p.cost).toMatchObject({ kind: "free", usd: 0 });
    // A move lands in the family being edited.
    expect(p.ops[1]).toMatchObject({ op: "setBox", family: "square" });
  });

  it("image layer (logo) → nano-banana-pro image edit of its source, paid", () => {
    const p = plan({ layerIds: ["logo"] }, { kind: "edit", ops: [], media: [{ role: "image", layerId: "logo", prompt: "make the logo crisper" }], reply: "" });
    expect(p.route).toBe("image_edit");
    expect(p.jobs).toEqual([{ type: "image_edit", layerId: "logo", assetId: "logo-a", prompt: "make the logo crisper", family: "square" }]);
    expect(p.cost).toMatchObject({ kind: "paid", usd: 0.15 });
  });

  it("logo + quality prompt → free brand logo swap, whatever the model proposed", () => {
    const sel = resolveSelection(design, { layerIds: ["logo"] });
    const llmSaid: DesignEditIntent = { kind: "edit", ops: [{ op: "setStyle", layerId: "logo", style: { mixBlendMode: "normal" } }], media: [{ role: "image", layerId: "logo", prompt: "sharpen the lettering" }], reply: "" };
    const p = planEdit({ design, selection: sel, intent: llmSaid, assets, request: "make the logo crisper", brandLogo: true });
    expect(p.route).toBe("logo_swap");
    expect(p.jobs).toEqual([{ type: "logo_swap", layerId: "logo", assetId: "logo-a", family: "square" }]);
    expect(p.ops).toEqual([]);
    expect(p.cost).toMatchObject({ kind: "free", usd: 0 });
    // Same with an empty intent (the server skips the LLM for these) and on a marquee that also catches the plate.
    const m = planEdit({ design, selection: resolveSelection(design, { rect: { x: 4, y: 1, w: 22, h: 8 }, family: "square" }), intent: { kind: "edit", ops: [], media: [{ role: "background", prompt: "sharpen" }], reply: "" }, assets, request: "the logo looks blurry, fix it", brandLogo: true });
    expect(m.jobs.map((j) => j.type)).toEqual(["logo_swap"]);
  });

  it("logo + quality prompt without a brand logo file → Topaz upscale, never a generative edit", () => {
    const p = planEdit({ design, selection: resolveSelection(design, { layerIds: ["logo"] }), intent: { kind: "edit", ops: [], media: [], reply: "" }, assets, request: "higher res logo please", brandLogo: false });
    expect(p.route).toBe("logo_upscale");
    expect(p.jobs).toEqual([{ type: "logo_upscale", layerId: "logo", assetId: "logo-a" }]);
    expect(p.cost).toMatchObject({ kind: "paid", usd: 0.08 });
  });

  it("creative logo prompts still go to the Nano Banana edit; quality words on other layers do too", () => {
    const gold = planEdit({ design, selection: resolveSelection(design, { layerIds: ["logo"] }), intent: { kind: "edit", ops: [], media: [{ role: "image", layerId: "logo", prompt: "make the logo gold" }], reply: "" }, assets, request: "make the logo gold", brandLogo: true });
    expect(gold.route).toBe("image_edit");
    const product = planEdit({ design, selection: resolveSelection(design, { layerIds: ["product"] }), intent: { kind: "edit", ops: [], media: [{ role: "image", layerId: "product", prompt: "sharper" }], reply: "" }, assets, request: "make it sharper", brandLogo: true });
    expect(product.route).toBe("image_edit");
  });

  it("classifies logo quality vs creative prompts", () => {
    for (const q of ["make the logo crisper", "Make it sharper", "logo is pixelated", "clean up the logo", "higher res", "the logo looks squashed, fix it", "use the real logo", "de-blur the logo"]) expect(isLogoQualityPrompt(q), q).toBe(true);
    for (const c of ["make the logo gold", "make the logo white", "add a glow to the logo", "make the logo bigger", "turn it into a neon sign", "move the logo left", "logo"]) expect(isLogoQualityPrompt(c), c).toBe(false);
  });

  it("marquee over part of an image layer → image edit cropped to the rect", () => {
    const p = plan({ rect: { x: 50, y: 30, w: 20, h: 20 }, family: "square" }, { kind: "edit", ops: [], media: [{ role: "image", layerId: "product", prompt: "make the cap red" }], reply: "" });
    expect(p.jobs[0]).toMatchObject({ type: "image_edit", layerId: "product", crop: { x: 50, y: 30, w: 20, h: 20 } });
  });

  it("marquee on the background plate → masked plate edit with the region", () => {
    const p = plan({ rect: { x: 10, y: 40, w: 20, h: 15 }, family: "square" }, { kind: "edit", ops: [], media: [{ role: "background", prompt: "add a potted plant" }], reply: "" });
    expect(p.route).toBe("plate_edit");
    expect(p.jobs[0]).toMatchObject({ type: "plate_edit", layerId: "plate", assetId: "plate-a", rect: { x: 10, y: 40, w: 20, h: 15 } });
  });

  it("video layer → H3 regenerate with the note", () => {
    const p = plan({ layerIds: ["clip"] }, { kind: "edit", ops: [], media: [{ role: "footage", layerId: "clip", prompt: "slower push-in" }], reply: "" });
    expect(p.route).toBe("video_regenerate");
    expect(p.jobs[0]).toEqual({ type: "video_regenerate", layerId: "clip", assetId: "clip-a", note: "slower push-in" });
    expect(p.cost.usd).toBe(0.25);
  });

  it("an image request on a video layer still regenerates the clip", () => {
    const p = plan({ layerIds: ["clip"] }, { kind: "edit", ops: [], media: [{ role: "image", prompt: "brighter" }], reply: "" });
    expect(p.jobs[0]?.type).toBe("video_regenerate");
  });

  it("audio → regenerate the track with the note", () => {
    const p = plan({ layerIds: [] }, { kind: "edit", ops: [], media: [{ role: "vo", prompt: "warmer delivery" }], reply: "" });
    expect(p.jobs[0]).toEqual({ type: "audio_regenerate", audioId: "vo", assetId: "vo-a", note: "warmer delivery" });
  });

  it("mixed ops + media keep the paid route as primary and sum the cost", () => {
    const p = plan({ layerIds: ["logo", "headline"] }, { kind: "edit", ops: [{ op: "setText", layerId: "headline", text: "Hi" }], media: [{ role: "image", layerId: "logo", prompt: "crisper" }], reply: "" });
    expect(p.routes.sort()).toEqual(["design_ops", "image_edit"]);
    expect(p.route).toBe("image_edit");
    expect(p.cost.usd).toBe(0.15);
  });

  it("rejects ops outside the selection, invalid ops and impossible media", () => {
    const p = plan({ layerIds: ["logo"] }, { kind: "edit", ops: [{ op: "setText", layerId: "headline", text: "x" }, { op: "setStyle", layerId: "logo", style: { color: "url(evil)" } }, { op: "nope" }], media: [{ role: "music", prompt: "jazz" }], reply: "" });
    expect(p.ops).toEqual([]);
    expect(p.jobs).toEqual([]);
    expect(p.route).toBe("none");
    expect(p.rejected).toHaveLength(4);
  });

  it("a question proposes nothing", () => {
    const p = plan({ layerIds: ["logo"] }, { kind: "question", reply: "Which logo?" });
    expect(p.route).toBe("none");
    expect(p.summary).toBe("Which logo?");
  });

  it("marquee selection resolves the layers under it in that family", () => {
    expect(layersInRect(design.layers, { x: 6, y: 3, w: 2, h: 2 })).toEqual(["logo", "plate"]);
    expect(resolveSelection(design, { rect: { x: 6, y: 21, w: 2, h: 2 }, family: "tall" }).layerIds).toEqual(["headline", "plate"]);
  });
});

describe("design ops / undo / proposals (server)", () => {
  let dir: string;
  let E: typeof import("@/lib/design-edit");
  let OPS: typeof import("@/app/api/projects/[id]/design/ops/route");
  const id = "design-test";
  const ctx = { params: Promise.resolve({ id }) };

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-design-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    const PR = await import("@/lib/projects");
    const S = await import("@/lib/seeds");
    const ST = await import("@/lib/store");
    E = await import("@/lib/design-edit");
    OPS = await import("@/app/api/projects/[id]/design/ops/route");
    const m = await PR.createProject(S.SEED_PROJECTS["static-to-motion"], { id });
    const sharp = (await import("sharp")).default;
    const pdir = path.join(dir, "projects", id);
    await fs.mkdir(path.join(pdir, "assets"), { recursive: true });
    const mk = async (aid: string, kind: "image" | "video" | "audio", w = 200, h = 100) => {
      const rel = `assets/${aid}.png`;
      if (kind === "image") await sharp({ create: { width: w, height: h, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).png().toFile(path.join(pdir, rel));
      return { id: aid, kind, role: aid.split("-")[0]!, endpoint_id: "local:copy", input: {}, input_hash: "0".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path: rel, media: { width: w, height: h } };
    };
    const a = [await mk("plate-a", "image", 400, 400), await mk("product-a", "image"), await mk("logo-a", "image"), await mk("clip-a", "video"), await mk("vo-a", "audio")];
    await ST.saveManifest({ ...m, assets: a as never, design });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("PATCH design/ops validates ops and appends one history entry", async () => {
    const bad = await OPS.PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify({ ops: [{ op: "setText", layerId: "nope", text: "x" }] }) }), ctx);
    expect(bad.status).toBe(400);
    const bad2 = await OPS.PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify({ ops: [{ op: "setStyle", layerId: "headline", style: { color: "javascript:alert(1)" } }] }) }), ctx);
    expect(bad2.status).toBe(400);
    const ok = await OPS.PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify({ ops: [{ op: "setText", layerId: "headline", text: "Edited" }], label: "Edited headline" }) }), ctx);
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.manifest.design.layers.find((l: { id: string }) => l.id === "headline").text).toBe("Edited");
    expect(body.manifest.design_history).toHaveLength(1);
    expect(body.can_undo).toBe(true);
  });

  it("undo restores the previous design, redo re-applies it", async () => {
    await E.commitDesign(id, [{ op: "setBox", layerId: "logo", box: { x: 30 } }], "Moved logo");
    let s = await E.stepHistory(id, "undo");
    expect(s.manifest.design!.layers.find((l) => l.id === "logo")!.box.x).toBe(5);
    expect(s.manifest.design!.layers.find((l) => l.id === "headline")!.text).toBe("Edited");
    expect(s.can_redo).toBe(true);
    s = await E.stepHistory(id, "redo");
    expect(s.manifest.design!.layers.find((l) => l.id === "logo")!.box.x).toBe(30);
    expect(s.manifest.design_history.at(-1)!.label).toBe("Moved logo");
    s = await E.stepHistory(id, "undo");
    s = await E.stepHistory(id, "undo");
    expect(s.manifest.design!.layers.find((l) => l.id === "headline")!.text).toBe("Hello");
    expect(s.manifest.design_history).toHaveLength(0);
    await expect(E.stepHistory(id, "undo")).rejects.toMatchObject({ status: 409 });
  });

  it("history is capped at 50", async () => {
    for (let i = 0; i < 52; i++) await E.commitDesign(id, [{ op: "setRotation", layerId: "logo", rotation: i }], `r${i}`);
    const s = await E.designState(id);
    expect(s.manifest.design_history).toHaveLength(50);
    expect(s.manifest.design_history[0]!.label).toBe("r2");
  });

  it("a proposal runs nothing until apply; a free edit applies as one undo", async () => {
    const llm = vi.fn(async () => ({ text: JSON.stringify({ kind: "edit", ops: [{ op: "setStyle", layerId: "headline", style: { fontSize: 7 } }], reply: "Bigger." }), endpoint_id: "openrouter/router", model: "test", cost_usd: 0.01, latency_ms: 1 }));
    const p = await E.proposeEdit(id, { prompt: "bigger", selection: { layerIds: ["headline"] } }, { llm });
    expect(llm).toHaveBeenCalledOnce();
    expect(p.state).toBe("pending");
    expect(p.plan.route).toBe("design_ops");
    const before = (await E.designState(id)).manifest.design_history.length;
    const r = await E.applyEdit(id, p.id);
    expect(r.proposal.state).toBe("applied");
    expect(r.state!.manifest.design!.layers.find((l) => l.id === "headline")!.style.fontSize).toBe(7);
    expect(r.state!.manifest.design_history.length).toBe(Math.min(50, before + 1));
    await expect(E.applyEdit(id, p.id)).rejects.toMatchObject({ status: 409 });
  });

  it("a paid edit runs its job on apply and commits ops + replaceSrc + new assets as ONE history entry", async () => {
    const llm = async () => ({ text: JSON.stringify({ kind: "edit", ops: [{ op: "setStyle", layerId: "logo", style: { mixBlendMode: "normal" } }], media: [{ role: "image", layerId: "logo", prompt: "crisper" }], reply: "" }), endpoint_id: "openrouter/router", model: "test", cost_usd: 0.01, latency_ms: 1 });
    const p = await E.proposeEdit(id, { prompt: "give the logo a gold finish", selection: { layerIds: ["logo"] } }, { llm });
    expect(p.plan.route).toBe("image_edit");
    const undoBefore = (await E.designState(id)).manifest.design_history.length;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runJob = vi.fn(async () => {
      await gate;
      return { op: { op: "replaceSrc" as const, layerId: "logo", revisionId: "logo-b" }, assets: [{ id: "logo-b", kind: "image", role: "logo", endpoint_id: "local:design-edit", input: {}, input_hash: "1".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path: "assets/logo-a.png" } as never] };
    });
    const r = await E.applyEdit(id, p.id, { runJob });
    expect(r.proposal.state).toBe("applying");
    expect((await E.designState(id)).manifest.design!.layers.find((l) => l.id === "logo")!.src!.revisionId).toBe("logo-a");
    release();
    await vi.waitFor(async () => expect((await E.listEdits(id)).find((x) => x.id === p.id)!.state).toBe("applied"));
    const s = await E.designState(id);
    expect(s.manifest.design!.layers.find((l) => l.id === "logo")!.src!.revisionId).toBe("logo-b");
    expect(s.manifest.assets.some((a) => a.id === "logo-b")).toBe(true);
    expect(s.manifest.design_history.length).toBe(Math.min(50, undoBefore + 1));
    const u = await E.stepHistory(id, "undo");
    expect(u.manifest.design!.layers.find((l) => l.id === "logo")!.src!.revisionId).toBe("logo-a");
  });

  it("'make the logo crisper' skips the LLM and swaps in the brand kit's master logo, picked by backing luminance", async () => {
    const llm = vi.fn();
    const p = await E.proposeEdit(id, { prompt: "make the logo crisper", selection: { layerIds: ["logo"] } }, { llm: llm as never });
    expect(llm).not.toHaveBeenCalled();
    expect(p.plan.route).toBe("logo_swap");
    expect(p.plan.cost.usd).toBe(0);
    const m = (await E.designState(id)).manifest as Parameters<typeof E.runJob>[0];
    // The test plate is a mid red (#C81E1E): the white inverse reads better than plum on it.
    const out = await E.runJob(m, p.plan.jobs[0]!, { onProgress: () => {} });
    expect(out.op).toMatchObject({ op: "replaceSrc", layerId: "logo" });
    const a = out.assets[0]!;
    expect(a).toMatchObject({ endpoint_id: "local:brand-logo", parent_asset_id: "logo-a", input: { tone: "inverse" } });
    expect(a.input.brand_file).toBe(m.brand.logo_asset_inverse);
    const sharp = (await import("sharp")).default;
    const meta = await sharp(path.join(dir, "projects", id, a.local_path!)).metadata();
    expect(meta.width! / meta.height!).toBeGreaterThan(5); // the real wordmark proportions, not a squashed redraw
  });

  it("mock logo upscale keeps the alpha and enlarges the source", async () => {
    const m = (await E.designState(id)).manifest as Parameters<typeof E.runJob>[0];
    const out = await E.runJob(m, { type: "logo_upscale", layerId: "logo", assetId: "logo-a" }, { onProgress: () => {} });
    const a = out.assets.at(-1)!;
    expect(a).toMatchObject({ endpoint_id: "local:logo-upscale", media: { width: 800, height: 400 } }); // 200×100 at the 4× cap
  });

  it("letterboxes extreme crops to a supported edit aspect and maps the region back", () => {
    const b = E.letterbox(603, 91, 0.08);
    expect(b.ratio).toBe("4:1");
    expect(b.width / b.height).toBeCloseTo(4, 1);
    expect(b.left + 603 + b.right).toBe(b.width);
    expect(b.top + 91 + b.bottom).toBe(b.height);
    expect(E.letterbox(1000, 1000).ratio).toBe("1:1");
    const px = E.frameRectToImage({ x: 0, y: 0, w: 50, h: 50 }, { box: { x: 0, y: 0, w: 100, h: 100 }, fit: "cover" }, { width: 1080, height: 1920 }, { width: 1536, height: 2752 });
    expect(px).toMatchObject({ left: 0, width: 768 });
    expect(px!.height).toBeGreaterThan(1300);
  });

  it("mock image edit produces a composited asset with lineage and a mask for plate regions", async () => {
    const m = (await E.designState(id)).manifest as Parameters<typeof E.runJob>[0];
    const out = await E.runJob(m, { type: "plate_edit", layerId: "plate", assetId: "plate-a", prompt: "add a plant", family: "square", rect: { x: 10, y: 10, w: 30, h: 30 } }, { onProgress: () => {} });
    expect(out.op).toMatchObject({ op: "replaceSrc", layerId: "plate" });
    const composite = out.assets.find((a) => a.role === "plate")!;
    expect(composite.parent_asset_id).toBe("plate-a");
    expect(out.assets.find((a) => a.kind === "mask")).toBeTruthy();
    await fs.access(path.join(dir, "projects", id, composite.local_path!));
  });
});

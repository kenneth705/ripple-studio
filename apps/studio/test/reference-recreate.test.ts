import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaignDesignSchema, type CampaignDesign } from "@ripple/design";
import { contrastRatio } from "@ripple/core/brand";
import type { Brand } from "@ripple/core/schema";
import {
  competitorNames,
  mentionsCompetitor,
  nearestToken,
  parseAudit,
  parseCopyReply,
  plateFitsBrand,
  rebalanceLines,
  recolorOps,
  referenceTextLayers,
  scrubCompetitors,
  type CopyRequest,
} from "@/lib/reference-plan";
import { brandBindingOps, copyBindingOps, tokenMap } from "@/lib/design-binding";

const BRAND: Pick<Brand, "name" | "tone" | "tagline" | "website" | "cta_text" | "colors"> = {
  name: "Rippling",
  tone: "Confident, plain-spoken.",
  website: "rippling.com",
  cta_text: "See Rippling",
  colors: { primary: "#7a005d", secondary: "#f3e6ee", accent: "#ffb81c", background: "#ffffff", text: "#1b1b1f", primary_deep: "#4a0039", primary_light: "#a8327f" },
};

const design: CampaignDesign = campaignDesignSchema.parse({
  format: "campaign-design-v1",
  mechanism: "test",
  seed: 1,
  duration: 6,
  background: { color: "#5B2EE0" },
  base: { width: 1080, height: 1920 },
  layers: [
    { id: "plate", role: "plate", kind: "image", z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: "plate-a" } },
    { id: "headline", role: "headline", kind: "text", z: 1, box: { x: 5, y: 66, w: 80, h: 14 }, text: "Running a global\ncompany shouldn't\nfeel like chaos.", style: { color: "#FFFFFF" } },
    { id: "cta", role: "cta", kind: "text", z: 2, box: { x: 85, y: 76, w: 8, h: 4 }, text: "→", style: { color: "#FFFFFF" } },
    { id: "pill", role: "badge", kind: "text", z: 3, box: { x: 5, y: 88, w: 30, h: 5 }, text: "Book a demo", style: { color: "#111111", background: "#2EE0C0" } },
    { id: "url", role: "other", kind: "text", z: 4, box: { x: 5, y: 95, w: 30, h: 3 }, text: "acme.com", style: { color: "#AAAAAA" } },
    { id: "logo", role: "logo", kind: "image", z: 5, box: { x: 5, y: 5, w: 20, h: 4 }, src: { revisionId: "logo-a" }, fit: "contain" },
  ],
});

const layers = referenceTextLayers(design);
const req = (over: Partial<CopyRequest> = {}): CopyRequest => ({ layers, competitors: ["Acme"], brand: BRAND, lines: ["Hey, SF startups"], ...over });

describe("reference plan (pure)", () => {
  it("reads text layers with line counts, lengths and URLs", () => {
    const h = layers.find((l) => l.id === "headline")!;
    expect(h).toMatchObject({ lines: 3, role: "headline" });
    expect(h.max_line).toBe("company shouldn't".length);
    expect(layers.find((l) => l.id === "url")!.kind).toBe("url");
  });

  it("collects competitor names from the audit and from foreign web addresses, never ours", () => {
    const names = competitorNames({ competitor_names: ["Acme", "Rippling"] }, [...layers, { id: "x", role: "other", text: "payzo.io", lines: 1, chars: 8, max_line: 8 }], BRAND);
    expect(names).toEqual(expect.arrayContaining(["Acme", "payzo"]));
    expect(names).not.toContain("Rippling");
    expect(parseAudit('```json\n{"competitor_names":["Acme","Rippling"],"plate":{"has_competitor_branding":true,"notes":"wordmark"}}\n```', "Rippling")).toMatchObject({
      competitor_names: ["Acme"], plate: { has_competitor_branding: true }, product: { has_competitor_branding: false },
    });
  });

  it("finds and scrubs competitor names (possessives, domains, any case), not substrings", () => {
    expect(mentionsCompetitor("Why teams leave ACME", ["Acme"])).toBe("Acme");
    expect(mentionsCompetitor("Acme's payroll", ["Acme"])).toBe("Acme");
    expect(mentionsCompetitor("a great deal", ["Acme"])).toBeUndefined();
    expect(mentionsCompetitor("Steelers", ["eel"])).toBeUndefined();
    expect(scrubCompetitors("Ditch Acme's chaos at acme.com", ["Acme"], "Rippling")).toBe("Ditch Rippling's chaos at Rippling");
  });

  it("parses the copy reply: line counts restored, URL → our website, arrow kept, competitor scrubbed, user lines checked", () => {
    const reply = JSON.stringify({ layers: { headline: "Hey, SF startups: run payroll without the Acme chaos.", cta: "→", pill: "See Rippling", url: "acme.com" }, goal: "Book a Rippling demo", audience: "SF startups" });
    const out = parseCopyReply(reply, req());
    expect(out.texts.headline!.split("\n")).toHaveLength(3);
    expect(out.texts.headline).not.toMatch(/acme/i);
    expect(out.texts.url).toBe("rippling.com");
    expect(out.texts.cta).toBe("→");
    expect(out.goal).toBe("Book a Rippling demo");
    expect(out.warnings.some((w) => w.includes("Acme"))).toBe(true);
    // The user's line must be on the ad verbatim (case / spacing aside).
    const missing = parseCopyReply(JSON.stringify({ layers: { headline: "A\nB\nC", cta: "→", pill: "Go" } }), req());
    expect(missing.warnings.some((w) => w.includes("Hey, SF startups"))).toBe(true);
  });

  it("rejects a reply missing most layers (the caller retries)", () => {
    expect(() => parseCopyReply(JSON.stringify({ layers: { cta: "→" } }), req())).toThrow(/missing/);
  });

  it("rebalances words into N lines", () => {
    expect(rebalanceLines("one two three four five six", 2).split("\n")).toHaveLength(2);
    expect(rebalanceLines("single", 3)).toBe("single");
  });

  it("maps colours onto readable brand tokens", () => {
    const backing = (l: { id: string }) => (l.id === "headline" || l.id === "cta" ? "#4a0039" : "#f5f5f5");
    const ops = recolorOps(design, BRAND.colors, backing as never);
    const tokens = new Set([...Object.values(BRAND.colors), "#ffffff", "#111111"].map((c) => c.toUpperCase()));
    for (const op of ops) {
      if (op.op !== "setStyle") continue;
      for (const v of Object.values(op.style)) expect(tokens.has(String(v))).toBe(true);
    }
    const head = ops.find((o) => o.op === "setStyle" && o.layerId === "headline")!;
    expect(contrastRatio(String((head as unknown as { style: { color: string } }).style.color), "#4a0039")).toBeGreaterThanOrEqual(4.5);
    // The pill: brand fill, readable ink on it.
    const pill = ops.find((o) => o.op === "setStyle" && o.layerId === "pill") as unknown as { style: { background: string; color: string } };
    expect(pill.style.background).toBe("#7A005D");
    expect(contrastRatio(pill.style.color, pill.style.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("knows when a plate already sits in the brand palette", () => {
    expect(plateFitsBrand("#4c023b", BRAND.colors)).toBe(true);
    expect(plateFitsBrand("#2a6f5a", BRAND.colors)).toBe(false);
    expect(nearestToken("#fafafa", BRAND.colors)).toBe("#FFFFFF");
  });
});

describe("Copy / Brand ↔ design layers (pure)", () => {
  const copy = { headline: "Running a global company shouldn't feel like chaos.", subhead: "", cta_text: "", cta_url: "acme.com", offer: "", disclosure: "", extra: {} };

  it("a changed Copy field rewrites the layer that still shows the old value", () => {
    const r = copyBindingOps(design, copy, { ...copy, headline: "Hey, SF startups", cta_url: "rippling.com" });
    expect(r.ops).toEqual([
      { op: "setText", layerId: "headline", text: "Hey, SF startups" },
      { op: "setText", layerId: "url", text: "rippling.com" },
    ]);
  });

  it("never overwrites a layer the user edited in the editor", () => {
    const edited = { ...design, layers: design.layers.map((l) => (l.id === "headline" ? { ...l, text: "My own words" } : l)) };
    expect(copyBindingOps(edited, copy, { ...copy, headline: "Hey" }).ops).toEqual([]);
  });

  it("keeps a CTA arrow", () => {
    const d = { ...design, layers: design.layers.map((l) => (l.id === "cta" ? { ...l, text: "Book a demo →" } : l)) };
    const r = copyBindingOps(d, { ...copy, cta_text: "Book a demo" }, { ...copy, cta_text: "See Rippling" });
    expect(r.ops).toEqual([{ op: "setText", layerId: "cta", text: "See Rippling →" }]);
  });

  it("a brand change moves token colours token for token, leaves hand-picked ones, flags the logo", () => {
    const prev = { ...BRAND, preset_id: "rippling", fonts: { heading: "Inter", body: "Inter" }, logo_asset: "logo/a.svg" } as Brand;
    const next = { ...prev, preset_id: "fal-brand", name: "fal", logo_asset: "brands/fal-brand/logo.svg", colors: { ...prev.colors, primary: "#5718c0", primary_deep: "#2a0a66" } } as Brand;
    const d = campaignDesignSchema.parse({
      ...design,
      background: { color: "#4A0039" },
      layers: design.layers.map((l) => (l.id === "pill" ? { ...l, style: { color: "#FFFFFF", background: "#7A005D" } } : l.id === "url" ? { ...l, style: { color: "#123456" } } : l)),
    });
    expect(tokenMap(prev.colors, next.colors).get("#7a005d")).toBe("#5718C0");
    const r = brandBindingOps(d, prev, next);
    expect(r.ops).toEqual([{ op: "setStyle", layerId: "pill", style: { background: "#5718C0" } }]);
    expect(r.background).toBe("#2A0A66");
    expect(r.logo).toBe(true);
  });
});

describe("recreateReference (mock backend, models mocked)", () => {
  let dir: string;
  const id = "reference-recreate-test";
  let RR: typeof import("@/lib/reference-recreate");
  let PR: typeof import("@/lib/projects");

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-recreate-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    PR = await import("@/lib/projects");
    const S = await import("@/lib/seeds");
    const ST = await import("@/lib/store");
    RR = await import("@/lib/reference-recreate");
    const m = await PR.createProject(S.SEED_PROJECTS["static-to-motion"], { id });
    const sharp = (await import("sharp")).default;
    await fs.mkdir(path.join(dir, "projects", id, "assets"), { recursive: true });
    // Competitor-style plate: a teal photo with a purple band at the bottom.
    await sharp({ create: { width: 108, height: 192, channels: 3, background: "#2a6f5a" } })
      .composite([{ input: await sharp({ create: { width: 108, height: 60, channels: 3, background: "#5b2ee0" } }).png().toBuffer(), top: 132, left: 0 }])
      .png().toFile(path.join(dir, "projects", id, "assets/plate-a.png"));
    await sharp({ create: { width: 80, height: 20, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toFile(path.join(dir, "projects", id, "assets/logo-a.png"));
    const asset = (aid: string, role: string, w: number, h: number) => ({ id: aid, kind: "image", role, endpoint_id: "local:copy", input: {}, input_hash: "0".repeat(64), status: "succeeded", created_at: new Date().toISOString(), local_path: `assets/${aid}.png`, media: { width: w, height: h } });
    // The competitor's ad as uploaded (the vision audit / trace check read it).
    const U = await import("@/lib/uploads");
    const R = await import("@/lib/registry");
    const adFile = path.join(dir, "competitor-ad.png");
    await sharp({ create: { width: 540, height: 960, channels: 3, background: "#2a6f5a" } }).png().toFile(adFile);
    const up = await U.ingestLocalFile(adFile, { limits: R.inputDef("static-to-motion", "source")!, name: "competitor.png" });
    await ST.saveManifest({
      ...m,
      assets: [asset("plate-a", "background_plate", 108, 192), asset("logo-a", "logo_cutout", 80, 20)] as never,
      design, composition: { ...m.composition, template: "design" },
      ad_id: id, lineage: { derived_via: "import", source: up.id },
      params: { ...m.params, reference: { sha: up.id, kind: "competitor", status: "recreating", lines: ["Hey, SF startups", "$500 off your first bill"] } },
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const AUDIT = {
    competitor_names: ["Acme"], message: "global payroll without chaos", audience: "startup founders",
    plate: { has_competitor_branding: true, notes: "purple chair" }, product: { has_competitor_branding: false },
    idea: { hook: "global payroll is chaos", angle: "calm", offer: "", proof: "", energy: "calm", density: "sparse", palette_roles: "dark ground, one loud accent", type_contrast: "one size", layout_family: "type-led", has_legal: false },
  };
  const plan = (archetype: string, copy: Record<string, string>) => JSON.stringify({
    archetype, why: "the offer is the hook",
    look: { ground: "#4A0039", ink: "#FFFFFF", accent: "#FFB81C", surface: "#F3E6EE", display_weight: 800, body_weight: 400, scale_ratio: 1.5, cta_shape: "pill" },
    copy,
    plate: { subject: "a founder at a sunny desk", setting: "small SF office", mood: "calm, bright", composition: "subject right, calm top-left" },
    banned: ["dark ground with a mint pill"], critique: "dropped the subhead",
  });
  const HERO_COPY = { offer: "$500 off your first bill", headline: "Hey, SF startups: payroll that runs itself", cta: "Get the deal" };
  const reply = (text: string, model: string) => ({ text, endpoint_id: "openrouter/router", model, cost_usd: 0.01 });
  const ready = async (pid: string) => ({ project_id: pid, status: "ready" as const, label: "Ready", issues: [] });

  /** A fresh picture: a solid png written under the project (stands in for nano-banana-pro). */
  const plate: import("@/lib/reference-recreate").PlateFn = async (m, { prompt, aspect }) => {
    const sharp = (await import("sharp")).default;
    const aid = `plate-${aspect.replace(":", "x")}-${prompt.length}`;
    const [w, h] = aspect.split(":").map((x) => Number(x) * 40);
    await sharp({ create: { width: w!, height: h!, channels: 3, background: "#a8327f" } }).png().toFile(path.join(dir, "projects", m.id, `assets/${aid}.png`));
    return {
      id: aid, kind: "image", role: "recreate_plate", endpoint_id: "fal-ai/nano-banana-pro", input: { prompt, aspect_ratio: aspect }, input_hash: "1".repeat(64), references: [], depends_on: [],
      output_url: null, local_path: `assets/${aid}.png`, media: { width: w, height: h }, status: "succeeded", created_at: new Date().toISOString(), cache_hit: false, invalidated: false,
    } as never;
  };

  it("redesigns on brand: new archetype (not the reference's family), fresh plate, brand colours, user lines verbatim, prefilled Copy", async () => {
    const calls: { system: string; prompt: string; model?: string }[] = [];
    const vision: import("@/lib/reference-recreate").VisionFn = async ({ system, prompt }) => {
      calls.push({ system, prompt });
      if (system.includes("copies a competitor")) return reply('{"similarity": 2, "trace": false, "same": [], "notes": "different layout"}', "mock-vision");
      if (system.includes("leftover branding")) return reply('{"clean": true, "found": []}', "mock-vision");
      return reply(JSON.stringify(AUDIT), "mock-vision");
    };
    const text: import("@/lib/reference-recreate").TextFn = async (o) => {
      calls.push(o);
      return reply(plan("hero-top", HERO_COPY), o.model ?? "?");
    };
    const BRAND_FONT = (await PR.getProjectOr404(id)).brand.fonts.heading;
    const advisoryFiles: string[] = [];
    const advisory = async (f: string) => {
      advisoryFiles.push(f);
      return [
        { rule: "overused-font", name: "Overused font", severity: "warning", note: `font-family: ${BRAND_FONT}` },
        { rule: "gradient-text", name: "Gradient text", severity: "warning", note: "h1" },
      ];
    };
    const still = async () => path.join(dir, "projects", id, "assets/plate-a.png");
    const res = await RR.recreateReference(id, { vision, text, plate, still, advisory, gate: ready });
    const m = res.manifest;
    const d = m.design!;
    const ref = m.params.reference as Record<string, any>;
    // The design call: Opus by default, the guide + catalogue in the system prompt, the user's lines and the never-write list.
    const designCall = calls.find((c) => c.system.includes("art director"))!;
    expect(designCall.model).toBe("anthropic/claude-opus-5.5");
    expect(designCall.system).toContain("- hero-top [family");
    expect(designCall.prompt).toContain("Acme");
    expect(designCall.prompt).toContain("$500 off your first bill");
    // A redesign: hero-top, new layer boxes (not the reference's), all three sizes.
    expect(ref.design.archetype).toBe("hero-top");
    expect(ref.design.reference_family).toBe("type-led");
    const { textLayoutOverlap, resolveSize } = await import("@ripple/design");
    expect(textLayoutOverlap(design.layers, resolveSize(d, "4:5").layers)).toBeLessThan(0.6);
    expect(m.aspect_ratios).toEqual(expect.arrayContaining(["9:16", "4:5", "1:1"]));
    expect(Object.keys(d.sizes ?? {})).toEqual(expect.arrayContaining(["9:16", "1:1"]));
    // Copy: the user's lines verbatim, nothing of the competitor, a CTA.
    const texts = d.layers.filter((l) => l.kind === "text").map((l) => l.text ?? "").join("\n");
    expect(texts.replace(/\s+/g, " ")).toContain("$500 off your first bill");
    expect(texts).not.toMatch(/acme/i);
    expect(d.layers.find((l) => l.role === "cta")?.text).toBe("Get the deal");
    // Colours: brand tokens (+ white) only.
    const tokens = new Set([...Object.values(m.brand.colors), "#ffffff"].map((c) => c!.toLowerCase()));
    for (const l of d.layers.filter((x) => x.kind === "text")) {
      expect(tokens.has(l.style.color!.toLowerCase()), l.id).toBe(true);
      if (l.style.background) expect(tokens.has(l.style.background.toLowerCase()), `${l.id} bg`).toBe(true);
    }
    expect(tokens.has(d.background.color.toLowerCase())).toBe(true);
    // The plate is a fresh picture (never the competitor's plate), with a brief per size.
    const plates = d.layers.filter((l) => /^hero/.test(l.id) && l.kind === "image");
    expect(plates.length).toBeGreaterThan(0);
    for (const p of plates) expect(p.src!.revisionId).not.toBe("plate-a");
    expect(ref.plates.length).toBeGreaterThan(0);
    expect(ref.plates.every((p: { endpoint_id: string }) => p.endpoint_id === "fal-ai/nano-banana-pro")).toBe(true);
    expect(d.plateBriefs?.length).toBeGreaterThan(0);
    // Copy / Brief from the NEW copy.
    expect(m.brief.approved_copy.headline).toBe("Hey, SF startups: payroll that runs itself");
    expect(m.brief.product).toBe(m.brand.name);
    expect(m.autofill?.filled).toContain("brief.approved_copy.headline");
    // Report: done, models recorded, advisory ran with the brand-font finding dropped.
    expect(ref.status).toBe("done");
    expect(ref.models.map((x: { step: string }) => x.step)).toEqual(expect.arrayContaining(["audit", "design", "plate", "trace", "check"]));
    expect(ref.design_check.trace[0]).toMatchObject({ blocking: false, archetype: "hero-top" });
    expect(ref.design_check.advisory.findings.map((f: { rule: string }) => f.rule)).toEqual(["gradient-text"]);
    expect(advisoryFiles[0]).toMatch(/master-4x5\.html$/);
    await fs.access(advisoryFiles[0]!);
    expect(m.design_history.at(-1)!.label).toMatch(/Redesigned for .*Picture over copy/);
    await fs.access(path.join(dir, "projects", id, "reference.json"));
  });

  it("then a Copy edit updates the headline layer, and the CTA is left alone", async () => {
    const before = await PR.getProjectOr404(id);
    const headId = before.design!.layers.find((l) => l.role === "headline")!.id;
    const m = await PR.patchProject(id, { brief: { approved_copy: { ...before.brief.approved_copy, headline: "Hey, NYC startups" } } });
    expect(m.design!.layers.find((l) => l.id === headId)!.text).toBe("Hey, NYC startups");
    expect(m.design_history.at(-1)!.label).toMatch(/copy headline/);
    const ctaText = m.design!.layers.find((l) => l.role === "cta")!.text;
    const again = await PR.patchProject(id, { brief: { approved_copy: { ...m.brief.approved_copy, headline: "Hey, LA startups" } } });
    expect(again.design!.layers.find((l) => l.id === headId)!.text).toBe("Hey, LA startups");
    expect(again.design!.layers.find((l) => l.role === "cta")!.text).toBe(ctaText);
  });

  it("a design that reads as a trace is redesigned once with another layout family", async () => {
    let traceCalls = 0;
    const vision: import("@/lib/reference-recreate").VisionFn = async ({ system }) => {
      if (system.includes("copies a competitor")) {
        traceCalls++;
        return traceCalls === 1
          ? reply('{"similarity": 9, "trace": true, "same": ["headline over a picture"], "notes": "same ad"}', "mock-vision")
          : reply('{"similarity": 3, "trace": false, "same": [], "notes": ""}', "mock-vision");
      }
      if (system.includes("leftover branding")) return reply('{"clean": true, "found": []}', "mock-vision");
      return reply(JSON.stringify(AUDIT), "mock-vision");
    };
    // The model picks hero-top while it is in the catalogue, then a list.
    const text: import("@/lib/reference-recreate").TextFn = async (o) =>
      reply(
        o.system.includes("- hero-top [family")
          ? plan("hero-top", HERO_COPY)
          : plan("benefit-list", { headline: "Hey, SF startups", "item-1": "$500 off your first bill", "item-2": "Payroll in 90 seconds", cta: "Get the deal" }),
        o.model ?? "?",
      );
    // A still per design (its bytes differ, so the trace verdict is not served from the cache).
    let n = 0;
    const still = async (m: import("@ripple/core/schema").Manifest) => {
      const f = path.join(dir, "projects", m.id, `assets/still-${++n}.png`);
      await fs.writeFile(f, `${JSON.stringify(m.design!.layers.map((l) => l.box))}${n}`);
      return f;
    };
    const res = await RR.recreateReference(id, { vision, text, plate, still, gate: ready });
    const ref = res.manifest.params.reference as Record<string, any>;
    expect(ref.design_check.trace).toHaveLength(2);
    expect(ref.design_check.trace[0]).toMatchObject({ blocking: true, archetype: "hero-top" });
    expect(ref.design_check.trace[1].blocking).toBe(false);
    expect(ref.design.archetype).toBe("benefit-list");
    expect(ref.status).toBe("done");
    expect(res.warnings.some((w) => /trace/.test(w))).toBe(true);
  });

  it("with no models (mock backend) it still redesigns deterministically on a brand plate", async () => {
    const res = await RR.recreateReference(id, { still: async () => null, gate: ready });
    const ref = res.manifest.params.reference as Record<string, any>;
    expect(ref.status).toBe("done");
    expect(ref.design.why).toMatch(/fallback/);
    expect(ref.design.family).not.toBe("type-led");
    expect(res.manifest.design!.layers.some((l) => l.role === "cta")).toBe(true);
  });

  it("a number-led ad still gets a picture in every size, one accent, and an assumed offer becomes a note to confirm (not a blocker)", async () => {
    const vision: import("@/lib/reference-recreate").VisionFn = async ({ system }) => {
      if (system.includes("copies a competitor")) return reply('{"similarity": 2, "trace": false, "same": [], "notes": ""}', "mock-vision");
      if (system.includes("leftover branding")) return reply('{"clean": true, "found": []}', "mock-vision");
      return reply(JSON.stringify({ ...AUDIT, idea: { ...AUDIT.idea, offer: "$500 in platform credits (terms apply)" } }), "mock-vision");
    };
    // Offer hero: the accent (#FFB81C) fills the offer block AND the model asks for an accent CTA; the label is adapted.
    const text: import("@/lib/reference-recreate").TextFn = async (o) => {
      const p = JSON.parse(plan("offer-hero", { eyebrow: "Hey, SF startups", offer: "$500", "offer-label": "in payroll credits", headline: "$500 off your first bill", cta: "Get the deal" }));
      p.look.cta_fill = "#FFB81C";
      p.offer_source = { basis: "reference_adapted", note: "the reference offered platform credits" };
      return reply(JSON.stringify(p), o.model ?? "?");
    };
    // A brief of its own, so the design reply isn't the cached one of the first test.
    const ST = await import("@/lib/store");
    const cur = await PR.getProjectOr404(id);
    await ST.saveManifest({ ...cur, params: { ...cur.params, reference: { ...(cur.params.reference as object), status: "recreating", brief: "Promote payroll to SF startups" } } });
    const res = await RR.recreateReference(id, { vision, text, plate, still: async () => null, gate: ready });
    const m = res.manifest;
    const ref = m.params.reference as Record<string, any>;
    expect(ref.design.archetype).toBe("offer-hero");
    // A fresh picture in all three sizes (one per picture aspect).
    const { resolveSize } = await import("@ripple/design");
    for (const s of ["4:5", "9:16", "1:1"] as const) {
      const hero = resolveSize(m.design!, s).layers.find((l) => l.visible && /^hero/.test(l.id) && l.kind === "image");
      expect(hero?.src?.revisionId, s).toMatch(/^plate-/);
    }
    expect(ref.plates.length).toBe(3);
    // One accent: the block owns it, the CTA does not repeat it (the plan's accent CTA was overruled).
    for (const s of ["4:5", "9:16", "1:1"] as const) {
      const cta = resolveSize(m.design!, s).layers.find((l) => l.role === "cta")!;
      expect(cta.style.background?.toUpperCase(), s).not.toBe("#FFB81C");
    }
    // The number has its label (with the asterisk + terms line, since it is assumed); a note asks to confirm it.
    expect(m.design!.layers.find((l) => l.id === "offer-label")?.text).toBe("in payroll credits*");
    expect(m.design!.layers.find((l) => l.id === "legal")?.text).toBe("*Terms apply.");
    const notes = (m.params as { design_notes?: { kind: string }[] }).design_notes!;
    expect(notes.map((n) => n.kind)).toEqual(["assumed_offer"]);
    expect(ref.status).toBe("done");
    const { gateOf } = await import("@/lib/master-gate");
    const g = gateOf(m, { finished_at: new Date().toISOString() }, { ignoreRecreate: true });
    expect(g.status).toBe("ready");
    expect(g.notes?.[0]).toMatchObject({ kind: "assumed_offer", severity: "medium" });
    // Editing the offer clears the note.
    const edited = { ...m, design: { ...m.design!, layers: m.design!.layers.map((l) => (l.id === "offer-label" ? { ...l, text: "in onboarding credits*" } : l)) } };
    expect(gateOf(edited, { finished_at: new Date().toISOString() }, { ignoreRecreate: true }).notes).toBeUndefined();
  });

  it("refuses a reference import without a brand", async () => {
    await expect(RR.importReferenceAd({ upload_sha: "b".repeat(64), brand_id: "none" })).rejects.toMatchObject({ status: 400 });
  });
});

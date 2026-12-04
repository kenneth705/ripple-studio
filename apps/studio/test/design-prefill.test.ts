import { execFileSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { importFigmaSvg } from "@ripple/design";
import { AdUnderstanding } from "@ripple/core/ad-understanding";
import { NO_BRAND } from "@ripple/core/brand";
import { autofilledPaths, brandProposal, copyProposal, frameCopy, mergeAutofill, productFromUrl, understandingProposal } from "@/lib/design-prefill";

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}

const FIXTURES = path.resolve(__dirname, "../../../packages/design/test/fixtures");
const svg = (f: string) => readFileSync(path.join(FIXTURES, f), "utf8");
const stream = (b: Uint8Array) => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(b), c.close()) });

const UNDERSTANDING = AdUnderstanding.parse({
  message: "Developers can generate 4K frames in under a second through one API; start building on fal.",
  product: { name: "fal", category: "generative media API", what_it_is: "One API for 600+ image, video and audio models" },
  offer: "",
  claims: ["One API for 600+ image, video and audio models", "Pay per output, scale to zero"],
  proof_points: ["4K", "<1s", "600+ models"],
  audience: "Developers and AI product teams building generative media features",
  tone: "Confident, technical, fast",
  visual_world: { settings: [], props: [], people: "", colors: [], style: "dark neon tech" },
  must_keep: { headline: "", cta: "", other: [] },
  broll_direction: "",
  avoid: [],
});

describe("frameCopy (Figma text layer roles)", () => {
  const design = importFigmaSvg(svg("fal-api-launch-4x5.svg")).design;
  const c = frameCopy(design);

  it("reads headline, subhead (with its highlighted run), CTA and URL", () => {
    expect(c.headline).toBe("Generate 4K frames in under a second.");
    expect(c.subhead).toBe("One API for 600+ image, video and audio models. Pay per output, scale to zero.");
    expect(c.cta_text).toBe("Start building");
    expect(c.cta_url).toBe("fal.ai/models");
    expect(c.proof).toEqual(expect.arrayContaining(["4K", "<1s"]));
    expect(c.labels).toContain("NOW ON FAL");
  });

  it("proposes copy fields and a product name from the URL", () => {
    const p = copyProposal(c);
    expect(p["brief.approved_copy.headline"]).toBe(c.headline);
    expect(p["brief.approved_copy.cta_url"]).toBe("fal.ai/models");
    expect(p["brief.product"]).toBe("fal");
    expect(productFromUrl("https://www.rippling.com/x")).toBe("rippling");
  });

  it("brand colours and font come from the frame, for No brand projects only", () => {
    const p = brandProposal({ brand: NO_BRAND, design, palette: null, copy: c });
    const colors = p["brand.colors"] as Record<string, string>;
    expect(colors.background).toBe("#09080d");
    expect(colors.text).toBe("#ffffff");
    expect(colors.primary).toBe("#a78bfa");
    expect(p["brand.fonts"]).toEqual({ heading: "Inter", body: "Inter" });
    expect(p["brand.website"]).toBe("fal.ai");
    expect(brandProposal({ brand: { ...NO_BRAND, preset_id: "acme" }, design, palette: null, copy: c })).toEqual({});
  });
});

describe("mergeAutofill: never overwrites what the user typed", () => {
  const base = {
    brief: { product: "fal-api-launch-4x5", audience: "General audience", goal: "Get viewers to act on the call to action", approved_copy: { headline: "x", cta_text: "Learn more", extra: {} }, claims: [], references: [] },
    brand: NO_BRAND,
  };

  it("first pass fills untouched fields and records them; tags follow the values", () => {
    const r = mergeAutofill(base, { "brief.product": "fal", "brief.approved_copy.headline": "Hello" }, { source: "figma", baseline: base });
    expect(r.brief.product).toBe("fal");
    expect(r.brief.approved_copy.headline).toBe("Hello");
    expect(r.autofill.filled).toEqual(["brief.approved_copy.headline", "brief.product"]);
    const m = { ...r, autofill: r.autofill };
    expect([...autofilledPaths(m)].sort()).toEqual(["brief.approved_copy.headline", "brief.product"]);
    // The user edits the product: the tag goes and a later pass leaves it alone.
    const edited = { ...m, brief: { ...m.brief, product: "fal.ai platform" } };
    expect(autofilledPaths(edited).has("brief.product")).toBe(false);
    const second = mergeAutofill(edited, { "brief.product": "fal (generative media API)", "brief.audience": "Developers" }, { source: "figma" });
    expect(second.brief.product).toBe("fal.ai platform");
    expect(second.brief.audience).toBe("Developers");
  });

  it("a field changed before the first pass (vs the baseline) is kept", () => {
    const typed = { ...base, brief: { ...base.brief, audience: "CTOs" } };
    const r = mergeAutofill(typed, { "brief.audience": "Developers" }, { source: "figma", baseline: base });
    expect(r.brief.audience).toBe("CTOs");
  });

  it("understanding proposal: product, audience, goal, claims + proof points", () => {
    const p = understandingProposal(UNDERSTANDING, frameCopy(importFigmaSvg(svg("fal-api-launch-4x5.svg")).design), "figma");
    expect(p["brief.product"]).toBe("fal (generative media API)");
    expect(p["brief.audience"]).toMatch(/Developers/);
    expect(p["brief.goal"]).toMatch(/4K frames/);
    const claims = p["brief.claims"] as { text: string; approved: boolean }[];
    expect(claims.map((x) => x.text)).toEqual(expect.arrayContaining(["4K", "<1s", "Pay per output, scale to zero"]));
    expect(claims.every((x) => x.approved)).toBe(true);
  });
});

describe.skipIf(!hasFfmpeg)("Figma import prefill (mock LLM)", () => {
  let dir: string;
  let D: typeof import("@/lib/design-import");

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-prefill-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    D = await import("@/lib/design-import");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("fills Copy at import, Brief from the understanding, and keeps a field the user typed meanwhile", async () => {
    const up = await D.ingestSvg(stream(new Uint8Array(readFileSync(path.join(FIXTURES, "fal-api-launch-4x5.svg")))), { name: "fal-api-launch-4x5.svg" });
    const { manifest: m } = await D.importSvgProject({ upload_sha: up.id, skipEnrichment: true });
    expect(m.aspect_ratios).toEqual(["9:16", "4:5", "1:1"]);
    expect(m.brief.approved_copy.headline).toBe("Generate 4K frames in under a second.");
    expect(m.brief.approved_copy.cta_url).toBe("fal.ai/models");
    expect(m.brand.colors.background).toBe("#09080d");
    expect(m.autofill).toMatchObject({ source: "figma", status: "pending" });
    expect(m.autofill!.filled).toContain("brief.approved_copy.subhead");

    // The user types an audience while the model reads the frame.
    const { saveManifest, loadManifest } = await import("@/lib/store");
    await saveManifest({ ...m, brief: { ...m.brief, audience: "Platform engineers" } });
    const understand = vi.fn(async () => ({ understanding: UNDERSTANDING, model: "test" }));
    const out = await D.enrichFromUnderstanding(m.id, "figma", { understand });
    expect(understand).toHaveBeenCalledTimes(1);
    expect(out!.brief.product).toBe("fal (generative media API)");
    expect(out!.brief.goal).toMatch(/4K frames/);
    expect(out!.brief.audience).toBe("Platform engineers");
    expect(out!.brief.claims.length).toBeGreaterThan(2);
    expect(out!.brand.name).toBe("fal");
    expect(out!.autofill).toMatchObject({ status: "done", model: "test" });
    const again = await loadManifest(m.id);
    expect(again!.autofill!.filled).not.toContain("brief.audience");
  });

  it("Add the other sizes: an older single-size design project gets 9:16, 4:5 and 1:1", async () => {
    const up = await D.ingestSvg(stream(new Uint8Array(readFileSync(path.join(FIXTURES, "fal-launch-square.svg")))), { name: "square.svg" });
    const { manifest: m } = await D.importSvgProject({ upload_sha: up.id, skipEnrichment: true });
    const { saveManifest } = await import("@/lib/store");
    await saveManifest({ ...m, aspect_ratios: ["1:1"] });
    const { addAllSizes } = await import("@/lib/design-edit");
    const s = await addAllSizes(m.id);
    expect(s.manifest.aspect_ratios).toEqual(["9:16", "4:5", "1:1"]);
    expect(s.manifest.design).toEqual(m.design);
  });
});

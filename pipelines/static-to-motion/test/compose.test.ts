import path from "node:path";
import { describe, expect, it } from "vitest";
import { Manifest, type Asset } from "@ripple/core";
import { brandPalette, parseAnalysis, similarity, extractJson } from "../src/analysis";
import { composeVariables, copyCheck, readTemplate } from "../src/compose";
import { makeManifest } from "../src/fixtures";
import { STANDIN_TEMPLATE_DIR } from "../src/pipeline";
import { samInstances, toPixelRect, unionRect } from "../src/image";

const LLM_JSON = {
  aspect: "4:5",
  background: { description: "white to orange/magenta gradient", colors: ["#FFFFFF", "#F7B55C", "#8C005E"] },
  text_blocks: [
    { text: "Hey there! 👋", role: "headline", box_2d: [30, 50, 80, 450], color: "#6A004F" },
    { text: "We’ll send you a FREE pair of Earbuds after your first Rippling demo — a thank-you for your time.", role: "subhead", box_2d: [100, 50, 280, 600] },
  ],
  products: [{ name: "Earbuds", segment_prompt: "earbud", box_2d: [600, 550, 950, 950] }],
  logo: { text: "RIPPLING", box_2d: [920, 50, 960, 400] },
  palette: ["#000000", "#6A004F", "#FFFFFF", "#F7B55C"],
};

export function sampleAnalysis() {
  return parseAnalysis({ output: "Sure:\n```json\n" + JSON.stringify(LLM_JSON) + "\n```" });
}

function asset(role: string, id: string, kind: Asset["kind"] = "image"): Asset {
  return {
    id, kind, role, endpoint_id: "x", input: {}, input_hash: "0".repeat(64), references: [], depends_on: [], output_url: `https://fal.test/${id}.png`,
    local_path: `assets/gen/${id}.png`, latency_ms: 0, status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
  };
}

describe("analysis parsing", () => {
  it("converts Gemini box_2d [ymin,xmin,ymax,xmax] to bbox [x0,y0,x1,y1] and orders the palette chromatic-first", () => {
    const a = sampleAnalysis();
    expect(a.text_blocks[0]!.bbox).toEqual([50, 30, 450, 80]);
    expect(a.products[0]!.bbox).toEqual([550, 600, 950, 950]);
    expect(a.products[0]!.segment_prompt).toBe("earbud");
    expect(a.palette.slice(0, 3)).toEqual(["#6a004f", "#f7b55c", "#8c005e"]);
    expect(brandPalette({ palette: ["#ffffff", "#ff0000"], background: { description: "", colors: [] } })[0]).toBe("#ff0000");
  });
  it("rejects replies without text or JSON; accepts an ad without a product (lifestyle photo)", () => {
    expect(() => parseAnalysis({ output: "no json here" })).toThrow();
    expect(() => parseAnalysis({ output: JSON.stringify({ ...LLM_JSON, text_blocks: [] }) })).toThrow();
    expect(parseAnalysis({ output: JSON.stringify({ ...LLM_JSON, products: [] }) }).products).toEqual([]);
    expect(extractJson('x {"a":1} y')).toEqual({ a: 1 });
  });
  it("scores copy similarity", () => {
    expect(similarity("We’ll send", "We'll send")).toBe(1);
    expect(similarity("abc", "xyz")).toBe(0);
  });
});

describe("SAM helpers", () => {
  it("keeps confident instances and unions their boxes", () => {
    const inst = samInstances({ masks: [{ url: "a" }, { url: "b" }, { url: "c" }], boxes: [[0.65, 0.76, 0.16, 0.24], [0.8, 0.76, 0.18, 0.24], [0.1, 0.1, 0.1, 0.1]], scores: [0.96, 0.95, 0.2] });
    expect(inst.map((i) => i.url)).toEqual(["a", "b"]);
    const r = unionRect(inst.map((i) => i.box!), 1000, 1000);
    expect(r.left).toBe(570);
    expect(r.left + r.width).toBe(890);
    expect(toPixelRect([100, 100, 200, 300], 1000, 500)).toEqual({ left: 100, top: 50, width: 100, height: 100 });
  });
});

describe("compose mapping (analysis + assets → template variables)", () => {
  it("binds media by template source hints, copy from the approved brief, derived values per aspect", async () => {
    const spec = await readTemplate(STANDIN_TEMPLATE_DIR);
    let m = makeManifest({ ad: "product-offer", treatment: "product", aspects: ["9:16", "4:5"] });
    m = Manifest.parse({
      ...m,
      analysis: { layers: sampleAnalysis() },
      assets: [asset("product_cutout", "product_cutout-x-aaaaaa"), asset("background_plate", "background_plate-x-bbbbbb"), asset("logo_cutout", "logo_cutout-x-cccccc"),
        { ...asset("background_plate", "background_plate-x-old000"), status: "superseded" }],
    });
    const r = composeVariables(m, spec, m.aspect_ratios);
    expect(r.missing).toEqual([]);
    expect(r.bindings).toEqual({ logo_src: "logo_cutout-x-cccccc", background_src: "background_plate-x-bbbbbb", product_src: "product_cutout-x-aaaaaa" });
    expect(r.variables.headline).toBe("Hey there! 👋");
    expect(r.variables.signoff).toBe("The team @Rippling");
    expect(r.variables.treatment).toBe("product");
    expect(r.variables.palette_1).toBe("#6a004f");
    expect(r.variables.brand_primary).toBe(m.brand.colors.primary);
    // derived: headline colour from the analysis, copy scale smaller on the shorter canvas
    expect(r.aspect_overrides["9:16"]!.headline_color).toBe("#6a004f");
    const long = composeVariables({ ...m, brief: { ...m.brief, approved_copy: { ...m.brief.approved_copy, body: "x".repeat(400) } } }, spec, m.aspect_ratios);
    expect(Number(long.aspect_overrides["4:5"]!.copy_scale)).toBeLessThan(Number(long.aspect_overrides["9:16"]!.copy_scale));
    expect(Number(long.aspect_overrides["9:16"]!.copy_scale)).toBeLessThan(1);
    // optional media without an asset are simply unbound
    expect(r.bindings.background_video_src).toBeUndefined();
    // every emitted variable is declared by the template (strict renders)
    const declared = new Set(spec.variables.map((v) => v.id));
    for (const k of [...Object.keys(r.variables), ...Object.keys(r.bindings), ...Object.keys(r.aspect_overrides["9:16"]!)]) expect(declared.has(k)).toBe(true);
  });

  it("reports a missing required binding", async () => {
    const spec = await readTemplate(STANDIN_TEMPLATE_DIR);
    const m = Manifest.parse({ ...makeManifest({ ad: "hr-gift-card", treatment: "subtle", aspects: ["9:16"] }), analysis: { layers: sampleAnalysis() } });
    expect(composeVariables(m, spec, ["9:16"]).missing).toEqual(expect.arrayContaining(["background_src", "product_src"]));
  });

  it("copy check finds the approved copy in the static", () => {
    const m = makeManifest({ ad: "product-offer", treatment: "subtle", aspects: ["4:5"] });
    const c = copyCheck(m, sampleAnalysis());
    expect(c.find((x) => x.field === "headline")!.similarity).toBe(1);
    expect(c.find((x) => x.field === "subhead")!.similarity).toBe(1);
  });

  it("stand-in template declares the same variables in all three roots", async () => {
    const fs = await import("node:fs/promises");
    const ids = await Promise.all(["index.html", "index-4x5.html", "index-1x1.html"].map(async (f) => {
      const html = await fs.readFile(path.join(STANDIN_TEMPLATE_DIR, f), "utf8");
      const raw = html.match(/data-composition-variables='([^']+)'/)![1]!.replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      return (JSON.parse(raw) as { id: string }[]).map((v) => v.id).join(",");
    }));
    expect(new Set(ids).size).toBe(1);
  });
});

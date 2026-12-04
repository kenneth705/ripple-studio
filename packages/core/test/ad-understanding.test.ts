import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { campaignDesignSchema } from "@ripple/design";
import { adFacts, fallbackUnderstanding, parseUnderstanding, understandingPrompt, understandingSummary } from "../src/ad-understanding";
import { understandAd } from "../src/node/ad-understanding";
import { makeManifest, mockTransport, tmpDir } from "./helpers";

const design = campaignDesignSchema.parse({
  format: "campaign-design-v1", mechanism: "Imported Figma frame", seed: 1, duration: 6,
  background: { color: "#000000" }, base: { width: 1080, height: 1350 },
  layers: [
    { id: "kicker", role: "other", kind: "text", z: 1, box: { x: 6, y: 4, w: 40, h: 4 }, text: "NOW ON FAL" },
    { id: "headline", role: "headline", kind: "text", z: 2, box: { x: 6, y: 10, w: 80, h: 14 }, text: "Generate 4K frames\nin under a second." },
    { id: "subhead", role: "subhead", kind: "text", z: 3, box: { x: 6, y: 30, w: 80, h: 8 }, text: "One API for 600+ image, video and audio models." },
    { id: "stat", role: "other", kind: "text", z: 4, box: { x: 6, y: 50, w: 20, h: 8 }, text: "<1s" },
    { id: "cta", role: "cta", kind: "text", z: 5, box: { x: 6, y: 90, w: 30, h: 6 }, text: "Start building" },
  ],
});
const parent = () =>
  makeManifest({
    id: "fal-ad",
    name: "fal-api-launch-4x5",
    workflow: "static-to-motion",
    params: { source_reference_id: "src", treatment: "subtle" },
    brief: {
      product: "fal-api-launch-4x5", audience: "General audience", goal: "Get viewers to act on the call to action",
      approved_copy: { headline: "fal-api-launch-4x5", cta_text: "Learn more" },
      references: [{ id: "src", url: "inputs/src.png", role: "source_static" }],
    },
    composition: { template: "design" },
    design,
  });

const reply = {
  message: "fal makes 4K image generation sub-second through one API.",
  product: { name: "fal", category: "generative media API", what_it_is: "One API for 600+ models" },
  offer: "",
  claims: ["4K frames in under a second"],
  proof_points: ["4K", "<1s", "600+"],
  audience: "developers",
  tone: "fast, technical",
  visual_world: { settings: ["dark developer desk"], props: ["laptop"], people: "a developer", colors: ["black", "purple"], style: "dark neon tech" },
  must_keep: { headline: "Generate 4K frames!!", cta: "Try it", other: ["fal.ai/models"] },
  broll_direction: "Show frames rendering instantly.",
  avoid: ["fake numbers"],
};

describe("ad facts + prompt", () => {
  it("reads text layers by role (design wins over a file-name brief) and drops placeholders", () => {
    const f = adFacts(parent());
    expect(f.copy.headline).toBe("Generate 4K frames in under a second.");
    expect(f.copy.cta_text).toBe("Start building");
    expect(f.product).toBeUndefined(); // "fal-api-launch-4x5" = the file name
    expect(f.audience).toBeUndefined();
    expect(f.goal).toBeUndefined();
    expect(f.text_layers.map((l) => l.role)).toEqual(["other", "headline", "subhead", "other", "cta"]);
    const p = understandingPrompt(f, ["the source ad as designed"]);
    expect(p).toContain('[other] "NOW ON FAL"');
    expect(p).toContain("image 1 = the source ad as designed");
  });

  it("parse enforces the verbatim headline / CTA and survives fenced replies; bad replies throw", () => {
    const f = adFacts(parent());
    const u = parseUnderstanding("Here you go:\n```json\n" + JSON.stringify(reply) + "\n```", f);
    expect(u.must_keep.headline).toBe("Generate 4K frames in under a second.");
    expect(u.must_keep.cta).toBe("Start building");
    expect(u.must_keep.other).toEqual(["fal.ai/models"]);
    expect(u.visual_world.style).toBe("dark neon tech");
    expect(() => parseUnderstanding("no json", f)).toThrow(/no JSON/);
    expect(() => parseUnderstanding(JSON.stringify({ tone: "x" }), f)).toThrow(/no message/);
    // Partially wrong shapes degrade to defaults instead of failing.
    expect(parseUnderstanding(JSON.stringify({ ...reply, claims: "not a list" }), f).claims).toEqual([]);
    expect(understandingSummary(u)).toContain("Product: fal (generative media API)");
  });

  it("fallback (mock backend) still carries the ad's own lines", () => {
    const u = fallbackUnderstanding(adFacts(parent()));
    expect(u.must_keep.headline).toBe("Generate 4K frames in under a second.");
    expect(u.proof_points).toContain("<1s");
  });
});

describe("understandAd (mocked fal)", () => {
  it("uploads the source image, calls the vision router with the model id, caches by content hash", async () => {
    const dataDir = await tmpDir();
    const m = parent();
    const inputs = path.join(dataDir, "projects", m.id, "inputs");
    await fs.mkdir(inputs, { recursive: true });
    await fs.writeFile(path.join(inputs, "src.png"), Buffer.from([137, 80, 78, 71, 1, 2, 3]));
    let n = 0;
    const t = mockTransport(() => (++n === 1 ? { output: "garbage" } : { output: JSON.stringify(reply), usage: { cost: 0.02 } }));
    const r = await understandAd(m, { dataDir, transport: t });
    expect(t.calls).toHaveLength(2); // one invalid reply, one retry with feedback
    expect(t.calls[0]!.endpoint).toBe("openrouter/router/vision");
    expect(t.calls[0]!.input.model).toBe("anthropic/claude-opus-5.5");
    expect((t.calls[0]!.input.image_urls as string[]).length).toBe(1);
    expect(String(t.calls[1]!.input.prompt)).toContain("previous reply was rejected");
    expect(r.cache_hit).toBe(false);
    expect(r.understanding.product.name).toBe("fal");
    expect(r.images[0]!.file).toBe("projects/fal-ad/inputs/src.png");

    const again = await understandAd(m, { dataDir, transport: t });
    expect(again.cache_hit).toBe(true);
    expect(t.calls).toHaveLength(2);
    // A copy edit is a different ad: new key, new call.
    const edited = { ...m, design: { ...design, layers: design.layers.map((l) => (l.id === "cta" ? { ...l, text: "Get an API key" } : l)) } };
    const r3 = await understandAd(edited, { dataDir, transport: t });
    expect(r3.key).not.toBe(r.key);
    expect(r3.understanding.must_keep.cta).toBe("Get an API key");
  });
});

import { describe, expect, it } from "vitest";
import { canonicalJson, inputHash } from "../src/hash";
import { invalidateAssets, changedDependencyKeys } from "../src/invalidate";
import { Manifest } from "../src/schema";

describe("canonicalJson / inputHash", () => {
  it("is key-order independent and drops undefined", () => {
    const a = { prompt: "x", image_size: { w: 1, h: 2 }, seed: 3, extra: undefined };
    const b = { seed: 3, image_size: { h: 2, w: 1 }, prompt: "x" };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"image_size":{"h":2,"w":1},"prompt":"x","seed":3}');
    expect(inputHash("fal-ai/x", a)).toBe(inputHash("fal-ai/x", b));
  });
  it("is stable across versions (golden value)", () => {
    expect(inputHash("fal-ai/x", { a: 1 })).toBe("d5f98c2984d131c5ffd612da2591491b004c72acc87ad6904a6c4d7940dbe83a");
    expect(inputHash("fal-ai/x", { a: 1 })).toBe(inputHash("fal-ai/x", JSON.parse('{"a":1}')));
  });
  it("changes with endpoint, values and array order", () => {
    expect(inputHash("fal-ai/x", { a: 1 })).not.toBe(inputHash("fal-ai/y", { a: 1 }));
    expect(inputHash("fal-ai/x", { a: [1, 2] })).not.toBe(inputHash("fal-ai/x", { a: [2, 1] }));
  });
  it("rejects non-finite numbers", () => {
    expect(() => canonicalJson({ a: NaN })).toThrow();
  });
});

describe("invalidateAssets", () => {
  const now = "2026-11-30T12:00:00Z";
  const asset = (id: string, depends_on: string[]) => ({
    id, kind: "video", role: "broll_clip", endpoint_id: "fal-ai/x", input: {}, input_hash: "0".repeat(64),
    status: "succeeded", created_at: now, depends_on,
  });
  const base = Manifest.parse({
    schema_version: 1, id: "p1", name: "t", workflow: "localized-broll", created_at: now, updated_at: now,
    brief: { product: "p", audience: "a", goal: "g", approved_copy: { headline: "h", cta_text: "c" } },
    brand: { name: "R", colors: { primary: "#000000", secondary: "#000000", accent: "#000000", background: "#000000", text: "#ffffff" }, fonts: { heading: "Inter", body: "Inter" }, logo_asset: "logo.svg", tone: "x" },
    params: { market: "london" },
    composition: { template: "localized-broll" },
    assets: [asset("ref-1", ["params.market"]), asset("clip-1", ["asset:ref-1"]), asset("logo-cut", [])],
  });
  it("invalidates market-dependent assets transitively, nothing else", () => {
    const next = { ...base, params: { market: "tokyo" } };
    const keys = changedDependencyKeys(base, next);
    expect(keys).toEqual(["params.market"]);
    const { invalidated } = invalidateAssets(next, keys);
    expect(invalidated.sort()).toEqual(["clip-1", "ref-1"]);
  });
  it("composition-only change invalidates nothing", () => {
    const next = { ...base, composition: { ...base.composition, variables: { headline: "new" } } };
    expect(changedDependencyKeys(base, next)).toEqual([]);
  });
});

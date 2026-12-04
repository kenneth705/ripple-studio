import { describe, expect, it } from "vitest";
import { RenderQa, blockingIssues, extractJsonObject, isQaBlocking, needsLegibilityFix, parseVisionQa, policySeverity, qaBadge, qaPrompt, qaSampleTimes } from "../src/qa";
import { Manifest, RenderRecord } from "../src/schema";
import { renderedTextContrast } from "../src/node/review";

describe("parseVisionQa", () => {
  it("parses fenced JSON and validates issues", () => {
    const reply = '```json\n{"summary":"Subhead unreadable.","issues":[{"t":4.75,"element":"subhead","kind":"legibility","severity":"high","note":"dark text on busy houses"}]}\n```';
    const r = parseVisionQa(reply, { duration: 10 });
    expect(r.summary).toBe("Subhead unreadable.");
    expect(r.issues).toEqual([{ t: 4.75, element: "subhead", kind: "legibility", severity: "high", note: "dark text on busy houses", source: "vision" }]);
  });
  it("normalises aliases, clamps and snaps timestamps, drops issues with no element", () => {
    const reply = JSON.stringify({
      issues: [
        { time: "12.5s", target: "logo", type: "contrast", level: "critical", description: "gone" },
        { t: 3.1, element: "", kind: "overlap" },
        { t: 2.2, end: 1, element: "product", category: "matte", severity: "minor" },
        { t: 5, element: "cta", kind: "weird", severity: "???" },
      ],
    });
    const r = parseVisionQa(reply, { duration: 10, frames: [0.25, 2.25, 5.25, 9.95] });
    expect(r.issues).toHaveLength(3);
    expect(r.issues[0]).toMatchObject({ t: 9.95, element: "logo", kind: "legibility", severity: "high" });
    expect(r.issues[1]).toMatchObject({ t: 2.25, kind: "cutout", severity: "low", t_end: 2.2 });
    expect(r.issues[2]).toMatchObject({ kind: "other", severity: "medium", t: 5.25 });
  });
  it("throws when there is no JSON at all", () => {
    expect(() => parseVisionQa("Looks great to me!")).toThrow(/no JSON/);
    expect(() => extractJsonObject("{")).toThrow();
  });
  it("an empty issues list is a clean pass", () => {
    expect(parseVisionQa('{"summary":"clean","issues":[]}').issues).toEqual([]);
  });
});

describe("QA helpers", () => {
  const base = { status: "issues" as const, checked_at: "2026-12-01T00:00:00.000Z", frames: [], sheets: [], cost_usd: 0 };
  it("needsLegibilityFix only for high-severity legibility / logo issues", () => {
    const iss = (kind: string, severity: string) => RenderQa.parse({ ...base, issues: [{ t: 1, element: "x", kind, severity, source: "vision" }] });
    expect(needsLegibilityFix(iss("legibility", "high"))).toBe(true);
    expect(needsLegibilityFix(iss("logo", "high"))).toBe(true);
    expect(needsLegibilityFix(iss("legibility", "medium"))).toBe(false);
    expect(needsLegibilityFix(iss("cutout", "high"))).toBe(false);
    expect(needsLegibilityFix(undefined)).toBe(false);
  });
  it("badge: pass ignores low-severity notes; counts the rest", () => {
    expect(qaBadge(RenderQa.parse({ ...base, status: "pass", issues: [{ t: 1, element: "x", kind: "other", severity: "low", source: "vision" }] }))).toEqual({ label: "QA pass", tone: "pass" });
    expect(qaBadge(RenderQa.parse({ ...base, issues: [{ t: 1, element: "a", kind: "overlap", severity: "medium", source: "vision" }, { t: 2, element: "b", kind: "legibility", severity: "high", source: "contrast" }] }))).toEqual({ label: "QA: 2 issues", tone: "fail" });
    expect(qaBadge(RenderQa.parse({ ...base, status: "skipped" }))?.tone).toBe("muted");
    expect(qaBadge(undefined)).toBeUndefined();
  });
  it("sample times: 0.5 s grid plus beats, deduped, within the video", () => {
    const ts = qaSampleTimes(3, [1.3, 1.26, 9]);
    expect(ts).toEqual([0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 2.95]);
    expect(qaSampleTimes(2, [1.0])).toContain(1);
  });
  it("prompt lists the timestamps in order and the expected copy", () => {
    const p = qaPrompt({ frames: [0.25, 0.75], sheets: 1, cols: 4, aspect: "9:16", context: 'Headline: "Hi"' });
    expect(p).toContain("0.25, 0.75");
    expect(p).toContain('Headline: "Hi"');
  });
});

describe("schema", () => {
  it("v1 manifests without a review stage still parse (review defaults to idle)", () => {
    const m = Manifest.parse({
      schema_version: 1, id: "p", name: "p", workflow: "ugc", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
      brief: { product: "x", audience: "y", goal: "z", approved_copy: { headline: "h", cta_text: "c" } },
      brand: { name: "B", colors: { primary: "#000000", secondary: "#111111", accent: "#222222", background: "#ffffff", text: "#000000" }, fonts: { heading: "Inter", body: "Inter" }, logo_asset: "logo/x.png", tone: "t" },
      composition: { template: "ugc" },
      stages: { analyze: { status: "idle" }, generate: { status: "idle" }, compose: { status: "idle" }, render: { status: "succeeded" } },
    });
    expect(m.stages.review.status).toBe("idle");
  });
  it("RenderRecord carries an optional qa result", () => {
    const r = RenderRecord.shape.qa.parse({ status: "pass", checked_at: "2026-12-01T00:00:00.000Z" });
    expect(r?.issues).toEqual([]);
  });
});

describe("renderedTextContrast", () => {
  const W = 200, H = 100;
  const frame = (ground: (x: number, y: number) => [number, number, number]) => {
    const b = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        // "Text": horizontal strokes of dark ink in rows 30-60.
        const ink = y >= 30 && y < 60 && x >= 20 && x < 180 && (x % 6 < 3);
        b.set(ink ? [27, 27, 31] : ground(x, y), (y * W + x) * 3);
      }
    return b;
  };
  it("dark text on white measures high contrast", () => {
    const r = renderedTextContrast(frame(() => [255, 255, 255]), W, H, { x: 0, y: 0, w: W, h: H }, "#1b1b1f");
    expect(r!.contrast).toBeGreaterThan(15);
  });
  it("dark text on a dark-ish busy ground measures low contrast", () => {
    const r = renderedTextContrast(frame((x, y) => ((x + y) % 2 ? [110, 100, 90] : [200, 190, 180])), W, H, { x: 0, y: 0, w: W, h: H }, "#1b1b1f");
    expect(r!.contrast).toBeLessThan(4.5);
  });
  it("no text-coloured pixels: not shown, no verdict", () => {
    const b = Buffer.alloc(W * H * 3, 255);
    expect(renderedTextContrast(b, W, H, { x: 0, y: 0, w: W, h: H }, "#1b1b1f")).toBeUndefined();
  });
});

describe("QA severity policy + blocking", () => {
  it("clipped / overlapping / crammed text, logo or CTA is high; a missing CTA is high; others keep their severity", () => {
    expect(policySeverity({ kind: "clipped", element: "badge offer text", severity: "medium" })).toBe("high");
    expect(policySeverity({ kind: "overlap", element: "logo", severity: "low" })).toBe("high");
    expect(policySeverity({ kind: "fit", element: "badge", severity: "medium" })).toBe("high");
    expect(policySeverity({ kind: "missing", element: "CTA button", severity: "medium" })).toBe("high");
    expect(policySeverity({ kind: "clipped", element: "product", severity: "medium" })).toBe("medium");
    expect(policySeverity({ kind: "legibility", element: "subhead", severity: "medium" })).toBe("medium");
  });

  it("vision replies go through the policy; new kinds (fit / missing / copy) parse", () => {
    const r = parseVisionQa('{"issues":[{"t":3,"element":"badge","kind":"crammed","severity":"medium"},{"t":9,"element":"cta","kind":"missing","severity":"medium"},{"t":1,"element":"headline","kind":"mismatch","severity":"high","note":"Dyson Sphere vs Earbuds"}]}');
    expect(r.issues.map((i) => [i.kind, i.severity])).toEqual([["fit", "high"], ["missing", "high"], ["copy", "high"]]);
  });

  it("the prompt asks for CTA presence, copy consistency and crammed text", () => {
    const p = qaPrompt({ frames: [1], sheets: 1, cols: 4, aspect: "4:5", context: 'CTA button "Learn more"' });
    expect(p).toMatch(/missing:.*CTA/);
    expect(p).toMatch(/copy:.*contradicts/);
    expect(p).toMatch(/fit:.*crammed/);
  });

  it("blocking = status issues with high issues (or the stored flag)", () => {
    const base = { status: "issues" as const, checked_at: "2026-12-03T00:00:00Z" };
    const hi = RenderQa.parse({ ...base, issues: [{ t: 1, element: "offer", kind: "fit", severity: "high", source: "layout" }] });
    expect(blockingIssues(hi)).toHaveLength(1);
    expect(isQaBlocking(hi)).toBe(true);
    expect(isQaBlocking({ ...hi, blocking: false })).toBe(false);
    expect(isQaBlocking(RenderQa.parse({ ...base, issues: [{ t: 1, element: "x", kind: "other", severity: "medium", source: "vision" }] }))).toBe(false);
    expect(qaBadge({ ...hi, blocking: true })!.label).toBe("QA: 1 issue · needs work");
  });
});

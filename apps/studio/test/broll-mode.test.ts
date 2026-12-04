import { describe, expect, it } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import { brollCut, cutLine, cutSummary, marketSwitchText, uploadedVideo } from "@/lib/broll-mode";

const sha = "3".repeat(64);
const upload = (role: string) => ({ id: "upload-3333333333333333", url: `inputs/${sha}.mp4`, role, description: "my-ad.mp4", media: { content_type: "video/mp4", sha256: sha, original_name: "my-ad.mp4" } });
const base = (over: Record<string, unknown> = {}) =>
  ({
    workflow: "localized-broll",
    params: { market: "tokyo" },
    brief: { references: [] },
    brand: { preset_id: "rippling" },
    analysis: undefined,
    ...over,
  }) as unknown as Manifest;

describe("brollCut", () => {
  it("other workflows have no cut mode", () => {
    expect(brollCut(base({ workflow: "ugc" }))).toBeNull();
  });

  it("the untouched Rippling sample may run", () => {
    expect(brollCut(base())).toEqual({ mode: "sample", upload: undefined, blocked: undefined });
  });

  it("a sample project with the user's own video attached for comparison is blocked and names the file", () => {
    const m = base({ brief: { references: [upload("comparison_reference")] } });
    const cut = brollCut(m)!;
    expect(cut.mode).toBe("sample");
    expect(cut.mode === "sample" && cut.upload?.id).toBe("upload-3333333333333333");
    expect(cut.mode === "sample" && cut.blocked).toMatchObject({ type: "needs_reference_project", message: expect.stringContaining("my-ad.mp4") });
    expect(uploadedVideo(m)?.url).toBe(`inputs/${sha}.mp4`);
  });

  it("a sample project under another brand is blocked (the sample is Rippling footage)", () => {
    const cut = brollCut(base({ brand: { preset_id: "none" } }))!;
    expect(cut.mode === "sample" && cut.blocked?.message).toContain("+ New");
  });

  it("a project that follows a reference video is reference-driven whatever its brand", () => {
    const m = base({ params: { market: "tokyo", reference_id: "upload-3333333333333333" }, brief: { references: [upload("reference_video")] }, brand: { preset_id: "none" } });
    expect(brollCut(m)).toMatchObject({ mode: "reference", reference: { id: "upload-3333333333333333" } });
  });

  it("a fixture video is not the user's upload", () => {
    expect(uploadedVideo(base({ brief: { references: [{ id: "x", url: "fixtures/reference-ads/your-world-on-command.mp4", role: "structure_reference" }] } }))).toBeUndefined();
  });
});

describe("cut summary and market switch text", () => {
  const shots = [
    { source: "generate", duration_s: 6 },
    { source: "generate", duration_s: 5.1 },
    { source: "reference", duration_s: 17.5 },
    { source: "reference", duration_s: 1.3 },
    { source: "reference", duration_s: 5 },
    { source: "card", duration_s: 4.2 },
  ];
  const m = base({ params: { market: "ireland", reference_id: "upload-3333333333333333" }, brief: { references: [upload("reference_video")] }, analysis: { mode: "structure", shots } });

  it("counts re-shot, kept and card shots", () => {
    expect(cutSummary(m)).toEqual({ reshot: 2, kept: 3, cards: 1, reshot_s: 11, kept_s: 24 });
    expect(cutSummary(base())).toBeNull();
  });

  it("the Setup line says what a market changes", () => {
    expect(cutLine(m, "Tokyo")).toBe("Tokyo: 2 shots (11 s) re-imagined from your footage, 3 shots (24 s) kept from your video, 1 title card rewritten.");
    expect(cutLine(base(), "Tokyo")).toContain("Sample ad");
    expect(cutLine(base({ params: { reference_id: "x" } }), "Tokyo")).toContain("first run reads your video");
    expect(cutLine({ ...m, analysis: { mode: "structure", shots: shots.filter((s) => s.source !== "generate") } } as unknown as Manifest, "Tokyo")).toContain("only titles and music change");
  });

  it("the switch confirmation states what changes, what stays and the cost", () => {
    const t = marketSwitchText(m, "Ireland", "Tokyo", "$1.80");
    expect(t).toContain("from Ireland to Tokyo");
    expect(t).toContain("2 shots (11 s) re-imagined for Tokyo");
    expect(t).toContain("3 shots (24 s) of your own product footage stay");
    expect(t).toContain("about $1.80");
    expect(t).toContain("Ireland renders stay in Render history");
    expect(marketSwitchText(m, "Ireland", "Tokyo", null)).not.toContain("costs");
  });
});

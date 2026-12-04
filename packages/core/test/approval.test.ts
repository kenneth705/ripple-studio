import { describe, expect, it } from "vitest";
import { clearApproval, Manifest, StaticToMotionParams } from "../src/schema";
import { makeManifest } from "./helpers";

describe("manifest approval (step review)", () => {
  it("is optional: an older manifest without it parses unchanged", () => {
    const m = Manifest.parse(makeManifest());
    expect(m.approval).toBeUndefined();
    expect(m.approval_cleared).toBeUndefined();
  });

  it("parses an approval and drops it with a note via clearApproval", () => {
    const m = Manifest.parse({ ...makeManifest(), approval: { status: "approved", at: "2026-12-02T10:00:00.000Z", render_ids: ["r1"], by: "user" } });
    expect(m.approval?.render_ids).toEqual(["r1"]);
    const c = clearApproval(m, "re-rendered after approval", "2026-12-02T11:00:00.000Z");
    expect(c.approval).toBeUndefined();
    expect(c.approval_cleared).toEqual({ at: "2026-12-02T11:00:00.000Z", reason: "re-rendered after approval", approved_at: "2026-12-02T10:00:00.000Z" });
    expect(Manifest.parse(c).approval).toBeUndefined();
    // Nothing approved: unchanged.
    expect(clearApproval(c, "again")).toBe(c);
  });

  it("refuses a malformed approval", () => {
    expect(() => Manifest.parse({ ...makeManifest(), approval: { status: "maybe", at: "2026-12-02T10:00:00.000Z" } })).toThrow();
  });

  it("workflow params keep review_mode", () => {
    const p = StaticToMotionParams.parse({ source_reference_id: "ref", treatment: "subtle", review_mode: "step" });
    expect(p.review_mode).toBe("step");
  });
});

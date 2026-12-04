import { describe, expect, it } from "vitest";
import { TEXT_OVERFLOWS_JS } from "@ripple/design";
import { layoutQaIssues, RIPPLE_LAYOUT_AUDIT, type HfLayoutIssue } from "../src/layout-qa";

describe("ripple_text_overflow (the editor's overflow rule)", () => {
  it("maps to a fit issue on the layer, high once settled", () => {
    const raw: HfLayoutIssue[] = [{ code: "ripple_text_overflow", time: 5.9, selector: "#layer-headline", text: "SF startups", overflow: { bottom: 5 } }];
    const [i] = layoutQaIssues(raw, { lastSample: 5.9 });
    expect(i).toMatchObject({ element: "headline", kind: "fit", severity: "high", source: "layout" });
    expect(i!.note).toMatch(/overflows its box \(spills bottom 5px\)/);
  });
  it("the injected audit carries the shared overflow function", () => {
    expect(RIPPLE_LAYOUT_AUDIT).toContain(TEXT_OVERFLOWS_JS);
    expect(RIPPLE_LAYOUT_AUDIT).toContain("ripple_text_overflow");
  });
});

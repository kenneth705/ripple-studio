/** Run preflight for required copy: template-driven field list, plain message, 422 missing_copy with the fields. */
import { describe, expect, it } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import { assertRequiredCopy, copyRequirements, missingCopyMessage } from "@/lib/copy-requirements";
import { errorResponse } from "@/lib/http";
import { missingCopy } from "@/components/draft";

const stm = (copy: Record<string, unknown>) =>
  ({ workflow: "static-to-motion", composition: { template: "static-to-motion" }, brief: { approved_copy: { extra: {}, ...copy } } }) as unknown as Manifest;

describe("copy preflight", () => {
  it("static-to-motion requires only headline and CTA", async () => {
    expect((await copyRequirements(stm({}))).map((f) => [f.field, f.label])).toEqual([["headline", "Headline"], ["cta_text", "CTA"]]);
    expect(await copyRequirements({ composition: { template: "../etc" } } as unknown as Manifest)).toEqual([]);
  });

  it("passes a generic ad with no offer, fine print or end line", async () => {
    await expect(assertRequiredCopy(stm({ headline: "Pixel’s San Francisco Platform Adventure", cta_text: "Play Now" }))).resolves.toBeUndefined();
  });

  it("refuses an empty headline with a 422 missing_copy naming the field", async () => {
    const err = await assertRequiredCopy(stm({ headline: "  ", cta_text: "Play Now" })).catch((e) => e);
    expect(err).toMatchObject({ status: 422, type: "missing_copy", message: "Add a Headline before running: the video can't be built without it." });
    const body = await errorResponse(err).json();
    expect(body.error).toMatchObject({ type: "missing_copy", fields: [{ field: "headline", label: "Headline" }] });
  });

  it("client check flags empty required draft fields; message lists several in plain words", async () => {
    const req = await copyRequirements(stm({}));
    expect(missingCopy({ headline: "", cta_text: "Go", extra: {} }, req).map((f) => f.field)).toEqual(["headline"]);
    expect(missingCopy({ headline: "H", cta_text: "Go", extra: {} }, req)).toEqual([]);
    expect(missingCopyMessage(req)).toBe("Add the Headline and CTA before running: the video can't be built without them.");
  });
});

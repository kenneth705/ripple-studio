import { describe, expect, it } from "vitest";
import { canRegenerate, regenerateBlock } from "../src/policy";
import type { Asset } from "../src/schema";

const clip = { id: "motion_clip-s2-716abe", role: "motion_clip", kind: "video", status: "succeeded", endpoint_id: "mock/image-to-video", input: {} } as unknown as Asset;

describe("regenerateBlock: assets from a mock run", () => {
  it("refuses to replay a mock endpoint on the fal backend (it would 404)", () => {
    expect(regenerateBlock(clip, { workflow: "static-to-motion" }, "fal")?.code).toBe("mock_asset");
    expect(canRegenerate(clip, { workflow: "static-to-motion" }, "fal")).toBe(false);
  });
  it("still allows it on the mock backend and when no backend is given", () => {
    expect(canRegenerate(clip, { workflow: "static-to-motion" }, "mock")).toBe(true);
    expect(canRegenerate(clip, { workflow: "static-to-motion" })).toBe(true);
  });
  it("leaves real endpoints alone", () => {
    expect(canRegenerate({ ...clip, endpoint_id: "minimax/h3-max/image-to-video" } as Asset, { workflow: "static-to-motion" }, "fal")).toBe(true);
  });
});

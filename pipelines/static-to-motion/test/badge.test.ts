import { describe, expect, it } from "vitest";
import { badgeCopy, fitBadge, shortOffer } from "../src";

const LONG = "We’ll send you a FREE pair of Earbuds after your first Rippling demo — a thank-you for your time.";

describe("badge copy", () => {
  it("keeps a short offer as-is", () => {
    expect(badgeCopy("FREE Earbuds", "after your first demo")).toEqual({ offer: "FREE Earbuds", detail: "after your first demo", overflow: "" });
    expect(badgeCopy("Game Console on us").offer).toBe("Game Console on us");
    expect(badgeCopy("$150 gift card").offer).toBe("$150 gift card");
  });

  it("shortens a sentence to the thing given away", () => {
    expect(shortOffer(LONG)).toBe("FREE Earbuds");
    expect(shortOffer("Book a demo and get a free Smart Watch SE when you sign up today")).toBe("free Smart Watch SE");
    expect(shortOffer("Sign up this month and we'll take 50% off your first year of payroll")).toBe("50% off");
    expect(shortOffer("Book a demo and get a $150 gift card for your time with our team")).toBe("$150 gift card");
    expect(badgeCopy(LONG)).toEqual({ offer: "FREE Earbuds", detail: "", overflow: LONG });
  });

  it("drops a long offer from the badge when nothing short can be derived", () => {
    const o = "Talk to our team about how one system replaces all of your disconnected tools";
    expect(badgeCopy(o)).toEqual({ offer: "", detail: "", overflow: o });
  });

  it("drops a long small line", () => {
    expect(badgeCopy("FREE Earbuds", "after your first Rippling demo with the whole team")).toMatchObject({ offer: "FREE Earbuds", detail: "" });
  });

  it("moves a long offer to the empty end card line, never duplicating copy already on screen", () => {
    const declared = new Set(["offer", "offer_detail", "end_line", "body", "headline"]);
    const a: Record<string, string> = { offer: LONG, offer_detail: "", end_line: "", body: "", headline: "Hi" };
    fitBadge(a, declared);
    expect(a).toMatchObject({ offer: "FREE Earbuds", end_line: LONG, body: "" });
    const b: Record<string, string> = { offer: LONG, offer_detail: "", end_line: LONG, body: "", headline: "Hi" };
    fitBadge(b, declared);
    expect(b).toMatchObject({ offer: "FREE Earbuds", end_line: LONG, body: "" });
    const c: Record<string, string> = { offer: LONG, offer_detail: "", end_line: "Save hours.", body: "", headline: "Hi" };
    fitBadge(c, declared);
    expect(c).toMatchObject({ offer: "FREE Earbuds", end_line: "Save hours.", body: LONG });
  });
});

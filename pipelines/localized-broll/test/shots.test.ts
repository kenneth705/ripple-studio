import { describe, expect, it } from "vitest";
import { buildShotList, GenericPlan, LocalPlan, parseJsonReply, pickSkeleton } from "../src/shots";
import { genericReply, localReply } from "./helpers";

const generic = () => GenericPlan.parse(JSON.parse(genericReply()));
const local = (city = "Tokyo") => LocalPlan.parse(JSON.parse(localReply(city)));

describe("shot list validation", () => {
  it("builds 7 ordered shots with locale flags", () => {
    const shots = buildShotList(pickSkeleton(7), generic(), local());
    expect(shots.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5", "s7", "s8"]);
    expect(shots.filter((s) => s.locale_dependent).map((s) => s.id)).toEqual(["s1", "s2", "s3", "s8"]);
    expect(shots.every((s) => s.caption.length > 0)).toBe(true);
  });

  it("supports 6 and 8 shots, rejects other counts", () => {
    expect(buildShotList(pickSkeleton(6), generic(), local())).toHaveLength(6);
    expect(buildShotList(pickSkeleton(8), generic(), local())).toHaveLength(8);
    expect(pickSkeleton(5).map((s) => s.id)).toEqual(["s1", "s5", "s4", "s2", "s8"]); // real template slot order
    expect(() => pickSkeleton(4)).toThrow();
    expect(() => pickSkeleton(9)).toThrow();
  });

  it("rejects a plan with a missing locale shot", () => {
    const l = local();
    l.shots = l.shots.filter((s) => s.id !== "s2");
    expect(() => buildShotList(pickSkeleton(7), generic(), l)).toThrow(/missing shot s2/);
  });

  it("rejects a missing caption, an over-long caption and short prompts", () => {
    const l = local();
    delete l.captions.s3;
    expect(() => buildShotList(pickSkeleton(7), generic(), l)).toThrow(/caption for s3/);
    expect(() => LocalPlan.parse({ ...local(), captions: { s1: "x".repeat(80) } })).toThrow();
    expect(() => GenericPlan.parse({ ...generic(), shots: [{ id: "s4", image_prompt: "too short", motion_prompt: "short" }] })).toThrow();
  });

  it("requires exactly four UI overlay items", () => {
    const g = JSON.parse(genericReply());
    g.ui_overlay.items = ["a b", "c d"];
    expect(() => GenericPlan.parse(g)).toThrow();
  });

  it("parses JSON from fenced or chatty replies", () => {
    expect(parseJsonReply('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonReply('Sure! {"a":{"b":2}} done')).toEqual({ a: { b: 2 } });
    expect(() => parseJsonReply("no json here")).toThrow();
  });
});

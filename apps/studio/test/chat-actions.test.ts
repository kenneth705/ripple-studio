import { describe, expect, it } from "vitest";
import type { Manifest } from "@ripple/core/schema";
import { estimateProposal, patchBody, validateActions } from "@/lib/chat-actions";
import { extractJson } from "@/lib/llm-json";
import { groupsFor, type CustomOptions } from "@/lib/registry";

describe("option groups on an editable design", () => {
  const stm = (template: string) =>
    ({ workflow: "static-to-motion", composition: { template }, params: { treatment: "reinterpretation" }, brief: { approved_copy: { headline: "x", cta_text: "y", extra: {} } }, assets: [] }) as unknown as Manifest;

  it("hides project-mode groups (treatment) so a design is never cloned into a legacy template project", () => {
    expect(groupsFor(stm("static-to-motion")).map((g) => g.key)).toContain("treatment");
    expect(groupsFor(stm("design")).map((g) => g.key)).not.toContain("treatment");
  });

  it("rejects a chat set_option on a design project", () => {
    const res = validateActions([{ type: "set_option", group: "treatment", value: "subtle" }], stm("design"), {} as CustomOptions);
    expect(res.actions).toEqual([]);
    expect(res.errors[0]).toMatch(/editable design/);
  });
});

const asset = (id: string, role: string, depends_on: string[], cost: number, extra: Record<string, unknown> = {}) => ({
  id,
  role,
  kind: "image",
  endpoint_id: "fal-ai/test",
  input: { prompt: `${role} prompt` },
  input_hash: `h-${id}`,
  references: [],
  depends_on,
  status: "succeeded",
  invalidated: false,
  cache_hit: false,
  cost_usd: cost,
  latency_ms: 1,
  created_at: "2026-11-30T00:00:00.000Z",
  ...extra,
});

/** Minimal Localized B-roll manifest: one market-dependent shot (+ clip), one generic shot. */
const broll = {
  id: "p1",
  name: "Demo",
  workflow: "localized-broll",
  brief: {
    product: "Rippling",
    audience: "People leaders",
    goal: "Demos",
    approved_copy: { headline: "Your world on command.", subhead: "Global HR", cta_text: "Book a demo", extra: {} },
    claims: [{ id: "c1", text: "One platform", approved: true }],
    references: [],
  },
  brand: { tone: "calm" },
  params: { market: "london", localized_copy: { lower_third_title: "London" }, scene_count: 5 },
  aspect_ratios: ["9:16", "4:5", "1:1"],
  scenes: [{ id: "s1", index: 0, description: "city", params: {}, asset_ids: [], depends_on: ["params.market"] }],
  assets: [
    asset("plan", "shot_plan_local", ["params.market", "brief.approved_copy.headline"], 0.01),
    asset("img-s1", "reference_image", ["params.market", "asset:plan"], 0.08, { scene_id: "s1" }),
    asset("clip-s1", "broll_clip", ["asset:img-s1"], 0.19, { kind: "video", scene_id: "s1" }),
    asset("img-s4", "reference_image", [], 0.08, { scene_id: "s4" }),
  ],
  renders: [],
  stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "succeeded" } },
  composition: { template: "localized-broll", variables: {}, bindings: {}, aspect_overrides: {} },
} as unknown as Manifest;

const custom: CustomOptions = { "localized-broll": { market: [{ id: "ireland", label: "Ireland", preset: { city: "Dublin", localized_copy: {} } }] } };

describe("validateActions", () => {
  it("keeps valid actions and drops invalid ones with a reason", () => {
    const { actions, errors } = validateActions(
      [
        { type: "set_copy", field: "headline", value: "Your world." },
        { type: "set_option", group: "market", value: "ireland" },
        { type: "set_option", group: "market", value: "atlantis" },
        { type: "set_copy", field: "price", value: "$9" },
        { type: "regenerate_asset", asset_id: "nope" },
        { type: "set_line", scene_id: "s1", line: "hi there" },
        { type: "run" },
        "garbage",
      ],
      broll,
      custom,
    );
    expect(actions.map((a) => a.type)).toEqual(["set_copy", "set_option", "run"]);
    expect(errors.join(" | ")).toMatch(/unknown market "atlantis"/);
    expect(errors.join(" | ")).toMatch(/nope cannot be regenerated/);
    expect(errors.join(" | ")).toMatch(/unknown scene s1/); // set_line is UGC-only
    expect(errors).toHaveLength(5);
  });

  it("drops no-op edits and accepts an option added earlier in the same proposal", () => {
    const { actions, errors } = validateActions(
      [
        { type: "set_copy", field: "headline", value: "Your world on command." },
        { type: "add_option", group: "market", label: "Kenya", description: "Nairobi" },
        { type: "set_option", group: "market", value: "kenya" },
      ],
      broll,
      custom,
    );
    expect(errors).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(["add_option", "set_option"]);
  });

  it("refuses an empty headline", () => {
    expect(validateActions([{ type: "set_copy", field: "headline", value: "" }], broll, custom).actions).toEqual([]);
  });
});

describe("patchBody + estimateProposal", () => {
  it("an overlay copy edit is a free re-render", () => {
    const actions = validateActions([{ type: "set_localized_copy", key: "lower_third_title", value: "Greater London" }, { type: "run" }], broll, custom).actions;
    expect(patchBody(broll, actions)).toEqual({ params: { localized_copy: { lower_third_title: "Greater London" } } });
    const est = estimateProposal(broll, actions, custom);
    expect(est.free).toBe(true);
    expect(est.paid_usd).toBe(0);
    expect(est.summary).toMatch(/Free/);
  });

  it("a market switch costs the market-dependent assets at their original price", () => {
    const actions = validateActions([{ type: "set_option", group: "market", value: "ireland" }], broll, custom).actions;
    expect(patchBody(broll, actions)).toEqual({ params: { market: "ireland" } });
    const est = estimateProposal(broll, actions, custom);
    expect(est.items[0].cost.kind).toBe("paid");
    expect(est.paid_usd).toBeCloseTo(0.01 + 0.08 + 0.19, 5); // plan + s1 image + its clip; s4 untouched
  });

  it("regenerating an asset costs it plus its dependants", () => {
    const actions = validateActions([{ type: "regenerate_asset", asset_id: "img-s1", note: "golden hour" }], broll, custom).actions;
    const est = estimateProposal(broll, actions, custom);
    expect(est.paid_usd).toBeCloseTo(0.27, 5);
    expect(est.items[0].label).toMatch(/golden hour/);
  });

  it("a headline edit merges into approved_copy without dropping other fields", () => {
    const actions = validateActions([{ type: "set_copy", field: "headline", value: "Your world." }], broll, custom).actions;
    const body = patchBody(broll, actions) as { brief: { approved_copy: Record<string, unknown> } };
    expect(body.brief.approved_copy).toMatchObject({ headline: "Your world.", subhead: "Global HR", cta_text: "Book a demo" });
  });
});

describe("extractJson", () => {
  it("reads JSON from fenced or chatty replies", () => {
    expect(extractJson('Sure!\n```json\n{"reply":"ok","actions":[]}\n```')).toEqual({ reply: "ok", actions: [] });
    expect(extractJson('Here: {"reply":"a {b}","actions":[{"type":"run"}]} done')).toEqual({ reply: "a {b}", actions: [{ type: "run" }] });
    expect(() => extractJson("no json here")).toThrow();
  });
});

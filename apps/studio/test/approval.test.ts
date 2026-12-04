/**
 * V3 step-by-step review: POST /approve sets manifest.approval and says what the ad's next stage is; DELETE takes it
 * back; a re-render or an edit clears it; in "step" review mode nothing is derived past an unapproved stage.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaignDesignSchema } from "@ripple/design";

const design = campaignDesignSchema.parse({
  format: "campaign-design-v1",
  mechanism: "test",
  seed: 1,
  duration: 1,
  background: { color: "#101010" },
  base: { width: 1080, height: 1080 },
  layers: [{ id: "headline", role: "headline", kind: "text", z: 1, box: { x: 5, y: 10, w: 60, h: 12 }, text: "Hello", style: { fontSize: 6 } }],
  audio: [],
  variants: {},
});

const render = (id: string, aspect: "1:1" | "9:16", created_at: string) => ({
  id, aspect, status: "succeeded", backend: "local", endpoint_id: "local/hyperframes",
  input: { project_url: "file:///bundle.zip", composition: "index.html", width: 1080, height: 1080 },
  bundle_hash: "b".repeat(64), local_path: `renders/${id}.mp4`, created_at,
});

describe("step review: approve / next stage / gate", () => {
  let dir: string;
  let A: typeof import("@/lib/approval");
  let L: typeof import("@/lib/lifecycle");
  let PR: typeof import("@/lib/projects");
  let ST: typeof import("@/lib/store");
  let route: typeof import("@/app/api/projects/[id]/approve/route");
  const load = async (id: string) => (await ST.loadManifest(id))!;
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const req = (method: string, body?: unknown) => new Request("http://x/api", { method, body: body === undefined ? undefined : JSON.stringify(body) });

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-approval-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    A = await import("@/lib/approval");
    L = await import("@/lib/lifecycle");
    PR = await import("@/lib/projects");
    ST = await import("@/lib/store");
    route = await import("@/app/api/projects/[id]/approve/route");
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const stm = SEED_PROJECTS["static-to-motion"];

    // A design master with two renders of 1:1 (old, new) and one of 9:16.
    const m = await PR.createProject({ ...stm, name: "Design master" }, { id: "appr-design" });
    await ST.saveManifest({
      ...m,
      design,
      composition: { ...m.composition, template: "design" },
      renders: [render("r-old", "1:1", "2026-12-01T00:00:00Z"), render("r-new", "1:1", "2026-12-02T00:00:00Z"), render("r-tall", "9:16", "2026-12-02T00:00:00Z")] as never,
    });
    // A flat static (no design) in step review mode, rendered.
    const f = await PR.createProject({ ...stm, name: "Flat step", params: { ...stm.params, review_mode: "step" } }, { id: "appr-flat" });
    await ST.saveManifest({ ...f, renders: [render("f-1", "1:1", "2026-12-02T00:00:00Z")] as never });
    // Not rendered yet.
    await PR.createProject({ ...stm, name: "Fresh" }, { id: "appr-fresh" });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("nextStageOf: Master → Variants → Motion → B-roll → UGC; no variants possible skips them; UGC is last", () => {
    expect(A.nextStageOf("master", { variants: true })).toBe("variants");
    expect(A.nextStageOf("master", { variants: false })).toBe("motion");
    expect(A.nextStageOf("variants", { variants: true })).toBe("motion");
    expect(A.nextStageOf("motion", { variants: true })).toBe("broll");
    expect(A.nextStageOf("broll", { variants: true })).toBe("ugc");
    expect(A.nextStageOf("ugc", { variants: true })).toBeNull();
  });

  it("POST refuses a project with nothing rendered (409 nothing_to_approve)", async () => {
    const res = await route.POST(req("POST"), ctx("appr-fresh"));
    expect(res.status).toBe(409);
    expect((await res.json()).error.type).toBe("nothing_to_approve");
  });

  it("POST approves the newest render per aspect and returns the next stage (design master → Variants)", async () => {
    const res = await route.POST(req("POST"), ctx("appr-design"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.approval).toMatchObject({ status: "approved", by: "user" });
    expect(body.approval.render_ids.sort()).toEqual(["r-new", "r-tall"]);
    expect(body.approval.design_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.next).toEqual({ stage: "variants", label: "Variants", from: "appr-design" });
    expect(body.review_mode).toBe("free");
    const m = await load("appr-design");
    expect(m.approval?.render_ids.sort()).toEqual(["r-new", "r-tall"]);
    // The strip shows the tick.
    expect(L.groupAdTree([m], m.id).nodes[0]!.approved).toBe(true);
    // GET reads the same state without changing anything.
    const g = await (await route.GET(req("GET"), ctx("appr-design"))).json();
    expect(g).toMatchObject({ stage: "master", can_approve: true, approval: { status: "approved" } });
  });

  it("POST with explicit render_ids checks they are this project's finished renders", async () => {
    const bad = await route.POST(req("POST", { render_ids: ["nope"] }), ctx("appr-design"));
    expect(bad.status).toBe(400);
    const ok = await (await route.POST(req("POST", { render_ids: ["r-old"] }), ctx("appr-design"))).json();
    expect(ok.approval.render_ids).toEqual(["r-old"]);
  });

  it("DELETE un-approves", async () => {
    const body = await (await route.DELETE(req("DELETE"), ctx("appr-design"))).json();
    expect(body.approval).toBeNull();
    expect((await load("appr-design")).approval).toBeUndefined();
  });

  it("a design edit after approval clears it, with a note", async () => {
    await route.POST(req("POST"), ctx("appr-design"));
    const m = await load("appr-design");
    const edited = { ...m.design!, layers: m.design!.layers.map((l) => ({ ...l, text: "Changed" })) };
    const saved = await ST.saveManifest({ ...m, design: edited });
    expect(saved.approval).toBeUndefined();
    expect(saved.approval_cleared).toMatchObject({ reason: "design edited after approval", approved_at: m.approval!.at });
    // Saving without a design change keeps an approval.
    await route.POST(req("POST"), ctx("appr-design"));
    expect((await ST.saveManifest({ ...(await load("appr-design")), name: "Renamed" })).approval).toBeDefined();
  });

  it("a copy edit (PATCH) after approval clears it; a rename does not", async () => {
    await route.POST(req("POST"), ctx("appr-flat"));
    expect((await PR.patchProject("appr-flat", { name: "Flat step 2" })).approval).toBeDefined();
    const m = await PR.patchProject("appr-flat", { brief: { approved_copy: { ...(await load("appr-flat")).brief.approved_copy, headline: "A new headline" } } });
    expect(m.approval).toBeUndefined();
    expect(m.approval_cleared?.reason).toBe("edited after approval");
  });

  it("step mode: nothing is derived from an unapproved master; once approved, Next is Motion with its price, then the made project", async () => {
    await expect(L.deriveProject("appr-flat", { to: "animate" })).rejects.toMatchObject({ status: 409, type: "needs_approval" });
    const body = await (await route.POST(req("POST"), ctx("appr-flat"))).json();
    expect(body.review_mode).toBe("step");
    // A flat static can't be varied: Next skips to Motion, made by derive, with the first run's estimate.
    expect(body.next).toMatchObject({ stage: "motion", label: "Motion", from: "appr-flat", derive: "animate" });
    expect(body.next.price).toMatchObject({ kind: expect.any(String), usd: expect.any(Number) });
    const made = await L.deriveProject("appr-flat", { to: "animate" });
    expect(made.created).toBe(true);
    const again = await (await route.GET(req("GET"), ctx("appr-flat"))).json();
    expect(again.next).toMatchObject({ stage: "motion", existing_project_id: made.projectId });
    expect(again.next.price).toBeUndefined();
    // The motion child is in the same step-reviewed ad: B-roll needs the motion approved first.
    await expect(L.deriveProject(made.projectId, { to: "broll" })).rejects.toMatchObject({ type: "needs_approval" });
  });

  it("QA blocking issues: POST answers 409 qa_blocking; {override: true} approves and records the override", async () => {
    const qa = {
      status: "issues", checked_at: "2026-12-03T00:00:00Z", frames: [], sheets: ["qa/q-1/sheet-1.jpg"], cost_usd: 0, blocking: true,
      issues: [{ t: 2.75, t_end: 6.75, element: "offer", kind: "fit", severity: "high", note: "text does not fit its badge", source: "layout" }],
    };
    const q = await PR.createProject({ ...(await import("@/lib/seeds")).SEED_PROJECTS["static-to-motion"], name: "QA blocked" }, { id: "appr-qa" });
    await ST.saveManifest({ ...q, renders: [{ ...render("q-1", "1:1", "2026-12-02T00:00:00Z"), qa }] as never });
    const state = await (await route.GET(req("GET"), ctx("appr-qa"))).json();
    expect(state.qa_blocking).toEqual([{ render_id: "q-1", aspect: "1:1", issues: [expect.objectContaining({ element: "offer", severity: "high" })] }]);
    const refused = await route.POST(req("POST"), ctx("appr-qa"));
    expect(refused.status).toBe(409);
    const err = (await refused.json()).error;
    expect(err.type).toBe("qa_blocking");
    expect(err.qa_blocking[0].render_id).toBe("q-1");
    expect((await load("appr-qa")).approval).toBeUndefined();
    const ok = await route.POST(req("POST", { override: true }), ctx("appr-qa"));
    expect(ok.status).toBe(200);
    expect((await ok.json()).approval).toMatchObject({ status: "approved", render_ids: ["q-1"], qa_override: ["q-1"] });
    // A render whose QA has only medium notes is approvable without an override.
    await ST.saveManifest({ ...(await load("appr-qa")), approval: undefined, renders: [{ ...render("q-2", "1:1", "2026-12-02T00:00:00Z"), qa: { ...qa, blocking: false, issues: [{ ...qa.issues[0], severity: "medium" }] } }] as never });
    expect((await route.POST(req("POST"), ctx("appr-qa"))).status).toBe(200);
  });

  it("free mode: deriving needs no approval", async () => {
    await route.DELETE(req("DELETE"), ctx("appr-design"));
    const r = await L.deriveProject("appr-design", { to: "animate" });
    expect(r.projectId).toBeTruthy();
  });

  it("a re-render clears the approval (startRun)", async () => {
    const R = await import("@/lib/runs");
    await route.POST(req("POST"), ctx("appr-design"));
    const done = new Promise<void>((resolve) => {
      const off = R.subscribe("appr-design", (msg) => {
        if (msg.event === "done") {
          off();
          resolve();
        }
      });
    });
    await R.startRun("appr-design", { type: "run", stage: "compose" });
    const m = await load("appr-design");
    expect(m.approval).toBeUndefined();
    expect(m.approval_cleared?.reason).toBe("re-rendered after approval");
    await done;
  });
});


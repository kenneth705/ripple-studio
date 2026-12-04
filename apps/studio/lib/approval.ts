/**
 * V3 step-by-step review. A project's renders can be approved (`manifest.approval`); approving says what the ad's
 * next lifecycle stage is (Master → Variants → Motion → B-roll → UGC), whether a project already exists there, and
 * what making it will cost. In "step" review mode (`params.review_mode`, on the project or the ad's master) nothing is
 * derived past an unapproved stage. A re-render or an edit clears the approval (runs.ts, projects.ts, store.ts).
 */
import type { Approval, ApprovalCleared, Manifest, QaIssue } from "@ripple/core/schema";
import { blockingIssues, isQaBlocking } from "@ripple/core/qa";
import { ApiError } from "./http";
import { deriveEstimate, groupAdTree, LIFECYCLE_STAGES, type AdTree, type DeriveEstimate, type DeriveTarget, type LifecycleStage } from "./lifecycle";
import { getProjectOr404 } from "./projects";
import { activeRun } from "./runs";
import { designHash, listManifests, saveManifest } from "./store";

type M = Manifest;

export const STAGE_NOUN: Record<LifecycleStage, string> = { master: "Master", variants: "Variants", motion: "Motion", broll: "B-roll", ugc: "UGC" };
const DERIVE_TO: Partial<Record<LifecycleStage, DeriveTarget>> = { motion: "animate", broll: "broll", ugc: "ugc" };

export interface NextStep {
  stage: LifecycleStage;
  label: string;
  /** A project of this ad already at that stage: the studio opens it instead of making one. */
  existing_project_id?: string;
  /** Project the next stage is made from (derive parent; the variants source). */
  from: string;
  /** POST /api/projects/{from}/derive {to} makes it (motion / B-roll / UGC). Absent for variants (VariantsGrid). */
  derive?: DeriveTarget;
  /** What the made project's first Run is expected to cost (absent when it exists already, and for variants). */
  price?: DeriveEstimate;
}

export interface ApprovalState {
  project_id: string;
  stage: LifecycleStage;
  review_mode: "step" | "free";
  approval: Approval | null;
  /** The last approval a re-render or an edit dropped. */
  cleared: ApprovalCleared | null;
  /** There are succeeded renders to approve and no run is going. */
  can_approve: boolean;
  /** Null after the last stage (UGC). */
  next: NextStep | null;
  /** Renders Approve would approve whose QA left high-severity issues: approving needs {override: true}. */
  qa_blocking: QaBlock[];
}

/** One render that QA says needs work, with its high issues. */
export interface QaBlock {
  render_id: string;
  aspect: string;
  issues: QaIssue[];
}

/** Renders among `ids` whose QA blocks approval (high issues left after the automatic fix). */
export function qaBlocking(m: Pick<M, "renders">, ids: string[]): QaBlock[] {
  return m.renders
    .filter((r) => ids.includes(r.id) && isQaBlocking(r.qa))
    .map((r) => ({ render_id: r.id, aspect: r.variant?.aspect ?? r.aspect, issues: blockingIssues(r.qa) }));
}

const reviewModeOf = (m: M, root?: M): "step" | "free" =>
  ((m.params as { review_mode?: string }).review_mode ?? (root?.params as { review_mode?: string } | undefined)?.review_mode) === "step" ? "step" : "free";

/** Newest succeeded render per aspect: what Approve approves by default. */
export function latestRenderIds(m: Pick<M, "renders">): string[] {
  const by = new Map<string, string>();
  for (const r of m.renders) if (r.status === "succeeded") by.set(r.variant?.aspect ?? r.aspect, r.id);
  return [...by.values()];
}

/** Variants need an editable (design) static to vary; an ad without one and without variants skips the stage. */
// Variants are out of the workflow (product decision, 2026-12-03): Approve never points at them.
const variantsPossible = (_tree: AdTree, _all: M[], _from: M) => false;

/** The stage after `stage` for this ad (pure; tested). */
export function nextStageOf(stage: LifecycleStage, opts: { variants: boolean }): LifecycleStage | null {
  let i = LIFECYCLE_STAGES.indexOf(stage) + 1;
  if (LIFECYCLE_STAGES[i] === "variants" && !opts.variants) i++;
  return LIFECYCLE_STAGES[i] ?? null;
}

/** The ad's next stage after the project `m`: an existing project there, or how to make it and what it costs. */
export async function nextStep(m: M, all: M[]): Promise<NextStep | null> {
  const tree = groupAdTree(all, m.id);
  const node = tree.nodes.find((n) => n.id === m.id)!;
  // Statics (master / variant) are their own source; later stages are made the way the strip makes them (from the master).
  const fromId = node.stage === "master" || node.stage === "variants" ? m.id : tree.root_id;
  const from = all.find((x) => x.id === fromId) ?? m;
  const stage = nextStageOf(node.stage, { variants: variantsPossible(tree, all, from) });
  if (!stage) return null;
  const at = tree.nodes.filter((n) => n.stage === stage && n.id !== m.id);
  const pick = at.find((n) => n.parent_project_id === m.id && !n.legacy_broll) ?? at.find((n) => !n.legacy_broll) ?? at[0];
  const derive = DERIVE_TO[stage];
  const step: NextStep = { stage, label: STAGE_NOUN[stage], from: fromId, ...(derive ? { derive } : {}) };
  if (pick) return { ...step, existing_project_id: pick.id };
  if (derive) step.price = await deriveEstimate(from, derive, {}, all);
  return step;
}

export async function approvalState(id: string, all?: M[]): Promise<ApprovalState> {
  const m = await getProjectOr404(id);
  all ??= await listManifests();
  if (!all.some((x) => x.id === m.id)) all = [...all, m];
  const tree = groupAdTree(all, m.id);
  const root = all.find((x) => x.id === tree.root_id);
  return {
    project_id: m.id,
    stage: tree.nodes.find((n) => n.id === m.id)!.stage,
    review_mode: reviewModeOf(m, root),
    approval: m.approval ?? null,
    cleared: m.approval ? null : m.approval_cleared ?? null,
    can_approve: !activeRun(m.id) && latestRenderIds(m).length > 0,
    next: await nextStep(m, all),
    qa_blocking: qaBlocking(m, latestRenderIds(m)),
  };
}

/** POST /approve: approve the project's renders (default: newest per aspect). */
export async function approveProject(id: string, body: { render_ids?: string[]; override?: boolean } = {}): Promise<ApprovalState & { manifest: M }> {
  const m = await getProjectOr404(id);
  if (activeRun(id)) throw new ApiError(409, "run_active", "A run is in progress; approve when it finishes.");
  const ok = new Set(m.renders.filter((r) => r.status === "succeeded").map((r) => r.id));
  const render_ids = body.render_ids?.length ? body.render_ids : latestRenderIds(m);
  if (!render_ids.length) throw new ApiError(409, "nothing_to_approve", "Render it first, then approve.");
  const bad = render_ids.find((r) => !ok.has(r));
  if (bad) throw new ApiError(400, "invalid_render", `render ${bad} is not a finished render of this project`);
  // QA left high-severity issues (clipped / crammed / overlapping copy, missing CTA…): only an explicit override approves.
  const blocking = qaBlocking(m, render_ids);
  if (process.env.RIPPLE_QA_BLOCKS === "1" && blocking.length && !body.override) {
    const n = blocking.reduce((s, b) => s + b.issues.length, 0);
    throw new ApiError(409, "qa_blocking", `QA found ${n} issue${n === 1 ? "" : "s"} that need work (${blocking.map((b) => b.aspect).join(", ")}). Fix and re-render, or approve anyway.`, { qa_blocking: blocking });
  }
  const approval: Approval = {
    status: "approved", at: new Date().toISOString(), render_ids, by: "user",
    ...(m.design ? { design_hash: designHash(m.design) } : {}),
    ...(blocking.length ? { qa_override: blocking.map((b) => b.render_id) } : {}),
  };
  const { approval_cleared: _drop, ...rest } = m;
  void _drop;
  const saved = await saveManifest({ ...rest, approval });
  return { ...(await approvalState(id)), manifest: saved };
}

/** DELETE /approve: take the approval back. */
export async function unapproveProject(id: string): Promise<ApprovalState & { manifest: M }> {
  const m = await getProjectOr404(id);
  const saved = m.approval ? await saveManifest({ ...m, approval: undefined, approval_cleared: undefined }) : m;
  return { ...(await approvalState(id)), manifest: saved };
}

const STEP_GATE = process.env.RIPPLE_STEP_GATE === "1";

/**
 * Step review gate for making `to` from `parent`: in step mode the stage before it must be approved (variants count
 * only when the ad has some). Throws 409 needs_approval otherwise. Free mode: no gate.
 */
export function assertMayDerive(parent: M, to: DeriveTarget | "variants", all: M[]): void {
  // Approval marks a stage as reviewed; it never blocks making the next one (product decision, 2026-12-03).
  if (!STEP_GATE) return;
  const list = all.some((x) => x.id === parent.id) ? all : [...all, parent];
  const tree = groupAdTree(list, parent.id);
  const root = list.find((x) => x.id === tree.root_id);
  if (reviewModeOf(parent, root) !== "step") return;
  const target: LifecycleStage = to === "animate" ? "motion" : to === "variants" ? "variants" : to;
  const i = LIFECYCLE_STAGES.indexOf(target);
  let before = LIFECYCLE_STAGES[i - 1]!;
  if (before === "variants" && !tree.nodes.some((n) => n.stage === "variants")) before = "master";
  const approved = new Set(list.filter((x) => x.approval).map((x) => x.id));
  if (tree.nodes.some((n) => n.stage === before && approved.has(n.id))) return;
  throw new ApiError(409, "needs_approval", `Approve the ${STAGE_NOUN[before].toLowerCase()} first: this ad is reviewed step by step.`);
}

/**
 * Master gate: an imported master (static image, Figma SVG, competitor recreate) is not "the ad's Master" until it has
 * been rendered in every size and through the full review (layout + contrast + vision, ≈ $0.01 / aspect; the render
 * is local Hyperframes, free). Every import ends with `runMasterGate`, so QA always runs before anyone builds on it.
 *
 * State: `gateOf(m)` reads it off the manifest (newest render per aspect and its QA) plus the gate file
 * (data/projects/<id>/master-gate.json: whether a check is running / failed, and the editor's text-overflow report,
 * which counts as a high "fit" issue while the design is unchanged). Statuses:
 *   checking   import / recreate / gate render still running
 *   ready      QA passed (no high issues)
 *   needs_work high issues left (QA's blocking issues + editor overflows); Variants / Motion / B-roll / UGC refuse to
 *              derive from it (409 master_needs_work) unless {override: true}
 *   unchecked  never checked (projects made before the gate): nothing is blocked
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { blockingIssues, isQaBlocking } from "@ripple/core/qa";
import type { Manifest, QaIssue } from "@ripple/core/schema";
import { ApiError } from "./http";
import { groupAdTree } from "./lifecycle";
import { projectDir } from "./paths";
import { activeDesignNotes } from "./design-notes";
import { activeRun, isDesignProject, publish, startRun, subscribe } from "./runs";
import { designHash, loadManifest, writeFileAtomic } from "./store";

type M = Manifest;

export type GateStatus = "checking" | "ready" | "needs_work" | "unchecked";

export interface GateIssue {
  /** Render aspect the issue was found in (absent: the editor, or the whole master). */
  aspect?: string;
  element: string;
  kind: QaIssue["kind"] | "render" | "assumed_offer";
  note: string;
  source: QaIssue["source"] | "editor" | "gate" | "design";
  /** high = blocks the master; medium = a note to confirm (never blocks). */
  severity: "high" | "medium";
}

export interface MasterGate {
  project_id: string;
  status: GateStatus;
  /** Chip text: "Checking…", "Ready", "Needs work · 3 issues", "Not checked". */
  label: string;
  issues: GateIssue[];
  /** Non-blocking notes to confirm (e.g. an assumed offer); shown, never block a derive. */
  notes?: GateIssue[];
  /** What the check is doing (recreate step), while checking. */
  step?: string;
  checked_at?: string;
}

/** data/projects/<id>/master-gate.json */
export interface GateFile {
  /** A gate run is going (or was, when the server stopped mid-way: stale after 20 minutes). */
  running?: { started_at: string };
  finished_at?: string;
  /** The gate's render failed: the master can't be used as-is. */
  error?: string;
  /** The design editor's own text-overflow report for the design as it is (`design_hash`), per size on screen. */
  editor?: { design_hash: string; sizes: Record<string, string[]>; at: string };
  /** Design-quality issues (the recreate's trace check) for the design as it was checked (`design_hash`). */
  design?: { design_hash: string; issues: GateIssue[]; at: string };
}

const STALE_MS = 20 * 60_000;
const gateFile = (id: string) => path.join(projectDir(id), "master-gate.json");

export async function readGateFile(id: string): Promise<GateFile> {
  try {
    return JSON.parse(await fs.readFile(gateFile(id), "utf8")) as GateFile;
  } catch {
    return {};
  }
}

// Writes are serialised per project (the gate run and the editor's overflow reports can race).
const g = globalThis as unknown as { __rippleGateLocks?: Map<string, Promise<unknown>> };
const locks = (g.__rippleGateLocks ??= new Map());
async function updateGateFile(id: string, fn: (f: GateFile) => GateFile): Promise<GateFile> {
  const prev = locks.get(id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const f = fn(await readGateFile(id));
    await fs.mkdir(projectDir(id), { recursive: true });
    await writeFileAtomic(gateFile(id), JSON.stringify(f, null, 2));
    return f;
  });
  locks.set(id, next);
  return next;
}

const refStatus = (m: Pick<M, "params">) => (m.params as { reference?: { status?: string; step?: { n: number; of: number; label: string } } }).reference;

/** The reference recreate is still writing the master (the editor is locked meanwhile). */
export function recreating(m: Pick<M, "params">): boolean {
  const s = refStatus(m)?.status;
  return s === "analyzing" || s === "recreating";
}

/** Newest succeeded render per aspect. */
function latestRenders(m: Pick<M, "renders">) {
  const by = new Map<string, M["renders"][number]>();
  for (const r of m.renders) if (r.status === "succeeded") by.set(r.variant?.aspect ?? r.aspect, r);
  return [...by.values()];
}

/** The editor's overflow flags for the design as it is now, as high "fit" issues. */
export function editorIssues(m: Pick<M, "design">, f: Pick<GateFile, "editor">): GateIssue[] {
  if (!m.design || !f.editor || f.editor.design_hash !== designHash(m.design)) return [];
  const out: GateIssue[] = [];
  const seen = new Set<string>();
  for (const [size, ids] of Object.entries(f.editor.sizes)) {
    for (const id of ids) {
      const l = m.design.layers.find((x) => x.id === id && x.visible);
      if (!l || seen.has(`${id}@${size}`)) continue;
      seen.add(`${id}@${size}`);
      const name = l.role === "other" ? l.id : l.role;
      out.push({ aspect: size, element: `${name} text`, kind: "fit", note: `The ${name} text is bigger than its box in ${size} (editor).`, source: "editor", severity: "high" });
    }
  }
  return out;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Gate state of a master (pure; `file` is its gate file, `running` whether a gate job is going in this server). */
export function gateOf(m: M, file: GateFile = {}, o: { running?: boolean; now?: number; ignoreRecreate?: boolean } = {}): MasterGate {
  const now = o.now ?? Date.now();
  const base = { project_id: m.id };
  const ref = refStatus(m);
  const fileRunning = !!file.running && now - Date.parse(file.running.started_at) < STALE_MS;
  if ((recreating(m) && !o.ignoreRecreate) || o.running || fileRunning) {
    const step = ref?.step && recreating(m) ? `step ${ref.step.n} of ${ref.step.of}: ${ref.step.label}` : undefined;
    return { ...base, status: "checking", label: "Checking…", issues: [], ...(step ? { step } : {}) };
  }
  const issues: GateIssue[] = [];
  if (file.error) issues.push({ element: "master", kind: "render", note: `The master didn't render: ${file.error.slice(0, 300)}`, source: "gate", severity: "high" });
  const renders = latestRenders(m);
  for (const r of renders) {
    if (!isQaBlocking(r.qa)) continue;
    for (const i of blockingIssues(r.qa)) issues.push({ aspect: r.variant?.aspect ?? r.aspect, element: i.element, kind: i.kind, note: i.note, source: i.source, severity: "high" });
  }
  issues.push(...editorIssues(m, file));
  if (m.design && file.design?.design_hash === designHash(m.design)) issues.push(...file.design.issues.filter((i) => i.severity !== "medium"));
  const notes: GateIssue[] = activeDesignNotes(m).map((n) => ({ element: n.element, kind: n.kind as GateIssue["kind"], note: n.note, source: "design", severity: "medium" }));
  const withNotes = notes.length ? { notes } : {};
  const checked = renders.some((r) => r.qa) || !!file.finished_at;
  const checked_at = file.finished_at ?? renders.map((r) => r.qa?.checked_at).filter(Boolean).sort().at(-1);
  if (issues.length) return { ...base, status: "needs_work", label: `Needs work · ${plural(issues.length, "issue")}`, issues, ...withNotes, ...(checked_at ? { checked_at } : {}) };
  if (!checked) return { ...base, status: "unchecked", label: "Not checked", issues: [], ...withNotes };
  return { ...base, status: "ready", label: notes.length ? `Ready · ${plural(notes.length, "note")} to confirm` : "Ready", issues: [], ...withNotes, ...(checked_at ? { checked_at } : {}) };
}

// In-process gate jobs (the file marker covers a page reload; this covers the gap before the file is written).
const gj = globalThis as unknown as { __rippleGateJobs?: Map<string, Promise<MasterGate>> };
const jobs = (gj.__rippleGateJobs ??= new Map());

export async function masterGate(id: string): Promise<MasterGate> {
  const m = await loadManifest(id);
  if (!m) throw new ApiError(404, "not_found", `project ${id} not found`);
  return gateOf(m, await readGateFile(id), { running: jobs.has(id) });
}

/** Store the editor's overflow flags for one size of the design as it is now. Returns the new gate state. */
export async function reportEditorOverflow(id: string, size: string, layerIds: string[]): Promise<MasterGate> {
  const m = await loadManifest(id);
  if (!m) throw new ApiError(404, "not_found", `project ${id} not found`);
  if (!m.design) throw new ApiError(409, "not_design", "Only an editable design reports overflow.");
  const hash = designHash(m.design);
  const ids = [...new Set(layerIds)].filter((x) => m.design!.layers.some((l) => l.id === x)).slice(0, 50);
  const f = await updateGateFile(id, (f) => {
    const sizes = f.editor?.design_hash === hash ? { ...f.editor.sizes } : {};
    if (ids.length) sizes[size] = ids;
    else delete sizes[size];
    return { ...f, editor: { design_hash: hash, sizes, at: new Date().toISOString() } };
  });
  return gateOf(m, f, { running: jobs.has(id) });
}

/** Store design-quality issues (e.g. "reads as a trace of the reference") for the design as it is now. */
export async function setDesignIssues(id: string, design: NonNullable<M["design"]>, issues: GateIssue[]): Promise<void> {
  const hash = designHash(design);
  await updateGateFile(id, (f) => (issues.length ? { ...f, design: { design_hash: hash, issues, at: new Date().toISOString() } } : { ...f, design: undefined }));
}

/** Run a design project's compose → render → review (every aspect) and wait for it to finish. */
export async function renderAndReview(projectId: string): Promise<{ status: string; error?: string }> {
  // Another run first (the import's own generate, a user render): wait for it, then check what it left.
  while (activeRun(projectId)) await new Promise((r) => setTimeout(r, 500));
  return new Promise((resolve) => {
    let runId: string | undefined;
    const early: { run_id: string; status: string; error?: string }[] = [];
    const off = subscribe(projectId, (msg) => {
      if (msg.event !== "done") return;
      if (!runId) return void early.push(msg.data);
      if (msg.data.run_id !== runId) return;
      off();
      resolve({ status: msg.data.status, error: msg.data.error });
    });
    startRun(projectId, { type: "run" }).then(
      (id) => {
        runId = id;
        const hit = early.find((e) => e.run_id === id);
        if (hit) {
          off();
          resolve({ status: hit.status, error: hit.error });
        }
      },
      (e: Error) => {
        off();
        resolve({ status: "failed", error: e.message });
      },
    );
  });
}

export interface GateDeps {
  /** Render + review the project (tests inject; default: a normal studio run of every aspect). */
  check?: (projectId: string) => Promise<{ status: string; error?: string }>;
}

/** Mark a master as being checked right away (import routes call this before the background work starts). */
export async function markChecking(projectId: string): Promise<void> {
  await updateGateFile(projectId, (f) => ({ ...f, running: { started_at: new Date().toISOString() }, error: undefined }));
}

/**
 * Check a master: render every aspect + full review, then record the result. Never throws (a failed render becomes a
 * high "render" issue). One job per project: a second call joins the running one.
 */
export function runMasterGate(projectId: string, deps: GateDeps = {}): Promise<MasterGate> {
  const running = jobs.get(projectId);
  if (running) return running;
  const job = (async () => {
    await markChecking(projectId);
    const m0 = await loadManifest(projectId);
    if (m0) publish(projectId, { event: "manifest", data: m0 });
    let res: { status: string; error?: string };
    try {
      const m = await loadManifest(projectId);
      if (!m || !isDesignProject(m)) res = { status: "failed", error: "the import has no editable layers to render" };
      else res = await (deps.check ?? renderAndReview)(projectId);
    } catch (e) {
      res = { status: "failed", error: (e as Error).message };
    }
    const failed = res.status !== "succeeded";
    const f = await updateGateFile(projectId, (f) => ({ ...f, running: undefined, finished_at: new Date().toISOString(), error: failed ? res.error || `render ${res.status}` : undefined }));
    const m = await loadManifest(projectId);
    if (!m) throw new ApiError(404, "not_found", `project ${projectId} not found`);
    publish(projectId, { event: "manifest", data: m });
    return gateOf(m, f, { running: false, ignoreRecreate: true }); // the recreate waits on this result
  })().finally(() => jobs.delete(projectId));
  jobs.set(projectId, job);
  return job;
}

/** Fire-and-forget gate for an import (logs instead of throwing). */
export function startMasterGate(projectId: string, deps: GateDeps = {}): void {
  void runMasterGate(projectId, deps).catch((e) => console.error(`[master gate ${projectId}]`, e));
}

/**
 * The master a derive from `parent` builds on: the parent itself when it is a static (master / variant), else the
 * ad's master (lineage root).
 */
export function masterFor(parent: M, all: M[]): M {
  const list = all.some((x) => x.id === parent.id) ? all : [...all, parent];
  const tree = groupAdTree(list, parent.id);
  const node = tree.nodes.find((n) => n.id === parent.id);
  if (node && (node.stage === "master" || node.stage === "variants")) return parent;
  return list.find((x) => x.id === tree.root_id) ?? parent;
}

/**
 * Refuse to build Variants / Motion / B-roll / UGC on a master that QA says needs work (or that is still being
 * checked), unless the user overrides. 409 master_needs_work {gate} / master_checking.
 */
export async function assertMasterReady(parent: M, all: M[], o: { override?: boolean } = {}): Promise<void> {
  if (o.override || process.env.RIPPLE_QA_BLOCKS !== "1") return; // QA never blocks a derive (product decision, 2026-12-03)
  const master = masterFor(parent, all);
  const gate = gateOf(master, await readGateFile(master.id), { running: jobs.has(master.id) });
  if (gate.status === "needs_work") {
    const n = gate.issues.length;
    const what = [...new Set(gate.issues.map((i) => i.element))].slice(0, 3).join(", ");
    throw new ApiError(409, "master_needs_work", `Fix the master first: ${plural(n, "issue")}${what ? ` (${what})` : ""}. Fix and re-render it, or make it anyway.`, { gate });
  }
  if (gate.status === "checking") throw new ApiError(409, "master_checking", "The master is still being checked (render + QA, about a minute). Wait for it, or make it anyway.", { gate });
}

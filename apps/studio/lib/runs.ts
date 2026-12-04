/**
 * Run orchestration + live event bus (contracts §8). One run per project at a time.
 * Progress events are appended to data/projects/<id>/runs/<run_id>.jsonl and fanned out to
 * SSE subscribers. Each stage is executed with run({stage}) so the studio can persist and
 * push the manifest after every stage.
 */
import { EventEmitter } from "node:events";
import { withFreshGeneration } from "@ripple/core/node";
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { clearApproval, type AspectRatio, type Manifest, type ProgressEvent, type Stage } from "@ripple/core/schema";
import { BACKEND, pipelineFor } from "./backend";
import { brollCut } from "./broll-mode";
import { ApiError } from "./http";
import { regenerateBlock } from "@ripple/core/policy";
import { projectDir } from "./paths";
import { loadManifest, saveManifest } from "./store";
import { assertRequiredCopy } from "./copy-requirements";

export type RunStatus = "running" | "succeeded" | "failed" | "aborted";
export interface RunInfo {
  run_id: string;
  project_id: string;
  status: RunStatus;
  error?: string;
  kind: "run" | "regenerate";
  controller: AbortController;
}
export type BusMessage =
  | { event: "progress"; data: ProgressEvent }
  | { event: "manifest"; data: Manifest }
  | { event: "done"; data: { run_id: string; status: Exclude<RunStatus, "running">; error?: string } }
  | { event: "chat"; data: unknown }
  /** Design-editor prompt edits (lib/design-edit.ts): proposal state + progress notes while a paid edit applies. */
  | { event: "design"; data: unknown };

type Registry = { active: Map<string, RunInfo>; last: Map<string, RunInfo>; bus: EventEmitter };
const g = globalThis as unknown as { __rippleRuns?: Registry };
const reg: Registry = (g.__rippleRuns ??= { active: new Map(), last: new Map(), bus: new EventEmitter().setMaxListeners(200) });

export const activeRun = (projectId: string) => reg.active.get(projectId);
export const lastRun = (projectId: string) => reg.active.get(projectId) ?? reg.last.get(projectId);

export function subscribe(projectId: string, fn: (msg: BusMessage) => void): () => void {
  const ch = `p:${projectId}`;
  reg.bus.on(ch, fn);
  return () => reg.bus.off(ch, fn);
}
export const publish = (projectId: string, msg: BusMessage) => reg.bus.emit(`p:${projectId}`, msg);

export const runLogPath = (projectId: string, runId: string) => path.join(projectDir(projectId), "runs", `${runId}.jsonl`);

/** Studio run ids: run-<base36 time>-<6 hex>. Older core-runner logs (run-<yyyymmddhhmmss>-<4 hex>) are ignored for replay. */
const STUDIO_RUN = /^run-[0-9a-z]+-[0-9a-f]{6}$/;

/** Most recent run id on disk (for replay after a server restart). */
export async function latestRunIdOnDisk(projectId: string): Promise<string | null> {
  try {
    const dir = path.join(projectDir(projectId), "runs");
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".jsonl") && STUDIO_RUN.test(f.slice(0, -6)));
    if (!files.length) return null;
    const stats = await Promise.all(files.map(async (f) => ({ f, t: (await fs.stat(path.join(dir, f))).mtimeMs })));
    stats.sort((a, b) => b.t - a.t);
    return stats[0].f.replace(/\.jsonl$/, "");
  } catch {
    return null;
  }
}

/** `note` (chat "regenerate with a change"): appended to the asset's prompt for this regeneration only. */
export type RunRequest = { type: "run"; stage?: Stage; aspects?: AspectRatio[]; /** Rerun: every fal call makes a new result (no cache). */ fresh?: boolean } | { type: "regenerate"; assetId: string; note?: string };

/**
 * The manifest regenerate should start from: with a note, the old asset's prompt carries it so core's regenerate
 * (which copies the old input) sends the amended prompt; the superseded original keeps its own input afterwards.
 */
export function withPromptNote(m: Manifest, assetId: string, note: string | undefined): Manifest {
  const n = note?.trim();
  if (!n) return m;
  return {
    ...m,
    assets: m.assets.map((a) => (a.id === assetId && typeof a.input.prompt === "string" ? { ...a, input: { ...a.input, prompt: `${a.input.prompt} Change: ${n}` } } : a)),
  };
}

/** A V2 design-doc project (import, variant, derived master): the doc IS the composition. */
export const isDesignProject = (m: Pick<Manifest, "composition" | "design">) => m.composition.template === "design" && !!m.design;
/**
 * A static that becomes its own design master (Setup upload in Static → Motion, "Import → static", or "Make editable"
 * on a project without usable layers): a Static → Motion project marked lineage.derived_via "import" with no design
 * doc yet. Once its analyze + generate stages have succeeded, the run converts it in place
 * (pipelines/static-to-motion to-design) and continues as a design project.
 */
export const awaitsDesign = (m: Pick<Manifest, "workflow" | "composition" | "design" | "lineage">) =>
  m.workflow === "static-to-motion" && !m.design && m.composition.template !== "design" && m.lineage?.derived_via === "import";
const layersReady = (m: Manifest) => m.stages.analyze.status === "succeeded" && m.stages.generate.status === "succeeded";

/** A design project's run: validate the doc, render it, free layout QA. No analyze / generate / vision review, so zero fal calls. */
export const DESIGN_RUN_STAGES: Stage[] = ["compose", "render", "review"];

/** What would stop a design doc from rendering: visible media layers whose file is missing. */
export function designRenderProblems(m: Manifest): string[] {
  if (!m.design) return ["this project has no design document"];
  const byId = new Map(m.assets.map((a) => [a.id, a] as const));
  const out: string[] = [];
  for (const l of m.design.layers) {
    if (!l.visible || (l.kind !== "image" && l.kind !== "video") || !l.src?.revisionId) continue;
    const a = byId.get(l.src.revisionId);
    if (!a || a.status !== "succeeded" || !a.local_path) out.push(`layer ${l.id}: its media (${l.src.revisionId}) is missing`);
  }
  for (const t of m.design.audio ?? []) {
    const a = byId.get(t.revisionId);
    if (!a || !a.local_path) out.push(`audio ${t.id}: its file (${t.revisionId}) is missing`);
  }
  return out;
}

export async function startRun(projectId: string, req: RunRequest): Promise<string> {
  if (reg.active.has(projectId)) throw new ApiError(409, "run_active", "A run is already in progress for this project.");
  const manifest = await loadManifest(projectId);
  if (!manifest) throw new ApiError(404, "not_found", `project ${projectId} not found`);
  if (req.type === "regenerate") {
    const a = manifest.assets.find((x) => x.id === req.assetId);
    if (!a) throw new ApiError(404, "not_found", `asset ${req.assetId} not found`);
    const blocked = regenerateBlock(a, manifest, BACKEND.id);
    if (blocked) throw new ApiError(400, "regenerate_refused", blocked.message);
  }
  // A sample-cut B-roll project that carries the user's own video or another brand would put their words over the
  // sample footage: refuse and point at the project made from the video (the Setup tab offers it in one click).
  const cut = brollCut(manifest);
  if (cut?.mode === "sample" && cut.blocked) throw new ApiError(409, cut.blocked.type, cut.blocked.message);
  if (isDesignProject(manifest)) {
    // The copy lives in the design doc (no template compose), and nothing is analysed or generated: render only.
    if (req.type === "run" && req.stage && !DESIGN_RUN_STAGES.includes(req.stage))
      throw new ApiError(400, "design_stage", `A design project only composes, renders and checks its layout; edit its layers instead of running ${req.stage}.`);
  } else {
    // Preflight: required copy (headline, CTA…) must be there before anything runs (a regenerate also composes), so a
    // gap is reported in plain words on the Copy tab instead of as a compose failure.
    await assertRequiredCopy(manifest);
  }
  const run_id = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const info: RunInfo = { run_id, project_id: projectId, status: "running", kind: req.type, controller: new AbortController() };
  reg.active.set(projectId, info);
  // A re-render replaces what was approved: the approval goes (a short note of why stays on the manifest).
  let start = manifest;
  if (manifest.approval) {
    try {
      start = await saveManifest(clearApproval(manifest, req.type === "regenerate" ? "asset regenerated after approval" : "re-rendered after approval"));
    } catch (err) {
      reg.active.delete(projectId);
      throw err;
    }
  }
  await fs.mkdir(path.dirname(runLogPath(projectId, run_id)), { recursive: true });
  void execute(start, info, req);
  return run_id;
}

async function execute(initial: Manifest, info: RunInfo, req: RunRequest) {
  const { project_id, run_id, controller } = info;
  const logFile = runLogPath(project_id, run_id);
  let chain = Promise.resolve();
  let seq = 0;
  const onProgress = (e: ProgressEvent) => {
    // `seq` (per run, 1-based) lets SSE clients drop duplicates when a replay from disk overlaps live events.
    const ev = { ...e, project_id, run_id, ts: e.ts || new Date().toISOString(), seq: ++seq } as ProgressEvent;
    chain = chain.then(() => fs.appendFile(logFile, JSON.stringify(ev) + "\n")).catch(() => {});
    publish(project_id, { event: "progress", data: ev });
  };
  const pipeline = pipelineFor(initial.workflow);
  let m = initial;
  const persist = async (next: Manifest) => {
    m = await saveManifest({ ...next, updated_at: new Date().toISOString() });
    publish(project_id, { event: "manifest", data: m });
  };

  try {
    let stages: Stage[];
    let aspects: AspectRatio[] | undefined;
    if (req.type === "regenerate") {
      const original = m.assets.find((a) => a.id === req.assetId);
      let next = await pipeline.regenerateAsset(withPromptNote(m, req.assetId, req.note), req.assetId, { onProgress, signal: controller.signal });
      if (original && req.note) next = { ...next, assets: next.assets.map((a) => (a.id === original.id ? { ...a, input: original.input } : a)) };
      // regenerateAsset rebuilds dependants itself but does not touch stage state; without this the generate stage
      // stays "stale" after a successful regenerate + compose + render and the UI keeps saying "out of date".
      if (!next.assets.some((a) => a.invalidated && a.status !== "superseded")) {
        next = { ...next, stages: { ...next.stages, generate: { ...next.stages.generate, status: "succeeded", finished_at: new Date().toISOString(), error: undefined } } };
      }
      await persist(next);
      stages = ["compose", "render", "review"];
    } else {
      stages = req.stage ? [req.stage] : isDesignProject(m) ? DESIGN_RUN_STAGES : ["analyze", "generate", "compose", "render", "review"];
      aspects = req.aspects;
    }
    let design = isDesignProject(m);
    if (design) stages = stages.filter((s) => DESIGN_RUN_STAGES.includes(s));
    const queue = [...stages];
    while (queue.length) {
      const stage = queue.shift()!;
      if (design && stage === "compose") await persist(await composeDesign(m, run_id, onProgress));
      else {
        const go = () => pipeline.run(m, { stage, aspects, onProgress, signal: controller.signal });
        await persist(await (req.type === "run" && req.fresh ? withFreshGeneration(go) : go()));
      }
      // A static upload turns into editable layers as soon as its layers exist; the rest of the run renders the doc.
      if (!design && (stage === "analyze" || stage === "generate") && awaitsDesign(m) && layersReady(m)) {
        try {
          const { convertInPlace } = await import("./design-import");
          m = await convertInPlace(project_id);
          publish(project_id, { event: "manifest", data: m });
          onProgress({ project_id, run_id, ts: "", stage, status: "progress", message: `editable: ${m.design!.layers.length} layers read off the static; the rest of the run renders the design` } as ProgressEvent);
          design = true;
          const rest = queue.filter((s) => DESIGN_RUN_STAGES.includes(s));
          queue.splice(0, queue.length, ...rest);
        } catch (err) {
          // Not fatal: the project keeps the Static → Motion path and the studio offers "Make editable" to retry.
          onProgress({ project_id, run_id, ts: "", stage, status: "progress", message: `Couldn't turn the static into editable layers: ${errorText(err)}` } as ProgressEvent);
        }
      }
    }
    info.status = "succeeded";
  } catch (err) {
    const e = err as Error & { manifest?: Manifest };
    info.status = e.name === "AbortError" ? "aborted" : "failed";
    info.error = errorText(err);
    if (e.manifest) {
      // The failed stage shows this text in the studio; core copies err.message, which fal errors can leave blank.
      const stages = Object.fromEntries(Object.entries(e.manifest.stages).map(([k, s]) => [k, s.status === "failed" && !s.error?.trim() ? { ...s, error: info.error } : s]));
      await persist({ ...e.manifest, stages: stages as Manifest["stages"] }).catch(() => {});
    }
    console.error(`[run ${run_id}]`, info.error, err);
  } finally {
    await chain;
    reg.active.delete(project_id);
    reg.last.set(project_id, info);
    publish(project_id, { event: "done", data: { run_id, status: info.status as Exclude<RunStatus, "running">, error: info.error } });
  }
}

/** Compose for a design project: validation only (the doc compiles at render time). Fails with the missing media. */
async function composeDesign(m: Manifest, run_id: string, onProgress: (e: ProgressEvent) => void): Promise<Manifest> {
  const ts = () => new Date().toISOString();
  const ev = (status: ProgressEvent["status"], extra: Partial<ProgressEvent> = {}) => onProgress({ project_id: m.id, run_id, ts: ts(), stage: "compose", status, ...extra } as ProgressEvent);
  const started_at = ts();
  ev("started");
  const problems = designRenderProblems(m);
  if (problems.length) {
    const error = `The design can't render yet: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ""}`;
    ev("failed", { error });
    throw Object.assign(new Error(error), { manifest: { ...m, stages: { ...m.stages, compose: { ...m.stages.compose, status: "failed", started_at, finished_at: ts(), error } } } });
  }
  ev("progress", { message: `design doc: ${m.design!.layers.length} layers checked, renders as-is (no generation)` });
  ev("completed", { progress: 1 });
  return { ...m, stages: { ...m.stages, compose: { ...m.stages.compose, status: "succeeded", started_at, finished_at: ts(), error: undefined } } };
}

export async function readRunLog(projectId: string, runId: string): Promise<ProgressEvent[]> {
  try {
    const raw = await fs.readFile(runLogPath(projectId, runId), "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ProgressEvent);
  } catch {
    return [];
  }
}

/** Never an empty error: fal client errors can carry their detail in `body` with a blank message. */
export function errorText(err: unknown): string {
  const e = err as { message?: string; name?: string; status?: number; body?: unknown } | undefined;
  if (e?.message?.trim()) return e.message;
  const body = e?.body as { detail?: unknown } | undefined;
  const detail = body?.detail ?? body;
  const d = typeof detail === "string" ? detail : detail ? JSON.stringify(detail).slice(0, 400) : "";
  return [e?.name && e.name !== "Error" ? e.name : "", e?.status ? `HTTP ${e.status}` : "", d].filter(Boolean).join(" · ") || "Unknown error (see the server log)";
}

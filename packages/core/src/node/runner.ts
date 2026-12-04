/** Pipeline runner (contracts §7): analyze → generate → compose → render, saving the manifest after each stage. */
import { STAGES, type AspectRatio, type Manifest, type Pipeline, type ProgressEvent, type RunOptions, type Stage, type Workflow } from "../schema";
import { abortError, isAbortError } from "./fal";
import { regenerateAsset } from "./regenerate";
import { appendEvent, newRunId, saveManifest } from "./store";

export interface StageContext {
  runId: string;
  signal: AbortSignal;
  aspects: AspectRatio[];
  dataDir?: string;
  /** Emit a `progress` event (project_id, run_id, ts and stage are filled in). */
  emit(e: { message?: string; progress?: number; asset_id?: string; render_id?: string; cache_hit?: boolean; cost_usd?: number }): void;
  /** Throws AbortError if the run was aborted. Call between fal calls. */
  throwIfAborted(): void;
}
export type StageFn = (manifest: Manifest, ctx: StageContext) => Promise<Manifest>;

export interface PipelineDefinition {
  id: string;
  workflow: Workflow;
  stages: Partial<Record<Stage, StageFn>>;
  /** Custom regenerate (e.g. to rebuild dependants). Default: core regenerateAsset (dependants only invalidated). */
  regenerate?: (manifest: Manifest, assetId: string, ctx: StageContext) => Promise<Manifest>;
}

export function definePipeline(def: { id: string; workflow?: Workflow; stages: Partial<Record<Stage, StageFn>>; regenerate?: PipelineDefinition["regenerate"] }): PipelineDefinition {
  if (!def.id) throw new Error("definePipeline: id required");
  for (const k of Object.keys(def.stages)) if (!STAGES.includes(k as Stage)) throw new Error(`definePipeline: unknown stage ${k}`);
  return { id: def.id, workflow: def.workflow ?? (def.id as Workflow), stages: def.stages, regenerate: def.regenerate };
}

export interface RunPipelineOptions extends Partial<Pick<RunOptions, "stage" | "aspects">> {
  onProgress?: RunOptions["onProgress"];
  signal?: AbortSignal;
  runId?: string;
  dataDir?: string;
  /** Persist the manifest after each stage and append events to runs/<run_id>.jsonl (default true). */
  persist?: boolean;
}

const now = () => new Date().toISOString();

function makeCtx(m: Manifest, stage: Stage, o: RunPipelineOptions, runId: string, emitEvent: (e: ProgressEvent) => void): StageContext {
  const signal = o.signal ?? new AbortController().signal;
  return {
    runId,
    signal,
    aspects: o.aspects ?? m.aspect_ratios,
    dataDir: o.dataDir,
    emit: (e) => emitEvent({ project_id: m.id, run_id: runId, ts: now(), stage, status: "progress", ...e }),
    throwIfAborted: () => {
      if (signal.aborted) throw abortError();
    },
  };
}

/** Run one stage or all four in order. Returns the final manifest; rejects (AbortError or the stage error) after marking the stage failed and saving. */
export async function runPipeline(pipeline: PipelineDefinition, manifest: Manifest, o: RunPipelineOptions = {}): Promise<Manifest> {
  const runId = o.runId ?? newRunId();
  const persist = o.persist ?? true;
  let log: Promise<unknown> = Promise.resolve();
  const emit = (e: ProgressEvent) => {
    o.onProgress?.(e);
    if (persist) log = log.then(() => appendEvent(e.project_id, runId, e, o.dataDir)).catch(() => undefined);
  };
  const save = async (m: Manifest) => (persist ? saveManifest(m, o.dataDir) : m);
  const stages = o.stage ? [o.stage] : STAGES;
  let m = manifest;
  try {
    return await runStages();
  } finally {
    await log;
  }

  async function runStages(): Promise<Manifest> {
  for (const stage of stages) {
    const fn = pipeline.stages[stage];
    const ev = (status: ProgressEvent["status"], extra: Partial<ProgressEvent> = {}) => emit({ project_id: m.id, run_id: runId, ts: now(), stage, status, ...extra });
    if (!fn) {
      ev("skipped", { message: "no handler" });
      continue;
    }
    if (o.signal?.aborted) {
      m = await save(setStage(m, stage, { status: "failed", finished_at: now(), error: "aborted" }));
      ev("failed", { error: "aborted" });
      throw abortError();
    }
    m = await save(setStage(m, stage, { status: "running", started_at: now(), finished_at: undefined, error: undefined }));
    ev("started");
    try {
      const out = await fn(m, makeCtx(m, stage, o, runId, emit));
      m = await save(setStage(out, stage, { status: "succeeded", finished_at: now(), error: undefined }));
      ev("completed", { progress: 1 });
    } catch (e) {
      const msg = isAbortError(e) ? "aborted" : e instanceof Error ? e.message : String(e);
      // Keep any partial work a stage attached to the error (e.g. failed render records).
      const partial = (e as { manifest?: Manifest }).manifest;
      m = await save(setStage(partial ?? m, stage, { status: "failed", finished_at: now(), error: msg }));
      ev("failed", { error: msg });
      // Hand the failed-state manifest (partial work included) to callers that persist themselves (persist: false).
      if (e && typeof e === "object") (e as { manifest?: Manifest }).manifest = m;
      throw e;
    }
  }
  return m;
  }
}

function setStage(m: Manifest, stage: Stage, patch: Partial<Manifest["stages"][Stage]>): Manifest {
  return { ...m, stages: { ...m.stages, [stage]: { ...m.stages[stage], ...patch } } };
}

/**
 * Adapt a definition to the `Pipeline` interface of contracts §7 (what pipelines/<workflow> default-exports).
 *
 * Persistence: with the default `persist: true`, `run` saves the manifest after every stage and appends
 * runs/<run_id>.jsonl itself. A server that persists on its own (wrapping onProgress, writing the manifest it gets
 * back) should pass `persist: false` so the two writers never race; then it must save:
 * - the resolved manifest of `run` / `regenerateAsset`, and
 * - on rejection, `e.manifest` when present (failed-stage state, failed render records, and paid assets made
 *   before the failure, e.g. a regenerated asset whose dependants failed to rebuild). `regenerateAsset` never
 *   persists, whatever `persist` says.
 */
export function asPipeline(def: PipelineDefinition, base: { dataDir?: string; persist?: boolean } = {}): Pipeline {
  return {
    workflow: def.workflow,
    run: (manifest, opts) => runPipeline(def, manifest, { ...base, ...opts }),
    async regenerateAsset(manifest, assetId, opts) {
      const ctx = makeCtx(manifest, "generate", { ...base, signal: opts.signal }, newRunId(), opts.onProgress);
      if (def.regenerate) return def.regenerate(manifest, assetId, ctx);
      const r = await regenerateAsset(manifest, assetId, { dataDir: base.dataDir, signal: opts.signal, onProgress: (message) => ctx.emit({ message }) });
      ctx.emit({ asset_id: r.asset.id, cache_hit: false, cost_usd: r.asset.cost_usd ?? 0, message: `regenerated ${assetId}` });
      return r.manifest;
    },
  };
}

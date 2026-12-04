/**
 * Mock implementation of the `Pipeline` interface (contracts §7). It honours the real rules —
 * input hashing, a shared cache, invalidation through `depends_on`, regenerate lineage — but
 * "generates" by cutting placeholder media out of fixtures/reference-ads with ffmpeg and
 * sleeping for a plausible fal latency. Swap it out in lib/backend.ts.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { canonicalJson, inputHash, invalidateAssets, sha256Hex } from "@ripple/core";
import { ASPECTS, ROOT_FILE } from "@ripple/core/schema";
import type { Asset, AspectRatio, Manifest, Pipeline, ProgressEvent, RenderRecord, RunOptions, Stage, Workflow } from "@ripple/core/schema";
import { DATA_DIR, projectDir } from "../paths";
import { writeFileAtomic } from "../store";
import { extFor, produce, renderPlaceholder } from "./media";
import { WORKFLOW_DEFS, type Ctx, type Spec, type WorkflowDef } from "./workflows";

const CACHE_DIR = path.join(DATA_DIR, "cache", "mock");
/** Placeholder render price per billed unit (pricing TBD, contracts §5). */
const RENDER_UNIT_USD = 0.002;
const RENDER_TIER = 1.5;

type Emit = (e: Omit<ProgressEvent, "project_id" | "run_id" | "ts">) => void;
type Outcome = "skipped" | "cache" | "generated";

interface CacheEntry {
  endpoint_id: string;
  input_hash: string;
  output_url: string | null;
  output?: unknown;
  media?: Asset["media"];
  local_file?: string;
  cost_usd?: number;
  created_at: string;
}

const now = () => new Date().toISOString();
const hex = (n = 3) => randomBytes(n).toString("hex");
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(abortError())), { once: true });
  });
function abortError() {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}
const checkAbort = (s: AbortSignal) => {
  if (s.aborted) throw abortError();
};
const defaultSeed = (key: string) => parseInt(sha256Hex(key).slice(0, 8), 16) % 2_147_483_647;
const keyOf = (role: string, scene?: string) => `${role}#${scene ?? ""}`;

function makeCtx(state: { m: Manifest }): Ctx {
  return {
    get m() {
      return state.m;
    },
    active: (role, sceneId) =>
      state.m.assets.find((a) => a.role === role && (a.scene_id ?? undefined) === sceneId && a.status !== "superseded"),
  };
}

async function readCache(hash: string): Promise<CacheEntry | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(CACHE_DIR, `${hash}.json`), "utf8"));
  } catch {
    return null;
  }
}

/** Make sure the asset for `spec` exists and is valid. Mutates state.m (with fresh objects). */
async function ensure(
  state: { m: Manifest },
  spec: Spec,
  opts: { force?: boolean; signal: AbortSignal },
): Promise<{ asset: Asset; outcome: Outcome }> {
  const ctx = makeCtx(state);
  const existing = ctx.active(spec.role, spec.scene_id);
  const input: Record<string, unknown> = { ...spec.input };
  if (spec.seeded) {
    input.seed = opts.force ? randomInt(1, 2_147_483_647) : (existing?.seed ?? defaultSeed(`${state.m.id}:${keyOf(spec.role, spec.scene_id)}`));
  } else if (opts.force) {
    input._nonce = randomInt(1, 2_147_483_647);
  } else if (existing && typeof existing.input._nonce === "number") {
    input._nonce = existing.input._nonce;
  }
  const hash = inputHash(spec.endpoint_id, input);

  if (!opts.force && existing && existing.status === "succeeded" && !existing.invalidated && existing.input_hash === hash) {
    return { asset: existing, outcome: "skipped" };
  }

  const id = `${spec.role}-${spec.scene_id ?? "x"}-${hex()}`;
  const ext = extFor(spec.source);
  const localRel = `assets/${id}.${ext}`;
  const localAbs = path.join(projectDir(state.m.id), localRel);
  const started = Date.now();
  let entry = opts.force ? null : await readCache(hash);
  const cacheHit = !!entry;

  if (!entry) {
    checkAbort(opts.signal);
    const [lo, hi] = spec.latency;
    await sleep(lo + Math.random() * (hi - lo), opts.signal);
    const cacheFile = path.join(CACHE_DIR, "files", `${hash}.${ext}`);
    let media: Asset["media"];
    if (spec.source.type === "text") {
      await writeFileAtomic(cacheFile, JSON.stringify(spec.output ?? null, null, 2));
      media = { content_type: "application/json" };
    } else {
      media = await produce(spec.source, cacheFile);
    }
    entry = {
      endpoint_id: spec.endpoint_id,
      input_hash: hash,
      output_url: spec.kind === "text" ? null : `mock-fal://${hash.slice(0, 16)}.${ext}`,
      output: spec.output,
      media,
      local_file: cacheFile,
      cost_usd: spec.cost,
      created_at: now(),
    };
    await writeFileAtomic(path.join(CACHE_DIR, `${hash}.json`), JSON.stringify(entry, null, 2));
  }
  if (entry.local_file) {
    await fs.mkdir(path.dirname(localAbs), { recursive: true });
    await fs.copyFile(entry.local_file, localAbs);
  }

  const asset: Asset = {
    id,
    kind: spec.kind,
    role: spec.role,
    scene_id: spec.scene_id,
    endpoint_id: spec.endpoint_id,
    input,
    input_hash: hash,
    seed: spec.seeded ? (input.seed as number) : undefined,
    references: spec.references ?? [],
    depends_on: spec.depends_on,
    output_url: entry.output_url,
    output: entry.output,
    local_path: entry.local_file ? localRel : undefined,
    media: entry.media,
    cost_usd: cacheHit ? 0 : (entry.cost_usd ?? 0),
    latency_ms: cacheHit ? 0 : Date.now() - started,
    status: "succeeded",
    cache_hit: cacheHit,
    created_at: now(),
    parent_asset_id: existing?.id,
    invalidated: false,
  };

  let m = state.m;
  const assets = m.assets.map((a) => (existing && a.id === existing.id ? { ...a, status: "superseded" as const } : a));
  assets.push(asset);
  m = {
    ...m,
    assets,
    scenes: m.scenes.map((s) => ({ ...s, asset_ids: existing ? s.asset_ids.map((x) => (x === existing.id ? id : x)) : s.asset_ids })),
    composition: {
      ...m.composition,
      bindings: Object.fromEntries(Object.entries(m.composition.bindings).map(([k, v]) => [k, existing && v === existing.id ? id : v])),
    },
  };
  if (existing) m = invalidateAssets(m, [`asset:${existing.id}`]).manifest;
  state.m = m;
  return { asset, outcome: cacheHit ? "cache" : "generated" };
}

function syncSceneAssets(m: Manifest): Manifest {
  return {
    ...m,
    scenes: m.scenes.map((s) => ({
      ...s,
      asset_ids: m.assets.filter((a) => a.scene_id === s.id && a.status !== "superseded").map((a) => a.id),
    })),
  };
}

function resolveComposition(m: Manifest, def: WorkflowDef) {
  const c = m.brief.approved_copy;
  const variables: Record<string, string | number | boolean> = {};
  for (const k of ["headline", "subhead", "body", "cta_text", "cta_url", "offer", "disclosure"] as const) {
    const v = c[k];
    if (v) variables[k] = v;
  }
  for (const [k, v] of Object.entries(m.brand.colors)) variables[`brand_${k}`] = v;
  Object.assign(variables, def.extras(m));
  const ctx = makeCtx({ m });
  const bindings: Record<string, string> = {};
  for (const [variable, [role, scene]] of Object.entries(def.bindings(m))) {
    const a = ctx.active(role, scene);
    if (a) bindings[variable] = a.id;
  }
  const template_hash = sha256Hex(`${def.template}@mock-1`);
  return { variables, bindings, template_hash };
}

function bundleHash(m: Manifest, aspect: AspectRatio): string {
  const { composition } = m;
  const media = Object.fromEntries(Object.entries(composition.bindings).map(([k, id]) => [k, m.assets.find((a) => a.id === id)?.input_hash ?? id]));
  return sha256Hex(canonicalJson({ t: composition.template_hash ?? null, aspect, v: composition.variables, o: composition.aspect_overrides[aspect] ?? {}, media }));
}

function setStage(m: Manifest, stage: Stage, patch: Partial<Manifest["stages"][Stage]>): Manifest {
  return { ...m, stages: { ...m.stages, [stage]: { ...m.stages[stage], ...patch } } };
}

// ---------------------------------------------------------------------------
// Stages
// ---------------------------------------------------------------------------

async function analyze(state: { m: Manifest }, def: WorkflowDef, emit: Emit, signal: AbortSignal) {
  emit({ stage: "analyze", status: "started", message: "Reading brief and references" });
  const spec = def.analysis(makeCtx(state));
  const r = await ensure(state, spec, { signal });
  const prevScenes = new Map(state.m.scenes.map((s) => [s.id, s]));
  state.m = syncSceneAssets({
    ...state.m,
    analysis: { ...(r.asset.output as object), source_asset_id: r.asset.id },
    scenes: def.scenes(state.m).map((s) => ({ ...s, asset_ids: prevScenes.get(s.id)?.asset_ids ?? [] })),
  });
  if (r.outcome === "skipped") {
    emit({ stage: "analyze", status: "skipped", message: "Brief unchanged — reusing analysis", asset_id: r.asset.id });
  } else {
    emit({ stage: "analyze", status: "progress", progress: 1, asset_id: r.asset.id, cache_hit: r.outcome === "cache", cost_usd: r.asset.cost_usd, message: `${spec.role.replace(/_/g, " ")} ${r.outcome === "cache" ? "(cache)" : "written"}` });
    emit({ stage: "analyze", status: "completed", message: `${state.m.scenes.length} scenes planned` });
  }
}

async function generate(state: { m: Manifest }, def: WorkflowDef, emit: Emit, signal: AbortSignal) {
  emit({ stage: "generate", status: "started", message: "Checking cache and invalidations" });
  const builders = def.media(state.m);
  const ctx = makeCtx(state);
  const tally = { generated: 0, cache: 0, skipped: 0 };
  for (let i = 0; i < builders.length; i++) {
    checkAbort(signal);
    const spec = builders[i](ctx);
    const r = await ensure(state, spec, { signal });
    tally[r.outcome]++;
    if (r.outcome !== "skipped") {
      emit({
        stage: "generate",
        status: "progress",
        progress: (i + 1) / builders.length,
        asset_id: r.asset.id,
        cache_hit: r.outcome === "cache",
        cost_usd: r.asset.cost_usd,
        message: `${spec.role.replace(/_/g, " ")}${spec.scene_id ? ` · ${spec.scene_id}` : ""} ${r.outcome === "cache" ? "from cache" : `via ${spec.endpoint_id}`}`,
      });
    }
  }
  state.m = syncSceneAssets(state.m);
  if (tally.generated + tally.cache === 0) {
    emit({ stage: "generate", status: "skipped", message: `All ${tally.skipped} assets valid — nothing to generate` });
  } else {
    emit({ stage: "generate", status: "completed", message: `${tally.generated} generated · ${tally.cache} from cache · ${tally.skipped} reused` });
  }
}

async function compose(state: { m: Manifest }, def: WorkflowDef, emit: Emit, signal: AbortSignal) {
  emit({ stage: "compose", status: "started", message: `Template ${def.template}` });
  const stale = state.m.assets.filter((a) => a.status !== "superseded" && a.invalidated);
  if (stale.length) throw new Error(`${stale.length} invalidated asset(s) must be regenerated before compose`);
  const next = resolveComposition(state.m, def);
  const prev = state.m.composition;
  const unchanged =
    state.m.stages.compose.status === "succeeded" &&
    prev.template_hash === next.template_hash &&
    canonicalJson(prev.variables) === canonicalJson(next.variables) &&
    canonicalJson(prev.bindings) === canonicalJson(next.bindings);
  if (unchanged) {
    emit({ stage: "compose", status: "skipped", message: "Composition unchanged" });
    return;
  }
  state.m = { ...state.m, composition: { ...prev, template: def.template, ...next, updated_at: now() } };
  const aspects = state.m.aspect_ratios;
  for (let i = 0; i < aspects.length; i++) {
    checkAbort(signal);
    const a = aspects[i];
    await sleep(250 + Math.random() * 250, signal);
    const vars = { ...state.m.composition.variables, ...(state.m.composition.aspect_overrides[a] ?? {}) };
    for (const [k, id] of Object.entries(state.m.composition.bindings)) {
      const asset = state.m.assets.find((x) => x.id === id);
      if (asset?.local_path) vars[k] = `assets/gen/${path.basename(asset.local_path)}`;
    }
    await writeFileAtomic(path.join(projectDir(state.m.id), "build", ASPECTS[a].slug, "variables.json"), JSON.stringify(vars, null, 2));
    emit({ stage: "compose", status: "progress", progress: (i + 1) / aspects.length, message: `${a} bundle ${bundleHash(state.m, a).slice(0, 8)}` });
  }
  emit({ stage: "compose", status: "completed", message: `${Object.keys(next.bindings).length} media bindings · ${Object.keys(next.variables).length} variables` });
}

async function render(state: { m: Manifest }, def: WorkflowDef, emit: Emit, signal: AbortSignal, only?: AspectRatio[]) {
  const aspects = only?.length ? only : state.m.aspect_ratios;
  emit({ stage: "render", status: "started", message: `${aspects.length} aspect${aspects.length > 1 ? "s" : ""} · Hyperframes (mock)` });
  let rendered = 0;
  for (let i = 0; i < aspects.length; i++) {
    checkAbort(signal);
    const aspect = aspects[i];
    const bh = bundleHash(state.m, aspect);
    const reuse = state.m.renders.find((r) => r.aspect === aspect && r.bundle_hash === bh && r.status === "succeeded");
    if (reuse) {
      emit({ stage: "render", status: "progress", progress: (i + 1) / aspects.length, render_id: reuse.id, cache_hit: true, cost_usd: 0, message: `${aspect} unchanged — reusing ${reuse.id}` });
      continue;
    }
    const { width, height, slug } = ASPECTS[aspect];
    const id = `render-${slug}-${hex()}`;
    const rel = `renders/${id}.mp4`;
    const thumbRel = `renders/${id}.jpg`;
    const dir = projectDir(state.m.id);
    const started = Date.now();
    await sleep(700 + Math.random() * 700, signal);
    const { duration } = await renderPlaceholder(def.render(state.m, aspect), width, height, path.join(dir, rel), path.join(dir, thumbRel));
    const billed = Math.ceil(duration * 10) / 10;
    const url = (r: string) => `/api/projects/${state.m.id}/files/${r}`;
    const variables = { ...state.m.composition.variables, ...(state.m.composition.aspect_overrides[aspect] ?? {}) };
    const latency = Date.now() - started;
    const rec: RenderRecord = {
      id,
      aspect,
      status: "succeeded",
      backend: "local",
      endpoint_id: "mock/hyperframes-render",
      input: {
        project_url: `https://mock.invalid/bundles/${slug}-${bh.slice(0, 12)}.zip`,
        composition: ROOT_FILE[aspect],
        width,
        height,
        fps: 30,
        quality: "standard",
        format: "mp4",
        variables,
        strict_variables: true,
      },
      bundle_hash: bh,
      output: {
        video: { url: url(rel), width, height, duration, fps: 30, content_type: "video/mp4" },
        thumbnail: { url: url(thumbRel) },
        render_time_seconds: latency / 1000,
        billed_output_seconds: billed,
      },
      local_path: rel,
      cost_usd: Math.round(billed * RENDER_TIER * RENDER_UNIT_USD * 10000) / 10000,
      latency_ms: latency,
      created_at: now(),
    };
    state.m = { ...state.m, renders: [...state.m.renders, rec] };
    rendered++;
    emit({ stage: "render", status: "progress", progress: (i + 1) / aspects.length, render_id: id, cost_usd: rec.cost_usd, message: `${aspect} rendered · ${billed}s · ${(latency / 1000).toFixed(1)}s wall` });
  }
  if (rendered === 0) emit({ stage: "render", status: "skipped", message: "All renders up to date" });
  else emit({ stage: "render", status: "completed", message: `${rendered} render${rendered > 1 ? "s" : ""} ready` });
}

// ---------------------------------------------------------------------------
// Pipeline objects
// ---------------------------------------------------------------------------

function wrapEmit(m: Manifest, onProgress: RunOptions["onProgress"]): Emit {
  return (e) => onProgress({ project_id: m.id, run_id: "", ts: now(), ...e } as ProgressEvent);
}

async function runStage(state: { m: Manifest }, def: WorkflowDef, stage: Stage, opts: RunOptions) {
  const emit = wrapEmit(state.m, opts.onProgress);
  state.m = setStage(state.m, stage, { status: "running", started_at: now(), finished_at: undefined, error: undefined });
  try {
    if (stage === "analyze") await analyze(state, def, emit, opts.signal);
    else if (stage === "generate") await generate(state, def, emit, opts.signal);
    else if (stage === "compose") await compose(state, def, emit, opts.signal);
    else if (stage === "review") {
      emit({ stage: "review", status: "started" });
      emit({ stage: "review", status: "skipped", message: "QA runs on real renders only (mock backend)" });
    }
    else await render(state, def, emit, opts.signal, opts.aspects);
    state.m = setStage(state.m, stage, { status: "succeeded", finished_at: now() });
  } catch (err) {
    const aborted = (err as Error).name === "AbortError";
    state.m = setStage(state.m, stage, { status: "failed", finished_at: now(), error: aborted ? "aborted" : (err as Error).message });
    emit({ stage, status: "failed", error: aborted ? "aborted" : (err as Error).message });
    (err as Error & { manifest?: Manifest }).manifest = state.m;
    throw err;
  }
}

function mockPipeline(workflow: Workflow): Pipeline {
  const def = WORKFLOW_DEFS[workflow];
  return {
    workflow,
    async run(manifest, opts) {
      const state = { m: manifest };
      const stages: Stage[] = opts.stage ? [opts.stage] : ["analyze", "generate", "compose", "render", "review"];
      for (const s of stages) await runStage(state, def, s, opts);
      return { ...state.m, updated_at: now() };
    },
    async regenerateAsset(manifest, assetId, opts) {
      const state = { m: manifest };
      const target = manifest.assets.find((a) => a.id === assetId);
      if (!target) throw new Error(`asset ${assetId} not found`);
      if (target.status === "superseded") throw new Error(`asset ${assetId} is superseded; regenerate the current version`);
      const emit = wrapEmit(manifest, opts.onProgress);
      emit({ stage: "generate", status: "started", message: `Regenerating ${target.role.replace(/_/g, " ")}${target.scene_id ? ` · ${target.scene_id}` : ""}` });
      state.m = setStage(state.m, "generate", { status: "running", started_at: now(), finished_at: undefined, error: undefined });
      try {
        const ctx = makeCtx(state);
        let spec: Spec | undefined;
        const analysisSpec = def.analysis(ctx);
        if (analysisSpec.role === target.role && analysisSpec.scene_id === target.scene_id) spec = analysisSpec;
        else spec = def.media(state.m).map((b) => b(ctx)).find((s) => s.role === target.role && s.scene_id === target.scene_id);
        if (!spec) throw new Error(`no generator for ${target.role}`);
        const r = await ensure(state, spec, { force: true, signal: opts.signal });
        emit({ stage: "generate", status: "progress", progress: 0.5, asset_id: r.asset.id, cost_usd: r.asset.cost_usd, cache_hit: false, message: `${target.role.replace(/_/g, " ")} regenerated · seed ${r.asset.seed ?? "n/a"} · lineage ${target.id} → ${r.asset.id}` });
        if (spec === analysisSpec) {
          state.m = syncSceneAssets({ ...state.m, analysis: { ...(r.asset.output as object), source_asset_id: r.asset.id }, scenes: state.m.scenes });
        }
        // Dependants were invalidated by ensure(); regenerate them now (contracts §7).
        const dependants = state.m.assets.filter((a) => a.invalidated && a.status !== "superseded");
        for (const b of def.media(state.m)) {
          checkAbort(opts.signal);
          const s = b(ctx);
          if (!dependants.some((d) => d.role === s.role && d.scene_id === s.scene_id)) continue;
          const d = await ensure(state, s, { signal: opts.signal });
          if (d.outcome !== "skipped") {
            emit({ stage: "generate", status: "progress", asset_id: d.asset.id, cost_usd: d.asset.cost_usd, cache_hit: d.outcome === "cache", message: `dependant ${s.role.replace(/_/g, " ")}${s.scene_id ? ` · ${s.scene_id}` : ""} refreshed` });
          }
        }
        state.m = syncSceneAssets(setStage(state.m, "generate", { status: "succeeded", finished_at: now() }));
        state.m = setStage(setStage(state.m, "compose", { status: "stale" }), "render", { status: "stale" });
        emit({ stage: "generate", status: "completed", message: "Regeneration complete" });
        return { ...state.m, updated_at: now() };
      } catch (err) {
        const aborted = (err as Error).name === "AbortError";
        state.m = setStage(state.m, "generate", { status: "failed", finished_at: now(), error: aborted ? "aborted" : (err as Error).message });
        emit({ stage: "generate", status: "failed", error: aborted ? "aborted" : (err as Error).message });
        (err as Error & { manifest?: Manifest }).manifest = state.m;
        throw err;
      }
    },
  };
}

export const mockPipelines: Record<Workflow, Pipeline> = {
  "static-to-motion": mockPipeline("static-to-motion"),
  "localized-broll": mockPipeline("localized-broll"),
  ugc: mockPipeline("ugc"),
};

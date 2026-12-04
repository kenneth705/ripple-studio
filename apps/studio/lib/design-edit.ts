/**
 * Design-doc editing on the server: direct ops (PATCH design/ops), undo / redo, and prompt edits on a selection
 * (POST design/edit → proposal, POST design/edit/apply → run it). Routing lives in lib/design-edit-plan.ts (pure).
 *
 * Every committed edit is ONE `design_history` entry (capped at 50) plus a snapshot of the design before it in
 * data/projects/<id>/design-undo.json, so one undo reverts one edit, however many ops or paid jobs it took.
 * Paid jobs (image edits, regenerations) run in the background; progress goes out as SSE `design` events and the
 * final manifest as a `manifest` event. fal calls go through @ripple/core's generate/uploadFile (input-hash cache,
 * FAL_KEY from the environment only).
 */
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { decideLogo, regionStats } from "@ripple/core/legibility";
import { generate, newAssetId, regenerateAsset, resolveBrandFile, uploadFile } from "@ripple/core/node";
import { canRegenerate } from "@ripple/core/policy";
import type { Asset, Manifest } from "@ripple/core/schema";
import { applyDesignOps, describeDesignOp, resolveVariant, RIPPLE_SIZES, type CampaignDesign, type DesignOp, type DesignOpInput, type DesignSize } from "@ripple/design";
import { BACKEND } from "./backend";
import { ApiError } from "./http";
import { callLlm, extractJson, type LlmReply } from "./llm";
import { DATA_DIR, REPO_ROOT, projectDir } from "./paths";
import { getProjectOr404 } from "./projects";
import { activeRun, publish, withPromptNote } from "./runs";
import { saveManifest, writeFileAtomic } from "./store";
import {
  DESIGN_EDIT_PROMPT_VERSION,
  DesignEditIntent,
  EditRequest,
  IMAGE_EDIT_ENDPOINT,
  IMAGE_EDIT_USD,
  LOGO_UPSCALE_ENDPOINT,
  LOGO_UPSCALE_USD,
  designEditSystemPrompt,
  designEditUserPrompt,
  isLogoQualityPrompt,
  mockIntent,
  planEdit,
  resolveSelection,
  viewOf,
  type EditPlan,
  type EditRect,
  type MediaJob,
  type PlanAsset,
  type ResolvedSelection,
} from "./design-edit-plan";

export const HISTORY_CAP = 50;
/** Prompt edits use the chat model (conversational latency); override with RIPPLE_DESIGN_EDIT_MODEL. */
export const designEditModel = () => process.env.RIPPLE_DESIGN_EDIT_MODEL ?? process.env.RIPPLE_STUDIO_CHAT_MODEL ?? "anthropic/claude-sonnet-5";

const now = () => new Date().toISOString();

// ---------------------------------------------------------------------------------------------------------------
// Per-project lock + sidecar files
// ---------------------------------------------------------------------------------------------------------------

const g = globalThis as unknown as { __rippleDesignLocks?: Map<string, Promise<unknown>>; __rippleDesignJobs?: Map<string, string> };
const locks = (g.__rippleDesignLocks ??= new Map());
/** project id → proposal id of the paid edit applying right now. */
const jobs = (g.__rippleDesignJobs ??= new Map());

function withLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(projectId) ?? Promise.resolve();
  const next = prev.then(fn);
  locks.set(projectId, next.catch(() => {}));
  return next;
}

interface UndoEntry {
  at: string;
  label: string;
  /** The design before (undo) / after (redo) this edit. */
  design: CampaignDesign;
  ops: unknown[];
}
interface UndoFile {
  undo: UndoEntry[];
  redo: UndoEntry[];
}
const undoFile = (id: string) => path.join(projectDir(id), "design-undo.json");

async function readJsonFile<T>(file: string, empty: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw e;
  }
}

export interface DesignState {
  manifest: Manifest;
  can_undo: boolean;
  can_redo: boolean;
  undo_label?: string;
  redo_label?: string;
}

async function stateOf(m: Manifest): Promise<DesignState> {
  const u = await readJsonFile<UndoFile>(undoFile(m.id), { undo: [], redo: [] });
  return { manifest: m, can_undo: u.undo.length > 0, can_redo: u.redo.length > 0, undo_label: u.undo.at(-1)?.label, redo_label: u.redo.at(-1)?.label };
}

export async function designState(projectId: string): Promise<DesignState> {
  return stateOf(await getProjectOr404(projectId));
}

function assertEditable(m: Manifest): asserts m is Manifest & { design: CampaignDesign } {
  if (!m.design) throw new ApiError(404, "no_design", "This project has no design document.");
  if (activeRun(m.id)) throw new ApiError(409, "run_active", "A run is in progress; edit the design when it finishes.");
}

/**
 * The one way the design changes: apply ops (validated by design-ops) to the CURRENT design, add any new assets,
 * append one history entry, snapshot the previous design for undo, clear redo. Throws 400 on invalid ops.
 */
export async function commitDesign(projectId: string, ops: DesignOpInput[], label: string, newAssets: Asset[] = []): Promise<DesignState> {
  return withLock(projectId, async () => {
    const m = await getProjectOr404(projectId);
    assertEditable(m);
    let next: CampaignDesign;
    try {
      next = applyDesignOps(m.design, ops);
    } catch (e) {
      throw new ApiError(400, "invalid_ops", (e as Error).message.slice(0, 600));
    }
    const at = now();
    const saved = await saveManifest({
      ...m,
      updated_at: at,
      assets: [...m.assets, ...newAssets],
      design: next,
      design_history: [...m.design_history, { at, ops: ops as unknown[], label }].slice(-HISTORY_CAP),
    });
    const u = await readJsonFile<UndoFile>(undoFile(projectId), { undo: [], redo: [] });
    await writeFileAtomic(undoFile(projectId), JSON.stringify({ undo: [...u.undo, { at, label, design: m.design, ops }].slice(-HISTORY_CAP), redo: [] } satisfies UndoFile));
    publish(projectId, { event: "manifest", data: saved });
    return stateOf(saved);
  });
}

/**
 * "Add the other sizes": a design project made for one size gets every Ripple size (9:16, 4:5, 1:1). Nothing is
 * generated: each new size is the master's automatic layout (packages/design reflow.ts) until it is edited.
 */
export async function addAllSizes(projectId: string): Promise<DesignState> {
  return withLock(projectId, async () => {
    const m = await getProjectOr404(projectId);
    assertEditable(m);
    const have = new Set<string>(m.aspect_ratios);
    const want = RIPPLE_SIZES.filter((s) => !have.has(s));
    if (!want.length) return stateOf(m);
    const order = ["9:16", "4:5", "1:1", "16:9"];
    const aspect_ratios = [...m.aspect_ratios, ...want].sort((a, b) => order.indexOf(a) - order.indexOf(b)) as Manifest["aspect_ratios"];
    const saved = await saveManifest({ ...m, aspect_ratios, updated_at: now() });
    publish(projectId, { event: "manifest", data: saved });
    return stateOf(saved);
  });
}

/** Undo (or redo) the last committed design edit. 409 when there is nothing to undo. */
export async function stepHistory(projectId: string, dir: "undo" | "redo"): Promise<DesignState> {
  return withLock(projectId, async () => {
    const m = await getProjectOr404(projectId);
    assertEditable(m);
    const u = await readJsonFile<UndoFile>(undoFile(projectId), { undo: [], redo: [] });
    const from = dir === "undo" ? u.undo : u.redo;
    const entry = from.at(-1);
    if (!entry) throw new ApiError(409, `nothing_to_${dir}`, `Nothing to ${dir}.`);
    const restored = applyDesignOps(entry.design, []); // re-validate the snapshot
    const back: UndoEntry = { ...entry, design: m.design };
    const history =
      dir === "undo"
        ? m.design_history.filter((h) => h.at !== entry.at)
        : [...m.design_history, { at: entry.at, ops: entry.ops, label: entry.label }].slice(-HISTORY_CAP);
    const saved = await saveManifest({ ...m, updated_at: now(), design: restored, design_history: history });
    const next: UndoFile = dir === "undo" ? { undo: u.undo.slice(0, -1), redo: [...u.redo, back] } : { undo: [...u.undo, back].slice(-HISTORY_CAP), redo: u.redo.slice(0, -1) };
    await writeFileAtomic(undoFile(projectId), JSON.stringify(next));
    publish(projectId, { event: "manifest", data: saved });
    return stateOf(saved);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Prompt edits: proposals
// ---------------------------------------------------------------------------------------------------------------

export type EditProposalState = "pending" | "applying" | "applied" | "dismissed" | "failed";
export interface EditProposal {
  id: string;
  created_at: string;
  prompt: string;
  selection: ResolvedSelection;
  plan: EditPlan;
  state: EditProposalState;
  /** fal endpoint · model that read the prompt, and that call's cost. */
  model: string;
  llm_cost_usd: number;
  prompt_version: string;
  result?: string;
  error?: string;
  /** What the applied edit actually spent on fal. */
  spent_usd?: number;
}

const proposalsFile = (id: string) => path.join(projectDir(id), "design-edits.json");
const loadProposals = (id: string) => readJsonFile<{ proposals: EditProposal[] }>(proposalsFile(id), { proposals: [] });

async function updateProposal(projectId: string, pid: string, patch: Partial<EditProposal>): Promise<EditProposal> {
  return withLock(`edits:${projectId}`, async () => {
    const f = await loadProposals(projectId);
    const p = f.proposals.find((x) => x.id === pid);
    if (!p) throw new ApiError(404, "not_found", "no such proposal");
    Object.assign(p, patch);
    await writeFileAtomic(proposalsFile(projectId), JSON.stringify(f, null, 2));
    publish(projectId, { event: "design", data: { proposal: p } });
    return p;
  });
}

function planAssets(m: Manifest): PlanAsset[] {
  return m.assets
    .filter((a) => a.status === "succeeded" && !a.invalidated)
    .map((a) => ({ id: a.id, kind: a.kind, role: a.role, can_regenerate: canRegenerate(a, m, BACKEND.id), cost_usd: a.cost_usd, duration_s: a.media?.duration_s }));
}

export type LlmFn = (opts: { system: string; prompt: string }) => Promise<LlmReply>;

/** Read the prompt (LLM via fal openrouter/router, or the mock), route it, store and return the proposal. */
export async function proposeEdit(projectId: string, raw: unknown, deps: { llm?: LlmFn } = {}): Promise<EditProposal> {
  const req = EditRequest.parse(raw);
  const m = await getProjectOr404(projectId);
  if (!m.design) throw new ApiError(404, "no_design", "This project has no design document.");
  const selection = resolveSelection(m.design, req.selection);
  const assets = planAssets(m);
  let intent: DesignEditIntent;
  let model = "mock";
  let cost = 0;
  const brandLogo = !!(await brandLogoFiles(m));
  const picked = selection.layerIds.map((lid) => m.design!.layers.find((l) => l.id === lid)).filter((l) => !!l);
  const logoOnly = picked.some((l) => l.role === "logo" && l.kind === "image") && (picked.every((l) => l.role === "logo" || l.role === "plate") || /\blogo\b/i.test(req.prompt));
  if (logoOnly && isLogoQualityPrompt(req.prompt)) {
    // "Make the logo crisper": deterministic, no model needed (the planner turns it into the brand logo swap).
    intent = { kind: "edit", ops: [], media: [], reply: "" };
    model = "rule · logo quality";
  } else if (!deps.llm && BACKEND.id === "mock") {
    intent = mockIntent(m.design, selection, req.prompt);
  } else {
    const palette = Object.values(m.brand.colors ?? {}).filter((c): c is string => typeof c === "string").join(", ");
    const llm: LlmFn = deps.llm ?? ((o) => callLlm({ ...o, model: designEditModel(), maxTokens: 3000, temperature: 0.2 }));
    const r = await llm({ system: designEditSystemPrompt(), prompt: designEditUserPrompt({ design: m.design, selection, assets, request: req.prompt, palette }) });
    model = `${r.endpoint_id} · ${r.model}`;
    cost = r.cost_usd ?? 0;
    let parsed: unknown;
    try {
      parsed = extractJson(r.text);
    } catch {
      parsed = { kind: "question", reply: r.text.trim().slice(0, 600) || "I could not read that; say it another way?" };
    }
    const p = DesignEditIntent.safeParse(parsed);
    intent = p.success ? p.data : { kind: "question", reply: "I could not turn that into an edit; can you say it another way?" };
  }
  const plan = planEdit({ design: m.design, selection, intent, assets, request: req.prompt, brandLogo });
  const proposal: EditProposal = {
    id: `edit-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    created_at: now(),
    prompt: req.prompt,
    selection,
    plan,
    state: plan.ops.length || plan.jobs.length ? "pending" : "dismissed",
    model,
    llm_cost_usd: cost,
    prompt_version: DESIGN_EDIT_PROMPT_VERSION,
  };
  await withLock(`edits:${projectId}`, async () => {
    const f = await loadProposals(projectId);
    f.proposals = [...f.proposals, proposal].slice(-100);
    await writeFileAtomic(proposalsFile(projectId), JSON.stringify(f, null, 2));
  });
  return proposal;
}

export async function dismissEdit(projectId: string, pid: string): Promise<EditProposal> {
  return updateProposal(projectId, pid, { state: "dismissed" });
}

/**
 * Apply a pending proposal. Free (ops-only) edits commit now and return the new state; paid ones start in the
 * background (state "applying", SSE `design` events) and commit as one history entry when every job is done.
 */
export async function applyEdit(projectId: string, pid: string, deps: { runJob?: JobRunner } = {}): Promise<{ proposal: EditProposal; state?: DesignState }> {
  const f = await loadProposals(projectId);
  const p = f.proposals.find((x) => x.id === pid);
  if (!p) throw new ApiError(404, "not_found", "no such proposal");
  if (p.state !== "pending") throw new ApiError(409, "not_pending", `proposal is ${p.state}`);
  const m = await getProjectOr404(projectId);
  assertEditable(m);
  if (!p.plan.jobs.length) {
    const state = await commitDesign(projectId, p.plan.ops, p.prompt);
    const proposal = await updateProposal(projectId, pid, { state: "applied", result: "Applied.", spent_usd: 0 });
    return { proposal, state };
  }
  if (jobs.has(projectId)) throw new ApiError(409, "edit_active", "Another edit is still applying; try again when it finishes.");
  jobs.set(projectId, pid);
  const proposal = await updateProposal(projectId, pid, { state: "applying" });
  void runPaidEdit(projectId, proposal, deps.runJob ?? runJob)
    .catch(async (e) => {
      await updateProposal(projectId, pid, { state: "failed", error: (e as Error).message.slice(0, 500) }).catch(() => {});
    })
    .finally(() => jobs.delete(projectId));
  return { proposal };
}

const note = (projectId: string, pid: string, message: string) => publish(projectId, { event: "design", data: { proposal_id: pid, message } });

async function runPaidEdit(projectId: string, p: EditProposal, run: JobRunner): Promise<void> {
  const ops: DesignOpInput[] = [...p.plan.ops];
  const added: Asset[] = [];
  for (const job of p.plan.jobs) {
    const m = await getProjectOr404(projectId);
    if (!m.design) throw new Error("the design was removed");
    note(projectId, p.id, jobMessage(job));
    const out = await run(m as Manifest & { design: CampaignDesign }, job, { onProgress: (msg) => note(projectId, p.id, msg) });
    ops.push(out.op);
    added.push(...out.assets);
  }
  // New assets land with the ops in one commit: one history entry, one undo.
  await commitDesign(projectId, ops, p.prompt, added);
  const spent = Math.round(added.filter((a) => !a.cache_hit).reduce((s, a) => s + (a.cost_usd ?? 0), 0) * 100) / 100;
  await updateProposal(projectId, p.id, { state: "applied", result: `${p.plan.jobs.length} media edit${p.plan.jobs.length > 1 ? "s" : ""} applied${ops.length > p.plan.jobs.length ? " with design changes" : ""}.`, spent_usd: spent });
}

function jobMessage(job: MediaJob): string {
  switch (job.type) {
    case "logo_swap":
      return "Swapping in the brand's master logo…";
    case "logo_upscale":
      return "Upscaling the logo with Topaz…";
    case "image_edit":
      return `Editing the ${job.layerId} image with Nano Banana Pro${job.crop ? " (marqueed part)" : ""}…`;
    case "plate_edit":
      return `Editing the background${job.rect ? " region" : ""} with Nano Banana Pro…`;
    case "video_regenerate":
      return `Regenerating the ${job.layerId} clip…`;
    case "audio_regenerate":
      return `Regenerating the ${job.audioId} track…`;
  }
}

export async function listEdits(projectId: string): Promise<EditProposal[]> {
  return (await loadProposals(projectId)).proposals;
}

/** Short undo label for direct ops. */
export function opsLabel(ops: DesignOp[]): string {
  return ops.length === 1 ? describeDesignOp(ops[0]!) : `${ops.length} changes`;
}

// ---------------------------------------------------------------------------------------------------------------
// Media jobs
// ---------------------------------------------------------------------------------------------------------------

export type JobRunner = (m: Manifest & { design: CampaignDesign }, job: MediaJob, o: { onProgress: (msg: string) => void }) => Promise<{ op: DesignOpInput; assets: Asset[] }>;

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

function localAsset(o: { id: string; kind: Asset["kind"]; role: string; endpoint: string; input: Record<string, unknown>; local_path: string; width: number; height: number; parent?: string; references?: string[] }): Asset {
  return {
    id: o.id,
    kind: o.kind,
    role: o.role,
    endpoint_id: o.endpoint,
    input: o.input,
    input_hash: sha({ endpoint: o.endpoint, input: o.input }),
    references: o.references ?? [],
    depends_on: [],
    output_url: null,
    local_path: o.local_path,
    media: { width: o.width, height: o.height, content_type: "image/png" },
    latency_ms: 0,
    status: "succeeded",
    cache_hit: false,
    created_at: now(),
    parent_asset_id: o.parent,
    invalidated: false,
  } as Asset;
}

/** Frame-percent rect of a family → pixel rect inside a layer's source image (object-fit cover/contain, centred). */
export function frameRectToImage(
  rect: EditRect,
  layer: { box: EditRect; fit: "cover" | "contain" },
  frame: { width: number; height: number },
  image: { width: number; height: number },
): { left: number; top: number; width: number; height: number } | null {
  const bx = (layer.box.x / 100) * frame.width;
  const by = (layer.box.y / 100) * frame.height;
  const bw = (layer.box.w / 100) * frame.width;
  const bh = (layer.box.h / 100) * frame.height;
  const s = layer.fit === "cover" ? Math.max(bw / image.width, bh / image.height) : Math.min(bw / image.width, bh / image.height);
  const ox = bx + (bw - image.width * s) / 2;
  const oy = by + (bh - image.height * s) / 2;
  const x0 = Math.max(0, ((rect.x / 100) * frame.width - ox) / s);
  const y0 = Math.max(0, ((rect.y / 100) * frame.height - oy) / s);
  const x1 = Math.min(image.width, (((rect.x + rect.w) / 100) * frame.width - ox) / s);
  const y1 = Math.min(image.height, (((rect.y + rect.h) / 100) * frame.height - oy) / s);
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  return { left: Math.floor(x0), top: Math.floor(y0), width: Math.ceil(x1 - x0), height: Math.ceil(y1 - y0) };
}

function pad(r: { left: number; top: number; width: number; height: number }, by: number, img: { width: number; height: number }) {
  const px = Math.round(Math.max(r.width, r.height) * by);
  const left = Math.max(0, r.left - px);
  const top = Math.max(0, r.top - px);
  return { left, top, width: Math.min(img.width, r.left + r.width + px) - left, height: Math.min(img.height, r.top + r.height + px) - top, pad: px };
}

/** Output aspects of fal-ai/nano-banana-pro/edit (besides "auto"). */
const EDIT_ASPECTS = ["21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16", "4:1", "1:4", "8:1", "1:8"] as const;

/** Padding that brings w×h (plus a relative margin) to the nearest supported aspect, centred. */
export function letterbox(w: number, h: number, margin = 0) {
  const m = Math.round(Math.max(w, h) * margin);
  const bw = w + 2 * m;
  const bh = h + 2 * m;
  const r = bw / bh;
  const ratio = [...EDIT_ASPECTS].sort((a, b) => {
    const v = (s: string) => Math.abs(Math.log(Number(s.split(":")[0]) / Number(s.split(":")[1]) / r));
    return v(a) - v(b);
  })[0]!;
  const t = Number(ratio.split(":")[0]) / Number(ratio.split(":")[1]);
  const width = t >= r ? Math.round(bh * t) : bw;
  const height = t >= r ? bh : Math.round(bw / t);
  const left = Math.floor((width - w) / 2);
  const top = Math.floor((height - h) / 2);
  return { ratio, width, height, left, top, right: width - w - left, bottom: height - h - top };
}

/** Key a flat #00FF00 backdrop to alpha (soft edge + green spill removal). */
function chromaKey(buf: Buffer): Buffer {
  for (let i = 0; i < buf.length; i += 4) {
    const r = buf[i]!, gr = buf[i + 1]!, b = buf[i + 2]!;
    const d = gr - Math.max(r, b);
    if (d > 30) {
      const a = Math.max(0, Math.min(255, 255 - (d - 30) * 4));
      buf[i + 3] = Math.min(buf[i + 3]!, a);
      buf[i + 1] = Math.max(r, b);
    }
  }
  return buf;
}

/** Paste `patch` (RGBA) into `base` (RGBA) at (left, top); the outer `feather` px blend linearly into the original. */
function paste(base: Buffer, bw: number, patch: Buffer, region: { left: number; top: number; width: number; height: number }, feather: number, replaceAlpha: boolean) {
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const edge = Math.min(x, y, region.width - 1 - x, region.height - 1 - y);
      const k = feather > 0 ? Math.min(1, edge / feather) : 1;
      const pi = (y * region.width + x) * 4;
      const bi = ((region.top + y) * bw + region.left + x) * 4;
      if (replaceAlpha && k >= 1) {
        for (let c = 0; c < 4; c++) base[bi + c] = patch[pi + c]!;
        continue;
      }
      for (let c = 0; c < 4; c++) base[bi + c] = Math.round(base[bi + c]! * (1 - k) + patch[pi + c]! * k);
    }
  }
}

/** The real job runner: image edits via Nano Banana Pro, regenerations via core's regenerateAsset. */
export const runJob: JobRunner = async (m, job, o) => {
  const dir = projectDir(m.id);
  const source = m.assets.find((a) => a.id === job.assetId);
  if (!source?.local_path) throw new Error(`asset ${job.assetId} has no local file`);

  if (job.type === "video_regenerate" || job.type === "audio_regenerate") {
    if (BACKEND.id === "mock") throw new Error("regeneration needs the fal backend (RIPPLE_BACKEND is mock)");
    const res = await regenerateAsset(withPromptNote(m, job.assetId, job.note), job.assetId, { dataDir: DATA_DIR, projectId: m.id, onProgress: o.onProgress });
    // Keep the original asset as it was (undo points back at it): only the new generation is added.
    const asset = { ...res.asset, depends_on: source.depends_on };
    return job.type === "video_regenerate"
      ? { op: { op: "replaceSrc", layerId: job.layerId, revisionId: asset.id }, assets: [asset] }
      : { op: { op: "setAudio", id: job.audioId, audio: { revisionId: asset.id } }, assets: [asset] };
  }

  if (job.type === "logo_swap") return swapBrandLogo(m, job, source);
  if (job.type === "logo_upscale") return upscaleLogo(m, job, source, o);

  const abs = path.join(dir, source.local_path);
  const meta = await sharp(abs).metadata();
  const img = { width: meta.width ?? 0, height: meta.height ?? 0 };
  if (!img.width || !img.height) throw new Error(`cannot read ${source.local_path}`);
  const alpha = meta.hasAlpha === true;
  const view = viewOf(m.design, job.family, job.size);
  const layer = view.layers.find((l) => l.id === job.layerId);
  if (!layer) throw new Error(`layer ${job.layerId} is gone`);
  const want = job.type === "image_edit" ? job.crop : job.rect;
  const inner = want ? frameRectToImage(want, { box: layer.box, fit: layer.fit }, view.base, img) : null;
  // Context around a region (the model sees what it blends into); the context border is feathered back in.
  const region = inner ? pad(inner, job.type === "plate_edit" ? 0.15 : 0.06, img) : { left: 0, top: 0, width: img.width, height: img.height, pad: 0 };
  const editsDir = path.join(dir, "assets", "design", "edits");
  await fs.mkdir(editsDir, { recursive: true });

  // Letterbox the crop to the nearest aspect the model can output (a 6:1 logo would come back squashed), with a
  // margin so edges never touch the border; the same box is cut out of the result.
  const box = letterbox(region.width, region.height, alpha ? 0.08 : 0);
  let crop = sharp(abs)
    .extract({ left: region.left, top: region.top, width: region.width, height: region.height })
    .extend({ top: box.top, bottom: box.bottom, left: box.left, right: box.right, ...(alpha ? { background: { r: 0, g: 255, b: 0, alpha: 1 } } : { extendWith: "mirror" as const }) });
  if (alpha) crop = crop.flatten({ background: "#00ff00" });
  let cropBuf = await crop.png().toBuffer();
  // Small sources (a 600 px logo) give the model too little to work with: enlarge to ~1.5K on the long side first.
  const longSide = Math.max(box.width, box.height);
  if (longSide < 1536) cropBuf = await sharp(cropBuf).resize(Math.round((box.width * 1536) / longSide), Math.round((box.height * 1536) / longSide), { kernel: "lanczos3" }).png().toBuffer();
  const cropSha = createHash("sha256").update(cropBuf).digest("hex").slice(0, 16);
  const cropFile = path.join(editsDir, `src-${cropSha}.png`);
  await fs.writeFile(cropFile, cropBuf);

  const keep = job.keep ?? "Edit only what is asked. Keep the exact composition, framing, scale, colours and proportions of everything else, and keep all text and letterforms exactly as they are, letter for letter";
  const prompt = `${job.prompt.trim().replace(/[.\s]+$/, "")}. ${keep}${alpha ? ". Keep the flat pure green (#00FF00) background exactly as it is, with nothing else on it" : ""}.`;
  let editFile: string;
  const added: Asset[] = [];
  if (BACKEND.id === "mock") {
    // Mock: a visibly tinted copy, no fal call.
    editFile = path.join(editsDir, `mock-${cropSha}.png`);
    await sharp(cropBuf).modulate({ hue: 40, saturation: 1.3 }).png().toFile(editFile);
  } else {
    o.onProgress("Uploading the source to fal…");
    const url = await uploadFile(cropFile, { dataDir: DATA_DIR }, "image/png");
    o.onProgress("Nano Banana Pro is editing (about 25 s)…");
    const edit = await generate(
      {
        endpoint_id: IMAGE_EDIT_ENDPOINT,
        input: { prompt, image_urls: [url], num_images: 1, output_format: "png", resolution: "2K", aspect_ratio: box.ratio, _source_sha: cropSha },
        role: "design_edit",
        kind: "image",
        parent_asset_id: source.id,
        references: [source.id],
      },
      { projectId: m.id, dataDir: DATA_DIR, manifest: m, pricing: () => IMAGE_EDIT_USD, onProgress: o.onProgress },
    );
    if (!edit.local_path) throw new Error("the edit returned no file");
    added.push(edit);
    editFile = path.join(dir, edit.local_path);
  }

  // Back to the region's exact size, keyed if the source had alpha, pasted into the full source.
  const padded = await sharp(editFile).resize(box.width, box.height, { fit: "fill" }).png().toBuffer();
  let patch: Buffer = await sharp(padded).extract({ left: box.left, top: box.top, width: region.width, height: region.height }).ensureAlpha().raw().toBuffer();
  if (alpha) patch = chromaKey(patch);
  const base = await sharp(abs).ensureAlpha().raw().toBuffer();
  paste(base, img.width, patch, region, inner ? region.pad : 0, alpha);
  const outId = newAssetId(source.role);
  const rel = `assets/design/edits/${outId}.png`;
  await sharp(base, { raw: { width: img.width, height: img.height, channels: 4 } }).png().toFile(path.join(dir, rel));

  let maskId: string | undefined;
  if (job.type === "plate_edit" && inner) {
    maskId = newAssetId("edit_mask");
    const maskRel = `assets/design/edits/${maskId}.png`;
    const rectSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${img.width}" height="${img.height}"><rect width="100%" height="100%" fill="black"/><rect x="${inner.left}" y="${inner.top}" width="${inner.width}" height="${inner.height}" fill="white"/></svg>`;
    await sharp(Buffer.from(rectSvg)).png().toFile(path.join(dir, maskRel));
    added.push(localAsset({ id: maskId, kind: "mask", role: "edit_mask", endpoint: "local:design-mask", input: { source_asset: source.id, family: job.family, rect: job.rect, pixels: inner }, local_path: maskRel, width: img.width, height: img.height, parent: source.id, references: [source.id] }));
  }
  const edited = added.find((a) => a.role === "design_edit");
  added.push(
    localAsset({
      id: outId,
      kind: "image",
      role: source.role,
      endpoint: "local:design-edit",
      input: { source_asset: source.id, edit_asset: edited?.id ?? (BACKEND.id === "mock" ? "mock" : undefined), mask_asset: maskId, region: inner ? { ...region } : null, prompt, keyed: alpha },
      local_path: rel,
      width: img.width,
      height: img.height,
      parent: source.id,
      references: [source.id, ...(edited ? [edited.id] : []), ...(maskId ? [maskId] : [])],
    }),
  );
  return { op: { op: "replaceSrc", layerId: job.layerId, revisionId: outId }, assets: added };
};

// ---------------------------------------------------------------------------------------------------------------
// Logo quality: brand logo swap (free) / Topaz upscale (no brand logo file)
// ---------------------------------------------------------------------------------------------------------------

const KIT_DIR = () => path.join(REPO_ROOT, "packages/compositions/brand");

/** Absolute paths of the project brand's master logo files, or null when the brand has none on disk. */
export async function brandLogoFiles(m: Pick<Manifest, "brand">): Promise<{ primary: string; inverse?: string } | null> {
  const resolve = async (rel: string | undefined) => {
    if (!rel || /(^|\/)none\.png$/.test(rel)) return undefined;
    try {
      const abs = resolveBrandFile(rel, { kitDir: KIT_DIR(), dataDir: DATA_DIR });
      await fs.access(abs);
      return abs;
    } catch {
      return undefined;
    }
  };
  const primary = await resolve(m.brand.logo_asset);
  const inverse = await resolve(m.brand.logo_asset_inverse);
  if (!primary && !inverse) return null;
  return { primary: (primary ?? inverse)!, ...(primary && inverse ? { inverse } : {}) };
}

/**
 * Luminance stats of what sits under a layer box in a family: the lowest full-frame picture (the plate) cropped to
 * the box, else the design's background colour.
 */
async function backingUnder(m: Manifest & { design: CampaignDesign }, layerId: string, family: Parameters<typeof resolveVariant>[1], size?: DesignSize) {
  const view = viewOf(m.design, family, size);
  const layer = view.layers.find((l) => l.id === layerId);
  if (!layer) throw new Error(`layer ${layerId} is gone`);
  const under = view.layers
    .filter((l) => l.visible && l.z < layer.z && l.kind === "image" && l.src?.revisionId && l.box.w >= 95 && l.box.h >= 95)
    .sort((a, b) => b.z - a.z)[0];
  const asset = under ? m.assets.find((a) => a.id === under.src!.revisionId) : undefined;
  if (under && asset?.local_path) {
    const abs = path.join(projectDir(m.id), asset.local_path);
    const { data, info } = await sharp(abs).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const px = frameRectToImage(layer.box, { box: under.box, fit: under.fit }, view.base, { width: info.width, height: info.height });
    if (px) return regionStats(data, info.width, info.height, info.channels, { x: px.left, y: px.top, w: px.width, h: px.height });
  }
  const c = m.design.background.color;
  const { data, info } = await sharp({ create: { width: 8, height: 8, channels: 3, background: c } }).raw().toBuffer({ resolveWithObject: true });
  return regionStats(data, info.width, info.height, info.channels, { x: 0, y: 0, w: 8, h: 8 });
}

/** Free: the brand kit's master logo (brand or inverse colourway, by the measured backing) replaces the layer src. */
async function swapBrandLogo(m: Manifest & { design: CampaignDesign }, job: Extract<MediaJob, { type: "logo_swap" }>, source: Asset): Promise<{ op: DesignOpInput; assets: Asset[] }> {
  const files = await brandLogoFiles(m);
  if (!files) throw new Error("this brand has no logo file to swap in");
  const stats = await backingUnder(m, job.layerId, job.family, job.size);
  const pick = files.inverse ? decideLogo(stats, { brand: m.brand.colors.primary ?? "#000000" }) : { tone: "brand" as const, contrast: 0, backing: false };
  const file = pick.tone === "inverse" && files.inverse ? files.inverse : files.primary;
  const outId = newAssetId(source.role);
  const rel = `assets/design/edits/${outId}.png`;
  await fs.mkdir(path.join(projectDir(m.id), "assets", "design", "edits"), { recursive: true });
  // SVG logos rasterise at a high density; PNGs are copied pixel for pixel (trimmed so `contain` fills the box).
  const img = /\.svg$/i.test(file) ? sharp(file, { density: 600 }).resize({ width: 2000, withoutEnlargement: false }) : sharp(file);
  const info = await img.trim({ threshold: 1 }).png().toFile(path.join(projectDir(m.id), rel)).catch(() => (/\.svg$/i.test(file) ? sharp(file, { density: 600 }) : sharp(file)).png().toFile(path.join(projectDir(m.id), rel)));
  const brandRel = pick.tone === "inverse" ? m.brand.logo_asset_inverse : m.brand.logo_asset;
  const asset = localAsset({
    id: outId,
    kind: "image",
    role: source.role,
    endpoint: "local:brand-logo",
    input: { source_asset: source.id, brand_file: brandRel ?? path.basename(file), tone: pick.tone, backing_contrast: pick.contrast, backing_mean_luminance: Math.round(stats.mean * 1000) / 1000 },
    local_path: rel,
    width: info.width,
    height: info.height,
    parent: source.id,
    references: [source.id],
  });
  return { op: { op: "replaceSrc", layerId: job.layerId, revisionId: outId }, assets: [asset] };
}

/** No brand logo file: Topaz upscale (Text Refine) of the current logo; the alpha is upscaled locally and re-applied. */
async function upscaleLogo(m: Manifest & { design: CampaignDesign }, job: Extract<MediaJob, { type: "logo_upscale" }>, source: Asset, o: { onProgress: (msg: string) => void }): Promise<{ op: DesignOpInput; assets: Asset[] }> {
  const dir = projectDir(m.id);
  const abs = path.join(dir, source.local_path!);
  const meta = await sharp(abs).metadata();
  const w = meta.width ?? 0, h = meta.height ?? 0;
  if (!w || !h) throw new Error(`cannot read ${source.local_path}`);
  const factor = Math.max(1, Math.min(4, Math.ceil(2000 / Math.max(w, h))));
  const editsDir = path.join(dir, "assets", "design", "edits");
  await fs.mkdir(editsDir, { recursive: true });
  const added: Asset[] = [];
  let upFile: string;
  if (BACKEND.id === "mock" || factor === 1) {
    upFile = path.join(editsDir, `mock-up-${source.id}.png`);
    await sharp(abs).resize(w * factor, h * factor, { kernel: "lanczos3" }).png().toFile(upFile);
  } else {
    // Flatten on white for the upscaler; alpha comes back from the source (lanczos) below.
    const flat = path.join(editsDir, `src-up-${source.id}.png`);
    await sharp(abs).flatten({ background: "#ffffff" }).png().toFile(flat);
    o.onProgress("Uploading the logo to fal…");
    const url = await uploadFile(flat, { dataDir: DATA_DIR }, "image/png");
    o.onProgress("Topaz is upscaling the logo…");
    const up = await generate(
      { endpoint_id: LOGO_UPSCALE_ENDPOINT, input: { image_url: url, model: "Text Refine", upscale_factor: factor, output_format: "png", face_enhancement: false }, role: "logo_upscale", kind: "image", parent_asset_id: source.id, references: [source.id] },
      { projectId: m.id, dataDir: DATA_DIR, manifest: m, pricing: () => LOGO_UPSCALE_USD, onProgress: o.onProgress },
    );
    if (!up.local_path) throw new Error("the upscale returned no file");
    added.push(up);
    upFile = path.join(dir, up.local_path);
  }
  const W = w * factor, H = h * factor;
  let out = sharp(upFile).resize(W, H, { fit: "fill" }).removeAlpha();
  if (meta.hasAlpha) {
    const alpha = await sharp(abs).ensureAlpha().extractChannel(3).resize(W, H, { kernel: "lanczos3" }).raw().toBuffer();
    out = out.joinChannel(alpha, { raw: { width: W, height: H, channels: 1 } });
  }
  const outId = newAssetId(source.role);
  const rel = `assets/design/edits/${outId}.png`;
  await out.png().toFile(path.join(dir, rel));
  const upAsset = added.find((a) => a.role === "logo_upscale");
  added.push(localAsset({ id: outId, kind: "image", role: source.role, endpoint: "local:logo-upscale", input: { source_asset: source.id, upscale_asset: upAsset?.id ?? "mock", factor }, local_path: rel, width: W, height: H, parent: source.id, references: [source.id, ...(upAsset ? [upAsset.id] : [])] }));
  return { op: { op: "replaceSrc", layerId: job.layerId, revisionId: outId }, assets: added };
}

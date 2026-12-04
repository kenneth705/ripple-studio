/**
 * Diversity variants runner (node-only): plan → plates → child projects → stills → legibility pass → vision judge.
 *
 *  1. planVariants: one LLM call through fal `openrouter/router` (Claude Opus class) returns N variant specs; the
 *     batch rules (no repeated composition/visual pair, no reused background) are enforced in code
 *     (diversity.ts enforceDiversity), a short plan is topped up deterministically.
 *  2. applyVariants: one child project per spec (composition.template "design", ad_id = parent's ad_id ?? parent id,
 *     lineage {parent_project_id, derived_via: "variant"}); scene specs get a new plate from `fal-ai/nano-banana-pro`
 *     (cached by input hash like every generation); stills of the settled (last) frame are snapshotted with the
 *     Hyperframes CLI (1:1 and 9:16).
 *  3. Legibility: the 1:1 still's pixels behind each text box are measured (legibility.ts regionStats); text over
 *     imagery that misses its target gets solid backing panels and is re-rendered.
 *  4. Judge: the stills as one contact sheet → `openrouter/router/vision` scores pairwise similarity + legibility;
 *     near-duplicates are regenerated once with an unused (composition, visual, background) and the batch re-judged.
 *
 * The batch record lives in the parent project at variants/<batch-id>.json (the manifest schema is unchanged).
 * FAL_KEY comes from the environment only (core's transport).
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  backgroundKey, buildVariantDoc, enforceDiversity, estimateVariantCost, fallbackSpecs, JUDGE_SYSTEM, judgePrompt, masterParts,
  pairKey, parseJudge, parsePlan, PLANNER_SYSTEM, plannerPrompt, scenePlatePrompt, plateAspect, scoreBatch, VariantSpec, type DiversityContext,
} from "../diversity";
import { copyWarnings, resolveBrandRules, type BrandRules, type CopyWarning } from "../brand-rules";
import type { Rect } from "../legibility";
import { Manifest, type Asset } from "../schema";
import { buildDesignBundle } from "./design-bundle";
import { generate, getTransport, uploadFile, type FalTransport } from "./fal";
import { runTool } from "./media";
import { cloneFile, dataDir as resolveDataDir, projectDir, repoRoot } from "./paths";
import { loadManifest, saveManifest, writeFileAtomic } from "./store";
import { resolveBrandFile } from "./bundle";
import { renderedTextContrast, tileSheets } from "./review";

export const PLANNER_ENDPOINT = "openrouter/router";
export const PLANNER_MODEL = "anthropic/claude-opus-5.5";
export const JUDGE_ENDPOINT = "openrouter/router/vision";
export const JUDGE_MODEL = "anthropic/claude-opus-5.5";
export const PLATE_ENDPOINT = "fal-ai/nano-banana-pro";

export interface DiversityOptions {
  dataDir?: string;
  transport?: FalTransport;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
  plannerModel?: string;
  judgeModel?: string;
  /** Child project id prefix (default `<parent id>-var`). */
  idPrefix?: string;
  /** Skip the vision judge (tests / offline). */
  skipJudge?: boolean;
  /** Snapshot runner (tests): renders a still of `folder` at `t` into `out` (png). */
  snapshot?: (folder: string, root: string, t: number, out: string) => Promise<void>;
}

export interface VariantPlanResult {
  id: string;
  parent_id: string;
  created_at: string;
  n: number;
  specs: VariantSpec[];
  repairs: string[];
  dropped: string[];
  notes?: string;
  warnings: CopyWarning[];
  cost: ReturnType<typeof estimateVariantCost>;
  models: { planner: { endpoint_id: string; model: string; cost_usd?: number; latency_ms?: number; fallback?: string } };
}

export interface VariantChild {
  spec_id: string;
  project_id: string;
  family: string;
  visual: string;
  background: string;
  angle: string;
  stills: { "1:1"?: string; "9:16"?: string };
  legibility: { fixed: boolean; notes: string[] };
  judge?: { legible: boolean; on_brand: boolean; issues: string[] };
  regenerated?: boolean;
}

export interface VariantBatch {
  id: string;
  parent_id: string;
  status: "running" | "succeeded" | "failed";
  created_at: string;
  updated_at: string;
  error?: string;
  progress?: string;
  plan_id?: string;
  children: VariantChild[];
  warnings: CopyWarning[];
  repairs: string[];
  diversity?: { score: number; mean_similarity: number; near_duplicates: string[]; illegible: string[]; summary?: string; first_pass_score?: number };
  pairs?: { a: string; b: string; similarity: number }[];
  cost_usd: number;
  models: Record<string, { endpoint_id: string; model?: string }>;
}

// ---------------------------------------------------------------------------
// Brand rules (raw preset file; the Brand schema strips unknown keys)

export async function loadBrandRules(presetId: string | undefined, dataDir?: string): Promise<{ rules: BrandRules; note?: string }> {
  try {
    let raw: unknown;
    if (!presetId || presetId === "rippling") raw = JSON.parse(await fs.readFile(path.join(repoRoot(), "packages/compositions/brand/brand.json"), "utf8"))?.rules;
    else if (/^[a-z0-9][a-z0-9-]{0,47}$/.test(presetId)) {
      const j = JSON.parse(await fs.readFile(path.join(resolveDataDir(dataDir), "config/brands", presetId, "brand.json"), "utf8"));
      raw = j?.rules ?? j?.brand?.rules;
    }
    return resolveBrandRules(raw);
  } catch {
    return resolveBrandRules(undefined);
  }
}

export function contextOf(m: Manifest): DiversityContext {
  if (!m.design) throw new Error(`project ${m.id} has no design doc`);
  return { parts: masterParts(m.design), offer: m.brief.approved_copy.offer };
}

function messageCopy(m: Manifest) {
  const p = masterParts(m.design!);
  return { headline: p.headline?.text ?? m.brief.approved_copy.headline, subhead: p.subhead?.text, cta: p.cta?.text ?? m.brief.approved_copy.cta_text };
}

// ---------------------------------------------------------------------------
// LLM

async function callRouter(endpoint: string, input: Record<string, unknown>, o: DiversityOptions): Promise<{ text: string; cost_usd?: number; latency_ms: number }> {
  const t0 = Date.now();
  let data: unknown;
  try {
    ({ data } = await getTransport(o).subscribe(endpoint, { input, signal: o.signal }));
  } catch (e) {
    const err = e as Error & { status?: number; body?: { detail?: unknown } };
    const detail = err.body?.detail ? JSON.stringify(err.body.detail).slice(0, 300) : "";
    throw new Error(`${endpoint} failed${err.status ? ` (${err.status})` : ""}: ${err.message}${detail ? ` ${detail}` : ""}`);
  }
  const d = data as { output?: unknown; usage?: { cost?: unknown } };
  if (typeof d.output !== "string" || !d.output.trim()) throw new Error(`${endpoint} returned no text`);
  return { text: d.output, cost_usd: typeof d.usage?.cost === "number" ? d.usage.cost : undefined, latency_ms: Date.now() - t0 };
}

/** Plan N variant specs for a design project (one LLM call; batch rules enforced in code). Writes variants/plan-<id>.json. */
export async function planVariants(parentId: string, n = 8, o: DiversityOptions = {}): Promise<VariantPlanResult> {
  const m = await loadManifest(parentId, o.dataDir);
  const ctx = contextOf(m);
  const copy = messageCopy(m);
  const { rules } = await loadBrandRules(m.brand.preset_id, o.dataDir);
  const model = o.plannerModel ?? process.env.RIPPLE_DIVERSITY_MODEL ?? PLANNER_MODEL;
  let specs: VariantSpec[] = [];
  let dropped: string[] = [];
  let notes: string | undefined;
  let llm: VariantPlanResult["models"]["planner"] = { endpoint_id: PLANNER_ENDPOINT, model };
  try {
    o.onProgress?.("planning variants");
    const prompt = plannerPrompt({ copy: { ...copy, offer: m.brief.approved_copy.offer }, brief: m.brief, brand: m.brand, ctx, n, mechanism: m.design!.mechanism });
    const r = await callRouter(PLANNER_ENDPOINT, { model, system_prompt: PLANNER_SYSTEM, prompt, temperature: 0.8, max_tokens: 6000, reasoning: true }, o);
    llm = { ...llm, cost_usd: r.cost_usd, latency_ms: r.latency_ms };
    ({ specs, dropped, notes } = parsePlan(r.text));
  } catch (e) {
    llm.fallback = e instanceof Error ? e.message.slice(0, 300) : String(e);
  }
  const enforced = enforceDiversity(specs, ctx, m.brand, n);
  let final = enforced.specs;
  const repairs = [...enforced.repairs];
  if (final.length < n) {
    const top = fallbackSpecs(ctx, m.brand, n - final.length, { pairs: final.map(pairKey), bgs: final.map(backgroundKey), ids: final.map((s) => s.id) });
    if (top.length) repairs.push(`plan short by ${n - final.length}: topped up with ${top.length} rotation card(s)`);
    final = [...final, ...top];
  }
  const plan: VariantPlanResult = {
    id: `plan-${stamp()}`, parent_id: parentId, created_at: new Date().toISOString(), n, specs: final, repairs, dropped, notes,
    warnings: copyWarnings(copy, rules, m.brief.claims), cost: estimateVariantCost(final), models: { planner: llm },
  };
  await writeJson(path.join(projectDir(parentId, o.dataDir), "variants", `${plan.id}.json`), plan);
  return plan;
}

// ---------------------------------------------------------------------------
// Apply

const stamp = () => `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(2).toString("hex")}`;
const writeJson = (f: string, v: unknown) => fs.mkdir(path.dirname(f), { recursive: true }).then(() => writeFileAtomic(f, JSON.stringify(v, null, 2)));

export async function readPlan(parentId: string, planId: string, dataDir?: string): Promise<VariantPlanResult> {
  if (!/^plan-[0-9]{14}-[0-9a-f]{4}$/.test(planId)) throw new Error("bad plan id");
  return JSON.parse(await fs.readFile(path.join(projectDir(parentId, dataDir), "variants", `${planId}.json`), "utf8"));
}

export async function readBatch(parentId: string, batchId?: string, dataDir?: string): Promise<VariantBatch | undefined> {
  const dir = path.join(projectDir(parentId, dataDir), "variants");
  let id = batchId;
  if (!id) {
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => /^batch-.*\.json$/.test(f)).sort();
    if (!names.length) return undefined;
    id = names[names.length - 1]!.replace(/\.json$/, "");
  }
  if (!/^batch-[0-9]{14}-[0-9a-f]{4}$/.test(id)) throw new Error("bad batch id");
  try {
    return JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), "utf8"));
  } catch {
    return undefined;
  }
}

/** Start a batch record (status running) so a route can return at once and run `runVariantBatch` in the background. */
export async function startBatch(parentId: string, planId: string | undefined, dataDir?: string): Promise<VariantBatch> {
  const now = new Date().toISOString();
  const b: VariantBatch = { id: `batch-${stamp()}`, parent_id: parentId, status: "running", created_at: now, updated_at: now, plan_id: planId, children: [], warnings: [], repairs: [], cost_usd: 0, models: {}, progress: "starting" };
  await writeJson(path.join(projectDir(parentId, dataDir), "variants", `${b.id}.json`), b);
  return b;
}

async function saveBatch(b: VariantBatch, dataDir?: string) {
  b.updated_at = new Date().toISOString();
  await writeJson(path.join(projectDir(b.parent_id, dataDir), "variants", `${b.id}.json`), b);
}

async function copyAsset(parent: Manifest, child: string, id: string, o: DiversityOptions): Promise<Asset> {
  const a = parent.assets.find((x) => x.id === id);
  if (!a?.local_path || a.status !== "succeeded") throw new Error(`parent asset ${id} has no local file`);
  const local_path = `assets/design/${path.basename(a.local_path)}`;
  await cloneFile(path.join(projectDir(parent.id, o.dataDir), a.local_path), path.join(projectDir(child, o.dataDir), local_path));
  return { ...a, local_path };
}

/** A brand kit logo file as a local asset of the child project (`logo_asset` / `logo_asset_inverse`). */
async function brandLogoAsset(m: Manifest, child: string, which: "logo_asset" | "logo_asset_inverse", o: DiversityOptions): Promise<Asset | undefined> {
  const rel = m.brand[which];
  if (!rel) return undefined;
  try {
    const src = resolveBrandFile(rel, { dataDir: o.dataDir });
    const ext = path.extname(src).toLowerCase() || ".png";
    const id = which === "logo_asset" ? "logo-brand" : "logo-inverse";
    const local_path = `assets/design/${id}${ext}`;
    await cloneFile(src, path.join(projectDir(child, o.dataDir), local_path));
    return {
      id, kind: "image", role: which === "logo_asset" ? "logo_brand" : "logo_inverse", endpoint_id: "local:brand-kit", input: { brand_file: rel },
      input_hash: createHash("sha256").update(`brand:${rel}`).digest("hex"), references: [], depends_on: [],
      output_url: null, local_path, status: "succeeded", created_at: new Date().toISOString(), cache_hit: false, invalidated: false, latency_ms: 0,
    } as unknown as Asset;
  } catch {
    return undefined;
  }
}

const ffmpeg = () => process.env.HYPERFRAMES_FFMPEG_PATH ?? "ffmpeg";

async function defaultSnapshot(folder: string, root: string, t: number, out: string): Promise<void> {
  // `snapshot` reads index.html: stage a copy of the aspect's root next to it.
  if (root !== "index.html") await fs.copyFile(path.join(folder, root), path.join(folder, "index.html"));
  const outDir = path.join(path.dirname(out), `.snap-${randomBytes(3).toString("hex")}`);
  const r = await runTool("npx", ["--yes", "hyperframes@0.9.13", "snapshot", folder, "--at", t.toFixed(2), "--no-end", "--output", outDir, "--json"]);
  try {
    if (r.code !== 0) throw new Error(`hyperframes snapshot failed: ${(r.stderr || r.stdout).slice(-400)}`);
    const png = (await fs.readdir(outDir)).find((f) => f.endsWith(".png"));
    if (!png) throw new Error("hyperframes snapshot wrote no frame");
    await fs.rename(path.join(outDir, png), out);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
}

/** Render the settled last frame of a design project for each aspect → renders/still-<slug>.png. */
export async function renderStills(m: Manifest, o: DiversityOptions, aspects: ("1:1" | "9:16")[] = ["1:1", "9:16"]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const snap = o.snapshot ?? defaultSnapshot;
  for (const aspect of aspects) {
    const bundle = await buildDesignBundle({ manifest: m, aspect, dataDir: o.dataDir });
    const rel = `renders/still-${bundle.slug}.png`;
    const abs = path.join(projectDir(m.id, o.dataDir), rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await snap(bundle.folder, bundle.composition, Math.max(0, m.design!.duration - 0.05), abs);
    out[aspect] = rel;
  }
  return out;
}

async function decodeRgb(file: string, w: number, h: number): Promise<Buffer> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg(), ["-v", "error", "-i", file, "-vf", `scale=${w}:${h}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (b: Buffer) => chunks.push(b));
    p.stderr.on("data", (b) => (err += b));
    p.on("error", reject);
    p.on("close", (code) => {
      const buf = Buffer.concat(chunks);
      if (code !== 0 || buf.length < w * h * 3) reject(new Error(`ffmpeg decode failed: ${err.slice(-200)}`));
      else resolve(buf);
    });
  });
}

/**
 * Measured legibility of the 1:1 still: for each text layer over imagery, worst-case contrast of its ink against the
 * pixels in its box (text pixels excluded by the p10/p90 spread). Returns failing layer notes.
 */
export async function measureLegibility(m: Manifest, stillAbs: string): Promise<string[]> {
  const W = 1080, H = 1080;
  const d = m.design!;
  // Only text that sits straight on imagery (behind a scrim) can fail here; panels / flat grounds are checked in code.
  if (!d.layers.some((l) => l.id === "scrim" && l.visible)) return [];
  const rgb = await decodeRgb(stillAbs, W, H);
  const notes: string[] = [];
  const inks = d.layers.filter((l) => l.kind === "text" && l.style.color).map((l) => l.style.color!.slice(0, 7));
  for (const l of d.layers) {
    if (l.kind !== "text" || !l.style.color || l.style.background) continue;
    if (!["headline", "subhead"].includes(l.role)) continue;
    const rect: Rect = { x: (l.box.x / 100) * W, y: (l.box.y / 100) * H, w: (l.box.w / 100) * W, h: (l.box.h / 100) * H };
    // Ground = the pixels in the box that are not the ink (renderedTextContrast, shared with the review stage).
    const r = renderedTextContrast(rgb, W, H, rect, l.style.color.slice(0, 7), inks);
    if (!r) continue;
    const need = l.role === "headline" ? 3 : 4.5;
    if (r.contrast < need) notes.push(`${l.id}: ${r.contrast.toFixed(2)}:1 over the plate (target ${need}:1)`);
  }
  return notes;
}

const CONCURRENCY = 3;
async function pool<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!, i); }
  }));
  return out;
}

/**
 * Create the child projects for a plan, render their stills, fix legibility, judge diversity (regenerating
 * near-duplicates once). Updates the batch record as it goes; returns the finished batch.
 */
export async function runVariantBatch(batch: VariantBatch, plan: Pick<VariantPlanResult, "specs" | "repairs" | "warnings" | "models">, o: DiversityOptions = {}): Promise<VariantBatch> {
  const b = batch;
  const progress = async (msg: string) => { b.progress = msg; o.onProgress?.(msg); await saveBatch(b, o.dataDir); };
  try {
    const parent = await loadManifest(b.parent_id, o.dataDir);
    const ctx = contextOf(parent);
    const { rules } = await loadBrandRules(parent.brand.preset_id, o.dataDir);
    b.warnings = plan.warnings;
    b.repairs = [...plan.repairs];
    b.models = { planner: plan.models.planner, plate: { endpoint_id: PLATE_ENDPOINT }, still: { endpoint_id: "local:hyperframes@0.9.13 snapshot" } };
    b.cost_usd = plan.models.planner.cost_usd ?? 0.02;
    const prefix = o.idPrefix ?? (process.env.RIPPLE_VARIANT_PREFIX ? `${process.env.RIPPLE_VARIANT_PREFIX}-${parent.id.slice(0, 30)}` : `${parent.id.slice(0, 40)}-var`);

    const build = async (spec: VariantSpec, childId: string, existing?: Manifest): Promise<{ manifest: Manifest; child: VariantChild }> => {
      // Child project: parent brief/brand/params, its own copy of each asset the doc references.
      const now = new Date().toISOString();
      const base = existing ?? Manifest.parse({
        ...parent, id: childId, name: `${parent.name} · ${spec.id} ${spec.family}`, created_at: now, updated_at: now,
        assets: [], renders: [], design_history: [], scenes: parent.scenes,
        composition: { template: "design" }, ad_id: parent.ad_id ?? parent.id,
        lineage: { parent_project_id: parent.id, derived_via: "variant", source: `${b.id}:${spec.id}`, created_at: now },
      });
      const assets: Asset[] = [];
      const parts = ctx.parts;
      for (const id of [parts.product?.src?.revisionId, parts.logo?.src?.revisionId, spec.visual.kind === "master-plate" ? parts.plate?.src?.revisionId : undefined])
        if (id && !assets.some((a) => a.id === id)) assets.push(await copyAsset(parent, childId, id, o));
      const inv = await brandLogoAsset(parent, childId, "logo_asset_inverse", o);
      const logo = await brandLogoAsset(parent, childId, "logo_asset", o);
      for (const a of [inv, logo]) if (a) assets.push(a);
      let plateAssetId: string | undefined;
      if (spec.visual.kind === "scene") {
        // Scene ids are unique per batch (enforceDiversity); generate() caches by input hash, so a retry is free.
        const plate = await generate({
          endpoint_id: PLATE_ENDPOINT, role: "variant_plate", kind: "image",
          input: { prompt: scenePlatePrompt(spec, parent.brand), aspect_ratio: plateAspect(spec), resolution: "1K", output_format: "jpeg" },
          references: [], id: `variant-plate-${spec.visual.scene_id}-${randomBytes(3).toString("hex")}`,
        }, { projectId: childId, dataDir: o.dataDir, transport: o.transport, signal: o.signal, onProgress: o.onProgress, pricing: () => 0.15 });
        if (!plate.cache_hit) b.cost_usd += plate.cost_usd ?? 0.15;
        assets.push(plate);
        plateAssetId = plate.id;
      }
      const design = buildVariantDoc(parent.design!, spec, { brand: parent.brand, rules, offer: ctx.offer, plateAssetId, logoInverseAssetId: inv?.id, logoAssetId: logo?.id });
      const manifest = await saveManifest(Manifest.parse({
        ...base, assets, design,
        stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } },
      }), o.dataDir);
      const child: VariantChild = { spec_id: spec.id, project_id: childId, family: spec.family, visual: spec.visual.kind === "scene" ? `scene: ${spec.visual.proof ?? spec.visual.scene_id}` : spec.visual.kind, background: backgroundKey(spec), angle: spec.angle, stills: {}, legibility: { fixed: false, notes: [] } };
      return { manifest, child };
    };

    const renderChild = async (spec: VariantSpec, manifest: Manifest, child: VariantChild): Promise<void> => {
      child.stills = await renderStills(manifest, o);
      const notes = await measureLegibility(manifest, path.join(projectDir(manifest.id, o.dataDir), child.stills["1:1"]!)).catch((e) => [`legibility check failed: ${(e as Error).message}`]);
      child.legibility.notes = notes;
      if (notes.some((n) => /:1 over/.test(n))) {
        const plateAssetId = manifest.assets.find((a) => a.role === "variant_plate")?.id;
        const design = buildVariantDoc(parent.design!, spec, { brand: parent.brand, rules, offer: ctx.offer, plateAssetId, logoInverseAssetId: manifest.assets.find((a) => a.id === "logo-inverse")?.id, logoAssetId: manifest.assets.find((a) => a.id === "logo-brand")?.id, textPanels: true });
        const fixed = await saveManifest({ ...manifest, design }, o.dataDir);
        child.stills = await renderStills(fixed, o);
        child.legibility.fixed = true;
      }
    };

    await progress(`building ${plan.specs.length} variants`);
    const ids = plan.specs.map((s) => `${prefix}-${s.id}-${randomBytes(2).toString("hex")}`);
    let done = 0;
    const built = await pool(plan.specs, 4, async (spec, i) => {
      const r = await build(spec, ids[i]!);
      await renderChild(spec, r.manifest, r.child);
      await progress(`rendered ${++done}/${plan.specs.length}`);
      return { spec, ...r };
    });
    b.children = built.map((x) => x.child);
    await saveBatch(b, o.dataDir);

    if (!o.skipJudge) try {
      const judgeOnce = async () => {
        const r = await judge(b, o);
        b.cost_usd += r.cost_usd ?? 0.01;
        return r;
      };
      await progress("judging diversity");
      let j = await judgeOnce();
      const first = j.score;
      if (j.near_duplicates.length) {
        await progress(`regenerating ${j.near_duplicates.length} near-duplicate(s)`);
        // Snapshot the first pass so a regeneration that scores lower can be undone.
        const before = { children: structuredClone(b.children), pairs: structuredClone(b.pairs), diversity: structuredClone(b.diversity), built: [...built] };
        const keep = built.filter((x) => !j.near_duplicates.includes(x.spec.id));
        // Families of the cards a duplicate resembled count double, so the replacement becomes a different kind of ad.
        const close = (b.pairs ?? []).filter((p) => p.similarity >= 6).flatMap((p) => [p.a, p.b]);
        const closeFams = built.filter((x) => close.includes(x.spec.id)).map((x) => x.spec.family);
        const fresh = fallbackSpecs(ctx, parent.brand, j.near_duplicates.length, { pairs: keep.map((x) => pairKey(x.spec)), bgs: keep.map((x) => backgroundKey(x.spec)), ids: built.map((x) => x.spec.id), families: [...keep.map((x) => x.spec.family), ...closeFams, ...closeFams] });
        const regenerated: string[] = [];
        for (const [k, dupId] of j.near_duplicates.entries()) {
          const slot = built.findIndex((x) => x.spec.id === dupId);
          const spec = fresh[k];
          if (slot < 0 || !spec) continue;
          const old = built[slot]!;
          const renamed = { ...spec, id: old.spec.id };
          const r = await build(renamed, old.manifest.id, old.manifest);
          await renderChild(renamed, r.manifest, r.child);
          r.child.regenerated = true;
          built[slot] = { spec: renamed, ...r };
          regenerated.push(`${dupId} → ${spec.family} / ${spec.visual.kind}`);
        }
        b.children = built.map((x) => x.child);
        j = await judgeOnce();
        if (j.score < first) {
          // Worse than before: put the original cards back (plates are cached, so this is free) and keep the first verdict.
          await progress("regeneration scored lower; restoring the original cards");
          for (const o0 of before.built) {
            const slot = built.findIndex((x) => x.spec.id === o0.spec.id);
            if (slot >= 0 && built[slot] !== o0) {
              const r = await build(o0.spec, o0.manifest.id, built[slot]!.manifest);
              await renderChild(o0.spec, r.manifest, r.child);
              built[slot] = { spec: o0.spec, ...r };
            }
          }
          b.children = before.children;
          b.pairs = before.pairs;
          b.diversity = before.diversity;
          b.repairs.push(`near-duplicate regeneration (${regenerated.join(", ")}) scored ${j.score} < ${first}; kept the original cards`);
        } else b.repairs.push(...regenerated.map((r) => `near-duplicate regenerated: ${r}`));
      }
      b.diversity = { ...b.diversity!, first_pass_score: first };
    } catch (e) {
      // The variants exist and are usable without a score; say why there is none.
      b.repairs.push(`diversity judge unavailable: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
    b.status = "succeeded";
    b.progress = undefined;
    await saveBatch(b, o.dataDir);
    return b;
  } catch (e) {
    b.status = "failed";
    b.error = e instanceof Error ? e.message.slice(0, 600) : String(e);
    await saveBatch(b, o.dataDir);
    return b;
  }
}

/** One vision call over a contact sheet of the 1:1 stills; stores pairs / per-ad verdicts / score on the batch. */
async function judge(b: VariantBatch, o: DiversityOptions): Promise<ReturnType<typeof scoreBatch> & { cost_usd?: number }> {
  const dir = path.join(projectDir(b.parent_id, o.dataDir), "variants", b.id);
  await fs.mkdir(dir, { recursive: true });
  const frames: string[] = [];
  for (const [i, c] of b.children.entries()) {
    const src = path.join(projectDir(c.project_id, o.dataDir), c.stills["1:1"]!);
    const f = path.join(dir, `f${String(i).padStart(3, "0")}.jpg`);
    // Label each tile with its id so the model can refer to it.
    const r = await runTool(ffmpeg(), ["-y", "-v", "error", "-i", src, "-vf", `scale=480:480,drawbox=x=0:y=0:w=92:h=44:color=black@0.8:t=fill,drawtext=text='${c.spec_id}':x=12:y=8:fontsize=28:fontcolor=white`, "-q:v", "3", f]);
    if (r.code !== 0) {
      const r2 = await runTool(ffmpeg(), ["-y", "-v", "error", "-i", src, "-vf", "scale=480:480", "-q:v", "3", f]);
      if (r2.code !== 0) throw new Error(`ffmpeg tile frame failed: ${r2.stderr.slice(-200)}`);
    }
    frames.push(f);
  }
  const cols = 4;
  const sheets = await tileSheets(frames, path.join(dir, "sheet"), cols, Math.ceil(frames.length / cols));
  const urls = [];
  for (const s of sheets) urls.push(await uploadFile(s, { dataDir: o.dataDir, transport: o.transport, signal: o.signal }, "image/jpeg"));
  const ids = b.children.map((c) => c.spec_id);
  const model = o.judgeModel ?? process.env.RIPPLE_DIVERSITY_JUDGE_MODEL ?? JUDGE_MODEL;
  const headline = messageCopy(await loadManifest(b.parent_id, o.dataDir)).headline;
  const r = await callRouter(JUDGE_ENDPOINT, { model, system_prompt: JUDGE_SYSTEM, prompt: judgePrompt({ ids, headline, cols }), image_urls: urls, temperature: 0, max_tokens: 4000, reasoning: true }, o);
  const j = parseJudge(r.text);
  const s = scoreBatch(j, ids);
  b.pairs = j.pairs.filter((p) => ids.includes(p.a) && ids.includes(p.b));
  b.diversity = { score: s.score, mean_similarity: s.mean_similarity, near_duplicates: s.near_duplicates, illegible: s.illegible, summary: j.summary };
  for (const c of b.children) {
    const a = j.ads.find((x) => x.id === c.spec_id);
    if (a) c.judge = { legible: a.legible, on_brand: a.on_brand, issues: a.issues.slice(0, 5) };
  }
  b.models.judge = { endpoint_id: JUDGE_ENDPOINT, model };
  return { ...s, cost_usd: r.cost_usd };
}


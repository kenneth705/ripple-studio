/**
 * localized-broll pipeline (Demo 2).
 *
 * analyze  : LLM (via fal) -> market-independent plan + market-specific plan -> validated shot list
 * generate : per shot reference image -> 5 s clip; one market-independent music bed; local caption/UI text assets
 * compose  : bind clips/captions/music to template variables (contracts section 4)
 * render   : one core render() per aspect
 *
 * Every asset declares depends_on so a market switch re-generates only location-dependent assets
 * (contracts section 3). The `ensure` helpers below implement "regenerate only invalidated or missing".
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  asPipeline, buildBundle, compositionReviewTarget, createReviewStage, definePipeline, generate, inputHash, lineageInput, newAssetId, padVideoToDuration, probeMedia, projectDir, regenerateAsset, render,
  resolveVariables, templateDirFor, withManifest, type FalTransport, type PipelineDefinition, type PricingFn, type ProbeFn, type StageContext,
} from "@ripple/core/node";
import { resolveModel, type ModelTask } from "@ripple/core/models";
import { TemplateSpec, type Asset, type AspectRatio, type MarketPreset, type AssetKind, type Manifest, type Scene, type VariableValue } from "@ripple/core/schema";
import { estimateCost, loadModels, MARKETS, planCopy, type PipelineModels } from "./config";
import { genericPlanPrompt, localPlanPrompt, MOTION_SUFFIX, STYLE_BIBLE } from "./prompts";
import { buildShotList, GenericPlan, LocalPlan, parseJsonReply, pickSkeleton, type Shot, type UiOverlay } from "./shots";
import { effectiveLocalizedCopy, analyzeStructured, composeStructured, ensureStructuredTemplate, generateStructured, isStructured, STRUCTURE_TEMPLATE, structuredTemplateDir } from "./structured";

export type Outcome = "reused" | "cache_hit" | "fal_call" | "local";
export interface StatEvent {
  stage: string;
  role: string;
  scene_id?: string;
  asset_id: string;
  outcome: Outcome;
  endpoint_id: string;
  latency_ms: number;
  cost_usd: number;
  locale_dependent?: boolean;
}
export interface RunStats {
  events: StatEvent[];
}

export interface LocalizedBrollOptions {
  dataDir?: string;
  transport?: FalTransport;
  fetch?: typeof fetch;
  models?: PipelineModels;
  /** Template folder override (tests use test-fixtures/template). */
  templateDir?: string;
  /** Base folder of the structure-driven template (default packages/compositions/templates/broll-structure). */
  structureTemplateDir?: string;
  stats?: RunStats;
  renderBackend?: "agent" | "endpoint" | "local";
  renderQuality?: "draft" | "standard" | "high";
  /** Injected into core render() (tests). */
  renderRun?: Parameters<typeof render>[2]["run"];
  brandDir?: string;
  /** Media probe for clip durations (tests inject a fake; default ffprobe). */
  probe?: ProbeFn;
}

export interface AssetSpec {
  task?: ModelTask;
  endpoint_id?: string;
  input: Record<string, unknown>;
  role: string;
  kind: AssetKind;
  scene_id?: string;
  /** Distinguishes several assets with the same role + scene (ui_text, captions). Stored in input.var for local assets. */
  slot?: string;
  depends_on: string[];
  references?: string[];
}

const APPROVED_COPY_KEYS = new Set(["headline", "subhead", "body", "cta_text", "cta_url", "offer", "disclosure"]);
const omit = <T>(o: Record<string, T>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

export const GENERIC_PLAN_DEPS = ["brief.product", "brief.audience", "brief.approved_copy.headline"];
const BASE_LOCAL_PLAN_DEPS = ["params.market", "brief.product", "brief.audience", "brief.approved_copy.headline", "brief.claims"];
const BASE_CAPTION_DEPS = ["params.market", "brief.approved_copy.headline"];
/** Only the localized copy the plans actually read (overlay-only keys excluded, see config.planCopy). */
const copyDeps = (copy?: Record<string, string>) => Object.keys(planCopy(copy)).sort().map((k) => `params.localized_copy.${k}`);
export const localPlanDeps = (copy?: Record<string, string>) => [...BASE_LOCAL_PLAN_DEPS, ...copyDeps(copy)];
export const captionDeps = (copy?: Record<string, string>) => [...BASE_CAPTION_DEPS, ...copyDeps(copy)];

/** Local text assets holding the generic plan's UI card copy (slot ids are stable for reuse). */
const UI_VARS = ["ui_title", "ui_subtitle", "ui_item_1", "ui_item_2", "ui_item_3", "ui_item_4", "ui_done"] as const;
/** Template variable each UI string fills (real template: the onboarding checklist card over slot 3). */
const UI_TO_TEMPLATE: Record<(typeof UI_VARS)[number], string> = {
  ui_title: "checklist_title", ui_subtitle: "checklist_subtitle", ui_item_1: "checklist_item_1", ui_item_2: "checklist_item_2",
  ui_item_3: "checklist_item_3", ui_item_4: "checklist_item_4", ui_done: "checklist_done",
};

export const MUSIC_PROMPT =
  "Warm, confident, modern corporate-tech instrumental. Soft pulsing synth bass, light percussion, airy piano and gentle plucks, building subtly to an uplifting resolution. 30 seconds, no vocals.";

/**
 * Wait for every job (sibling fal calls keep billing, so never abandon them), then rethrow the first failure
 * (an AbortError wins) with `e.manifest` = the runner's manifest, which holds every asset that succeeded.
 */
export async function settleAll(r: Runner, jobs: Promise<unknown>[]): Promise<void> {
  const res = await Promise.allSettled(jobs);
  const failed = res.filter((x): x is PromiseRejectedResult => x.status === "rejected").map((x) => x.reason);
  if (!failed.length) return;
  const first = failed.find((e) => e instanceof Error && e.name === "AbortError") ?? failed[0];
  // fal client errors (422 content policy etc.) carry their reason in .body, not .message.
  if (first instanceof Error && !first.message) {
    const body = (first as Error & { body?: unknown }).body;
    first.message = body ? JSON.stringify(body).slice(0, 600) : `${first.name} (no message)`;
  }
  throw withManifest(first, r.m);
}

export class Runner {
  m: Manifest;
  constructor(m: Manifest, readonly o: LocalizedBrollOptions, readonly cfg: PipelineModels, readonly ctx: StageContext, private stage: string) {
    this.m = m;
  }

  /** Cost estimate at generation time (stored on the asset and in core's cache entry). */
  private pricing: PricingFn = (q) => estimateCost(this.cfg, q.endpoint_id, q.input, q.media);

  stat(e: Omit<StatEvent, "stage">) {
    this.o.stats?.events.push({ stage: this.stage, ...e });
    this.ctx.emit({
      message: `${e.outcome} ${e.role}${e.scene_id ? ` ${e.scene_id}` : ""}`,
      asset_id: e.asset_id,
      cache_hit: e.outcome === "cache_hit" || e.outcome === "reused",
      cost_usd: e.cost_usd,
    });
  }

  current(spec: AssetSpec): Asset | undefined {
    return this.m.assets.find(
      (a) => a.role === spec.role && a.scene_id === spec.scene_id && a.status !== "superseded" && (spec.slot === undefined || a.input.var === spec.slot),
    );
  }

  commit(next: Asset, old?: Asset) {
    this.m = {
      ...this.m,
      assets: [...this.m.assets.map((a) => (old && a.id === old.id ? { ...a, status: "superseded" as const } : a)), next],
    };
  }

  /** Reuse a valid current asset; otherwise generate (core cache applies) and supersede the old one. */
  async ensure(spec: AssetSpec): Promise<Asset> {
    this.ctx.throwIfAborted();
    const endpoint = spec.endpoint_id ?? resolveModel(spec.task!, this.o.models ? this.o.models.tasks : this.cfg.tasks);
    const old = this.current(spec);
    // Core resolves regeneration lineage (a regenerated asset keeps its seed/_nonce on later passes).
    const input = lineageInput(endpoint, spec.input, this.m);
    const hash = inputHash(endpoint, input);
    if (old && !old.invalidated && old.status === "succeeded" && old.input_hash === hash) {
      this.stat({ role: spec.role, scene_id: spec.scene_id, asset_id: old.id, outcome: "reused", endpoint_id: endpoint, latency_ms: 0, cost_usd: 0 });
      return old;
    }
    const a = await generate(
      {
        task: spec.task, endpoint_id: spec.endpoint_id, input, role: spec.role, kind: spec.kind, scene_id: spec.scene_id,
        depends_on: spec.depends_on, references: spec.references, parent_asset_id: old?.id,
      },
      {
        projectId: this.m.id, dataDir: this.o.dataDir, manifest: this.m, transport: this.o.transport, fetch: this.o.fetch, signal: this.ctx.signal,
        models: this.cfg.tasks, onProgress: (message) => this.ctx.emit({ message }), pricing: this.pricing, probe: this.o.probe,
      },
    );
    const asset = a;
    this.commit(asset, old);
    this.stat({
      role: spec.role, scene_id: spec.scene_id, asset_id: asset.id, outcome: asset.cache_hit ? "cache_hit" : "fal_call", endpoint_id: endpoint,
      latency_ms: asset.latency_ms, cost_usd: asset.cache_hit ? 0 : asset.cost_usd ?? 0,
    });
    return asset;
  }

  /** Local (no fal) text asset carrying one string; output is the string itself so bundles bind it directly. */
  ensureText(role: string, scene_id: string | undefined, variable: string, text: string, depends_on: string[]): Asset {
    const spec: AssetSpec = { role, kind: "text", scene_id, slot: variable, input: { var: variable, text }, depends_on };
    const hash = inputHash("local:text", spec.input);
    const old = this.current(spec);
    if (old && !old.invalidated && old.input_hash === hash) {
      this.stat({ role, scene_id, asset_id: old.id, outcome: "reused", endpoint_id: "local:text", latency_ms: 0, cost_usd: 0 });
      return old;
    }
    const asset: Asset = {
      id: newAssetId(role, scene_id), kind: "text", role, scene_id, endpoint_id: "local:text", input: spec.input, input_hash: hash, references: [],
      depends_on: depends_on as Asset["depends_on"], output_url: null, output: text, latency_ms: 0, status: "succeeded", cache_hit: false,
      created_at: new Date().toISOString(), parent_asset_id: old?.id, invalidated: false,
    };
    this.commit(asset, old);
    this.stat({ role, scene_id, asset_id: asset.id, outcome: "local", endpoint_id: "local:text", latency_ms: 0, cost_usd: 0 });
    return asset;
  }

  /** Call the LLM through fal, validate with zod; retry once with a fresh nonce when the reply is invalid. */
  async plan<T>(
    role: string, system: string, prompt: string, deps: string[], parse: (j: unknown) => T,
    o: { task?: ModelTask; model?: string; extra?: Record<string, unknown>; references?: string[]; feedback?: boolean } = {},
  ): Promise<{ asset: Asset; plan: T }> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const input: Record<string, unknown> = { model: o.model ?? this.cfg.llm_model, system_prompt: system, prompt, temperature: 0.4, max_tokens: 8000, reasoning: true, ...o.extra };
      // Deterministic retry key: attempt 0 has no _nonce (same hash as every plan made so far); a retry after an
      // invalid reply is a stable cache key, so a rerun reuses the paid retry instead of calling the LLM again.
      if (attempt > 0) input._nonce = attempt;
      // Structured plans: the retry says what was wrong (deterministic given the same invalid reply).
      if (attempt > 0 && o.feedback && lastErr) input.prompt = `${prompt}\n\nYour previous reply was rejected: ${(lastErr instanceof Error ? lastErr.message : String(lastErr)).slice(0, 1200)}\nReturn the corrected JSON.`;
      const asset = await this.ensure({ task: o.task ?? "llm_text", input, role, kind: "text", depends_on: deps, references: o.references });
      try {
        const text = (asset.output as { output?: string } | undefined)?.output;
        if (typeof text !== "string") throw new Error("LLM reply has no output string");
        return { asset, plan: parse(parseJsonReply(text)) };
      } catch (e) {
        lastErr = e;
        // Force the next attempt past the cache: mark invalid so ensure() does not reuse it.
        this.m = { ...this.m, assets: this.m.assets.map((a) => (a.id === asset.id ? { ...a, invalidated: true } : a)) };
      }
    }
    throw new Error(`${role}: LLM reply failed validation twice: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }
}

export async function readTemplateSpec(dir: string): Promise<TemplateSpec | undefined> {
  try {
    return TemplateSpec.parse(JSON.parse(await fs.readFile(path.join(dir, "template.json"), "utf8")));
  } catch {
    return undefined;
  }
}

async function hashDir(dir: string): Promise<string> {
  const h = createHash("sha256");
  const rec = async (d: string, rel: string) => {
    for (const e of (await fs.readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await rec(path.join(d, e.name), r);
      else if (e.isFile()) h.update(r + "\0").update(await fs.readFile(path.join(d, e.name)));
    }
  };
  await rec(dir, "");
  return h.digest("hex");
}

type BrollParams = { market: string; market_preset?: MarketPreset; localized_copy?: Record<string, string>; scene_count?: number };
const params = (m: Manifest) => m.params as BrollParams;
/** Built-in market preset first, then a user-added market's own preset (studio option registry), else the slug. */
const marketCity = (p: BrollParams) => MARKETS[p.market]?.city ?? p.market_preset?.city ?? p.market.replace(/^./, (c) => c.toUpperCase());

export function createLocalizedBroll(opts: LocalizedBrollOptions = {}): PipelineDefinition {
  const cfg = opts.models ?? loadModels();
  const tdir = (m: Manifest) => opts.templateDir ?? templateDirFor(m.composition.template);

  // ---- analyze -----------------------------------------------------------------------------
  async function analyze(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    const r = new Runner(m0, opts, cfg, ctx, "analyze");
    // A reference video drives the cut (shots, timing, text beats); otherwise the fixed 5-slot template.
    if (isStructured(m0)) return analyzeStructured(r, ctx);
    const p = params(m0);
    const city = marketCity(p);
    const custom = MARKETS[p.market] ? undefined : p.market_preset;
    const spec = await readTemplateSpec(tdir(m0));
    const slots = spec?.scenes.filter((x) => x.media_variable).length;
    // The template decides the cut: 5 media slots -> the 5-shot slot order; stand-in/legacy templates use scene_count.
    const skeleton = pickSkeleton(slots === 5 ? 5 : p.scene_count ?? 7);
    const copy = m0.brief.approved_copy;

    const gp = genericPlanPrompt({ product: m0.brief.product, audience: m0.brief.audience, headline: copy.headline });
    const lp = localPlanPrompt({
      market: p.market, city, localized_copy: planCopy(p.localized_copy), product: m0.brief.product, audience: m0.brief.audience, headline: copy.headline,
      approved_claims: m0.brief.claims.filter((c) => c.approved).map((c) => c.text),
      setting_hints: custom?.setting_hints,
      language: custom?.language,
    });
    const gJob = r.plan("shot_plan_generic", gp.system, gp.prompt, GENERIC_PLAN_DEPS, (j) => GenericPlan.parse(j));
    const lJob = r.plan("shot_plan_local", lp.system, lp.prompt, localPlanDeps(p.localized_copy), (j) => LocalPlan.parse(j));
    await settleAll(r, [gJob, lJob]);
    const [generic, local] = [await gJob, await lJob];
    const shots = buildShotList(skeleton, generic.plan, local.plan);

    const scenes: Scene[] = shots.map((s, i) => {
      const prev = r.m.scenes.find((x) => x.id === s.id);
      return {
        id: s.id, index: i, duration_s: spec?.scenes[i]?.duration_s ?? 5, description: `${s.kind}: ${s.caption}`,
        params: { kind: s.kind, locale_dependent: s.locale_dependent, image_prompt: s.image_prompt, motion_prompt: s.motion_prompt, caption: s.caption },
        asset_ids: prev?.asset_ids ?? [], depends_on: (s.locale_dependent ? ["params.market"] : []) as Scene["depends_on"],
      };
    });
    return {
      ...r.m,
      scenes,
      analysis: {
        market: p.market, city, city_notes: local.plan.city_notes, shots, ui_overlay: generic.plan.ui_overlay,
        plan_assets: { generic: generic.asset.id, local: local.asset.id },
        llm: { endpoint: resolveModel("llm_text", cfg.tasks), model: cfg.llm_model },
      },
    };
  }

  // ---- generate ----------------------------------------------------------------------------
  async function generateStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    const r = new Runner(m0, opts, cfg, ctx, "generate");
    if (isStructured(m0)) return generateStructured(r, ctx, settleAll);
    const an = m0.analysis as { shots: Shot[]; ui_overlay: UiOverlay; plan_assets: { generic: string; local: string } } | undefined;
    if (!an?.shots) throw new Error("generate: run analyze first (manifest.analysis is empty)");
    const gid = an.plan_assets.generic;
    const lid = an.plan_assets.local;

    const clips = an.shots.map(async (s) => {
      const locale = s.locale_dependent;
      const img = await r.ensure({
        task: "image_gen", role: "reference_image", kind: "image", scene_id: s.id,
        input: { prompt: `${STYLE_BIBLE} ${s.image_prompt}`, num_images: 1, ...cfg.image },
        depends_on: locale ? ["params.market", `scene:${s.id}`, `asset:${lid}`] : [`scene:${s.id}`, `asset:${gid}`],
      });
      const clip = await r.ensure({
        task: "image_to_video", role: "broll_clip", kind: "video", scene_id: s.id,
        input: { prompt: `${s.motion_prompt} ${MOTION_SUFFIX}`, image_url: img.output_url, ...cfg.video },
        depends_on: [`asset:${img.id}`], references: [img.id],
      });
      r.m = { ...r.m, scenes: r.m.scenes.map((sc) => (sc.id === s.id ? { ...sc, asset_ids: [img.id, clip.id] } : sc)) };
    });
    const music = r.ensure({
      task: "music", role: "music", kind: "audio",
      input: { prompt: MUSIC_PROMPT, music_length_ms: cfg.music.length_ms, force_instrumental: true, output_format: "mp3_44100_128" },
      depends_on: [],
    });
    await settleAll(r, [...clips, music]);

    // Local text assets: captions (market-dependent) and UI overlay strings (market-independent).
    an.shots.forEach((s, i) => {
      const a = r.ensureText("caption", s.id, `caption_${i + 1}`, s.caption, [...captionDeps(params(m0).localized_copy), `asset:${lid}`]);
      void a;
    });
    const ui = an.ui_overlay;
    const uiVals: Record<(typeof UI_VARS)[number], string> = {
      ui_title: ui.title, ui_subtitle: ui.subtitle, ui_item_1: ui.items[0]!, ui_item_2: ui.items[1]!, ui_item_3: ui.items[2]!, ui_item_4: ui.items[3]!, ui_done: ui.done,
    };
    for (const v of UI_VARS) r.ensureText("ui_text", undefined, v, uiVals[v], [`asset:${gid}`]);

    // Shots that are no longer in the cut (e.g. a 7-shot project moved to the 5-slot template) keep their history
    // but stop being current, so they never show up as "invalidated, regenerate".
    const inCut = new Set(an.shots.map((s) => s.id));
    const captionVar = new Map(an.shots.map((s, i) => [s.id, `caption_${i + 1}`]));
    const dropped = (a: Asset) =>
      a.status !== "superseded" && a.scene_id !== undefined && (!inCut.has(a.scene_id) || (a.role === "caption" && captionVar.get(a.scene_id) !== a.input.var));
    if (r.m.assets.some(dropped)) r.m = { ...r.m, assets: r.m.assets.map((a) => (dropped(a) ? { ...a, status: "superseded" as const } : a)) };
    return r.m;
  }

  // ---- compose -----------------------------------------------------------------------------
  async function compose(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    if (isStructured(m0)) return composeStructured(m0, ctx, { dataDir: opts.dataDir, baseDir: opts.structureTemplateDir, hashDir });
    const dir = tdir(m0);
    const spec = await readTemplateSpec(dir);
    const declared = spec ? new Set(spec.variables.map((v) => v.id)) : undefined;
    const want = (id: string) => !declared || declared.has(id);
    const live = (role: string, sceneId?: string, slot?: string) =>
      m0.assets.find((a) => a.role === role && a.scene_id === sceneId && a.status === "succeeded" && !a.invalidated && (slot === undefined || a.input.var === slot));
    const bindings: Record<string, string> = {};
    const missing: string[] = [];
    const bind = (variable: string, a: Asset | undefined) => {
      if (!want(variable)) return;
      if (!a) missing.push(variable);
      else bindings[variable] = a.id;
    };
    const p = params(m0);
    // Localized copy that applies: user-set keys, and the market preset's own lines only for the preset's brand.
    // Approved copy fields always win (user-edited copy is never replaced by a preset line).
    const allLc = p.localized_copy ?? {};
    const lc = Object.fromEntries(Object.entries(effectiveLocalizedCopy(m0)).filter(([k]) => !APPROVED_COPY_KEYS.has(k)));
    const slots = spec?.scenes.filter((x) => x.media_variable) ?? [];
    let m = m0;
    const probe = opts.probe ?? probeMedia;
    const pdir = projectDir(m0.id, opts.dataDir ?? ctx.dataDir);
    for (const [i, s] of m0.scenes.entries()) {
      const n = i + 1;
      let clip = live("broll_clip", s.id);
      // Every slot gets footage at least as long as the slot: shorter clips hold their last frame (local ffmpeg).
      const slotS = slots[i]?.duration_s;
      if (clip && slotS && want(`scene_${n}_media`)) clip = await fitToSlot(clip, slotS);
      bind(`scene_${n}_media`, clip);
      // Overlay-only localized copy (caption_2 / caption_3 in the real template) wins over the plan's caption.
      if (!lc[`caption_${n}`]) bind(`caption_${n}`, live("caption", s.id, `caption_${n}`));
      if (declared?.has(`scene_${n}_text`)) bind(`scene_${n}_text`, live("caption", s.id, `caption_${n}`));
    }
    bind("music_src", live("music"));
    for (const v of UI_VARS) {
      bind(v, live("ui_text", undefined, v));
      const tv = UI_TO_TEMPLATE[v];
      if (!lc[tv]) bind(tv, live("ui_text", undefined, v));
    }
    if (missing.length) throw new Error(`compose: assets missing or invalidated for ${missing.join(", ")}; run generate first`);

    async function fitToSlot(clip: Asset, slotS: number): Promise<Asset> {
      let dur = clip.media?.duration_s;
      if (dur === undefined && clip.local_path) {
        dur = (await probe(path.join(pdir, clip.local_path))).duration_s;
        if (dur !== undefined) {
          const withDur = { ...clip, media: { ...clip.media, duration_s: dur } };
          m = { ...m, assets: m.assets.map((a) => (a.id === clip.id ? withDur : a)) };
          clip = withDur;
        }
      }
      if (dur === undefined || dur >= slotS - 0.02 || !clip.local_path) return clip;
      const input = { _slot: `broll_clip_fit:${clip.scene_id}`, src_hash: clip.input_hash, target_s: slotS, mode: "pad_hold_v1" };
      const hash = inputHash("local:ffmpeg", input);
      const have = m.assets.find((a) => a.input_hash === hash && a.status === "succeeded" && a.local_path);
      if (have) return have;
      const id = newAssetId("broll_clip_fit", clip.scene_id);
      const rel = `assets/gen/${id}.mp4`;
      const t0 = Date.now();
      await padVideoToDuration(path.join(pdir, clip.local_path), path.join(pdir, rel), slotS);
      const fit: Asset = {
        id, kind: "video", role: "broll_clip_fit", scene_id: clip.scene_id, endpoint_id: "local:ffmpeg", input, input_hash: hash, references: [clip.id],
        depends_on: [`asset:${clip.id}`], output_url: null, local_path: rel, media: { ...clip.media, duration_s: slotS, content_type: "video/mp4" }, cost_usd: 0,
        latency_ms: Date.now() - t0, status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
      };
      m = { ...m, assets: [...m.assets, fit] };
      ctx.emit({ asset_id: id, message: `${clip.scene_id}: clip ${dur.toFixed(2)}s held to slot ${slotS}s` });
      return fit;
    }

    const variables: Record<string, VariableValue> = {};
    for (const [k, v] of Object.entries(lc)) if (want(k)) variables[k] = v;
    // Without preset lines, the AI prompt bar shows the brief's own line instead of another brand's.
    if (want("prompt_text") && !lc.prompt_text && allLc.prompt_text) variables.prompt_text = m0.brief.approved_copy.subhead || m0.brief.approved_copy.headline;
    if (want("market")) variables.market = p.market;
    if (want("city")) variables.city = marketCity(p);
    if (want("lower_third_title") && !lc.lower_third_title) variables.lower_third_title = marketCity(p);
    // End card copy lives in approved_copy.extra (contracts: copy from the brief only).
    for (const k of ["end_line", "end_tagline"]) {
      const v = m0.brief.approved_copy.extra?.[k];
      if (want(k) && typeof v === "string" && !lc[k]) variables[k] = v;
    }

    if (declared) {
      const unfilled = [...declared].filter(
        (id) => !(id in bindings) && !(id in variables) && !id.startsWith("brand_") && !["logo_src", "logo_src_inverse", "headline", "subhead", "body", "cta_text", "cta_url", "offer", "disclosure"].includes(id),
      );
      if (unfilled.length) ctx.emit({ message: `template variables left at their defaults: ${unfilled.join(", ")}` });
    }
    ctx.emit({ message: `bound ${Object.keys(bindings).length} variables` });
    return {
      ...m,
      // Preset lines written by an earlier compose that no longer apply are dropped, not left behind.
      composition: { ...m0.composition, bindings, variables: { ...omit(m0.composition.variables, Object.keys(allLc)), ...variables }, template_hash: await hashDir(dir), updated_at: new Date().toISOString() },
    };
  }

  // ---- render ------------------------------------------------------------------------------
  async function renderStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    let manifest = m0;
    // Structure-driven cuts render from their generated per-project template (rebuilt if the folder is gone).
    let templateDir = tdir(manifest);
    if (manifest.composition.template === STRUCTURE_TEMPLATE) {
      const dd = opts.dataDir ?? ctx.dataDir;
      templateDir = structuredTemplateDir(manifest, dd);
      if (!(await fs.access(path.join(templateDir, "index.html")).then(() => true, () => false))) await ensureStructuredTemplate(manifest, dd, opts.structureTemplateDir);
    }
    for (const aspect of ctx.aspects as AspectRatio[]) {
      ctx.throwIfAborted();
      const bundle = await buildBundle({ manifest, aspect, dataDir: opts.dataDir ?? ctx.dataDir, templateDir, brandDir: opts.brandDir, fetch: opts.fetch, signal: ctx.signal });
      ctx.emit({ message: `bundle ${aspect} ${(bundle.bytes / 1e6).toFixed(1)} MB` });
      const res = await render(bundle, { fps: 30, quality: opts.renderQuality ?? "standard" }, {
        manifest, dataDir: opts.dataDir ?? ctx.dataDir, backend: opts.renderBackend, transport: opts.transport, fetch: opts.fetch, signal: ctx.signal,
        onProgress: (message) => ctx.emit({ message }), run: opts.renderRun,
      });
      manifest = res.manifest;
      ctx.emit({ render_id: res.record.id, message: `rendered ${aspect} in ${(res.record.latency_ms / 1000).toFixed(1)}s` });
    }
    return manifest;
  }

  return definePipeline({
    id: "localized-broll",
    workflow: "localized-broll",
    stages: {
      analyze, generate: generateStage, compose, render: renderStage,
      // QA: watch each render (vision + rubric) for caption / overlay legibility; reports only (no auto-fix here).
      review: createReviewStage({ dataDir: opts.dataDir, transport: opts.transport, target: (m, aspect) => compositionReviewTarget(m, aspect, m.composition.template === STRUCTURE_TEMPLATE ? structuredTemplateDir(m, opts.dataDir) : tdir(m)) }),
    },
    async regenerate(m, assetId, ctx) {
      const r = await regenerateAsset(m, assetId, {
        dataDir: opts.dataDir ?? ctx.dataDir, transport: opts.transport, fetch: opts.fetch, signal: ctx.signal, models: cfg.tasks,
        onProgress: (message) => ctx.emit({ message }), probe: opts.probe,
        pricing: (q) => estimateCost(cfg, q.endpoint_id, q.input, q.media),
      });
      ctx.emit({ asset_id: r.asset.id, cache_hit: false, cost_usd: r.asset.cost_usd ?? 0, message: `regenerated ${assetId} -> ${r.asset.id}` });
      // Rebuild dependants (e.g. the clip made from a regenerated reference image) in the same call. If that fails,
      // the error carries a manifest with the new (paid) asset so the caller can persist it.
      try {
        return await generateStage(r.manifest, ctx);
      } catch (e) {
        throw withManifest(e, r.manifest);
      }
    },
  });
}

export function createLocalizedBrollPipeline(opts: LocalizedBrollOptions = {}) {
  return asPipeline(createLocalizedBroll(opts), { dataDir: opts.dataDir });
}
export { resolveVariables };

/**
 * Reference ad → an on-brand REDESIGN (server; V4). Pure planning lives in lib/reference-plan.ts (audit, names,
 * colours) and lib/reference-design.ts (design plan); the layout engine is @ripple/design's archetypes.
 *
 * `importReferenceAd` (POST /api/projects/import?kind=reference_ad) makes a NEW design master from a competitor's
 * static: the normal static import (analyze + generate on fal, or zero calls when the image was analysed before)
 * reads it into layers (kept as `reference-source-design.json`, the thing we must NOT trace), then
 * `recreateReference` runs in the background:
 *   1. audit (vision LLM, `openrouter/router/vision`): competitor names, the idea (hook, angle, offer, proof) and the
 *      grammar (energy, density, palette roles, type contrast, layout family) — never coordinates;
 *   2. design plan (text LLM, `openrouter/router`, Opus by default, `RIPPLE_RECREATE_DESIGN_MODEL`): the distilled
 *      ad-design guide + the archetype catalogue + our brand tokens → archetype (never the reference's layout family),
 *      LOOK from brand tokens only, copy for the archetype's own slots (the user's lines verbatim), a picture brief;
 *      validated in code, one revision with the problems listed, then enforced (brand colours, names scrubbed);
 *   3. picture: EVERY archetype has one (V4.1: a type-only ad read flat and left 9:16's lower band empty). A FRESH
 *      plate per picture aspect from the plan's brief (fal-ai/nano-banana-pro text-to-image, subject / light / mood /
 *      brand palette, copy zones kept calm); the competitor's plate is never edited. If generation fails: a
 *      deterministic brand plate (radial, no full-frame linear gradient). Logo: the brand's own files (inverse on dark
 *      grounds). An offer whose meaning was adapted from the reference (nothing we were given says what the number is)
 *      becomes a non-blocking "assumed_offer" design note (params.design_notes: issues pill + master chip);
 *   4. layout: `buildArchetypeDesign` → 4:5 master + full 9:16 / 1:1 overrides, brand fonts, fitted type;
 *   5. design-quality: trace check (text-layout overlap vs the reference + a vision judge on the 4:5 still); a trace
 *      → ONE redesign with a different archetype family; impeccable detect on the compiled HTML (advisory);
 *   6. Copy / Brief prefill from the NEW copy (manifest.autofill, so typed edits are never overwritten);
 *   7. a vision check of the still for anything of the competitor that survived;
 *   8. the master gate (lib/master-gate.ts) + one deterministic repair pass when QA blocks (in the size QA found it,
 *      design fit-repair), then the gate runs again and the status follows that re-check.
 * Every LLM reply is cached by content hash under data/cache/reference-recreate/; images go through core's generate
 * (input-hash cache). Status: `params.reference.status` analyzing → recreating → done | needs_work | failed
 * (+ SSE `manifest` events; `step` {n, of, label} while it runs); the report is params.reference and reference.json.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { NO_BRAND_PRESET_ID } from "@ripple/core/brand";
import { UNDERSTANDING_MODEL } from "@ripple/core/ad-understanding";
import { generate, getTransport, loadBrandPreset, newAssetId, renderStills, uploadFile } from "@ripple/core/node";
import { Asset, Manifest, type Brand } from "@ripple/core/schema";
import {
  AD_SIZES,
  ARCHETYPES,
  buildArchetypeDesign,
  campaignDesignSchema,
  familyFor,
  heroAspect,
  heroCopyZones,
  SIZE_FRAMES,
  type AdSize,
  type CampaignDesign,
} from "@ripple/design";
import { BACKEND } from "./backend";
import { analysedFor, analyzeGenerateConvert, attachFonts, brandFontFamily, designFonts, designFromStaticProject } from "./design-import";
import { brandLogoFiles, letterbox } from "./design-edit";
import { copyProposal, frameCopy, mergeAutofill } from "./design-prefill";
import { filterAdvisory, layoutOverlap, parseTrace, runImpeccable, TRACE_OVERLAP, TRACE_SYSTEM, tracePrompt, writeMasterHtml, type AdvisoryRunner } from "./design-quality";
import { ApiError } from "./http";
import { callLlm, studioModel } from "./llm";
import { DATA_DIR, projectDir } from "./paths";
import { baseBrief, newProject, newProjectId, PENDING_HEADLINE } from "./project-inputs";
import { isDesignProject, publish } from "./runs";
import { runMasterGate, setDesignIssues, type GateIssue, type MasterGate } from "./master-gate";
import { designRepair, type DesignRepair } from "./master-repair";
import type { DesignNote } from "./design-notes";
import { loadManifest, saveManifest } from "./store";
import { getUpload, uploadsDir } from "./uploads";
import {
  AUDIT_ENDPOINT,
  AUDIT_SYSTEM,
  CHECK_SYSTEM,
  RECREATE_VERSION,
  ReferenceAudit,
  auditPrompt,
  checkPrompt,
  competitorNames,
  parseAudit,
  parseCheck,
  referenceTextLayers,
} from "./reference-plan";
import {
  archetypeBrand,
  DESIGN_ENDPOINT,
  designPrompt,
  designSystemPrompt,
  enforcePlan,
  fallbackPlan,
  offerAssumption,
  parseDesignPlan,
  platePromptFromPlan,
  recreateDesignModel,
  validatePlan,
  type DesignPlan,
  type PlanContext,
} from "./reference-design";

const now = () => new Date().toISOString();
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export interface ReferenceImportInput {
  upload_sha: string;
  name?: string;
  brand_id: string;
  /** What the recreated ad should say / do ("Promote payroll to SF startups"). */
  brief?: string;
  /** Lines that must appear verbatim ("Hey, SF startups", "$500 off your first bill"). */
  lines?: string[];
}

export interface ReferenceImportResult {
  manifest: Manifest;
  /** "analyzing": layers are being read off the ad (fal); "recreating": layers exist, the recreate is running. */
  status: "analyzing" | "recreating";
  warnings: string[];
}

export type ReferenceParams = NonNullable<Manifest["params"]["reference"]> & {
  sha: string;
  kind: "competitor";
  status?: "analyzing" | "recreating" | "done" | "needs_work" | "failed";
  /** While analyzing / recreating: which step of the recreate is running (the editor shows "step n of N"). */
  step?: { n: number; of: number; label: string };
  brief?: string;
  lines?: string[];
  [k: string]: unknown;
};
const refOf = (m: Pick<Manifest, "params">) => (m.params as { reference?: ReferenceParams }).reference;

async function setReference(projectId: string, patch: Partial<ReferenceParams>): Promise<Manifest | null> {
  const m = await loadManifest(projectId);
  if (!m) return null;
  const ref = refOf(m);
  if (!ref) return m;
  const saved = await saveManifest({ ...m, params: { ...m.params, reference: { ...ref, ...patch } }, updated_at: now() });
  publish(projectId, { event: "manifest", data: saved });
  return saved;
}

/** The recreate's steps, as the editor's overlay counts them. */
export const RECREATE_STEPS = ["Reading the ad into layers", "Reading the competitor's ad", "Designing your ad", "Making the picture, logo and layout", "Checking the result (render + QA)"] as const;
export const stepOf = (n: number, label: string = RECREATE_STEPS[n - 1] ?? "") => ({ n, of: RECREATE_STEPS.length, label });

/** Set a reference project's recreate status (scripts / retries). */
export const setReferenceStatus = (projectId: string, status: NonNullable<ReferenceParams["status"]>) => setReference(projectId, { status, error: undefined });

/**
 * Competitor static → a NEW design master on our brand, recreated in the background. Brand is required (a recreate
 * needs a brand to recreate into). Returns 202-style statuses; poll the project or listen to its events.
 */
export async function importReferenceAd(
  o: ReferenceImportInput,
  run: (projectId: string) => Promise<void> = analyzeGenerateRecreate,
  recreate: (projectId: string) => Promise<void> = (id) => recreateReference(id).then(() => {}),
): Promise<ReferenceImportResult> {
  if (!o.brand_id || o.brand_id === NO_BRAND_PRESET_ID) throw new ApiError(400, "brand_required", "Pick the brand to recreate this ad with.");
  const preset = await loadBrandPreset(o.brand_id, DATA_DIR);
  if (!preset) throw new ApiError(404, "brand_not_found", `brand ${o.brand_id} not found`);
  const brand = preset.brand;
  const up = await getUpload(o.upload_sha);
  if (!up || up.kind !== "image") throw new ApiError(404, "upload_not_found", "That image is no longer in the upload library. Upload it again.");
  const lines = (o.lines ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 8);
  const reference: ReferenceParams = { sha: o.upload_sha, kind: "competitor", ...(o.brief?.trim() ? { brief: o.brief.trim().slice(0, 2000) } : {}), ...(lines.length ? { lines } : {}) };
  const stem = up.original_name.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "Reference ad";
  const name = (o.name?.trim() || `${stem} → ${brand.name}`).slice(0, 120);

  // Analysed before (same image): layers come from that project with zero fal calls; recreate right away.
  const done = await analysedFor(o.upload_sha);
  if (done) {
    const id = newProjectId("static-to-motion", name);
    const res = await designFromStaticProject(done, {
      id, name, brand, lineageSource: o.upload_sha, enrich: false, noParent: true,
      params: { reference: { ...reference, status: "recreating", step: stepOf(2) }, copy_from_source: false },
    });
    // Nothing of the competitor's brief carries over: our brand's base brief, the reference kept as the Source.
    const b0 = baseBrief("static-to-motion", name, brand);
    const brief = { ...b0, approved_copy: { ...b0.approved_copy, headline: PENDING_HEADLINE }, references: res.manifest.brief.references };
    const manifest = await saveManifest({ ...res.manifest, brief, updated_at: now() });
    void recreate(id);
    return { manifest, status: "recreating", warnings: res.warnings };
  }
  const m = await newProject({ workflow: "static-to-motion", inputs: { source: { upload: o.upload_sha } }, name, brand_id: o.brand_id });
  const manifest = await saveManifest({
    ...m,
    // The analyze must not copy the competitor's words into Copy: the recreate writes ours.
    params: { ...m.params, copy_from_source: false, reference: { ...reference, status: "analyzing", step: stepOf(1) } },
    ad_id: m.id,
    lineage: { derived_via: "import", source: o.upload_sha, created_at: now() },
  });
  await fs.writeFile(path.join(projectDir(m.id), "import.json"), JSON.stringify({ at: now(), kind: "reference_ad", source: o.upload_sha, status: "analyzing" }, null, 2));
  void run(m.id);
  return { manifest, status: "analyzing", warnings: [] };
}

/** Background job: analyze + generate + convert (lib/design-import), then recreate. */
export async function analyzeGenerateRecreate(projectId: string): Promise<void> {
  const before = await loadManifest(projectId);
  if (!before || !isDesignProject(before)) await analyzeGenerateConvert(projectId);
  const m = await loadManifest(projectId);
  if (!m || !isDesignProject(m)) {
    await setReference(projectId, { status: "failed", error: "Couldn't read the ad into layers (analyze / generate failed); see the run log." });
    return;
  }
  await recreateReference(projectId).catch((e) => console.error(`[recreate ${projectId}]`, e));
}

// ---------------------------------------------------------------------------------------------------------------
// Model calls (injectable) + cache
// ---------------------------------------------------------------------------------------------------------------

export interface ModelReply {
  text: string;
  endpoint_id: string;
  model: string;
  cost_usd: number;
}
export type VisionFn = (o: { system: string; prompt: string; images: string[] }) => Promise<ModelReply>;
export type TextFn = (o: { system: string; prompt: string; model?: string; maxTokens?: number }) => Promise<ModelReply>;
/** A fresh picture from a prompt at a nano-banana aspect ("4:5"); returns the new asset (file under the project). */
export type PlateFn = (m: Manifest, o: { prompt: string; aspect: string; onProgress: (msg: string) => void }) => Promise<Asset>;

export const recreateVisionModel = () => process.env.RIPPLE_RECREATE_VISION_MODEL ?? UNDERSTANDING_MODEL;
export const recreateCopyModel = () => process.env.RIPPLE_RECREATE_COPY_MODEL ?? studioModel();
export const PLATE_ENDPOINT = "fal-ai/nano-banana-pro";
const PLATE_USD = 0.15;

const falVision: VisionFn = async ({ system, prompt, images }) => {
  const urls: string[] = [];
  for (const f of images) urls.push(await uploadFile(f, { dataDir: DATA_DIR }));
  const model = recreateVisionModel();
  let data: unknown;
  try {
    ({ data } = await getTransport().subscribe(AUDIT_ENDPOINT, { input: { model, system_prompt: system, prompt, image_urls: urls, temperature: 0.2, max_tokens: 4000, reasoning: true } }));
  } catch (e) {
    const err = e as Error & { status?: number };
    throw new Error(`${AUDIT_ENDPOINT} failed${err.status ? ` (${err.status})` : ""}: ${err.message}`);
  }
  const d = data as { output?: unknown; usage?: { cost?: unknown } };
  if (typeof d.output !== "string" || !d.output.trim()) throw new Error(`${AUDIT_ENDPOINT} returned no text`);
  return { text: d.output, endpoint_id: AUDIT_ENDPOINT, model, cost_usd: typeof d.usage?.cost === "number" ? d.usage.cost : 0.03 };
};

const falText: TextFn = async ({ system, prompt, model, maxTokens }) => {
  const r = await callLlm({ system, prompt, model: model ?? recreateCopyModel(), temperature: 0.7, maxTokens: maxTokens ?? 3000 });
  return { text: r.text, endpoint_id: DESIGN_ENDPOINT, model: r.model, cost_usd: r.cost_usd ?? 0.01 };
};

const falPlate: PlateFn = async (m, { prompt, aspect, onProgress }) => {
  onProgress("Nano Banana Pro is painting the picture (about 30 s)…");
  const a = await generate(
    { endpoint_id: PLATE_ENDPOINT, role: "recreate_plate", kind: "image", input: { prompt, aspect_ratio: aspect, resolution: "2K", output_format: "png", num_images: 1 }, references: [] },
    { projectId: m.id, dataDir: DATA_DIR, manifest: m, pricing: () => PLATE_USD, onProgress },
  );
  if (!a.local_path) throw new Error("the picture came back without a file");
  return a;
};

async function fileSha(f: string) {
  return sha256(await fs.readFile(f));
}

/** Cache a model reply by everything that went into it (step, endpoint, model, prompts, image bytes). */
async function cachedReply(step: string, key: Record<string, unknown>, call: () => Promise<ModelReply>): Promise<ModelReply & { cache_hit: boolean }> {
  const file = path.join(DATA_DIR, "cache", "reference-recreate", `${sha256(JSON.stringify({ v: RECREATE_VERSION, step, ...key }))}.json`);
  try {
    const hit = JSON.parse(await fs.readFile(file, "utf8")) as ModelReply;
    return { ...hit, cost_usd: 0, cache_hit: true };
  } catch {
    /* miss */
  }
  const r = await call();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(r, null, 2));
  return { ...r, cache_hit: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------------------------------------------

const plateLayer = (d: CampaignDesign) => d.layers.find((l) => l.role === "plate" && l.kind === "image" && l.visible && l.src?.revisionId);
const productLayer = (d: CampaignDesign) => d.layers.find((l) => l.role === "character" && l.kind === "image" && l.visible && l.src?.revisionId);
const fileOf = (m: Manifest, id?: string) => {
  const a = id ? m.assets.find((x) => x.id === id) : undefined;
  return a?.local_path ? path.join(projectDir(m.id), a.local_path) : undefined;
};

const localImageAsset = (id: string, role: string, endpoint: string, rel: string, input: Record<string, unknown>, w: number, h: number): Asset =>
  Asset.parse({
    id, kind: "image", role, endpoint_id: endpoint, input, input_hash: sha256(JSON.stringify({ endpoint, input })), references: [], depends_on: [], output_url: null, local_path: rel,
    media: { width: w, height: h, content_type: "image/png" }, status: "succeeded", created_at: now(), cache_hit: false, invalidated: false,
  });

/** The brand's logo files as design assets (trimmed PNG): primary (light grounds) and inverse (dark grounds). */
async function brandLogoAssets(m: Manifest): Promise<{ assets: Asset[]; logo: { primary?: { id: string; aspect: number }; inverse?: { id: string; aspect: number } } }> {
  const files = await brandLogoFiles(m);
  if (!files) return { assets: [], logo: {} };
  const assets: Asset[] = [];
  const logo: { primary?: { id: string; aspect: number }; inverse?: { id: string; aspect: number } } = {};
  await fs.mkdir(path.join(projectDir(m.id), "assets/design/edits"), { recursive: true });
  for (const tone of ["primary", "inverse"] as const) {
    const file = files[tone];
    if (!file) continue;
    const id = newAssetId("logo_cutout");
    const rel = `assets/design/edits/${id}.png`;
    const img = /\.svg$/i.test(file) ? sharp(file, { density: 600 }).resize({ width: 1600 }) : sharp(file);
    const info = await img.trim({ threshold: 1 }).png().toFile(path.join(projectDir(m.id), rel));
    assets.push(localImageAsset(id, "logo_cutout", "local:brand-logo", rel, { brand_file: path.basename(file), tone, via: "reference-recreate" }, info.width, info.height));
    logo[tone] = { id, aspect: info.width / Math.max(1, info.height) };
  }
  return { assets, logo };
}

/** Deterministic brand plate: a radial wash from the light stop through the primary, one soft accent disc. No text. */
export async function brandPlate(m: Manifest, aspect: string): Promise<Asset> {
  const [aw, ah] = aspect.split(":").map(Number) as [number, number];
  const long = 1600;
  const w = aw >= ah ? long : Math.round((long * aw) / ah);
  const h = aw >= ah ? Math.round((long * ah) / aw) : long;
  const c = m.brand.colors;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><radialGradient id="g" cx="38%" cy="36%" r="85%"><stop offset="0" stop-color="${c.primary_light ?? c.primary}"/><stop offset="0.55" stop-color="${c.primary}"/><stop offset="1" stop-color="${c.primary_deep ?? c.primary}"/></radialGradient><radialGradient id="a" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="${c.accent}" stop-opacity="0.95"/><stop offset="1" stop-color="${c.accent}" stop-opacity="0.75"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${Math.round(w * 0.66)}" cy="${Math.round(h * 0.58)}" r="${Math.round(Math.min(w, h) * 0.24)}" fill="url(#a)"/></svg>`;
  const id = newAssetId("recreate_plate");
  const rel = `assets/design/edits/${id}.png`;
  await fs.mkdir(path.join(projectDir(m.id), "assets/design/edits"), { recursive: true });
  await sharp(Buffer.from(svg)).png().toFile(path.join(projectDir(m.id), rel));
  return localImageAsset(id, "recreate_plate", "local:brand-plate", rel, { aspect, colors: c }, w, h);
}

// ---------------------------------------------------------------------------------------------------------------
// Recreate
// ---------------------------------------------------------------------------------------------------------------

export interface RecreateDeps {
  vision?: VisionFn;
  text?: TextFn;
  /** Fresh pictures (default fal nano-banana-pro; mock backend: the deterministic brand plate). */
  plate?: PlateFn;
  /** Render the settled still of the design (abs path), or null to skip the vision checks. */
  still?: (m: Manifest) => Promise<string | null>;
  /** Master gate: render every aspect + full review (default lib/master-gate runMasterGate). */
  gate?: (projectId: string) => Promise<MasterGate>;
  /** The one automatic repair pass when QA blocks (default: the pipeline's legibility guarantee, else the studio's). */
  repair?: DesignRepair;
  /** Advisory design lint on the compiled HTML (default impeccable detect, when available offline). */
  advisory?: AdvisoryRunner;
}

async function defaultStill(m: Manifest): Promise<string | null> {
  if (BACKEND.id === "mock") return null;
  const d = m.design!;
  const r = d.base.width / d.base.height;
  const aspect = (["9:16", "4:5", "1:1"] as const).filter((a) => m.aspect_ratios.includes(a)).sort((a, b) => {
    const v = (s: string) => Math.abs(Math.log(Number(s.split(":")[0]) / Number(s.split(":")[1]) / r));
    return v(a) - v(b);
  })[0] ?? "1:1";
  const out = await renderStills(m, { dataDir: DATA_DIR }, [aspect as "1:1"]);
  const rel = out[aspect];
  return rel ? path.join(projectDir(m.id), rel) : null;
}

export interface RecreateResult {
  manifest: Manifest;
  warnings: string[];
  cost_usd: number;
}

/**
 * Recreate a reference-ad design project with its brand (see the file header). Idempotent on the inputs: model
 * replies and pictures are cached, so a retry after a failure costs only what had not run yet.
 */
export async function recreateReference(projectId: string, deps: RecreateDeps = {}): Promise<RecreateResult> {
  try {
    return await recreate(projectId, deps);
  } catch (e) {
    await setReference(projectId, { status: "failed", error: (e as Error).message.slice(0, 500) });
    throw e;
  }
}

type ModelRow = { step: string; endpoint_id: string; model: string; cache_hit?: boolean };

async function recreate(projectId: string, deps: RecreateDeps): Promise<RecreateResult> {
  const mock = BACKEND.id === "mock";
  const vision = deps.vision ?? (mock ? undefined : falVision);
  const text = deps.text ?? (mock ? undefined : falText);
  const plateFn = deps.plate ?? (mock ? undefined : falPlate);
  const still = deps.still ?? defaultStill;
  const advisory = deps.advisory ?? (mock ? undefined : runImpeccable);

  const mStart = await setReference(projectId, { status: "recreating", error: undefined, step: stepOf(2) });
  if (!mStart?.design) throw new ApiError(409, "no_design", "This project has no layers to recreate yet.");
  // The layers as read off the competitor's ad (snapshot on the first pass): what the audit reads and what the trace
  // check compares against. A retry is a clean re-run (model replies and pictures come from the caches).
  const snap = path.join(projectDir(projectId), "reference-source-design.json");
  let sourceDesign: CampaignDesign;
  try {
    sourceDesign = JSON.parse(await fs.readFile(snap, "utf8")) as CampaignDesign;
  } catch {
    sourceDesign = mStart.design;
    await fs.writeFile(snap, JSON.stringify(sourceDesign, null, 2));
  }
  const m0 = { ...mStart, design: sourceDesign } as Manifest & { design: CampaignDesign };
  const ref = refOf(m0);
  if (!ref) throw new ApiError(409, "not_reference", "This project isn't a reference-ad recreate.");
  const brand: Brand = m0.brand;
  const warnings: string[] = [];
  const models: ModelRow[] = [];
  let cost = 0;
  const onProgress = (message: string) => publish(projectId, { event: "design", data: { status: "progress", message: `Recreate: ${message}` } });

  // 1. Audit + idea: the competitor's ad as published, its plate and product picture.
  const up = await getUpload(ref.sha);
  const refFile = up ? path.join(uploadsDir(), up.file) : undefined;
  const plate0 = plateLayer(m0.design), product0 = productLayer(m0.design);
  const imgs = [
    ...(refFile ? [{ label: "the competitor's ad as published", file: refFile }] : []),
    ...(fileOf(m0, plate0?.src?.revisionId) ? [{ label: "its background plate (text removed)", file: fileOf(m0, plate0?.src?.revisionId)! }] : []),
    ...(fileOf(m0, product0?.src?.revisionId) ? [{ label: "its product picture (cut out)", file: fileOf(m0, product0?.src?.revisionId)! }] : []),
  ];
  const layers = referenceTextLayers(m0.design);
  let audit: ReferenceAudit = ReferenceAudit.parse({});
  if (vision) {
    onProgress("reading the reference ad…");
    const prompt = auditPrompt({ layers, images: imgs.map((i) => i.label), brandName: brand.name });
    const shas = await Promise.all(imgs.map((i) => fileSha(i.file)));
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const p = attempt ? `${prompt}\n\nYour previous reply was rejected: ${String((last as Error)?.message ?? last).slice(0, 300)}. Return valid JSON.` : prompt;
      const r = await cachedReply("audit", { endpoint: AUDIT_ENDPOINT, model: recreateVisionModel(), system: AUDIT_SYSTEM, prompt: p, shas }, () => vision({ system: AUDIT_SYSTEM, prompt: p, images: imgs.map((i) => i.file) }));
      cost += r.cost_usd;
      try {
        audit = parseAudit(r.text, brand.name);
        models.push({ step: "audit", endpoint_id: r.endpoint_id, model: r.model, cache_hit: r.cache_hit });
        last = undefined;
        break;
      } catch (e) {
        last = e;
      }
    }
    if (last) warnings.push(`couldn't read the reference audit (${(last as Error).message}); recreated without it`);
  }
  const competitors = competitorNames(audit, layers, brand);

  // Shared inputs: fonts, logos (once; the design is rebuilt if the trace check asks for a redesign).
  const fonts = await attachFonts(projectId, brand);
  const face = (f: string) => brandFontFamily(f, fonts);
  const aBrand = archetypeBrand(brand, face);
  const logos = await brandLogoAssets(m0);
  if (!logos.assets.length) warnings.push(`${brand.name} has no logo file: the ad carries no logo`);
  const ctx: PlanContext = {
    brand, competitors, audit, brief: ref.brief, lines: ref.lines,
    product: [m0.brief.product, m0.brief.goal].filter((x) => x && x !== m0.name && x !== PENDING_HEADLINE).join(". ") || brand.name,
    claims: m0.brief.claims.filter((c) => c.approved).map((c) => c.text).slice(0, 8),
    hasLogo: logos.assets.length > 0,
  };

  // 2. Design plan (one model call, validated; one revision with the problems; then enforced).
  const planDesign = async (exclude: string[]): Promise<{ plan: DesignPlan; fixes: string[]; problems: string[] }> => {
    const c = { ...ctx, exclude };
    if (!text) return { ...enforcePlan(fallbackPlan(c), c), problems: [] };
    const system = await designSystemPrompt(c);
    const base = designPrompt(c);
    let prompt = base;
    let plan: DesignPlan | undefined;
    let problems: string[] = [];
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await cachedReply("design", { endpoint: DESIGN_ENDPOINT, model: recreateDesignModel(), system, prompt }, () => text({ system, prompt, model: recreateDesignModel(), maxTokens: 5000 }));
      cost += r.cost_usd;
      models.push({ step: attempt ? "design-revise" : "design", endpoint_id: r.endpoint_id, model: r.model, cache_hit: r.cache_hit });
      try {
        const p = parseDesignPlan(r.text, c);
        problems = validatePlan(p, c);
        plan = p;
        if (!problems.length || attempt >= 1) break;
        prompt = `${base}\n\nYour previous plan:\n${r.text.slice(0, 4000)}\n\nIt was rejected for: ${problems.map((x) => `- ${x}`).join("\n")}\nRevise it and return the full JSON.`;
      } catch (e) {
        lastErr = e;
        if (plan) break;
        prompt = `${base}\n\nYour previous reply was rejected: ${String((e as Error).message ?? e).slice(0, 300)}. Return the full JSON.`;
      }
    }
    if (!plan) {
      warnings.push(`the design model's reply failed (${String((lastErr as Error)?.message ?? lastErr).slice(0, 160)}); used the deterministic design`);
      return { ...enforcePlan(fallbackPlan(c), c), problems: [] };
    }
    return { ...enforcePlan(plan, c), problems };
  };

  // 3 + 4. Pictures (one per distinct picture aspect) and the layout in every size.
  const plates = new Map<string, { asset: Asset; aspect: string; prompt: string; fallback?: string }>();
  const newAssets: Asset[] = [...fonts.assets, ...logos.assets];
  const buildDesign = async (plan: DesignPlan) => {
    const heroes: Partial<Record<AdSize, string>> = {};
    const briefs: CampaignDesign["plateBriefs"] = [];
    for (const size of AD_SIZES) {
      const r = heroAspect(plan.archetype, size);
      if (!r) continue;
      const aspect = letterbox(Math.round(r * 1000), 1000).ratio;
      const zones = heroCopyZones(plan.archetype, size);
      const prompt = platePromptFromPlan(plan, brand, zones, audit.idea?.energy);
      const key = `${aspect}|${prompt}`;
      if (!plates.has(key)) {
        let entry: { asset: Asset; aspect: string; prompt: string; fallback?: string };
        try {
          if (!plateFn) throw new Error("no image model (mock backend)");
          onProgress(`making the ${aspect} picture…`);
          const a = await plateFn({ ...m0, assets: [...m0.assets, ...newAssets] }, { prompt, aspect, onProgress });
          if (!a.cache_hit) cost += PLATE_USD;
          models.push({ step: "plate", endpoint_id: a.endpoint_id ?? PLATE_ENDPOINT, model: a.endpoint_id ?? PLATE_ENDPOINT, cache_hit: a.cache_hit });
          entry = { asset: a, aspect, prompt };
        } catch (e) {
          const why = (e as Error).message.slice(0, 200);
          if (plateFn) warnings.push(`the ${aspect} picture failed (${why}); used the brand plate`);
          entry = { asset: await brandPlate(m0, aspect), aspect, prompt, fallback: why };
        }
        plates.set(key, entry);
        newAssets.push(entry.asset);
      }
      const e = plates.get(key)!;
      heroes[size] = e.asset.id;
      const f = SIZE_FRAMES[size];
      if (!briefs.some((b) => b.id === `plate-${size.replace(":", "x")}`)) briefs.push({ id: `plate-${size.replace(":", "x")}`, family: familyFor(f.width, f.height), prompt: prompt.slice(0, 4000), copyZones: zones, aspect: size });
    }
    const built = buildArchetypeDesign({
      archetype: plan.archetype, look: plan.look, copy: plan.copy, brand: aBrand, logo: logos.logo, heroes,
      fonts: [{ family: aBrand.fonts.heading, system: true }], mechanism: `${plan.archetype.name}: ${plan.why}`.slice(0, 200), seed: m0.design.seed, duration: m0.design.duration,
    });
    // Font declarations for the faces and weights actually used.
    const uses = new Map<string, Set<number>>();
    for (const l of built.design.layers) if (l.kind === "text" && l.style.fontFamily) (uses.get(l.style.fontFamily) ?? uses.set(l.style.fontFamily, new Set()).get(l.style.fontFamily)!).add(l.style.fontWeight ?? 400);
    for (const v of Object.values(built.design.sizes ?? {})) for (const [id, o] of Object.entries(v.layers)) {
      const l = built.design.layers.find((x) => x.id === id);
      if (l?.kind === "text" && o.style?.fontFamily) (uses.get(o.style.fontFamily) ?? uses.set(o.style.fontFamily, new Set()).get(o.style.fontFamily)!).add(o.style.fontWeight ?? l.style.fontWeight ?? 400);
    }
    const design = campaignDesignSchema.parse({ ...built.design, fonts: designFonts(uses, fonts.fontAssets), plateBriefs: briefs });
    return { design, warnings: built.warnings };
  };

  await setReference(projectId, { step: stepOf(3) });
  onProgress("designing your ad…");
  let attempt = await planDesign([]);
  await setReference(projectId, { step: stepOf(4) });
  onProgress(`laying out "${attempt.plan.archetype.name}" in 4:5, 9:16 and 1:1…`);
  let built = await buildDesign(attempt.plan);
  const withDesign = (d: CampaignDesign) => ({ ...m0, design: d, aspect_ratios: [...new Set([...m0.aspect_ratios, "9:16", "4:5", "1:1"])] as Manifest["aspect_ratios"], assets: [...m0.assets, ...newAssets.filter((a) => !m0.assets.some((x) => x.id === a.id))] }) as Manifest & { design: CampaignDesign };
  let cur = withDesign(built.design);

  // 5. Design quality: is it a trace of the reference? (one redesign with a different family if so)
  type Trace = { overlap: number; vision?: { similarity: number; trace: boolean; same: string[]; notes: string }; blocking: boolean; archetype: string };
  const traceOf = async (m: Manifest & { design: CampaignDesign }, archetype: string): Promise<{ t: Trace; still?: string }> => {
    const overlap = layoutOverlap(sourceDesign, m.design);
    let v: Trace["vision"];
    let stillFile: string | undefined;
    try {
      stillFile = (await still(m)) ?? undefined;
      if (stillFile && vision && refFile) {
        onProgress("checking it isn't a trace of the reference…");
        const prompt = tracePrompt({ brandName: brand.name });
        const r = await cachedReply("trace", { endpoint: AUDIT_ENDPOINT, model: recreateVisionModel(), system: TRACE_SYSTEM, prompt, shas: [await fileSha(refFile), await fileSha(stillFile)] }, () => vision({ system: TRACE_SYSTEM, prompt, images: [refFile, stillFile!] }));
        cost += r.cost_usd;
        models.push({ step: "trace", endpoint_id: r.endpoint_id, model: r.model, cache_hit: r.cache_hit });
        const p = parseTrace(r.text);
        v = { similarity: p.similarity, trace: p.trace, same: p.same, notes: p.notes };
      }
    } catch (e) {
      warnings.push(`trace check skipped: ${(e as Error).message.slice(0, 200)}`);
    }
    const blocking = overlap >= TRACE_OVERLAP || !!(v && (v.trace || v.similarity >= 7));
    return { t: { overlap, ...(v ? { vision: v } : {}), blocking, archetype }, still: stillFile };
  };
  let { t: trace, still: stillFile } = await traceOf(cur, attempt.plan.archetype.id);
  const traces: Trace[] = [trace];
  if (trace.blocking) {
    const fam = attempt.plan.archetype.family;
    const exclude = ARCHETYPES.filter((a) => a.family === fam).map((a) => a.id);
    onProgress("too close to the reference: redesigning with a different layout…");
    warnings.push(`first design (${attempt.plan.archetype.id}) read as a trace of the reference${trace.vision?.same.length ? ` (${trace.vision.same.join("; ")})` : ""}; redesigned`);
    attempt = await planDesign(exclude);
    built = await buildDesign(attempt.plan);
    cur = withDesign(built.design);
    ({ t: trace, still: stillFile } = await traceOf(cur, attempt.plan.archetype.id));
    traces.push(trace);
    if (trace.blocking) warnings.push(`the redesign (${attempt.plan.archetype.id}) still reads close to the reference; review it`);
  }
  const plan = attempt.plan;
  warnings.push(...attempt.fixes.map((f) => `design: ${f}`), ...built.warnings.map((w) => `layout: ${w}`));
  // An offer we had to assume (adapted from the reference's offer type): a note to confirm, never a blocker.
  const assumed = offerAssumption(plan, { ...ctx, brand });
  const offerLayers = Object.fromEntries(cur.design.layers.filter((l) => (l.id === "offer" || l.id === "offer-label") && l.kind === "text" && l.text).map((l) => [l.id, l.text!]));
  const notes: DesignNote[] = assumed && Object.keys(offerLayers).length ? [{ kind: "assumed_offer", element: "offer", note: assumed, layers: offerLayers, at: now() }] : [];
  if (attempt.problems.length) warnings.push(...attempt.problems.map((p) => `design plan: ${p}`));

  // Advisory lint (impeccable detect) on the compiled 4:5 master.
  let advisoryOut: { ran: boolean; findings: { rule: string; name: string; severity: string; note: string }[]; note?: string } = { ran: false, findings: [] };
  if (advisory) {
    try {
      const dir = path.join(projectDir(projectId), "design-check");
      const rel = (id: string) => {
        const a = cur.assets.find((x) => x.id === id);
        return a?.local_path ? path.relative(dir, path.join(projectDir(projectId), a.local_path)) : undefined;
      };
      const html = await writeMasterHtml(cur.design, dir, rel);
      const found = await advisory(html);
      if (found) {
        const kept = filterAdvisory(found, [brand.fonts.heading, brand.fonts.body]);
        advisoryOut = { ran: true, findings: kept };
        if (kept.length) warnings.push(`impeccable (advisory): ${kept.slice(0, 4).map((f) => `${f.name}${f.note ? ` — ${f.note.slice(0, 80)}` : ""}`).join("; ")}`);
      } else advisoryOut = { ran: false, findings: [], note: "impeccable detect not available offline" };
    } catch (e) {
      advisoryOut = { ran: false, findings: [], note: (e as Error).message.slice(0, 200) };
    }
  }

  // 6. Copy / Brief prefill from the NEW copy (and our brand), never the competitor's.
  const fc = frameCopy(cur.design);
  const proposed: Record<string, unknown> = {
    ...copyProposal(fc),
    "brief.product": brand.name,
    ...(ref.brief ? { "brief.goal": ref.brief } : {}),
    ...(audit.audience ? { "brief.audience": audit.audience } : {}),
    ...(brand.website ? { "brief.approved_copy.cta_url": brand.website } : {}),
  };

  // 7. Leftover-branding check on the still.
  let check: { clean: boolean; found: string[]; still?: string; skipped?: string } = { clean: true, found: [], skipped: "no still" };
  try {
    if (stillFile && vision) {
      onProgress("checking the result for leftover branding…");
      const prompt = checkPrompt({ competitors, brandName: brand.name });
      const r = await cachedReply("check", { endpoint: AUDIT_ENDPOINT, model: recreateVisionModel(), system: CHECK_SYSTEM, prompt, shas: [await fileSha(stillFile)] }, () => vision({ system: CHECK_SYSTEM, prompt, images: [stillFile!] }));
      cost += r.cost_usd;
      models.push({ step: "check", endpoint_id: r.endpoint_id, model: r.model, cache_hit: r.cache_hit });
      const c = parseCheck(r.text);
      check = { ...c, still: path.relative(projectDir(projectId), stillFile) };
      if (!c.clean) warnings.push(`final check found: ${c.found.join("; ") || "something of the competitor"}`);
    } else if (stillFile) check = { clean: true, found: [], still: path.relative(projectDir(projectId), stillFile), skipped: "no vision model (mock)" };
  } catch (e) {
    check = { clean: true, found: [], skipped: `still / check failed: ${(e as Error).message.slice(0, 200)}` };
    warnings.push(check.skipped!);
  }

  // Save onto the latest manifest (the user may have typed while this ran: autofill keeps their fields).
  const latest = (await loadManifest(projectId))!;
  const merged = mergeAutofill(latest, proposed, { source: "static", baseline: latest, status: "done", model: models.map((x) => `${x.endpoint_id} ${x.model}`).join(", ") });
  const refText = (role: string) => layers.find((l) => l.role === role)?.text;
  const roleOf = (slot: string) => plan.archetype.slots[slot as keyof typeof plan.archetype.slots]?.role ?? "other";
  const report: ReferenceParams & Record<string, unknown> = {
    ...refOf(latest)!, status: "recreating", step: stepOf(5), version: RECREATE_VERSION, competitors,
    design: {
      archetype: plan.archetype.id, name: plan.archetype.name, family: plan.archetype.family, reference_family: audit.idea?.layout_family ?? null,
      why: plan.why, look: plan.look, banned: plan.banned, critique: plan.critique, fixes: attempt.fixes,
      ...(plan.offerSource ? { offer_source: plan.offerSource } : {}), ...(plan.plate ? { plate: plan.plate } : {}),
    },
    ...(assumed ? { assumptions: [assumed] } : {}),
    copy: Object.fromEntries(Object.entries(plan.copy).map(([slot, t]) => [slot, { ...(refText(roleOf(slot)) ? { from: refText(roleOf(slot)) } : {}), to: t }])),
    plates: [...plates.values()].map((p) => ({ aspect: p.aspect, asset_id: p.asset.id, endpoint_id: p.asset.endpoint_id, ...(p.fallback ? { fallback: p.fallback } : {}) })),
    audit: { message: audit.message, structure: audit.structure, plate: audit.plate, product: audit.product, idea: audit.idea },
    design_check: { trace: traces, advisory: advisoryOut },
    models, cost_usd: Math.round(cost * 1000) / 1000, warnings, check, at: now(),
  };
  const traceIssues: GateIssue[] = trace.blocking
    ? [{ aspect: "4:5", element: "layout", kind: "other" as GateIssue["kind"], note: `Reads as a trace of the reference (${trace.vision?.same.join("; ") || `text layout overlap ${trace.overlap}`}).`, source: "gate", severity: "high" }]
    : [];
  const saved = await saveManifest(Manifest.parse({
    ...latest,
    design: cur.design,
    aspect_ratios: cur.aspect_ratios,
    assets: [...latest.assets, ...cur.assets.filter((a) => !latest.assets.some((x) => x.id === a.id))],
    brief: merged.brief, brand: latest.brand, autofill: merged.autofill,
    params: { ...latest.params, reference: report, design_notes: notes },
    design_history: [...latest.design_history, { at: now(), ops: [] as unknown[], label: `Redesigned for ${brand.name} (${plan.archetype.name})` }].slice(-50),
    stages: { ...latest.stages, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } },
    updated_at: now(),
  }));
  await setDesignIssues(projectId, saved.design!, traceIssues);
  publish(projectId, { event: "manifest", data: saved });
  onProgress("checking the result (render + QA)…");

  // 8. Real QA: the master gate (every aspect rendered + layout / contrast / vision review); one repair pass if blocked.
  const gate = deps.gate ?? ((id: string) => runMasterGate(id));
  let qa = await gate(projectId);
  let repair: { applied: string[]; source: string } | undefined;
  if (qa.status === "needs_work") {
    const fix = deps.repair ? { fn: deps.repair, source: "injected" } : await designRepair();
    try {
      const m = (await loadManifest(projectId))!;
      const { ops, applied } = await fix.fn(m as Manifest & { design: CampaignDesign }, { projectDir: projectDir(projectId), issues: qa.issues });
      if (ops.length) {
        onProgress(`repairing what QA found (${applied.length} fix${applied.length === 1 ? "" : "es"})…`);
        await setReference(projectId, { step: stepOf(5, "Repairing what QA found, then checking again") });
        const cur2 = (await loadManifest(projectId))!;
        const { applyDesignOps } = await import("@ripple/design");
        const repaired = applyDesignOps(cur2.design!, ops);
        await saveManifest({
          ...cur2, design: repaired,
          design_history: [...cur2.design_history, { at: now(), ops: ops as unknown[], label: "Automatic QA repair" }].slice(-50),
          updated_at: now(),
        });
        await setDesignIssues(projectId, repaired, traceIssues);
        repair = { applied, source: fix.source };
        qa = await gate(projectId);
      } else repair = { applied: [], source: fix.source };
    } catch (e) {
      warnings.push(`automatic repair failed: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  const blocking = qa.status === "needs_work";
  if (blocking) warnings.push(`QA: ${qa.label.toLowerCase()} (${qa.issues.slice(0, 4).map((i) => `${i.element}: ${i.note || i.kind}`).join("; ")})`);
  const final = (await loadManifest(projectId))!;
  const done = {
    ...refOf(final)!, ...report, step: undefined, warnings,
    status: blocking || !check.clean || trace.blocking ? ("needs_work" as const) : ("done" as const),
    check: { ...check, clean: check.clean && !blocking, qa: { status: qa.status, label: qa.label, issues: qa.issues, ...(repair ? { repair } : {}) } },
    at: now(),
  };
  const out = await saveManifest({ ...final, params: { ...final.params, reference: done }, updated_at: now() });
  await fs.writeFile(path.join(projectDir(projectId), "reference.json"), JSON.stringify(done, null, 2));
  publish(projectId, { event: "manifest", data: out });
  return { manifest: out, warnings, cost_usd: report.cost_usd as number };
}

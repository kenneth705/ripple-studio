/**
 * V2 ad lifecycle: one ad (ad_id) = a master static → diverse variants → motion → B-roll / UGC carrying the SAME
 * message. `adTree` groups the projects of one ad for the studio's lifecycle strip; `deriveProject` makes the next
 * stage from a project (brief, approved copy, claims, brand and aspects copied; ad_id + lineage set). Deriving never
 * spends: the child lands ready to Run with the normal run route. `deriveEstimate` says what that Run will cost.
 */
import { isVideoAd } from "./video-ad-kind";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { Manifest, SCHEMA_VERSION, type Brief, type Workflow } from "@ripple/core/schema";
import { NO_BRAND_PRESET_ID } from "@ripple/core/brand";
import { cloneFile } from "@ripple/core/node";
import { animateDesign, compiledAssetsFor, isMotionTreatment, pickTreatment, TREATMENT_INFO, type CampaignDesign, type MotionTreatment } from "@ripple/design";
import { copyAssetFiles, staticToDesign, ToDesignError } from "@ripple/static-to-motion";
import { attachFonts, brandFontFamily } from "./design-import";
import { z } from "zod";
import { AdUnderstanding } from "@ripple/core/ad-understanding";
import { masterParts } from "@ripple/core/diversity";
import { uploadedVideo } from "./broll-mode";
import { SampleRef, sampleKey, sampleReference } from "./broll-samples";
import { understandProject } from "./understanding";
import { optionLabel } from "./registry";
import { ApiError } from "./http";
import { loadCustomOptions, marketCopy } from "./options";
import { projectDir, safeJoin } from "./paths";
import { createProject, getProjectOr404, patchProject } from "./projects";
import { newProject } from "./project-inputs";
import { browserUrl, projectFileUrl, referenceThumb, SEED_PROJECTS } from "./seeds";
import { listManifests, saveManifest } from "./store";
import { INPUT_URL, uploadRefId } from "./uploads";
import { lineageBrolls } from "./creators";
import { assertMayDerive } from "./approval";
import { assertMasterReady } from "./master-gate";

// ---------------------------------------------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------------------------------------------

export type DerivedVia = NonNullable<Manifest["lineage"]>["derived_via"];
export type LifecycleStage = "master" | "variants" | "motion" | "broll" | "ugc";
export const LIFECYCLE_STAGES: readonly LifecycleStage[] = ["master", "variants", "motion", "broll", "ugc"];

export type AdNodeStatus = "rendered" | "running" | "failed" | "ready";

export interface AdNode {
  id: string;
  name: string;
  workflow: Workflow;
  /** "root" for the ad's master (or a legacy project without lineage). */
  derived_via: DerivedVia | "root";
  stage: LifecycleStage;
  parent_project_id?: string;
  /** Browser URL of a still: newest render's thumbnail, else the design's plate / product, else its source reference. */
  thumbnail?: string;
  /** Browser URL of the newest succeeded render. */
  render?: string;
  status: AdNodeStatus;
  renders: number;
  /** Design-doc project (editable layers). */
  design: boolean;
  /** Step review: the user approved this project's renders (manifest.approval). */
  approved?: boolean;
  /** An old B-roll cut from the built-in sample (not written from this ad): listed after the ad's own B-rolls. */
  legacy_broll?: boolean;
  created_at: string;
}

export interface AdTree {
  ad_id: string;
  root_id: string;
  current_id: string;
  /** What the master came from (an imported file or the static reference), for the Source chip. */
  source?: { label: string; thumbnail?: string };
  /** The ad was uploaded as a video: its root is the Motion, there is no Master stage. */
  video_ad?: boolean;
  nodes: AdNode[];
}

type M = Manifest;

export const adIdOf = (m: Pick<M, "id" | "ad_id">) => m.ad_id ?? m.id;

/** Lifecycle stage of a project within its ad. */
export function stageOf(m: Pick<M, "lineage"> & { params?: unknown }): LifecycleStage {
  // An uploaded motion ad is the ad's motion itself (no master static).
  if (isVideoAd(m) && (!m.lineage || m.lineage.derived_via === "import")) return "motion";
  switch (m.lineage?.derived_via) {
    case "variant":
      return "variants";
    case "animate":
      return "motion";
    case "broll":
      return "broll";
    case "ugc":
    case "talking_head":
      return "ugc";
    default:
      return "master"; // root, legacy, import
  }
}

function nodeStatus(m: M): AdNodeStatus {
  const st = Object.values(m.stages);
  if (st.some((s) => s.status === "running")) return "running";
  if (m.renders.some((r) => r.status === "succeeded")) return "rendered";
  if (st.some((s) => s.status === "failed")) return "failed";
  return "ready";
}

function stillOf(m: M): string | undefined {
  const r = [...m.renders].reverse().find((x) => x.status === "succeeded");
  const thumb = r?.output?.thumbnail?.url ? browserUrl(m.id, r.output.thumbnail.url) : undefined;
  if (thumb) return thumb;
  if (m.design) {
    const pick = ["plate", "character", "image", "footage"].map((role) => m.design!.layers.find((l) => l.role === role && l.kind === "image" && l.src?.revisionId)).find(Boolean);
    const asset = pick && m.assets.find((a) => a.id === pick.src!.revisionId && a.local_path);
    if (asset?.local_path) return projectFileUrl(m.id, asset.local_path);
  }
  const ref = sourceReference(m);
  return ref && !/\.(mp4|mov|webm|m4v)$/i.test(ref.url) ? referenceThumb(ref, m.id) : ref?.media?.thumb ? referenceThumb(ref, m.id) : undefined;
}

/** The static / video a project is built from (driving reference), if any. */
function sourceReference(m: M): Brief["references"][number] | undefined {
  const p = m.params as { source_reference_id?: string; reference_id?: string };
  const id = p.source_reference_id ?? p.reference_id;
  return m.brief.references.find((r) => r.id === id) ?? m.brief.references.find((r) => r.url.startsWith("inputs/"));
}

export function toNode(m: M): AdNode {
  const r = [...m.renders].reverse().find((x) => x.status === "succeeded");
  return {
    id: m.id,
    name: m.name,
    workflow: m.workflow,
    derived_via: m.lineage?.derived_via ?? "root",
    stage: stageOf(m),
    parent_project_id: m.lineage?.parent_project_id,
    thumbnail: stillOf(m),
    render: r?.local_path ? projectFileUrl(m.id, r.local_path) : browserUrl(m.id, r?.output?.video.url),
    status: nodeStatus(m),
    renders: m.renders.filter((x) => x.status === "succeeded").length,
    design: !!m.design,
    ...(m.approval ? { approved: true } : {}),
    ...(m.workflow === "localized-broll" && !(m.params as { structure_mode?: string }).structure_mode ? { legacy_broll: true } : {}),
    created_at: m.created_at,
  };
}

/**
 * Pure grouping (tested): every project sharing `projectId`'s ad_id. The root is the project whose id IS the ad_id,
 * else the oldest member without lineage, else the oldest member. A legacy project without ad_id is its own root.
 */
export function groupAdTree(manifests: M[], projectId: string): AdTree {
  const current = manifests.find((m) => m.id === projectId);
  if (!current) throw new ApiError(404, "not_found", `project ${projectId} not found`);
  const adId = adIdOf(current);
  const members = manifests.filter((m) => adIdOf(m) === adId).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const root = members.find((m) => m.id === adId) ?? members.find((m) => !m.lineage) ?? members[0]!;
  const nodes = members.map((m) => {
    const n = toNode(m);
    // The root is always the master, whatever it was derived from (an import's root is the imported static).
    if (m.id === root.id) return { ...n, stage: isVideoAd(root) ? ("motion" as const) : ("master" as const) };
    return n.stage === "master" ? { ...n, stage: "variants" as const } : n;
  });
  const ref = sourceReference(root);
  // A recreated competitor ad (V3 reference_ad): the competitor's static is the Source, labelled as a reference.
  const competitor = (root.params as { reference?: { kind?: string } }).reference?.kind === "competitor";
  const source = root.lineage?.derived_via === "import"
    ? {
        label: `${competitor ? "Reference ad · " : ""}${ref?.media?.original_name ?? ref?.description?.split(",")[0] ?? "Imported file"}`,
        thumbnail: ref ? referenceThumb(ref, root.id) : stillOf(root),
      }
    : ref
      ? { label: ref.media?.original_name ?? ref.description?.split(",")[0] ?? ref.id, thumbnail: /\.(mp4|mov|webm|m4v)$/i.test(ref.url) && !ref.media?.thumb ? undefined : referenceThumb(ref, root.id) }
      : undefined;
  return { ad_id: adId, root_id: root.id, current_id: current.id, source, nodes, ...(isVideoAd(root) ? { video_ad: true } : {}) };
}

export async function adTree(projectId: string): Promise<AdTree> {
  await getProjectOr404(projectId);
  return groupAdTree(await listManifests(), projectId);
}

// ---------------------------------------------------------------------------------------------------------------
// Derive
// ---------------------------------------------------------------------------------------------------------------

export const DeriveTarget = z.enum(["animate", "broll", "ugc"]);
export type DeriveTarget = z.infer<typeof DeriveTarget>;

/** `sample` / `understanding` may also sit at the top level of the body (B-roll dialog): they move into options. */
const liftBroll = (raw: unknown) => {
  if (!raw || typeof raw !== "object") return raw;
  const { sample, understanding, ...rest } = raw as Record<string, unknown>;
  if (sample === undefined && understanding === undefined) return raw;
  const options = { ...((rest.options as Record<string, unknown> | undefined) ?? {}) };
  if (sample !== undefined) options.sample = sample;
  if (understanding !== undefined) options.understanding = understanding;
  return { ...rest, options };
};

export const DeriveBody = z.preprocess(liftBroll, z.object({
  to: DeriveTarget,
  /** Make it even though the master's QA says it needs work (or is still being checked). */
  override: z.boolean().optional(),
  options: z
    .object({
      /** animate: motion length in seconds (design parents). */
      duration: z.number().min(2).max(30).optional(),
      /**
       * animate: the layered motion treatment (assemble | parallax | kinetic | product; default: the one that suits
       * the ad's layers). Only for a static that can't be split into layers: an STM treatment (product | subtle |
       * reinterpretation) for the old flat-image motion.
       */
      treatment: z.string().optional(),
      /** broll: market slug(s); one project per market. Default: the parent's market, else London. */
      market: z.string().optional(),
      markets: z.array(z.string()).min(1).max(6).optional(),
      /**
       * broll: a previous video as the structure sample (render / upload / seed ad); null = a new structure designed from
       * the ad; absent = the parent's own sample when it has one, else a new structure.
       */
      sample: SampleRef.nullable().optional(),
      /** broll: what the source ad is about, as the user reviewed / edited it (else it is read from the parent). */
      understanding: AdUnderstanding.optional(),
      /** ugc: format id (default direct-to-camera: one presenter carrying the message). */
      format: z.string().optional(),
      name: z.string().trim().min(1).max(120).optional(),
    })
    .strict()
    .default({}),
}));
export type DeriveOptions = z.infer<typeof DeriveBody>["options"];

/** Which motion treatment a derive asked for (undefined = let the ad's layers decide). */
const wantedTreatment = (o: DeriveOptions): MotionTreatment | undefined => (isMotionTreatment(o.treatment) ? o.treatment : undefined);

export interface DeriveEstimate {
  /** Expected fal generation spend of the child's first Run (0 = local only). */
  usd: number;
  kind: "free" | "paid";
  note: string;
  /** How the number was found: local render only, median of past projects of that kind, or a default. */
  basis: "local" | "history" | "default";
  samples: number;
}

/** Brief fields that ARE the message: they travel to every stage of the ad. */
export function messageOf(m: Pick<M, "brief">): Pick<Brief, "product" | "audience" | "goal" | "approved_copy" | "claims" | "notes"> {
  const b = m.brief;
  return {
    product: b.product,
    audience: b.audience,
    goal: b.goal,
    approved_copy: { ...b.approved_copy, extra: { ...b.approved_copy.extra } },
    claims: b.claims.map((c) => ({ ...c })),
    ...(b.notes ? { notes: b.notes } : {}),
  };
}

/** UGC script seed from the message: hook, offer / proof, call to action (approved claims only). */
export function messageScript(m: Pick<M, "brief">): string {
  const c = m.brief.approved_copy;
  const claims = m.brief.claims.filter((x) => x.approved).map((x) => x.text.replace(/[.!?]*$/, "."));
  const line = (s?: string) => (s?.trim() ? s.trim().replace(/[^.!?]$/, (ch) => `${ch}.`) : "");
  return [line(c.headline), line(c.subhead), line(c.offer), ...claims, line(c.cta_text)].filter(Boolean).join(" ");
}

const isDesignParent = (m: M) => !!m.design && m.composition.template === "design";
const DEFAULT_USD: Record<Workflow, number> = { "static-to-motion": 0.5, "localized-broll": 2.7, ugc: 1.3 };

/** Fresh generation spend of a project (non-superseded, non-cached assets at their recorded prices). */
const spendOf = (m: M) => m.assets.filter((a) => a.status !== "superseded" && !a.cache_hit).reduce((s, a) => s + (a.cost_usd ?? 0), 0);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Past projects most like the child (same workflow + same mode), then the workflow, else a default. */
function historyEstimate(all: M[], workflow: Workflow, like: (m: M) => boolean, note: string): DeriveEstimate {
  const pool = all.filter((m) => m.workflow === workflow && !m.design && spendOf(m) > 0);
  const close = pool.filter(like);
  const use = close.length ? close : pool;
  if (!use.length) return { usd: DEFAULT_USD[workflow], kind: "paid", note, basis: "default", samples: 0 };
  return { usd: Math.round(median(use.map(spendOf)) * 100) / 100, kind: "paid", note, basis: "history", samples: use.length };
}

function nextTreatment(m: M, wanted?: string): string {
  if (wanted) return wanted;
  const cur = (m.params as { treatment?: string }).treatment;
  return ["product", "reinterpretation", "subtle"].find((t) => t !== cur) ?? "product";
}

function brollMarkets(parent: M, o: DeriveOptions): string[] {
  if (o.markets?.length) return o.markets;
  if (o.market) return [o.market];
  const own = parent.workflow === "localized-broll" ? (parent.params as { market?: string }).market : undefined;
  return [own ?? "london"];
}

/** What deriving `to` from `parent` will cost on the child's first Run (nothing is spent by deriving itself). */
export async function deriveEstimate(parent: M, to: DeriveTarget, o: DeriveOptions = {}, all?: M[]): Promise<DeriveEstimate> {
  all ??= await listManifests();
  if (to === "animate") {
    if (isVideoAd(parent)) return { usd: 0, kind: "free", note: "This ad is already motion: every size is rendered from your video", basis: "local", samples: 0 };
    if (isDesignParent(parent) || layerable(parent)) return { usd: 0, kind: "free", note: "Layered motion of the static's own layers, rendered locally; no generation", basis: "local", samples: 0 };
    const t = nextTreatment(parent, isMotionTreatment(o.treatment) ? undefined : o.treatment);
    return historyEstimate(all, "static-to-motion", (m) => (m.params as { treatment?: string }).treatment === t, `New ${t} motion treatment; analyze reuses cached results for the same static`);
  }
  if (to === "broll") {
    const n = brollMarkets(parent, o).length;
    if (!isLegacyBrollParent(parent) && !isVideoAd(parent)) {
      const e = await groundedEstimate(parent, o);
      return { ...e, usd: Math.round(e.usd * n * 100) / 100, note: n > 1 ? `${e.note} (${n} markets)` : e.note };
    }
    const reference = !!uploadedVideo(parent);
    const e = historyEstimate(all, "localized-broll", (m) => !!(m.params as { reference_id?: string }).reference_id === reference, reference ? "Your video's shots re-imagined for the market" : "Sample B-roll cut re-skinned with this message");
    return { ...e, usd: Math.round(e.usd * n * 100) / 100, note: n > 1 ? `${e.note} (${n} markets)` : e.note };
  }
  const format = o.format ?? ugcDefaultFormat(parent, all);
  return historyEstimate(all, "ugc", (m) => (m.params as { format?: string }).format === format, format === "creator-with-broll" ? "Your creator (uploaded or built, disclosed) speaking the message, cut with the ad's B-roll" : "AI presenter (synthetic, disclosed) speaking the message");
}

/** Readable unique id for a derived project: v2-<stage>-<name>-<hex>. */
function derivedId(to: DeriveTarget, name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "");
  return ["v2", to, slug, randomBytes(3).toString("hex")].filter(Boolean).join("-");
}

const lineageFor = (parent: M, to: DeriveTarget): Pick<M, "ad_id" | "lineage"> => ({
  ad_id: adIdOf(parent),
  lineage: { parent_project_id: parent.id, derived_via: to, created_at: new Date().toISOString() },
});

/** Copy a file of the parent's project folder into the child's at the same relative path. */
async function copyProjectFile(parent: M, childId: string, rel: string): Promise<void> {
  const src = safeJoin(projectDir(parent.id), rel);
  const dest = safeJoin(projectDir(childId), rel);
  if (!src || !dest) throw new ApiError(400, "invalid_asset", `bad asset path ${rel}`);
  await cloneFile(src, dest);
}

/** A non-design STM static whose analyze + generate output can be rebuilt as layers (staticToDesign's inputs). */
function layerable(m: M): boolean {
  if (m.workflow !== "static-to-motion" || m.design) return false;
  const ok = (role: string) => m.assets.some((a) => a.role === role && a.status === "succeeded" && !a.invalidated && !!a.local_path);
  return !!m.analysis && ok("source_upscaled") && ok("background_plate");
}

/**
 * animate, design parent: same layers, a layered motion treatment (assemble / parallax / kinetic / product), last
 * frame = the static. Nothing to generate. `from` supplies a design + its media when the parent is a flat static that
 * was just rebuilt as layers (the files are already in the child's folder).
 */
async function animateDesignProject(parent: M, o: DeriveOptions, from?: { id: string; design: CampaignDesign; assets: M["assets"]; aspects: M["aspect_ratios"]; note?: string }): Promise<M> {
  const source = from?.design ?? parent.design!;
  const treatment = wantedTreatment(o) ?? pickTreatment(source);
  const design = animateDesign(source, { duration: o.duration ?? 6, treatment });
  const { copy_from_source: _c, ...params } = parent.params as Record<string, unknown>;
  const name = o.name ?? `${parent.name} · ${TREATMENT_INFO[treatment].label}`;
  const id = from?.id ?? derivedId("animate", parent.name);
  try {
    const need = new Set(compiledAssetsFor(design).all);
    const assets = (from?.assets ?? parent.assets).filter((a) => need.has(a.id));
    for (const a of assets) {
      if (a.status !== "succeeded" || !a.local_path) throw new ApiError(409, "asset_not_ready", `The static's ${a.role} (${a.id}) is not finished yet. Run the static first.`);
      if (!from) await copyProjectFile(parent, id, a.local_path);
    }
    const references = [];
    for (const r of parent.brief.references) {
      if (INPUT_URL.test(r.url)) await copyProjectFile(parent, id, r.url).catch(() => {});
      references.push(r);
    }
    const now = new Date().toISOString();
    const done = { status: "succeeded" as const, finished_at: now };
    return await saveManifest(
      Manifest.parse({
        schema_version: SCHEMA_VERSION,
        id,
        name,
        workflow: "static-to-motion",
        created_at: now,
        updated_at: now,
        brief: { ...parent.brief, references },
        brand: parent.brand,
        params: { ...params, motion_treatment: treatment, ...(from ? { layers_from: parent.id } : {}) },
        aspect_ratios: from?.aspects ?? parent.aspect_ratios,
        analysis: parent.analysis,
        // The layers' media carry over as-is (already paid for): cached copies, never re-billed.
        assets: assets.map((a) => ({ ...a, cache_hit: true, cost_usd: 0, created_at: now })),
        composition: { template: "design", variables: {}, aspect_overrides: {}, bindings: {} },
        design,
        ...lineageFor(parent, "animate"),
        stages: { analyze: done, generate: done, compose: done, render: { status: "idle" }, review: { status: "idle" } },
      }),
    );
  } catch (e) {
    await fs.rm(projectDir(id), { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/** Stamp ad_id + lineage on a freshly created child. */
async function stamp(child: M, parent: M, to: DeriveTarget): Promise<M> {
  return saveManifest({ ...child, ...lineageFor(parent, to), updated_at: new Date().toISOString() });
}

/**
 * animate, flat (non-design) static: rebuild it as layers from its own analyze + generate output (staticToDesign:
 * plate, product cutout, OCR'd text, logo; local, no fal calls), then animate those layers like any design. The child
 * is a design project (editable in the studio editor); the parent is untouched. Returns the reason instead when the
 * static can't be split into layers.
 */
async function animateFromStatic(parent: M, o: DeriveOptions): Promise<M | { reason: string }> {
  if (parent.workflow !== "static-to-motion") return { reason: "Motion is made from a static." };
  if (!layerable(parent)) {
    const why = !parent.analysis
      ? "it hasn't been analysed yet (run Analyze + Generate on it first)"
      : "its analysis has no upscaled source + clean background plate to rebuild the layers from (re-run Analyze + Generate, or re-import the image)";
    return { reason: `This static can't be split into layers: ${why}. Made the flat-image motion instead.` };
  }
  const id = derivedId("animate", parent.name);
  try {
    const dir = projectDir(id);
    await fs.mkdir(dir, { recursive: true });
    const fonts = await attachFonts(id, parent.brand);
    const res = await staticToDesign(parent, { projectDir: projectDir(parent.id), fontAssets: fonts.fontAssets, fontFamily: brandFontFamily(parent.brand.fonts.heading, fonts) });
    const used = parent.assets.filter((a) => res.assetIds.includes(a.id) && a.status === "succeeded" && a.local_path);
    const copied = await copyAssetFiles(projectDir(parent.id), dir, used);
    const inputs = parent.brief.references.filter((r) => INPUT_URL.test(r.url));
    for (const r of inputs) await copyProjectFile(parent, id, r.url).catch(() => {});
    return await animateDesignProject(parent, o, { id, design: res.design, assets: [...fonts.assets, ...copied], aspects: res.aspects });
  } catch (e) {
    await fs.rm(projectDir(id), { recursive: true, force: true }).catch(() => {});
    if (e instanceof ToDesignError) return { reason: `This static can't be split into layers: ${e.message} Made the flat-image motion instead.` };
    throw e;
  }
}

async function animateLegacy(parent: M, o: DeriveOptions): Promise<M> {
  if (parent.workflow !== "static-to-motion") throw new ApiError(409, "needs_static", "Motion is made from a static. Open the ad's static (or import one) and animate that.");
  const treatment = nextTreatment(parent, isMotionTreatment(o.treatment) ? undefined : o.treatment);
  const { copy_from_source: _c, ...params } = parent.params as Record<string, unknown>;
  const child = await createProject(
    { name: o.name ?? `${parent.name} · ${treatment} motion`, workflow: "static-to-motion", brief: parent.brief, brand: parent.brand, params: { ...params, treatment }, aspect_ratios: parent.aspect_ratios },
    { id: derivedId("animate", parent.name) },
  );
  return stamp(child, parent, "animate");
}

// ---- B-roll grounded in the source ad ------------------------------------------------------------------------------

export type SourceMaster = { project_id: string; reference_id: string; product_reference_id?: string; name: string };
type BrollParams = {
  market?: string; reference_id?: string; structure_mode?: "plan" | "sample"; ad_understanding?: AdUnderstanding; sample?: SampleRef & { label?: string };
  source_master?: SourceMaster;
};
const brollParams = (m: M) => m.params as BrollParams;

// ---- The master ad a B-roll comes from ------------------------------------------------------------------------------

/** Reference roles on a B-roll made from an ad lineage (the localized-broll pipeline reads them; keep in sync). */
export const SOURCE_AD_ROLE = "source_ad";
export const SOURCE_PRODUCT_ROLE = "source_product";
const RASTER = /\.(png|jpe?g|webp)$/i;
const MOTION_STEPS = new Set<DerivedVia>(["animate", "broll", "ugc", "talking_head", "variant"]);

/**
 * The master ad a B-roll of `parent` is made from (pure; tested). A grounded B-roll keeps its own master; any other
 * node walks up its lineage past motion / B-roll / UGC / variant steps to the ad's root. An editable copy of the
 * static (a design imported from a static, not from a motion) is a master of its own: it is what the ad was edited into.
 */
export function brollMaster(parent: M, all: M[]): M {
  const byId = new Map(all.map((m) => [m.id, m]));
  const own = brollParams(parent).source_master?.project_id;
  if (parent.workflow === "localized-broll" && own && byId.has(own)) return byId.get(own)!;
  let n = parent;
  const seen = new Set<string>();
  while (n.lineage?.parent_project_id && !seen.has(n.id)) {
    seen.add(n.id);
    const up = byId.get(n.lineage.parent_project_id);
    if (!up) break;
    if (!MOTION_STEPS.has(n.lineage.derived_via) && n.design && stageOf(up) !== "motion") break;
    n = up;
  }
  return n;
}

type MasterFile = { rel: string; name: string; ref?: Brief["references"][number] };

/**
 * The master's pictures (pure; manifest only): `still` = the ad itself (its raster source static), `product` = its
 * hero / product picture (the design's product layer, else the static's product cutout from analyze), if any.
 */
export function masterFiles(master: M): { still?: MasterFile; product?: MasterFile } {
  const ref = master.workflow === "static-to-motion" ? sourceReference(master) : undefined;
  const still = ref && RASTER.test(ref.url) ? { rel: ref.url, name: ref.media?.original_name ?? ref.description ?? master.name, ref } : undefined;
  const live = (id?: string, role?: string) =>
    master.assets.find((a) => (id ? a.id === id : a.role === role) && a.status === "succeeded" && !a.invalidated && !!a.local_path && RASTER.test(a.local_path));
  const layer = master.design ? masterParts(master.design).product : undefined;
  const asset = (layer?.src?.revisionId ? live(layer.src.revisionId) : undefined) ?? ["product_cutout_raw", "product_cutout", "product_crop"].map((r) => live(undefined, r)).find(Boolean);
  const product = asset?.local_path ? { rel: asset.local_path, name: `${master.name} · product` } : undefined;
  return { ...(still ? { still } : {}), ...(still && product ? { product } : {}) };
}

/** Browser thumbnail of the master ad (its still, not a motion render). */
export const masterThumb = (master: M) => {
  const f = masterFiles(master).still;
  return f?.ref ? referenceThumb(f.ref, master.id) : stillOf(master);
};

/**
 * One master picture as a reference on the child: a fixture stays in place; a file is cloned into the child's inputs/
 * under its content hash (not added to the upload library: a product cutout is not something the user uploaded).
 */
async function masterReference(master: M, childId: string, f: MasterFile, role: string): Promise<Brief["references"][number]> {
  if (f.rel.startsWith("fixtures/")) return { ...f.ref!, id: `${role}-${f.ref!.id}`.slice(0, 120), role, description: f.name };
  const abs = safeJoin(projectDir(master.id), f.rel);
  if (!abs) throw new ApiError(400, "invalid_asset", `bad master file ${f.rel}`);
  const buf = await fs.readFile(abs);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const meta = await sharp(buf).metadata();
  const ext = meta.format === "jpeg" ? "jpg" : meta.format;
  if (ext !== "png" && ext !== "jpg" && ext !== "webp") throw new ApiError(415, "unsupported_media", `master picture ${f.rel} is ${meta.format}`);
  const url = `inputs/${sha256}.${ext}`;
  const dest = safeJoin(projectDir(childId), url)!;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await cloneFile(abs, dest);
  return {
    id: uploadRefId(sha256), url, role, description: f.name,
    media: { content_type: `image/${ext === "jpg" ? "jpeg" : ext}`, bytes: buf.length, sha256, width: meta.width, height: meta.height, original_name: f.name },
  };
}

/** The B-roll child's master references + params.source_master (a grounded B-roll parent passes its own on). */
async function attachMaster(parent: M, master: M | undefined, childId: string): Promise<{ references: Brief["references"]; source_master?: SourceMaster }> {
  const own = brollParams(parent).source_master;
  if (parent.workflow === "localized-broll") {
    if (!own) return { references: [] };
    const refs = parent.brief.references.filter((r) => r.role === SOURCE_AD_ROLE || r.role === SOURCE_PRODUCT_ROLE);
    for (const r of refs) if (INPUT_URL.test(r.url)) await copyProjectFile(parent, childId, r.url);
    return { references: refs, source_master: own };
  }
  if (!master) return { references: [] };
  const files = masterFiles(master);
  if (!files.still) return { references: [] };
  const still = await masterReference(master, childId, files.still, SOURCE_AD_ROLE);
  // The product picture is a bonus: one that can't be ingested (too small …) leaves product shots on the ad itself.
  const product = files.product ? await masterReference(master, childId, files.product, SOURCE_PRODUCT_ROLE).catch(() => undefined) : undefined;
  const refs = product && product.id !== still.id ? [still, product] : [still];
  return {
    references: refs,
    source_master: { project_id: master.id, reference_id: still.id, ...(refs[1] ? { product_reference_id: refs[1].id } : {}), name: master.name },
  };
}

/**
 * A B-roll parent that is NOT grounded (the Rippling sample cut, or a project following its own uploaded video): its
 * new markets keep the old behaviour exactly (seed cut / reference footage). Every other parent gets a B-roll written
 * from what its ad is about.
 */
export const isLegacyBrollParent = (m: M) => m.workflow === "localized-broll" && !brollParams(m).structure_mode;

/** The sample a grounded child uses: the option when given (null = new structure), else the parent's own. */
const chosenSample = (parent: M, o: DeriveOptions): SampleRef | null => {
  if (o.sample !== undefined) return o.sample;
  const p = brollParams(parent).sample;
  return p ? { kind: p.kind, id: p.id } : null;
};

/** Per-shot prices of the grounded cut (models.json of the localized-broll pipeline; rate x quantity estimates). */
const RATE = { image: 0.08, video_s: 0.0375, music_min: 0.6, llm: 0.01, vision: 0.03 };

/**
 * Price of a grounded B-roll's first Run (pure; tested): ~1 shot per 3 s, every footage shot = one still + a clip of
 * its length, one music bed, the plan (+ the sample's structure read). Plan mode aims at 20 s with 6 shots.
 */
export function groundedCost(o: { duration_s?: number; sample: boolean }): number {
  const total = o.duration_s ?? 20;
  const shots = o.sample ? Math.max(2, Math.round(total / 3)) : 6;
  const footage = Math.max(1, shots - 1);
  const usd = footage * RATE.image + total * (footage / shots) * RATE.video_s + (total / 60) * RATE.music_min + RATE.llm + (o.sample ? RATE.vision : 0);
  return Math.round(usd * 100) / 100;
}

async function groundedEstimate(parent: M, o: DeriveOptions): Promise<DeriveEstimate> {
  const s = chosenSample(parent, o);
  let duration: number | undefined;
  let label = "";
  if (s?.kind === "upload") duration = (await import("./uploads").then((u) => u.getUpload(s.id)))?.duration_s;
  if (s?.kind === "render") {
    const [pid, rid] = s.id.split("/");
    const r = (await listManifests()).find((x) => x.id === pid)?.renders.find((x) => x.id === rid);
    duration = r?.output?.video.duration;
  }
  if (s) label = s.kind === "fixture" ? "the sample ad" : s.kind === "render" ? "the picked render" : "your video";
  if (s && duration === undefined) duration = 30;
  return {
    usd: groundedCost({ duration_s: duration, sample: !!s }),
    kind: "paid",
    note: s ? `B-roll written from this ad on ${label}'s structure (${Math.round(duration!)} s); every shot is generated for this ad` : "B-roll written from this ad: new ~20 s cut, every shot generated",
    basis: "default",
    samples: 0,
  };
}

const PLACEHOLDER_AUDIENCE = /^general audience$/i;

/**
 * The child's brief: the parent's message, with the ad's real lines (the design's headline / subhead / CTA layers
 * win over a stale brief) and a real product / audience where the parent only had placeholders (pure; tested).
 */
export function groundedBrief(parent: Pick<M, "name" | "brief" | "design">, u: AdUnderstanding): ReturnType<typeof messageOf> {
  const msg = messageOf(parent);
  const parts = parent.design ? masterParts(parent.design) : undefined;
  // Line breaks and *emphasis* markers are layout, not words.
  const flat = (t?: string) => t?.replace(/\s*\n\s*/g, " ").replace(/\*([^*\n]+)\*/g, "$1").trim() || undefined;
  const copy = { ...msg.approved_copy };
  const headline = flat(parts?.headline?.text);
  // A sentence split across two text layers (Figma: "… Pay per output," + "scale to zero.") reads as one line.
  const sub = parts?.subhead;
  const layers = parent.design?.layers.filter((l) => l.kind === "text" && l.visible !== false) ?? [];
  const next = sub ? layers[layers.indexOf(sub) + 1] : undefined;
  const subhead = flat(sub?.text && next?.text && /[,;:\u2013\u2014-]$/.test(sub.text.trim()) && /^[a-z]/.test(next.text.trim()) ? `${sub.text.trim()} ${next.text.trim()}` : sub?.text);
  const cta = flat(parts?.cta?.text);
  if (headline) copy.headline = headline;
  if (subhead) copy.subhead = subhead;
  if (cta) copy.cta_text = cta;
  const product = msg.product.trim();
  const placeholder = !product || product === parent.name.trim() || /^[a-z0-9]+(?:[-_][a-z0-9]+){2,}$/i.test(product);
  const named = [u.product.name, u.product.category].filter(Boolean).join(" — ");
  return {
    ...msg,
    product: placeholder && named ? named : msg.product,
    audience: PLACEHOLDER_AUDIENCE.test(msg.audience.trim()) && u.audience ? u.audience : msg.audience,
    approved_copy: copy,
  };
}

/**
 * Grounded B-roll: written from the MASTER ad of the lineage (never a motion child or the built-in sample). The master's
 * still (+ its product picture) ride along as references, so the pipeline edits product shots from the real product.
 */
async function deriveGroundedBroll(parent: M, o: DeriveOptions, master?: M): Promise<M[]> {
  // A grounded B-roll parent (another market) is already written from its master; anything else reads the master.
  const base = parent.workflow === "localized-broll" || !master ? parent : master;
  const inherited = brollParams(parent).ad_understanding;
  const u = o.understanding ?? inherited ?? (await understandProject(base)).understanding;
  const sample = chosenSample(parent, o);
  const brief = groundedBrief(base, u);
  const out: M[] = [];
  for (const market of brollMarkets(parent, o)) {
    const name = o.name ?? `${base.name} · B-roll ${(optionLabel("localized-broll", "market", market) ?? market).toLowerCase()}`;
    const id = derivedId("broll", `${base.name}-${market}`);
    try {
      const ref = sample ? await sampleReference(id, sample) : undefined;
      const src = await attachMaster(parent, master, id);
      const params: Record<string, unknown> = { market, localized_copy: {}, scene_count: 4, structure_mode: sample ? "sample" : "plan", ad_understanding: u };
      if (ref && sample) Object.assign(params, { reference_id: ref.id, use_reference_footage: false, sample: { ...sample, label: ref.label } });
      if (src.source_master) params.source_master = src.source_master;
      const { label: _l, ...reference } = ref ?? { label: "" };
      const child = await createProject(
        { name, workflow: "localized-broll", brief: { ...brief, references: [...(ref ? [reference] : []), ...src.references] }, brand: parent.brand, params, aspect_ratios: parent.aspect_ratios },
        { id },
      );
      out.push(await stamp(child, parent, "broll"));
    } catch (e) {
      // Nothing half-made: a failed sample copy / create leaves no folder behind.
      if (!(await fs.access(safeJoin(projectDir(id), "manifest.json") ?? "").then(() => true, () => false))) await fs.rm(projectDir(id), { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  return out;
}

async function deriveBroll(parent: M, o: DeriveOptions, master?: M): Promise<M[]> {
  if (!isLegacyBrollParent(parent) && !isVideoAd(parent)) return deriveGroundedBroll(parent, o, master);
  const custom = await loadCustomOptions();
  const video = uploadedVideo(parent);
  const sha = video ? (video.media?.sha256 ?? INPUT_URL.exec(video.url)?.[1]) : undefined;
  const out: M[] = [];
  for (const market of brollMarkets(parent, o)) {
    const name = o.name ?? `${parent.name} · B-roll ${(optionLabel("localized-broll", "market", market) ?? market).toLowerCase()}`;
    let child: M;
    if (sha) {
      // Reference-driven: the parent's own video sets the cut; the message replaces what analyze would read off it.
      const made = await newProject({ workflow: "localized-broll", name, inputs: { reference: { upload: sha } }, params: { market }, aspect_ratios: parent.aspect_ratios, brand_id: NO_BRAND_PRESET_ID });
      child = await patchProject(made.id, { brief: messageOf(parent), brand: parent.brand });
    } else {
      const seed = SEED_PROJECTS["localized-broll"];
      child = await createProject(
        {
          name,
          workflow: "localized-broll",
          brief: { ...messageOf(parent), references: seed.brief.references },
          brand: parent.brand,
          params: { ...seed.params, market, localized_copy: marketCopy(market, custom) },
          aspect_ratios: parent.aspect_ratios,
        },
        { id: derivedId("broll", `${parent.name}-${market}`) },
      );
    }
    out.push(await stamp(child, parent, "broll"));
  }
  return out;
}

/** Presenter text a derived UGC project starts with, until the user uploads or builds a creator. */
export const UGC_DEFAULT_PRESENTER = "a friendly, fictional presenter in their 30s, casual and approachable";

/** UGC format a derive defaults to: the creator cut with the ad's B-roll when the ad has a rendered B-roll. */
export function ugcDefaultFormat(parent: Pick<M, "id" | "ad_id">, all: M[]): string {
  return lineageBrolls(parent, all).length ? "creator-with-broll" : "direct-to-camera";
}

/**
 * UGC from the master: the message (brief, approved copy, claims) comes from the parent, never from the seed's
 * reference ad. When the ad has a rendered B-roll, the newest one is the footage the creator talks over
 * (creator-with-broll) and the script is written from the message + that footage; otherwise the message is the
 * starting script for direct-to-camera. The creator is picked on the project's Setup tab after deriving.
 */
async function deriveUgc(parent: M, o: DeriveOptions): Promise<M> {
  const all = await listManifests();
  const format = o.format ?? ugcDefaultFormat(parent, all);
  const broll = format === "creator-with-broll" ? lineageBrolls(parent, all)[0] : undefined;
  const child = await createProject(
    {
      name: o.name ?? `${parent.name} · UGC`,
      workflow: "ugc",
      brief: { ...messageOf(parent), references: [] },
      brand: parent.brand,
      params: {
        format,
        presenter: UGC_DEFAULT_PRESENTER,
        synthetic_disclosure: true,
        ...(broll ? { broll_source: { project_id: broll.project_id, label: broll.name } } : { script: messageScript(parent) }),
      },
      aspect_ratios: parent.aspect_ratios,
    },
    { id: derivedId("ugc", parent.name) },
  );
  return stamp(child, parent, "ugc");
}

export interface MotionChoices {
  /** True when Make motion animates real layers (a design, or a static that can be split into layers). */
  layered: boolean;
  /** The treatment the ad's layers suit best (design parents; a splittable static decides after the split). */
  recommended?: MotionTreatment;
  treatments: { id: MotionTreatment; label: string; description: string }[];
}

/** What the lifecycle strip's Make motion menu offers for this parent. */
export function motionChoices(parent: M): MotionChoices {
  if (isVideoAd(parent)) return { layered: false, treatments: [] };
  const layered = isDesignParent(parent) || layerable(parent);
  let recommended: MotionTreatment | undefined;
  try {
    recommended = isDesignParent(parent) ? pickTreatment(parent.design!) : undefined;
  } catch {
    recommended = undefined;
  }
  const treatments = (Object.keys(TREATMENT_INFO) as MotionTreatment[]).map((id) => ({ id, ...TREATMENT_INFO[id] }));
  return { layered, recommended, treatments };
}

export interface DeriveResult {
  projectId: string;
  projectIds: string[];
  created: boolean;
  estimate: DeriveEstimate;
  manifest: M;
  /** Why the result isn't what was asked for (e.g. a static that couldn't be split into layers got flat motion). */
  note?: string;
}

/**
 * POST /api/projects/[id]/derive. An existing child of the same parent and kind (same market for B-roll, same format
 * for UGC) is returned instead of a duplicate (`created: false`).
 */
export async function deriveProject(parentId: string, raw: unknown): Promise<DeriveResult> {
  const { to, options, override } = DeriveBody.parse(raw);
  const parent = await getProjectOr404(parentId);
  const all = await listManifests();
  const estimate = await deriveEstimate(parent, to, options, all);
  // An uploaded motion ad is its own motion: Make motion opens it instead of animating it again.
  if (to === "animate" && isVideoAd(parent)) return { projectId: parent.id, projectIds: [parent.id], created: false, estimate, manifest: parent };
  // B-roll is made from the lineage's master ad: a B-roll of the same master (made from ANY node of the ad) is reused.
  const master = to === "broll" && !isLegacyBrollParent(parent) && !isVideoAd(parent) ? brollMaster(parent, all) : undefined;
  const masterId = master && (parent.workflow === "localized-broll" ? brollParams(parent).source_master?.project_id : masterFiles(master).still ? master.id : undefined);
  const kids = all.filter((m) => m.lineage?.derived_via === to && (m.lineage.parent_project_id === parent.id || (!!masterId && brollParams(m).source_master?.project_id === masterId)));
  // A grounded parent: only a grounded child with the same sample (or the same "new structure") counts; older seed-cut
  // children never do, nor (when the ad has a master still) a grounded child made before B-roll came from the master.
  const sameSample = (m: M) =>
    isLegacyBrollParent(parent) || isVideoAd(parent) ||
    (!!brollParams(m).structure_mode && sampleKey(brollParams(m).sample) === sampleKey(chosenSample(parent, options)) && (!masterId || brollParams(m).source_master?.project_id === masterId));
  const same = (m: M) =>
    to === "broll"
      ? brollMarkets(parent, options).includes((m.params as { market?: string }).market ?? "") && sameSample(m)
      : to === "ugc"
        ? (m.params as { format?: string }).format === (options.format ?? ugcDefaultFormat(parent, all))
        : // animate: one child per treatment asked for; no treatment asked = any motion child.
          wantedTreatment(options)
          ? (m.params as { motion_treatment?: string }).motion_treatment === options.treatment
          : !!m.design || !(isDesignParent(parent) || layerable(parent)); // a layered parent never reuses an old flat-motion child
  const existing = kids.filter(same);
  if (existing.length && (to !== "broll" || existing.length >= brollMarkets(parent, options).length))
    return { projectId: existing[0]!.id, projectIds: existing.map((m) => m.id), created: false, estimate, manifest: existing[0]! };

  // Step-by-step review: nothing is made past an unapproved stage.
  assertMayDerive(parent, to, all);
  // Master gate: nothing is built on a master QA says needs work (409 master_needs_work) unless overridden.
  await assertMasterReady(parent, all, { override });
  let made: M[];
  let note: string | undefined;
  if (to === "animate") {
    if (isDesignParent(parent)) made = [await animateDesignProject(parent, options)];
    else {
      const r = await animateFromStatic(parent, options);
      if ("reason" in r) {
        note = r.reason;
        made = [await animateLegacy(parent, options)];
      } else made = [r];
    }
  }
  else if (to === "broll") {
    const have = new Set(existing.map((m) => (m.params as { market?: string }).market));
    made = await deriveBroll(parent, { ...options, markets: brollMarkets(parent, options).filter((x) => !have.has(x)) }, master);
  } else made = [await deriveUgc(parent, options)];
  return { projectId: made[0]!.id, projectIds: made.map((m) => m.id), created: true, estimate, manifest: made[0]!, ...(note ? { note } : {}) };
}

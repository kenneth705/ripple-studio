/**
 * Project lifecycle on top of lib/projects.ts: new projects from the registry's declared inputs, in-place
 * comparison inputs, reference-url safety, and archive (soft delete to data/archive, never a hard delete).
 */
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADS, type AdId } from "@ripple/static-to-motion";
import { demoProjectBody } from "@ripple/localized-broll";
import { AspectRatio, RIPPLING_PRESET_ID, Workflow, type Brand, type Brief, type Manifest, type ReferenceInput } from "@ripple/core/schema";
import { NO_BRAND_PRESET_ID, brandScopedCopy, isRipplingBrand } from "@ripple/core/brand";
import { loadBrandPreset } from "@ripple/core/node";
import { z } from "zod";
import { ApiError } from "./http";
import { brollCut } from "./broll-mode";
import { listManifests, saveManifest } from "./store";
import { MEDIA_TYPES, checkProbe, checkType, isSafeId, isUploadId } from "./media-types";
import { DATA_DIR, projectDir } from "./paths";
import { createProject, getProjectOr404, patchProject } from "./projects";
import { drivingInput, inputDef, slugify, workflowDef, type InputDef } from "./registry";
import { activeRun } from "./runs";
import { NEUTRAL_BRIEF, SEED_PROJECTS } from "./seeds";
import { BRIEF_FROM_SOURCE_FIELDS } from "./projects";
import { DEMO_DEFAULTS } from "./variants";
import { INPUT_URL, getUpload, materializeUpload } from "./uploads";

/** Where an input comes from: a library upload (sha256) or a fixture the input declares. */
export const InputSource = z.union([z.object({ upload: z.string() }).strict(), z.object({ fixture: z.string() }).strict()]);
export type InputSource = z.infer<typeof InputSource>;

export const NewProjectBody = z.object({
  workflow: Workflow,
  name: z.string().trim().min(1).max(120).optional(),
  /** Option-group values, e.g. { treatment: "product" }. Validated against the registry by createProject. */
  params: z.record(z.string(), z.unknown()).default({}),
  inputs: z.record(z.string(), InputSource).default({}),
  aspect_ratios: z.array(AspectRatio).min(1).optional(),
  /** Brand preset id ("rippling", "none", a user brand). Default: "none" for an uploaded driving input, else Rippling. */
  brand_id: z.string().optional(),
});

const ID_PREFIX: Record<Workflow, string> = { "static-to-motion": "stm", "localized-broll": "broll", ugc: "ugc" };

/** Readable, path-safe, unique-enough project id: stm-coffee-card-offer-3fa2c1. */
export function newProjectId(workflow: Workflow, name: string): string {
  const slug = slugify(name).slice(0, 40).replace(/-+$/, "");
  const id = [ID_PREFIX[workflow], slug, randomBytes(3).toString("hex")].filter(Boolean).join("-");
  if (!isSafeId(id)) throw new ApiError(500, "internal", "could not make a safe project id");
  return id;
}

/** Resolve one declared input to a brief reference (upload cloned into the project, or the fixture). */
async function resolveInput(projectId: string, def: InputDef, src: InputSource): Promise<ReferenceInput> {
  if ("fixture" in src) {
    const f = def.fixtures?.find((x) => x.id === src.fixture);
    if (!f) throw new ApiError(400, "invalid_input", `unknown ${def.label.toLowerCase()} "${src.fixture}"`);
    const ratio = `${f.width}x${f.height}`;
    return { id: f.id, url: f.url, role: def.referenceRole, description: `${f.label}, ${ratio}` };
  }
  if (!isUploadId(src.upload)) throw new ApiError(400, "invalid_input", "upload id must be a sha256");
  const meta = await getUpload(src.upload);
  if (!meta) throw new ApiError(404, "upload_not_found", "That upload is no longer in the library. Upload the file again.");
  // The library entry has to fit this slot too (e.g. a video posted to an image-only input).
  const t = MEDIA_TYPES[meta.type];
  const bad = checkType(t, def) ?? checkProbe({ type: t, bytes: meta.bytes, width: meta.width, height: meta.height, duration_s: meta.duration_s }, def);
  if (bad) throw new ApiError(bad.status, bad.type, bad.message);
  return materializeUpload(projectId, meta.id, def.referenceRole);
}

/**
 * Headline of a project made from someone's file until its copy is read / written (the schema needs one). Never the
 * file name: an upload's name ("Screenshot 2026-12-03 at 9.55.18 AM…") is the project title only.
 */
export const PENDING_HEADLINE = "Add your headline";

/**
 * Brand-default brief for a workflow; Static → Motion copy is read from the static on the first run. The end-card
 * tagline and website come from the brand (not the copy), so a brand switch later changes them. Only a Rippling
 * project gets the Rippling seed's product, audience, goal and claims; any other brand starts neutral and its CTA,
 * website and tagline come from the brand (never Rippling's tagline / sign-off / fine print / end line).
 */
export function baseBrief(workflow: Workflow, name: string, brand: Brand): Brief {
  const seed = SEED_PROJECTS[workflow].brief;
  const rippling = isRipplingBrand(brand);
  if (workflow !== "static-to-motion") {
    const copy = { ...seed.approved_copy, extra: { ...seed.approved_copy.extra } };
    if (rippling) return { ...seed, approved_copy: copy, references: [] };
    const { cta_url: _u, ...rest } = copy;
    return {
      ...seed, product: name, ...NEUTRAL_BRIEF, claims: [], references: [],
      approved_copy: { ...rest, cta_text: brand.cta_text ?? "Learn more", ...(brand.website ? { cta_url: brand.website } : {}) },
    };
  }
  return {
    product: rippling ? "Rippling" : name,
    audience: rippling ? seed.audience : NEUTRAL_BRIEF.audience,
    goal: rippling ? seed.goal : NEUTRAL_BRIEF.goal,
    approved_copy: {
      headline: name,
      subhead: "",
      cta_text: brand.cta_text ?? "Learn more",
      ...(brand.website ? { cta_url: brand.website } : {}),
      offer: "",
      disclosure: "",
      extra: {},
    },
    claims: rippling ? seed.claims.filter((c) => c.approved) : [],
    references: [],
  };
}

/**
 * POST /api/projects with `inputs`: a new project from the workflow's declared inputs. Uploaded files are cloned
 * into the project's inputs/ folder (immutable, content-addressed names); nothing is generated until Run.
 */
export async function newProject(raw: unknown): Promise<Manifest> {
  const body = NewProjectBody.parse(raw);
  const wf = workflowDef(body.workflow);
  for (const k of Object.keys(body.inputs)) if (!inputDef(body.workflow, k)) throw new ApiError(400, "invalid_input", `${wf.label} has no input "${k}"`);
  for (const d of wf.inputs) if (d.required && !body.inputs[d.key]) throw new ApiError(400, "missing_input", `${d.label} is required.`);

  const drive = drivingInput(body.workflow);
  const driveSrc = drive ? body.inputs[drive.key] : undefined;
  const fixtureAd = driveSrc && "fixture" in driveSrc && driveSrc.fixture in ADS ? ADS[driveSrc.fixture as AdId] : undefined;
  let name = body.name?.trim();
  if (!name && driveSrc && "upload" in driveSrc) name = (await getUpload(driveSrc.upload))?.original_name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  name ||= fixtureAd?.name ?? SEED_PROJECTS[body.workflow].name;

  const id = newProjectId(body.workflow, name);
  try {
    const refs: ReferenceInput[] = [];
    for (const d of wf.inputs) {
      const src = body.inputs[d.key];
      if (src) refs.push(await resolveInput(id, d, src));
    }
    // Uploaded statics are someone else's ad: no brand unless the user picks one. Demos / fixtures keep Rippling.
    const uploaded = !!driveSrc && "upload" in driveSrc;
    const brand = (await loadBrandPreset(body.brand_id ?? (uploaded ? NO_BRAND_PRESET_ID : RIPPLING_PRESET_ID), DATA_DIR))?.brand;
    if (!brand) throw new ApiError(404, "brand_not_found", `brand ${body.brand_id} not found`);
    const brief = baseBrief(body.workflow, name, brand);
    // A fixture static brings its transcribed approved copy; an uploaded one has its copy read on the first run.
    if (fixtureAd) Object.assign(brief, { product: fixtureAd.brief.product, audience: fixtureAd.brief.audience, goal: fixtureAd.brief.goal, approved_copy: fixtureAd.brief.approved_copy });
    // An uploaded static's copy is read off it on the first run: until then a neutral placeholder, never the file name.
    if (body.workflow === "static-to-motion" && uploaded) brief.approved_copy = { ...brief.approved_copy, headline: PENDING_HEADLINE };
    // Never carry Rippling's end-card tagline / website into another brand's project (fixture copy included).
    brief.approved_copy = brandScopedCopy(brief.approved_copy, brand);
    const seedRefs = SEED_PROJECTS[body.workflow].brief.references;
    brief.references = refs.length || body.workflow === "static-to-motion" ? refs : seedRefs;

    const seedParams = SEED_PROJECTS[body.workflow].params as Record<string, unknown>;
    const params: Record<string, unknown> = { ...seedParams, ...body.params };
    if (drive?.param) {
      // Optional driving inputs (B-roll's reference video) may be left out: the project uses its workflow's default cut.
      const ref = refs.find((r) => r.role === drive.referenceRole);
      if (ref) params[drive.param] = ref.id;
    }
    if (body.workflow === "static-to-motion") params.copy_from_source = !fixtureAd;
    // B-roll from an uploaded reference video: the first analyze reads product, audience, goal and copy off the video
    // (fields the user types first win: PATCH drops them from brief_from_source). The seed brief and its claims belong
    // to the sample ad, so claims start empty; the video's own product / UI shots are cut into the ad by default.
    if (body.workflow === "localized-broll" && driveSrc && "upload" in driveSrc) {
      params.brief_from_source = [...BRIEF_FROM_SOURCE_FIELDS];
      params.use_reference_footage = true;
      brief.claims = [];
    }
    const created = await createProject({ name, workflow: body.workflow, brief, brand, params, aspect_ratios: body.aspect_ratios }, { id });
    // Every uploaded static is editable: the project is its own design master (lineage "import", no parent) and turns
    // into editable layers as soon as its first run has analysed it (lib/runs.ts awaitsDesign).
    if (body.workflow === "static-to-motion" && uploaded && driveSrc && "upload" in driveSrc)
      return await saveManifest({ ...created, ad_id: created.ad_id ?? created.id, lineage: { derived_via: "import", source: driveSrc.upload, created_at: new Date().toISOString() } });
    return created;
  } catch (e) {
    // Nothing half-made left behind: the folder only held clones of library files.
    if (!(await fs.access(path.join(projectDir(id), "manifest.json")).then(() => true, () => false))) await fs.rm(projectDir(id), { recursive: true, force: true });
    throw e;
  }
}

/**
 * Set or clear a comparison input in place (B-roll / UGC reference ad). A driving input is never replaced in place:
 * that would silently change what a project's paid assets were made from, so the client starts a new project.
 */
export async function setProjectInput(projectId: string, key: string, raw: unknown): Promise<Manifest> {
  const m = await getProjectOr404(projectId);
  const def = inputDef(m.workflow, key);
  if (!def) throw new ApiError(400, "invalid_input", `no input "${key}"`);
  if (def.role === "drives") throw new ApiError(409, "starts_new_project", `A new ${def.label.toLowerCase()} starts a new project; create one instead.`);
  const body = z.union([InputSource, z.object({ clear: z.literal(true) }).strict()]).parse(raw);
  const others = m.brief.references.filter((r) => r.role !== def.referenceRole);
  const references = "clear" in body ? others : [...others, await resolveInput(m.id, def, body)];
  return patchProject(m.id, { brief: { references } });
}

/** Brief / copy values that belong to the built-in sample ad (never carried into a project made from someone's video). */
const SAMPLE_BRIEFS = [SEED_PROJECTS["localized-broll"].brief, demoProjectBody("singapore", { name: "Rippling" } as Brand).brief];
const sampleValue = (field: "product" | "audience" | "goal" | "headline" | "subhead" | "cta_text" | "cta_url", v: unknown): boolean => {
  if (typeof v !== "string" || !v.trim()) return true;
  if (/rippling/i.test(v)) return true;
  const norm = (x: unknown) => (typeof x === "string" ? x.trim().toLowerCase() : "");
  return SAMPLE_BRIEFS.some((b) => norm(field in b ? (b as unknown as Record<string, unknown>)[field] : (b.approved_copy as Record<string, unknown>)[field]) === norm(v));
};

/** What the user typed on a sample project (pure; tested): everything that is not the sample's own Rippling text. */
export function typedOnSample(m: Pick<Manifest, "brief">): { brief: Partial<Pick<Brief, "product" | "audience" | "goal">>; copy: Partial<Record<"headline" | "subhead" | "cta_text" | "cta_url", string>> } {
  const brief: Partial<Pick<Brief, "product" | "audience" | "goal">> = {};
  for (const f of ["product", "audience", "goal"] as const) if (!sampleValue(f, m.brief[f])) brief[f] = m.brief[f].trim();
  const copy: Partial<Record<"headline" | "subhead" | "cta_text" | "cta_url", string>> = {};
  for (const f of ["headline", "subhead", "cta_text", "cta_url"] as const) {
    const v = m.brief.approved_copy[f];
    if (!sampleValue(f, v)) copy[f] = (v as string).trim();
  }
  return { brief, copy };
}

/**
 * One click from a sample-cut B-roll project that carries the user's own video (attached for comparison before the
 * reference drove the cut): make the project that FOLLOWS that video. It keeps the market, the aspects, the brand
 * (unless it is the sample's Rippling brand) and every Brief / Copy field the user typed; everything else is read
 * off the video on the first run. The sample project is left exactly as it is. If a project for this video and
 * market already exists, that one is returned instead (`created: false`).
 */
export async function rebuildFromReference(projectId: string): Promise<{ manifest: Manifest; created: boolean }> {
  const m = await getProjectOr404(projectId);
  const cut = brollCut(m);
  if (!cut || cut.mode !== "sample" || !cut.upload)
    throw new ApiError(409, "nothing_to_rebuild", cut?.mode === "reference" ? "This project already follows its reference video." : "There is no uploaded video on this project. Use + New and add your video.");
  const sha = cut.upload.media?.sha256 ?? INPUT_URL.exec(cut.upload.url)?.[1];
  if (!sha || !(await getUpload(sha))) throw new ApiError(404, "upload_not_found", "That video is no longer in the upload library. Use + New and upload it again.");
  const refId = `upload-${sha.slice(0, 16)}`;
  const market = (m.params as { market?: string }).market;
  const existing = (await listManifests()).find((x) => x.workflow === "localized-broll" && (x.params as { reference_id?: string; market?: string }).reference_id === refId && (x.params as { market?: string }).market === market);
  if (existing) return { manifest: existing, created: false };

  const typed = typedOnSample(m);
  const keepBrand = !isRipplingBrand(m.brand) && m.brand.preset_id !== NO_BRAND_PRESET_ID;
  const created = await newProject({ workflow: "localized-broll", inputs: { reference: { upload: sha } }, params: market ? { market } : {}, aspect_ratios: m.aspect_ratios, brand_id: NO_BRAND_PRESET_ID });
  const patch: Record<string, unknown> = {};
  if (Object.keys(typed.brief).length || Object.keys(typed.copy).length) patch.brief = { ...typed.brief, approved_copy: { ...created.brief.approved_copy, ...typed.copy } };
  if (keepBrand) patch.brand = m.brand;
  return { manifest: Object.keys(patch).length ? await patchProject(created.id, patch) : created, created: true };
}

/** Pinned demo projects (demo.config.json) can't be archived from the UI. */
export const isPinned = (id: string) => Object.values(DEMO_DEFAULTS).includes(id);

/**
 * Soft delete: move data/projects/<id> to data/archive/<id>--<timestamp> (same volume: an atomic rename). Renders,
 * assets, inputs, chat and run logs go along; restore = move the folder back.
 */
export async function archiveProject(id: string): Promise<{ archived_to: string }> {
  if (!isSafeId(id)) throw new ApiError(400, "invalid_id", "bad project id");
  const m = await getProjectOr404(id);
  if (activeRun(id)) throw new ApiError(409, "run_active", "A run is in progress; wait for it to finish before archiving.");
  if (isPinned(id)) throw new ApiError(409, "pinned", "This is a pinned demo project; unpin it in demo.config.json first.");
  const archiveDir = path.join(DATA_DIR, "archive");
  await fs.mkdir(archiveDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(archiveDir, `${id}--${stamp}`);
  await fs.rename(projectDir(id), dest);
  await fs.writeFile(path.join(dest, "archived.json"), JSON.stringify({ id, name: m.name, workflow: m.workflow, archived_at: new Date().toISOString(), restore: `mv data/archive/${path.basename(dest)} data/projects/${id}` }, null, 2));
  return { archived_to: path.relative(DATA_DIR, dest) };
}

/**
 * UGC creators: who speaks in a UGC project.
 *
 * - Upload a creator: a photo, or a video from which one frame is taken, of a real person who agreed to it. Using it
 *   needs `consent: true` (the studio's checkbox). The pipeline uses that face as-is (reframed to 9:16 when needed).
 * - Build a creator: a description -> CANDIDATE_COUNT portraits (fal image_gen, 9:16, price shown first) -> the user
 *   picks one. Picked portraits go into the reusable creator library (data/config/creators/<id>.json; the image
 *   itself lives in the upload library, content-addressed), so the same creator can speak in other projects.
 *
 * Either way the face becomes a brief reference with role "creator_reference" and `params.creator` points at it.
 * Also: the B-roll projects of the same ad a creator-with-broll project can cut to.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { generate } from "@ripple/core/node";
import { ugcDisclosureText, type Manifest, type ReferenceInput, type UgcCreator } from "@ripple/core/schema";
import { PORTRAIT_ENDPOINT, PORTRAIT_USD, VOICE_CATALOG, voiceFor, type VoiceOption } from "@ripple/pipeline-ugc";
import { BACKEND } from "./backend";
import { ApiError } from "./http";
import { IMAGE_TYPES, VIDEO_TYPES, type InputLimits } from "./media-types";
import { DATA_DIR, projectDir } from "./paths";
import { getProjectOr404, patchProject } from "./projects";
import { activeRun } from "./runs";
import { browserUrl, projectFileUrl } from "./seeds";
import { listManifests, saveManifest, writeFileAtomic } from "./store";
import { getUpload, ingestLocalFile, materializeUpload, uploadsDir, type UploadMeta } from "./uploads";

const run = promisify(execFile);
const MB = 1024 * 1024;

/** What the creator upload slot accepts (POST /api/uploads?kind=creator). */
export const CREATOR_LIMITS: InputLimits = { accept: [...IMAGE_TYPES, ...VIDEO_TYPES], maxBytes: 250 * MB, minSide: 256, maxSide: 8192, maxDurationS: 300 };
export const CREATOR_ROLE = "creator_reference";
export const CANDIDATE_COUNT = 4;
export const CANDIDATE_USD = Math.round(PORTRAIT_USD * CANDIDATE_COUNT * 100) / 100;

/** Portrait prompt for a built creator: a talking-head frame, an invented person (never a real / famous one). */
export function portraitPrompt(description: string): string {
  return [
    `${description.trim().replace(/[.\s]+$/, "")}.`,
    "An invented, everyday content creator: not a celebrity, public figure or any real, identifiable person.",
    "Photorealistic vertical smartphone front-camera video frame, centered chest-up framing with headroom, looking straight into the camera, relaxed and friendly, mouth closed, soft natural light, the setting softly in the background.",
    "No text, no logos, no watermark.",
  ].join(" ");
}

// ---------------------------------------------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------------------------------------------

export const CreatorEntry = z.object({
  id: z.string().regex(/^creator-[a-z0-9-]+$/),
  name: z.string().max(80).optional(),
  description: z.string().min(1).max(400),
  /** Upload library id (sha256) of the portrait. */
  upload_id: z.string().regex(/^[a-f0-9]{64}$/),
  voice: z.string().max(40).optional(),
  model: z.string().optional(),
  created_at: z.string(),
});
export type CreatorEntry = z.infer<typeof CreatorEntry>;

const creatorsDir = () => path.join(DATA_DIR, "config", "creators");

export async function listCreators(): Promise<CreatorEntry[]> {
  let names: string[] = [];
  try {
    names = await fs.readdir(creatorsDir());
  } catch {
    return [];
  }
  const out: CreatorEntry[] = [];
  for (const n of names.filter((x) => x.endsWith(".json"))) {
    try {
      const e = CreatorEntry.parse(JSON.parse(await fs.readFile(path.join(creatorsDir(), n), "utf8")));
      if (await getUpload(e.upload_id)) out.push(e);
    } catch {
      /* skip unreadable entries */
    }
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function getCreator(id: string): Promise<CreatorEntry | null> {
  if (!/^creator-[a-z0-9-]+$/.test(id)) return null;
  try {
    return CreatorEntry.parse(JSON.parse(await fs.readFile(path.join(creatorsDir(), `${id}.json`), "utf8")));
  } catch {
    return null;
  }
}

/** Save a picked portrait as a library creator (same portrait = same entry, its details updated). */
export async function saveCreator(e: Omit<CreatorEntry, "id" | "created_at">): Promise<CreatorEntry> {
  const id = `creator-${e.upload_id.slice(0, 12)}`;
  const prev = await getCreator(id);
  const entry = CreatorEntry.parse({ ...prev, ...e, id, created_at: prev?.created_at ?? new Date().toISOString() });
  await fs.mkdir(creatorsDir(), { recursive: true });
  await writeFileAtomic(path.join(creatorsDir(), `${id}.json`), JSON.stringify(entry, null, 2));
  return entry;
}

// ---------------------------------------------------------------------------------------------------------------
// Build: candidate portraits
// ---------------------------------------------------------------------------------------------------------------

export interface Candidate {
  upload_id: string;
  thumb: string;
  src: string;
  width: number;
  height: number;
  cost_usd: number;
  cache_hit: boolean;
}

const uploadView = (u: UploadMeta) => ({ upload_id: u.id, thumb: `/api/uploads/${u.thumb}`, src: `/api/uploads/${u.file}`, width: u.width, height: u.height });

/** Mock backend: plain 9:16 cards (no fal), so the flow can be tried offline. */
async function mockPortrait(dir: string, i: number): Promise<string> {
  const colors = ["0x6b5b95", "0x88b04b", "0xf7cac9", "0x92a8d1", "0x955251", "0xb565a7"];
  const file = path.join(dir, `mock-creator-${i}-${randomBytes(3).toString("hex")}.png`);
  await fs.mkdir(dir, { recursive: true });
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${colors[i % colors.length]}:s=576x1024`, "-frames:v", "1", file], { timeout: 30_000 });
  return file;
}

/**
 * Generate `count` portraits for a description (one fal call each, distinct seeds; `round` asks for a fresh set).
 * Each lands in the upload library; the fal calls are recorded on the project as `creator_candidate` assets so their
 * cost counts toward the project's spend.
 */
export async function buildCandidates(projectId: string, raw: unknown): Promise<{ candidates: Candidate[]; cost_usd: number; prompt: string; endpoint_id: string }> {
  const body = z.object({ description: z.string().trim().min(3).max(400), count: z.number().int().min(1).max(6).optional(), round: z.number().int().min(0).max(999).optional() }).parse(raw);
  const m = await getProjectOr404(projectId);
  if (m.workflow !== "ugc") throw new ApiError(400, "invalid_input", "creators belong to UGC projects");
  if (activeRun(projectId)) throw new ApiError(409, "run_active", "A run is in progress; wait for it to finish.");
  const count = body.count ?? CANDIDATE_COUNT;
  const prompt = portraitPrompt(body.description);
  const pdir = projectDir(projectId);
  const made = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      if (BACKEND.id === "mock") return { file: await mockPortrait(path.join(pdir, "assets", "gen"), i), asset: undefined };
      const asset = await generate(
        { endpoint_id: PORTRAIT_ENDPOINT, input: { prompt, aspect_ratio: "9:16", resolution: "1K", output_format: "png", seed: 4100 + (body.round ?? 0) * 16 + i }, role: "creator_candidate", kind: "image" },
        { projectId, dataDir: DATA_DIR, manifest: m },
      );
      if (!asset.local_path) throw new ApiError(502, "generation_failed", "A portrait came back without a file; try again.");
      return { file: path.join(pdir, asset.local_path), asset };
    }),
  );
  const candidates: Candidate[] = [];
  for (const [i, r] of made.entries()) {
    const u = await ingestLocalFile(r.file, { limits: CREATOR_LIMITS, name: `creator ${i + 1}.png` });
    candidates.push({ ...uploadView(u), cost_usd: r.asset && !r.asset.cache_hit ? (r.asset.cost_usd ?? PORTRAIT_USD) : 0, cache_hit: !!r.asset?.cache_hit });
  }
  const paid = made.flatMap((r) => (r.asset ? [{ ...r.asset, cost_usd: r.asset.cache_hit ? 0 : (r.asset.cost_usd ?? PORTRAIT_USD) }] : []));
  if (paid.length) {
    const fresh = await getProjectOr404(projectId);
    await saveManifest({ ...fresh, assets: [...fresh.assets, ...paid] });
  }
  return { candidates, cost_usd: Math.round(candidates.reduce((s, c) => s + c.cost_usd, 0) * 100) / 100, prompt, endpoint_id: BACKEND.id === "mock" ? "mock/image-gen" : PORTRAIT_ENDPOINT };
}

// ---------------------------------------------------------------------------------------------------------------
// Use: set params.creator
// ---------------------------------------------------------------------------------------------------------------

const Voice = z.string().max(40).optional();
export const UseCreatorBody = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("upload"),
    upload_id: z.string().regex(/^[a-f0-9]{64}$/),
    /** The person agreed to have AI video made of them. Required. */
    consent: z.literal(true, { message: "Confirm you have this person's permission first." }),
    name: z.string().trim().max(80).optional(),
    description: z.string().trim().max(400).optional(),
    voice: Voice,
  }),
  z.object({ kind: z.literal("built"), upload_id: z.string().regex(/^[a-f0-9]{64}$/), description: z.string().trim().min(3).max(400), name: z.string().trim().max(80).optional(), voice: Voice }),
  z.object({ kind: z.literal("library"), creator_id: z.string(), voice: Voice }),
  z.object({ kind: z.literal("voice"), voice: z.string().max(40).nullable() }),
  z.object({ kind: z.literal("none") }),
]);

const validVoice = (v?: string | null) => {
  if (v && !VOICE_CATALOG.some((x) => x.id === v)) throw new ApiError(400, "invalid_input", `unknown voice "${v}"`);
  return v ?? undefined;
};

/** One clean still from an uploaded video: a frame a third of the way in (the poster position), full size. */
async function frameFromVideo(u: UploadMeta): Promise<UploadMeta> {
  const tmp = path.join(uploadsDir(), ".tmp", `frame-${u.id.slice(0, 12)}-${randomBytes(3).toString("hex")}.png`);
  await fs.mkdir(path.dirname(tmp), { recursive: true });
  const at = Math.min(1, (u.duration_s ?? 2) / 3);
  try {
    await run("ffmpeg", ["-v", "error", "-y", "-ss", String(at), "-i", path.join(uploadsDir(), u.file), "-frames:v", "1", tmp], { timeout: 60_000 });
    return await ingestLocalFile(tmp, { limits: CREATOR_LIMITS, name: `${u.original_name || "video"} (frame).png` });
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** PATCH params.creator (+ its creator_reference) on a UGC project. Returns the saved manifest. */
export async function useCreator(projectId: string, raw: unknown): Promise<Manifest> {
  const body = UseCreatorBody.parse(raw);
  const m = await getProjectOr404(projectId);
  if (m.workflow !== "ugc") throw new ApiError(400, "invalid_input", "creators belong to UGC projects");
  const cur = (m.params as { creator?: UgcCreator | null }).creator ?? null;
  if (body.kind === "voice") {
    if (!cur) throw new ApiError(400, "invalid_input", "pick a creator first");
    const voice = validVoice(body.voice);
    const { voice: _old, ...rest } = cur;
    return patchProject(projectId, { params: { creator: voice ? { ...rest, voice } : rest } });
  }
  const others = m.brief.references.filter((r) => r.role !== CREATOR_ROLE);
  if (body.kind === "none") {
    // Back to the text presenter (old behaviour); a project without one gets a neutral description.
    return patchProject(projectId, { brief: { references: others }, params: { creator: null, presenter: (m.params as { presenter?: string }).presenter || "a friendly, fictional presenter in their 30s" } });
  }
  let creator: UgcCreator;
  const ref = async (id: string): Promise<ReferenceInput> => materializeUpload(projectId, id, CREATOR_ROLE);
  if (body.kind === "library") {
    const e = await getCreator(body.creator_id);
    if (!e) throw new ApiError(404, "not_found", "That creator is no longer in the library.");
    const r = await ref(e.upload_id);
    creator = { kind: "built", reference_id: r.id, description: e.description, creator_id: e.id, ...(e.name ? { name: e.name } : {}), ...(validVoice(body.voice ?? e.voice) ? { voice: (body.voice ?? e.voice)! } : {}) };
    return patchProject(projectId, { brief: { references: [...others, r] }, params: { creator } });
  }
  const u = await getUpload(body.upload_id);
  if (!u) throw new ApiError(404, "upload_not_found", "That file is no longer in the library. Upload it again.");
  const still = u.kind === "video" ? await frameFromVideo(u) : u;
  const uploadId = still.id;
  const r = await ref(uploadId);
  const voice = validVoice(body.voice);
  if (body.kind === "upload") {
    creator = { kind: "upload", reference_id: r.id, consent: true, ...(body.name ? { name: body.name } : {}), ...(body.description ? { description: body.description } : {}), ...(voice ? { voice } : {}) };
  } else {
    const entry = await saveCreator({ upload_id: uploadId, description: body.description, ...(body.name ? { name: body.name } : {}), ...(voice ? { voice } : {}), model: PORTRAIT_ENDPOINT });
    creator = { kind: "built", reference_id: r.id, description: body.description, creator_id: entry.id, ...(body.name ? { name: body.name } : {}), ...(voice ? { voice } : {}) };
  }
  return patchProject(projectId, { brief: { references: [...others, { ...r, description: body.kind === "upload" ? (body.name ?? r.description) : body.description }] }, params: { creator } });
}

// ---------------------------------------------------------------------------------------------------------------
// B-roll of the same ad
// ---------------------------------------------------------------------------------------------------------------

export interface BrollOption {
  project_id: string;
  name: string;
  thumbnail?: string;
  render?: string;
  created_at: string;
}

const adOf = (m: Pick<Manifest, "id" | "ad_id">) => m.ad_id ?? m.id;

/** Rendered B-roll projects of the same ad (newest first): what a creator-with-broll project can cut to. */
export function lineageBrolls(m: Pick<Manifest, "id" | "ad_id">, all: Manifest[]): BrollOption[] {
  return all
    .filter((x) => x.workflow === "localized-broll" && adOf(x) === adOf(m) && x.renders.some((r) => r.status === "succeeded"))
    .map((x) => {
      const r = [...x.renders].reverse().find((y) => y.status === "succeeded")!;
      return {
        project_id: x.id, name: x.name, created_at: r.created_at ?? x.created_at,
        thumbnail: browserUrl(x.id, r.output?.thumbnail?.url),
        render: r.local_path ? projectFileUrl(x.id, r.local_path) : browserUrl(x.id, r.output?.video.url),
      };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// ---------------------------------------------------------------------------------------------------------------
// GET view
// ---------------------------------------------------------------------------------------------------------------

export interface CreatorView {
  creator: UgcCreator | null;
  /** The creator's face as the browser can load it. */
  image?: string;
  /** Voice "Auto" would use for this creator. */
  auto_voice: string;
  voices: VoiceOption[];
  library: (CreatorEntry & { thumb: string })[];
  build: { count: number; usd: number; endpoint_id: string };
  broll: { current: string | null; options: BrollOption[] };
  disclosure: string;
}

export async function creatorView(projectId: string): Promise<CreatorView> {
  const m = await getProjectOr404(projectId);
  const p = m.params as { creator?: UgcCreator | null; presenter?: string; broll_source?: { project_id: string } | null };
  const creator = p.creator ?? null;
  const ref = creator ? m.brief.references.find((r) => r.id === creator.reference_id) : undefined;
  const lib = await listCreators();
  const thumbs = await Promise.all(lib.map(async (e) => ({ ...e, thumb: `/api/uploads/${(await getUpload(e.upload_id))?.thumb ?? ""}` })));
  return {
    creator,
    image: ref ? projectFileUrl(m.id, ref.url) : undefined,
    auto_voice: voiceFor(creator ? (creator.description ?? creator.name ?? "") : p.presenter),
    voices: VOICE_CATALOG,
    library: thumbs,
    build: { count: CANDIDATE_COUNT, usd: CANDIDATE_USD, endpoint_id: BACKEND.id === "mock" ? "mock/image-gen" : PORTRAIT_ENDPOINT },
    broll: { current: p.broll_source?.project_id ?? null, options: lineageBrolls(m, await listManifests()) },
    disclosure: ugcDisclosureText(m.params, m.brief.approved_copy.disclosure),
  };
}

/**
 * B-roll sample videos: ANY previous video can give a new B-roll its structure (shots, timing, framing, camera moves,
 * text beats) — renders of other projects, the user's uploaded videos and the seed reference ads. Listing never
 * copies anything; picking one (`sampleReference`) puts it on the new project as its structure reference:
 * an upload is cloned in, a fixture is referenced in place, a render is first ingested into the upload library
 * (content-addressed, validated like a browser upload) and then cloned in.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Manifest, ReferenceInput } from "@ripple/core/schema";
import { z } from "zod";
import { ApiError } from "./http";
import { FIXTURES_DIR, projectDir, safeJoin } from "./paths";
import { inputDef } from "./registry";
import { browserUrl, projectFileUrl } from "./seeds";
import { listManifests } from "./store";
import { getUpload, ingestLocalFile, listUploads, materializeUpload } from "./uploads";

export const SampleKind = z.enum(["render", "upload", "fixture"]);
export const SampleRef = z.object({ kind: SampleKind, id: z.string().trim().min(1).max(200) }).strict();
export type SampleRef = z.infer<typeof SampleRef>;

export interface SampleVideo {
  kind: z.infer<typeof SampleKind>;
  /** render: "<project id>/<render id>"; upload: sha256; fixture: file stem. */
  id: string;
  label: string;
  /** Where it came from, one line ("Render · B-roll · 9:16", "Your upload", "Sample ad"). */
  source: string;
  project_id?: string;
  project_name?: string;
  /** Browser URLs. */
  poster?: string;
  src: string;
  duration_s?: number;
  width?: number;
  height?: number;
  created_at?: string;
}

const VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;
const WORKFLOW_LABEL: Record<string, string> = { "static-to-motion": "Motion", "localized-broll": "B-roll", ugc: "UGC" };
const exists = (f: string) => fs.access(f).then(() => true, () => false);

interface FixtureEntry {
  file: string;
  name: string;
  kind: string;
  width?: number;
  height?: number;
  aspect?: string;
  duration_s?: number;
  description?: string;
}

async function fixtureVideos(): Promise<FixtureEntry[]> {
  try {
    const list = JSON.parse(await fs.readFile(path.join(FIXTURES_DIR, "reference-ads", "index.json"), "utf8")) as FixtureEntry[];
    return list.filter((f) => f.kind === "video" || VIDEO_RE.test(f.file));
  } catch {
    return [];
  }
}

/** Newest succeeded local MP4 render of each project (one per project keeps the grid readable). */
function renderSamples(ms: Manifest[], excludeProject?: string): SampleVideo[] {
  const out: SampleVideo[] = [];
  for (const m of ms) {
    if (m.id === excludeProject) continue;
    const r = [...m.renders].reverse().find((x) => x.status === "succeeded" && x.local_path && VIDEO_RE.test(x.local_path));
    if (!r?.local_path) continue;
    const still = r.output?.thumbnail?.url ? browserUrl(m.id, r.output.thumbnail.url) : undefined;
    out.push({
      kind: "render", id: `${m.id}/${r.id}`, label: m.name, source: `Render · ${WORKFLOW_LABEL[m.workflow] ?? m.workflow} · ${r.aspect}`,
      project_id: m.id, project_name: m.name,
      poster: still ?? projectFileUrl(m.id, r.local_path.replace(VIDEO_RE, ".jpg")),
      src: projectFileUrl(m.id, r.local_path), duration_s: r.output?.video.duration, width: r.output?.video.width, height: r.output?.video.height, created_at: r.created_at,
    });
  }
  return out.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}

/** GET /api/broll/samples: every video that can be a structure sample, newest first per group. */
export async function listSampleVideos(o: { excludeProject?: string; limit?: number } = {}): Promise<SampleVideo[]> {
  const limit = o.limit ?? 48;
  const [ms, ups, fixtures] = await Promise.all([listManifests(), listUploads(["mp4", "mov", "webm"], limit), fixtureVideos()]);
  const renders = renderSamples(ms, o.excludeProject);
  // A render whose file exists only in the manifest (deleted from disk) is not offered.
  const present: SampleVideo[] = [];
  for (const r of renders) if (await exists(path.join(projectDir(r.project_id!), decodeURIComponent(r.src.split("/files/")[1] ?? "")))) present.push(r);
  const uploads: SampleVideo[] = ups.map((u) => ({
    kind: "upload", id: u.id, label: u.original_name || "Uploaded video", source: "Your upload",
    poster: `/api/uploads/${u.poster ?? u.thumb}`, src: `/api/uploads/${u.file}`, duration_s: u.duration_s, width: u.width, height: u.height, created_at: u.uploaded_at,
  }));
  const seeds: SampleVideo[] = fixtures.map((f) => ({
    kind: "fixture", id: f.file.replace(VIDEO_RE, ""), label: f.name, source: "Sample ad", src: `/api/fixtures/reference-ads/${f.file}`,
    duration_s: f.duration_s, width: f.width, height: f.height,
  }));
  return [...present.slice(0, limit), ...uploads, ...seeds];
}

/** Stable key of a sample (dedupes derived children: same parent + market + sample = the same B-roll). */
export const sampleKey = (s?: SampleRef | null) => (s ? `${s.kind}:${s.id}` : "plan");

/** The reference video a sample becomes on the child project (cloned / ingested as described above). */
export async function sampleReference(childId: string, s: SampleRef): Promise<ReferenceInput & { label: string }> {
  const role = "structure_reference";
  if (s.kind === "upload") {
    if (!(await getUpload(s.id))) throw new ApiError(404, "upload_not_found", "That video is no longer in the upload library.");
    const ref = await materializeUpload(childId, s.id, role);
    return { ...ref, label: ref.description ?? "Uploaded video" };
  }
  if (s.kind === "fixture") {
    const f = (await fixtureVideos()).find((x) => x.file.replace(VIDEO_RE, "") === s.id);
    if (!f) throw new ApiError(404, "sample_not_found", `unknown sample ad "${s.id}"`);
    return { id: s.id, url: `fixtures/reference-ads/${f.file}`, role, description: f.name, label: f.name };
  }
  const [pid, rid] = s.id.split("/");
  const m = pid && rid ? (await listManifests()).find((x) => x.id === pid) : undefined;
  const r = m?.renders.find((x) => x.id === rid && x.status === "succeeded" && x.local_path && VIDEO_RE.test(x.local_path));
  const file = m && r?.local_path ? safeJoin(projectDir(m.id), r.local_path) : null;
  if (!m || !r || !file || !(await exists(file))) throw new ApiError(404, "sample_not_found", "That render is no longer on disk.");
  const def = inputDef("localized-broll", "reference")!;
  const name = `${m.name} · ${r.aspect} render`;
  const meta = await ingestLocalFile(file, { limits: def, name });
  const ref = await materializeUpload(childId, meta.id, role);
  return { ...ref, label: name };
}

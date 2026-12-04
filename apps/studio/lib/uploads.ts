/**
 * Upload library: data/uploads/<sha256>.<ext> (+ .json metadata, .thumb.jpg, .poster.jpg for videos).
 *
 * - Streaming ingest with a hard byte cap (the body is never buffered whole), real type from magic bytes, decode +
 *   dimension / duration checks with ffprobe/ffmpeg, atomic rename into place, files made read-only (immutable).
 * - Content-addressed: the id IS the sha256, so the same file uploaded twice is one entry, and a different file can
 *   never collide with (or be served as) an existing one. Everything downstream (reference ids, fal upload cache,
 *   asset input hashes) keys off that hash, so a new reference can never reuse a stale asset.
 * - Projects get their own clone of the file (inputs/<sha256>.<ext>, APFS clone where possible) when they are created;
 *   the library is the "Recent" list and the source for clones.
 * Nothing here talks to fal: a pipeline stage uploads to fal storage only when it needs the file (core uploadFile).
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsc, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ReferenceInput } from "@ripple/core/schema";
import { DATA_DIR, projectDir } from "./paths";
import { writeFileAtomic } from "./store";
import {
  MEDIA_TYPES, SNIFF_BYTES, checkProbe, checkSize, checkType, isUploadId, sniffMediaType,
  type InputLimits, type MediaType, type ProbedMedia, type UploadRejection,
} from "./media-types";

const run = promisify(execFile);

export const uploadsDir = () => path.join(DATA_DIR, "uploads");

export class UploadError extends Error {
  constructor(public r: UploadRejection) {
    super(r.message);
    this.name = "UploadError";
  }
}

export interface UploadMeta {
  /** sha256 of the bytes = the upload id. */
  id: string;
  type: MediaType["id"];
  kind: MediaType["kind"];
  mime: string;
  /** Stored file name: <sha256>.<ext>. */
  file: string;
  thumb: string;
  poster?: string;
  bytes: number;
  width: number;
  height: number;
  duration_s?: number;
  /** Display only; never used as a path. */
  original_name: string;
  uploaded_at: string;
  last_used_at: string;
}

const metaPath = (id: string) => path.join(uploadsDir(), `${id}.json`);

/** Display name: strip control chars / path parts, bound the length. Never used as a file name. */
export function cleanName(raw: string | null | undefined): string {
  let n = "";
  try {
    n = decodeURIComponent(raw ?? "");
  } catch {
    n = raw ?? "";
  }
  n = n.split(/[\\/]/).pop() ?? "";
  return n.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "upload";
}

/**
 * Stream `body` into a temp file under data/uploads/.tmp, enforcing `limits` as bytes arrive: the type is sniffed
 * from the first bytes (rejected before the rest is read), the byte cap aborts the stream the moment it is crossed.
 */
export async function streamToTemp(body: ReadableStream<Uint8Array> | null, limits: InputLimits): Promise<{ tmp: string; sha256: string; bytes: number; type: MediaType }> {
  if (!body) throw new UploadError({ status: 400, type: "empty_file", message: "No file was sent." });
  const tmpDir = path.join(uploadsDir(), ".tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${Date.now()}-${randomBytes(6).toString("hex")}.part`);
  const fh = await fs.open(tmp, "wx", 0o600);
  const hash = createHash("sha256");
  const reader = body.getReader();
  let bytes = 0;
  let head: Uint8Array = new Uint8Array(0);
  let type: MediaType | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      bytes += value.length;
      const tooBig = bytes > limits.maxBytes ? checkSize(bytes, limits) : null;
      if (tooBig) throw new UploadError(tooBig);
      if (!type) {
        head = concat(head, value.subarray(0, SNIFF_BYTES));
        if (head.length >= SNIFF_BYTES) {
          type = sniffMediaType(head);
          const bad = checkType(type, limits);
          if (bad) throw new UploadError(bad);
        }
      }
      hash.update(value);
      await fh.write(value);
    }
    if (!type) {
      // Shorter than SNIFF_BYTES: no real image or video is this small.
      const bad = checkSize(bytes, limits) ?? checkType(sniffMediaType(head), limits) ?? { status: 422, type: "unreadable", message: "That file is too small to be an image or video." };
      throw new UploadError(bad);
    }
    await fh.sync();
    return { tmp, sha256: hash.digest("hex"), bytes, type };
  } catch (e) {
    await reader.cancel().catch(() => {});
    await fh.close().catch(() => {});
    await fs.rm(tmp, { force: true });
    throw e;
  } finally {
    await fh.close().catch(() => {});
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

interface FfStream {
  codec_type?: string;
  width?: number;
  height?: number;
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
}

/** ffprobe the file: dimensions (rotation applied), duration; null fields when it can't be read. */
export async function probeFile(file: string, type: MediaType, bytes: number): Promise<ProbedMedia> {
  let info: { streams?: FfStream[]; format?: { duration?: string; format_name?: string } } = {};
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    info = JSON.parse(stdout);
  } catch {
    return { type, bytes };
  }
  const v = (info.streams ?? []).find((s) => s.codec_type === "video");
  if (!v?.width || !v?.height) return { type, bytes };
  const rot = Math.abs(Number(v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0)) % 180;
  const [width, height] = rot === 90 ? [v.height, v.width] : [v.width, v.height];
  // The container ffprobe found must agree with the sniffed type (e.g. a WebM header on a Matroska file is fine,
  // a PNG signature glued onto something else is not).
  const fmt = info.format?.format_name ?? "";
  const expect: Record<MediaType["id"], RegExp> = { png: /png/, jpeg: /jpeg|mjpeg|image2/, webp: /webp/, mp4: /mp4|mov/, mov: /mov|mp4/, webm: /webm|matroska/ };
  if (!expect[type.id].test(fmt)) return { type, bytes };
  const duration_s = type.kind === "video" ? Number(info.format?.duration) || undefined : undefined;
  return { type, bytes, width, height, duration_s };
}

/** Thumbnail (320 px wide JPEG) and, for videos, a poster frame (≤1080 px). Full decode = proof the file is sound. */
async function makePreviews(src: string, id: string, type: MediaType, duration?: number): Promise<{ thumb: string; poster?: string }> {
  const dir = uploadsDir();
  const thumb = `${id}.thumb.jpg`;
  const seek = type.kind === "video" ? ["-ss", String(Math.min(1, (duration ?? 2) / 3))] : [];
  const ff = (args: string[]) => run("ffmpeg", ["-v", "error", "-y", ...args], { timeout: 60_000 });
  const tmpThumb = path.join(dir, `.tmp/${thumb}.${randomBytes(3).toString("hex")}.jpg`);
  await ff([...seek, "-i", src, "-frames:v", "1", "-vf", "scale='min(320,iw)':-2", "-q:v", "4", tmpThumb]);
  await fs.rename(tmpThumb, path.join(dir, thumb));
  if (type.kind !== "video") return { thumb };
  const poster = `${id}.poster.jpg`;
  const tmpPoster = path.join(dir, `.tmp/${poster}.${randomBytes(3).toString("hex")}.jpg`);
  await ff([...seek, "-i", src, "-frames:v", "1", "-vf", "scale='min(1080,iw)':-2", "-q:v", "3", tmpPoster]);
  await fs.rename(tmpPoster, path.join(dir, poster));
  return { thumb, poster };
}

/**
 * Full ingest: stream → validate → content-addressed file + metadata. Re-uploading the same bytes returns the
 * existing entry (its first upload time kept, last_used_at bumped).
 */
export async function ingestUpload(body: ReadableStream<Uint8Array> | null, opts: { limits: InputLimits; declaredBytes?: number; name?: string | null }): Promise<UploadMeta> {
  if (opts.declaredBytes !== undefined && Number.isFinite(opts.declaredBytes)) {
    const bad = checkSize(opts.declaredBytes, opts.limits);
    if (bad) throw new UploadError(bad);
  }
  const t = await streamToTemp(body, opts.limits);
  try {
    const existing = await getUpload(t.sha256);
    if (existing) {
      // Same bytes: still has to fit this slot (an image already in the library posted to a video-only input).
      const bad = checkType(MEDIA_TYPES[existing.type], opts.limits) ?? checkProbe({ type: MEDIA_TYPES[existing.type], bytes: existing.bytes, width: existing.width, height: existing.height, duration_s: existing.duration_s }, opts.limits);
      if (bad) throw new UploadError(bad);
      const touched = { ...existing, last_used_at: new Date().toISOString() };
      await writeFileAtomic(metaPath(existing.id), JSON.stringify(touched, null, 2));
      return touched;
    }
    const probe = await probeFile(t.tmp, t.type, t.bytes);
    const bad = checkProbe(probe, opts.limits);
    if (bad) throw new UploadError(bad);
    let previews: { thumb: string; poster?: string };
    try {
      previews = await makePreviews(t.tmp, t.sha256, t.type, probe.duration_s);
    } catch {
      throw new UploadError({ status: 422, type: "unreadable", message: `Couldn't decode that ${t.type.kind}; it may be damaged or truncated.` });
    }
    const file = `${t.sha256}.${t.type.ext}`;
    const dest = path.join(uploadsDir(), file);
    await fs.rename(t.tmp, dest);
    await fs.chmod(dest, 0o444).catch(() => {});
    const now = new Date().toISOString();
    const meta: UploadMeta = {
      id: t.sha256,
      type: t.type.id,
      kind: t.type.kind,
      mime: t.type.mime,
      file,
      ...previews,
      bytes: t.bytes,
      width: probe.width!,
      height: probe.height!,
      ...(probe.duration_s ? { duration_s: Math.round(probe.duration_s * 100) / 100 } : {}),
      original_name: cleanName(opts.name),
      uploaded_at: now,
      last_used_at: now,
    };
    await writeFileAtomic(metaPath(meta.id), JSON.stringify(meta, null, 2));
    return meta;
  } finally {
    await fs.rm(t.tmp, { force: true });
  }
}

export async function getUpload(id: string): Promise<UploadMeta | null> {
  if (!isUploadId(id)) return null;
  try {
    const m = JSON.parse(await fs.readFile(metaPath(id), "utf8")) as UploadMeta;
    await fs.access(path.join(uploadsDir(), m.file));
    return m;
  } catch {
    return null;
  }
}

/** Library entries, most recently used first; optionally only the types an input accepts. */
export async function listUploads(accept?: MediaType["id"][], limit = 24): Promise<UploadMeta[]> {
  let names: string[] = [];
  try {
    names = await fs.readdir(uploadsDir());
  } catch {
    return [];
  }
  const out: UploadMeta[] = [];
  for (const n of names) {
    const id = n.replace(/\.json$/, "");
    if (!n.endsWith(".json") || !isUploadId(id)) continue;
    const m = await getUpload(id);
    if (m && (!accept || accept.includes(m.type))) out.push(m);
  }
  return out.sort((a, b) => b.last_used_at.localeCompare(a.last_used_at)).slice(0, limit);
}

/** File names the library serves (nothing else under data/uploads is reachable). */
export const UPLOAD_FILE = /^[a-f0-9]{64}(?:\.(?:png|jpg|webp|mp4|mov|webm)|\.thumb\.jpg|\.poster\.jpg)$/;

/** Reference id of an upload: deterministic from the content, so the same file is the same reference everywhere. */
export const uploadRefId = (sha: string) => `upload-${sha.slice(0, 16)}`;

async function cloneInto(src: string, dest: string) {
  try {
    await fs.access(dest);
    return; // content-addressed: already there means identical
  } catch {}
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.copyFile(src, tmp, fsc.COPYFILE_FICLONE); // APFS clone when possible, else a real copy
  await fs.rename(tmp, dest);
  await fs.chmod(dest, 0o444).catch(() => {});
}

/**
 * Copy (clone) an upload into a project's inputs/ folder and return its brief reference. The project then owns its
 * input: archiving it, or pruning the library, never breaks the project.
 */
export async function materializeUpload(projectId: string, id: string, role: string): Promise<ReferenceInput> {
  const meta = await getUpload(id);
  if (!meta) throw new UploadError({ status: 404, type: "upload_not_found", message: "That upload is no longer in the library. Upload the file again." });
  const dir = projectDir(projectId);
  for (const f of [meta.file, meta.thumb, meta.poster].filter(Boolean) as string[]) await cloneInto(path.join(uploadsDir(), f), path.join(dir, "inputs", f));
  return {
    id: uploadRefId(meta.id),
    url: `inputs/${meta.file}`,
    role,
    description: meta.original_name,
    media: {
      content_type: meta.mime,
      bytes: meta.bytes,
      sha256: meta.id,
      width: meta.width,
      height: meta.height,
      ...(meta.duration_s ? { duration_s: meta.duration_s } : {}),
      ...(meta.poster ? { poster: `inputs/${meta.poster}` } : {}),
      thumb: `inputs/${meta.thumb}`,
      original_name: meta.original_name,
      uploaded_at: meta.uploaded_at,
    },
  };
}

/** A project-relative upload reference: `inputs/<sha256>.<ext>`. */
export const INPUT_URL = /^inputs\/([a-f0-9]{64})\.(png|jpg|webp|mp4|mov|webm)$/;

/**
 * Ingest a file that is already on disk (e.g. another project's render picked as a B-roll sample) through the same
 * validated, content-addressed path as a browser upload. Same bytes = the existing library entry.
 */
export async function ingestLocalFile(file: string, opts: { limits: InputLimits; name: string }): Promise<UploadMeta> {
  const { createReadStream } = await import("node:fs");
  const { Readable } = await import("node:stream");
  const st = await fs.stat(file);
  const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>;
  return ingestUpload(body, { limits: opts.limits, declaredBytes: st.size, name: opts.name });
}

/**
 * Upload media types and validation rules (browser-safe, pure). The server sniffs the real type from the file's
 * magic bytes (never the extension or the browser's Content-Type) and checks it against the input slot's
 * `accept` list from the workflow registry; the client uses the same rules to reject early with the same message.
 */

export type MediaKind = "image" | "video";

export interface MediaType {
  id: "png" | "jpeg" | "webp" | "mp4" | "mov" | "webm";
  kind: MediaKind;
  mime: string;
  /** Extension the stored file gets (the sniffed type decides, not the uploaded name). */
  ext: string;
  /** Extensions accepted in the file picker. */
  exts: string[];
  label: string;
}

export const MEDIA_TYPES: Record<MediaType["id"], MediaType> = {
  png: { id: "png", kind: "image", mime: "image/png", ext: "png", exts: [".png"], label: "PNG" },
  jpeg: { id: "jpeg", kind: "image", mime: "image/jpeg", ext: "jpg", exts: [".jpg", ".jpeg"], label: "JPG" },
  webp: { id: "webp", kind: "image", mime: "image/webp", ext: "webp", exts: [".webp"], label: "WebP" },
  mp4: { id: "mp4", kind: "video", mime: "video/mp4", ext: "mp4", exts: [".mp4", ".m4v"], label: "MP4" },
  mov: { id: "mov", kind: "video", mime: "video/quicktime", ext: "mov", exts: [".mov"], label: "MOV" },
  webm: { id: "webm", kind: "video", mime: "video/webm", ext: "webm", exts: [".webm"], label: "WebM" },
};

export const IMAGE_TYPES: MediaType["id"][] = ["png", "jpeg", "webp"];
export const VIDEO_TYPES: MediaType["id"][] = ["mp4", "mov", "webm"];

/** Bytes needed to sniff any supported type. */
export const SNIFF_BYTES = 32;

const at = (b: Uint8Array, off: number, sig: number[]) => b.length >= off + sig.length && sig.every((v, i) => b[off + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Real type from the leading bytes, or null (text, HTML, SVG, PDF, executables, unknown containers...). */
export function sniffMediaType(head: Uint8Array): MediaType | null {
  if (at(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return MEDIA_TYPES.png;
  if (at(head, 0, [0xff, 0xd8, 0xff])) return MEDIA_TYPES.jpeg;
  if (at(head, 0, ascii("RIFF")) && at(head, 8, ascii("WEBP"))) return MEDIA_TYPES.webp;
  if (at(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) return MEDIA_TYPES.webm; // EBML (WebM / Matroska; ffprobe confirms below)
  if (at(head, 4, ascii("ftyp"))) {
    const brand = String.fromCharCode(...head.slice(8, 12));
    return brand === "qt  " ? MEDIA_TYPES.mov : MEDIA_TYPES.mp4;
  }
  // Older QuickTime files can start with other atoms.
  if (["moov", "mdat", "wide", "free", "skip"].some((a) => at(head, 4, ascii(a)))) return MEDIA_TYPES.mov;
  return null;
}

export interface InputLimits {
  accept: MediaType["id"][];
  maxBytes: number;
  /** Images: shortest side in px. */
  minSide?: number;
  /** Longest side in px (decompression-bomb guard). */
  maxSide?: number;
  /** Videos: max duration in seconds. */
  maxDurationS?: number;
}

export interface ProbedMedia {
  type: MediaType;
  bytes: number;
  width?: number;
  height?: number;
  duration_s?: number;
}

export const mb = (n: number) => `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;
export const acceptLabel = (ids: MediaType["id"][]) => ids.map((i) => MEDIA_TYPES[i].label).join(", ");
/** `accept` attribute for <input type=file>. */
export const acceptAttr = (ids: MediaType["id"][]) => ids.flatMap((i) => [MEDIA_TYPES[i].mime, ...MEDIA_TYPES[i].exts]).join(",");

export type UploadRejection = { status: number; type: string; message: string };

/** Size check (Content-Length up front, and the running byte count while streaming). */
export function checkSize(bytes: number, limits: InputLimits): UploadRejection | null {
  if (bytes <= 0) return { status: 400, type: "empty_file", message: "That file is empty." };
  if (bytes > limits.maxBytes) return { status: 413, type: "too_large", message: `That file is ${mb(bytes)}; the limit is ${mb(limits.maxBytes)}.` };
  return null;
}

/** Type check on the sniffed bytes. */
export function checkType(type: MediaType | null, limits: InputLimits): UploadRejection | null {
  if (!type) return { status: 415, type: "unsupported_type", message: `That file isn't a supported image or video. Use ${acceptLabel(limits.accept)}.` };
  if (!limits.accept.includes(type.id)) return { status: 415, type: "unsupported_type", message: `${type.label} isn't accepted here. Use ${acceptLabel(limits.accept)}.` };
  return null;
}

/** Dimension / duration checks on probed metadata. */
export function checkProbe(p: ProbedMedia, limits: InputLimits): UploadRejection | null {
  if (!p.width || !p.height) return { status: 422, type: "unreadable", message: `Couldn't read that ${p.type.kind}; it may be damaged.` };
  const short = Math.min(p.width, p.height);
  const long = Math.max(p.width, p.height);
  if (limits.minSide && short < limits.minSide)
    return { status: 422, type: "too_small", message: `That ${p.type.kind} is ${p.width}×${p.height}; the short side needs at least ${limits.minSide} px.` };
  if (limits.maxSide && long > limits.maxSide) return { status: 422, type: "too_big_pixels", message: `That ${p.type.kind} is ${p.width}×${p.height}; the long side can be at most ${limits.maxSide} px.` };
  if (p.type.kind === "video") {
    if (!p.duration_s) return { status: 422, type: "unreadable", message: "Couldn't read that video's duration; it may be damaged." };
    if (limits.maxDurationS && p.duration_s > limits.maxDurationS)
      return { status: 422, type: "too_long", message: `That video runs ${Math.round(p.duration_s)} s; the limit is ${limits.maxDurationS} s.` };
  }
  return null;
}

/** Upload ids are the file's sha256 (content-addressed); nothing else is accepted as an id. */
export const UPLOAD_ID = /^[a-f0-9]{64}$/;
export const isUploadId = (s: unknown): s is string => typeof s === "string" && UPLOAD_ID.test(s);

/** Project / reference ids: the manifest Id rule, plus no "..", bounded length. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isSafeId = (s: unknown): s is string => typeof s === "string" && SAFE_ID.test(s) && !s.includes("..");

/** "My Ad (final) v2.PNG" → "My Ad (final) v2": a display name for a new project, never used as a path. */
export function nameFromFile(name: string): string {
  const base = name.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
  return (base || "Untitled").slice(0, 80);
}

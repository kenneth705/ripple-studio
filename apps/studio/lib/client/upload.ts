"use client";
import type { Workflow } from "@ripple/core/schema";
import { MEDIA_TYPES, acceptLabel, checkSize, type MediaType } from "../media-types";
import type { FixtureRef, InputDef } from "../registry";
import type { UploadMeta } from "../uploads";

export type { UploadMeta };

/** What an input slot holds in the UI before the project exists. */
export type InputPick = { kind: "upload"; meta: UploadMeta } | { kind: "fixture"; fixture: FixtureRef };

export const pickBody = (p: InputPick) => (p.kind === "upload" ? { upload: p.meta.id } : { fixture: p.fixture.id });
export const pickThumb = (p: InputPick) => (p.kind === "upload" ? `/api/uploads/${p.meta.thumb}` : `/api/fixtures/${p.fixture.url.replace(/^fixtures\//, "")}`);
export const pickLabel = (p: InputPick) => (p.kind === "upload" ? p.meta.original_name : p.fixture.label);
export const pickSize = (p: InputPick) => (p.kind === "upload" ? { w: p.meta.width, h: p.meta.height } : { w: p.fixture.width, h: p.fixture.height });
export const pickIsVideo = (p: InputPick) => (p.kind === "upload" ? p.meta.kind === "video" : /\.(mp4|mov|webm)$/i.test(p.fixture.url));

/**
 * Fast client-side rejection with the server's wording (size + declared type). The server still sniffs the
 * bytes; an extension or browser Content-Type is never trusted there.
 */
export function precheck(file: File, def: InputDef): string | null {
  const size = checkSize(file.size, def);
  if (size) return size.message;
  const ext = `.${file.name.split(".").pop()?.toLowerCase() ?? ""}`;
  const known = Object.values(MEDIA_TYPES).find((t) => t.mime === file.type || t.exts.includes(ext));
  if (known && !def.accept.includes(known.id as MediaType["id"])) return `${known.label} isn't accepted here. Use ${acceptLabel(def.accept)}.`;
  return null;
}

export class UploadHandle {
  constructor(
    public promise: Promise<UploadMeta>,
    public abort: () => void,
  ) {}
}

/** Stream a file to /api/uploads with progress (XHR: fetch has no upload progress). */
export function uploadFile(file: File, workflow: Workflow, input: string, onProgress: (fraction: number) => void): UploadHandle {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadMeta>((resolve, reject) => {
    xhr.open("POST", `/api/uploads?workflow=${encodeURIComponent(workflow)}&input=${encodeURIComponent(input)}`);
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: { upload?: UploadMeta; error?: { message?: string } } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && body.upload) resolve(body.upload);
      else reject(new Error(body.error?.message ?? `Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error("Upload failed: the connection dropped. Try again."));
    xhr.onabort = () => reject(new Error("Upload cancelled."));
    xhr.send(file);
  });
  return new UploadHandle(promise, () => xhr.abort());
}

/** First file in a paste / drop, if any. */
export function fileFrom(data: DataTransfer | null): File | null {
  if (!data) return null;
  if (data.files?.length) return data.files[0]!;
  for (const it of Array.from(data.items ?? [])) {
    if (it.kind === "file") {
      const f = it.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

/** An SVG file (Figma frame export): routed to the Figma import instead of the image upload. */
export const isSvgFile = (f: File) => f.type === "image/svg+xml" || /\.svg$/i.test(f.name);

/** Upload + import a Figma frame SVG as a new design project (POST /api/projects/import). Returns the project id. */
export async function importFigmaSvg(file: File, name?: string): Promise<{ id: string; warnings: string[] }> {
  const q = new URLSearchParams({ kind: "figma_svg", name: (name?.trim() || file.name.replace(/\.svg$/i, "")).slice(0, 120) });
  const res = await fetch(`/api/projects/import?${q}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
    body: file,
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; warnings?: string[]; error?: { message?: string } };
  if (!res.ok || !body.id) throw new Error(body.error?.message ?? `Import failed (${res.status}).`);
  return { id: body.id, warnings: body.warnings ?? [] };
}

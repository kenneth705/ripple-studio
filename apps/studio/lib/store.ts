/**
 * File-backed manifest store (contracts §8): data/projects/<id>/manifest.json, atomic writes.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "@ripple/core";
import { clearApproval, Manifest } from "@ripple/core/schema";
import { isSafeId } from "./media-types";
import { PROJECTS_DIR, projectDir } from "./paths";

export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function loadManifest(id: string): Promise<Manifest | null> {
  if (!isSafeId(id)) return null; // never resolve a path from an unsafe id
  try {
    const raw = await fs.readFile(path.join(projectDir(id), "manifest.json"), "utf8");
    return Manifest.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Fingerprint of a design doc: an approval made on one design goes stale when the design changes. */
export function designHash(design: unknown): string {
  let json: string;
  try {
    json = canonicalJson(design ?? null);
  } catch {
    json = JSON.stringify(design ?? null);
  }
  return sha256Hex(json);
}

export async function saveManifest(m: Manifest): Promise<Manifest> {
  let parsed = Manifest.parse(m);
  // Any design edit (editor ops, prompt edits, per-size edits…) after approval makes the approval stale.
  const approved = parsed.approval?.design_hash;
  if (approved && designHash(parsed.design) !== approved) parsed = clearApproval(parsed, "design edited after approval");
  await writeFileAtomic(path.join(projectDir(parsed.id), "manifest.json"), JSON.stringify(parsed, null, 2));
  return parsed;
}

export async function listManifests(): Promise<Manifest[]> {
  let names: string[] = [];
  try {
    names = await fs.readdir(PROJECTS_DIR);
  } catch {
    return [];
  }
  const out: Manifest[] = [];
  for (const n of names) {
    try {
      const m = await loadManifest(n);
      if (m) out.push(m);
    } catch {
      // skip unreadable / invalid manifests rather than failing the whole list
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

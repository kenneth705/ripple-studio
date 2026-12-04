/**
 * B-roll source for the creator-with-broll format: the rendered footage of another project of the same ad
 * (`params.broll_source.project_id`, a localized-broll project). Reads that project's manifest from disk and lists
 * the shots its composition actually binds, with a short description the script writer can match lines to.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { projectDir } from "@ripple/core/node";
import { Manifest, type Asset } from "@ripple/core/schema";

export interface BrollShot {
  /** The B-roll project's scene id (e.g. "shot-3"): what the storyboard's `cutaway` names. */
  id: string;
  /** Asset id of the clip in the B-roll project. */
  asset_id: string;
  /** Absolute path of the clip file. */
  file: string;
  duration_s?: number;
  width?: number;
  height?: number;
  /** One line for the script writer: shot type + what happens. */
  description: string;
  /** On-screen caption of the shot in the B-roll cut, if any. */
  caption?: string;
}

export interface BrollSource {
  project_id: string;
  name: string;
  shots: BrollShot[];
  /** What the B-roll is about (its ad understanding), for the script writer. */
  summary?: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const exists = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);

/** Shots of a B-roll project that have a usable video clip (bound in its composition, else its newest fitted / raw clip). */
export async function loadBrollSource(projectId: string, dataDir?: string): Promise<BrollSource | undefined> {
  const dir = projectDir(projectId, dataDir);
  let m: Manifest;
  try {
    m = Manifest.parse(JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8")));
  } catch {
    return undefined;
  }
  const byId = new Map(m.assets.map((a) => [a.id, a]));
  const ok = (a: Asset | undefined): a is Asset => !!a && a.kind === "video" && a.status === "succeeded" && !a.invalidated && !!a.local_path;
  const shots: BrollShot[] = [];
  for (const sc of [...m.scenes].sort((a, b) => a.index - b.index)) {
    const bound = byId.get(m.composition.bindings?.[`scene_${sc.index + 1}_media`] ?? "");
    const pick = ok(bound) && bound.scene_id === sc.id
      ? bound
      : ["broll_clip_fit", "broll_clip"].map((role) => [...m.assets].reverse().find((a) => a.role === role && a.scene_id === sc.id && a.status !== "superseded" && ok(a))).find(Boolean);
    if (!pick?.local_path) continue;
    const file = path.join(dir, pick.local_path);
    if (!(await exists(file))) continue;
    const p = sc.params as { shot_type?: string; motion_prompt?: string; image_prompt?: string; caption?: string };
    const what = p.motion_prompt || p.image_prompt || sc.description || "";
    shots.push({
      id: sc.id, asset_id: pick.id, file, duration_s: pick.media?.duration_s, width: pick.media?.width, height: pick.media?.height,
      description: clip([p.shot_type, what].filter(Boolean).join(": "), 240),
      caption: p.caption || undefined,
    });
  }
  const u = (m.params as { ad_understanding?: { message?: string; broll_direction?: string } }).ad_understanding;
  const summary = [u?.message, u?.broll_direction].filter(Boolean).join(" ");
  return { project_id: m.id, name: m.name, shots, summary: summary ? clip(summary, 700) : undefined };
}

export async function sha256File(file: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

/**
 * Reference-video analysis, local half: ffprobe + scene-cut detection -> per-shot time ranges, keyframes per shot.
 *
 * Cuts come from two detectors, merged:
 *  - ffmpeg `scdet` (hard cuts; its `lavfi.scd.time` metadata is parsed by parseScdet),
 *  - a frame-difference spike detector on 64x36 grey frames at 10 fps (catches cuts scdet's global threshold misses
 *    on dark / low-contrast footage, and short dips): a frame is a cut when its difference to the previous frame is
 *    >= SPIKE_MIN and >= SPIKE_RATIO x the median difference around it (so camera moves and orbits, which change
 *    every frame, are not cuts).
 * Shots shorter than MIN_SHOT_S are merged into a neighbour; at most MAX_SHOTS shots are kept (shortest merged).
 *
 * Everything here is deterministic and cached by the reference's sha256 + DETECT_VERSION under
 * data/cache/reference-structure/, so the same upload is analysed once across projects.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { cacheDir } from "@ripple/core/node";

export const DETECT_VERSION = "v2";
export const MIN_SHOT_S = 0.8;
export const MAX_SHOTS = 24;
const DIFF_FPS = 10;
const DIFF_W = 64;
const DIFF_H = 36;
const SPIKE_MIN = 10;
const SPIKE_RATIO = 3;
const SCDET_THRESHOLD = 10;
/** Cuts closer than this are one cut (the two detectors disagree by a frame or two). */
const MERGE_S = 0.5;

export interface DetectedShot {
  index: number;
  start_s: number;
  end_s: number;
  duration_s: number;
}
export interface Keyframe {
  shot_index: number;
  t_s: number;
  /** Absolute path of the JPEG (in the cache dir). */
  file: string;
  sha256: string;
}
export interface ProbeInfo {
  duration_s: number;
  width: number;
  height: number;
  fps: number;
  has_audio: boolean;
}
export interface DetectedReference {
  version: string;
  sha256: string;
  probe: ProbeInfo;
  cuts_s: number[];
  shots: DetectedShot[];
  keyframes: Keyframe[];
}

const round = (s: number, p = 3) => Number(s.toFixed(p));

function run(cmd: string, args: string[], opts: { binary?: boolean } = {}): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-20000)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve({ stdout: Buffer.concat(out), stderr: err }) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-600)}`))));
    void opts;
  });
}

/** ffprobe JSON -> ProbeInfo (pure; tested). */
export function parseProbe(json: unknown): ProbeInfo {
  const j = json as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string; duration?: string }[] };
  const v = j.streams?.find((s) => s.codec_type === "video");
  if (!v) throw new Error("reference has no video stream");
  const rate = (r?: string) => {
    const [a, b] = (r ?? "0/1").split("/").map(Number);
    return b ? a! / b : 0;
  };
  const duration = Number(j.format?.duration ?? v.duration);
  if (!(duration > 0)) throw new Error("reference has no duration");
  return { duration_s: round(duration), width: v.width ?? 0, height: v.height ?? 0, fps: round(rate(v.avg_frame_rate) || rate(v.r_frame_rate), 3), has_audio: !!j.streams?.some((s) => s.codec_type === "audio") };
}

/** `metadata=print` output of scdet -> cut times (pure; tested). */
export function parseScdet(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/lavfi\.scd\.time=([\d.]+)/g)) out.push(Number(m[1]));
  return out.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/** Mean absolute difference per frame to the previous frame (index 0 = 0). */
export function frameDiffs(raw: Buffer, w = DIFF_W, h = DIFF_H): number[] {
  const size = w * h;
  const n = Math.floor(raw.length / size);
  const d = [0];
  for (let i = 1; i < n; i++) {
    let s = 0;
    const a = i * size;
    const b = (i - 1) * size;
    for (let k = 0; k < size; k++) s += Math.abs(raw[a + k]! - raw[b + k]!);
    d.push(s / size);
  }
  return d;
}

/** Spike detector over per-frame differences (pure; tested). Returns cut times in seconds. */
export function spikeCuts(diffs: number[], fps = DIFF_FPS, opts: { min?: number; ratio?: number; window?: number } = {}): number[] {
  const min = opts.min ?? SPIKE_MIN;
  const ratio = opts.ratio ?? SPIKE_RATIO;
  const win = opts.window ?? fps;
  const cuts: number[] = [];
  for (let i = 1; i < diffs.length; i++) {
    const d = diffs[i]!;
    if (d < min) continue;
    const around: number[] = [];
    for (let j = i - win; j <= i + win; j++) if (j > 0 && j < diffs.length && Math.abs(j - i) > 1) around.push(diffs[j]!);
    if (d >= ratio * median(around)) cuts.push(round(i / fps));
  }
  return cuts;
}

/** Union of cut lists, cuts within MERGE_S collapsed to the first; cuts near the ends dropped (pure; tested). */
export function mergeCuts(lists: number[][], duration: number, mergeS = MERGE_S): number[] {
  const all = lists.flat().filter((t) => t > MIN_SHOT_S / 2 && t < duration - MIN_SHOT_S / 2).sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of all) if (!out.length || t - out.at(-1)! > mergeS) out.push(round(t));
  return out;
}

/**
 * Cuts -> shots covering [0, duration] exactly. Shots shorter than minShot are merged into the shorter neighbour;
 * then, while there are more than maxShots, the shortest shot is merged the same way (pure; tested).
 */
export function shotsFromCuts(cuts: number[], duration: number, minShot = MIN_SHOT_S, maxShots = MAX_SHOTS): DetectedShot[] {
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < duration), duration];
  let spans = bounds.slice(1).map((e, i) => ({ start: bounds[i]!, end: e }));
  const mergeAt = (i: number) => {
    if (spans.length < 2) return;
    const prev = spans[i - 1];
    const next = spans[i + 1];
    const intoPrev = prev && (!next || prev.end - prev.start <= next.end - next.start);
    if (intoPrev) spans = [...spans.slice(0, i - 1), { start: prev.start, end: spans[i]!.end }, ...spans.slice(i + 1)];
    else spans = [...spans.slice(0, i), { start: spans[i]!.start, end: next!.end }, ...spans.slice(i + 2)];
  };
  for (;;) {
    const i = spans.findIndex((s) => s.end - s.start < minShot);
    if (i < 0 || spans.length < 2) break;
    mergeAt(i);
  }
  while (spans.length > maxShots) {
    let k = 0;
    spans.forEach((s, i) => (s.end - s.start < spans[k]!.end - spans[k]!.start ? (k = i) : 0));
    mergeAt(k);
  }
  return spans.map((s, i) => ({ index: i + 1, start_s: round(s.start), end_s: round(s.end), duration_s: round(s.end - s.start) }));
}

/** Keyframe sample times per shot: 3 (15/50/85 %) for up to 12 shots, 2 for up to 18, else 1 (pure; tested). */
export function keyframeTimes(shots: DetectedShot[]): { shot_index: number; t_s: number }[] {
  const per = shots.length <= 12 ? [0.15, 0.5, 0.85] : shots.length <= 18 ? [0.3, 0.7] : [0.5];
  return shots.flatMap((s) => (s.duration_s < 1.5 ? [0.5] : per).map((f) => ({ shot_index: s.index, t_s: round(s.start_s + f * s.duration_s, 2) })));
}

export async function sha256File(file: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

export async function probeVideo(file: string): Promise<ProbeInfo> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate,duration", "-of", "json", file]);
  return parseProbe(JSON.parse(stdout.toString()));
}

async function detectCuts(file: string, duration: number): Promise<number[]> {
  const sc = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-an", "-vf", `scale=320:-2,scdet=threshold=${SCDET_THRESHOLD}:sc_pass=1,metadata=print:file=-`, "-f", "null", "-"]);
  const raw = await run("ffmpeg", ["-v", "error", "-i", file, "-an", "-vf", `fps=${DIFF_FPS},scale=${DIFF_W}:${DIFF_H},format=gray`, "-f", "rawvideo", "-"]);
  return mergeCuts([parseScdet(sc.stdout.toString()), spikeCuts(frameDiffs(raw.stdout))], duration);
}

async function extractFrame(file: string, t: number, out: string, width: number): Promise<void> {
  await run("ffmpeg", ["-v", "error", "-y", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `scale=${width}:-2`, "-q:v", "3", out]);
}

export function referenceCacheDir(sha256: string, dataDir?: string): string {
  return path.join(cacheDir(dataDir), "reference-structure", `${sha256}-${DETECT_VERSION}`);
}

/**
 * Detect shots + extract keyframes for a reference video, cached by sha256. Keyframes are 1024 px wide JPEGs (small burned-in text stays legible)
 * (vision input); `largeFrame` gives a 1280 px still of a shot's midpoint (image-edit input), also cached.
 */
export async function detectReference(file: string, opts: { dataDir?: string; sha256?: string } = {}): Promise<DetectedReference> {
  const sha256 = opts.sha256 ?? (await sha256File(file));
  const dir = referenceCacheDir(sha256, opts.dataDir);
  const index = path.join(dir, "detect.json");
  try {
    const hit = JSON.parse(await fs.readFile(index, "utf8")) as DetectedReference;
    if (hit.version === DETECT_VERSION && (await Promise.all(hit.keyframes.map((k) => fs.access(k.file).then(() => true, () => false)))).every(Boolean)) return hit;
  } catch {
    /* miss */
  }
  await fs.mkdir(dir, { recursive: true });
  const probe = await probeVideo(file);
  const cuts = await detectCuts(file, probe.duration_s);
  const shots = shotsFromCuts(cuts, probe.duration_s);
  const keyframes: Keyframe[] = [];
  for (const k of keyframeTimes(shots)) {
    const out = path.join(dir, `kf-${String(k.shot_index).padStart(2, "0")}-${k.t_s.toFixed(2)}.jpg`);
    await extractFrame(file, k.t_s, out, 1024);
    keyframes.push({ ...k, file: out, sha256: await sha256File(out) });
  }
  const res: DetectedReference = { version: DETECT_VERSION, sha256, probe, cuts_s: cuts, shots, keyframes };
  await fs.writeFile(index + ".tmp", JSON.stringify(res, null, 2));
  await fs.rename(index + ".tmp", index);
  return res;
}

/** 1280 px still of a shot's midpoint (cached next to the keyframes). */
export async function largeFrame(file: string, sha256: string, shot: DetectedShot, dataDir?: string): Promise<string> {
  const t = round(shot.start_s + shot.duration_s / 2, 2);
  const out = path.join(referenceCacheDir(sha256, dataDir), `mid-${String(shot.index).padStart(2, "0")}-${t.toFixed(2)}.jpg`);
  if (!(await fs.access(out).then(() => true, () => false))) {
    await fs.mkdir(path.dirname(out), { recursive: true });
    await extractFrame(file, t, out, 1280);
  }
  return out;
}

/** Trim [start, start+duration) of the reference to a muted H.264 clip (reused, market-neutral shots). */
export async function trimSegment(file: string, start: number, duration: number, out: string): Promise<void> {
  await fs.mkdir(path.dirname(out), { recursive: true });
  await run("ffmpeg", [
    "-v", "error", "-y", "-ss", String(start), "-i", file, "-t", String(duration), "-an",
    "-vf", "scale='min(1920,iw)':-2,fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-movflags", "+faststart", out,
  ]);
}

/**
 * Fit a generated clip to a slot: longer clips are left alone (the template's clip duration trims them); shorter
 * ones are slowed down (setpts) by up to maxStretch, and any remainder holds the last frame.
 */
export async function stretchToDuration(src: string, out: string, srcDur: number, target: number, maxStretch = 2): Promise<{ factor: number }> {
  const factor = Math.min(maxStretch, target / srcDur);
  const hold = Math.max(0, target - srcDur * factor);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const vf = [`setpts=${factor.toFixed(4)}*PTS`, "fps=30", hold > 0.01 ? `tpad=stop_mode=clone:stop_duration=${(hold + 0.1).toFixed(3)}` : "", "format=yuv420p"].filter(Boolean).join(",");
  await run("ffmpeg", ["-v", "error", "-y", "-i", src, "-an", "-vf", vf, "-t", String(target), "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-movflags", "+faststart", out]);
  return { factor };
}

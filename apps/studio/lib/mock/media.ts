/**
 * Mock media: derives placeholder images / clips / audio / renders from fixtures/reference-ads
 * with ffmpeg so the studio has real, playable media before the fal pipelines land.
 * Requires ffmpeg on PATH.
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { FIXTURES_DIR } from "../paths";

export const REF_DIR = path.join(FIXTURES_DIR, "reference-ads");

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { timeout: 120_000 }, (err, _o, stderr) =>
      err ? reject(new Error(`ffmpeg failed: ${stderr || err.message}`)) : resolve(),
    );
  });
}

export type Source =
  | { type: "frame"; file: string; at: number; filter?: string }
  | { type: "clip"; file: string; at: number; dur: number; filter?: string }
  | { type: "still"; file: string; filter?: string }
  | { type: "kenburns"; file: string; dur: number; zoom: number; fx: number; fy: number; filter?: string }
  | { type: "tone"; freq: number; dur: number }
  | { type: "text" };

export function extFor(src: Source): string {
  switch (src.type) {
    case "frame":
    case "still":
      return "jpg";
    case "clip":
    case "kenburns":
      return "mp4";
    case "tone":
      return "m4a";
    case "text":
      return "json";
  }
}

const vf = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(",");
const H264 = ["-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];

/** Produce `out` from `src`. Returns media metadata. */
export async function produce(src: Source, out: string): Promise<{ width?: number; height?: number; duration_s?: number; content_type: string }> {
  await fs.mkdir(path.dirname(out), { recursive: true });
  const file = "file" in src ? path.join(REF_DIR, src.file) : "";
  try {
    switch (src.type) {
      case "frame":
        await ffmpeg(["-ss", String(src.at), "-i", file, "-frames:v", "1", "-vf", vf("scale=640:-2", src.filter), "-q:v", "3", out]);
        return { content_type: "image/jpeg" };
      case "still":
        await ffmpeg(["-i", file, "-frames:v", "1", "-vf", vf(src.filter, "scale='min(640,iw)':-2"), "-q:v", "3", out]);
        return { content_type: "image/jpeg" };
      case "clip":
        await ffmpeg(["-ss", String(src.at), "-t", String(src.dur), "-i", file, "-vf", vf("scale=480:-2", src.filter), ...H264, out]);
        return { duration_s: src.dur, content_type: "video/mp4" };
      case "kenburns": {
        const frames = Math.round(src.dur * 30);
        const step = ((src.zoom - 1) / frames).toFixed(5);
        await ffmpeg([
          "-loop", "1", "-i", file, "-t", String(src.dur),
          "-vf", vf(src.filter, "scale=960:-2", `zoompan=z='min(zoom+${step},${src.zoom})':x='(iw-iw/zoom)*${src.fx}':y='(ih-ih/zoom)*${src.fy}':d=${frames}:s=480x600:fps=30`),
          ...H264, out,
        ]);
        return { duration_s: src.dur, content_type: "video/mp4" };
      }
      case "tone":
        await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=${src.freq}:duration=${src.dur}`, "-af", "volume=0.15,afade=t=in:d=0.5,afade=t=out:st=" + (src.dur - 0.8) + ":d=0.8", "-c:a", "aac", "-b:a", "96k", out]);
        return { duration_s: src.dur, content_type: "audio/mp4" };
      case "text":
        return { content_type: "application/json" };
    }
  } finally {
    // errors propagate: the asset is marked failed with the ffmpeg message
  }
}

export type RenderSource =
  | { type: "video"; file: string; at: number; dur: number; filter?: string }
  | { type: "image"; file: string; dur: number; zoom: number; fx: number; fy: number; filter?: string };

/** Mock "Hyperframes render": crop/scale a fixture into the target canvas (half resolution). */
export async function renderPlaceholder(src: RenderSource, width: number, height: number, out: string, thumb: string): Promise<{ duration: number }> {
  await fs.mkdir(path.dirname(out), { recursive: true });
  const w = Math.round(width / 2 / 2) * 2;
  const h = Math.round(height / 2 / 2) * 2;
  const file = path.join(REF_DIR, src.file);
  const cover = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
  if (src.type === "video") {
    await ffmpeg(["-ss", String(src.at), "-t", String(src.dur), "-i", file, "-vf", vf(cover, src.filter, "fps=30"), ...H264, out]);
  } else {
    const frames = Math.round(src.dur * 30);
    const step = ((src.zoom - 1) / frames).toFixed(5);
    await ffmpeg([
      "-loop", "1", "-i", file, "-t", String(src.dur),
      "-vf", vf(`scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2}`, src.filter, `zoompan=z='min(zoom+${step},${src.zoom})':x='(iw-iw/zoom)*${src.fx}':y='(ih-ih/zoom)*${src.fy}':d=${frames}:s=${w}x${h}:fps=30`),
      ...H264, out,
    ]);
  }
  await ffmpeg(["-ss", "1", "-i", out, "-frames:v", "1", "-q:v", "4", thumb]);
  return { duration: src.dur };
}

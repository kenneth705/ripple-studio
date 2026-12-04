/** Local media helpers (ffprobe / ffmpeg). Injectable through FalContext.probe so tests never spawn processes. */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface MediaInfo {
  duration_s?: number;
  width?: number;
  height?: number;
  has_audio?: boolean;
}
export type ProbeFn = (absPath: string) => Promise<MediaInfo>;

export function runTool(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let p;
    try {
      p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: 127, stdout, stderr: String(e) });
      return;
    }
    p.stdout.on("data", (b) => (stdout += b));
    p.stderr.on("data", (b) => (stderr += b));
    p.on("error", (e) => resolve({ code: 127, stdout, stderr: String(e) }));
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** ffprobe a file. Never throws: returns {} when ffprobe is missing or the file is not media. */
export const probeMedia: ProbeFn = async (file) => {
  const r = await runTool(process.env.HYPERFRAMES_FFPROBE_PATH ?? "ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", file]);
  if (r.code !== 0) return {};
  try {
    const j = JSON.parse(r.stdout) as { streams?: { codec_type: string; width?: number; height?: number }[]; format?: { duration?: string } };
    const v = j.streams?.find((s) => s.codec_type === "video");
    const d = Number(j.format?.duration);
    return { duration_s: Number.isFinite(d) && d > 0 ? d : undefined, width: v?.width, height: v?.height, has_audio: !!j.streams?.some((s) => s.codec_type === "audio") };
  } catch {
    return {};
  }
};

/**
 * Re-encode a video to exactly `targetS` seconds, holding the last frame (and padding silence if it has audio)
 * when the source is shorter. Used when a generated clip is shorter than its template slot.
 */
export async function padVideoToDuration(src: string, dest: string, targetS: number, o: { audio?: boolean } = {}): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const args = ["-y", "-v", "error", "-i", src, "-vf", `tpad=stop_mode=clone:stop_duration=${targetS.toFixed(3)},fps=30`];
  if (o.audio) args.push("-af", "apad", "-c:a", "aac", "-b:a", "192k");
  else args.push("-an");
  args.push("-t", targetS.toFixed(3), "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", dest);
  const r = await runTool(process.env.HYPERFRAMES_FFMPEG_PATH ?? "ffmpeg", args);
  if (r.code !== 0) throw new Error(`ffmpeg pad failed: ${r.stderr.slice(-300)}`);
}

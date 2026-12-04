/** Local media helpers (ffprobe / ffmpeg), injectable so tests never spawn processes. */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface MediaProbe {
  duration_s?: number;
  has_audio?: boolean;
  width?: number;
  height?: number;
}
export interface MediaTools {
  probe(file: string): Promise<MediaProbe>;
  /** Re-encode `src` to exactly `targetS` seconds: optionally speed up by `speed` (audio pitch kept), then hold the last frame and pad silence. */
  padToDuration(src: string, dest: string, targetS: number, speed?: number): Promise<void>;
  /**
   * B-roll cutaway with the creator's voice: `video` (its own audio dropped) slowed by `stretch` (>= 1, for a shot
   * shorter than the slot) and held on its last frame, `audio` sped up by `speed` (pitch kept) and padded with
   * silence; both exactly `targetS` seconds.
   */
  muxCutaway(video: string, audio: string, dest: string, targetS: number, o?: { stretch?: number; speed?: number }): Promise<void>;
}

function run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (b) => (stdout += b));
    p.stderr.on("data", (b) => (stderr += b));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export const ffmpegTools: MediaTools = {
  async probe(file) {
    const r = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", file]);
    if (r.code !== 0) return {};
    const j = JSON.parse(r.stdout) as { streams?: { codec_type: string; width?: number; height?: number }[]; format?: { duration?: string } };
    const v = j.streams?.find((s) => s.codec_type === "video");
    const d = Number(j.format?.duration);
    return { duration_s: Number.isFinite(d) ? d : undefined, has_audio: !!j.streams?.some((s) => s.codec_type === "audio"), width: v?.width, height: v?.height };
  },
  async padToDuration(src, dest, targetS, speed = 1) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const sp = speed > 1 ? `setpts=PTS/${speed.toFixed(3)},` : "";
    const at = speed > 1 ? `atempo=${speed.toFixed(3)},` : "";
    const r = await run("ffmpeg", [
      "-y", "-v", "error", "-i", src,
      "-vf", `${sp}tpad=stop_mode=clone:stop_duration=${targetS.toFixed(3)},fps=30`,
      "-af", `${at}apad`,
      "-t", targetS.toFixed(3),
      "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
      dest,
    ]);
    if (r.code !== 0) throw new Error(`ffmpeg pad failed: ${r.stderr.slice(-300)}`);
  },
  async muxCutaway(video, audio, dest, targetS, o = {}) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const stretch = o.stretch && o.stretch > 1 ? `setpts=${o.stretch.toFixed(3)}*PTS,` : "";
    const at = o.speed && o.speed > 1 ? `atempo=${o.speed.toFixed(3)},` : "";
    const r = await run("ffmpeg", [
      "-y", "-v", "error", "-i", video, "-i", audio,
      "-filter_complex", `[0:v]${stretch}tpad=stop_mode=clone:stop_duration=${targetS.toFixed(3)},fps=30,format=yuv420p[v];[1:a]${at}apad[a]`,
      "-map", "[v]", "-map", "[a]",
      "-t", targetS.toFixed(3),
      "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-movflags", "+faststart",
      dest,
    ]);
    if (r.code !== 0) throw new Error(`ffmpeg cutaway mux failed: ${r.stderr.slice(-300)}`);
  },
};

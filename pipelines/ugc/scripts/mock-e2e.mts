/**
 * Mock end-to-end (no fal spend): clone a UGC project + its B-roll source into a temp data dir, run
 * analyze → generate → compose → render with a fake fal transport that returns real local media, real ffmpeg and
 * the local Hyperframes render. Usage: npx tsx pipelines/ugc/scripts/mock-e2e.mts <data> <ugc-id> <presenter.mp4> <out-dir>
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPipeline, type FalTransport } from "@ripple/core/node";
import { Manifest } from "@ripple/core/schema";
import { createUgcDefinition } from "../src/pipeline";

const [src, id, presenterClip, out] = process.argv.slice(2) as [string, string, string, string];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ugc-mock-e2e-"));
const data = path.join(tmp, "data");
fs.mkdirSync(path.join(data, "projects"), { recursive: true });
const m0 = Manifest.parse(JSON.parse(fs.readFileSync(path.join(src, "projects", id, "manifest.json"), "utf8")));
const brollId = (m0.params as { broll_source?: { project_id: string } }).broll_source?.project_id;
for (const p of [id, brollId].filter(Boolean) as string[]) execFileSync("cp", ["-c", "-R", path.join(src, "projects", p), path.join(data, "projects", p)]);

const media = path.join(tmp, "media");
fs.mkdirSync(media);
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=2.9", "-c:a", "libmp3lame", path.join(media, "voice.mp3")]);
const files: Record<string, string> = { "voice.mp3": path.join(media, "voice.mp3"), "clip.mp4": presenterClip };
const SB = {
  title: "Instant frames", headline: "4K frames in under a second",
  beats: [
    { presenter: "a", side: "none", line: "Still waiting minutes for one generated frame?", caption: "Still waiting minutes?", shot: "raised eyebrow", claim_ids: [], cutaway: null },
    { presenter: "a", side: "none", line: "Watch this frame snap from blur to sharp.", caption: "Blur to sharp", shot: "voice over", claim_ids: [], cutaway: "shot-3" },
    { presenter: "a", side: "none", line: "One API for image, video and audio models.", caption: "One API", shot: "warm nod", claim_ids: [], cutaway: null },
    { presenter: "a", side: "none", line: "Pay per output, scale to zero. Start building.", caption: "Start building", shot: "voice over", claim_ids: [], cutaway: "shot-4" },
  ],
};
let n = 0;
const transport: FalTransport = {
  async subscribe(endpoint) {
    n++;
    if (endpoint === "openrouter/router") return { data: { output: JSON.stringify(SB) }, requestId: `r${n}` };
    if (endpoint.startsWith("elevenlabs/tts")) return { data: { audio: { url: `https://mock.local/voice.mp3?${n}`, content_type: "audio/mpeg" } }, requestId: `r${n}` };
    if (endpoint.includes("speech-to-text")) return { data: { words: SB.beats[0]!.line.split(" ").map((w, i) => ({ text: w, start: 0.1 + i * 0.35, end: 0.4 + i * 0.35, type: "word" })) }, requestId: `r${n}` };
    if (endpoint.startsWith("heygen/")) return { data: { video: { url: `https://mock.local/clip.mp4?${n}`, content_type: "video/mp4" } }, requestId: `r${n}` };
    throw new Error(`unexpected endpoint ${endpoint}`);
  },
  async upload() {
    return "https://mock.local/creator.png";
  },
};
const fakeFetch = (async (url: string) => {
  const name = new URL(url).pathname.slice(1);
  return new Response(fs.readFileSync(files[name]!), { headers: { "content-type": name.endsWith(".mp3") ? "audio/mpeg" : "video/mp4" } });
}) as unknown as typeof fetch;

const def = createUgcDefinition({ transport, fetch: fakeFetch, dataDir: data, backend: "local", quality: "draft" });
let m = m0;
for (const stage of ["analyze", "generate", "compose", "render"] as const) {
  m = await runPipeline(def, m, { stage, aspects: ["9:16"], dataDir: data, onEvent: (e: { message?: string }) => e.message && console.log(`[${stage}] ${e.message}`) } as never);
}
const r = m.renders.filter((x) => x.status === "succeeded").at(-1)!;
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(data, "projects", id, r.local_path!), path.join(out, "mock-render-9x16.mp4"));
console.log(JSON.stringify({ render: path.join(out, "mock-render-9x16.mp4"), vars: { format: m.composition.variables.format, scene_kinds: m.composition.variables.scene_kinds, disclosure: m.composition.variables.disclosure }, tmp }));

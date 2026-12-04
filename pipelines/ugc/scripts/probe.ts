/** Scratch probe for the endpoint bake-off: `tsx scripts/probe.ts <step> [args]`. Uses core generate (cache-aware), data dir from RIPPLE_DATA_DIR. */
import { generate, createProject, type FalContext } from "@ripple/core/node";
import fs from "node:fs";
import models from "../src/models.json" with { type: "json" };

const [step, ...rest] = process.argv.slice(2);
const dataDir = process.env.RIPPLE_DATA_DIR!;
const pid = "probe";
const ctx: FalContext = { projectId: pid, dataDir, onProgress: (m) => process.stderr.write(`  . ${m.slice(0, 120)}\n`) };
const out = (a: unknown) => console.log(JSON.stringify(a, null, 1));

async function ensureProject() {
  const f = `${dataDir}/projects/${pid}`;
  fs.mkdirSync(f, { recursive: true });
}
await ensureProject();
void createProject;

const t = models.tasks;
const asArr = (s?: string) => (s ? s.split(",") : []);

if (step === "tts") {
  const [voice, text] = rest;
  const a = await generate({ endpoint_id: t.tts, input: { text, voice, timestamps: false, seed: 7 }, role: "voiceover", kind: "audio", scene_id: voice }, ctx);
  out({ url: a.output_url, local: a.local_path, media: a.media, ms: a.latency_ms });
} else if (step === "stt") {
  const a = await generate({ endpoint_id: models.speech_to_text, input: { audio_url: rest[0], diarize: false, tag_audio_events: false, language_code: "eng" }, role: "transcript", kind: "text" }, ctx);
  out({ ms: a.latency_ms, output: a.output });
} else if (step === "img") {
  const a = await generate({ endpoint_id: t.image_gen, input: { prompt: rest[0], aspect_ratio: "9:16", resolution: "1K", seed: 11, output_format: "png" }, role: "presenter_image", kind: "image", scene_id: "a" }, ctx);
  out({ url: a.output_url, local: a.local_path, media: a.media, ms: a.latency_ms });
} else if (step === "edit") {
  const a = await generate({ endpoint_id: models.tasks.image_edit, input: { prompt: rest[1], image_urls: [rest[0]], aspect_ratio: "9:16", resolution: "1K", seed: 11 }, role: "presenter_image", kind: "image", scene_id: "b" }, ctx);
  out({ url: a.output_url, local: a.local_path, media: a.media, ms: a.latency_ms });
} else if (step === "head") {
  const [endpoint, image, audio, motion] = rest;
  const input: Record<string, unknown> = { image_url: image, audio_url: audio };
  if (endpoint!.startsWith("heygen")) {
    input.resolution = "1080p";
    if (motion) input.motion_prompt = motion;
  } else if (motion) input.prompt = motion;
  const a = await generate({ endpoint_id: endpoint, input, role: "presenter_clip", kind: "video", scene_id: endpoint!.replace(/[^a-z0-9]/gi, "") }, ctx);
  out({ endpoint, url: a.output_url, local: a.local_path, media: a.media, ms: a.latency_ms });
}
void asArr;

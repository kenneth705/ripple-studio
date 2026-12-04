import { fileURLToPath } from "node:url";
/** Test doubles: a scripted fal transport, a fake fetch and fake ffmpeg tools. No network, no processes. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FalTransport } from "@ripple/core/node";
import type { Manifest } from "@ripple/core/schema";
import type { MediaTools } from "../src/media";
import { DEMO_BRIEF } from "../src/demo";
import { Storyboard } from "../src/storyboard";

export const SKIT: Storyboard = {
  title: "Working in 2015 vs. Working in 2026",
  headline: "Working in 2015 vs. Working in 2026",
  beats: [
    { presenter: "a", side: "2015", line: "Day one. Waiting on a laptop and a login.", caption: "Waiting on a laptop and a login", shot: "weary deadpan, slow shrug", claim_ids: [] },
    { presenter: "b", side: "2026", line: "Payroll, devices and app access: one workflow.", caption: "One workflow for the whole setup", shot: "calm, relaxed smile", claim_ids: ["c2"] },
    { presenter: "a", side: "2015", line: "Then someone changes an address. In four systems.", caption: "Change an address in four systems", shot: "pained, rubs forehead", claim_ids: [] },
    { presenter: "b", side: "2026", line: "Now I change it once.", caption: "Change it once", shot: "casual nod", claim_ids: ["c3"] },
  ],
};

export interface Calls {
  by: Record<string, number>;
  inputs: { endpoint: string; input: Record<string, unknown> }[];
}

export function fakeTransport(storyboard: Storyboard = SKIT): { transport: FalTransport; calls: Calls } {
  const calls: Calls = { by: {}, inputs: [] };
  let n = 0;
  const transport: FalTransport = {
    async subscribe(endpoint, { input }) {
      calls.by[endpoint] = (calls.by[endpoint] ?? 0) + 1;
      calls.inputs.push({ endpoint, input });
      n++;
      const url = (ext: string) => `https://fal.test/${n}.${ext}`;
      let data: unknown;
      if (endpoint === "openrouter/router") data = { output: "```json\n" + JSON.stringify(storyboard) + "\n```", usage: {} };
      else if (endpoint.startsWith("google/nano-banana")) data = { images: [{ url: url("png"), width: 768, height: 1376, content_type: "image/png" }] };
      else if (endpoint.startsWith("elevenlabs/tts")) data = { audio: { url: url("mp3"), content_type: "audio/mpeg" } };
      else if (endpoint.includes("speech-to-text")) {
        const text = String(n);
        data = { text, words: [{ text: "Day", start: 0.1, end: 0.4, type: "word" }, { text: " ", start: 0.4, end: 0.45, type: "spacing" }, { text: "one.", start: 0.45, end: 0.9, type: "word" }] };
      } else if (endpoint.startsWith("heygen/")) data = { video: { url: url("mp4"), content_type: "video/mp4" } };
      else throw new Error(`unexpected endpoint ${endpoint}`);
      return { data, requestId: `req-${n}` };
    },
    async upload() {
      return "https://fal.test/upload.bin";
    },
  };
  return { transport, calls };
}

export const fakeFetch = (async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "application/octet-stream" } })) as unknown as typeof fetch;

export function fakeMedia(duration = 3.2): MediaTools {
  return {
    async probe() {
      return { duration_s: duration, has_audio: true, width: 1072, height: 1920 };
    },
    async padToDuration(_src, dest) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, "padded");
    },
    async muxCutaway(_v, _a, dest) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, "cutaway");
    },
  };
}

/** The real ugc template (packages/compositions/templates/ugc): 4 beat slots of 4 s. */
export async function makeTemplate(): Promise<string> {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/compositions/templates/ugc");
}

export const tmpData = () => fs.mkdtemp(path.join(os.tmpdir(), "ugc-data-"));
export const demoBrief = DEMO_BRIEF;
export type { Manifest };

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FalTransport } from "@ripple/core/node";
import { SKELETON } from "../src/shots";

export const pipelineRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const templateDir = path.join(pipelineRoot, "../../packages/compositions/templates/localized-broll");
export const brandDir = path.join(pipelineRoot, "../../packages/compositions/brand");
export const fakeProbe = async () => ({ duration_s: 5.1, width: 768, height: 768 });

export const tmpData = () => fs.mkdtempSync(path.join(os.tmpdir(), "lb-test-"));

const long = (s: string) => `${s} cinematic photoreal frame with soft natural light, shallow depth of field and a calm premium mood.`;

export function genericReply() {
  return JSON.stringify({
    shots: SKELETON.filter((s) => !s.locale_dependent).map((s) => ({ id: s.id, image_prompt: long(`generic ${s.kind}`), motion_prompt: `slow push in on ${s.kind}, subtle natural motion` })),
    ui_overlay: { title: "Onboarding Ada", subtitle: "Engineering Manager", items: ["Offer letter sent", "Compliance checked", "Tax ID collected", "Added to payroll"], done: "Onboarding complete." },
  });
}
export function localReply(city: string) {
  return JSON.stringify({
    city_notes: `Skyline and street life of ${city}`,
    shots: SKELETON.filter((s) => s.locale_dependent).map((s) => ({ id: s.id, image_prompt: long(`${city} ${s.kind}`), motion_prompt: `slow drift over ${city} ${s.kind}, subtle natural motion` })),
    captions: Object.fromEntries(SKELETON.map((s) => [s.id, `${city} ${s.kind}`.slice(0, 40)])),
  });
}

export interface FakeFal {
  transport: FalTransport;
  fetch: typeof fetch;
  calls: { endpoint: string; input: Record<string, unknown> }[];
  count(endpoint: string): number;
  /** Replace the LLM reply for the next N LLM calls (to test invalid output retry). */
  llmOverride: string[];
}

export function fakeFal(): FakeFal {
  let n = 0;
  const f: FakeFal = {
    calls: [],
    llmOverride: [],
    count: (e) => f.calls.filter((c) => c.endpoint === e).length,
    transport: {
      async subscribe(endpoint, { input }) {
        f.calls.push({ endpoint, input });
        n++;
        if (endpoint === "openrouter/router") {
          const prompt = String(input.prompt);
          const override = f.llmOverride.shift();
          const m = /Target market: (\S+) \(([^)]+)\)/.exec(prompt);
          return { data: { output: override ?? (m ? localReply(m[2]!) : genericReply()) }, requestId: `r${n}` };
        }
        if (endpoint === "google/nano-banana-2.1") return { data: { images: [{ url: `https://fake.test/img-${n}.jpg`, content_type: "image/jpeg", width: 1024, height: 1024 }] }, requestId: `r${n}` };
        if (endpoint === "minimax/h3-max/image-to-video") return { data: { video: { url: `https://fake.test/clip-${n}.mp4`, content_type: "video/mp4" } }, requestId: `r${n}` };
        if (endpoint === "elevenlabs/music/v2.5") return { data: { audio: { url: `https://fake.test/music-${n}.mp3`, content_type: "audio/mpeg" } }, requestId: `r${n}` };
        throw new Error(`unexpected endpoint ${endpoint}`);
      },
      async upload() {
        return "https://fake.test/upload";
      },
    },
    fetch: (async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "application/octet-stream" } })) as unknown as typeof fetch,
  };
  return f;
}

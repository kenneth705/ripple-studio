import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FalTransport, SubscribeOptions } from "../src/node/fal";
import { Manifest, type ManifestInput } from "../src/schema";

export async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ripple-core-"));
}

export function makeManifest(over: Partial<ManifestInput> = {}): Manifest {
  const now = new Date().toISOString();
  return Manifest.parse({
    schema_version: 1,
    id: "p1",
    name: "Test",
    workflow: "localized-broll",
    created_at: now,
    updated_at: now,
    brief: { product: "x", audience: "y", goal: "z", approved_copy: { headline: "Hi", cta_text: "Go" } },
    brand: {
      name: "B",
      colors: { primary: "#111111", secondary: "#222222", accent: "#333333", background: "#000000", text: "#ffffff" },
      fonts: { heading: "A", body: "B" },
      logo_asset: "logo/l.svg",
      tone: "t",
    },
    params: { market: "london" },
    composition: { template: "localized-broll" },
    ...over,
  });
}

export interface MockTransport extends FalTransport {
  calls: { endpoint: string; input: Record<string, unknown> }[];
  uploads: number;
}

/** Fake fal: returns an image url per call; counts calls. */
export function mockTransport(respond?: (endpoint: string, o: SubscribeOptions) => Promise<unknown> | unknown): MockTransport {
  const t: MockTransport = {
    calls: [],
    uploads: 0,
    async subscribe(endpoint, o) {
      t.calls.push({ endpoint, input: o.input });
      const data = respond ? await respond(endpoint, o) : { image: { url: `https://fal.test/out-${t.calls.length}.png`, content_type: "image/png", width: 8, height: 8 } };
      return { data, requestId: `req-${t.calls.length}` };
    },
    async upload() {
      t.uploads++;
      return `https://fal.test/upload-${t.uploads}.zip`;
    },
  };
  return t;
}

export const fakeFetch: typeof fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;

/**
 * Ad understanding runner (node-only): gather the ad's images (source static, newest render still, the design's plate /
 * product cutouts), ask `openrouter/router/vision` for a structured `AdUnderstanding`, cache it by content hash under
 * data/cache/ad-understanding/<sha>.json (same facts + same image bytes + same model = no new call).
 * FAL_KEY comes from the environment only (core's transport).
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  adFacts, parseUnderstanding, understandingPrompt, UNDERSTANDING_ENDPOINT, UNDERSTANDING_MODEL, UNDERSTANDING_SYSTEM, UNDERSTANDING_VERSION,
  type AdFacts, type AdUnderstanding,
} from "../ad-understanding";
import type { Manifest } from "../schema";
import { getTransport, uploadFile, type FalTransport } from "./fal";
import { cacheDir, dataDir as resolveDataDir, projectDir, repoRoot } from "./paths";
import { writeFileAtomic } from "./store";

export interface UnderstandOptions {
  dataDir?: string;
  transport?: FalTransport;
  signal?: AbortSignal;
  model?: string;
  /** Ignore a cached result (re-read the ad). */
  refresh?: boolean;
}

export interface UnderstandResult {
  understanding: AdUnderstanding;
  facts: AdFacts;
  /** Cache key (sha256 of version + facts + image bytes + model). */
  key: string;
  cache_hit: boolean;
  model: { endpoint_id: string; model: string };
  images: { label: string; file: string }[];
  cost_usd?: number;
  latency_ms: number;
  created_at: string;
}

const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const exists = (f: string) => fs.access(f).then(() => true, () => false);

/** The ad's images on disk, best first (at most 3): source static, newest render still, design plate / product. */
export async function adImages(m: Manifest, dataDir?: string): Promise<{ label: string; file: string }[]> {
  const pdir = projectDir(m.id, dataDir);
  const out: { label: string; file: string }[] = [];
  const add = async (label: string, file: string | undefined) => {
    if (!file || out.some((x) => x.file === file) || !(await exists(file))) return;
    out.push({ label, file });
  };
  const p = m.params as { source_reference_id?: string; reference_id?: string };
  const refs = m.brief.references;
  const src = refs.find((r) => r.id === p.source_reference_id) ?? refs.find((r) => r.role === "source_static") ?? refs.find((r) => IMAGE_RE.test(r.url));
  if (src && IMAGE_RE.test(src.url)) {
    const file = src.url.startsWith("fixtures/") ? path.join(repoRoot(), src.url) : src.url.startsWith("inputs/") ? path.join(pdir, src.url) : undefined;
    await add("the source ad as designed", file);
  }
  const r = [...m.renders].reverse().find((x) => x.status === "succeeded" && x.local_path);
  if (r?.local_path) {
    const still = r.local_path.replace(/\.(mp4|mov|webm)$/i, ".jpg");
    await add(`a frame of the rendered ad (${r.aspect})`, path.join(pdir, still));
  }
  if (m.design) {
    for (const role of ["plate", "character", "image"]) {
      const l = m.design.layers.find((x) => x.role === role && x.kind === "image" && x.src?.revisionId);
      const a = l && m.assets.find((x) => x.id === l.src!.revisionId && x.local_path && IMAGE_RE.test(x.local_path));
      if (a?.local_path) await add(role === "plate" ? "the ad's background image layer" : "the ad's product / hero image layer", path.join(pdir, a.local_path));
    }
  }
  return out.slice(0, 3);
}

async function fileSha(f: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(f)).digest("hex");
}

export async function understandAd(m: Manifest, o: UnderstandOptions = {}): Promise<UnderstandResult> {
  const facts = adFacts(m);
  const images = await adImages(m, o.dataDir);
  const model = o.model ?? process.env.RIPPLE_UNDERSTAND_MODEL ?? UNDERSTANDING_MODEL;
  const shas = await Promise.all(images.map((i) => fileSha(i.file)));
  const key = createHash("sha256").update(JSON.stringify({ v: UNDERSTANDING_VERSION, facts, shas, model, endpoint: UNDERSTANDING_ENDPOINT })).digest("hex");
  const file = path.join(cacheDir(o.dataDir), "ad-understanding", `${key}.json`);
  if (!o.refresh) {
    try {
      const c = JSON.parse(await fs.readFile(file, "utf8")) as UnderstandResult;
      return { ...c, cache_hit: true, cost_usd: 0 };
    } catch {
      /* miss */
    }
  }
  const transport = getTransport(o);
  const urls: string[] = [];
  for (const i of images) urls.push(await uploadFile(i.file, { dataDir: o.dataDir, transport, signal: o.signal }));
  const prompt = understandingPrompt(facts, images.map((i) => i.label));
  const t0 = Date.now();
  let cost = 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const input: Record<string, unknown> = {
      model, system_prompt: UNDERSTANDING_SYSTEM, temperature: 0.2, max_tokens: 6000, reasoning: true, image_urls: urls,
      prompt: attempt && lastErr ? `${prompt}\n\nYour previous reply was rejected: ${String((lastErr as Error).message ?? lastErr).slice(0, 600)}\nReturn the corrected JSON.` : prompt,
    };
    let data: unknown;
    try {
      ({ data } = await transport.subscribe(UNDERSTANDING_ENDPOINT, { input, signal: o.signal }));
    } catch (e) {
      const err = e as Error & { status?: number; body?: { detail?: unknown } };
      const detail = err.body?.detail ? JSON.stringify(err.body.detail).slice(0, 300) : "";
      throw new Error(`${UNDERSTANDING_ENDPOINT} failed${err.status ? ` (${err.status})` : ""}: ${err.message}${detail ? ` ${detail}` : ""}`);
    }
    const d = data as { output?: unknown; usage?: { cost?: unknown } };
    if (typeof d.usage?.cost === "number") cost += d.usage.cost;
    try {
      if (typeof d.output !== "string") throw new Error("no text in reply");
      const understanding = parseUnderstanding(d.output, facts);
      const res: UnderstandResult = {
        understanding, facts, key, cache_hit: false, model: { endpoint_id: UNDERSTANDING_ENDPOINT, model },
        images: images.map((i) => ({ label: i.label, file: path.relative(resolveDataDir(o.dataDir), i.file) })),
        cost_usd: cost || undefined, latency_ms: Date.now() - t0, created_at: new Date().toISOString(),
      };
      await fs.mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, JSON.stringify(res, null, 2));
      return res;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`ad understanding: reply failed validation twice: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

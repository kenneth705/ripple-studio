/**
 * fal client wrapper (node-only). Credentials come from process.env.FAL_KEY only and are never logged.
 * Tests (and the studio's mock mode) inject a FalTransport so no network is touched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createFalClient } from "@fal-ai/client";
import { inputHash } from "../hash";
import { resolveModel, type ModelTask } from "../models";
import type { Asset, AssetKind, Manifest } from "../schema";
import { findCachedAsset, writeCacheEntry } from "./cache";
import { probeMedia, type ProbeFn } from "./media";
import { cacheDir, cloneFile, dataDir, projectDir } from "./paths";

export interface SubscribeOptions {
  input: Record<string, unknown>;
  signal?: AbortSignal;
  onLog?: (message: string) => void;
  onEnqueue?: (requestId: string) => void;
}
export interface FalTransport {
  subscribe(endpointId: string, opts: SubscribeOptions): Promise<{ data: unknown; requestId: string }>;
  upload(file: Blob, opts?: { signal?: AbortSignal }): Promise<string>;
}

/** Real transport over @fal-ai/client (queue/subscribe with logs). Reads FAL_KEY lazily. */
export function createFalTransport(): FalTransport {
  let client: ReturnType<typeof createFalClient> | undefined;
  const get = () => {
    if (!client) {
      const key = process.env.FAL_KEY;
      if (!key) throw new Error("FAL_KEY is not set. Set FAL_KEY in your environment (e.g. from your secrets manager); keys are never read from files.");
      client = createFalClient({ credentials: key });
    }
    return client;
  };
  return {
    async subscribe(endpointId, opts) {
      const res = await get().subscribe(endpointId, {
        input: opts.input,
        logs: true,
        abortSignal: opts.signal,
        onEnqueue: opts.onEnqueue,
        onQueueUpdate: (s: unknown) => {
          const st = s as { status?: string; logs?: { message: string }[] };
          if (st.logs?.length) for (const l of st.logs) opts.onLog?.(l.message);
          else if (st.status) opts.onLog?.(`queue: ${st.status}`);
        },
      } as never);
      return { data: (res as { data: unknown }).data, requestId: (res as { requestId: string }).requestId };
    },
    async upload(file) {
      return get().storage.upload(file as File);
    },
  };
}

let defaultTransport: FalTransport | undefined;
export function getTransport(ctx?: { transport?: FalTransport }): FalTransport {
  return ctx?.transport ?? (defaultTransport ??= createFalTransport());
}

export interface FalContext {
  projectId: string;
  dataDir?: string;
  /** Manifest to search for completed assets with the same input_hash (cache). */
  manifest?: Manifest;
  transport?: FalTransport;
  fetch?: typeof fetch;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  /** Per-pipeline model overrides passed to resolveModel. */
  models?: Partial<Record<ModelTask, string>>;
  /**
   * Cost hook (USD) used when fal's response carries no cost. Called once per real fal call with the endpoint id,
   * the exact input (including `_` keys), the raw response and the probed media; the result is stored on the
   * asset and in the cache entry, so cache hits report the original generation cost.
   */
  pricing?: PricingFn;
  /** Media probe for audio/video durations (default: ffprobe; inject a fake in tests). */
  probe?: ProbeFn;
  now?: () => Date;
}

export interface PricingQuery {
  endpoint_id: string;
  input: Record<string, unknown>;
  output: unknown;
  media?: Asset["media"];
  /** Manifest passed to generate (e.g. to look up the duration of an input audio asset). */
  manifest?: Manifest;
}
export type PricingFn = (q: PricingQuery) => number | undefined;

export interface GenerateRequest {
  task?: ModelTask;
  endpoint_id?: string;
  input: Record<string, unknown>;
  seed?: number;
  references?: string[];
  depends_on?: string[];
  role: string;
  kind: AssetKind;
  scene_id?: string;
  /** Explicit asset id; default `<role>-<scene_id|x>-<6 hex>`. */
  id?: string;
  parent_asset_id?: string;
  /** Skip the cache lookup (regeneration normally bypasses by changing the seed/_nonce). */
  bypass_cache?: boolean;
}

/** Drop top-level keys starting with "_" (part of the hash, never sent to fal). */
export function stripPrivateKeys(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([k]) => !k.startsWith("_")));
}

type Media = { url: string; content_type?: string; width?: number; height?: number; duration?: number };
const URL_KEYS = ["video", "image", "audio", "audio_file", "file", "mesh", "model_mesh", "output"];
/** Find the primary media object in a fal response. */
export function extractMedia(data: unknown): Media | undefined {
  const asMedia = (o: unknown) => (o && typeof o === "object" && typeof (o as { url?: unknown }).url === "string" ? (o as Media) : undefined);
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  for (const k of URL_KEYS) {
    const m = asMedia(d[k]);
    if (m) return m;
  }
  for (const k of ["images", "videos", "audios", "files"]) {
    const arr = d[k];
    if (Array.isArray(arr) && arr[0]) {
      const m = asMedia(arr[0]);
      if (m) return m;
    }
  }
  for (const k of ["video_url", "image_url", "audio_url", "url"]) if (typeof d[k] === "string") return { url: d[k] as string };
  for (const v of Object.values(d)) {
    const m = asMedia(v);
    if (m) return m;
  }
  return undefined;
}

const EXT_BY_TYPE: Record<string, string> = {
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mp4": "m4a", "model/gltf-binary": "glb",
};
function extFor(url: string, contentType?: string): string {
  const ct = contentType?.split(";")[0]?.trim();
  if (ct && EXT_BY_TYPE[ct]) return EXT_BY_TYPE[ct]!;
  try {
    const e = path.extname(new URL(url).pathname).slice(1).toLowerCase();
    if (e && /^[a-z0-9]{1,5}$/.test(e)) return e;
  } catch {
    /* fall through */
  }
  return "bin";
}

export async function downloadTo(url: string, dest: string, f: typeof fetch = fetch, signal?: AbortSignal): Promise<{ content_type?: string; bytes: number }> {
  const res = await f(url, { signal });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, buf);
  return { content_type: res.headers.get("content-type") ?? undefined, bytes: buf.length };
}

export function newAssetId(role: string, sceneId?: string): string {
  return `${role}-${sceneId ?? "x"}-${randomBytes(3).toString("hex")}`;
}

export function abortError(): Error {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}
export const isAbortError = (e: unknown) => e instanceof Error && e.name === "AbortError";

const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const intOrU = (n: unknown) => (typeof n === "number" && Number.isInteger(n) ? n : undefined);
function costFrom(data: unknown): number | undefined {
  const c = data && typeof data === "object" ? (data as { cost_usd?: unknown }).cost_usd : undefined;
  return typeof c === "number" && c >= 0 ? c : undefined;
}

/** Keys that only select a variation of the same request (contracts section 2). */
const VARIATION_KEYS = ["seed", "_nonce"];
const withoutVariation = (input: Record<string, unknown>) => Object.fromEntries(Object.entries(input).filter(([k]) => !VARIATION_KEYS.includes(k)));
/** Hash of the request with seed/_nonce removed: equal for an asset and all its regenerations. */
export const stableInputHash = (endpointId: string, input: Record<string, unknown>) => inputHash(endpointId, withoutVariation(input));

/**
 * Regeneration lineage (contracts sections 2 and 7). When `input` asks for something the manifest has explicitly
 * regenerated (a child asset with the same endpoint and the same input apart from seed/_nonce, made by
 * regenerateAsset), return `input` with the newest regeneration's seed/_nonce so later passes keep the
 * regenerated result instead of falling back to the pre-regeneration cache entry. Returns `input` unchanged when
 * there is no such regeneration, or when the caller set `_nonce` itself (an explicit variation request).
 */
export function lineageInput(endpointId: string, input: Record<string, unknown>, manifest?: Pick<Manifest, "assets">): Record<string, unknown> {
  if (!manifest || "_nonce" in input) return input;
  const key = stableInputHash(endpointId, input);
  const byId = new Map(manifest.assets.map((a) => [a.id, a]));
  let best: Asset | undefined;
  for (const a of manifest.assets) {
    if (a.endpoint_id !== endpointId || a.status === "failed" || a.status === "pending" || !a.parent_asset_id) continue;
    const parent = byId.get(a.parent_asset_id);
    if (!parent || parent.endpoint_id !== endpointId || parent.input_hash === a.input_hash) continue;
    if (stableInputHash(endpointId, a.input) !== key || stableInputHash(endpointId, parent.input) !== key) continue;
    if (!best || a.created_at > best.created_at) best = a;
  }
  if (!best) return input;
  const out = withoutVariation(input);
  for (const k of VARIATION_KEYS) if (k in best.input) out[k] = best.input[k];
  return out;
}

/** Fill duration (and width/height when missing) for audio/video files. Never throws. */
async function withProbe(kind: AssetKind, abs: string | undefined, media: Asset["media"], probe: ProbeFn): Promise<Asset["media"]> {
  if ((kind !== "audio" && kind !== "video") || !abs) return media;
  if (media?.duration_s !== undefined && (kind === "audio" || (media.width && media.height))) return media;
  const p = await probe(abs).catch(() => ({}) as Awaited<ReturnType<ProbeFn>>);
  return { ...media, duration_s: media?.duration_s ?? p.duration_s, width: media?.width ?? p.width, height: media?.height ?? p.height };
}

const freshScope = new AsyncLocalStorage<true>();
/**
 * Rerun: every generate() inside `fn` makes a new result (no cache, a new seed or _nonce), recorded as a regeneration
 * of the newest matching asset so later runs keep the new result (lineageInput) instead of the old cache entry.
 */
export function withFreshGeneration<T>(fn: () => Promise<T>): Promise<T> {
  return freshScope.run(true, fn);
}
/** Make `input` a fresh variation of `prev` (the asset it replaces): new seed when it is seeded, else a new _nonce. */
export function freshVariation(input: Record<string, unknown>): Record<string, unknown> {
  const out = withoutVariation(input);
  if (input.seed !== undefined) out.seed = randomBytes(4).readUInt32BE(0) % 2_147_483_647;
  else out._nonce = randomBytes(6).toString("hex");
  return out;
}

/**
 * Generate one asset: regeneration lineage -> cache lookup (manifest, then data/cache) → fal queue → download → Asset.
 * Throws on failure or abort. Cache hits make no fal call (latency_ms 0, cache_hit true).
 */
export async function generate(req: GenerateRequest, ctx: FalContext): Promise<Asset> {
  const endpoint_id = req.endpoint_id ?? (req.task ? resolveModel(req.task, ctx.models) : undefined);
  if (!endpoint_id) throw new Error("generate: task or endpoint_id required");
  let input: Record<string, unknown> = { ...req.input };
  if (req.seed !== undefined) input.seed = req.seed;
  let bypass = !!req.bypass_cache;
  let parentAssetId = req.parent_asset_id;
  if (freshScope.getStore() && !bypass) {
    const key = stableInputHash(endpoint_id, input);
    const prev = (ctx.manifest?.assets ?? [])
      .filter((a) => a.endpoint_id === endpoint_id && a.status === "succeeded" && stableInputHash(endpoint_id, a.input) === key)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .at(-1);
    input = freshVariation(input);
    bypass = true;
    parentAssetId = parentAssetId ?? prev?.id;
  }
  if (!bypass) input = lineageInput(endpoint_id, input, ctx.manifest);
  const probe = ctx.probe ?? probeMedia;
  const hash = inputHash(endpoint_id, input);
  const root = dataDir(ctx.dataDir);
  const pdir = projectDir(ctx.projectId, ctx.dataDir);
  const id = req.id ?? newAssetId(req.role, req.scene_id);
  const created_at = (ctx.now?.() ?? new Date()).toISOString();
  const base = {
    id,
    kind: req.kind,
    role: req.role,
    scene_id: req.scene_id,
    endpoint_id,
    input,
    input_hash: hash,
    seed: intOrU(input.seed),
    references: req.references ?? [],
    depends_on: (req.depends_on ?? []) as Asset["depends_on"],
    parent_asset_id: parentAssetId,
    created_at,
    invalidated: false,
  };

  if (!bypass) {
    const hit = await findCachedAsset(hash, { manifest: ctx.manifest, dataDir: root });
    if (hit) {
      let local_path: string | undefined;
      let media = hit.media;
      let cost_usd = hit.cost_usd;
      if (hit.abs_path && (await exists(hit.abs_path))) {
        local_path = `assets/gen/${id}${path.extname(hit.abs_path)}`;
        await cloneFile(hit.abs_path, path.join(pdir, local_path));
        media = await withProbe(req.kind, path.join(pdir, local_path), media, probe);
      } else if (req.kind !== "text" && hit.output_url && /^https?:\/\//.test(hit.output_url)) {
        // Paid output whose file never arrived (provisional entry after a failed download) or was deleted: fetch it
        // now instead of paying again, then make the cache entry complete.
        if (ctx.signal?.aborted) throw abortError();
        ctx.onProgress?.(`cache hit ${hash.slice(0, 8)} (${req.role}): completing download`);
        const rel = `assets/gen/${id}.${extFor(hit.output_url, media?.content_type)}`;
        const abs = path.join(pdir, rel);
        try {
          const dl = await downloadTo(hit.output_url, abs, ctx.fetch, ctx.signal);
          local_path = rel;
          media = { ...media, content_type: media?.content_type ?? dl.content_type };
          media = await withProbe(req.kind, abs, media, probe);
          if (hit.entry) {
            cost_usd ??= costFrom(hit.entry.response) ?? ctx.pricing?.({ endpoint_id, input, output: hit.entry.response, media, manifest: ctx.manifest });
            await writeCacheEntry({ endpoint_id, input_hash: hash, output_url: hit.output_url, output: hit.output, media, local_file: path.relative(root, abs), cost_usd, created_at: hit.entry.created_at }, root);
          }
        } catch (e) {
          if (isAbortError(e)) throw e;
          // Keep the URL-only asset (bundles download from output_url); the entry stays for a later attempt.
          ctx.onProgress?.(`cache hit ${hash.slice(0, 8)}: download failed (${e instanceof Error ? e.message : String(e)}); using the URL`);
        }
      }
      ctx.onProgress?.(`cache hit ${hash.slice(0, 8)} (${req.role})`);
      return { ...base, output_url: hit.output_url, output: hit.output, local_path, media, cost_usd, latency_ms: 0, status: "succeeded", cache_hit: true } as Asset;
    }
  }

  if (ctx.signal?.aborted) throw abortError();
  const t0 = Date.now();
  const { data } = await getTransport(ctx).subscribe(endpoint_id, { input: stripPrivateKeys(input), signal: ctx.signal, onLog: ctx.onProgress });
  const latency_ms = Date.now() - t0;

  let output_url: string | null = null;
  let output: unknown;
  let local_path: string | undefined;
  let media: Asset["media"];
  let abs: string | undefined;
  if (req.kind === "text") {
    output = data;
  } else {
    const m = extractMedia(data);
    if (!m) throw new Error(`generate: no media url in response from ${endpoint_id}`);
    output_url = m.url;
    media = { width: intOrU(m.width), height: intOrU(m.height), duration_s: typeof m.duration === "number" ? m.duration : undefined, content_type: m.content_type };
    // The output is paid for now: record it before the download so a failed download does not lose it.
    await writeCacheEntry({ endpoint_id, input_hash: hash, output_url, media, cost_usd: costFrom(data), created_at, provisional: true, response: data }, root);
    local_path = `assets/gen/${id}.${extFor(m.url, m.content_type)}`;
    abs = path.join(pdir, local_path);
    const dl = await downloadTo(m.url, abs, ctx.fetch, ctx.signal);
    if (!media.content_type && dl.content_type) media.content_type = dl.content_type;
    media = await withProbe(req.kind, abs, media, probe);
  }
  const cost_usd = costFrom(data) ?? ctx.pricing?.({ endpoint_id, input, output: data, media, manifest: ctx.manifest });
  await writeCacheEntry({ endpoint_id, input_hash: hash, output_url, output, media, local_file: abs ? path.relative(root, abs) : undefined, cost_usd, created_at }, root);
  return { ...base, output_url, output, local_path, media, cost_usd, latency_ms, status: "succeeded", cache_hit: false } as Asset;
}

/** Upload a local file to fal storage; the URL is cached by file sha256 (data/cache/uploads/<sha>.json). */
export async function uploadFile(filePath: string, ctx: Pick<FalContext, "dataDir" | "transport" | "signal">, contentType?: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  const sha = createHash("sha256").update(buf).digest("hex");
  const cfile = path.join(cacheDir(ctx.dataDir), "uploads", `${sha}.json`);
  try {
    const c = JSON.parse(await fs.readFile(cfile, "utf8")) as { url?: string };
    if (c.url) return c.url;
  } catch {
    /* miss */
  }
  const blob = new Blob([buf], contentType ? { type: contentType } : undefined);
  const url = await getTransport(ctx).upload(Object.assign(blob, { name: path.basename(filePath) }), { signal: ctx.signal });
  await fs.mkdir(path.dirname(cfile), { recursive: true });
  await fs.writeFile(cfile, JSON.stringify({ url, sha256: sha, created_at: new Date().toISOString() }));
  return url;
}

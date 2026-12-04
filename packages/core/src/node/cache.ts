/** Asset cache (contracts §2): manifest lookup first, then data/cache/<input_hash>.json shared across projects. */
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Asset, Manifest } from "../schema";
import { cacheDir, projectDir } from "./paths";

export interface CacheEntry {
  endpoint_id: string;
  input_hash: string;
  output_url: string | null;
  output?: unknown;
  media?: Asset["media"];
  /** Relative to the data dir. */
  local_file?: string;
  cost_usd?: number;
  created_at: string;
  /**
   * Written right after fal returns, before the download: the output is paid for and must not be lost if the
   * download (or probe) fails. A later generate with the same hash completes the download and rewrites the entry.
   */
  provisional?: boolean;
  /** Raw fal response (provisional entries only), for pricing once the media is probed. */
  response?: unknown;
}

export interface CacheHit {
  output_url: string | null;
  output?: unknown;
  media?: Asset["media"];
  cost_usd?: number;
  abs_path?: string;
  /** Set when the hit came from data/cache (not the manifest). */
  entry?: CacheEntry;
}

export async function writeCacheEntry(e: CacheEntry, root: string): Promise<void> {
  const dir = cacheDir(root);
  await fs.mkdir(dir, { recursive: true });
  const f = path.join(dir, `${e.input_hash}.json`);
  const tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(e, null, 2));
  await fs.rename(tmp, f);
}

export async function readCacheEntry(hash: string, root: string): Promise<CacheEntry | undefined> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
  try {
    return JSON.parse(await fs.readFile(path.join(cacheDir(root), `${hash}.json`), "utf8")) as CacheEntry;
  } catch {
    return undefined;
  }
}

export async function findCachedAsset(hash: string, o: { manifest?: Manifest; dataDir: string }): Promise<CacheHit | undefined> {
  // Superseded assets still hold a valid output for their exact input (e.g. switching a market back), so they
  // count as cache entries too; live ones win. Regeneration is handled before this by lineageInput().
  const same = o.manifest?.assets.filter((x) => x.input_hash === hash && (x.status === "succeeded" || x.status === "superseded")) ?? [];
  const a = same.find((x) => x.status === "succeeded") ?? same.at(-1);
  if (a) {
    return { output_url: a.output_url, output: a.output, media: a.media, cost_usd: a.cost_usd, abs_path: a.local_path ? path.join(projectDir(o.manifest!.id, o.dataDir), a.local_path) : undefined };
  }
  const e = await readCacheEntry(hash, o.dataDir);
  if (!e) return undefined;
  return { output_url: e.output_url, output: e.output, media: e.media, cost_usd: e.cost_usd, abs_path: e.local_file ? path.join(o.dataDir, e.local_file) : undefined, entry: e };
}

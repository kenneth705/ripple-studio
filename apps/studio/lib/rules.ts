/**
 * Browser-safe studio display rules (regenerate policy and cost totals live in `@ripple/core/policy`).
 */
import type { Asset, Manifest } from "@ripple/core/schema";

/** Current (non-superseded, used) assets, each unique generation (input_hash) counted once. */
function currentUnique(m: Manifest): Asset[] {
  const seen = new Set<string>();
  const orphans = orphanAssetIds(m);
  return m.assets.filter((a) => {
    if (a.status === "superseded" || orphans.has(a.id) || seen.has(a.input_hash)) return false;
    seen.add(a.input_hash);
    return true;
  });
}

/** Current assets that were served from the cache (no fal call in this project). */
export function cachedShare(m: Manifest): { cached: number; total: number } {
  const cur = currentUnique(m).filter((a) => !a.endpoint_id.startsWith("local:"));
  return { cached: cur.filter((a) => a.cache_hit).length, total: cur.length };
}

/**
 * Original generation time: wall-clock time covered by the fal calls behind the current assets (overlapping parallel
 * calls counted once). Cache hits have latency 0 and add nothing. null when nothing was generated in this project.
 */
export function generationWallMs(m: Manifest): number | null {
  const spans = currentUnique(m)
    .filter((a) => !a.cache_hit && a.latency_ms > 0 && !a.endpoint_id.startsWith("local:"))
    .map((a) => {
      const start = Date.parse(a.created_at);
      return [start, start + a.latency_ms] as const;
    })
    .sort((x, y) => x[0] - y[0]);
  if (!spans.length) return null;
  let total = 0;
  let [s, e] = spans[0];
  for (const [a, b] of spans.slice(1)) {
    if (a > e) {
      total += e - s;
      [s, e] = [a, b];
    } else e = Math.max(e, b);
  }
  return total + (e - s);
}

/**
 * Current assets nothing uses any more: they belong to a scene the current script no longer has (e.g. beats 5-6 of
 * an earlier, longer script). They stay in the manifest (lineage) but are not part of the video.
 */
export function orphanAssetIds(m: Pick<Manifest, "assets" | "scenes">): Set<string> {
  if (!m.scenes.length) return new Set();
  const sceneIds = new Set(m.scenes.map((s) => s.id));
  return new Set(m.assets.filter((a) => a.status !== "superseded" && a.scene_id && !sceneIds.has(a.scene_id)).map((a) => a.id));
}

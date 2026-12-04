/**
 * What a PATCH would regenerate (paid fal calls), computed with core's own rules (browser-safe), so the studio and
 * chat proposals can show the cost before anything is saved. Returns null when the edit only re-composes and re-renders.
 */
import type { Manifest } from "@ripple/core/schema";
import { changedDependencyKeys, invalidateAssets } from "@ripple/core/invalidate";
import { SCENE_PARAM_TRIGGERS, generationTriggers } from "@ripple/core/policy";

export type Impact = { assets: number; usd: number; roles: string[] };

export function generationImpact(m: Manifest, body: Record<string, unknown>): Impact | null {
  const b = body as { brief?: Record<string, unknown>; brand?: Record<string, unknown>; params?: Record<string, unknown>; scenes?: { id: string; params: Record<string, unknown> }[] };
  const next = {
    ...m,
    brief: b.brief ? { ...m.brief, ...b.brief } : m.brief,
    brand: b.brand ? { ...m.brand, ...b.brand } : m.brand,
    params: b.params ? { ...m.params, ...b.params } : m.params,
  } as Manifest;
  const keys = generationTriggers(m.workflow, changedDependencyKeys(m, next), next.params as Record<string, unknown>);
  for (const s of b.scenes ?? []) {
    const sc = m.scenes.find((x) => x.id === s.id);
    const touched = Object.keys(s.params).filter((k) => SCENE_PARAM_TRIGGERS[m.workflow].includes(k) && JSON.stringify(s.params[k]) !== JSON.stringify((sc?.params as Record<string, unknown> | undefined)?.[k]));
    if (touched.length) keys.push(`scene:${s.id}`);
  }
  if (!keys.length) return null;
  return assetImpact(m, invalidateAssets(m, keys).invalidated);
}

/** Cost of regenerating these asset ids at their original prices. */
export function assetImpact(m: Manifest, ids: Iterable<string>): Impact | null {
  const hit = new Set(ids);
  const assets = m.assets.filter((a) => hit.has(a.id) && a.status !== "superseded");
  if (!assets.length) return null;
  return { assets: assets.length, usd: assets.reduce((s, a) => s + (a.cost_usd ?? 0), 0), roles: [...new Set(assets.map((a) => a.role))] };
}

/** Regenerating one asset: the asset itself plus every dependant core invalidates. */
export function regenerateImpact(m: Manifest, assetId: string): Impact | null {
  const { invalidated } = invalidateAssets(m, [`asset:${assetId}`]);
  return assetImpact(m, [assetId, ...invalidated]);
}

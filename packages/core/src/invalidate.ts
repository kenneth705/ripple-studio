/**
 * Scene-level invalidation (contracts §3). Pure and browser-safe.
 */
import type { Asset, Manifest } from "./schema";

function stable(v: unknown): string {
  // Order-insensitive enough for change detection on plain JSON (keys sorted).
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, (val as Record<string, unknown>)[k]]))
      : val,
  );
}

function diffInto(prefix: string, a: unknown, b: unknown, out: Set<string>): void {
  const isObj = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);
  if (isObj(a) && isObj(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      if (stable(ao[k]) !== stable(bo[k])) {
        out.add(`${prefix}.${k}`);
        diffInto(`${prefix}.${k}`, ao[k], bo[k], out);
      }
    }
  } else if (stable(a) !== stable(b)) {
    out.add(prefix);
  }
}

/**
 * Dependency keys that differ between two manifests, at every depth of brief/brand/params
 * (e.g. a market change yields ["params", "params.market"]; a headline change yields
 * ["brief", "brief.approved_copy", "brief.approved_copy.headline"]).
 */
export function changedDependencyKeys(prev: Manifest, next: Manifest): string[] {
  const out = new Set<string>();
  diffInto("brief", prev.brief, next.brief, out);
  diffInto("brand", prev.brand, next.brand, out);
  diffInto("params", prev.params, next.params, out);
  out.delete("brief");
  out.delete("brand");
  out.delete("params");
  return [...out].sort();
}

/**
 * Marks invalidated=true on every non-superseded asset whose depends_on contains a changed key,
 * then transitively on assets depending on "asset:<id>" of an invalidated asset, and on assets
 * depending on "scene:<id>" where scene params changed (pass "scene:<id>" in changedKeys).
 * Returns a new manifest plus the invalidated ids. Composition-only edits produce no keys
 * here, so they never invalidate assets.
 */
export function invalidateAssets(manifest: Manifest, changedKeys: Iterable<string>): { manifest: Manifest; invalidated: string[] } {
  const keys = new Set(changedKeys);
  const hit = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of manifest.assets) {
      if (hit.has(a.id) || a.status === "superseded") continue;
      if (a.depends_on.some((d) => keys.has(d))) {
        hit.add(a.id);
        keys.add(`asset:${a.id}`);
        grew = true;
      }
    }
  }
  const assets: Asset[] = manifest.assets.map((a) => (hit.has(a.id) ? { ...a, invalidated: true } : a));
  const stages = hit.size
    ? { ...manifest.stages, generate: { ...manifest.stages.generate, status: "stale" as const }, compose: { ...manifest.stages.compose, status: "stale" as const }, render: { ...manifest.stages.render, status: "stale" as const } }
    : manifest.stages;
  return { manifest: { ...manifest, assets, stages }, invalidated: [...hit] };
}

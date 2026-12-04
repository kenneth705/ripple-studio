/** Asset regeneration (contracts §7): new seed/_nonce, lineage, supersede, repoint, invalidate dependants. */
import { randomInt } from "node:crypto";
import { invalidateAssets } from "../invalidate";
import { regenerateBlock, type RegenerateBlockCode } from "../policy";
import type { Asset, Manifest } from "../schema";
import { generate, type FalContext } from "./fal";

/**
 * Thrown (before any fal call) when an asset cannot be regenerated: unknown, superseded/failed, a local
 * derivation or upload, invalidated, or an analyze-stage output (see `regenerateBlock` / `canRegenerate`).
 * Studio: map to HTTP 400 with `{error: {type: "regenerate_refused", message}}`.
 */
export class RegenerateRefusedError extends Error {
  override name = "RegenerateRefusedError";
  constructor(readonly assetId: string, readonly code: RegenerateBlockCode, message: string) {
    super(`regenerateAsset: ${message}`);
  }
}

/**
 * Attach the newest manifest to an error so callers can persist paid work (`e.manifest`), unless the error already
 * carries one (a stage that failed part-way attaches its own, more complete manifest). Returns the error.
 */
export function withManifest<E>(e: E, manifest: Manifest): E {
  if (e && typeof e === "object" && !(e as { manifest?: Manifest }).manifest) (e as { manifest?: Manifest }).manifest = manifest;
  return e;
}

/**
 * Regenerate one asset bypassing the cache. Seeded endpoints (input.seed or asset.seed) get a new random
 * seed; seedless ones get a new `_nonce` (hashed, stripped before sending). Returns a NEW manifest where
 * the old asset is `superseded`, the new asset has `parent_asset_id`, scene.asset_ids and
 * composition.bindings point at the new id, and assets depending on `asset:<old>` are `invalidated`
 * (the pipeline's generate stage regenerates them). Does not compose or render.
 */
export async function regenerateAsset(
  manifest: Manifest,
  assetId: string,
  ctx: Omit<FalContext, "projectId" | "manifest"> & { projectId?: string },
): Promise<{ manifest: Manifest; asset: Asset; invalidated: string[] }> {
  const old = manifest.assets.find((a) => a.id === assetId);
  const block = regenerateBlock(old, manifest);
  if (block || !old) throw new RegenerateRefusedError(assetId, block?.code ?? "unknown_asset", block?.message ?? "unknown asset");
  const input: Record<string, unknown> = { ...old.input };
  let seed: number | undefined;
  if ("seed" in input || old.seed !== undefined) {
    do seed = randomInt(0, 2 ** 31 - 1);
    while (seed === input.seed);
  } else {
    let n: number;
    do n = randomInt(1, 2 ** 31 - 1);
    while (n === input._nonce);
    input._nonce = n;
  }
  const asset = await generate(
    {
      endpoint_id: old.endpoint_id,
      input,
      seed,
      role: old.role,
      kind: old.kind,
      scene_id: old.scene_id,
      references: old.references,
      depends_on: old.depends_on,
      parent_asset_id: old.id,
      bypass_cache: true,
    },
    { ...ctx, projectId: ctx.projectId ?? manifest.id, manifest },
  );
  const bindings = Object.fromEntries(Object.entries(manifest.composition.bindings).map(([k, v]) => [k, v === old.id ? asset.id : v]));
  let next: Manifest = {
    ...manifest,
    updated_at: new Date().toISOString(),
    assets: [...manifest.assets.map((a) => (a.id === old.id ? { ...a, status: "superseded" as const } : a)), asset],
    scenes: manifest.scenes.map((s) => (s.asset_ids.includes(old.id) ? { ...s, asset_ids: s.asset_ids.map((x) => (x === old.id ? asset.id : x)) } : s)),
    composition: { ...manifest.composition, bindings },
  };
  const inv = invalidateAssets(next, [`asset:${old.id}`]);
  next = inv.manifest;
  return { manifest: next, asset, invalidated: inv.invalidated };
}

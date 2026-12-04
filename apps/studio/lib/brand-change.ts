/**
 * Applying a brand to a project (pure, browser-safe). A PATCH `brand` that is a complete Brand replaces the project's
 * brand (picking a preset, saving brand edits); a partial one merges (e.g. tone only).
 * Copy that only repeated the OLD brand's defaults (end-card tagline, website) is cleared so the new brand's values
 * flow in; copy the user typed is kept.
 */
import { brandScopedCopy } from "@ripple/core/brand";
import { BrandObject, type Brand, type Manifest } from "@ripple/core/schema";

export function isFullBrand(x: unknown): x is Brand {
  return BrandObject.safeParse(x).success;
}

export function nextBrand(prev: Brand, sent: Record<string, unknown> | undefined, parsed: Partial<Brand> | undefined): Brand {
  if (!sent || !parsed) return prev;
  if (isFullBrand(sent)) return BrandObject.parse(sent);
  return { ...prev, ...parsed, colors: { ...prev.colors, ...(parsed.colors ?? {}) }, fonts: { ...prev.fonts, ...(parsed.fonts ?? {}) } };
}

/** approved_copy with old-brand defaults removed when the brand changes. */
export function copyForBrand(copy: Manifest["brief"]["approved_copy"], prev: Brand, next: Brand): Manifest["brief"]["approved_copy"] {
  if (prev.preset_id === next.preset_id && prev.name === next.name && prev.tagline === next.tagline && prev.website === next.website) return copy;
  const out = { ...copy, extra: { ...copy.extra } };
  const tag = out.extra.tagline;
  if (typeof tag === "string" && (tag === prev.tagline || tag === "")) delete out.extra.tagline;
  if (out.cta_url !== undefined && prev.website && out.cta_url === prev.website) {
    if (next.website) out.cta_url = next.website;
    else delete out.cta_url;
  }
  // Rippling defaults seeded into the copy (old New-project flow, fixture copy) never survive into another brand.
  return brandScopedCopy(out, next);
}

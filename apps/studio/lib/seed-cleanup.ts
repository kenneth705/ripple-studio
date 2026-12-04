/**
 * One-off migration (pure): remove Rippling defaults that project creation used to seed into projects whose brand is
 * NOT Rippling (2026-12-01 New-project flow: end-card tagline, rippling.com, "Book a demo", product "Rippling",
 * Rippling's audience / goal / claims; sign-off and fine print from the Rippling seeds). Only values that exactly
 * equal a Rippling default are touched; anything the user typed stays. Rippling projects are returned unchanged.
 * Script: apps/studio/scripts/seed-cleanup.mts (backs manifests up first).
 */
import { changedDependencyKeys, invalidateAssets } from "@ripple/core";
import { RIPPLING_SEED_COPY, isRipplingBrand } from "@ripple/core/brand";
import type { Manifest } from "@ripple/core/schema";
import { NEUTRAL_BRIEF, SEED_PROJECTS } from "./seeds";

const STM = SEED_PROJECTS["static-to-motion"].brief;
/** Rippling copy values a non-Rippling project never gets on its own (seeds + Rippling fixture ads). */
export const RIPPLING_SIGNOFFS = ["The team @Rippling", "- The team @ Rippling"];
export const RIPPLING_DISCLOSURES = [STM.approved_copy.disclosure!, "Additional terms at app.rippling.com/legal/promoterms. Rippling is a workforce software provider. 430 California St., SF, CA 94104."];
const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
const isAny = (a: unknown, bs: readonly string[]) => bs.some((b) => same(a, b));

export function cleanSeededRippling(m: Manifest): { manifest: Manifest; changes: string[]; invalidated: string[] } {
  if (isRipplingBrand(m.brand)) return { manifest: m, changes: [], invalidated: [] };
  const changes: string[] = [];
  const copy = { ...m.brief.approved_copy, extra: { ...m.brief.approved_copy.extra } };
  if (same(copy.extra.tagline, RIPPLING_SEED_COPY.tagline)) { delete copy.extra.tagline; changes.push("copy.extra.tagline"); }
  if (isAny(copy.extra.signoff, RIPPLING_SIGNOFFS)) { delete copy.extra.signoff; changes.push("copy.extra.signoff"); }
  if (isAny(copy.disclosure, RIPPLING_DISCLOSURES)) { copy.disclosure = ""; changes.push("copy.disclosure"); }
  if (same(copy.cta_url, RIPPLING_SEED_COPY.website)) {
    if (m.brand.website) copy.cta_url = m.brand.website;
    else delete copy.cta_url;
    changes.push("copy.cta_url");
  }
  if (same(copy.cta_text, RIPPLING_SEED_COPY.cta_text)) { copy.cta_text = m.brand.cta_text ?? "Learn more"; changes.push("copy.cta_text"); }
  const brief = { ...m.brief, approved_copy: copy };
  if (same(brief.product, "Rippling")) { brief.product = m.name; changes.push("brief.product"); }
  if (same(brief.audience, STM.audience)) { brief.audience = NEUTRAL_BRIEF.audience; changes.push("brief.audience"); }
  if (same(brief.goal, STM.goal)) { brief.goal = NEUTRAL_BRIEF.goal; changes.push("brief.goal"); }
  const seeded = (c: { id: string; text: string }) => STM.claims.some((s) => s.id === c.id && s.text === c.text);
  if (brief.claims.some(seeded)) { brief.claims = brief.claims.filter((c) => !seeded(c)); changes.push("brief.claims"); }
  if (!changes.length) return { manifest: m, changes, invalidated: [] };
  let next: Manifest = { ...m, brief };
  // Brief fields that feed generation (product, audience, claims) invalidate what was made from them, exactly like
  // a studio edit; copy-only changes (end card) invalidate nothing and only mark compose / render stale.
  const inv = invalidateAssets(next, changedDependencyKeys(m, next));
  next = inv.manifest;
  for (const s of ["compose", "render", "review"] as const) {
    if (next.stages[s].status === "succeeded") next = { ...next, stages: { ...next.stages, [s]: { ...next.stages[s], status: "stale" } } };
  }
  return { manifest: next, changes, invalidated: inv.invalidated };
}

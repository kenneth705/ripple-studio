/**
 * Copy / Brand ↔ design layers (pure, browser-safe; tested). On a design-doc project, editing a Copy field in the
 * left panel rewrites the text layer that shows it, and switching or editing the brand moves every colour that sat on
 * an old brand token to the same token of the new brand (and swaps the logo; the server does that file work).
 *
 * Guarded both ways, like `manifest.autofill`: a layer is only rewritten while it still shows exactly the PREVIOUS
 * value of its field (so text typed in the editor is never overwritten), and only colours that equal an old brand
 * token move (a colour the user picked by hand stays).
 */
import { derivePrimaryDeep, derivePrimaryLight } from "@ripple/core/brand";
import type { Brand, Manifest } from "@ripple/core/schema";
import type { CampaignDesign, DesignLayer, DesignOpInput } from "@ripple/design";

type Copy = Manifest["brief"]["approved_copy"];

const clean = (t?: string) => (t ?? "").replace(/\s+/g, " ").trim();
const ARROW_RE = /\s*[→›»>]+\s*$/;
const bare = (t?: string) => clean(t).replace(ARROW_RE, "").replace(/^https?:\/\//i, "").replace(/\/$/, "").toLowerCase();

/** Copy field → the text-layer role that shows it (fields without a role match by text only). */
const FIELD_ROLE: Record<string, string | undefined> = {
  headline: "headline",
  subhead: "subhead",
  cta_text: "cta",
  cta_url: undefined,
  offer: undefined,
  disclosure: undefined,
};
export const BOUND_COPY_FIELDS = Object.keys(FIELD_ROLE);

/** setText ops for the copy fields that changed, on layers still showing the previous value. */
export function copyBindingOps(design: Pick<CampaignDesign, "layers">, prev: Copy, next: Copy): { ops: DesignOpInput[]; fields: string[] } {
  const ops: DesignOpInput[] = [];
  const fields: string[] = [];
  const taken = new Set<string>();
  for (const field of BOUND_COPY_FIELDS) {
    const before = (prev as Record<string, unknown>)[field] as string | undefined;
    const after = (next as Record<string, unknown>)[field] as string | undefined;
    if (clean(before) === clean(after) || !clean(before) || !clean(after)) continue;
    const role = FIELD_ROLE[field];
    const matches = (l: DesignLayer) => l.kind === "text" && !taken.has(l.id) && bare(l.text) === bare(before);
    const layer = (role ? design.layers.find((l) => matches(l) && l.role === role) : undefined) ?? design.layers.find(matches);
    if (!layer) continue;
    taken.add(layer.id);
    let text = clean(after);
    // A CTA that ended in an arrow keeps it (the Copy field is stored without it).
    const arrow = ARROW_RE.exec(layer.text ?? "");
    if (arrow && !ARROW_RE.test(text)) text = `${text} ${arrow[0].trim()}`;
    ops.push({ op: "setText", layerId: layer.id, text });
    fields.push(field);
  }
  return { ops, fields };
}

const TOKEN_ORDER = ["primary", "accent", "secondary", "background", "text", "primary_deep", "primary_light"] as const;
const tokensOf = (c: Brand["colors"]): Record<(typeof TOKEN_ORDER)[number], string> => ({
  ...c,
  primary_deep: c.primary_deep ?? derivePrimaryDeep(c.primary),
  primary_light: c.primary_light ?? derivePrimaryLight(c.primary),
});

/** Old colour (lower-case hex) → new colour, for every brand token that changed. First token wins a shared hex. */
export function tokenMap(prev: Brand["colors"], next: Brand["colors"]): Map<string, string> {
  const a = tokensOf(prev), b = tokensOf(next);
  const map = new Map<string, string>();
  for (const k of TOKEN_ORDER) {
    const from = a[k].toLowerCase();
    if (!map.has(from)) map.set(from, b[k].toUpperCase());
  }
  for (const [k, v] of map) if (k === v.toLowerCase()) map.delete(k);
  return map;
}

/**
 * Brand change → setStyle ops for layer colours on old tokens, the new design ground (when it sat on a token) and
 * whether the logo layer should be swapped for the new brand's file.
 */
export function brandBindingOps(design: Pick<CampaignDesign, "layers" | "background">, prev: Brand, next: Brand): { ops: DesignOpInput[]; background?: string; logo: boolean } {
  const map = tokenMap(prev.colors, next.colors);
  const ops: DesignOpInput[] = [];
  for (const l of design.layers) {
    const style: Record<string, string> = {};
    const c = l.style.color?.toLowerCase();
    const bg = l.style.background?.toLowerCase();
    if (c && map.has(c)) style.color = map.get(c)!;
    if (bg && map.has(bg)) style.background = map.get(bg)!;
    if (Object.keys(style).length) ops.push({ op: "setStyle", layerId: l.id, style });
  }
  const ground = map.get(design.background.color.toLowerCase());
  const logoChanged = prev.logo_asset !== next.logo_asset || prev.logo_asset_inverse !== next.logo_asset_inverse;
  const logo = logoChanged && !!next.logo_asset && design.layers.some((l) => l.role === "logo" && l.kind === "image" && l.visible);
  return { ops, ...(ground ? { background: ground } : {}), logo };
}

/**
 * Compose: analysis + assets → template variables and bindings (contracts §4). Pure functions, no I/O,
 * except readTemplate/hashTemplate. Binding is driven by template.json `source` hints so any template that
 * follows the contracts (B3's real one or the stand-in) works:
 *   brief.approved_copy.<f>[.<k>] | brand.colors.<k> | params.<k> | analysis.<path> | asset_role:<role> | derived:<name>
 * Variables without a hint fall back to the standard ids of contracts §4.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ASPECTS, TemplateSpec, brandScopedCopy, listLabels, motionProfile, type AspectRatio, type Asset, type Manifest, type VariableValue } from "@ripple/core";
import { similarity, type LayerAnalysis } from "./analysis";
import { badgeCopy } from "./badge";

/** Fallback source hints by variable id (standard ids + this workflow's extras). */
export const DEFAULT_SOURCES: Record<string, string> = {
  headline: "brief.approved_copy.headline",
  subhead: "brief.approved_copy.subhead",
  body: "brief.approved_copy.body",
  cta_text: "brief.approved_copy.cta_text",
  cta_url: "brief.approved_copy.cta_url",
  offer: "brief.approved_copy.offer",
  disclosure: "brief.approved_copy.disclosure",
  signoff: "brief.approved_copy.extra.signoff",
  // The brand's tagline when the copy has none (copy extra.tagline overrides per project).
  end_tagline: "brand.tagline",
  brand_primary: "brand.colors.primary",
  brand_secondary: "brand.colors.secondary",
  brand_accent: "brand.colors.accent",
  brand_background: "brand.colors.background",
  brand_text: "brand.colors.text",
  treatment: "params.treatment",
  product_src: "asset_role:product_cutout",
  product_cutout_src: "asset_role:product_cutout",
  background_src: "asset_role:background_plate",
  background_plate_src: "asset_role:background_plate",
  background_alt_src: "asset_role:background_alt",
  background_video_src: "asset_role:background_clip",
  background_clip_src: "asset_role:background_clip",
  scene_1_media: "asset_role:background_plate",
  headline_color: "derived:headline_color",
  copy_scale: "derived:copy_scale",
  palette_1: "analysis.palette[0]",
  palette_2: "analysis.palette[1]",
  palette_3: "analysis.palette[2]",
};

export function getPath(obj: unknown, p: string): unknown {
  let cur: unknown = obj;
  for (const part of p.split(".").flatMap((s) => s.split(/\[(\d+)\]/).filter(Boolean))) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[/^\d+$/.test(part) ? Number(part) : part];
  }
  return cur;
}

/** Latest usable asset of a role (succeeded, not superseded, not invalidated). */
export function assetByRole(m: Manifest, role: string): Asset | undefined {
  return [...m.assets].reverse().find((a) => a.role === role && a.status === "succeeded" && !a.invalidated);
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/** Derived values per aspect. */
export function derived(name: string, m: Manifest, analysis: LayerAnalysis | undefined, aspect: AspectRatio): VariableValue | undefined {
  switch (name) {
    case "headline_color": {
      const c = analysis?.text_blocks.find((t) => t.role === "headline")?.color;
      return c && HEX.test(c) && !isNearWhite(c) ? c.toLowerCase() : m.brand.colors.primary;
    }
    case "copy_scale": {
      const copy = m.brief.approved_copy;
      const chars = [copy.subhead, copy.body, copy.extra.signoff].filter(Boolean).join(" ").length;
      // Space for copy relative to 9:16: the shorter canvases get less room per character.
      const room = { "9:16": 300, "4:5": 240, "1:1": 210 }[aspect];
      const s = chars > room ? Math.sqrt(room / chars) : 1;
      return Math.round(Math.max(0.6, Math.min(1.2, s)) * 100) / 100;
    }
    case "use_bg_video":
      return motionProfile(m.params as Record<string, unknown>) === "reinterpretation" && !!assetByRole(m, "background_clip");
    case "aspect_width":
      return ASPECTS[aspect].width;
    case "aspect_height":
      return ASPECTS[aspect].height;
    default:
      return undefined;
  }
}

function isNearWhite(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  return ((n >> 16) & 255) > 225 && ((n >> 8) & 255) > 225 && (n & 255) > 225;
}

export interface ComposeResult {
  variables: Record<string, VariableValue>;
  aspect_overrides: Partial<Record<AspectRatio, Record<string, VariableValue>>>;
  bindings: Record<string, string>;
  missing: string[];
}

/**
 * Asset roles a template may ask for (contracts: `layer_cutout`, B3's `layer_background`, `background_video`) mapped to
 * the roles this pipeline produces, in preference order. Reinterpretation prefers the alternate background.
 */
export function roleCandidates(role: string, m: Manifest): string[] {
  const reinterp = motionProfile(m.params as Record<string, unknown>) === "reinterpretation";
  switch (role) {
    case "layer_cutout":
    case "product_cutout":
      return ["product_cutout"];
    case "layer_background":
    case "background_plate":
      return reinterp ? ["background_alt", "background_plate"] : ["background_plate"];
    case "background_video":
    case "background_clip":
      return reinterp ? ["background_clip"] : [];
    case "logo":
    case "logo_cutout":
      return ["logo_cutout"];
    default:
      return [role];
  }
}

function bindRole(m: Manifest, role: string): Asset | undefined {
  for (const r of roleCandidates(role, m)) {
    const a = assetByRole(m, r);
    if (a && (a.local_path || a.output_url)) return a;
  }
  return undefined;
}

/**
 * Map the manifest to template variables. Values that differ per aspect (derived:*) go to aspect_overrides,
 * media go to bindings, everything else to variables. Only declared variables are emitted (strict renders).
 * A source that yields nothing falls back to the standard source for that id (DEFAULT_SOURCES).
 */
export function composeVariables(m: Manifest, spec: TemplateSpec, aspects: AspectRatio[]): ComposeResult {
  // Brand-level fields (tagline, website) come from the brand unless the project overrides them; Rippling defaults
  // seeded into a non-Rippling project's copy are no override (core brandScopedCopy).
  m = { ...m, brief: { ...m.brief, approved_copy: brandScopedCopy(m.brief.approved_copy, m.brand) } };
  const full = m.analysis && typeof m.analysis === "object" ? (m.analysis as Record<string, unknown>) : undefined;
  const analysis = (full?.layers as LayerAnalysis | undefined) ?? undefined;
  const out: ComposeResult = { variables: {}, aspect_overrides: {}, bindings: {}, missing: [] };

  const resolve = (source: string, v: TemplateSpec["variables"][number]): unknown => {
    if (source.startsWith("analysis.")) {
      const p = source.slice(9);
      return getPath(full, p) ?? getPath(analysis, p) ?? getPath(analysis, p.replace(/^layers\./, ""));
    }
    // The template only knows the built-in motion profiles; a custom treatment renders with its profile.
    if (source === "params.treatment") return motionProfile(m.params as Record<string, unknown>);
    if (source.startsWith("brief.") || source.startsWith("params.")) return getPath(m, source);
    if (source.startsWith("brand.") && !v.media) return getPath(m, source);
    return undefined;
  };

  for (const v of spec.variables) {
    const sources = [v.source, DEFAULT_SOURCES[v.id]].filter((x): x is string => !!x);
    if (!sources.length) {
      if (v.required) out.missing.push(v.id);
      continue;
    }
    const source = sources[0]!;

    // Media: bind an asset. Brand media (logo) prefer the static's own keyed logo, else the brand kit (bundle extras).
    if (v.media) {
      const roles = sources.filter((x) => x.startsWith("asset_role:")).map((x) => x.slice(11).split("#")[0]!);
      if (source.startsWith("brand.logo_asset") && !source.includes("inverse")) roles.push("logo_cutout");
      const a = roles.map((r) => bindRole(m, r)).find(Boolean);
      if (a) out.bindings[v.id] = a.id;
      else if (v.required && !source.startsWith("brand.")) out.missing.push(v.id);
      continue;
    }

    if (source.startsWith("derived")) {
      const name = source.startsWith("derived:") && /^derived:[a-z_0-9]+$/.test(source) ? source.slice(8) : v.id;
      for (const aspect of aspects) {
        const val = derived(name, m, analysis, aspect);
        if (val !== undefined) (out.aspect_overrides[aspect] ??= {})[v.id] = val;
      }
      continue;
    }

    let val: unknown;
    for (const src of sources) {
      val = resolve(src, v);
      if (val !== undefined && val !== null) break;
    }
    if (v.type === "color" && (typeof val !== "string" || !HEX.test(val))) val = undefined;
    if (v.type === "number" && typeof val !== "number") val = undefined;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") out.variables[v.id] = val;
    // Unset copy: "" so the template never shows its placeholder (Earbuds) copy for another ad.
    else if (v.type === "string" && sources.some((x) => x.startsWith("brief.") || x.startsWith("analysis."))) {
      if (v.required) out.missing.push(v.id);
      else out.variables[v.id] = "";
    } else if (v.required && v.type !== "color") out.missing.push(v.id);
  }
  fitBadge(out.variables, new Set(spec.variables.map((v) => v.id)));
  return out;
}

/**
 * The round badge only takes a short line (badge.ts): a long offer is shortened ("FREE Earbuds") or dropped from
 * the badge, and the full sentence moves to the end card line (else the body) when that slot is empty.
 */
export function fitBadge(vars: Record<string, VariableValue>, declared: Set<string>): void {
  if (!declared.has("offer") || typeof vars.offer !== "string") return;
  const b = badgeCopy(vars.offer, typeof vars.offer_detail === "string" ? vars.offer_detail : "");
  const full = vars.offer.trim();
  vars.offer = b.offer;
  if (declared.has("offer_detail")) vars.offer_detail = b.detail;
  if (!b.overflow) return;
  const has = (id: string) => typeof vars[id] === "string" && (vars[id] as string).trim() !== "";
  const shown = ["headline", "subhead", "body", "end_line"].some((id) => has(id) && (vars[id] as string).includes(b.overflow.slice(0, 24)));
  if (shown || b.overflow !== full) return; // already on screen, or only the small line overflowed (dropped)
  if (declared.has("end_line") && !has("end_line")) vars.end_line = b.overflow;
  else if (declared.has("body") && !has("body")) vars.body = b.overflow;
}

/**
 * Plain-language compose failure for the ids composeVariables reported missing. Copy first (the user can fix it on
 * the Copy tab), then anything else (a media layer the generate stage did not produce).
 */
export function composeErrorMessage(missing: string[], spec: Pick<TemplateSpec, "variables">): string {
  const byId = new Map(spec.variables.map((v) => [v.id, v]));
  const label = (id: string) => byId.get(id)?.label ?? id.replace(/_/g, " ");
  const isCopy = (id: string) => {
    const v = byId.get(id);
    return !!v && !v.media && v.type === "string" && (v.source ?? DEFAULT_SOURCES[id] ?? "").startsWith("brief.");
  };
  const copy = missing.filter(isCopy).map(label);
  const other = missing.filter((id) => !isCopy(id)).map(label);
  const parts: string[] = [];
  if (copy.length) parts.push(`Add ${copy.length > 1 ? "the" : "a"} ${listLabels(copy)} on the Copy tab: the video can't be built without ${copy.length > 1 ? "them" : "it"}.`);
  if (other.length) parts.push(`${listLabels(other)} ${other.length > 1 ? "are" : "is"} missing: run Generate again to produce ${other.length > 1 ? "them" : "it"}.`);
  return parts.join(" ");
}

/** Per approved-copy field: best matching text block in the analysis (proof that the static's copy is preserved). */
export function copyCheck(m: Manifest, analysis: LayerAnalysis): { field: string; approved: string; best_match: string; similarity: number }[] {
  const copy = m.brief.approved_copy;
  const fields: [string, string | undefined][] = [
    ["headline", copy.headline], ["subhead", copy.subhead], ["body", copy.body], ["signoff", copy.extra.signoff], ["disclosure", copy.disclosure],
  ];
  return fields
    .filter((f): f is [string, string] => !!f[1])
    .map(([field, approved]) => {
      approved = approved.replace(/\*/g, "");
      let best = { text: "", s: 0 };
      for (const t of analysis.text_blocks) {
        const s = similarity(approved, t.text);
        if (s > best.s) best = { text: t.text, s };
      }
      return { field, approved, best_match: best.text, similarity: Math.round(best.s * 1000) / 1000 };
    });
}

export async function readTemplate(dir: string): Promise<TemplateSpec> {
  return TemplateSpec.parse(JSON.parse(await fs.readFile(path.join(dir, "template.json"), "utf8")));
}

/** sha256 over the template folder (sorted relative paths + bytes; hidden files skipped). */
export async function hashTemplate(dir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (d: string) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "__MACOSX") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else files.push(p);
    }
  };
  await walk(dir);
  const h = createHash("sha256");
  for (const f of files.map((f) => path.relative(dir, f).split(path.sep).join("/")).sort()) {
    h.update(f + "\0");
    h.update(await fs.readFile(path.join(dir, f)));
  }
  return h.digest("hex");
}

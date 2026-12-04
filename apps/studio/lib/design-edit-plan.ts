/**
 * Prompt-on-selection edits for design-doc projects (browser-safe, pure). A prompt about a selection (layer ids, or a
 * marquee rect in one format family) goes to an LLM that answers with a typed intent (ported from Ad Maker's
 * design-chat: design ops and/or media requests). `planEdit` then routes that intent deterministically:
 *
 *   text / style / layout / visibility → design ops (free, instant)
 *   logo layer + a quality prompt         → brand logo swap: the brand kit's master logo file (free), or a Topaz
 *                                            upscale of the current logo when the brand has no logo file. Creative
 *                                            logo prompts ("make the logo gold") still go to the image edit below.
 *   image layer (logo, product, character) → image edit of the layer's source (fal-ai/nano-banana-pro/edit),
 *                                            cropped to the marquee when one is given → replaceSrc
 *   background plate (region)             → masked edit of the plate (the rect is stored as a "mask" asset) → replaceSrc
 *   video layer                           → H3 image-to-video regenerate with the note → replaceSrc
 *   audio (vo / music / sfx)              → the existing regenerate path with the note → setAudio
 *
 * Nothing runs here: the server stores the plan as a proposal and executes it only on Apply (lib/design-edit.ts).
 */
import { z } from "zod";
import {
  DESIGN_FAMILIES,
  DESIGN_SIZES,
  applyDesignOps,
  resolveSize,
  scopeOpsToSize,
  describeDesignOp,
  designOpSchema,
  familyFor,
  isDustLayer,
  renderOrder,
  resolveVariant,
  type CampaignDesign,
  type DesignFamily,
  type DesignLayer,
  type DesignOp,
  type DesignSize,
} from "@ripple/design";
import type { ActionCost } from "./chat-actions";

export const IMAGE_EDIT_ENDPOINT = "fal-ai/nano-banana-pro/edit";
/** fal pricing API (2026-12-01): nano-banana-pro/edit $0.15 per image, minimax/h3-max/image-to-video $0.05 per second. */
export const IMAGE_EDIT_USD = 0.15;
export const H3_USD_PER_S = 0.05;
/** Same upscaler STM uses (pipelines/static-to-motion/models.json `upscale`), ~$0.08 per call there. */
export const LOGO_UPSCALE_ENDPOINT = "topaz/upscale/image/precision";
export const LOGO_UPSCALE_USD = 0.08;
export const DESIGN_EDIT_PROMPT_VERSION = "ripple-design-edit-2026-12-01.1";

// ---------------------------------------------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------------------------------------------

const pct = z.number().finite().min(-50).max(200);
export const EditRect = z.object({ x: pct, y: pct, w: z.number().finite().gt(0).max(200), h: z.number().finite().gt(0).max(200) });
export type EditRect = z.infer<typeof EditRect>;

/** The exact size being edited (per-size editor); layout ops then land in that size only, unless `allSizes` lists the sizes to carry them to. */
const sizeSel = { size: z.enum(DESIGN_SIZES).optional(), allSizes: z.array(z.enum(DESIGN_SIZES)).max(4).optional() };
export const EditSelection = z.union([
  z.object({ layerIds: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)).max(64), family: z.enum(DESIGN_FAMILIES).optional(), ...sizeSel }).strict(),
  z.object({ rect: EditRect, family: z.enum(DESIGN_FAMILIES), t: z.number().finite().min(0).max(600).optional(), ...sizeSel }).strict(),
]);
export type EditSelection = z.infer<typeof EditSelection>;

export const EditRequest = z.object({ prompt: z.string().trim().min(1).max(1200), selection: EditSelection });
export type EditRequest = z.infer<typeof EditRequest>;

const area = (b: { w: number; h: number }) => Math.max(0, b.w) * Math.max(0, b.h);
export function intersect(a: EditRect, b: EditRect): EditRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** Visible layers a marquee touches (frame percent of the family's frame), topmost first. */
export function layersInRect(layers: readonly DesignLayer[], rect: EditRect, hidden: ReadonlySet<string> = new Set()): string[] {
  return renderOrder(layers)
    .reverse()
    .filter((l) => l.visible && !hidden.has(l.id) && intersect(l.box, rect))
    .map((l) => l.id);
}

/** Families a design can show (its own frame first, then its variants). */
export function familiesOf(design: CampaignDesign): DesignFamily[] {
  const self = familyFor(design.base.width, design.base.height);
  return [self, ...DESIGN_FAMILIES.filter((f) => f !== self && design.variants[f])];
}

export interface ResolvedSelection {
  family: DesignFamily;
  /** Per-size editor: the exact size the selection was made in (boxes / rect are percent of that frame). */
  size?: DesignSize;
  allSizes?: DesignSize[];
  layerIds: string[];
  rect?: EditRect;
  t?: number;
}

/** The design as one size (per-size editor) or one family (legacy) shows it. */
export function viewOf(design: CampaignDesign, family: DesignFamily, size?: DesignSize): CampaignDesign {
  return size ? resolveSize(design, size) : resolveVariant(design, family);
}

export function resolveSelection(design: CampaignDesign, sel: EditSelection): ResolvedSelection {
  const fams = familiesOf(design);
  const family = sel.family && fams.includes(sel.family) ? sel.family : fams[0]!;
  const sized = sel.size ? { size: sel.size, ...(sel.allSizes?.length ? { allSizes: sel.allSizes } : {}) } : {};
  if ("rect" in sel) {
    const view = viewOf(design, family, sel.size);
    return { family, ...sized, layerIds: layersInRect(view.layers, sel.rect), rect: sel.rect, t: sel.t };
  }
  const known = new Set(design.layers.map((l) => l.id));
  return { family, ...sized, layerIds: sel.layerIds.filter((id) => known.has(id)) };
}

// ---------------------------------------------------------------------------------------------------------------
// Intent (LLM output)
// ---------------------------------------------------------------------------------------------------------------

export const MediaRequest = z.object({
  /** image: edit a picture layer's own media; background: the plate; footage: a video layer; vo/music/sfx: a sound track. */
  role: z.enum(["image", "background", "footage", "vo", "music", "sfx"]),
  layerId: z.string().max(48).optional(),
  audioId: z.string().max(48).optional(),
  /** Edit instruction for the generator, concrete and visual. */
  prompt: z.string().min(1).max(2000),
});
export type MediaRequest = z.infer<typeof MediaRequest>;

export const DesignEditIntent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("edit"),
    ops: z.array(z.unknown()).max(64).default([]),
    media: z.array(MediaRequest).max(4).default([]),
    reply: z.string().max(600).default(""),
  }),
  z.object({ kind: z.literal("question"), reply: z.string().max(1200) }),
]);
export type DesignEditIntent = z.infer<typeof DesignEditIntent>;

// ---------------------------------------------------------------------------------------------------------------
// Plan (routing)
// ---------------------------------------------------------------------------------------------------------------

export type EditRoute = "design_ops" | "image_edit" | "logo_swap" | "logo_upscale" | "plate_edit" | "video_regenerate" | "audio_regenerate";

export type MediaJob =
  /** `keep` replaces the default "keep everything else, letter for letter" clause (e.g. a rebrand that must remove marks). */
  | { type: "image_edit"; layerId: string; assetId: string; prompt: string; family: DesignFamily; size?: DesignSize; crop?: EditRect; keep?: string }
  /** Replace the logo with the brand kit's master file; plum vs inverse is picked from the measured backing on apply. */
  | { type: "logo_swap"; layerId: string; assetId: string; family: DesignFamily; size?: DesignSize }
  | { type: "logo_upscale"; layerId: string; assetId: string }
  | { type: "plate_edit"; layerId: string; assetId: string; prompt: string; family: DesignFamily; size?: DesignSize; rect?: EditRect; keep?: string }
  | { type: "video_regenerate"; layerId: string; assetId: string; note: string }
  | { type: "audio_regenerate"; audioId: string; assetId: string; note: string };

export interface PlanItem {
  route: EditRoute;
  label: string;
  cost: ActionCost;
}

export interface EditPlan {
  /** Primary route (the paid one when there is one). */
  route: EditRoute | "none";
  routes: EditRoute[];
  summary: string;
  reply: string;
  ops: DesignOp[];
  jobs: MediaJob[];
  items: PlanItem[];
  cost: ActionCost;
  /** Model output that could not be used (shown, never applied). */
  rejected: string[];
}

/** What the planner needs to know about the project's media. */
export interface PlanAsset {
  id: string;
  kind: string;
  role: string;
  can_regenerate: boolean;
  cost_usd?: number;
  duration_s?: number;
}

const usd = (n: number) => Math.round(n * 100) / 100;
const short = (s: string, n = 48) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const STYLE_WORDS: Record<string, string> = { fontSize: "size", fontWeight: "weight", fontFamily: "font", color: "colour", background: "fill", textAlign: "alignment", textTransform: "case", letterSpacing: "spacing", lineHeight: "line height" };

/** Human label for a proposed op, with before → after for style values. */
export function describeOp(op: DesignOp, design: CampaignDesign): string {
  if (op.op !== "setStyle") return describeDesignOp(op);
  const layer = design.layers.find((l) => l.id === op.layerId);
  const parts = Object.entries(op.style).map(([k, v]) => {
    const before = (layer?.style as Record<string, unknown> | undefined)?.[k];
    const word = STYLE_WORDS[k] ?? k;
    return v === null ? `reset ${word}` : before !== undefined ? `${word} ${String(before)} → ${String(v)}` : `${word} ${String(v)}`;
  });
  return `${op.layerId}: ${parts.join(", ")}`;
}

/** The plate: an explicit plate role, else the lowest full-bleed picture layer. */
export function plateLayer(design: CampaignDesign): DesignLayer | null {
  const pics = renderOrder(design.layers).filter((l) => l.kind === "image" || l.kind === "video");
  return pics.find((l) => l.role === "plate") ?? pics.find((l) => l.box.w >= 95 && l.box.h >= 95) ?? null;
}

/** A marquee crop for a layer: only when the rect covers a real part (not ~all) of the layer. */
function cropFor(layer: DesignLayer, rect: EditRect | undefined): EditRect | undefined {
  if (!rect) return undefined;
  const hit = intersect(layer.box, rect);
  if (!hit) return undefined;
  return area(hit) / area(layer.box) < 0.85 ? hit : undefined;
}

const QUALITY_WORDS =
  /\b(crisp(er|en|ness)?|sharp(er|en|ness)?|clean(er|\s+up)?|clear(er)?|blurr?y|blur|fuzzy|soft|pixel(l)?ated|pixel(s|y)?|jagged|jaggies|low[- ]?res|hi(gh(er)?)?[- ]?res(olution)?|better quality|higher quality|quality|upscale|up-?res|grainy|noisy|artifacts?|smudged?|muddy|ghost(ed|ing)?|doubled|squashed|stretched|distorted|fix|broken|wrong|proper|correct|original|official|real)\b/i;
const CREATIVE_WORDS =
  /\b(gold(en)?|silver|chrome|metal(lic)?|neon|glow(ing|y)?|shin(e|y)|sparkl\w*|gradient|colou?r(ed|ful)?|red|orange|yellow|green|blue|purple|pink|black|white|plum|rainbow|3d|emboss(ed)?|outline|shadow|texture|style|stylis|styliz|cartoon|hand[- ]?drawn|retro|vintage|animate|rotate|tilt|add|replace with|turn (it )?into|bigger|smaller|move|wave|flag|festive|christmas|holiday)\w*/i;

/**
 * A logo prompt that asks for a cleaner reproduction of the SAME mark (crisper, sharper, de-blur, fix the
 * squashed logo...), not a creative change of it. Those never go to a generative edit: a model redraws the
 * wordmark and squashes or ghosts it, while the brand kit already holds the master file.
 */
export function isLogoQualityPrompt(prompt: string): boolean {
  const t = prompt.toLowerCase();
  return QUALITY_WORDS.test(t) && !CREATIVE_WORDS.test(t);
}

export function planEdit(opts: {
  design: CampaignDesign;
  selection: ResolvedSelection;
  intent: DesignEditIntent;
  assets: readonly PlanAsset[];
  /** The user's own words (logo quality routing reads them; the LLM's media prompt is a rewrite). */
  request?: string;
  /** The project's brand has a logo file in its kit (swap); otherwise a quality prompt upscales the current logo. */
  brandLogo?: boolean;
}): EditPlan {
  const { design, selection, assets } = opts;
  let intent = opts.intent;
  const rejected: string[] = [];
  const items: PlanItem[] = [];
  const ops: DesignOp[] = [];
  const jobs: MediaJob[] = [];
  const targets = new Set(selection.layerIds);
  const view = viewOf(design, selection.family, selection.size);
  const layerById = new Map(design.layers.map((l) => [l.id, l] as const));
  const viewById = new Map(view.layers.map((l) => [l.id, l] as const));
  const assetById = new Map(assets.map((a) => [a.id, a] as const));
  const touched = (op: DesignOp): string | null => ("layerId" in op ? (op.layerId ?? null) : null);

  // 0. Logo quality ("make the logo crisper"): the selected logo layers get the brand's master file (or an
  // upscale), whatever the model proposed for them. Other ops / media in the intent still apply.
  const logoQuality = opts.request !== undefined && isLogoQualityPrompt(opts.request);
  const logoLayers = logoQuality
    ? [...targets].map((id) => layerById.get(id)).filter((l): l is DesignLayer => !!l && l.kind === "image" && l.role === "logo")
    : [];
  const logoIds = new Set(logoLayers.map((l) => l.id));
  if (logoIds.size) {
    if (intent.kind === "question") intent = { kind: "edit", ops: [], media: [], reply: "" };
    const onLogo = (lid: string | undefined) => !!lid && logoIds.has(lid);
    intent = {
      ...intent,
      // A rewrite of the mark's style by the model (a filter, a blend) is replaced by the swap.
      ops: intent.ops.filter((o) => !onLogo((o as { layerId?: string })?.layerId)),
      // Picture requests that do not name another layer were about the logo too (a marquee also catches the plate).
      media: intent.media.filter((m) => !((m.role === "image" || m.role === "background") && (!m.layerId || onLogo(m.layerId)))),
    };
    for (const layer of logoLayers) {
      const assetId = layer.src?.revisionId;
      if (!assetId || !assetById.has(assetId)) {
        rejected.push(`${layer.id}: its media is still generating`);
        continue;
      }
      if (opts.brandLogo) {
        jobs.push({ type: "logo_swap", layerId: layer.id, assetId, family: selection.family, ...(selection.size ? { size: selection.size } : {}) });
        items.push({ route: "logo_swap", label: "Swap in the brand's master logo (brand or inverse colourway, picked from the backing)", cost: { kind: "free", usd: 0, note: "brand kit file · no generation" } });
      } else {
        jobs.push({ type: "logo_upscale", layerId: layer.id, assetId });
        items.push({ route: "logo_upscale", label: "Upscale the logo (Topaz, keeps the exact mark)", cost: { kind: "paid", usd: LOGO_UPSCALE_USD, note: "Topaz upscale" } });
      }
    }
  }
  const reply = intent.reply || (jobs.length ? (opts.brandLogo ? "Swaps in the brand's master logo file (free)." : "Upscales the logo without redrawing it.") : "");
  if (intent.kind === "question") return { route: "none", routes: [], summary: intent.reply, reply, ops, jobs, items, cost: { kind: "free", usd: 0, note: "nothing to change" }, rejected };

  // 1. Design ops: validated one by one against the design (an invalid op never reaches the proposal).
  let working = design;
  for (const raw of intent.ops) {
    const parsed = designOpSchema.safeParse(raw);
    if (!parsed.success) {
      rejected.push(`ignored an invalid op (${(raw as { op?: string })?.op ?? "unknown"}): ${parsed.error.issues[0]?.message ?? "bad shape"}`);
      continue;
    }
    let op = parsed.data;
    if (op.op === "setLayerMedia" || op.op === "addAudio" || op.op === "setPlateBrief") {
      rejected.push(`${op.op}: not available from a prompt`);
      continue;
    }
    const lid = touched(op);
    if (lid && targets.size && !targets.has(lid)) {
      rejected.push(`${op.op} on ${lid}: outside the selection`);
      continue;
    }
    // Per-size editor: layout ops land in the size being edited (or every listed size). Legacy: a move / resize
    // lands in the family being edited (frame percent of that frame).
    if (selection.size) op = scopeOpsToSize([op], selection.size, selection.allSizes)[0]!;
    else if (op.op === "setBox" && !op.family) op = { ...op, family: selection.family };
    try {
      working = applyDesignOps(working, [op]);
      ops.push(op);
    } catch (e) {
      rejected.push(`${op.op}${lid ? ` on ${lid}` : ""}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  if (ops.length) items.push({ route: "design_ops", label: ops.map((o) => describeOp(o, design)).join("; "), cost: { kind: "free", usd: 0, note: "instant · no generation" } });

  // 2. Media requests → one job each.
  const pickLayer = (m: MediaRequest, accept: (l: DesignLayer) => boolean): DesignLayer | null => {
    if (m.layerId) {
      const l = layerById.get(m.layerId);
      return l && accept(l) ? l : null;
    }
    const inSel = [...targets].map((id) => layerById.get(id)!).filter((l) => l && accept(l));
    return renderOrder(inSel).reverse()[0] ?? null;
  };
  for (const m of intent.media) {
    if (m.role === "vo" || m.role === "music" || m.role === "sfx") {
      const track = design.audio.find((a) => (m.audioId ? a.id === m.audioId : a.role === m.role));
      const asset = track ? assetById.get(track.revisionId) : undefined;
      if (!track || !asset) {
        rejected.push(`${m.role}: this design has no ${m.role === "vo" ? "voiceover" : m.role} track to change`);
        continue;
      }
      if (!asset.can_regenerate) {
        rejected.push(`${m.role}: ${asset.id} is not a generated file, so it cannot be regenerated`);
        continue;
      }
      jobs.push({ type: "audio_regenerate", audioId: track.id, assetId: asset.id, note: m.prompt });
      items.push({ route: "audio_regenerate", label: `Regenerate the ${m.role === "vo" ? "voiceover" : m.role}: ${short(m.prompt)}`, cost: { kind: "paid", usd: usd(asset.cost_usd ?? 0.1), note: "new generation" } });
      continue;
    }
    let layer: DesignLayer | null;
    if (m.role === "background") {
      const plate = plateLayer(design);
      layer = m.layerId ? pickLayer(m, (l) => l.kind === "image" || l.kind === "video") : plate;
    } else if (m.role === "footage") {
      layer = pickLayer(m, (l) => l.kind === "video");
    } else {
      layer = pickLayer(m, (l) => l.kind === "image" || l.kind === "video");
    }
    if (!layer) {
      rejected.push(`${m.role}: no ${m.role === "footage" ? "video" : "picture"} layer in the selection to change`);
      continue;
    }
    const assetId = layer.src?.revisionId;
    const asset = assetId ? assetById.get(assetId) : undefined;
    if (!assetId || !asset) {
      rejected.push(`${layer.id}: its media is still generating`);
      continue;
    }
    if (layer.kind === "video") {
      if (!asset.can_regenerate) {
        rejected.push(`${layer.id}: this clip was not generated here, so it cannot be regenerated`);
        continue;
      }
      if (jobs.some((j) => "layerId" in j && j.layerId === layer!.id)) continue;
      jobs.push({ type: "video_regenerate", layerId: layer.id, assetId, note: m.prompt });
      const secs = asset.duration_s ?? 5;
      items.push({ route: "video_regenerate", label: `Regenerate the ${layer.role} clip (H3 image-to-video): ${short(m.prompt)}`, cost: { kind: "paid", usd: usd(asset.cost_usd ?? H3_USD_PER_S * secs), note: `${Math.round(secs)} s of H3` } });
      continue;
    }
    if (jobs.some((j) => "layerId" in j && j.layerId === layer!.id)) continue;
    const isPlate = m.role === "background" || layer.role === "plate" || layer.id === plateLayer(design)?.id;
    const box = viewById.get(layer.id)?.box ?? layer.box;
    if (isPlate) {
      const rect = selection.rect ? (intersect(box, selection.rect) ?? undefined) : undefined;
      jobs.push({ type: "plate_edit", layerId: layer.id, assetId, prompt: m.prompt, family: selection.family, ...(selection.size ? { size: selection.size } : {}), ...(rect ? { rect } : {}) });
      items.push({ route: "plate_edit", label: `${rect ? "Masked edit of the background region" : "Edit the background"}: ${short(m.prompt)}`, cost: { kind: "paid", usd: IMAGE_EDIT_USD, note: "Nano Banana Pro edit" } });
    } else {
      const crop = cropFor({ ...layer, box }, selection.rect);
      jobs.push({ type: "image_edit", layerId: layer.id, assetId, prompt: m.prompt, family: selection.family, ...(selection.size ? { size: selection.size } : {}), ...(crop ? { crop } : {}) });
      items.push({ route: "image_edit", label: `Edit the ${layer.role} image${crop ? " (marqueed part)" : ""}: ${short(m.prompt)}`, cost: { kind: "paid", usd: IMAGE_EDIT_USD, note: "Nano Banana Pro edit" } });
    }
  }

  const routes = [...new Set(items.map((i) => i.route))];
  const paid = usd(items.reduce((s, i) => s + i.cost.usd, 0));
  const cost: ActionCost = paid > 0 ? { kind: "paid", usd: paid, note: `≈$${paid.toFixed(2)} in fal generation` } : { kind: "free", usd: 0, note: items.length ? "Free · instant" : "nothing to change" };
  const paidRoute = items.find((i) => i.cost.usd > 0)?.route;
  const route = paidRoute ?? routes.find((r) => r !== "design_ops") ?? routes[0] ?? "none";
  const summary = items.length ? items.map((i) => i.label).join(" · ") : rejected.length ? "Nothing I can apply from that." : reply || "Nothing to change.";
  return { route, routes, summary, reply, ops, jobs, items, cost, rejected };
}

// ---------------------------------------------------------------------------------------------------------------
// Prompt (ported from Ad Maker's design-chat.ts, reduced to one document + a selection)
// ---------------------------------------------------------------------------------------------------------------

const r1 = (n: number) => Math.round(n * 10) / 10;
const fmtBox = (b: { x: number; y: number; w: number; h: number }) => `x${r1(b.x)} y${r1(b.y)} w${r1(b.w)} h${r1(b.h)}`;

function styleNote(l: DesignLayer): string {
  const s = l.style;
  const parts: string[] = [];
  if (s.fontFamily) parts.push(s.fontFamily);
  if (s.fontWeight) parts.push(`w${s.fontWeight}`);
  if (s.fontSize !== undefined) parts.push(`size ${r1(s.fontSize)}`);
  if (s.color) parts.push(`color ${s.color}`);
  if (s.background) parts.push(`bg ${short(s.background, 60)}`);
  if (s.textTransform && s.textTransform !== "none") parts.push(s.textTransform);
  if (s.textAlign) parts.push(`align ${s.textAlign}`);
  return parts.join(", ");
}

/** Compact, model-facing description of the design: layers with role, kind, text/media, box per family, style. */
export function summarizeDesign(design: CampaignDesign, assets: readonly PlanAsset[]): string {
  const families = familiesOf(design);
  const resolved = new Map(families.map((f) => [f, resolveVariant(design, f)] as const));
  const assetById = new Map(assets.map((a) => [a.id, a] as const));
  const lines: string[] = [];
  lines.push(`frames: ${families.map((f) => `${f} ${resolved.get(f)!.base.width}×${resolved.get(f)!.base.height}`).join(", ")}; duration ${r1(design.duration)} s`);
  lines.push(`mechanism: ${design.mechanism}; background colour ${design.background.color}`);
  lines.push(`fonts declared: ${[...new Set(design.fonts.map((f) => f.family))].join(", ") || "(none: generic sans-serif / serif only)"}`);
  lines.push("layers (id | role | kind | z | text or media | box per family | style):");
  for (const l of renderOrder(design.layers)) {
    const boxes = families
      .map((f) => {
        const rl = resolved.get(f)!.layers.find((x) => x.id === l.id)!;
        return `${f}: ${rl.visible ? fmtBox(rl.box) : "hidden"}`;
      })
      .join(" · ");
    const a = l.src?.revisionId ? assetById.get(l.src.revisionId) : undefined;
    const what = l.kind === "text" ? `"${(l.text ?? "").replace(/\s+/g, " ").slice(0, 140)}"` : a ? `media ${a.role} (${a.kind}${a.can_regenerate ? ", regenerable" : ""})` : "media";
    const dust = isDustLayer(l) ? " (decoration)" : "";
    lines.push(`- ${l.id} | ${l.role} | ${l.kind} | z${l.z}${dust}${l.visible ? "" : " | HIDDEN"} | ${what} | ${boxes}${styleNote(l) ? ` | ${styleNote(l)}` : ""}`);
  }
  lines.push(`audio: ${design.audio.length ? design.audio.map((t) => `${t.id} (${t.role})`).join("; ") : "(none)"}`);
  return lines.join("\n");
}

export function selectionNote(design: CampaignDesign, sel: ResolvedSelection): string {
  const names = sel.layerIds.map((id) => {
    const l = design.layers.find((x) => x.id === id);
    return l ? `${l.id} (${l.role}, ${l.kind})` : id;
  });
  if (sel.rect) {
    return `a MARQUEE region ${fmtBox(sel.rect)} (percent of the ${sel.family} frame${sel.t !== undefined ? `, at ${r1(sel.t)} s` : ""}). Layers under it, topmost first: ${names.join(", ") || "(none)"}. A visual change inside the region ("add a plant here", "remove this", "make it brighter") is media on the topmost picture layer the user means; for the background plate use role "background".`;
  }
  return names.length ? `the selected layer${names.length > 1 ? "s" : ""} ${names.join(", ")} in the ${sel.family} frame. Change only ${names.length > 1 ? "these layers" : "this layer"}.` : `the whole design (${sel.family} frame).`;
}

export function designEditSystemPrompt(): string {
  return `You are the art director's hands inside an ad design editor. The user selected part of a HyperFrames ad design (layers, or a marquee region) and typed a correction. Turn it into an exact, minimal edit. The app shows your edit as a proposal with its cost; it runs when the user presses Apply. Output ONLY JSON, one of:

1. {"kind":"edit","ops":[DESIGN_OP,...],"media":[MEDIA,...],"reply":string}
2. {"kind":"question","reply":string}   // genuinely ambiguous or impossible (rare)

DESIGN_OP (free, instant; layer ids are the ids listed):
- {"op":"setText","layerId":ID,"text":"..."}
- {"op":"setStyle","layerId":ID,"style":{...}}   // merge; a key set to null is removed. Keys: fontFamily (a declared font or sans-serif/serif), fontWeight 100–900, fontSize (% of the frame's short side), lineHeight, letterSpacing (em), textTransform none|uppercase|lowercase|capitalize, textAlign left|center|right, verticalAlign top|middle|bottom, color ("#RRGGBB" / rgba()), background (colour or linear-gradient(...)), borderRadius, padding, textShadow ("0 0.3cqmin 1cqmin rgba(0,0,0,0.6)"), boxShadow
- {"op":"setBox","layerId":ID,"box":{"x"?,"y"?,"w"?,"h"?},"family":"square"|"tall"|"landscape"}   // frame percent of that family's frame, top-left origin; use the family being edited
- {"op":"setVisible","layerId":ID,"visible":false}
- {"op":"setRotation","layerId":ID,"rotation":deg}
- {"op":"setZ","layerId":ID,"z":int}
- {"op":"setEnterExit","layerId":ID,"enter":{"preset":P,"at":s,"dur":s,"ease":E}|null,"exit":{...}|null}   // enter presets: fade rise slide-left slide-right slide-up scale-in pop wipe blur-in type-on fly-left fly-right fly-up fly-down wipe-up wipe-down iris zoom-out spin-in focus-in words-up lines-up words-pop words-blur none (words-*/lines-up: text only, dur = whole reveal); exit: fade sink slide-left slide-right slide-down scale-out pop-out wipe blur-out none; eases: linear in out in-out expo-out back-out elastic-out circ-out
- {"op":"setAudio","id":AUDIO_ID,"audio":{"volume"?:0–1.5,"start"?:s,"fadeIn"?:s,"fadeOut"?:s}}

MEDIA (paid generation on fal; the app edits the CURRENT picture, so write an edit instruction, not a new scene):
- {"role":"image","layerId":ID,"prompt":string}        // change the picture of an image layer (logo cutout, product, character): "make the logo crisper", "make the bottle red". Prompt = what to change and what to keep ("sharpen the edges and lettering, keep the exact design, colours and proportions").
- {"role":"background","prompt":string}               // change the background plate, or the marqueed region of it ("add a potted plant", "remove the cup", "warmer light"). Describe only what changes in that region; the app keeps everything outside it.
- {"role":"footage","layerId":ID,"prompt":string}     // regenerate a video layer's clip with this change (camera / subject motion)
- {"role":"vo"|"music"|"sfx","prompt":string}         // regenerate a sound track with this note

Rules — follow exactly:
- Touch only what the user selected and mentioned. Minimal ops. Never change copy, media or layout that was not asked for.
- Typography, colour, size, position, visibility, wording → DESIGN_OP, never media. Legibility fixes are style ops.
- Picture content (sharper, cleaner, different object, add/remove something in the picture) → MEDIA.
- Position words ("a bit higher") ≈ 3–6 % moves; "bigger"/"smaller" ≈ ×1.15 / ×0.87 on fontSize (text) or w and h (other layers, keep the centre); "much" ≈ ×1.35. Keep layers inside the frame with ~4 % margin.
- Colour words → exact hex; use the design's existing colours for "brand colour".
- Text changes keep the user's exact words and capitalisation of quoted copy.
- "reply": one short sentence saying what will change (future tense is fine: it runs on Apply).`;
}

export function designEditUserPrompt(opts: { design: CampaignDesign; selection: ResolvedSelection; assets: readonly PlanAsset[]; request: string; palette?: string }): string {
  return `${opts.palette ? `Brand palette: ${opts.palette}\n\n` : ""}Target: ${selectionNote(opts.design, opts.selection)}

Design document (editing the ${opts.selection.family} frame):
<project_data>
${summarizeDesign(opts.design, opts.assets)}
</project_data>

Request:
<project_data>
${opts.request}
</project_data>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Mock intent (RIPPLE_BACKEND=mock): deterministic stand-in so the flow works without fal.
// ---------------------------------------------------------------------------------------------------------------

export function mockIntent(design: CampaignDesign, sel: ResolvedSelection, prompt: string): DesignEditIntent {
  const t = prompt.toLowerCase();
  const top = sel.layerIds.map((id) => design.layers.find((l) => l.id === id)!).filter(Boolean);
  const text = top.find((l) => l.kind === "text");
  const pic = top.find((l) => l.kind === "image" || l.kind === "video");
  const ops: unknown[] = [];
  const media: MediaRequest[] = [];
  if (text && /bigger|larger|smaller|tiny|huge/.test(t)) {
    const f = /smaller|tiny/.test(t) ? 0.87 : 1.15;
    ops.push({ op: "setStyle", layerId: text.id, style: { fontSize: Math.round((text.style.fontSize ?? 4) * f * 100) / 100 } });
  } else if (text && /(white|black|red|yellow)/.test(t)) {
    const hex = { white: "#FFFFFF", black: "#000000", red: "#E5383B", yellow: "#FFD400" }[/(white|black|red|yellow)/.exec(t)![1] as "white"];
    ops.push({ op: "setStyle", layerId: text.id, style: { color: hex } });
  } else if (text && /hide|remove/.test(t)) {
    ops.push({ op: "setVisible", layerId: text.id, visible: false });
  } else if (sel.rect && (!pic || pic.id === plateLayer(design)?.id || /\b(add|remove|background|behind|sky|floor|wall)\b/.test(t))) {
    media.push({ role: "background", prompt });
  } else if (pic) {
    media.push({ role: pic.kind === "video" ? "footage" : "image", layerId: pic.id, prompt });
  }
  if (!ops.length && !media.length) return { kind: "question", reply: "In mock mode I can resize, recolour or hide text, or edit a picture layer; try “make the headline bigger”." };
  return { kind: "edit", ops, media, reply: media.length ? "Edits that picture (mock: a tinted copy, no fal call)." : "A free design change." };
}

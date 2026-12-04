/**
 * Design-doc checks that need no render (free, deterministic, no fal calls):
 *
 *  - `ensureLegibleDesign(m, o)`: the legibility pass (design-grounds legibilityPass) on a project's master design:
 *    every text layer reads on the pixels actually behind it (texture counts), else a readable ink, else a backing
 *    panel in a brand colour; reports which logo tone reads where each logo sits. For callers that change colours
 *    or the plate after import (reference recreate → run it after the recolour).
 *  - `qaDesignStill(m, aspect, o)`: QA of one size of a design as composed: planned ink vs what is behind each text /
 *    logo layer (designReviewTarget), the plate fidelity record from generate, and the headless-browser layout audit
 *    of the compiled HTML at the settled time (Hyperframes' own checks + Ripple's: text overflowing its box with the
 *    editor's exact rule, off frame, overlaps). Returns the issues with the review stage's severity policy and the
 *    blocking (high) ones.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ASPECTS, ROOT_FILE, blockingIssues, inkIssues, inspectLayout, layoutQaIssues, policySeverity, repoRoot, type AspectRatio, type Manifest, type QaIssue, type runTool } from "@ripple/core";
import { applyDesignOps, campaignDesignSchema, compileDesign, compiledAssetsFor, fitRepairOps, resolveSize, RIPPLE_SIZES, type CampaignDesign, type DesignOpInput, type FitIssue } from "@ripple/design";
import { designReviewTarget, settledWindow } from "./design-review";
import { minContrast } from "@ripple/core/legibility";
import { imageInk, legibilityPass, loadImg, pickBacking, type GroundLayer, type Img, type LegibilityLayer, type LegibilityResult } from "./design-grounds";
import type { StaticToMotionAnalysis } from "./pipeline";
import type { BBox } from "./analysis";
import { toPixelRect } from "./image";
import { checkPlateFidelity } from "./plate-fidelity";

const fileOf = (m: Manifest, pdir: string, id: string | undefined) => {
  const a = id ? m.assets.find((x) => x.id === id && x.local_path) : undefined;
  return a ? path.join(pdir, a.local_path!) : undefined;
};

export interface EnsureLegibleOptions {
  projectDir: string;
  /** The source's own text colour per layer id (kept when it reads). */
  sourceInks?: Record<string, string | undefined>;
}

export interface EnsureLegibleResult {
  design: CampaignDesign;
  warnings: string[];
  recolored: string[];
  backings: string[];
  logos: LegibilityResult<LegibilityLayer>["logos"];
}

/** The legibility pass on `m.design`'s master layout (see the module comment). Returns the new design. */
export async function ensureLegibleDesign(m: Manifest, o: EnsureLegibleOptions): Promise<EnsureLegibleResult> {
  if (!m.design) throw new Error("this project has no design document");
  const d = m.design;
  const frame = { width: d.base.width, height: d.base.height };
  const plateLayer = d.layers.filter((l) => l.kind === "image" && l.role === "plate" && l.visible).sort((a, b) => a.z - b.z)[0];
  const pf = fileOf(m, o.projectDir, plateLayer?.src?.revisionId);
  const img = pf ? await loadImg(pf, 720).catch(() => undefined) : undefined;
  const logoInks: Record<string, string | undefined> = {};
  for (const l of d.layers) if (l.role === "logo" && l.kind === "image") {
    const f = fileOf(m, o.projectDir, l.src?.revisionId);
    logoInks[l.id] = f ? await imageInk(f).catch(() => undefined) : undefined;
  }
  const res = legibilityPass(d.layers as unknown as LegibilityLayer[], {
    frame, plate: plateLayer && img ? { layer: plateLayer as GroundLayer, img } : undefined, background: d.background.color,
    brand: m.brand.colors, sourceInks: o.sourceInks, logoInks,
  });
  const design = campaignDesignSchema.parse({ ...d, layers: res.layers });
  return { design, warnings: res.warnings, recolored: res.recolored, backings: res.backings, logos: res.logos };
}

// ---------------------------------------------------------------------------
// Repair ops for the studio's master gate

/** Estimated rendered height (px) of `text` wrapped in `boxW` px at `fontPx` (avg glyph ≈ 0.56 em, bold 0.6). */
export function estimateTextHeight(text: string, boxW: number, fontPx: number, lineHeight = 1.2, weight = 400): number {
  const cw = fontPx * (weight >= 600 ? 0.6 : 0.56);
  let lines = 0;
  for (const para of text.split("\n")) {
    let cur = 0;
    lines++;
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const ww = w.length * cw, sp = cur ? cw * 0.5 : 0;
      if (cur && cur + sp + ww > boxW) { lines++; cur = ww; } else cur += sp + ww;
    }
  }
  return lines * fontPx * lineHeight;
}

const sameName = (el: string, l: { id: string; role: string }) => {
  const e = el.toLowerCase().replace(/\s+text$/, "").trim();
  return e === l.id.toLowerCase() || e === l.role.toLowerCase() || e.replace(/\s+/g, "-") === l.id.toLowerCase();
};

/**
 * Deterministic, free repair ops for a design master (studio master gate): applying `ops` with applyDesignOps
 *  - gives every text layer an ink that reads on the pixels behind it, or a backing panel on a busy plate
 *    (legibilityPass, master layout);
 *  - gives a logo whose ink doesn't read on what's behind it (e.g. white logo on a white plate, 1.00:1) a backing
 *    in a colour it reads on, kept under the logo in every size (size-scoped boxes where the reflow moved them);
 *  - shrinks text flagged as overflowing ("fit" issues, matched by element name; plus every size where the estimate
 *    says it still overflows) in small steps, down to 60 %.
 * `applied` = plain-language list of what changed.
 */
export async function ensureDesignLegibility(m: Manifest, o: { projectDir: string; issues?: QaIssue[] }): Promise<{ ops: DesignOpInput[]; applied: string[] }> {
  if (!m.design) return { ops: [], applied: [] };
  const d0 = m.design;
  const ops: DesignOpInput[] = [];
  const applied: string[] = [];
  const res = await ensureLegibleDesign(m, { projectDir: o.projectDir });
  // 1. Text inks + backings (pass renumbered z: replay the new order, then add the backings).
  const before = new Map(d0.layers.map((l) => [l.id, l]));
  for (const l of res.design.layers) {
    const b = before.get(l.id);
    if (!b) continue;
    if (b.z !== l.z) ops.push({ op: "setZ", layerId: l.id, z: l.z });
    if (l.kind === "text" && b.style.color !== l.style.color && l.style.color) ops.push({ op: "setStyle", layerId: l.id, style: { color: l.style.color } });
  }
  for (const id of res.backings) {
    const layer = res.design.layers.find((l) => l.id === id);
    if (layer) ops.push({ op: "addLayer", layer });
  }
  applied.push(...res.warnings);
  let cur = applyDesignOps(d0, ops);

  // 2. Logos that don't read: a backing they read on, under the logo in every size.
  const minSide = Math.min(cur.base.width, cur.base.height);
  // A logo fails when its ink doesn't reach 3:1 on what is behind it in the master OR in any size (the reflow can
  // separate a backing from its logo), exactly as the QA ink check measures it.
  const logoFails = new Set(res.logos.filter((l) => l.reads === false).map((l) => l.id));
  for (const size of RIPPLE_SIZES as readonly AspectRatio[]) {
    const t = await designReviewTarget({ ...m, design: cur }, size, o.projectDir).catch(() => undefined);
    if (t?.inks?.some((c) => c.element === "logo" && c.backings.length && minContrast(c.color, c.backings) < 3)) for (const l of res.logos) logoFails.add(l.id);
  }
  for (const lg of res.logos) {
    const logo = cur.layers.find((l) => l.id === lg.id);
    if (!logo || !logoFails.has(lg.id)) continue;
    const f = fileOf(m, o.projectDir, logo.src?.revisionId);
    const ink = f ? await imageInk(f).catch(() => undefined) : undefined;
    if (!ink) continue;
    const pick = pickBacking(ink, 3, m.brand.colors);
    const pad = (b: { x: number; y: number; w: number; h: number }, W: number, H: number) => {
      const padY = b.h * 0.45, padX = (padY * H) / W;
      return { x: r3(b.x - padX), y: r3(b.y - padY), w: r3(b.w + 2 * padX), h: r3(b.h + 2 * padY) };
    };
    const existing = cur.layers.find((l) => l.kind === "shape" && (l.id === `${logo.id}-backing` || l.id === "logo-backing"));
    const id = existing?.id ?? `${logo.id}-backing`;
    const box = pad(logo.box, cur.base.width, cur.base.height);
    const top = Math.max(...cur.layers.map((l) => l.z));
    const hPx = (box.h / 100) * cur.base.height;
    const style = { background: pick.background, borderRadius: r3(Math.min(100, (hPx / 2 / minSide) * 100)) };
    const step: DesignOpInput[] = existing
      ? [{ op: "setBox", layerId: id, box }, { op: "setStyle", layerId: id, style }, { op: "setVisible", layerId: id, visible: true }, { op: "setZ", layerId: id, z: top + 1 }, { op: "setZ", layerId: logo.id, z: top + 2 }]
      : [{ op: "addLayer", layer: { id, role: "shape", kind: "shape", z: top + 1, box, visible: true, opacity: 1, rotation: 0, style, motion: logo.motion } as never }, { op: "setZ", layerId: logo.id, z: top + 2 }];
    ops.push(...step);
    cur = applyDesignOps(cur, step);
    // Each size: the backing follows the logo's resolved box.
    for (const size of RIPPLE_SIZES) {
      const r = resolveSize(cur, size);
      const L = r.layers.find((l) => l.id === logo.id), B = r.layers.find((l) => l.id === id);
      if (!L || !B) continue;
      const want = pad(L.box, r.base.width, r.base.height);
      if (Math.abs(want.x - B.box.x) + Math.abs(want.y - B.box.y) + Math.abs(want.w - B.box.w) + Math.abs(want.h - B.box.h) < 0.5) continue;
      const s: DesignOpInput = { op: "setBox", layerId: id, box: want, size };
      ops.push(s);
      cur = applyDesignOps(cur, [s]);
    }
    applied.push(`logo: ${ink} didn't read on its ground (${lg.luminance} luminance); ${existing ? "fixed" : "added"} a ${pick.background} backing under it in every size`);
  }

  // 3. Text flagged as overflowing ("fit" issues), in the size it was found in (design fit-repair): tight leading
  //    spilling above the box gets padding + a taller box; real overflow is set smaller by how far it spills.
  const fit = fitRepairOps(cur, (o.issues ?? []) as FitIssue[], sameName);
  ops.push(...fit.ops);
  applied.push(...fit.applied);
  return { ops, applied };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface DesignStillQa {
  aspect: AspectRatio;
  /** Every issue found (severity after the review policy). */
  issues: QaIssue[];
  /** The high ones: the still must not ship as is. */
  blocking: QaIssue[];
  ok: boolean;
  /** Seconds the layout audit sampled (settled time last). */
  samples: number[];
  /** Why the layout audit couldn't run (the other checks still count). */
  layout_error?: string;
}

export interface QaDesignStillOptions {
  projectDir: string;
  /** Run the headless-browser layout audit (default true; ~5-15 s). */
  layout?: boolean;
  /** Process spawning (tests). */
  run?: typeof runTool;
}

/** Compile one size of the design into `dir` (assets copied next to it); returns the root file name. */
async function compileTo(m: Manifest, aspect: AspectRatio, pdir: string, dir: string): Promise<{ composition: string; design: CampaignDesign }> {
  const { width, height } = ASPECTS[aspect];
  const design = resolveSize(m.design!, aspect);
  const sized = { ...design, base: { width, height } };
  const urls = new Map<string, string>();
  await fs.mkdir(path.join(dir, "assets"), { recursive: true });
  for (const id of compiledAssetsFor(sized).all) {
    const a = m.assets.find((x) => x.id === id && x.local_path);
    if (!a) continue;
    const rel = `assets/${id}${path.extname(a.local_path!)}`;
    await fs.copyFile(path.join(pdir, a.local_path!), path.join(dir, rel)).catch(() => undefined);
    urls.set(id, rel);
  }
  await fs.copyFile(path.join(repoRoot(), "packages/compositions/brand/vendor/gsap.min.js"), path.join(dir, "gsap.min.js")).catch(() => undefined);
  const composition = ROOT_FILE[aspect];
  await fs.writeFile(path.join(dir, composition), compileDesign(sized, { target: "render", mode: "video", mediaUrl: (id) => urls.get(id) ?? "", fontUrl: (id) => urls.get(id) ?? "" }));
  return { composition, design: sized };
}

/** QA one size of a design-doc project without rendering (see the module comment). */
export async function qaDesignStill(m: Manifest, aspect: AspectRatio, o: QaDesignStillOptions): Promise<DesignStillQa> {
  if (!m.design) throw new Error("this project has no design document");
  const issues: QaIssue[] = [];
  const target = await designReviewTarget(m, aspect, o.projectDir);
  issues.push(...inkIssues(target.inks ?? []));
  const pc = (m.analysis as Partial<StaticToMotionAnalysis> | undefined)?.plate_check;
  const plateId = resolveSize(m.design, aspect).layers.find((l) => l.role === "plate" && l.kind === "image" && l.visible)?.src?.revisionId;
  let plateReason: string | undefined;
  if (pc && plateId === pc.asset_id) plateReason = pc.ok ? undefined : pc.attempts[pc.attempts.length - 1]?.reason ?? pc.verdict;
  else if (plateId) {
    // No generate record for this plate (older project, or a plate edited since): check it against the source now,
    // only when it is the import's own plate (an edited plate is meant to differ).
    const A = m.analysis as Partial<StaticToMotionAnalysis> | undefined;
    const plate = m.assets.find((a) => a.id === plateId);
    const src = A?.source?.upscaled_asset_id ? m.assets.find((a) => a.id === A.source!.upscaled_asset_id && a.local_path) : undefined;
    if (plate?.role === "background_plate" && plate.local_path && src && A?.layers) {
      const W = A.source!.width, H = A.source!.height;
      const ex = [...A.layers.text_blocks.map((b) => toPixelRect(b.bbox as BBox, W, H, 0.1)), ...(A.layers.logo ? [toPixelRect(A.layers.logo.bbox as BBox, W, H, 0.15)] : []), ...A.layers.other_graphics.filter((g) => g.bbox).map((g) => toPixelRect(g.bbox as BBox, W, H, 0.05)).filter((r) => r.width * r.height <= W * H * 0.12)];
      const c = await checkPlateFidelity(path.join(o.projectDir, src.local_path!), path.join(o.projectDir, plate.local_path), ex).catch(() => undefined);
      if (c && !c.ok) plateReason = c.reason;
    }
  }
  if (plateReason) issues.push({ t: 0, element: "background plate", kind: "artifact", severity: "high", source: "contrast", note: `the plate doesn't match the source ad (${plateReason})` });
  let samples: number[] = [];
  let layout_error: string | undefined;
  if (o.layout !== false) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-still-qa-"));
    try {
      const { composition, design } = await compileTo(m, aspect, o.projectDir, dir);
      const settled = Math.max(0, ...design.layers.filter((l) => l.visible).map((l) => settledWindow(l, design.duration).from));
      samples = [...new Set([Math.min(design.duration - 0.05, settled), Math.max(0, design.duration - 0.1)].map((t) => Math.round(t * 100) / 100))].sort((a, b) => a - b);
      const r = await inspectLayout(dir, { composition, times: samples, run: o.run });
      if (r.error) layout_error = r.error;
      issues.push(...layoutQaIssues(r.raw, { lastSample: Math.max(...samples) }));
    } catch (e) {
      layout_error = e instanceof Error ? e.message.slice(0, 300) : String(e);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  for (const i of issues) if (i.source !== "layout") i.severity = policySeverity(i);
  const blocking = blockingIssues({ issues });
  return { aspect, issues, blocking, ok: blocking.length === 0, samples, ...(layout_error ? { layout_error } : {}) };
}

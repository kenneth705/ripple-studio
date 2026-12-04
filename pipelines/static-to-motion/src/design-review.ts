/**
 * QA target for design-doc projects (composition.template "design"): what the vision rubric should expect on screen,
 * when each layer has settled, the text boxes for the rendered-frame contrast check, and the planned ink of every
 * text / logo layer against what the doc puts behind it (shape panel, pill, or the plate's pixels under the box).
 * Unreadable copy (dark text on a dark plate after an import lost its card) is a high, blocking issue.
 */
import path from "node:path";
import { ASPECTS, type AspectRatio, type Manifest, type QaInkCheck, type QaTextBox, type ReviewTarget } from "@ripple/core";
import { resolveSize, type DesignLayer } from "@ripple/design";
import { groundOf, imageInk, isHex, loadImg, textTarget, type GroundLayer, type Img } from "./design-grounds";

const r2 = (n: number) => Math.round(n * 100) / 100;

/** When a layer has finished entering and how long it stays (s). */
export function settledWindow(l: Pick<DesignLayer, "motion">, duration: number): { from: number; to: number } {
  const e = l.motion?.enter;
  const end = Math.min(duration, l.motion?.end ?? duration);
  const from = Math.min(end - 0.2, Math.max(l.motion?.start ?? 0, e ? e.at + e.dur : 0) + 0.1);
  return { from: r2(Math.max(0, from)), to: r2(end) };
}

export async function designReviewTarget(m: Manifest, aspect: AspectRatio, pdir: string): Promise<ReviewTarget> {
  if (!m.design) return {};
  const d = resolveSize(m.design, aspect);
  const { width, height } = ASPECTS[aspect];
  const frame = { width, height };
  const file = (id: string | undefined) => {
    const a = id ? m.assets.find((x) => x.id === id && x.local_path) : undefined;
    return a ? path.join(pdir, a.local_path!) : undefined;
  };
  const shown = d.layers.filter((l) => l.visible && l.opacity > 0.05);
  const plateLayer = shown.filter((l) => l.kind === "image" && l.role === "plate").sort((a, b) => a.z - b.z)[0];
  let plate: { layer: GroundLayer; img: Img } | undefined;
  const pf = file(plateLayer?.src?.revisionId);
  if (plateLayer && pf) plate = { layer: plateLayer as GroundLayer, img: await loadImg(pf, 720).catch(() => undefined as never) };
  if (plate && !plate.img) plate = undefined;

  const boxes: QaTextBox[] = [];
  const inks: QaInkCheck[] = [];
  const copy: string[] = [];
  const beats: number[] = [];
  const rect = (l: DesignLayer) => ({ x: (l.box.x / 100) * width, y: (l.box.y / 100) * height, w: (l.box.w / 100) * width, h: (l.box.h / 100) * height });
  for (const l of shown) {
    const win = settledWindow(l, d.duration);
    if (l.kind === "text" && l.text?.trim() && isHex(l.style.color)) {
      const g = groundOf(shown as GroundLayer[], l as GroundLayer, frame, plate, d.background.color);
      const large = textTarget(l as GroundLayer, Math.min(width, height)) === 3;
      const element = `${l.role === "other" ? l.id : l.role} text`;
      inks.push({ element, color: l.style.color, backings: g.colors, large, backing: g.kind === "shape" ? `panel ${g.ref}` : g.kind === "own" ? "button" : g.kind, t: win.from, t_end: win.to });
      // Rendered-frame check only for text on the plate: text on a flat panel / pill is checked exactly by its ink,
      // and its colour would otherwise count as "another ink" and hide a plate of the same hue from the ground.
      if (g.kind === "plate" || g.kind === "background") boxes.push({ element, rect: rect(l), color: l.style.color.toLowerCase(), from: win.from, to: win.to, large });
      copy.push(`${l.role === "other" ? "Text" : l.role[0]!.toUpperCase() + l.role.slice(1)}: "${l.text.replace(/\s+/g, " ").trim().slice(0, 140)}"`);
      beats.push(win.from);
    } else if (l.role === "logo" && l.kind === "image") {
      const f = file(l.src?.revisionId);
      const ink = f ? await imageInk(f).catch(() => undefined) : undefined;
      if (ink) {
        const g = groundOf(shown as GroundLayer[], l as GroundLayer, frame, plate, d.background.color);
        inks.push({ element: "logo", color: ink, backings: g.colors, large: true, backing: g.kind === "shape" ? `panel ${g.ref}` : g.kind, t: win.from, t_end: win.to });
      }
      copy.push(`${m.brand.name} logo`);
      beats.push(win.from);
    } else if (l.kind === "image" && l.role === "character") copy.push("Product picture");
  }
  return {
    beats: [...new Set(beats)].sort((a, b) => a - b),
    context: copy.length ? `Every line must be fully readable against what is behind it. On screen once settled: ${copy.join("; ")}` : undefined,
    boxes,
    inks,
  };
}

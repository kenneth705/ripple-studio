/**
 * One automatic, deterministic repair pass for a master that QA says needs work (used by the competitor recreate;
 * zero fal calls). Prefers the pipeline's own design legibility guarantee when it exports one
 * (`ensureDesignLegibility` from @ripple/static-to-motion, being built in parallel; same signature as DesignRepair);
 * until then the studio's fallback below:
 *   - text that doesn't reach its contrast target on what is behind it (own pill, a flat panel, else the plate's
 *     10th / 90th percentile pixels under the box) gets the ink that does (own colour → white → brand text → near-black);
 *     when no ink reads (busy plate), the text gets its own flat backing (white or near-black) and the matching ink;
 *   - text QA flagged as overflowing / clipped / crammed is set 15 % smaller;
 *   - a logo QA flagged gets a flat backing behind it (white or near-black, whichever its ink reads on).
 */
import path from "node:path";
import sharp from "sharp";
import { contrastRatio, pickInk, regionStats, type Rgb } from "@ripple/core/legibility";
import type { Manifest } from "@ripple/core/schema";
import { fitRepairOps, type CampaignDesign, type DesignLayer, type DesignOpInput } from "@ripple/design";
import { frameRectToImage } from "./design-edit";
import type { GateIssue } from "./master-gate";

export type DesignRepair = (m: Manifest & { design: CampaignDesign }, o: { projectDir: string; issues: GateIssue[] }) => Promise<{ ops: DesignOpInput[]; applied: string[] }>;

const HEX = /^#[0-9a-f]{6}$/i;
const hex = (c: Rgb) => `#${c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
const lum = (c: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The other agent's design-level legibility guarantee, when the pipeline exports it. */
export async function pipelineRepair(): Promise<DesignRepair | undefined> {
  try {
    const mod = (await import("@ripple/static-to-motion")) as unknown as Record<string, unknown>;
    return typeof mod.ensureDesignLegibility === "function" ? (mod.ensureDesignLegibility as DesignRepair) : undefined;
  } catch {
    return undefined;
  }
}

/** Element names QA uses for a layer ("headline", "subhead text", "cta", "logo"). */
function mentions(issue: GateIssue, l: DesignLayer): boolean {
  const e = issue.element.toLowerCase();
  return e.includes(l.id.toLowerCase()) || (l.role !== "other" && e.includes(l.role.toLowerCase())) || (l.role === "cta" && /button|call to action/.test(e));
}

interface Px {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

/** Studio fallback (see the file header). Ops apply to the base design (every size inherits them). */
export const localRepair: DesignRepair = async (m, { projectDir, issues }) => {
  const d = m.design;
  const frame = d.base;
  const ops: DesignOpInput[] = [];
  const applied: string[] = [];
  const file = (id?: string) => {
    const a = id ? m.assets.find((x) => x.id === id && x.local_path) : undefined;
    return a ? path.join(projectDir, a.local_path!) : undefined;
  };
  const shown = d.layers.filter((l) => l.visible);
  const plate = shown.filter((l) => l.kind === "image" && l.role === "plate").sort((a, b) => a.z - b.z)[0];
  let px: Px | undefined;
  const pf = file(plate?.src?.revisionId);
  if (pf) {
    const { data, info } = await sharp(pf).resize(720, 720, { fit: "inside" }).flatten({ background: "#000000" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    px = { data, width: info.width, height: info.height, channels: info.channels };
  }
  const brandText = HEX.test(m.brand.colors.text ?? "") ? m.brand.colors.text! : "#111111";
  const covered = (t: DesignLayer["box"], b: DesignLayer["box"]) => {
    const w = Math.min(t.x + t.w, b.x + b.w) - Math.max(t.x, b.x);
    const h = Math.min(t.y + t.h, b.y + b.h) - Math.max(t.y, b.y);
    return w > 0 && h > 0 ? (w * h) / (t.w * t.h) : 0;
  };
  /** Colours behind a layer: own pill, a flat panel below it, else the plate's p10 / p90 under its box. */
  const ground = (l: DesignLayer): { colors: string[]; kind: "own" | "shape" | "plate" | "background"; ref?: string } => {
    if (l.kind === "text" && typeof l.style.background === "string" && HEX.test(l.style.background)) return { colors: [l.style.background], kind: "own" };
    const shape = shown
      .filter((s) => s.kind === "shape" && s.z < l.z && typeof s.style.background === "string" && HEX.test(s.style.background) && covered(l.box, s.box) >= 0.8)
      .sort((a, b) => b.z - a.z)[0];
    if (shape) return { colors: [shape.style.background as string], kind: "shape", ref: shape.id };
    if (px && plate) {
      const r = frameRectToImage(l.box, { box: plate.box, fit: plate.fit === "contain" ? "contain" : "cover" }, frame, px);
      if (r) {
        const st = regionStats(px.data, px.width, px.height, px.channels, { x: r.left, y: r.top, w: r.width, h: r.height });
        return { colors: [...new Set([hex(st.p10_rgb), hex(st.p90_rgb)])], kind: "plate" };
      }
    }
    return { colors: [HEX.test(d.background.color) ? d.background.color : "#FFFFFF"], kind: "background" };
  };
  const nameOf = (l: DesignLayer) => (l.role === "other" ? l.id : l.role);

  for (const l of shown) {
    if (l.kind !== "text" || !l.text?.trim()) continue;
    const style: Record<string, unknown> = {};
    const g = ground(l);
    const color = typeof l.style.color === "string" && HEX.test(l.style.color) ? l.style.color : brandText;
    const minSide = Math.min(frame.width, frame.height);
    const need = l.role === "headline" || ((l.style.fontSize ?? 0) / 100) * minSide >= 40 ? 3 : 4.5;
    const pick = pickInk([color, "#FFFFFF", brandText, "#111111"], g.colors, need);
    if (pick.ok) {
      if (pick.color.toLowerCase() !== color.toLowerCase()) {
        style.color = pick.color.toUpperCase();
        applied.push(`${nameOf(l)}: ink ${color} → ${style.color} (reads on its ${g.kind})`);
      }
    } else {
      // Nothing reads on this ground: a flat backing in the tone of the ground, with the ink that reads on it.
      const light = g.colors.reduce((s, c) => s + lum(c), 0) / g.colors.length >= 0.5;
      const panel = light ? "#FFFFFF" : "#111111";
      const ink = light ? (contrastRatio(brandText, panel) >= 4.5 ? brandText : "#111111") : "#FFFFFF";
      Object.assign(style, { background: panel, color: ink.toUpperCase(), ...(l.style.borderRadius === undefined ? { borderRadius: 1.2 } : {}), ...(l.style.padding === undefined ? { padding: [0.6, 1.2] } : {}) });
      applied.push(`${nameOf(l)}: no ink reads on the ${g.kind} (${g.colors.join("/")}); gave it a ${panel} backing`);
    }
    if (Object.keys(style).length) ops.push({ op: "setStyle", layerId: l.id, style });
  }
  // Overflowing text, in the size QA found it in: tight leading → padding + a taller box; real overflow → smaller type.
  const fit = fitRepairOps(d, issues, (el, l) => mentions({ element: el } as GateIssue, l as DesignLayer));
  ops.push(...fit.ops);
  applied.push(...fit.applied);

  const logo = shown.find((l) => l.role === "logo" && l.kind === "image");
  const logoFlagged = issues.some((i) => /logo/i.test(i.element) && (i.kind === "logo" || i.kind === "legibility" || i.kind === "missing"));
  const lf = file(logo?.src?.revisionId);
  if (logo && lf && logoFlagged) {
    const { data, info } = await sharp(lf).ensureAlpha().resize(200, 200, { fit: "inside" }).raw().toBuffer({ resolveWithObject: true }).catch(() => ({ data: Buffer.alloc(0), info: { channels: 4 } }));
    const s = [0, 0, 0];
    let n = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i + 3]! < 128) continue;
      for (let c = 0; c < 3; c++) s[c]! += data[i + c]!;
      n++;
    }
    const ink = n ? hex([s[0]! / n, s[1]! / n, s[2]! / n]) : "#111111";
    const panel = contrastRatio(ink, "#FFFFFF") >= contrastRatio(ink, "#111111") ? "#FFFFFF" : "#111111";
    const lg = ground(logo);
    if (lg.kind === "shape" && lg.ref) {
      // It already has a backing that doesn't read (e.g. a white logo on a white pill): recolour that backing.
      if (Math.min(...lg.colors.map((c) => contrastRatio(ink, c))) < 3) {
        ops.push({ op: "setStyle", layerId: lg.ref, style: { background: panel } });
        applied.push(`logo: its backing ${lg.colors[0]} didn't read against the ${ink} logo; now ${panel}`);
      }
      return { ops, applied };
    }
    const b = logo.box, padY = b.h * 0.5, padX = padY * (frame.height / frame.width);
    const h = b.h + 2 * padY;
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    ops.push({
      op: "addLayer",
      layer: {
        id: d.layers.some((x) => x.id === "logo-backing") ? `logo-backing-${Date.now().toString(36)}` : "logo-backing",
        role: "shape", kind: "shape", z: logo.z, visible: true, opacity: 1,
        box: { x: r3(b.x - padX), y: r3(b.y - padY), w: r3(b.w + 2 * padX), h: r3(h) },
        motion: logo.motion,
        style: { background: panel, borderRadius: r3(Math.min(100, (((h / 100) * frame.height) / 2 / Math.min(frame.width, frame.height)) * 100)) },
      } as DesignLayer,
    });
    ops.push({ op: "setZ", layerId: logo.id, z: logo.z + 1 });
    applied.push(`logo: added a ${panel} backing so it reads`);
  }
  return { ops, applied };
};

/** The repair to use: the pipeline's when it exists, else the studio fallback. */
export async function designRepair(): Promise<{ fn: DesignRepair; source: "pipeline" | "studio" }> {
  const p = await pipelineRepair();
  return p ? { fn: p, source: "pipeline" } : { fn: localRepair, source: "studio" };
}

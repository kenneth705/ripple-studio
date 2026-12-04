/**
 * Deterministic repair ops for text QA flagged as overflowing its box ("fit" / "clipped" issues from the shared
 * overflow rule, text-overflow.ts), used by the master gate's automatic repair (static-to-motion
 * `ensureDesignLegibility`, the studio's fallback repair).
 *
 * Two different causes, two different fixes:
 *  - tight leading (line height under CONTENT_EM): the first line's glyph box sticks out ABOVE the box ("spills top"),
 *    whatever the font size, so shrinking never fixes it. The text gets padding above (and below) inside a box grown
 *    by the same amount, so the words stay exactly where they were and the box now holds their glyphs;
 *  - real overflow (too many lines, a word too wide): the text is set smaller by how far it spills.
 * An issue found in one size (`aspect`) is repaired in THAT size (size-scoped ops), so a size with its own type
 * (design.sizes overrides) is really changed and its render is redone; an issue without a size changes the master.
 * Pure module.
 */
import { CONTENT_EM, leadPad } from './archetypes'
import { DESIGN_SIZES, SIZE_FRAMES, type CampaignDesign, type DesignLayer, type DesignSize } from './design'
import { applyDesignOps, type DesignOpInput } from './design-ops'
import { resolveSize } from './reflow'

export interface FitIssue {
  aspect?: string
  element: string
  kind: string
  note: string
}

export interface Spill {
  top: number
  bottom: number
  left: number
  right: number
}

/** "… overflows its box (spills top 8px, bottom 2px)" → px per side. */
export function spillOf(note: string): Spill {
  const s: Spill = { top: 0, bottom: 0, left: 0, right: 0 }
  for (const m of note.matchAll(/\b(top|bottom|left|right) (\d+(?:\.\d+)?)px/g)) s[m[1] as keyof Spill] = Math.max(s[m[1] as keyof Spill], Number(m[2]))
  return s
}

/** QA's element names ("headline", "subhead text", "offer label") vs a layer. */
export function sameLayerName(element: string, l: Pick<DesignLayer, 'id' | 'role'>): boolean {
  const e = element.toLowerCase().replace(/\s+text$/, '').trim()
  return e === l.id.toLowerCase() || e === l.role.toLowerCase() || e.replace(/\s+/g, '-') === l.id.toLowerCase()
}

const r3 = (n: number) => Math.round(n * 1000) / 1000
const isFit = (i: FitIssue) => i.kind === 'fit' || i.kind === 'clipped' || /overflow/i.test(i.note)

/** Padding as [top, right, bottom, left] in cqmin. */
function pad4(p: DesignLayer['style']['padding']): [number, number, number, number] {
  if (p === undefined) return [0, 0, 0, 0]
  if (typeof p === 'number') return [p, p, p, p]
  if (p.length === 2) return [p[0], p[1], p[0], p[1]]
  return [p[0], p[1], p[2], p[3]]
}

export function fitRepairOps(
  design: CampaignDesign,
  issues: readonly FitIssue[],
  match: (element: string, l: Pick<DesignLayer, 'id' | 'role'>) => boolean = sameLayerName
): { ops: DesignOpInput[]; applied: string[] } {
  const ops: DesignOpInput[] = []
  const applied: string[] = []
  // Worst spill per (layer, size); size "" = the master (no size given).
  const worst = new Map<string, { id: string; size: DesignSize | ''; spill: Spill }>()
  for (const i of issues) {
    if (!isFit(i)) continue
    const size = (DESIGN_SIZES as readonly string[]).includes(i.aspect ?? '') ? (i.aspect as DesignSize) : ''
    const sp = spillOf(i.note)
    for (const l of design.layers) {
      if (l.kind !== 'text' || !match(i.element, l)) continue
      const key = `${l.id}@${size}`
      const w = worst.get(key) ?? { id: l.id, size, spill: { top: 0, bottom: 0, left: 0, right: 0 } }
      for (const k of ['top', 'bottom', 'left', 'right'] as const) w.spill[k] = Math.max(w.spill[k], sp[k])
      worst.set(key, w)
    }
  }
  let cur = design
  for (const { id, size, spill } of worst.values()) {
    const view = size ? resolveSize(cur, size) : cur
    const l = view.layers.find((x) => x.id === id)
    if (!l || l.kind !== 'text') continue
    const W = size ? SIZE_FRAMES[size].width : cur.base.width
    const H = size ? SIZE_FRAMES[size].height : cur.base.height
    const U = Math.min(W, H) / 100
    const fs = (l.style.fontSize ?? 4) * U
    const lh = l.style.lineHeight ?? 1.2
    const scope = size ? { size } : {}
    const where = size ? ` in ${size}` : ''
    const p = pad4(l.style.padding)
    const sideways = spill.left > 0 || spill.right > 0
    const lead = leadPad(fs, lh)
    // Leading: a top spill on tight leading (or a top spill with nothing else wrong) is the glyph box, not the words.
    const leading = !sideways && spill.top > 0 && (lh < CONTENT_EM || spill.bottom === 0) && spill.bottom <= Math.max(lead * 1.5, 0) + 3
    if (leading) {
      const addTop = spill.top + 2
      const addBottom = spill.bottom > 0 ? spill.bottom + 2 : 0
      const style = { padding: [r3(p[0] + addTop / U), r3(p[1]), r3(p[2] + addBottom / U), r3(p[3])] as [number, number, number, number] }
      const box = { y: r3(l.box.y - (addTop / H) * 100), h: r3(l.box.h + ((addTop + addBottom) / H) * 100) }
      const step: DesignOpInput[] = [
        { op: 'setStyle', layerId: id, style, ...scope } as DesignOpInput,
        { op: 'setBox', layerId: id, box, ...scope } as DesignOpInput
      ]
      ops.push(...step)
      cur = applyDesignOps(cur, step)
      applied.push(`${id}${where}: tight leading (${lh}) spilled ${spill.top}px above its box; padded the glyphs and grew the box (the words stay put)`)
      continue
    }
    const px = Math.max(spill.top, spill.bottom, spill.left, spill.right) || 8
    const f0 = l.style.fontSize ?? 4
    const span = Math.max(1, sideways ? (l.box.w / 100) * W : (l.box.h / 100) * H)
    const f = r3(Math.max(f0 * 0.6, f0 * Math.min(0.97, span / (span + px + 4))))
    const s: DesignOpInput = { op: 'setStyle', layerId: id, style: { fontSize: f }, ...scope } as DesignOpInput
    ops.push(s)
    cur = applyDesignOps(cur, [s])
    applied.push(`${id}${where}: text overflowed its box by ${px}px; font size ${f0} → ${f}`)
  }
  return { ops, applied }
}

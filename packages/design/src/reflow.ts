/**
 * Every size, auto-built (Ad Maker parity): one master design is laid out for each exact output size (9:16, 4:5,
 * 1:1, 16:9) by a deterministic, role-aware reflow, and each size can then be edited on its own.
 *
 * `resolveSize(design, size)` = the master (or the legacy family variant for that size's family, when the
 * document has one) → `autoLayout` to the size's exact frame (skipped when the aspect already matches) → the
 * user's own overrides for that size (`design.sizes[size].layers`). The auto layout is never stored: it is
 * recomputed from the master, so master edits flow into every size that has not overridden that layer.
 *
 * Reflow (pixel space, u = the frame's min side; fontSize / padding / radius are cqmin so they follow u):
 * - full-bleed layers (backgrounds, plates) stay full-bleed;
 * - decorations hanging off an edge (glows, corner shapes) stay pinned to the nearest edges at their own size;
 * - everything else is content. Content layers that overlap vertically form rigid groups (a CTA pill and its
 *   label, a hero and the chips on it, a headline row) which keep their internal geometry exactly, so text wraps
 *   the same way and nothing collides.
 * - Groups are stacked into the size's safe band (9:16: clear of the platform UI top and bottom). Spare room
 *   goes to the gaps (and a little growth); missing room comes first out of the gaps (down to a minimum), then
 *   out of the hero imagery (uniform scale, never cropped), and only then out of the text.
 *
 * Pure module: no Node imports.
 */
import {
  campaignDesignSchema,
  familyFor,
  resolveForFrame,
  resolveVariant,
  SIZE_FRAMES,
  DESIGN_SIZES,
  type CampaignDesign,
  type DesignBox,
  type DesignLayer,
  type DesignSize,
  type DesignStyle,
  type VariantLayerOverride
} from './design'

export interface SafeInsets {
  top: number
  bottom: number
  left: number
  right: number
}

/**
 * Safe insets per size, as fractions of the frame. 9:16 follows the brand kit (brand.css --rp-safe-top 190 px,
 * --rp-safe-bottom 420 px of 1920: clear of status / caption / CTA rails on Reels, TikTok, Stories).
 */
export const SIZE_SAFE: Record<DesignSize, SafeInsets> = {
  '9:16': { top: 0.1, bottom: 0.2, left: 0.055, right: 0.055 },
  '4:5': { top: 0.045, bottom: 0.045, left: 0.05, right: 0.05 },
  '1:1': { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 },
  '16:9': { top: 0.06, bottom: 0.06, left: 0.045, right: 0.045 }
}

/** The exact size of a frame (aspect within 1 %), else null. */
export function sizeForFrame(width: number, height: number): DesignSize | null {
  const r = width / height
  for (const s of DESIGN_SIZES) {
    const f = SIZE_FRAMES[s]
    if (Math.abs(r / (f.width / f.height) - 1) < 0.01) return s
  }
  return null
}

/** The size closest in aspect to a frame (log-ratio distance). */
export function nearestSize(width: number, height: number): DesignSize {
  const r = Math.log(width / height)
  let best: DesignSize = '1:1'
  let d = Infinity
  for (const s of DESIGN_SIZES) {
    const f = SIZE_FRAMES[s]
    const dd = Math.abs(Math.log(f.width / f.height) - r)
    if (dd < d) {
      d = dd
      best = s
    }
  }
  return best
}

/** The size the master itself is laid out at (its own frame). */
export function masterSize(design: Pick<CampaignDesign, 'base'>): DesignSize {
  return nearestSize(design.base.width, design.base.height)
}

/** The user's own overrides for a size (not the auto layout). */
export function sizeOverrides(design: CampaignDesign, size: DesignSize): Record<string, VariantLayerOverride> {
  const own = design.sizes?.[size]?.layers ?? {}
  const ids = new Set(design.layers.map((l) => l.id))
  return Object.fromEntries(Object.entries(own).filter(([id, o]) => ids.has(id) && Object.keys(o).length > 0))
}

/** Layer ids a size has its own overrides for (empty = pure auto layout). */
export function sizeOverriddenLayers(design: CampaignDesign, size: DesignSize): string[] {
  return Object.keys(sizeOverrides(design, size))
}

// ---------------------------------------------------------------------------
// Reflow

interface Px {
  x: number
  y: number
  w: number
  h: number
}

const CQMIN_KEYS = ['fontSize', 'borderRadius'] as const

function scaleStyle(style: DesignStyle, f: number): Partial<DesignStyle> | null {
  if (Math.abs(f - 1) < 0.002) return null
  const out: Partial<DesignStyle> = {}
  for (const k of CQMIN_KEYS) {
    const v = style[k]
    if (typeof v === 'number') out[k] = r3(k === 'fontSize' ? Math.min(60, Math.max(0.05, v * f)) : Math.min(100, v * f))
  }
  const p = style.padding
  if (p !== undefined) {
    const s = (n: number) => r3(Math.min(50, n * f))
    out.padding = (typeof p === 'number' ? s(p) : p.map(s)) as DesignStyle['padding']
  }
  return Object.keys(out).length ? out : null
}

const r3 = (n: number) => Math.round(n * 1000) / 1000

function isFullBleed(b: DesignBox): boolean {
  return b.x <= 3 && b.y <= 3 && b.x + b.w >= 97 && b.y + b.h >= 97
}

/**
 * The smallest uniform enlargement of `b` (about the frame centre, so its aspect and the picture's placement are
 * kept) that covers the whole frame (0..100 both ways), then shifted back toward where it was. A plate box that
 * leaves a band (a 0.56 plate on a 0.52 master, a tall plate in a 1:1 frame) never shows the page through it.
 */
export function coverBox(b: DesignBox): DesignBox {
  if (b.x <= 0 && b.y <= 0 && b.x + b.w >= 100 && b.y + b.h >= 100) return b
  const s = Math.max(1, 100 / Math.max(1e-6, b.w), 100 / Math.max(1e-6, b.h))
  const w = b.w * s
  const h = b.h * s
  const x = Math.min(0, Math.max(100 - w, 50 - (50 - b.x) * s))
  const y = Math.min(0, Math.max(100 - h, 50 - (50 - b.y) * s))
  return { x: r3(x), y: r3(y), w: r3(w + 0.001), h: r3(h + 0.001) }
}

/** The background picture of an imported static: an image layer with role plate that covers most of the frame.
 * It always covers the whole frame at every size. */
export function isPlateLayer(l: Pick<DesignLayer, 'kind' | 'role' | 'box'>): boolean {
  return l.kind === 'image' && l.role === 'plate' && l.box.w * l.box.h >= 6000
}

/** Hangs off an edge by more than 1.5 % (glows, corner ornaments): pinned to the edges, not stacked. */
function isEdgeDecor(l: DesignLayer): boolean {
  if (l.kind === 'text' || ['headline', 'subhead', 'cta', 'logo', 'caption', 'badge'].includes(l.role)) return false
  const b = l.box
  if (b.x < -1.5 || b.y < -1.5 || b.x + b.w > 101.5 || b.y + b.h > 101.5) return true
  // A decorative shape sitting in a corner (a glow rasterised and trimmed to the frame touches two edges).
  if (l.role !== 'shape') return false
  const side = b.x <= 0.5 || b.x + b.w >= 99.5
  const end = b.y <= 0.5 || b.y + b.h >= 99.5
  return side && end && !(b.x <= 0.5 && b.x + b.w >= 99.5)
}

interface Group {
  ids: string[]
  top: number
  bottom: number
  left: number
  right: number
  /** Holds a large picture (hero): may shrink uniformly before any text does. */
  flexible: boolean
  /** Holds text: grows only a little. */
  text: boolean
  scale: number
  anchorX: 'left' | 'center' | 'right'
  anchorAt: number
}

export interface AutoLayoutOptions {
  safe?: SafeInsets
}

/**
 * Overrides that lay `src` (a flattened design: no variants applied any more) out on `target`. The result is keyed
 * by layer id and holds a full box per moved layer plus cqmin style keys for layers whose pixel scale changed.
 */
export function autoLayout(
  src: Pick<CampaignDesign, 'base' | 'layers'>,
  target: { width: number; height: number },
  opts: AutoLayoutOptions = {}
): Record<string, VariantLayerOverride> {
  const W0 = src.base.width
  const H0 = src.base.height
  const W = target.width
  const H = target.height
  const u0 = Math.min(W0, H0)
  const u = Math.min(W, H)
  const safe = opts.safe ?? SIZE_SAFE[nearestSize(W, H)]
  const out: Record<string, VariantLayerOverride> = {}
  if (Math.abs(W0 / H0 - W / H) < 0.001) {
    // Same aspect: nothing moves, but a plate that stops short of an edge still gets covered.
    for (const l of src.layers) {
      if (!isPlateLayer(l)) continue
      const c = coverBox(l.box)
      if (c !== l.box) out[l.id] = { box: c }
    }
    return out
  }

  const px = (b: DesignBox): Px => ({ x: (b.x / 100) * W0, y: (b.y / 100) * H0, w: (b.w / 100) * W0, h: (b.h / 100) * H0 })
  const pct = (p: Px): DesignBox => ({ x: r3((p.x / W) * 100), y: r3((p.y / H) * 100), w: r3((p.w / W) * 100), h: r3((p.h / H) * 100) })
  const put = (l: DesignLayer, p: Px, pxScale: number) => {
    const o: VariantLayerOverride = { box: pct(p) }
    // cqmin values follow u: keep the layer's own pixel scale (pxScale relative to the source pixels).
    const st = scaleStyle(l.style, (pxScale * u0) / u)
    if (st) o.style = st
    out[l.id] = o
  }

  const k = u / u0
  const content: DesignLayer[] = []
  for (const l of src.layers) {
    if (isPlateLayer(l)) {
      // The plate covers the frame at every size (no band where it stops short).
      const c = coverBox(l.box)
      if (c !== l.box) out[l.id] = { box: c }
      continue
    }
    if (isFullBleed(l.box)) continue // same % box, cover fill: stays full bleed
    if (!l.visible) {
      content.push(l)
      continue
    }
    if (isEdgeDecor(l)) {
      const p = px(l.box)
      const w = p.w * k
      const h = p.h * k
      const cx = (p.x + p.w / 2) / W0
      const cy = (p.y + p.h / 2) / H0
      const x = cx < 0.4 ? p.x * k : cx > 0.6 ? W - (W0 - p.x - p.w) * k - w : W / 2 - w / 2 + (cx - 0.5) * W
      const y = cy < 0.4 ? p.y * k : cy > 0.6 ? H - (H0 - p.y - p.h) * k - h : H / 2 - h / 2 + (cy - 0.5) * H
      put(l, { x, y, w, h }, k)
      continue
    }
    content.push(l)
  }
  // Full-width backing bands (a footer panel holding the CTA, a header bar): not stacked themselves; after the
  // stack is placed they are refitted to the layers they hold, still edge to edge (and still on their edge).
  const shown = content.filter((l) => l.visible)
  const bands = new Map<string, string[]>()
  for (const l of shown) {
    if (l.kind === 'text' || l.box.x > 2 || l.box.x + l.box.w < 98) continue
    const held = shown.filter((o) => {
      if (o.id === l.id || o.z <= l.z) return false
      const cy = o.box.y + o.box.h / 2
      return cy >= l.box.y && cy <= l.box.y + l.box.h && o.box.h < l.box.h
    })
    if (held.length) bands.set(l.id, held.map((o) => o.id))
  }
  const visible = shown.filter((l) => !bands.has(l.id))
  const hidden = content.filter((l) => !l.visible)
  // Hidden layers: proportional (they do not render; keep them in a sensible place for when they are shown).
  const proportional = (l: DesignLayer) => put(l, { x: (l.box.x / 100) * W, y: (l.box.y / 100) * H, w: (l.box.w / 100) * W, h: (l.box.h / 100) * H }, k)
  for (const l of hidden) proportional(l)
  if (!visible.length) {
    for (const id of bands.keys()) proportional(shown.find((l) => l.id === id)!)
    return out
  }

  // 1. Source pixels scaled by k (text keeps its size relative to the min side), composition centred horizontally.
  const boxes = new Map<string, Px>()
  for (const l of visible) {
    const p = px(l.box)
    boxes.set(l.id, { x: p.x * k + (W - W0 * k) / 2, y: p.y * k, w: p.w * k, h: p.h * k })
  }
  let s0 = k
  const availW = W * (1 - safe.left - safe.right)
  const minX = Math.min(...visible.map((l) => boxes.get(l.id)!.x))
  const maxX = Math.max(...visible.map((l) => boxes.get(l.id)!.x + boxes.get(l.id)!.w))
  if (maxX - minX > availW + W * 0.03) {
    // Wider than the safe band (e.g. a landscape master on a tall frame): scale the content to fit, about the centre.
    const f = availW / (maxX - minX)
    const cx = (minX + maxX) / 2
    for (const [id, b] of boxes) boxes.set(id, { x: W / 2 + (b.x - cx) * f, y: b.y * f, w: b.w * f, h: b.h * f })
    s0 *= f
  } else {
    // Keep it inside the side insets.
    const lo = W * safe.left
    const hi = W * (1 - safe.right)
    // (a shadow or glow a little past the inset is fine: only a real overflow moves the composition)
    const shift = minX < lo - W * 0.02 ? lo - minX : maxX > hi + W * 0.02 ? hi - maxX : 0
    if (shift) for (const [id, b] of boxes) boxes.set(id, { ...b, x: b.x + shift })
  }
  const H0s = H0 * s0 // source frame height in the scaled space

  // 2. Rigid groups: content layers whose vertical extents overlap.
  const byTop = [...visible].sort((a, b) => boxes.get(a.id)!.y - boxes.get(b.id)!.y)
  const groups: Group[] = []
  for (const l of byTop) {
    const b = boxes.get(l.id)!
    const last = groups[groups.length - 1]
    const big = l.kind !== 'text' && (l.box.w * l.box.h) / 10000 >= 0.12
    if (last && b.y < last.bottom - 0.5) {
      last.ids.push(l.id)
      last.bottom = Math.max(last.bottom, b.y + b.h)
      last.left = Math.min(last.left, b.x)
      last.right = Math.max(last.right, b.x + b.w)
      last.flexible ||= big
      last.text ||= l.kind === 'text'
    } else {
      groups.push({ ids: [l.id], top: b.y, bottom: b.y + b.h, left: b.x, right: b.x + b.w, flexible: big, text: l.kind === 'text', scale: 1, anchorX: 'center', anchorAt: 0 })
    }
  }
  for (const g of groups) {
    // Anchor on the group's primary member (a hero group: its biggest picture; else its biggest text, else its
    // biggest layer), e.g. a centred headline with a corner badge scales about the centre, a left-aligned CTA row
    // about its left edge, a full-width hero with chips on it about its own centre.
    const members = g.ids.map((id) => visible.find((l) => l.id === id)!)
    const texts = members.filter((l) => l.kind === 'text')
    const pics = members.filter((l) => l.kind !== 'text')
    const pool = g.flexible ? pics : texts.length ? texts : members
    const primary = pool.reduce((a, b) => (b.box.w * b.box.h > a.box.w * a.box.h ? b : a))
    const pb = boxes.get(primary.id)!
    const gl = pb.x
    const gr = W - (pb.x + pb.w)
    g.anchorX = Math.abs(gl - gr) < W * 0.06 ? 'center' : gl < gr ? 'left' : 'right'
    g.anchorAt = g.anchorX === 'left' ? g.left : g.anchorX === 'right' ? g.right : pb.x + pb.w / 2
  }

  // 3. Fit the stack into the safe band.
  const bandTop = H * safe.top
  const bandH = H * (1 - safe.top - safe.bottom)
  const inner = groups.slice(1).map((g, i) => Math.max(0, g.top - groups[i]!.bottom))
  const minGap = (g: number) => Math.min(g, Math.max(g * 0.4, H * 0.012))
  const heights = () => groups.reduce((s, g) => s + (g.bottom - g.top) * g.scale, 0)
  let gaps = [...inner]
  let need = heights() + gaps.reduce((a, b) => a + b, 0)
  const flexH = () => groups.filter((g) => g.flexible).reduce((s, g) => s + (g.bottom - g.top) * g.scale, 0)
  const widthCap = (g: Group) => availW / Math.max(1, g.right - g.left)

  if (need > bandH) {
    // a. gaps down to their minimum
    const shrinkable = gaps.reduce((s, g) => s + (g - minGap(g)), 0)
    const take = Math.min(shrinkable, need - bandH)
    if (shrinkable > 0) gaps = gaps.map((g) => g - (g - minGap(g)) * (take / shrinkable))
    need = heights() + gaps.reduce((a, b) => a + b, 0)
    // b. hero imagery, uniformly (never cropped), down to 55 %
    if (need > bandH && flexH() > 0) {
      const fh = flexH()
      const f = Math.max(0.55, (fh - (need - bandH)) / fh)
      for (const g of groups) if (g.flexible) g.scale *= f
      need = heights() + gaps.reduce((a, b) => a + b, 0)
    }
    // c. everything, down to 70 %
    if (need > bandH) {
      const f = Math.max(0.7, bandH / need)
      for (const g of groups) g.scale *= f
      gaps = gaps.map((g) => g * f)
      need = heights() + gaps.reduce((a, b) => a + b, 0)
    }
  } else if (need < bandH) {
    // Spare room: a little growth (imagery up to 15 %, text up to 8 %, within the width), the rest to the gaps.
    let spare = bandH - need
    const budget = spare * 0.45
    const growable = groups.reduce((s, g) => s + (g.bottom - g.top), 0)
    if (growable > 0) {
      const want = 1 + budget / growable
      for (const g of groups) {
        const cap = Math.min(g.flexible ? 1.15 : g.text ? 1.08 : 1.1, widthCap(g))
        g.scale = Math.max(1, Math.min(want, cap))
      }
    }
    need = heights() + gaps.reduce((a, b) => a + b, 0)
    spare = Math.max(0, bandH - need)
    const toGaps = gaps.length ? spare * 0.7 : 0
    const weight = gaps.map((g) => g + H * 0.01)
    const wsum = weight.reduce((a, b) => a + b, 0)
    gaps = gaps.map((g, i) => g + (wsum > 0 ? (toGaps * weight[i]!) / wsum : 0))
    need = heights() + gaps.reduce((a, b) => a + b, 0)
  }

  // 4. Place: centred in the band when there is room left (biased the way the master sat in its frame).
  const firstTop = groups[0]!.top
  const lastBottom = groups[groups.length - 1]!.bottom
  const topM = firstTop
  const botM = Math.max(0, H0s - lastBottom)
  const bias = topM + botM > 0 ? topM / (topM + botM) : 0.5
  const free = bandH - need
  let y = free >= 0 ? bandTop + free * bias : Math.max(H * 0.02, bandTop + free / 2)
  groups.forEach((g, i) => {
    if (i > 0) y += gaps[i - 1]!
    const ax = g.anchorAt
    for (const id of g.ids) {
      const b = boxes.get(id)!
      const l = visible.find((x) => x.id === id)!
      put(l, { x: ax + (b.x - ax) * g.scale, y: y + (b.y - g.top) * g.scale, w: b.w * g.scale, h: b.h * g.scale }, s0 * g.scale)
    }
    y += (g.bottom - g.top) * g.scale
  })
  for (const [id, held] of bands) {
    const l = shown.find((x) => x.id === id)!
    const placed = held.map((h) => out[h]?.box).filter((b): b is DesignBox => !!b && b.w !== undefined)
    if (!placed.length) {
      proportional(l)
      continue
    }
    const src0 = px(l.box)
    const heldSrc = held.map((h) => px(shown.find((x) => x.id === h)!.box))
    const padTop = (Math.min(...heldSrc.map((b) => b.y)) - src0.y) * k
    const padBot = (src0.y + src0.h - Math.max(...heldSrc.map((b) => b.y + b.h))) * k
    // Never grow over content the band does not hold: keep the master's clearance to the layers above / below.
    const others = visible.filter((v) => !held.includes(v.id))
    const above = others.filter((v) => v.box.y + v.box.h <= l.box.y + 0.5)
    const below = others.filter((v) => v.box.y >= l.box.y + l.box.h - 0.5)
    let top = l.box.y <= 1 ? 0 : Math.max(0, (Math.min(...placed.map((b) => b.y!)) / 100) * H - padTop)
    let bottom = l.box.y + l.box.h >= 99 ? H : Math.min(H, (Math.max(...placed.map((b) => b.y! + b.h!)) / 100) * H + padBot)
    if (above.length) {
      const clear = (src0.y - Math.max(...above.map((v) => px(v.box).y + px(v.box).h))) * k
      const lim = Math.max(...above.map((v) => ((out[v.id]!.box!.y! + out[v.id]!.box!.h!) / 100) * H)) + Math.min(clear, H * 0.03)
      top = Math.max(top, Math.min(lim, (Math.min(...placed.map((b) => b.y!)) / 100) * H))
    }
    if (below.length) {
      const clear = (Math.min(...below.map((v) => px(v.box).y)) - (src0.y + src0.h)) * k
      const lim = Math.min(...below.map((v) => (out[v.id]!.box!.y! / 100) * H)) - Math.min(clear, H * 0.03)
      bottom = Math.min(bottom, Math.max(lim, (Math.max(...placed.map((b) => b.y! + b.h!)) / 100) * H))
    }
    put(l, { x: (l.box.x / 100) * W, y: top, w: (l.box.w / 100) * W, h: Math.max(1, bottom - top) }, k)
  }
  return out
}

function applyOverride(l: DesignLayer, o: VariantLayerOverride | undefined): DesignLayer {
  if (!o) return l
  return {
    ...l,
    box: o.box ? { ...l.box, ...o.box } : l.box,
    rotation: o.rotation ?? l.rotation,
    visible: o.visible ?? l.visible,
    text: o.text !== undefined && l.kind === 'text' ? o.text : l.text,
    style: { ...l.style, ...(o.style ?? {}), ...(o.fontSize !== undefined ? { fontSize: o.fontSize } : {}) }
  }
}

/** The automatic layout of a size (master or legacy family variant → reflow), without the user's overrides. */
export function autoSize(design: CampaignDesign, size: DesignSize): CampaignDesign {
  const frame = SIZE_FRAMES[size]
  // The closest hand-made layout for this exact frame: 4:5 and 1:1 share the square family, but a design carrying
  // both (base + square variant, e.g. an editable motion) keeps each one (resolveForFrame).
  const src = resolveForFrame(design, frame.width, frame.height)
  const auto = autoLayout(src, frame)
  return { ...src, base: { ...frame }, layers: src.layers.map((l) => applyOverride(l, auto[l.id])) }
}

/**
 * One size of a design, ready to compile: its frame, its auto layout and the user's overrides for it. The result
 * has no variants or sizes left (like `resolveVariant`).
 */
export function resolveSize(design: CampaignDesign, size: DesignSize): CampaignDesign {
  const auto = autoSize(design, size)
  const own = design.sizes?.[size]?.layers ?? {}
  const layers = auto.layers.map((l) => applyOverride(l, own[l.id]))
  const out = campaignDesignSchema.parse({ ...auto, layers, variants: {} })
  delete out.sizes
  return out
}

/** All sizes a project should carry (Ripple renders 9:16, 4:5 and 1:1). */
export const RIPPLE_SIZES: readonly DesignSize[] = ['9:16', '4:5', '1:1']

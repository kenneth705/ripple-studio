/**
 * Figma frame (SVG export, "Outline text" OFF) → campaign-design-v1.
 *
 * - Root width/height (or viewBox) → base frame + design family.
 * - <text>/<tspan> → editable text layers (family, size, weight, fill, letter-spacing,
 *   explicit line breaks; box estimated from baselines + glyph-width tables, fit-text
 *   shrinks any overflow at render time).
 * - <image href="data:…"> (axis-aligned, unclipped) → image layers; the caller stores the
 *   bytes from `media[]` as project assets under the given revision ids.
 * - Solid-fill rect / rounded rect / circle → shape layers.
 * - Everything else (paths, groups without text such as logos, pattern fills = Figma
 *   image fills, gradients, strokes, clip paths, masks, filters) → a raster job: `rasters[]`
 *   carries a standalone, whitelisted SVG of exactly that element in frame coordinates; the
 *   caller renders it (sharp), trims it and calls `applyRasterBox` with the measured box.
 * - Short text over a small filled rounded rect → one `cta` text layer (background +
 *   radius), largest text → headline, next → subhead, small corner image or a
 *   "logo"-named group → logo, full-frame image → plate. Every layer gets an enter preset.
 *
 * Pure module: no Node imports (the parser is saxes; nothing is fetched or executed).
 */
import {
  campaignDesignSchema, familyFor, fontFamilyNameSchema, GENERIC_FONT_FAMILIES,
  type CampaignDesign, type DesignFamily, type DesignFont, type DesignLayerInput, type DesignLayerRole, type LayerMotion
} from './design'
import {
  Bounds, decompose, href, indexIds, inherited, multiply, num, parseSvgXml, parseTransform, pathPoints, prop,
  serializeSafe, urlRef, IDENTITY, apply, type Matrix, type Rect, type SvgNode
} from './svg-xml'

export { SvgParseError } from './svg-xml'

// ---------------------------------------------------------------------------
// Public types

export type ImportAspect = '9:16' | '4:5' | '1:1' | '16:9'

export interface SvgImportOptions {
  /** Font files the caller can attach (brand fonts): family → asset id. Matched case-insensitively. */
  fontAssets?: { family: string; revisionId: string }[]
  /** Families assumed installed where the render runs (declared `system: true`). */
  systemFonts?: string[]
  /** Family used for every unknown font (must be in fontAssets or systemFonts, else declared system). Default "Inter". */
  fallbackFont?: string
  /** Prefix for media revision ids (asset ids the caller registers). Default "figma". */
  assetPrefix?: string
  /** Motion length in seconds. Default 6. */
  duration?: number
  /** Value for design.mechanism. */
  mechanism?: string
  seed?: number
}

export interface SvgMedia {
  revisionId: string
  layerId: string
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  ext: 'png' | 'jpg' | 'webp'
  base64: string
}

export interface SvgRaster {
  revisionId: string
  layerId: string
  /** Standalone SVG (whitelisted) of this element in frame coordinates; `width`/`height` = frame px. */
  svg: string
  /** Box estimated from geometry (frame %); refine with `applyRasterBox` after trimming the render. */
  estimate: { x: number; y: number; w: number; h: number }
}

export interface SvgImportResult {
  design: CampaignDesign
  width: number
  height: number
  family: DesignFamily
  /** Nearest Ripple aspect, and whether the frame matches it within 3 %. */
  aspect: ImportAspect
  exactAspect: boolean
  media: SvgMedia[]
  rasters: SvgRaster[]
  warnings: string[]
  /** Per layer: how it was mapped (for tests / the import report). */
  mapped: { id: string; role: DesignLayerRole; kind: string; via: 'text' | 'shape' | 'image' | 'raster' | 'cta-merge' | 'label-merge' }[]
}

// ---------------------------------------------------------------------------
// Internals

interface Ctx {
  ctm: Matrix
  /** Ancestor opacity product. */
  opacity: number
  /** Ancestor elements (g / svg / use) to replay as wrappers when rasterising. */
  chain: SvgNode[]
  /** Ancestor ids (Figma layer names when "Include id" is on). */
  names: string[]
  /** A non-frame clip / mask / filter sits on an ancestor. */
  clipped: boolean
}

interface Part {
  node: SvgNode
  chain: SvgNode[]
  ctm: Matrix
  /** The element's own opacity was moved to the layer: serialize it at opacity 1. */
  ownInLayer?: boolean
  /** Replay ancestor opacity inside the raster (merged parts from different groups). */
  bakeAncestorOpacity?: boolean
}

type Item =
  | {
      t: 'text'; order: number; name?: string; text: string; family?: string; fontSize: number; weight: number
      color: string; opacity: number; letterSpacing: number; lineHeight: number
      align: 'left' | 'center' | 'right'; box: Rect; rotation: number; italic: boolean
    }
  | { t: 'shape'; order: number; name?: string; box: Rect; rotation: number; fill: string; radius: number; opacity: number; parts: Part[] }
  | { t: 'image'; order: number; name?: string; box: Rect; rotation: number; mime: SvgMedia['mime']; ext: SvgMedia['ext']; base64: string; fit: 'cover' | 'contain'; opacity: number }
  | { t: 'raster'; order: number; name?: string; box: Rect; opacity: number; ancestorOpacity: number; parts: Part[]; image: boolean; mergeable: boolean }

const SKIP = new Set([
  'defs', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'symbol', 'style', 'script',
  'title', 'desc', 'metadata', 'foreignObject', 'marker', '#text', 'font', 'font-face', 'animate', 'set', 'animateTransform'
])
const SHAPE_ELEMENTS = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'use', 'image'])

const DEFAULT_SYSTEM_FONTS = [
  'Arial', 'Helvetica', 'Helvetica Neue', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS',
  'Tahoma', 'Impact', 'Menlo', 'Monaco', 'SF Pro Display', 'SF Pro Text', 'Avenir', 'Avenir Next', 'Futura', 'Gill Sans'
]

const NAMED_COLORS: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00',
  orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', silver: '#c0c0c0', navy: '#000080',
  teal: '#008080', maroon: '#800000', lime: '#00ff00', aqua: '#00ffff', cyan: '#00ffff', fuchsia: '#ff00ff',
  magenta: '#ff00ff', olive: '#808000', pink: '#ffc0cb', transparent: 'transparent'
}

const LOGO_NAME = /logo|brand|wordmark|lockup|logotype/i
const CTA_VERB = /^(start|try|get|shop|buy|book|learn|sign|join|claim|order|apply|request|download|install|see|watch|explore|discover|contact|subscribe|register|save|grab|play|build|create|upgrade|reserve|schedule|talk|chat|find|call|go|let'?s)\b/i
const ATOMIC_NAME = /logo|icon|button|badge|wordmark|lockup|illustration|vector|graphic/i

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const round = (n: number, p = 3) => Math.round(n * 10 ** p) / 10 ** p

/** Parse an SVG colour into a design-schema colour (hex / rgba / transparent). */
export function normColor(raw: string | undefined, alpha = 1): string | undefined {
  if (!raw) return undefined
  let v = raw.trim().toLowerCase()
  if (v === 'none') return undefined
  if (v === 'currentcolor') v = '#000000'
  if (NAMED_COLORS[v]) v = NAMED_COLORS[v]!
  if (v === 'transparent') return 'transparent'
  let r: number, g: number, b: number, a = 1
  let m: RegExpMatchArray | null
  if ((m = v.match(/^#([0-9a-f]{3,4})$/))) {
    const h = m[1]!
    ;[r, g, b] = [0, 1, 2].map((i) => parseInt(h[i]! + h[i]!, 16)) as [number, number, number]
    if (h.length === 4) a = parseInt(h[3]! + h[3]!, 16) / 255
  } else if ((m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/))) {
    r = parseInt(m[1]!.slice(0, 2), 16)
    g = parseInt(m[1]!.slice(2, 4), 16)
    b = parseInt(m[1]!.slice(4, 6), 16)
    if (m[2]) a = parseInt(m[2], 16) / 255
  } else if ((m = v.match(/^rgba?\(([^)]*)\)$/))) {
    const p = m[1]!.split(/[\s,/]+/).filter(Boolean)
    const ch = (s: string | undefined) => (s?.endsWith('%') ? (parseFloat(s) / 100) * 255 : parseFloat(s ?? '0'))
    ;[r, g, b] = [ch(p[0]), ch(p[1]), ch(p[2])]
    if (p[3] !== undefined) a = p[3].endsWith('%') ? parseFloat(p[3]) / 100 : parseFloat(p[3])
    if (![r, g, b, a].every(Number.isFinite)) return undefined
  } else return undefined
  a = clamp(a * alpha, 0, 1)
  const hex = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0')
  if (a >= 0.999) return `#${hex(r)}${hex(g)}${hex(b)}`.toUpperCase()
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${round(a, 3)})`
}

function fontWeight(v: string | undefined): number {
  if (!v) return 400
  const k = v.trim().toLowerCase()
  if (k === 'bold' || k === 'bolder') return 700
  if (k === 'normal') return 400
  if (k === 'lighter') return 300
  const n = parseInt(k, 10)
  return Number.isFinite(n) ? clamp(Math.round(n / 100) * 100, 100, 900) : 400
}

/** First family of a font-family list, unquoted. */
export function firstFamily(v: string | undefined): string | undefined {
  if (!v) return undefined
  const f = v.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '').trim()
  return f || undefined
}

/** Rough advance width of a string in em (sans-serif metrics; good to ~10 %). */
export function measureEm(text: string, weight = 400): number {
  let w = 0
  for (const ch of text) {
    if (/[ilI.,:;'!|]/.test(ch)) w += 0.27
    else if (/[fjrt()[\]]/.test(ch)) w += 0.36
    else if (ch === ' ') w += 0.28
    else if (/[mwMW@]/.test(ch)) w += 0.88
    else if (/[A-Z]/.test(ch)) w += 0.68
    else if (/[0-9]/.test(ch)) w += 0.58
    else if (/[a-z]/.test(ch)) w += 0.54
    else if (/[\u{1F000}-\u{1FFFF}☀-➿]/u.test(ch)) w += 1.15
    else w += 0.6
  }
  return w * (weight >= 600 ? 1.06 : 1)
}

function letterSpacingEm(v: string | undefined, fontSize: number): number {
  if (!v || v === 'normal') return 0
  const n = parseFloat(v)
  if (!Number.isFinite(n)) return 0
  if (v.trim().endsWith('em')) return n
  if (v.trim().endsWith('%')) return n / 100
  return fontSize > 0 ? n / fontSize : 0
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40)
    .replace(/-+$/, '')

function nearestAspect(w: number, h: number): { aspect: ImportAspect; exact: boolean } {
  const r = w / h
  const opts: [ImportAspect, number][] = [['9:16', 9 / 16], ['4:5', 4 / 5], ['1:1', 1], ['16:9', 16 / 9]]
  let best = opts[0]!
  for (const o of opts) if (Math.abs(Math.log(r / o[1])) < Math.abs(Math.log(r / best[1]))) best = o
  return { aspect: best[0], exact: Math.abs(r / best[1] - 1) <= 0.03 }
}

// ---------------------------------------------------------------------------
// Main

export function importFigmaSvg(svgText: string, opts: SvgImportOptions = {}): SvgImportResult {
  const warnings: string[] = []
  const warn = (w: string) => {
    if (!warnings.includes(w)) warnings.push(w)
  }
  const root = parseSvgXml(svgText)
  const ids = indexIds(root)

  // Frame
  const vb = (root.attrs.viewBox ?? '').trim().split(/[\s,]+/).map(Number)
  const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0
  const attrW = num(root.attrs.width, NaN)
  const attrH = num(root.attrs.height, NaN)
  const W = hasVb ? vb[2]! : attrW
  const H = hasVb ? vb[3]! : attrH
  if (!(W > 0 && H > 0)) throw new Error('SVG frame has no width/height or viewBox')
  const pxW = Number.isFinite(attrW) && attrW > 0 ? attrW : W
  const pxH = Number.isFinite(attrH) && attrH > 0 ? attrH : H
  const scaleUp = Math.max(1, 1080 / Math.min(pxW, pxH))
  const baseW = clamp(Math.round(pxW * scaleUp), 16, 8192)
  const baseH = clamp(Math.round(pxH * scaleUp), 16, 8192)
  const rootCtm: Matrix = hasVb ? [1, 0, 0, 1, -vb[0]!, -vb[1]!] : IDENTITY
  const minSide = Math.min(W, H)
  const FA = W * H

  const isFrameClip = (id: string | undefined): boolean => {
    const c = id ? ids.get(id) : undefined
    if (!c || c.name !== 'clipPath') return false
    const kids = c.children.filter((k) => k.name !== '#text')
    if (kids.length !== 1 || kids[0]!.name !== 'rect' || kids[0]!.attrs.transform) return false
    const r = kids[0]!
    const x = num(r.attrs.x) + (hasVb ? -vb[0]! : 0)
    const y = num(r.attrs.y) + (hasVb ? -vb[1]! : 0)
    return x <= 0.5 && y <= 0.5 && x + num(r.attrs.width) >= W - 0.5 && y + num(r.attrs.height) >= H - 0.5
  }
  const clipsOf = (n: SvgNode): boolean => {
    const clip = urlRef(prop(n, 'clip-path'))
    return (!!clip && !isFrameClip(clip)) || !!urlRef(prop(n, 'mask')) || !!urlRef(prop(n, 'filter'))
  }
  const hasText = (n: SvgNode): boolean => n.name === 'text' || n.children.some(hasText)
  const hasImage = (n: SvgNode): boolean =>
    n.name === 'image' || (n.name !== '#text' && !!urlRef(prop(n, 'fill')) && ids.get(urlRef(prop(n, 'fill'))!)?.name === 'pattern') || n.children.some(hasImage)

  // Geometry bounds of a subtree in frame coordinates (superset; for estimates + heuristics).
  const boundsOf = (n: SvgNode, m: Matrix, b: Bounds, depth = 0): void => {
    if (depth > 64 || SKIP.has(n.name)) return
    const t = multiply(m, parseTransform(n.attrs.transform))
    switch (n.name) {
      case 'rect':
      case 'image':
        b.addRect(t, num(n.attrs.x), num(n.attrs.y), num(n.attrs.width), num(n.attrs.height))
        return
      case 'circle': {
        const r = num(n.attrs.r)
        b.addRect(t, num(n.attrs.cx) - r, num(n.attrs.cy) - r, 2 * r, 2 * r)
        return
      }
      case 'ellipse': {
        const rx = num(n.attrs.rx)
        const ry = num(n.attrs.ry)
        b.addRect(t, num(n.attrs.cx) - rx, num(n.attrs.cy) - ry, 2 * rx, 2 * ry)
        return
      }
      case 'line':
        b.add(...apply(t, num(n.attrs.x1), num(n.attrs.y1)))
        b.add(...apply(t, num(n.attrs.x2), num(n.attrs.y2)))
        return
      case 'polyline':
      case 'polygon': {
        const p = (n.attrs.points ?? '').trim().split(/[\s,]+/).map(Number)
        for (let i = 0; i + 1 < p.length; i += 2) b.add(...apply(t, p[i]!, p[i + 1]!))
        return
      }
      case 'path':
        for (const [x, y] of pathPoints(n.attrs.d ?? '')) b.add(...apply(t, x, y))
        return
      case 'use': {
        const ref = href(n)
        const target = ref?.startsWith('#') ? ids.get(ref.slice(1)) : undefined
        if (target && depth < 8) boundsOf({ ...target, attrs: { ...target.attrs, transform: '' }, name: target.name === 'symbol' ? 'g' : target.name }, multiply(t, [1, 0, 0, 1, num(n.attrs.x), num(n.attrs.y)]), b, depth + 1)
        return
      }
      case 'text': {
        const fs = num(inherited(n, 'font-size'), 16)
        for (const tp of [n, ...n.children.filter((c) => c.name === 'tspan')]) {
          const x = num(tp.attrs.x ?? n.attrs.x)
          const y = num(tp.attrs.y ?? n.attrs.y)
          const w = measureEm(tp.name === 'text' ? '' : tp.text, fontWeight(inherited(tp, 'font-weight'))) * fs
          b.addRect(t, x, y - fs, Math.max(w, 1), fs * 1.25)
        }
        return
      }
      default:
        for (const c of n.children) boundsOf(c, t, b, depth + 1)
    }
  }
  const toPct = (r: Rect): Rect => ({ x: (r.x / W) * 100, y: (r.y / H) * 100, w: (r.w / W) * 100, h: (r.h / H) * 100 })

  const items: Item[] = []
  let order = 0
  const nameOf = (n: SvgNode, ctx: Ctx): string | undefined => n.attrs.id ?? n.attrs['data-name'] ?? ctx.names[ctx.names.length - 1]

  const rasterItem = (n: SvgNode, ctx: Ctx, image: boolean, mergeable: boolean): Item => {
    const b = new Bounds()
    boundsOf(n, ctx.ctm, b)
    const r = b.rect() ?? { x: 0, y: 0, w: W, h: H }
    const own = clamp(num(prop(n, 'opacity'), 1), 0, 1)
    return {
      t: 'raster', order: order++, name: n.attrs.id ?? n.attrs['data-name'], box: r, opacity: ctx.opacity * own, ancestorOpacity: ctx.opacity,
      parts: [{ node: n, chain: ctx.chain, ctm: ctx.ctm, ownInLayer: true }], image, mergeable
    }
  }

  const walk = (n: SvgNode, ctx: Ctx, depth: number): void => {
    if (depth > 64 || SKIP.has(n.name)) return
    if (n.name === 'foreignObject') {
      warn('foreignObject content was skipped')
      return
    }
    if (prop(n, 'display') === 'none' || prop(n, 'visibility') === 'hidden') return
    const own = num(prop(n, 'opacity'), 1)
    if (own <= 0) return
    const ctm = multiply(ctx.ctm, parseTransform(n.attrs.transform))

    if (n.name === 'g' || n.name === 'a' || n.name === 'svg' || n.name === 'switch') {
      const clipped = clipsOf(n)
      const b = new Bounds()
      boundsOf(n, ctx.ctm, b)
      const area = b.rect() ? b.rect()!.w * b.rect()!.h : FA
      const name = n.attrs.id ?? n.attrs['data-name']
      const atomic =
        !hasText(n) && (!!(name && ATOMIC_NAME.test(name)) || !hasImage(n) || area < FA * 0.15)
      if (atomic && n.children.some((c) => !SKIP.has(c.name))) {
        items.push(rasterItem(n, ctx, hasImage(n), false))
        return
      }
      if (clipped && hasText(n)) warn('A clip/mask on a group with text was ignored so the text stays editable')
      const next: Ctx = {
        ctm,
        opacity: ctx.opacity * own,
        chain: [...ctx.chain, n],
        names: name ? [...ctx.names, name] : ctx.names,
        clipped: ctx.clipped || clipped
      }
      for (const c of n.children) walk(c, next, depth + 1)
      return
    }

    if (n.name === 'text') {
      const t = textItem(n, { ...ctx, ctm }, own)
      if (t) items.push(t)
      else items.push(rasterItem(n, ctx, false, false))
      return
    }

    if (!SHAPE_ELEMENTS.has(n.name)) {
      if (n.name !== 'tspan') warn(`<${n.name}> was skipped`)
      return
    }

    const d = decompose(ctm)
    const selfClip = clipsOf(n)
    const stroke = prop(n, 'stroke')
    const stroked = !!stroke && stroke !== 'none' && num(prop(n, 'stroke-width'), 1) > 0
    const simpleGeom = !d.skewed && !ctx.clipped && !selfClip && d.sy > 0

    if (n.name === 'image') {
      const ref = href(n) ?? ''
      const m = ref.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/)
      if (!m && !/^data:image\/gif;base64,/.test(ref)) {
        warn('An external image link was skipped (only embedded images are imported)')
        return
      }
      if (m && simpleGeom && Math.abs(d.rotation) < 0.01) {
        const x = num(n.attrs.x)
        const y = num(n.attrs.y)
        const [x0, y0] = apply(ctm, x, y)
        const w = num(n.attrs.width) * d.sx
        const h = num(n.attrs.height) * d.sy
        if (w > 0 && h > 0) {
          const kind = m[1] === 'png' ? 'png' : m[1] === 'webp' ? 'webp' : 'jpg'
          const par = n.attrs.preserveAspectRatio ?? ''
          items.push({
            t: 'image', order: order++, name: nameOf(n, ctx), box: { x: x0, y: y0, w, h }, rotation: 0,
            mime: kind === 'png' ? 'image/png' : kind === 'webp' ? 'image/webp' : 'image/jpeg', ext: kind,
            base64: m[2]!.replace(/\s+/g, ''), fit: /slice|none/.test(par) ? 'cover' : 'contain', opacity: ctx.opacity * own
          })
          return
        }
      }
      items.push(rasterItem(n, ctx, true, false))
      return
    }

    const fillRaw = inherited(n, 'fill') ?? '#000000'
    const patternFill = urlRef(fillRaw) && ids.get(urlRef(fillRaw)!)?.name === 'pattern'
    const fill = urlRef(fillRaw) ? undefined : normColor(fillRaw, num(prop(n, 'fill-opacity'), 1))
    if (fillRaw === 'none' && !stroked) return

    if ((n.name === 'rect' || n.name === 'circle') && fill && !stroked && simpleGeom) {
      let local: Rect
      let radius: number
      if (n.name === 'rect') {
        local = { x: num(n.attrs.x), y: num(n.attrs.y), w: num(n.attrs.width), h: num(n.attrs.height) }
        const rx = n.attrs.rx ?? n.attrs.ry
        radius = Math.min(num(rx), local.w / 2, local.h / 2)
      } else {
        const r = num(n.attrs.r)
        local = { x: num(n.attrs.cx) - r, y: num(n.attrs.cy) - r, w: 2 * r, h: 2 * r }
        radius = r
      }
      if (local.w > 0 && local.h > 0) {
        const [cx, cy] = apply(ctm, local.x + local.w / 2, local.y + local.h / 2)
        const w = local.w * d.sx
        const h = local.h * d.sy
        items.push({
          t: 'shape', order: order++, name: nameOf(n, ctx), box: { x: cx - w / 2, y: cy - h / 2, w, h }, rotation: round(d.rotation, 2),
          fill, radius: radius * Math.min(d.sx, d.sy), opacity: ctx.opacity * own, parts: [{ node: n, chain: ctx.chain, ctm: ctx.ctm }]
        })
        return
      }
    }
    if (urlRef(fillRaw) && !patternFill) warn('Gradient fills were rasterised')
    items.push(rasterItem(n, ctx, !!patternFill, !patternFill && !n.attrs.id))
  }

  /** <text> → text item, or undefined when it needs rasterising (skew / mirrored). */
  const textItem = (n: SvgNode, ctx: Ctx, own: number): Item | undefined => {
    const d = decompose(ctx.ctm)
    if (d.skewed || d.sy <= 0 || Math.abs(d.sx - d.sy) > 0.02 * d.sx) {
      warn('Skewed or mirrored text was rasterised')
      return undefined
    }
    if (ctx.clipped) warn('A clip/mask on a group with text was ignored so the text stays editable')
    interface Run { x?: number; y?: number; text: string; fs: number; weight: number; family?: string; fill?: string; ls?: string; anchor?: string; italic: boolean }
    const runs: Run[] = []
    const preserve = (el: SvgNode) => /preserve/.test(inherited(el, 'xml:space') ?? '') || /pre/.test(inherited(el, 'white-space') ?? '')
    const runOf = (el: SvgNode, text: string, x?: number, y?: number): Run => ({
      x, y, text,
      fs: num(inherited(el, 'font-size'), 16),
      weight: fontWeight(inherited(el, 'font-weight')),
      family: firstFamily(inherited(el, 'font-family')),
      fill: inherited(el, 'fill'),
      ls: inherited(el, 'letter-spacing'),
      anchor: inherited(el, 'text-anchor'),
      italic: /italic|oblique/.test(inherited(el, 'font-style') ?? '')
    })
    const hasTspan = n.children.some((c) => c.name === 'tspan')
    const pos = (v: string | undefined) => (v === undefined ? undefined : num(v.trim().split(/[\s,]+/)[0]))
    let first = true
    const visit = (el: SvgNode) => {
      for (const c of el.children) {
        if (c.name === '#text') {
          if (el === n && hasTspan && !c.text.trim()) continue
          const raw = preserve(el) ? c.text.replace(/\r?\n/g, ' ') : c.text.replace(/\s+/g, ' ')
          if (!raw) continue
          const x = el === n && first ? pos(n.attrs.x) : undefined
          const y = el === n && first ? pos(n.attrs.y) : undefined
          first = false
          runs.push(runOf(el, raw, x, y))
        } else if (c.name === 'tspan') {
          if (prop(c, 'display') === 'none') continue
          const inner = c.children.some((k) => k.name === 'tspan')
          if (inner) {
            visit(c)
            continue
          }
          const raw = preserve(c) ? c.text.replace(/\r?\n/g, ' ') : c.text.replace(/\s+/g, ' ')
          const x = pos(c.attrs.x) ?? (first ? pos(n.attrs.x) : undefined)
          const y = pos(c.attrs.y) ?? (first ? pos(n.attrs.y) : undefined)
          first = false
          if (raw) runs.push(runOf(c, raw, x, y))
        }
      }
    }
    visit(n)
    if (!runs.length) return undefined
    // Lines: a run with a new y (or an explicit x and y) starts a line.
    interface Line { x: number; y: number; runs: Run[] }
    const lines: Line[] = []
    let cx = 0
    let cy = 0
    for (const r of runs) {
      const ny = r.y ?? cy
      const nx = r.x ?? cx
      const last = lines[lines.length - 1]
      if (!last || (r.y !== undefined && Math.abs(ny - last.y) > 0.5)) lines.push({ x: nx, y: ny, runs: [r] })
      else last.runs.push(r)
      cy = ny
      cx = nx + measureEm(r.text, r.weight) * r.fs
    }
    // Dominant style = the one with the most characters.
    const chars = new Map<string, number>()
    for (const r of runs) {
      const k = JSON.stringify([r.fs, r.weight, r.family, r.fill, r.italic])
      chars.set(k, (chars.get(k) ?? 0) + r.text.trim().length)
    }
    if (chars.size > 1) warn('Mixed text styles inside one text block were flattened to its main style')
    const domKey = [...chars.entries()].sort((a, b) => b[1] - a[1])[0]![0]
    const dom = runs.find((r) => JSON.stringify([r.fs, r.weight, r.family, r.fill, r.italic]) === domKey)!
    const fs = dom.fs
    const lineTexts = lines.map((l) => l.runs.map((r) => r.text).join('').replace(/\s+$/, ''))
    const text = lineTexts.join('\n').replace(/^\s+/, '')
    if (!text.trim()) return undefined
    const ls = letterSpacingEm(dom.ls, fs)
    const widths = lines.map((l, i) => l.runs.reduce((s, r) => s + measureEm(r.text, r.weight) * r.fs, 0) + ls * fs * lineTexts[i]!.length)
    // Alignment: text-anchor, else whichever edge the lines share.
    let align: 'left' | 'center' | 'right' = dom.anchor === 'middle' ? 'center' : dom.anchor === 'end' ? 'right' : 'left'
    const lefts = lines.map((l, i) => (align === 'center' ? l.x - widths[i]! / 2 : align === 'right' ? l.x - widths[i]! : l.x))
    if (!dom.anchor || dom.anchor === 'start') {
      if (lines.length > 1) {
        const spread = (v: number[]) => Math.max(...v) - Math.min(...v)
        const L = spread(lefts)
        const C = spread(lefts.map((x, i) => x + widths[i]! / 2))
        const R = spread(lefts.map((x, i) => x + widths[i]!))
        if (L > fs * 0.3) align = C <= R ? 'center' : 'right'
      }
    }
    const lineHeight = lines.length > 1
      ? clamp(median(lines.slice(1).map((l, i) => l.y - lines[i]!.y)) / fs, 0.8, 2.5)
      : 1.2
    const ASC = 0.92
    const DESC = 0.24
    const maxW = Math.max(...widths)
    const boxW = maxW * 1.1 + fs * 0.3
    const minLeft = Math.min(...lefts)
    const maxRight = Math.max(...lefts.map((x, i) => x + widths[i]!))
    const centre = (minLeft + maxRight) / 2
    const left = align === 'left' ? minLeft - fs * 0.05 : align === 'right' ? maxRight - boxW + fs * 0.05 : centre - boxW / 2
    const top = lines[0]!.y - ((lineHeight - (ASC + DESC)) / 2 + ASC) * fs
    const boxH = lines.length * lineHeight * fs
    const [ccx, ccy] = apply(ctx.ctm, left + boxW / 2, top + boxH / 2)
    const w = boxW * d.sx
    const h = boxH * d.sx
    const color = normColor(dom.fill ?? '#000000', num(inherited(n, 'fill-opacity'), 1))
    if (!color) return undefined
    if (dom.italic) warn('Italic text is imported upright (the design model has no italic yet)')
    return {
      t: 'text', order: order++, name: n.attrs.id ?? n.attrs['data-name'], text, family: dom.family, fontSize: fs * d.sx,
      weight: dom.weight, color, opacity: ctx.opacity * own, letterSpacing: clamp(ls, -0.5, 1), lineHeight: round(lineHeight, 3),
      align, box: { x: ccx - w / 2, y: ccy - h / 2, w, h }, rotation: round(d.rotation, 2), italic: dom.italic
    }
  }

  const start: Ctx = { ctm: rootCtm, opacity: 1, chain: [], names: [], clipped: false }
  for (const c of root.children) walk(c, start, 0)
  if (!items.some((i) => i.t === 'text')) warn('No live text found: export the frame with "Outline text" turned off to keep text editable')

  // Merge runs of anonymous rasters (adjacent paths of one illustration) and cap the layer count.
  const merged: Item[] = []
  for (const it of items) {
    const prev = merged[merged.length - 1]
    if (it.t === 'raster' && prev?.t === 'raster' && it.mergeable && prev.mergeable && sameParent(prev.parts, it.parts)) {
      // Own opacities go back into the raster; the layer keeps the shared ancestor opacity.
      for (const p of [...prev.parts, ...it.parts]) p.ownInLayer = false
      prev.opacity = prev.ancestorOpacity
      prev.parts.push(...it.parts)
      prev.box = union(prev.box, it.box)
      continue
    }
    merged.push(it)
  }
  while (merged.length > 60) {
    const i = merged.findIndex((a, k) => k > 0 && a.t !== 'text' && merged[k - 1]!.t !== 'text' && a.t !== 'image' && merged[k - 1]!.t !== 'image')
    if (i < 0) break
    const a = merged[i - 1]!
    const b = merged[i]!
    const partsOf = (x: Item): Part[] => (x.t === 'raster' || x.t === 'shape' ? x.parts : [])
    const parts = [...partsOf(a), ...partsOf(b)]
    for (const p of parts) p.ownInLayer = false
    // Ancestor opacity is baked into the raster wrappers here (the parts may come from different groups).
    merged.splice(i - 1, 2, { t: 'raster', order: a.order, box: union(a.box, b.box), opacity: 1, ancestorOpacity: 1, parts: parts.map((p) => ({ ...p, bakeAncestorOpacity: true })), image: false, mergeable: true })
    warn('Very many shapes: neighbouring shapes were merged into single raster layers')
  }
  if (merged.filter((i) => i.t !== 'raster' && i.t !== 'shape').length > 64) throw new Error('Too many text/image layers in this frame (max 64)')

  // ---- Roles
  const area = (r: Rect) => r.w * r.h
  const contains = (outer: Rect, x: number, y: number) => x >= outer.x && x <= outer.x + outer.w && y >= outer.y && y <= outer.y + outer.h
  type Role = { role: DesignLayerRole; via: SvgImportResult['mapped'][number]['via']; cta?: Extract<Item, { t: 'shape' }> }
  const roles = new Map<Item, Role>()
  const dropped = new Set<Item>()
  const texts = merged.filter((i): i is Extract<Item, { t: 'text' }> => i.t === 'text')
  // Pills: short text centred on a small filled (rounded) rect just below it → one text layer with that background.
  // Only the most button-like pill becomes the `cta`; badges, eyebrows and stat chips stay `other` labels.
  const pills: { t: Extract<Item, { t: 'text' }>; shape: Extract<Item, { t: 'shape' }> }[] = []
  for (const t of texts) {
    const words = t.text.trim().split(/\s+/).length
    if (words > 5 || t.text.length > 32 || t.text.includes('\n')) continue
    const cx = t.box.x + t.box.w / 2
    const cy = t.box.y + t.box.h / 2
    const shape = merged
      .filter((s): s is Extract<Item, { t: 'shape' }> => s.t === 'shape' && s.order < t.order && !dropped.has(s))
      .filter((s) => area(s.box) < FA * 0.2 && contains(s.box, cx, cy) && s.box.h < t.fontSize * 4 && s.box.w > t.box.w * 0.5 && s.fill !== 'transparent')
      .sort((a, b) => b.order - a.order)[0]
    if (!shape) continue
    pills.push({ t, shape })
    dropped.add(shape)
  }
  const fillAlpha = (fill: string) => Number(fill.match(/^rgba\([^)]*,\s*([\d.]+)\)$/)?.[1] ?? 1)
  const ctaScore = ({ t, shape }: (typeof pills)[number]) => {
    const text = t.text.trim()
    let s = 0
    if (CTA_VERB.test(text)) s += 4
    if (fillAlpha(shape.fill) * shape.opacity >= 0.9) s += 2 // solid button, not a glassy chip
    else s -= 2
    if (/[a-z]/.test(text) && text.split(/\s+/).length >= 2) s += 1
    if (text === text.toUpperCase() && t.letterSpacing > 0.03) s -= 2 // tracked caps = eyebrow/badge
    if (!/[a-z]{2}/i.test(text)) s -= 3 // "4K", "<1s", "-50%": stat chips
    if (t.box.y + t.box.h / 2 > H * 0.5) s += 1
    return s + area(shape.box) / (FA * 0.02)
  }
  const bestPill = pills.length ? pills.reduce((a, b) => (ctaScore(b) > ctaScore(a) ? b : a)) : undefined
  // A lone badge isn't a button: the winner must look like one (an action verb, or solid fill + sentence text).
  const ctaPill = bestPill && ctaScore(bestPill) >= 2 ? bestPill : undefined
  for (const p of pills) roles.set(p.t, p === ctaPill ? { role: 'cta', via: 'cta-merge', cta: p.shape } : { role: 'other', via: 'label-merge', cta: p.shape })
  // Button whose background was rasterised (drop shadow, gradient, stroke): action-verb text over a small graphic.
  if (!ctaPill) {
    const btn = texts
      .filter((t) => !roles.has(t) && CTA_VERB.test(t.text.trim()) && t.text.trim().split(/\s+/).length <= 5 && !t.text.includes('\n'))
      .filter((t) => merged.some((s) => (s.t === 'raster' || s.t === 'shape') && s.order < t.order && area(s.box) < FA * 0.2 && contains(s.box, t.box.x + t.box.w / 2, t.box.y + t.box.h / 2)))
      .sort((a, b) => b.box.y - a.box.y)[0]
    if (btn) roles.set(btn, { role: 'cta', via: 'text' })
  }
  const ranked = texts.filter((t) => !roles.has(t)).sort((a, b) => b.fontSize - a.fontSize || a.order - b.order)
  if (ranked[0]) roles.set(ranked[0], { role: 'headline', via: 'text' })
  if (ranked[1] && ranked[1].fontSize < ranked[0]!.fontSize * 0.98) roles.set(ranked[1], { role: 'subhead', via: 'text' })
  else if (ranked[1]) roles.set(ranked[1], { role: 'subhead', via: 'text' })
  for (const t of ranked.slice(2)) roles.set(t, { role: 'other', via: 'text' })

  let background: string | undefined
  const cornerOf = (it: Item) => {
    const cx = (it.box.x + it.box.w / 2) / W
    const cy = (it.box.y + it.box.h / 2) / H
    return area(it.box) < FA * 0.08 && (cy < 0.2 || cy > 0.8) && (cx < 0.3 || cx > 0.7)
  }
  const isPicture = (it: Item) => it.t === 'image' || (it.t === 'raster' && it.image)
  // One corner logo when nothing is named "logo": embedded pictures first, then rasterised graphics, by z.
  const namedLogo = merged.some((it) => it.t !== 'text' && !!it.name && LOGO_NAME.test(it.name))
  const cornerLogo = namedLogo
    ? undefined
    : merged
        .filter((it) => (it.t === 'image' || it.t === 'raster') && !dropped.has(it) && cornerOf(it))
        .sort((a, b) => Number(isPicture(b)) - Number(isPicture(a)) || a.order - b.order)[0]
  for (const it of merged) {
    if (it.t === 'text' || dropped.has(it)) continue
    const full = area(it.box) >= FA * 0.9 && it.box.x <= W * 0.03 && it.box.y <= H * 0.03
    const named = !!it.name && LOGO_NAME.test(it.name)
    const via = it.t === 'image' ? 'image' : it.t === 'shape' ? 'shape' : 'raster'
    if (it.t === 'shape') {
      if (full && background === undefined && it.order === Math.min(...merged.map((m) => m.order))) background = it.fill
      roles.set(it, { role: full ? 'plate' : 'shape', via })
      continue
    }
    if (named || it === cornerLogo) roles.set(it, { role: 'logo', via })
    else if (full) roles.set(it, { role: 'plate', via })
    else roles.set(it, { role: isPicture(it) ? 'image' : 'shape', via })
  }

  // ---- Ids
  const used = new Set<string>()
  const counters: Record<string, number> = {}
  const idFor = (base: string): string => {
    let b = slug(base) || 'layer'
    if (!/^[a-z]/.test(b)) b = `l-${b}`
    b = b.slice(0, 40)
    let id = b
    while (used.has(id)) id = `${b}-${(counters[b] = (counters[b] ?? 1) + 1)}`
    used.add(id)
    return id
  }

  // ---- Fonts
  const assetFonts = new Map((opts.fontAssets ?? []).map((f) => [f.family.toLowerCase(), f]))
  const system = new Map([...DEFAULT_SYSTEM_FONTS, ...(opts.systemFonts ?? [])].map((f) => [f.toLowerCase(), f]))
  const fallback = opts.fallbackFont ?? 'Inter'
  const fontDecl = new Map<string, DesignFont[]>()
  const declare = (family: string, weight: number) => {
    const a = assetFonts.get(family.toLowerCase())
    const list = fontDecl.get(family) ?? []
    if (a) {
      if (!list.some((f) => 'revisionId' in f && f.weight === weight)) list.push({ family: a.family, revisionId: a.revisionId, weight })
    } else if (!list.length) list.push({ family, system: true })
    fontDecl.set(family, list)
  }
  const resolveFamily = (raw: string | undefined, weight: number): string => {
    if (raw && (GENERIC_FONT_FAMILIES as readonly string[]).includes(raw)) return raw
    const known = raw ? (assetFonts.get(raw.toLowerCase())?.family ?? system.get(raw.toLowerCase())) : undefined
    let family = known && fontFamilyNameSchema.safeParse(known).success ? known : undefined
    if (!family) {
      if (raw) warn(`Font "${raw}" isn't available; using ${fallback}`)
      family = fontFamilyNameSchema.safeParse(fallback).success ? fallback : 'sans-serif'
    }
    if (!(GENERIC_FONT_FAMILIES as readonly string[]).includes(family)) {
      const a = assetFonts.get(family.toLowerCase())
      declare(a?.family ?? family, weight)
      return a?.family ?? family
    }
    return family
  }

  // ---- Layers
  const duration = opts.duration ?? 6
  const prefix = slug(opts.assetPrefix ?? 'figma') || 'figma'
  const layers: DesignLayerInput[] = []
  const media: SvgMedia[] = []
  const rasters: SvgRaster[] = []
  const mapped: SvgImportResult['mapped'] = []
  const pct = (r: Rect) => {
    const p = toPct(r)
    return { x: round(clamp(p.x, -50, 150)), y: round(clamp(p.y, -50, 150)), w: round(clamp(p.w, 0.01, 200)), h: round(clamp(p.h, 0.01, 200)) }
  }
  const enterAt: Partial<Record<DesignLayerRole, number>> = { plate: 0, logo: 0.2, headline: 0.35, subhead: 0.7, cta: 1.1 }
  let extraDelay = 0
  const motionFor = (role: DesignLayerRole, isBackground: boolean): LayerMotion => {
    if (isBackground) return { start: 0, end: duration }
    const at = enterAt[role] ?? Math.min(2.2, 0.5 + (extraDelay += 0.12))
    const preset = role === 'plate' ? 'fade' : role === 'headline' || role === 'subhead' ? 'rise' : role === 'cta' ? 'pop' : role === 'logo' ? 'fade' : role === 'other' ? 'fade' : 'scale-in'
    const ease = role === 'cta' ? 'back-out' : role === 'headline' ? 'expo-out' : 'out'
    return { start: 0, end: duration, enter: { preset, at: Math.min(at, duration - 0.5), dur: role === 'plate' ? 0.8 : 0.6, ease } }
  }

  merged.forEach((it, z) => {
    if (dropped.has(it)) return
    const r = roles.get(it)!
    const preferred = ['headline', 'subhead', 'cta', 'logo', 'plate'].includes(r.role) ? r.role : undefined
    const id = idFor(preferred ?? (it.name && !/^(path|rect|vector|group|frame|mask|clip|image|pattern|ellipse)[\s_-]*\d*/i.test(it.name) ? it.name : r.role === 'other' ? 'text' : it.t === 'image' ? 'image' : r.role === 'image' ? 'image' : 'shape'))
    const isBackground = it.t === 'shape' && background !== undefined && r.role === 'plate' && it.fill === background
    const base = { id, role: r.role, z, opacity: round(clamp(it.opacity, 0, 1)), motion: motionFor(r.role, isBackground) }
    if (it.t === 'text') {
      const family = resolveFamily(it.family, it.weight)
      const fontSize = round(clamp((it.fontSize / minSide) * 100, 0.2, 60))
      const style: Record<string, unknown> = {
        fontFamily: family, fontWeight: it.weight, fontSize, lineHeight: clamp(it.lineHeight, 0.5, 3), color: it.color,
        textAlign: it.align, verticalAlign: 'top'
      }
      if (it.letterSpacing) style.letterSpacing = round(it.letterSpacing, 4)
      let box = pct(it.box)
      if (r.cta) {
        box = pct(r.cta.box)
        style.background = r.cta.fill
        style.textAlign = 'center'
        style.verticalAlign = 'middle'
        if (r.cta.radius > 0) style.borderRadius = round(clamp((r.cta.radius / minSide) * 100, 0, 100))
      }
      layers.push({ ...base, kind: 'text', box, rotation: it.rotation, text: it.text, style })
      mapped.push({ id, role: r.role, kind: 'text', via: r.via })
    } else if (it.t === 'shape') {
      const style: Record<string, unknown> = { background: it.fill }
      if (it.radius > 0) style.borderRadius = round(clamp((it.radius / minSide) * 100, 0, 100))
      layers.push({ ...base, kind: 'shape', box: pct(it.box), rotation: it.rotation, style })
      mapped.push({ id, role: r.role, kind: 'shape', via: 'shape' })
    } else if (it.t === 'image') {
      const revisionId = `${prefix}-${id}`
      media.push({ revisionId, layerId: id, mime: it.mime, ext: it.ext, base64: it.base64 })
      layers.push({ ...base, kind: 'image', box: pct(it.box), src: { revisionId }, fit: it.fit })
      mapped.push({ id, role: r.role, kind: 'image', via: 'image' })
    } else {
      const revisionId = `${prefix}-${id}`
      const estimate = pct(it.box)
      rasters.push({ revisionId, layerId: id, svg: rasterSvg(it.parts), estimate })
      layers.push({ ...base, kind: 'image', box: estimate, src: { revisionId }, fit: 'contain' })
      mapped.push({ id, role: r.role, kind: 'image', via: 'raster' })
    }
  })

  // Standalone SVG for one raster: root frame + every <defs> + ancestor wrappers (transform/clip/mask/filter).
  function rasterSvg(parts: Part[]): string {
    const defs: string[] = []
    const collect = (n: SvgNode) => {
      if (n.name === 'defs') defs.push(serializeSafe(n))
      else if (n.name !== 'clipPath' && n.name !== 'pattern' && n.name !== 'mask') n.children.forEach(collect)
    }
    collect(root)
    // Definitions placed outside <defs> (clipPath / gradients / patterns as direct children) too.
    const loose: string[] = []
    const collectLoose = (n: SvgNode) => {
      for (const c of n.children) {
        if (c.name === 'defs') continue
        if (['clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'symbol'].includes(c.name)) loose.push(serializeSafe(c))
        else collectLoose(c)
      }
    }
    collectLoose(root)
    const body = parts
      .map((p) => {
        let s = serializeSafe(p.node, p.ownInLayer ? { opacity: '1' } : {})
        for (const anc of [...p.chain].reverse()) {
          const a: Record<string, string> = {}
          if (anc.attrs.transform) a.transform = anc.attrs.transform
          if (p.bakeAncestorOpacity && prop(anc, 'opacity')) a.opacity = prop(anc, 'opacity')!
          for (const k of ['clip-path', 'mask', 'filter'] as const) {
            const v = prop(anc, k)
            if (v) a[k] = v
          }
          // Inherited text/fill presentation props so the element renders as it did.
          for (const k of ['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'font-family', 'font-size', 'font-weight']) {
            const v = prop(anc, k)
            if (v && !(k in a)) a[k] = v
          }
          s = serializeSafe({ name: 'g', attrs: a, children: [], text: '' }).replace('></g>', `>${s}</g>`)
        }
        return s
      })
      .join('')
    const vbAttr = hasVb ? vb.join(' ') : `0 0 ${W} ${H}`
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${round(pxW, 2)}" height="${round(pxH, 2)}" viewBox="${vbAttr}" fill="none">${defs.join('')}${loose.length ? `<defs>${loose.join('')}</defs>` : ''}${body}</svg>`
  }

  const fonts = [...fontDecl.values()].flat()
  const family = familyFor(baseW, baseH)
  const { aspect, exact } = nearestAspect(baseW, baseH)
  if (!exact) warn(`Frame ${round(pxW, 1)}×${round(pxH, 1)} isn't a standard ad size; it renders at ${aspect}`)
  if (aspect === '16:9') warn('Landscape frames render as 1:1 until Ripple adds a 16:9 output')
  const design = campaignDesignSchema.parse({
    format: 'campaign-design-v1',
    mechanism: opts.mechanism ?? 'Imported Figma frame',
    seed: opts.seed ?? 1,
    fps: 30,
    duration,
    background: { color: background ?? '#FFFFFF' },
    base: { width: baseW, height: baseH },
    fonts,
    layers,
    variants: { [family]: { width: baseW, height: baseH } }
  })
  return { design, width: baseW, height: baseH, family, aspect, exactAspect: exact, media, rasters, warnings, mapped }
}

/** Replace a raster layer's estimated box with the measured one (frame %). */
export function applyRasterBox(design: CampaignDesign, layerId: string, box: { x: number; y: number; w: number; h: number }): CampaignDesign {
  return campaignDesignSchema.parse({
    ...design,
    layers: design.layers.map((l) => (l.id === layerId ? { ...l, box: { x: round(box.x), y: round(box.y), w: round(Math.max(box.w, 0.01)), h: round(Math.max(box.h, 0.01)) } } : l))
  })
}

/** Drop a layer (e.g. a raster that rendered fully transparent). */
export function removeLayer(design: CampaignDesign, layerId: string): CampaignDesign {
  return campaignDesignSchema.parse({ ...design, layers: design.layers.filter((l) => l.id !== layerId), variants: Object.fromEntries(Object.entries(design.variants).map(([k, v]) => [k, v ? { ...v, layers: Object.fromEntries(Object.entries(v.layers).filter(([id]) => id !== layerId)) } : v])) })
}

/**
 * The whole frame as a whitelisted standalone SVG (no scripts, event handlers, external links, foreignObject),
 * sized to `width`×`height` px. For thumbnails / a flattened reference image; never the uploaded bytes.
 */
export function safeSvgDocument(svgText: string, size?: { width: number; height: number }): string {
  const root = parseSvgXml(svgText)
  const w = size?.width ?? num(root.attrs.width, 0)
  const h = size?.height ?? num(root.attrs.height, 0)
  const vb = (root.attrs.viewBox ?? '').trim() || `0 0 ${num(root.attrs.width, w)} ${num(root.attrs.height, h)}`
  const inner = root.children.map((c) => serializeSafe(c)).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="${vb.replace(/[^0-9.\s,-]/g, '')}" preserveAspectRatio="none" fill="none">${inner}</svg>`
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : 0
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y }
}

function sameParent(a: Part[], b: Part[]): boolean {
  return a[0]?.node.parent === b[0]?.node.parent
}

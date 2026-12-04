/**
 * Minimal, safe SVG DOM for the Figma import: parse (saxes, no DTD / entities / external
 * resources), geometry helpers (transforms, path bounds) and a WHITELIST serializer that
 * rebuilds standalone SVG fragments for rasterisation. Uploaded SVG is never served to a
 * browser; only `serializeSafe` output ever reaches a renderer (sharp / librsvg).
 *
 * Pure module: no Node imports.
 */
import { SaxesParser } from 'saxes'

export interface SvgNode {
  name: string
  attrs: Record<string, string>
  children: SvgNode[]
  /** Character data directly inside this element (text / tspan). */
  text: string
  parent?: SvgNode
}

export class SvgParseError extends Error {}

/** Max elements we accept (Figma exports are a few hundred; protects the walker). */
export const MAX_SVG_NODES = 20_000

export function parseSvgXml(xml: string): SvgNode {
  if (/<!ENTITY/i.test(xml)) throw new SvgParseError('SVG with entity declarations is not accepted')
  const parser = new SaxesParser({ xmlns: false, position: false })
  const root: SvgNode = { name: '#root', attrs: {}, children: [], text: '' }
  const stack: SvgNode[] = [root]
  let count = 0
  let error: Error | undefined
  parser.on('error', (e) => {
    error ??= e
  })
  parser.on('opentag', (tag) => {
    if (++count > MAX_SVG_NODES) throw new SvgParseError('SVG has too many elements')
    const parent = stack[stack.length - 1]!
    const attrs: Record<string, string> = {}
    for (const [k, v] of Object.entries(tag.attributes as Record<string, string>)) attrs[k] = String(v)
    const node: SvgNode = { name: localName(tag.name), attrs, children: [], text: '', parent }
    parent.children.push(node)
    if (!tag.isSelfClosing) stack.push(node)
  })
  parser.on('closetag', (tag) => {
    if (!tag.isSelfClosing && stack.length > 1) stack.pop()
  })
  const onText = (t: string) => {
    const top = stack[stack.length - 1]!
    if (top.name === 'text' || top.name === 'tspan' || top.name === 'style') {
      // Keep the order of text runs relative to tspans: store as a pseudo child.
      top.children.push({ name: '#text', attrs: {}, children: [], text: t, parent: top })
      top.text += t
    }
  }
  parser.on('text', onText)
  parser.on('cdata', onText)
  try {
    parser.write(xml).close()
  } catch (e) {
    throw new SvgParseError(`Not a readable SVG: ${(e as Error).message}`)
  }
  if (error) throw new SvgParseError(`Not a readable SVG: ${error.message}`)
  const svg = root.children.find((c) => c.name === 'svg')
  if (!svg) throw new SvgParseError('No <svg> root element')
  return svg
}

const localName = (n: string): string => {
  const i = n.indexOf(':')
  return i >= 0 && !n.startsWith('xlink') ? n.slice(i + 1) : n
}

// ---------------------------------------------------------------------------
// Attributes / style

export function styleMap(node: SvgNode): Record<string, string> {
  const s = node.attrs.style
  const out: Record<string, string> = {}
  if (!s) return out
  for (const part of s.split(';')) {
    const i = part.indexOf(':')
    if (i <= 0) continue
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim()
  }
  return out
}

/** Presentation value: inline style wins over the attribute. */
export function prop(node: SvgNode, name: string): string | undefined {
  const st = styleMap(node)[name]
  if (st !== undefined && st !== '') return st
  const a = node.attrs[name]
  return a === undefined || a === '' ? undefined : a
}

/** Inherited presentation value (walks ancestors). */
export function inherited(node: SvgNode | undefined, name: string): string | undefined {
  for (let n = node; n && n.name !== '#root'; n = n.parent) {
    const v = prop(n, name)
    if (v !== undefined && v !== 'inherit') return v
  }
  return undefined
}

export function num(v: string | undefined, fallback = 0): number {
  if (v === undefined) return fallback
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : fallback
}

export function href(node: SvgNode): string | undefined {
  return node.attrs.href ?? node.attrs['xlink:href']
}

/** `url(#id)` → id. */
export function urlRef(v: string | undefined): string | undefined {
  const m = v?.match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/)
  return m?.[1]
}

// ---------------------------------------------------------------------------
// Matrices: [a, b, c, d, e, f]

export type Matrix = [number, number, number, number, number, number]
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5]
  ]
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

export function parseTransform(v: string | undefined): Matrix {
  let out: Matrix = IDENTITY
  if (!v) return out
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(v))) {
    const a = (m[2]!.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)
    let t: Matrix = IDENTITY
    switch (m[1]) {
      case 'matrix':
        if (a.length === 6) t = a as Matrix
        break
      case 'translate':
        t = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0]
        break
      case 'scale':
        t = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0]
        break
      case 'rotate': {
        const r = ((a[0] ?? 0) * Math.PI) / 180
        const cos = Math.cos(r)
        const sin = Math.sin(r)
        const rot: Matrix = [cos, sin, -sin, cos, 0, 0]
        if (a.length >= 3) {
          const cx = a[1]!
          const cy = a[2]!
          t = multiply(multiply([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy])
        } else t = rot
        break
      }
      case 'skewX':
        t = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0]
        break
      case 'skewY':
        t = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0]
        break
    }
    out = multiply(out, t)
  }
  return out
}

export interface Decomposed {
  sx: number
  sy: number
  /** Degrees. */
  rotation: number
  skewed: boolean
}

export function decompose(m: Matrix): Decomposed {
  const sx = Math.hypot(m[0], m[1])
  const det = m[0] * m[3] - m[1] * m[2]
  const sy = sx === 0 ? 0 : det / sx
  const rotation = (Math.atan2(m[1], m[0]) * 180) / Math.PI
  // Columns orthogonal → no skew.
  const dot = m[0] * m[2] + m[1] * m[3]
  const skewed = Math.abs(dot) > 1e-6 * Math.max(1, sx * Math.abs(sy))
  return { sx, sy, rotation, skewed }
}

// ---------------------------------------------------------------------------
// Bounds

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export class Bounds {
  x0 = Infinity
  y0 = Infinity
  x1 = -Infinity
  y1 = -Infinity
  add(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < this.x0) this.x0 = x
    if (y < this.y0) this.y0 = y
    if (x > this.x1) this.x1 = x
    if (y > this.y1) this.y1 = y
  }
  addRect(m: Matrix, x: number, y: number, w: number, h: number): void {
    for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]] as const) this.add(...apply(m, px, py))
  }
  get empty(): boolean {
    return this.x1 < this.x0 || this.y1 < this.y0
  }
  rect(): Rect | undefined {
    return this.empty ? undefined : { x: this.x0, y: this.y0, w: this.x1 - this.x0, h: this.y1 - this.y0 }
  }
}

/** Approximate bounds of path data (control points included: a safe superset). */
export function pathPoints(d: string): [number, number][] {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? []
  const pts: [number, number][] = []
  let i = 0
  let cmd = ''
  let x = 0
  let y = 0
  let sx = 0
  let sy = 0
  const next = () => Number(tokens[i++])
  const isNum = () => i < tokens.length && !/[a-zA-Z]/.test(tokens[i]!)
  let guard = 0
  while (i < tokens.length && guard++ < 200_000) {
    if (/[a-zA-Z]/.test(tokens[i]!)) cmd = tokens[i++]!
    else if (!cmd) break
    const rel = cmd === cmd.toLowerCase()
    const C = cmd.toUpperCase()
    const pt = (px: number, py: number) => {
      const ax = rel ? x + px : px
      const ay = rel ? y + py : py
      pts.push([ax, ay])
      return [ax, ay] as const
    }
    switch (C) {
      case 'Z':
        x = sx
        y = sy
        continue
      case 'M': {
        if (!isNum()) continue
        ;[x, y] = pt(next(), next())
        sx = x
        sy = y
        cmd = rel ? 'l' : 'L'
        continue
      }
      case 'L':
      case 'T':
        if (!isNum()) continue
        ;[x, y] = pt(next(), next())
        continue
      case 'H': {
        if (!isNum()) continue
        const v = next()
        x = rel ? x + v : v
        pts.push([x, y])
        continue
      }
      case 'V': {
        if (!isNum()) continue
        const v = next()
        y = rel ? y + v : v
        pts.push([x, y])
        continue
      }
      case 'C': {
        if (!isNum()) continue
        pt(next(), next())
        pt(next(), next())
        ;[x, y] = pt(next(), next())
        continue
      }
      case 'S':
      case 'Q': {
        if (!isNum()) continue
        pt(next(), next())
        ;[x, y] = pt(next(), next())
        continue
      }
      case 'A': {
        if (!isNum()) continue
        const rx = Math.abs(next())
        const ry = Math.abs(next())
        next()
        next()
        next()
        const [ex, ey] = pt(next(), next())
        // Superset: the arc stays within the radii around both ends.
        const r = Math.max(rx, ry)
        pts.push([x - r, y - r], [x + r, y + r], [ex - r, ey - r], [ex + r, ey + r])
        x = ex
        y = ey
        continue
      }
      default:
        i++
    }
  }
  return pts
}

// ---------------------------------------------------------------------------
// Safe serializer (whitelist)

const SAFE_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan',
  'image', 'use', 'symbol', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'stop',
  'filter', 'feFlood', 'feColorMatrix', 'feOffset', 'feGaussianBlur', 'feBlend', 'feComposite', 'feMerge',
  'feMergeNode', 'feMorphology', 'feDropShadow'
])

const SAFE_ATTR = /^(?:id|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|fx|fy|width|height|d|points|transform|viewBox|preserveAspectRatio|fill|fill-opacity|fill-rule|clip-rule|stroke|stroke-width|stroke-opacity|stroke-linecap|stroke-linejoin|stroke-miterlimit|stroke-dasharray|stroke-dashoffset|opacity|clip-path|mask|filter|style|offset|stop-color|stop-opacity|gradientUnits|gradientTransform|spreadMethod|patternUnits|patternContentUnits|patternTransform|clipPathUnits|maskUnits|maskContentUnits|filterUnits|primitiveUnits|color-interpolation-filters|flood-color|flood-opacity|in|in2|result|stdDeviation|dx|dy|values|type|mode|operator|k1|k2|k3|k4|radius|font-family|font-size|font-weight|font-style|letter-spacing|text-anchor|dominant-baseline|xml:space|white-space|mix-blend-mode|visibility|display|href|xlink:href)$/

const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/

function safeAttrValue(name: string, value: string): string | undefined {
  if (name === 'href' || name === 'xlink:href') {
    if (value.startsWith('#') && /^#[\w.:-]+$/.test(value)) return value
    if (SAFE_DATA_IMAGE.test(value)) return value
    return undefined
  }
  // url(...) only to local fragments; nothing executable.
  const urls = value.match(/url\([^)]*\)/gi) ?? []
  if (/url\(/i.test(value) && (urls.length === 0 || !urls.every((u) => /^url\(\s*['"]?#[\w.:-]+['"]?\s*\)$/i.test(u)))) return undefined
  if (/javascript:|expression|@import|<|>/i.test(value)) return undefined
  return value
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function serializeSafe(node: SvgNode, extraAttrs: Record<string, string> = {}): string {
  if (node.name === '#text') return escText(node.text)
  if (!SAFE_ELEMENTS.has(node.name)) return ''
  const parts: string[] = []
  for (const [k, v] of Object.entries({ ...node.attrs, ...extraAttrs })) {
    if (!SAFE_ATTR.test(k)) continue
    const sv = safeAttrValue(k, v)
    if (sv === undefined) continue
    const name = k === 'href' ? 'xlink:href' : k
    parts.push(`${name}="${escAttr(sv)}"`)
  }
  const inner = node.children.map((c) => serializeSafe(c)).join('')
  return `<${node.name}${parts.length ? ' ' + parts.join(' ') : ''}>${inner}</${node.name}>`
}

/** Every element with an id, for url(#id) / href lookups. */
export function indexIds(root: SvgNode): Map<string, SvgNode> {
  const out = new Map<string, SvgNode>()
  const walk = (n: SvgNode) => {
    if (n.attrs.id && !out.has(n.attrs.id)) out.set(n.attrs.id, n)
    n.children.forEach(walk)
  }
  walk(root)
  return out
}

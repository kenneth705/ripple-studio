// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { animateDesign, endStateViolations, endsOnStatic } from './animate'
import { compileDesign } from './design-compile'
import { campaignDesignSchema, resolveVariant, type CampaignDesign } from './design'
import { DESIGN_FIXTURE } from './fixtures/design-fixture'

// jsdom ships no types here; only the constructor is needed.
const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string, o: object) => { window: { close: () => void } & Record<string, unknown> }
}
const here = path.dirname(fileURLToPath(import.meta.url))
const GSAP = readFileSync(path.join(here, '../vendor/gsap.min.js'), 'utf8')

type Wrap = { transform: string; opacity: string; clipPath: string; filter: string }

/** Everything a static shows: geometry, style, text, media, visibility (motion excluded). */
const staticOf = (d: CampaignDesign) => ({
  background: d.background,
  base: d.base,
  fonts: d.fonts,
  variants: d.variants,
  audio: d.audio,
  layers: d.layers.map(({ motion: _m, ...rest }) => rest)
})

/** Run the compiled video timeline in jsdom with the real GSAP and read each layer's motion wrapper at time t. */
function wrappersAt(design: CampaignDesign, t: number): Record<string, Wrap> {
  const html = compileDesign(design, { target: 'render', mode: 'video', mediaUrl: (id) => `${id}.png`, fontUrl: (id) => `${id}.woff2` })
  const inlined = html.replace('<script src="gsap.min.js"></script>', () => `<script>${GSAP}</script>`)
  const dom = new JSDOM(inlined, { runScripts: 'dangerously', pretendToBeVisual: true })
  const w = dom.window as unknown as { __timelines: Record<string, { seek: (t: number, s?: boolean) => void }>; document: Document }
  w.__timelines.main!.seek(t, false)
  const out: Record<string, Wrap> = {}
  for (const el of Array.from(w.document.querySelectorAll<HTMLElement>('.M'))) {
    out[el.id.slice(2)] = { transform: el.style.transform, opacity: el.style.opacity, clipPath: el.style.clipPath, filter: el.style.filter }
  }
  dom.window.close()
  return out
}

/** A GSAP-written transform that is the identity (or no transform at all). */
function isIdentity(transform: string): boolean {
  if (!transform) return true
  const nums = (re: RegExp) => [...transform.matchAll(re)].flatMap((m) => m[1]!.split(',').map((v) => parseFloat(v)))
  const translates = nums(/translate(?:3d)?\(([^)]*)\)/g)
  const scales = nums(/scale\(([^)]*)\)/g)
  const rotates = nums(/rotate\(([^)]*)\)/g)
  return translates.every((v) => Math.abs(v) < 1e-3) && scales.every((v) => Math.abs(v - 1) < 1e-4) && rotates.every((v) => Math.abs(v) < 1e-3)
}

const atRest = (s: Wrap) =>
  isIdentity(s.transform) &&
  (s.opacity === '' || parseFloat(s.opacity) === 1) &&
  (s.clipPath === '' || s.clipPath === 'none' || /^inset\(0(%|px)? 0(%|px)? 0(%|px)? 0(%|px)?\)$/.test(s.clipPath)) &&
  (s.filter === '' || s.filter === 'blur(0px)')

describe('animateDesign (static → motion, last frame = static)', () => {
  const motion = animateDesign(DESIGN_FIXTURE)

  it('keeps every static property and only changes motion + duration', () => {
    expect(motion.duration).toBe(6)
    expect(staticOf(motion)).toEqual(staticOf(DESIGN_FIXTURE))
    expect(() => campaignDesignSchema.parse(motion)).not.toThrow()
  })

  it('uses the treatment that suits the layers (cutout → product reveal): the product springs in, copy builds around it', () => {
    const by = Object.fromEntries(motion.layers.map((l) => [l.id, l.motion!]))
    expect(by.character!.keyframes![0]).toMatchObject({ t: 0, scale: 0.72, rotation: -9 })
    expect(by.character!.sweep).toBeDefined()
    expect(by.headline!.enter).toMatchObject({ preset: 'lines-up' })
    expect(by.subhead!.enter!.at).toBeGreaterThan(by.headline!.enter!.at)
    expect(by.logo!.enter).toMatchObject({ preset: 'fade' })
    for (const l of motion.layers) {
      expect(l.motion).toMatchObject({ start: 0, end: 6 })
      expect(l.motion!.exit).toBeUndefined()
      expect(l.motion!.loop).toBeUndefined()
      if (l.motion!.enter) expect(l.motion!.enter.at + l.motion!.enter.dur).toBeLessThanOrEqual(6 - 1.6 + 1e-9)
    }
  })

  it('the fixture as authored does NOT end on its static (plate push, loops); the animated one does', () => {
    expect(endsOnStatic(DESIGN_FIXTURE)).toBe(false)
    expect(endStateViolations(DESIGN_FIXTURE).join(' ')).toMatch(/plate ends off its static \(scale 1\.06\)/)
    expect(endStateViolations(motion)).toEqual([])
  })

  it.each(['square', 'tall', 'landscape'] as const)('real GSAP timeline: every layer is at its static state on the last frame (%s)', (family) => {
    const flat = resolveVariant(motion, family)
    const last = wrappersAt(flat, flat.duration - 1 / flat.fps)
    expect(Object.keys(last).sort()).toEqual(flat.layers.filter((l) => l.visible).map((l) => l.id).sort())
    for (const [id, s] of Object.entries(last)) expect(atRest(s), `${id} ${JSON.stringify(s)}`).toBe(true)
  })

  it('real GSAP timeline: frame 0 is NOT the static (it actually animates in)', () => {
    const first = wrappersAt(motion, 0)
    expect(first.character!.transform).toMatch(/scale\(0\.72/)
    expect(parseFloat(first.cta!.opacity)).toBe(0)
    const mid = wrappersAt(motion, 3.5)
    expect(atRest(mid.character!)).toBe(true) // the product has landed and holds
    expect(atRest(mid.cta!)).toBe(true)
  })

  it('squeezes late entrances into a short video so the hold still ends on the static', () => {
    const short = animateDesign(DESIGN_FIXTURE, { duration: 2, hold: 0.8 })
    expect(endStateViolations(short)).toEqual([])
    const last = wrappersAt(short, 2 - 1 / short.fps)
    for (const [id, s] of Object.entries(last)) expect(atRest(s), `${id} ${JSON.stringify(s)}`).toBe(true)
  })
})

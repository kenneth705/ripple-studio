// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { animateDesign, endStateViolations, endsOnStatic } from './animate'
import { compileDesign } from './design-compile'
import { campaignDesignSchema, resolveVariant, type CampaignDesign } from './design'
import { castOf, MOTION_TREATMENTS, pickTreatment, TREATMENT_INFO } from './motion-treatments'
import { DESIGN_FIXTURE } from './fixtures/design-fixture'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string, o: object) => { window: { close: () => void } & Record<string, unknown> }
}
const here = path.dirname(fileURLToPath(import.meta.url))
const GSAP = readFileSync(path.join(here, '../vendor/gsap.min.js'), 'utf8')

/**
 * A Figma-style launch ad (what the SVG importer produces): flat plate, glow, hero photo with stat chips on it, a
 * pill eyebrow (pill image + dot + label), headline, subhead with a coloured overlay phrase, a button (image + label
 * + arrow) and small print. Exercises grouping, chips and the CTA group.
 */
const LAUNCH: CampaignDesign = campaignDesignSchema.parse({
  format: 'campaign-design-v1', mechanism: 'launch', seed: 1, fps: 30, duration: 6,
  background: { color: '#09080D' }, base: { width: 1080, height: 1350 },
  layers: [
    { id: 'plate', role: 'plate', kind: 'shape', z: 0, box: { x: 0, y: 0, w: 100, h: 100 }, style: { background: '#09080D' } },
    { id: 'glow', role: 'shape', kind: 'image', z: 1, box: { x: 33, y: 0, w: 67, h: 47 }, src: { revisionId: 'glow' } },
    { id: 'image', role: 'image', kind: 'image', z: 2, box: { x: 6, y: 15.5, w: 88, h: 47 }, src: { revisionId: 'photo' }, fit: 'contain' },
    { id: 'logo', role: 'logo', kind: 'image', z: 3, box: { x: 6, y: 4.7, w: 13, h: 3 }, src: { revisionId: 'logo' } },
    { id: 'pill', role: 'shape', kind: 'image', z: 4, box: { x: 6, y: 9.9, w: 21.9, h: 3.3 }, src: { revisionId: 'pill' } },
    { id: 'dot', role: 'shape', kind: 'shape', z: 5, box: { x: 7.6, y: 11.1, w: 1.1, h: 0.9 }, style: { background: '#34D399' } },
    { id: 'eyebrow', role: 'other', kind: 'text', z: 6, box: { x: 6, y: 9.9, w: 21.9, h: 3.3 }, text: 'NOW ON FAL', style: { fontSize: 1.7 } },
    { id: 'headline', role: 'headline', kind: 'text', z: 7, box: { x: 5.6, y: 66.3, w: 70, h: 11.9 }, text: 'Generate 4K frames\nin under a second.', style: { fontSize: 7 } },
    { id: 'subhead', role: 'subhead', kind: 'text', z: 8, box: { x: 5.8, y: 79.5, w: 64.5, h: 5.6 }, text: 'One API for 600+ models.\nPay per output,', style: { fontSize: 2.6 } },
    { id: 'accent', role: 'other', kind: 'text', z: 9, box: { x: 25.7, y: 82.5, w: 19.3, h: 2.5 }, text: 'scale to zero.', style: { fontSize: 2.6, color: '#A78BFA' } },
    { id: 'chip-4k', role: 'other', kind: 'text', z: 10, box: { x: 69.6, y: 17.2, w: 11.1, h: 3.9 }, text: '4K', style: { fontSize: 2, background: 'rgba(9,8,13,0.7)' } },
    { id: 'chip-1s', role: 'other', kind: 'text', z: 11, box: { x: 81.9, y: 17.2, w: 10.2, h: 3.9 }, text: '<1s', style: { fontSize: 2, background: 'rgba(9,8,13,0.7)' } },
    { id: 'button', role: 'shape', kind: 'image', z: 12, box: { x: 4.2, y: 87.7, w: 32.3, h: 9.4 }, src: { revisionId: 'button' } },
    { id: 'cta', role: 'cta', kind: 'text', z: 13, box: { x: 10.2, y: 90.5, w: 20.1, h: 2.7 }, text: 'Start building', style: { fontSize: 2.8 } },
    { id: 'arrow', role: 'shape', kind: 'image', z: 14, box: { x: 30.4, y: 91.3, w: 1.6, h: 1.1 }, src: { revisionId: 'arrow' } },
    { id: 'url', role: 'other', kind: 'text', z: 15, box: { x: 70.3, y: 91, w: 13.1, h: 1.8 }, text: 'fal.ai/models', style: { fontSize: 1.85 } }
  ]
})

/** Type only (no pictures at all). */
const TYPE_ONLY: CampaignDesign = campaignDesignSchema.parse({
  format: 'campaign-design-v1', mechanism: 'type', seed: 1, fps: 30, duration: 6,
  background: { color: '#111111' }, base: { width: 1080, height: 1080 },
  layers: [
    { id: 'headline', role: 'headline', kind: 'text', z: 1, box: { x: 8, y: 30, w: 80, h: 20 }, text: 'Payroll in\n90 seconds.', style: { fontSize: 9 } },
    { id: 'subhead', role: 'subhead', kind: 'text', z: 2, box: { x: 8, y: 55, w: 70, h: 8 }, text: 'Every country, one platform.', style: { fontSize: 3 } },
    { id: 'cta', role: 'cta', kind: 'text', z: 3, box: { x: 8, y: 80, w: 30, h: 7 }, text: 'Book a demo', style: { fontSize: 2.6, background: '#7a005d' } }
  ]
})

type El = { transform: string; opacity: string; clipPath: string; filter: string }

/** Run the compiled video timeline in jsdom with the real GSAP; read every animated element at time t. */
function stateAt(design: CampaignDesign, t: number): { m: Record<string, El>; words: Record<string, El[]>; sweeps: Record<string, string> } {
  const html = compileDesign(design, { target: 'render', mode: 'video', mediaUrl: (id) => `${id}.png`, fontUrl: (id) => `${id}.woff2` })
  const inlined = html.replace('<script src="gsap.min.js"></script>', () => `<script>${GSAP}</script>`)
  const dom = new JSDOM(inlined, { runScripts: 'dangerously', pretendToBeVisual: true })
  const w = dom.window as unknown as { __timelines: Record<string, { seek: (t: number, s?: boolean) => void }>; document: Document }
  w.__timelines.main!.seek(t, false)
  const read = (el: HTMLElement): El => ({ transform: el.style.transform, opacity: el.style.opacity, clipPath: el.style.clipPath, filter: el.style.filter })
  const m: Record<string, El> = {}
  const words: Record<string, El[]> = {}
  const sweeps: Record<string, string> = {}
  for (const el of Array.from(w.document.querySelectorAll<HTMLElement>('.M'))) m[el.id.slice(2)] = read(el)
  for (const el of Array.from(w.document.querySelectorAll<HTMLElement>('.w'))) {
    const id = el.closest<HTMLElement>('.C')!.id.slice(2)
    ;(words[id] ??= []).push(read(el))
  }
  for (const el of Array.from(w.document.querySelectorAll<HTMLElement>('.SWb'))) sweeps[el.id.slice(3)] = el.style.opacity
  dom.window.close()
  return { m, words, sweeps }
}

function isIdentity(transform: string): boolean {
  if (!transform) return true
  const nums = (re: RegExp) => [...transform.matchAll(re)].flatMap((x) => x[1]!.split(',').map((v) => parseFloat(v)))
  return (
    nums(/translate(?:3d)?\(([^)]*)\)/g).every((v) => Math.abs(v) < 1e-3) &&
    nums(/scale\(([^)]*)\)/g).every((v) => Math.abs(v - 1) < 1e-4) &&
    nums(/rotate\(([^)]*)\)/g).every((v) => Math.abs(v) < 1e-3)
  )
}
const atRest = (s: El) =>
  isIdentity(s.transform) &&
  (s.opacity === '' || parseFloat(s.opacity) === 1) &&
  (s.clipPath === '' || s.clipPath === 'none' || /^inset\(0(%|px)? 0(%|px)? 0(%|px)? 0(%|px)?\)$/.test(s.clipPath)) &&
  (s.filter === '' || s.filter === 'blur(0px)')

const staticOf = (d: CampaignDesign) => ({ ...d, duration: 0, layers: d.layers.map(({ motion: _m, ...rest }) => rest) })

const CASES = { launch: LAUNCH, fixture: DESIGN_FIXTURE, 'type-only': TYPE_ONLY }

describe('cast: what each layer is', () => {
  it('groups a button with its label + arrow and a pill with its dot + label; an overlay phrase rides on the subhead', () => {
    const c = castOf(LAUNCH)
    expect(Object.fromEntries(c.memberOf)).toEqual({ dot: 'pill', eyebrow: 'pill', accent: 'subhead', cta: 'button', arrow: 'button' })
    const slot = (id: string) => c.roots.find((r) => r.layer.id === id)!.slot
    expect([slot('plate'), slot('glow'), slot('image'), slot('logo'), slot('pill'), slot('headline'), slot('subhead')]).toEqual(['backdrop', 'decor', 'hero', 'logo', 'chip', 'headline', 'subhead'])
    expect([slot('chip-4k'), slot('chip-1s'), slot('button'), slot('url')]).toEqual(['chip', 'chip', 'cta', 'minor'])
  })

  it('picks a treatment from the layers: cutout → product, many layered parts → assemble, type only → kinetic', () => {
    expect(pickTreatment(DESIGN_FIXTURE)).toBe('product')
    expect(pickTreatment(LAUNCH)).toBe('assemble')
    expect(pickTreatment(TYPE_ONLY)).toBe('kinetic')
    expect(Object.keys(TREATMENT_INFO)).toEqual([...MOTION_TREATMENTS])
  })
})

describe.each(Object.entries(CASES))('treatments on %s', (_name, design) => {
  it.each(MOTION_TREATMENTS)('%s: keeps the static, ends on it (endsOnStatic), every element at rest on the real last frame', (treatment) => {
    const motion = animateDesign(design, { treatment })
    expect(staticOf(motion)).toEqual(staticOf(design))
    expect(endStateViolations(motion)).toEqual([])
    expect(endsOnStatic(motion)).toBe(true)
    for (const l of motion.layers) {
      expect(l.motion).toMatchObject({ start: 0, end: 6 })
      expect(l.motion!.exit).toBeUndefined()
      expect(l.motion!.loop).toBeUndefined()
    }
    const families = Object.keys(design.variants).length ? (['square', 'tall', 'landscape'] as const) : (['square'] as const)
    for (const family of families) {
      const flat = Object.keys(design.variants).length ? resolveVariant(motion, family) : motion
      const last = stateAt(flat, flat.duration - 1 / flat.fps)
      for (const [id, s] of Object.entries(last.m)) expect(atRest(s), `${treatment} ${family} ${id} ${JSON.stringify(s)}`).toBe(true)
      for (const [id, ws] of Object.entries(last.words)) for (const s of ws) expect(atRest(s), `${treatment} ${id} word ${JSON.stringify(s)}`).toBe(true)
      for (const [id, o] of Object.entries(last.sweeps)) expect(o, `${treatment} ${id} sweep`).toBe('0')
    }
  })

  it.each(MOTION_TREATMENTS)('%s: the layers themselves move (not just the plate), and not all at once', (treatment) => {
    const motion = animateDesign(design, { treatment })
    const moving = (t: number) => {
      const s = stateAt(motion, t)
      const ids = new Set<string>()
      for (const [id, e] of Object.entries(s.m)) if (!atRest(e)) ids.add(id)
      for (const [id, ws] of Object.entries(s.words)) if (ws.some((e) => !atRest(e))) ids.add(id)
      const plate = motion.layers.filter((l) => l.role === 'plate').map((l) => l.id)
      return [...ids].filter((id) => !plate.includes(id))
    }
    const early = moving(0.3)
    const mid = moving(1.2)
    expect(mid.length, `${treatment} at 1.2s`).toBeGreaterThanOrEqual(1)
    expect(new Set([...early, ...mid]).size, `${treatment} early+mid`).toBeGreaterThanOrEqual(Math.min(3, motion.layers.length - 1))
    // Staggered: the layers do not all start at the same moment.
    const starts = new Set(motion.layers.map((l) => l.motion?.enter?.at ?? l.motion?.keyframes?.[0]?.t ?? 0))
    expect(starts.size).toBeGreaterThan(1)
  })
})

describe('treatment specifics', () => {
  it('assemble: hero wipes up while it settles, logo + eyebrow fly in, headline rises line by line, CTA flies up last as one group', () => {
    const d = animateDesign(LAUNCH, { treatment: 'assemble' })
    const by = Object.fromEntries(d.layers.map((l) => [l.id, l.motion!]))
    expect(by.image!.enter).toMatchObject({ preset: 'wipe-up' })
    expect(by.image!.keyframes![0]).toMatchObject({ t: 0, scale: 1.18 })
    expect(by.logo!.enter!.preset).toBe('fly-right')
    expect(by.pill!.enter!.preset).toBe('fly-right')
    expect(by.headline!.enter!.preset).toBe('lines-up')
    expect(by.button!.enter).toMatchObject({ preset: 'fly-up', ease: 'back-out' })
    // Members share their root's motion and pivot on it.
    expect(by.cta).toEqual({ ...by.button, anchor: 'button' })
    expect(by.arrow).toEqual({ ...by.button, anchor: 'button' })
    expect(by.dot).toEqual({ ...by.pill, anchor: 'pill' })
    // The overlay phrase rises with the second subhead line.
    expect(by.accent!.enter!.preset).toBe('lines-up')
    expect(by.accent!.enter!.at).toBeGreaterThan(by.subhead!.enter!.at)
    const lastEnter = Math.max(...d.layers.map((l) => l.motion!.enter!.at))
    expect(by.button!.enter!.at).toBeGreaterThan(by.headline!.enter!.at)
    expect(lastEnter).toBeLessThan(3)
    // Real timeline: mid-reveal, line 1 of the headline is rising through its mask, line 2 hasn't started.
    const s = stateAt(d, 0.95)
    expect(s.words.headline).toHaveLength(7)
    expect(s.words.headline!.slice(0, 3).every((w) => !atRest(w))).toBe(true)
    expect(s.words.headline!.slice(3).every((w) => w.transform.includes('140%'))).toBe(true)
  })

  it('parallax: near layers start displaced further than far ones and all converge', () => {
    const d = animateDesign(LAUNCH, { treatment: 'parallax' })
    const first = (id: string) => d.layers.find((l) => l.id === id)!.motion!.keyframes![0]!
    expect(Math.abs(first('button').x!)).toBeGreaterThan(Math.abs(first('headline').x!))
    expect(Math.abs(first('headline').x!)).toBeGreaterThan(Math.abs(first('image').x!))
    for (const l of d.layers) if (l.motion!.keyframes) expect(l.motion!.keyframes!.at(-1)).toMatchObject({ scale: 1 })
  })

  it('kinetic: the headline opens oversized in the middle of the frame, then settles; the rest waits for it', () => {
    const d = animateDesign(LAUNCH, { treatment: 'kinetic' })
    const h = d.layers.find((l) => l.id === 'headline')!.motion!
    expect(h.enter!.preset).toBe('words-up')
    expect(h.keyframes![0]!.scale!).toBeGreaterThan(1.1)
    expect(h.keyframes![0]!.y!).toBeLessThan(-15) // moved up to the frame centre
    const settle = h.keyframes!.at(-1)!
    expect(settle).toMatchObject({ x: 0, y: 0, scale: 1 })
    for (const l of d.layers) if (l.id !== 'headline' && l.role !== 'plate') expect(l.motion!.enter!.at, l.id).toBeGreaterThanOrEqual(1.5)
  })

  it('product: a cutout springs in with a turn and a light sweep; a photo opens through an iris; copy follows', () => {
    const cut = animateDesign(DESIGN_FIXTURE, { treatment: 'product' })
    const c = cut.layers.find((l) => l.id === 'character')!.motion!
    expect(c.keyframes![0]).toMatchObject({ t: 0, rotation: -9 })
    expect(c.sweep).toBeDefined()
    const photo = animateDesign(LAUNCH, { treatment: 'product' }).layers.find((l) => l.id === 'image')!.motion!
    expect(photo.enter!.preset).toBe('iris')
    expect(photo.sweep).toBeDefined()
    const s = stateAt(animateDesign(LAUNCH, { treatment: 'product' }), 0.5)
    expect(s.m.image!.clipPath).toMatch(/^circle\(/)
  })

  it('a short video squeezes the choreography and still ends on the static', () => {
    for (const treatment of MOTION_TREATMENTS) {
      const d = animateDesign(LAUNCH, { treatment, duration: 3, hold: 1 })
      expect(endStateViolations(d)).toEqual([])
      const last = stateAt(d, 3 - 1 / 30)
      for (const [id, s] of Object.entries(last.m)) expect(atRest(s), `${treatment} ${id}`).toBe(true)
      for (const ws of Object.values(last.words)) for (const s of ws) expect(atRest(s)).toBe(true)
    }
  })
})

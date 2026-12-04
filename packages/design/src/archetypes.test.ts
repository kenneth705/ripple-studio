import { describe, expect, it } from 'vitest'
import {
  AD_SIZES,
  ARCHETYPES,
  archetypeCatalogue,
  brandPalette,
  buildArchetypeDesign,
  CONTENT_EM,
  contrast,
  heroAspect,
  heroCopyZones,
  LAYOUT_FAMILIES,
  textLayoutOverlap,
  wrapText,
  type ArchetypeLook
} from './archetypes'
import { SIZE_FRAMES } from './design'
import { resolveSize, SIZE_SAFE } from './reflow'

const brand = {
  colors: { primary: '#7a005d', secondary: '#e7afef', accent: '#f0a030', background: '#ffffff', text: '#1b1b1f', primary_deep: '#4a0039', primary_light: '#a8327f' },
  fonts: { heading: 'Poppins', body: 'Lato' }
}
const looks: ArchetypeLook[] = [
  { ground: '#4A0039', ink: '#FFFFFF', accent: '#F0A030', surface: '#E7AFEF', displayWeight: 800, bodyWeight: 400, scaleRatio: 1.5, ctaShape: 'rounded' },
  { ground: '#FFFFFF', ink: '#4A0039', accent: '#7A005D', surface: '#E7AFEF', displayWeight: 700, bodyWeight: 400, scaleRatio: 1.333, ctaShape: 'pill' },
  { ground: '#7A005D', ink: '#FFFFFF', accent: '#F0A030', surface: '#FFFFFF', displayWeight: 900, bodyWeight: 500, scaleRatio: 1.618, ctaShape: 'square' }
]
const copy = {
  eyebrow: "SF startups, this one's for you",
  headline: 'One system for HR, IT and payroll.',
  subhead: 'Replace your disconnected tools with one place to run your people.',
  offer: '$5,000',
  cta: 'Book a demo',
  legal: '*Terms apply.',
  attribution: 'Parker, founder',
  'label-a': 'Today',
  'line-a': 'Six tools that never talk',
  'label-b': 'With us',
  'line-b': 'One system that just works',
  'item-1': 'Payroll in 90 seconds',
  'item-2': 'Laptops shipped on day one',
  'item-3': 'Every app, one login',
  'offer-label': 'in payroll credits*'
}
const logo = { primary: { id: 'logo-p', aspect: 4.4 }, inverse: { id: 'logo-i', aspect: 4.4 } }
const heroes = { '4:5': 'plate-45', '9:16': 'plate-916', '1:1': 'plate-11' }
const fonts = [{ family: 'Poppins', system: true as const }, { family: 'Lato', system: true as const }]

const build = (i: number, c: Record<string, string> = copy) =>
  buildArchetypeDesign({ archetype: ARCHETYPES[i % ARCHETYPES.length]!, look: looks[i % looks.length]!, copy: c, brand, logo, heroes, fonts })

describe('archetype library', () => {
  it('has 8-12 archetypes over several layout families, each with all three sizes and a CTA', () => {
    expect(ARCHETYPES.length).toBeGreaterThanOrEqual(8)
    expect(ARCHETYPES.length).toBeLessThanOrEqual(12)
    expect(new Set(ARCHETYPES.map((a) => a.family)).size).toBeGreaterThanOrEqual(6)
    for (const a of ARCHETYPES) {
      expect(LAYOUT_FAMILIES).toContain(a.family)
      expect(a.slots.cta, a.id).toBeDefined()
      for (const s of AD_SIZES) {
        const slots = a.sizes[s].regions.flatMap((r) => r.slots)
        expect(slots, `${a.id} ${s}`).toContain('cta')
        expect(slots, `${a.id} ${s}`).toContain('logo')
        for (const id of Object.keys(a.slots)) expect(slots, `${a.id} ${s} places ${id}`).toContain(id)
      }
    }
    expect(archetypeCatalogue()).toContain('offer-hero')
    expect(archetypeCatalogue(['offer-hero'])).not.toContain('offer-hero [')
  })

  for (const [i, a] of ARCHETYPES.entries()) {
    describe(a.id, () => {
      const r = build(i)
      for (const size of AD_SIZES) {
        it(`${size}: words, logo and CTA inside the safe zone; type at or above the floor; text fits its box`, () => {
          const d = resolveSize(r.design, size)
          const safe = SIZE_SAFE[size]
          const vis = d.layers.filter((l) => l.visible)
          const read = vis.filter((l) => l.kind === 'text' || l.role === 'logo')
          expect(read.some((l) => l.role === 'cta')).toBe(true)
          expect(read.some((l) => l.role === 'logo')).toBe(true)
          for (const l of read) {
            expect(l.box.x, `${l.id} left`).toBeGreaterThanOrEqual(safe.left * 100 - 0.01)
            expect(l.box.x + l.box.w, `${l.id} right`).toBeLessThanOrEqual(100 - safe.right * 100 + 0.01)
            expect(l.box.y, `${l.id} top`).toBeGreaterThanOrEqual(safe.top * 100 - 0.01)
            expect(l.box.y + l.box.h, `${l.id} bottom`).toBeLessThanOrEqual(100 - safe.bottom * 100 + 0.01)
          }
          const frame = SIZE_FRAMES[size]
          const U = Math.min(frame.width, frame.height) / 100
          for (const l of vis.filter((x) => x.kind === 'text')) {
            const fs = l.style.fontSize!
            expect(fs, `${l.id} size`).toBeGreaterThanOrEqual(2.6)
            const pad = Array.isArray(l.style.padding) ? l.style.padding : [0, 0]
            const w = (l.box.w / 100) * frame.width - 2 * pad[1]! * U
            const h = (l.box.h / 100) * frame.height - 2 * pad[0]! * U
            const { lines, fits } = wrapText(l.text!, fs * U, w * 0.97, l.style.fontWeight, l.style.letterSpacing)
            expect(fits, `${l.id} every word fits`).toBe(true)
            expect(lines * fs * U * (l.style.lineHeight ?? 1.2), `${l.id} height`).toBeLessThanOrEqual(h + 1)
          }
          // No two text layers overlap.
          const texts = vis.filter((x) => x.kind === 'text')
          for (const p of texts)
            for (const q of texts) {
              if (p === q) continue
              const ix = Math.min(p.box.x + p.box.w, q.box.x + q.box.w) - Math.max(p.box.x, q.box.x)
              const iy = Math.min(p.box.y + p.box.h, q.box.y + q.box.h) - Math.max(p.box.y, q.box.y)
              expect(ix > 0.2 && iy > 0.2, `${p.id} overlaps ${q.id}`).toBe(false)
            }
        })

        it(`${size}: only brand colours and brand fonts; text reads on what is behind it`, () => {
          const d = resolveSize(r.design, size)
          const palette = new Set(brandPalette(brand))
          expect(palette.has(d.background.color.toUpperCase())).toBe(true)
          for (const l of d.layers.filter((x) => x.visible)) {
            if (l.style.color) expect(palette.has(l.style.color.toUpperCase()), `${l.id} ink ${l.style.color}`).toBe(true)
            if (l.style.background) expect(palette.has(l.style.background.toUpperCase()), `${l.id} fill ${l.style.background}`).toBe(true)
            if (l.kind === 'text') expect(['Poppins', 'Lato']).toContain(l.style.fontFamily)
            if (l.kind === 'text' && l.style.background) expect(contrast(l.style.color!, l.style.background)).toBeGreaterThanOrEqual(4.5)
          }
          expect(d.fonts.map((f) => f.family).sort()).toEqual(['Lato', 'Poppins'])
        })
      }

      it('the master is 4:5 and the other sizes carry full overrides', () => {
        expect(r.design.base).toEqual({ width: 1080, height: 1350 })
        expect(Object.keys(r.design.sizes ?? {}).sort()).toEqual(['1:1', '9:16'])
        if (a.sizes['4:5'].hero) {
          expect(heroAspect(a, '4:5')).toBeGreaterThan(0)
          const d916 = resolveSize(r.design, '9:16')
          expect(d916.layers.find((l) => l.visible && l.kind === 'image' && l.role !== 'logo')?.src?.revisionId).toBe('plate-916')
        }
      })
    })
  }

  it('every archetype has a picture in every size; in 9:16 it fills (part of) the band below the text safe zone', () => {
    for (const a of ARCHETYPES)
      for (const s of AD_SIZES) {
        const h = a.sizes[s].hero
        expect(h, `${a.id} ${s}`).toBeDefined()
        if (s === '9:16') expect(h!.box[1] + h!.box[3], `${a.id} 9:16 reaches the lower band`).toBeGreaterThanOrEqual(78)
      }
  })

  it('the accent goes on ONE element per frame; the plan CTA fill is honoured', () => {
    for (const [i, a] of ARCHETYPES.entries())
      for (const look of looks) {
        const r = buildArchetypeDesign({ archetype: a, look, copy, brand, logo, heroes, fonts })
        for (const s of AD_SIZES) {
          const vis = resolveSize(r.design, s).layers.filter((l) => l.visible)
          const users = vis.filter((l) => l.style.background?.toUpperCase() === look.accent || (l.kind === 'text' && l.style.color?.toUpperCase() === look.accent))
          const groups = new Set(users.map((l) => (l.id.endsWith('-mark') ? 'marks' : l.id)))
          expect(groups.size, `${a.id} #${i} ${s}: ${[...groups].join(', ')}`).toBeLessThanOrEqual(1)
        }
      }
    // Offer hero: the accent block owns the accent, so the CTA is not the accent; a plan fill is used as given.
    const offer = ARCHETYPES.find((a) => a.id === 'offer-hero')!
    const look = looks[1]!
    const plain = resolveSize(buildArchetypeDesign({ archetype: offer, look, copy, brand, logo, heroes, fonts }).design, '4:5').layers
    const cta = plain.find((l) => l.role === 'cta')!
    expect(cta.style.background).not.toBe(look.accent)
    expect(contrast(cta.style.color!, cta.style.background!)).toBeGreaterThanOrEqual(4.5)
    const inked = resolveSize(buildArchetypeDesign({ archetype: offer, look: { ...look, ctaFill: '#1B1B1F' }, copy, brand, logo, heroes, fonts }).design, '9:16').layers
    expect(inked.find((l) => l.role === 'cta')!.style.background).toBe('#1B1B1F')
    // A plan asking for the accent CTA while the block uses it still gets a non-accent button.
    const twice = resolveSize(buildArchetypeDesign({ archetype: offer, look: { ...look, ctaFill: look.accent }, copy, brand, logo, heroes, fonts }).design, '1:1').layers
    expect(twice.find((l) => l.role === 'cta')!.style.background).not.toBe(look.accent)
  })

  it('the offer carries a label saying what the number is', () => {
    const offer = ARCHETYPES.find((a) => a.id === 'offer-hero')!
    expect(offer.slots['offer-label']?.optional).toBeFalsy()
    for (const s of AD_SIZES) {
      const ls = resolveSize(buildArchetypeDesign({ archetype: offer, look: looks[1]!, copy, brand, logo, heroes, fonts }).design, s).layers
      const num = ls.find((l) => l.id === 'offer' && l.visible)!
      const label = ls.find((l) => l.id === 'offer-label' && l.visible)!
      expect(label.text).toBe('in payroll credits*')
      expect(label.box.y).toBeGreaterThan(num.box.y)
    }
  })

  it('tight display leading is padded so the glyph box stays inside the text box (the shared overflow rule)', () => {
    for (const [i] of ARCHETYPES.entries()) {
      const r = build(i)
      for (const s of AD_SIZES)
        for (const l of resolveSize(r.design, s).layers.filter((x) => x.visible && x.kind === 'text' && !x.style.background)) {
          const lh = l.style.lineHeight ?? 1.2
          if (lh >= CONTENT_EM) continue
          const pad = l.style.padding as number[]
          expect(Array.isArray(pad) && pad.length === 4, `${l.id} padded`).toBe(true)
          expect(pad[0]!).toBeCloseTo(((CONTENT_EM - lh) / 2) * l.style.fontSize!, 2)
          // Glyph box of the first line starts at (box top + pad - spill) = the box top; the last line's ends inside.
          const frame = SIZE_FRAMES[s]
          const U = Math.min(frame.width, frame.height) / 100
          const fs = l.style.fontSize! * U
          const { lines } = wrapText(l.text!, fs, (l.box.w / 100) * frame.width * 0.97, l.style.fontWeight, l.style.letterSpacing)
          const glyphBottom = pad[0]! * U + (lines - 1) * lh * fs + ((lh + CONTENT_EM) / 2) * fs
          expect(glyphBottom, `${l.id} ${s} bottom`).toBeLessThanOrEqual((l.box.h / 100) * frame.height + 3)
        }
    }
  })

  it('long copy is cut to fit (optional slots dropped, a warning) instead of overflowing or shrinking below the floor', () => {
    const long = { ...copy, headline: 'One system for HR, IT, payroll, spend, devices, apps, benefits, compliance and everything else your growing team needs every single day', subhead: copy.subhead.repeat(3) }
    const r = build(0, long)
    expect(r.warnings.length).toBeGreaterThan(0)
    for (const s of AD_SIZES) for (const l of resolveSize(r.design, s).layers) if (l.visible && l.kind === 'text') expect(l.style.fontSize!).toBeGreaterThanOrEqual(2.6)
  })

  it('copy zones over a full-frame picture are where the panel and chip sit', () => {
    const poster = ARCHETYPES.find((a) => a.id === 'poster-panel')!
    const z = heroCopyZones(poster, '4:5')
    expect(z.some((b) => b.y >= 50 && b.h >= 30)).toBe(true)
  })

  it('text layout overlap: 1 for the same layout, low for a different archetype', () => {
    const a = resolveSize(build(0).design, '4:5').layers
    expect(textLayoutOverlap(a, a)).toBeCloseTo(1)
    const b = resolveSize(build(2).design, '4:5').layers
    expect(textLayoutOverlap(a, b)).toBeLessThan(0.5)
  })
})

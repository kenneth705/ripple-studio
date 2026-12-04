import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyRasterBox, importFigmaSvg, normColor, removeLayer, SvgParseError } from '../src/import-svg'
import { compileDesign } from '../src/design-compile'

const fx = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')
const layer = (r: ReturnType<typeof importFigmaSvg>, id: string) => {
  const l = r.design.layers.find((x) => x.id === id)
  if (!l) throw new Error(`no layer ${id}; have ${r.design.layers.map((x) => x.id).join(', ')}`)
  return l
}

describe('importFigmaSvg: fal launch square', () => {
  const r = importFigmaSvg(fx('fal-launch-square.svg'), { fontAssets: [{ family: 'Inter', revisionId: 'font-inter' }] })

  it('maps the frame to a square design', () => {
    expect(r.width).toBe(1080)
    expect(r.height).toBe(1080)
    expect(r.family).toBe('square')
    expect(r.aspect).toBe('1:1')
    expect(r.exactAspect).toBe(true)
    expect(r.design.background.color).toBe('#0B0A10')
  })

  it('keeps the headline as editable text with its line break, size and spacing', () => {
    const h = layer(r, 'headline')
    expect(h.kind).toBe('text')
    expect(h.text).toBe('Video at the speed\nof thought.')
    expect(h.style.fontSize).toBeCloseTo((84 / 1080) * 100, 2)
    expect(h.style.fontWeight).toBe(500)
    expect(h.style.letterSpacing).toBeCloseTo(-0.02, 4)
    expect(h.style.lineHeight).toBeCloseTo(86 / 84, 2)
    expect(h.style.color).toBe('#FFFFFF')
    // first baseline at 620.4 sits inside the box, the box starts near the left margin (64px)
    expect(h.box.x).toBeCloseTo((64 / 1080) * 100, 0)
    expect(h.box.y).toBeLessThan((620.4 / 1080) * 100)
    expect(h.box.y + h.box.h).toBeGreaterThan((706.4 / 1080) * 100)
  })

  it('falls back from an unknown font to Inter with a warning', () => {
    expect(layer(r, 'headline').style.fontFamily).toBe('Inter')
    expect(r.warnings.some((w) => /Focal/.test(w))).toBe(true)
    expect(r.design.fonts.some((f) => 'revisionId' in f && f.revisionId === 'font-inter' && f.weight === 500)).toBe(true)
  })

  it('subhead keeps its fill opacity', () => {
    const s = layer(r, 'subhead')
    expect(s.text).toBe('H3 Max renders 1080p in seconds, on fal.')
    expect(s.style.color).toBe('rgba(255, 255, 255, 0.8)')
  })

  it('merges the rounded button and its label into one cta layer', () => {
    const c = layer(r, 'cta')
    expect(c.kind).toBe('text')
    expect(c.text).toBe('Try it on fal')
    expect(c.style.background).toBe('#A78BFA')
    expect(c.style.borderRadius).toBeCloseTo((42 / 1080) * 100, 2)
    expect(c.box).toEqual({ x: expect.closeTo((64 / 1080) * 100, 2), y: expect.closeTo((880 / 1080) * 100, 2), w: expect.closeTo((300 / 1080) * 100, 2), h: expect.closeTo((84 / 1080) * 100, 2) })
    expect(r.design.layers.filter((l) => l.kind === 'shape' && l.style.background === '#A78BFA')).toHaveLength(0)
  })

  it('rasterises the logo group (paths, translate) and the pattern image fill', () => {
    const logo = layer(r, 'logo')
    expect(logo.kind).toBe('image')
    expect(logo.box.x).toBeCloseTo((64 / 1080) * 100, 0)
    expect(logo.box.y).toBeCloseTo((64 / 1080) * 100, 0)
    const raster = r.rasters.find((x) => x.layerId === 'logo')!
    expect(raster.svg).toContain('translate(64 64)')
    expect(raster.svg).not.toMatch(/<text/)
    const pic = r.mapped.find((m) => m.role === 'image')!
    expect(pic.via).toBe('raster')
    const picRaster = r.rasters.find((x) => x.layerId === pic.id)!
    expect(picRaster.svg).toContain('pattern0_12_40')
    expect(picRaster.svg).toContain('data:image/png;base64,')
    expect(picRaster.estimate.x).toBeCloseTo((560 / 1080) * 100, 1)
  })

  it('gives every non-background layer an enter motion and compiles', () => {
    for (const l of r.design.layers) if (l.id !== 'plate') expect(l.motion?.enter, l.id).toBeDefined()
    const html = compileDesign(r.design, { target: 'render', mode: 'video', mediaUrl: (id) => `assets/${id}.png`, fontUrl: (id) => `assets/${id}.woff2` })
    expect(html).toContain('Video at the speed')
    expect(html).toContain('@font-face')
  })
})

describe('importFigmaSvg: Rippling story 9:16', () => {
  const r = importFigmaSvg(fx('rippling-story-tall.svg'))

  it('is a tall 9:16 frame', () => {
    expect(r.family).toBe('tall')
    expect(r.aspect).toBe('9:16')
  })

  it('extracts embedded images directly (plate, product with matrix, corner logo)', () => {
    const plate = layer(r, 'plate')
    expect(plate.kind).toBe('image')
    expect(plate.box).toEqual({ x: 0, y: 0, w: 100, h: 100 })
    expect(plate.fit).toBe('cover')
    expect(r.media.find((m) => m.layerId === 'plate')?.mime).toBe('image/jpeg')
    const logo = layer(r, 'logo')
    expect(logo.box.x).toBeCloseTo((60 / 1080) * 100, 2)
    expect(r.media.find((m) => m.layerId === 'logo')?.mime).toBe('image/png')
    const product = r.design.layers.find((l) => l.role === 'image')!
    expect(product.box.x).toBeCloseTo((320 / 1080) * 100, 2)
    expect(product.box.w).toBeCloseTo((440 / 1080) * 100, 2)
    expect(product.box.y).toBeCloseTo((700 / 1920) * 100, 2)
    expect(r.media.every((m) => Buffer.from(m.base64, 'base64').length > 100)).toBe(true)
  })

  it('centres the anchored headline and converts px letter-spacing to em', () => {
    const h = layer(r, 'headline')
    expect(h.text).toBe('Payroll that\nruns itself')
    expect(h.style.textAlign).toBe('center')
    expect(h.style.fontWeight).toBe(700)
    expect(h.style.letterSpacing).toBeCloseTo(-0.02, 4)
    expect(h.box.x + h.box.w / 2).toBeCloseTo(50, 0)
    expect(layer(r, 'subhead').style.textAlign).toBe('center')
  })

  it('merges the button, keeps Helvetica as a system font, warns about Basis', () => {
    const c = layer(r, 'cta')
    expect(c.text).toBe('Book a demo')
    expect(c.style.fontFamily).toBe('Helvetica')
    expect(r.design.fonts).toContainEqual({ family: 'Helvetica', system: true })
    expect(r.warnings.filter((w) => /Basis Grotesque Pro/.test(w))).toHaveLength(1)
  })

  it('rasterises the gradient scrim and the ellipse (with its group opacity)', () => {
    expect(r.warnings).toContain('Gradient fills were rasterised')
    const rasters = r.mapped.filter((m) => m.via === 'raster')
    expect(rasters.length).toBe(2)
    const ellipse = r.design.layers.find((l) => l.id === rasters[1]!.id)!
    expect(ellipse.opacity).toBeCloseTo(0.6)
  })
})

describe('importFigmaSvg: 4:5 feed at half scale', () => {
  const r = importFigmaSvg(fx('feed-offer-4x5.svg'))

  it('scales a half-size export up to a 1080-wide base', () => {
    expect(r.width).toBe(1080)
    expect(r.height).toBe(1350)
    expect(r.aspect).toBe('4:5')
    expect(r.family).toBe('square')
  })

  it('flattens mixed tspan styles to the main style with a warning', () => {
    const h = layer(r, 'headline')
    expect(h.text).toBe('Get a free pair\nof Earbuds')
    expect(h.style.fontWeight).toBe(800)
    expect(r.warnings.some((w) => /Mixed text styles/.test(w))).toBe(true)
  })

  it('keeps rotated text editable with its rotation', () => {
    const rot = r.design.layers.find((l) => l.text === 'LIMITED OFFER')!
    expect(rot.rotation).toBeCloseTo(-90)
    expect(rot.style.letterSpacing).toBeCloseTo(0.1)
  })

  it('rasterises the clipped image and the stroked circle; badge text in a transformed group becomes the cta', () => {
    const clipped = r.mapped.find((m) => m.via === 'raster' && m.role === 'image')
    expect(clipped).toBeDefined()
    const svg = r.rasters.find((x) => x.layerId === clipped!.id)!.svg
    expect(svg).toContain('clip1_9_1')
    const c = layer(r, 'cta')
    expect(c.text).toBe('Claim it')
    expect(c.box.x).toBeCloseTo((760 / 1080) * 100, 1)
    expect(c.box.w).toBeCloseTo(((240 * 0.96) / 1080) * 100, 1)
    expect(c.style.fontSize).toBeCloseTo(((34 * 0.96) / 1080) * 100, 2)
    expect(r.mapped.filter((m) => m.via === 'raster').length).toBe(2)
  })
})

describe('import helpers + safety', () => {
  it('normalises colours to the design whitelist', () => {
    expect(normColor('white')).toBe('#FFFFFF')
    expect(normColor('#abc')).toBe('#AABBCC')
    expect(normColor('#11223380')).toBe('rgba(17, 34, 51, 0.502)')
    expect(normColor('rgb(10, 20, 30)', 0.5)).toBe('rgba(10, 20, 30, 0.5)')
    expect(normColor('none')).toBeUndefined()
    expect(normColor('hsl(10,20%,30%)')).toBeUndefined()
  })

  it('refuses entity declarations and non-SVG input', () => {
    expect(() => importFigmaSvg('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa">]><svg width="10" height="10">&a;</svg>')).toThrow(SvgParseError)
    expect(() => importFigmaSvg('<html><body/></html>')).toThrow(/svg/i)
  })

  it('never lets scripts, event handlers or external links into raster SVG', () => {
    const evil = `<svg width="100" height="100" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <g id="art"><script>alert(1)</script><path d="M0 0H10V10Z" fill="red" onclick="alert(2)" style="fill:url(https://x.test/a)"/>
      <image href="https://x.test/a.png" width="5" height="5"/><use xlink:href="file:///etc/passwd"/><foreignObject><div/></foreignObject></g>
      <text x="1" y="20" font-size="10">Hi</text></svg>`
    const r = importFigmaSvg(evil)
    const all = r.rasters.map((x) => x.svg).join('\n')
    expect(all).not.toMatch(/script|onclick|https:|file:|foreignObject/)
  })

  it('applyRasterBox / removeLayer keep the design valid', () => {
    const r = importFigmaSvg(fx('fal-launch-square.svg'))
    const moved = applyRasterBox(r.design, 'logo', { x: 1, y: 2, w: 3, h: 4 })
    expect(moved.layers.find((l) => l.id === 'logo')!.box).toEqual({ x: 1, y: 2, w: 3, h: 4 })
    expect(removeLayer(moved, 'logo').layers.some((l) => l.id === 'logo')).toBe(false)
  })
})

// Real Figma exports dropped by the design team (docs/review/v2/figma/*.svg) must import without throwing.
const realDir = path.resolve(__dirname, '../../../docs/review/v2/figma')
const real = existsSync(realDir) ? readdirSync(realDir).filter((f) => f.endsWith('.svg')) : []
describe.skipIf(real.length === 0)('real Figma exports', () => {
  for (const f of real) {
    it(`imports ${f}`, () => {
      const r = importFigmaSvg(readFileSync(path.join(realDir, f), 'utf8'))
      expect(r.design.layers.length).toBeGreaterThan(0)
    })
  }
})

describe('importFigmaSvg: badge + stat chips + one real button (fal API launch 4:5)', () => {
  const r = importFigmaSvg(fx('fal-api-launch-4x5.svg'))
  const byText = (t: string) => r.design.layers.find((l) => l.text === t)!

  it('makes only "Start building" the cta, even though its drop-shadowed pill is rasterised', () => {
    const ctas = r.design.layers.filter((l) => l.role === 'cta')
    expect(ctas.map((l) => l.text)).toEqual(['Start building'])
    expect(r.mapped.find((m) => m.role === 'cta')!.via).toBe('text')
  })

  it('keeps the eyebrow badge and stat chips as labels with their pill background', () => {
    for (const t of ['NOW ON FAL', '4K', '<1s']) {
      const l = byText(t)
      expect(l.role).toBe('other')
      expect(l.style.background).toMatch(/^rgba\(/)
    }
    expect(r.mapped.filter((m) => m.via === 'label-merge')).toHaveLength(3)
  })

  it('still finds the headline and subhead', () => {
    expect(layer(r, 'headline').text).toBe('Generate 4K frames\nin under a second.')
    expect(layer(r, 'subhead').text).toMatch(/^One API for 600\+/)
  })
})

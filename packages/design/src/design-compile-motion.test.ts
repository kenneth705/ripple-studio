// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { compileDesign, splitTextWords, splitTiming, splitUnits } from './design-compile'
import { campaignDesignSchema, ENTER_PRESETS, type CampaignDesign, type DesignLayerInput } from './design'
import { DESIGN_FIXTURE_INPUT } from './fixtures/design-fixture'

const opts = { target: 'render' as const, mediaUrl: (id: string) => `assets/${id}.png`, fontUrl: (id: string) => `assets/${id}.woff2` }

function doc(layers: DesignLayerInput[]): CampaignDesign {
  return campaignDesignSchema.parse({
    format: 'campaign-design-v1', mechanism: 'm', seed: 1, fps: 30, duration: 6,
    background: { color: '#000000' }, base: { width: 1000, height: 1000 }, layers
  })
}
const text = (id: string, preset: string, extra: Record<string, unknown> = {}): DesignLayerInput => ({
  id, role: 'headline', kind: 'text', z: 1, box: { x: 10, y: 20, w: 60, h: 20 }, text: 'Fast frames\nfor everyone',
  motion: { start: 0, end: 6, enter: { preset: preset as never, at: 0.5, dur: 1, ease: 'expo-out', ...extra } }
})
const box = (id: string, preset: string, b = { x: 10, y: 20, w: 30, h: 10 }, motion: Record<string, unknown> = {}): DesignLayerInput => ({
  id, role: 'image', kind: 'image', z: 1, box: b, src: { revisionId: `rev-${id}` },
  motion: { start: 0, end: 6, enter: { preset: preset as never, at: 0.2, dur: 0.8, ease: 'out' }, ...motion }
})
const video = (d: CampaignDesign) => compileDesign(d, { ...opts, mode: 'video' })
const tweens = (html: string, target: string) => html.split('\n').filter((l) => l.startsWith('tl.') && l.includes(JSON.stringify(target)))

describe('design schema: layered-motion additions stay backward compatible', () => {
  it('existing designs still parse; new presets, stagger, anchor and sweep are accepted', () => {
    expect(() => campaignDesignSchema.parse(DESIGN_FIXTURE_INPUT)).not.toThrow()
    for (const p of ['fly-left', 'fly-right', 'fly-up', 'fly-down', 'wipe-up', 'wipe-down', 'iris', 'zoom-out', 'spin-in', 'focus-in', 'words-up', 'lines-up', 'words-pop', 'words-blur'])
      expect(ENTER_PRESETS).toContain(p)
    const d = doc([box('a', 'iris', undefined, { anchor: 'b', sweep: { at: 1, dur: 0.8 } }), box('b', 'pop'), text('h', 'words-up', { stagger: 0.05 })])
    expect(d.layers[0]!.motion).toMatchObject({ anchor: 'b', sweep: { at: 1, dur: 0.8 } })
    expect(d.layers[2]!.motion!.enter!.stagger).toBe(0.05)
    expect(() => doc([box('a', 'fade', undefined, { anchor: 'Not A Slug' })])).toThrow()
  })
})

describe('compiler: split text presets', () => {
  it('splits words per line; units = lines for lines-up, else words; timing fits inside dur', () => {
    expect(splitTextWords('Fast frames\nfor  everyone')).toEqual([['Fast', 'frames'], ['for', 'everyone']])
    expect(splitUnits('Fast frames\nfor everyone', 'lines-up')).toBe(2)
    expect(splitUnits('Fast frames\nfor everyone', 'words-up')).toBe(4)
    const t = splitTiming(4, 1, undefined, 30)
    expect(t.stagger * 3 + t.unit).toBeCloseTo(1, 6)
    expect(splitTiming(1, 1, 0.2, 30)).toEqual({ stagger: 0, unit: 1 })
  })

  it('words-up: masked word spans in video mode, one per word, a staggered fromTo on .w; plain text in static mode', () => {
    const d = doc([text('h', 'words-up')])
    const html = video(d)
    expect(html.match(/<span class="wm"><span class="w l\d">/g)).toHaveLength(4)
    expect(html).toContain('<span class="ws">')
    expect(html).toContain('.wm{display:inline-block;clip-path:inset(')
    const tw = tweens(html, '#C-h .w')
    expect(tw).toHaveLength(1)
    expect(tw[0]).toMatch(/"yPercent":140.*"yPercent":0.*"stagger":/)
    const still = compileDesign(d, { ...opts, mode: 'static' })
    expect(still).not.toContain('class="w ')
    expect(still).toContain('>Fast frames\nfor everyone</div>')
  })

  it('lines-up: one tween per line, the second line after the first', () => {
    const html = video(doc([text('h', 'lines-up')]))
    const l0 = tweens(html, '#C-h .l0')
    const l1 = tweens(html, '#C-h .l1')
    expect(l0).toHaveLength(1)
    expect(l1).toHaveLength(1)
    const at = (l: string) => parseFloat(l.slice(l.lastIndexOf(',') + 1))
    expect(at(l1[0]!)).toBeGreaterThan(at(l0[0]!))
  })

  it('words-pop / words-blur are unmasked; the text is escaped inside the spans', () => {
    const pop = video(doc([{ ...text('h', 'words-pop'), text: 'A <b> & C' }]))
    expect(pop).not.toContain('class="wm"')
    expect(pop).toContain('<span class="w l0">&lt;b&gt;</span>')
    expect(tweens(pop, '#C-h .w')[0]).toMatch(/"scale":0\.4/)
    expect(tweens(video(doc([text('h', 'words-blur')])), '#C-h .w')[0]).toMatch(/"filter":"blur\(\d+px\)"/)
  })

  it('a split preset on a non-text layer falls back to a whole-layer entrance', () => {
    const html = video(doc([box('a', 'words-up')]))
    expect(tweens(html, '#M-a')[0]).toMatch(/"y":60,"opacity":0/)
  })

  it('the fit-text safety net measures split text with word transforms neutralised', () => {
    const html = video(doc([text('h', 'words-up')]))
    expect(html).toContain('.fit-measure .w{transform:none!important}')
    expect(html).toContain("el.classList.add('fit-measure')")
    expect(html).toContain("el.classList.remove('fit-measure')")
  })
})

describe('compiler: whole-layer layered presets', () => {
  it('fly-* starts fully off-frame from the layer box (or its anchor) and travels to 0', () => {
    const b = { x: 10, y: 20, w: 30, h: 10 }
    const from = (preset: string) => JSON.parse(tweens(video(doc([box('a', preset, b)])), '#M-a')[0]!.match(/\{[^}]*\}/)![0])
    expect(from('fly-left').x).toBeCloseTo(((100 - 10 + 3) / 100) * 1000) // left edge passes the right frame edge
    expect(from('fly-right').x).toBeCloseTo((-(10 + 30 + 3) / 100) * 1000)
    expect(from('fly-up').y).toBeCloseTo(((100 - 20 + 3) / 100) * 1000)
    expect(from('fly-down').y).toBeCloseTo((-(20 + 10 + 3) / 100) * 1000)
  })

  it('anchor: a member flies the anchor distance and pivots on the anchor centre', () => {
    const d = doc([box('btn', 'fly-up', { x: 0, y: 80, w: 40, h: 10 }), { ...box('label', 'fly-up', { x: 10, y: 82, w: 20, h: 5 }, { anchor: 'btn' }), z: 2 }])
    const html = video(d)
    const y = (id: string) => JSON.parse(tweens(html, `#M-${id}`)[0]!.match(/\{[^}]*\}/)![0]).y
    expect(y('label')).toBeCloseTo(y('btn'))
    expect(html).toContain('#M-label{transform-origin:50% 60%}')
    expect(html).not.toContain('#M-btn{transform-origin')
  })

  it('wipe-up / wipe-down / iris / zoom-out / spin-in / focus-in tween the right properties; iris drops its clip at the end', () => {
    const first = (preset: string) => tweens(video(doc([box('a', preset)])), '#M-a')
    expect(first('wipe-up')[0]).toContain('inset(100% 0% 0% 0%)')
    expect(first('wipe-down')[0]).toContain('inset(0% 0% 100% 0%)')
    const iris = first('iris')
    expect(iris[0]).toContain('circle(0% at 50% 50%)')
    expect(iris[1]).toMatch(/^tl\.set\("#M-a", \{"clipPath":"none"\}, 1\)/)
    expect(first('zoom-out')[0]).toMatch(/"scale":1\.35.*"filter"/)
    expect(first('spin-in')[0]).toMatch(/"rotation":-12/)
    expect(first('focus-in')[0]).toMatch(/^tl\.fromTo\("#M-a", \{"filter":"blur\(\d+px\)"\}, \{"filter":"blur\(0px\)"/)
  })

  it('keyframes at / before the entrance run alongside it from an opening pose (concurrent track)', () => {
    const d = doc([box('a', 'focus-in', undefined, { keyframes: [{ t: 0, scale: 1.2, x: 5 }, { t: 2, scale: 1, x: 0, ease: 'out' }] })])
    const tw = tweens(video(d), '#M-a')
    expect(tw[0]).toMatch(/^tl\.fromTo\("#M-a", \{"filter"/) // the entrance at 0.2
    expect(tw[1]).toMatch(/^tl\.fromTo\("#M-a", \{"x":50,"scale":1\.2\}.*, 0\);$/) // opening pose from frame 0
    expect(tw[2]).toMatch(/^tl\.to\("#M-a", \{"x":0,"scale":1,"duration":1\.96+,"ease":"power2\.out"\}, 0\.0333\);$/)
  })

  it('keyframes after the entrance keep the old sequential behaviour', () => {
    const d = doc([box('a', 'fade', undefined, { keyframes: [{ t: 3, scale: 1.1 }] })])
    const tw = tweens(video(d), '#M-a')
    expect(tw[1]).toMatch(/^tl\.to\("#M-a", \{"scale":1\.1,"duration":2,.*\}, 1\);$/)
  })

  it('sweep: a light band masked to the image alpha crosses once and is hidden after', () => {
    const html = video(doc([box('a', 'fade', undefined, { sweep: { at: 1, dur: 0.8 } })]))
    expect(html).toContain('<div class="SW" style="-webkit-mask-image:url(&quot;assets/rev-a.png&quot;)')
    expect(html).toContain('<div id="SW-a" class="SWb"></div>')
    const tw = tweens(html, '#SW-a')
    expect(tw[0]).toMatch(/"xPercent":-110.*"xPercent":230.*, 1\);$/)
    expect(tw[1]).toBe('tl.set("#SW-a", {"opacity":0}, 1.8);')
    expect(compileDesign(doc([box('a', 'fade', undefined, { sweep: { at: 1, dur: 0.8 } })]), { ...opts, mode: 'static' })).not.toContain('SW-a')
  })
})

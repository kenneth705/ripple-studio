import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { campaignDesignSchema, resolveVariant, SIZE_FRAMES, type CampaignDesign, type DesignSize } from './design'
import { applyDesignOps, scopeOpsToSize } from './design-ops'
import { importFigmaSvg } from './import-svg'
import { autoLayout, masterSize, resolveSize, RIPPLE_SIZES, SIZE_SAFE, sizeForFrame, sizeOverriddenLayers } from './reflow'

const fx = (name: string) => readFileSync(path.join(__dirname, '../test/fixtures', name), 'utf8')
const FIXTURES = ['fal-api-launch-4x5.svg', 'fal-launch-square.svg', 'feed-offer-4x5.svg', 'rippling-story-tall.svg']
const KEY_ROLES = new Set(['headline', 'subhead', 'cta', 'logo', 'badge'])
const isFullBleed = (b: { x: number; y: number; w: number; h: number }) => b.x <= 3 && b.y <= 3 && b.x + b.w >= 97 && b.y + b.h >= 97

function byId(d: CampaignDesign) {
  return new Map(d.layers.map((l) => [l.id, l] as const))
}

describe('autoLayout: every fixture in every size', () => {
  for (const file of FIXTURES) {
    const master = importFigmaSvg(fx(file)).design
    for (const size of RIPPLE_SIZES) {
      it(`${file} → ${size}: frame, safe area, legible text, wrapping kept`, () => {
        const d = resolveSize(master, size)
        const f = SIZE_FRAMES[size]
        expect(d.base).toEqual(f)
        expect(d.variants).toEqual({})
        const safe = SIZE_SAFE[size]
        const src = byId(master)
        const u0 = Math.min(master.base.width, master.base.height)
        const u = Math.min(f.width, f.height)
        // The master's own size is the designer's layout, untouched.
        if (sizeForFrame(master.base.width, master.base.height) === size) return expect(d.layers.map((l) => l.box)).toEqual(master.layers.map((l) => l.box))
        for (const l of d.layers) {
          if (!l.visible) continue
          const b = l.box
          if (l.kind === 'text' || KEY_ROLES.has(l.role)) {
            // Inside the frame, and inside the size's safe band (small tolerance for rounding).
            expect(b.x, `${l.id} x`).toBeGreaterThanOrEqual(-0.01)
            expect(b.x + b.w, `${l.id} right`).toBeLessThanOrEqual(100.01)
            expect(b.y, `${l.id} top`).toBeGreaterThanOrEqual(safe.top * 100 - 0.6)
            expect(b.y + b.h, `${l.id} bottom`).toBeLessThanOrEqual(100 - safe.bottom * 100 + 0.6)
          }
          if (l.kind === 'text') {
            const s = src.get(l.id)!
            // Text keeps its wrap: box width in px and font size in px scale by the same factor.
            const wPx0 = (s.box.w / 100) * master.base.width
            const wPx = (b.w / 100) * f.width
            const fs0 = ((s.style.fontSize ?? 1) / 100) * u0
            const fs = ((l.style.fontSize ?? 1) / 100) * u
            expect(wPx / fs).toBeCloseTo(wPx0 / fs0, 1)
            // Legible: never below 60 % of the master's pixel size.
            expect(fs / fs0).toBeGreaterThan(0.6)
          }
          if (isFullBleed(src.get(l.id)!.box)) expect(isFullBleed(b)).toBe(true)
        }
      })
    }
  }

  it('keeps the vertical order and never makes stacked groups collide (fal api launch → 1:1)', () => {
    const master = importFigmaSvg(fx('fal-api-launch-4x5.svg')).design
    const d = byId(resolveSize(master, '1:1'))
    const order = ['logo', 'image', 'headline', 'subhead', 'cta']
    for (let i = 1; i < order.length; i++) {
      const a = d.get(order[i - 1]!)!.box
      const b = d.get(order[i]!)!.box
      expect(b.y, `${order[i]} below ${order[i - 1]}`).toBeGreaterThanOrEqual(a.y + a.h - 0.01)
    }
  })

  it('the hero shrinks uniformly (never squashed) when the frame is shorter', () => {
    const master = importFigmaSvg(fx('fal-api-launch-4x5.svg')).design
    const s = byId(master).get('image')!.box
    const d = byId(resolveSize(master, '1:1')).get('image')!.box
    const ar0 = (s.w * 1080) / (s.h * 1350)
    const ar1 = (d.w * 1080) / (d.h * 1080)
    expect(ar1).toBeCloseTo(ar0, 2)
  })

  it('the master size is the master itself', () => {
    const master = importFigmaSvg(fx('fal-api-launch-4x5.svg')).design
    expect(masterSize(master)).toBe('4:5')
    expect(autoLayout(master, SIZE_FRAMES['4:5'])).toEqual({})
    expect(resolveSize(master, '4:5').layers.map((l) => l.box)).toEqual(master.layers.map((l) => l.box))
  })

  it('a corner glow trimmed to the frame stays a pinned decoration (does not shrink the content)', () => {
    const master = importFigmaSvg(fx('fal-api-launch-4x5.svg')).design
    // After rasterising, the glow's box is its visible (alpha-trimmed) part: flush with the top and right edges.
    const trimmed = campaignDesignSchema.parse({ ...master, layers: master.layers.map((l) => (l.id === 'shape' ? { ...l, box: { x: 32.731, y: 0, w: 67.269, h: 46.741 } } : l)) })
    for (const size of ['9:16', '1:1'] as const) {
      const d = byId(resolveSize(trimmed, size))
      expect(d.get('logo')!.box.w).toBeGreaterThanOrEqual(byId(master).get('logo')!.box.w * 0.98)
      const glow = d.get('shape')!.box
      expect(glow.y).toBeCloseTo(0, 1)
      expect(glow.x + glow.w).toBeCloseTo(100, 1)
    }
  })

  it('a wide (16:9) master fits a tall frame inside the side insets', () => {
    const master = importFigmaSvg(fx('fal-launch-square.svg')).design
    const wide = { ...master, base: { width: 1920, height: 1080 } }
    const d = resolveSize(campaignDesignSchema.parse(wide), '9:16')
    for (const l of d.layers) if (l.kind === 'text') expect(l.box.x + l.box.w).toBeLessThanOrEqual(100.01)
  })

  it('sizeForFrame matches exact aspects only', () => {
    expect(sizeForFrame(1080, 1350)).toBe('4:5')
    expect(sizeForFrame(2160, 3840)).toBe('9:16')
    expect(sizeForFrame(1000, 1300)).toBeNull()
  })
})

describe('per-size editing', () => {
  const master = importFigmaSvg(fx('fal-api-launch-4x5.svg')).design
  const boxIn = (d: CampaignDesign, size: DesignSize, id: string) => resolveSize(d, size).layers.find((l) => l.id === id)!

  it('moving the headline in 9:16 leaves 4:5 and 1:1 exactly as they were', () => {
    const before = Object.fromEntries(RIPPLE_SIZES.map((s) => [s, resolveSize(master, s)]))
    const next = applyDesignOps(master, [{ op: 'setBox', layerId: 'headline', box: { x: 10, y: 40 }, size: '9:16' }])
    expect(boxIn(next, '9:16', 'headline').box).toMatchObject({ x: 10, y: 40 })
    expect(resolveSize(next, '4:5')).toEqual(before['4:5'])
    expect(resolveSize(next, '1:1')).toEqual(before['1:1'])
    expect(next.layers).toEqual(master.layers)
    expect(sizeOverriddenLayers(next, '9:16')).toEqual(['headline'])
    expect(sizeOverriddenLayers(next, '4:5')).toEqual([])
  })

  it('4:5 and 1:1 (both square family) take independent overrides', () => {
    const next = applyDesignOps(master, [
      { op: 'setStyle', layerId: 'headline', style: { color: '#FF0000' }, size: '4:5' },
      { op: 'setText', layerId: 'cta', text: 'Try it free', size: '1:1' }
    ])
    expect(boxIn(next, '4:5', 'headline').style.color).toBe('#FF0000')
    expect(boxIn(next, '1:1', 'headline').style.color).toBe('#FFFFFF')
    expect(boxIn(next, '1:1', 'cta').text).toBe('Try it free')
    expect(boxIn(next, '4:5', 'cta').text).toBe('Start building')
    expect(boxIn(next, '9:16', 'cta').text).toBe('Start building')
  })

  it('apply to all sizes carries a move by the same pixels and a text change to the master', () => {
    const before = boxIn(master, '1:1', 'logo').box
    const next = applyDesignOps(master, scopeOpsToSize([{ op: 'setBox', layerId: 'logo', box: { ...boxIn(master, '9:16', 'logo').box, x: boxIn(master, '9:16', 'logo').box.x + 5 } }], '9:16', RIPPLE_SIZES))
    expect(boxIn(next, '1:1', 'logo').box.x).toBeCloseTo(before.x + 5, 2)
    expect(boxIn(next, '1:1', 'logo').box.y).toBeCloseTo(before.y, 2)
    const t = applyDesignOps(
      applyDesignOps(master, [{ op: 'setText', layerId: 'cta', text: 'Mine', size: '1:1' }]),
      scopeOpsToSize([{ op: 'setText', layerId: 'cta', text: 'Everyone' }], '9:16', RIPPLE_SIZES)
    )
    for (const s of RIPPLE_SIZES) expect(boxIn(t, s, 'cta').text).toBe('Everyone')
    expect(t.sizes).toBeUndefined()
  })

  it('resetSize brings one size back to its auto layout', () => {
    const next = applyDesignOps(master, [
      { op: 'setBox', layerId: 'headline', box: { y: 20 }, size: '1:1' },
      { op: 'setBox', layerId: 'cta', box: { y: 60 }, size: '1:1' },
      { op: 'setBox', layerId: 'cta', box: { y: 60 }, size: '9:16' }
    ])
    const one = applyDesignOps(next, [{ op: 'resetSize', size: '1:1', layerId: 'cta' }])
    expect(sizeOverriddenLayers(one, '1:1')).toEqual(['headline'])
    const all = applyDesignOps(next, [{ op: 'resetSize', size: '1:1' }])
    expect(resolveSize(all, '1:1')).toEqual(resolveSize(master, '1:1'))
    expect(sizeOverriddenLayers(all, '9:16')).toEqual(['cta'])
  })

  it('removing a layer drops its per-size overrides', () => {
    const next = applyDesignOps(master, [
      { op: 'setBox', layerId: 'text-5', box: { y: 50 }, size: '1:1' },
      { op: 'removeLayer', layerId: 'text-5' }
    ])
    expect(next.sizes).toBeUndefined()
  })

  it('documents without sizes still parse and resolve (backward compatible)', () => {
    const legacy = JSON.parse(JSON.stringify(master)) as Record<string, unknown>
    delete legacy['sizes']
    const d = campaignDesignSchema.parse(legacy)
    expect(d.sizes).toBeUndefined()
    expect(resolveVariant(d, 'square').layers.length).toBe(master.layers.length)
    expect(resolveSize(d, '9:16').base).toEqual(SIZE_FRAMES['9:16'])
  })

  it('a legacy tall family variant still wins for 9:16 (no reflow on top of it)', () => {
    const withTall = campaignDesignSchema.parse({
      ...master,
      variants: { tall: { width: 1080, height: 1920, layers: { headline: { box: { x: 7, y: 33 } } } } }
    })
    expect(resolveSize(withTall, '9:16').layers.find((l) => l.id === 'headline')!.box).toMatchObject({ x: 7, y: 33 })
  })
})

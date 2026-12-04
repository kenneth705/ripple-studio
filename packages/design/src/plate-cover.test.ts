import { describe, expect, it } from 'vitest'
import { campaignDesignSchema } from './design'
import { coverBox, resolveSize } from './reflow'
import { HF_BRIDGE_JS } from './hf-bridge'
import { TEXT_OVERFLOWS_JS, textOverflows } from './text-overflow'

const covers = (b: { x: number; y: number; w: number; h: number }) => b.x <= 0 && b.y <= 0 && b.x + b.w >= 100 && b.y + b.h >= 100

describe('plate cover', () => {
  it('coverBox enlarges a plate that stops short (the 92.7 % band) keeping its aspect', () => {
    const b = { x: 0, y: 0, w: 100, h: 92.722 }
    const c = coverBox(b)
    expect(covers(c)).toBe(true)
    expect(c.w / c.h).toBeCloseTo(b.w / b.h, 2)
    expect(coverBox({ x: -2, y: -5, w: 104, h: 110 })).toEqual({ x: -2, y: -5, w: 104, h: 110 })
  })

  it('every size of a design with a short plate is fully covered (master aspect and reflowed sizes)', () => {
    const d = campaignDesignSchema.parse({
      format: 'campaign-design-v1', mechanism: 't', seed: 1, fps: 30, duration: 6, background: { color: '#000000' }, base: { width: 1080, height: 2087 },
      fonts: [{ family: 'Inter', system: true }],
      layers: [
        { id: 'plate', role: 'plate', kind: 'image', z: 0, box: { x: 0, y: 0, w: 100, h: 92.722 }, src: { revisionId: 'p' }, fit: 'cover' },
        { id: 'headline', role: 'headline', kind: 'text', z: 1, box: { x: 6, y: 20, w: 80, h: 6 }, text: 'Hi', style: { color: '#ffffff', fontSize: 8 } }
      ]
    })
    for (const s of ['9:16', '4:5', '1:1'] as const) expect(covers(resolveSize(d, s).layers.find((l) => l.id === 'plate')!.box)).toBe(true)
  })
})

describe('text overflow rule', () => {
  it('the editor bridge inlines the shared rule', () => {
    expect(HF_BRIDGE_JS).toContain(TEXT_OVERFLOWS_JS)
  })
  it('3 px tolerance', () => {
    const box = { left: 0, top: 0, right: 100, bottom: 40 }
    expect(textOverflows({ left: 0, top: 0, right: 100, bottom: 43 }, box)).toBe(false)
    expect(textOverflows({ left: 0, top: 0, right: 100, bottom: 45 }, box)).toBe(true)
  })
})

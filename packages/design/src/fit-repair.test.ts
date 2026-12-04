import { describe, expect, it } from 'vitest'
import { campaignDesignSchema } from './design'
import { applyDesignOps } from './design-ops'
import { fitRepairOps, spillOf } from './fit-repair'
import { resolveSize } from './reflow'

const design = () =>
  campaignDesignSchema.parse({
    format: 'campaign-design-v1', mechanism: 'test', seed: 1, duration: 6, background: { color: '#FFFFFF' }, base: { width: 1080, height: 1350 },
    fonts: [{ family: 'Inter', system: true }],
    layers: [
      { id: 'offer', role: 'badge', kind: 'text', z: 1, box: { x: 7.5, y: 30, w: 60, h: 20 }, text: '$5,000', style: { color: '#FFFFFF', fontSize: 14, lineHeight: 0.95 } },
      { id: 'subhead', role: 'subhead', kind: 'text', z: 2, box: { x: 7.5, y: 60, w: 85, h: 5 }, text: 'One system.', style: { color: '#111111', fontSize: 3.2, lineHeight: 1.3 } }
    ],
    // 9:16 carries its own type (as an archetype build does): a base-only fix would never reach it.
    sizes: { '9:16': { layers: { offer: { box: { x: 7.5, y: 28, w: 70, h: 15 }, style: { color: '#FFFFFF', fontSize: 14.345, lineHeight: 0.95 } } } } }
  })

describe('fit repair', () => {
  it('parses spills per side', () => {
    expect(spillOf('text "x" overflows its box (spills top 23px, bottom 4px)')).toEqual({ top: 23, bottom: 4, left: 0, right: 0 })
  })

  it('tight leading spilling above the box: padding + a taller box in THAT size, the words stay put, the type keeps its size', () => {
    const d = design()
    const { ops, applied } = fitRepairOps(d, [{ aspect: '9:16', element: 'offer', kind: 'fit', note: 'text "$5,000" overflows its box (spills top 23px)' }])
    expect(ops.every((o) => (o as { size?: string }).size === '9:16')).toBe(true)
    const after = resolveSize(applyDesignOps(d, ops), '9:16').layers.find((l) => l.id === 'offer')!
    const before = resolveSize(d, '9:16').layers.find((l) => l.id === 'offer')!
    expect(after.style.fontSize).toBe(before.style.fontSize)
    const pad = after.style.padding as number[]
    expect(pad[0]! * 10.8).toBeGreaterThanOrEqual(23) // cqmin → px at 1080
    // Box top moved up by the padding: the first line sits where it was.
    expect(((before.box.y - after.box.y) / 100) * 1920).toBeCloseTo(pad[0]! * 10.8, 0)
    // The master (4:5) is untouched.
    expect(applyDesignOps(d, ops).layers.find((l) => l.id === 'offer')!.style.padding).toBeUndefined()
    expect(applied[0]).toMatch(/tight leading/)
  })

  it('real overflow (sideways / too many lines) shrinks the type in the size it was found in', () => {
    const d = design()
    const { ops } = fitRepairOps(d, [{ aspect: '9:16', element: 'offer text', kind: 'fit', note: 'text overflows its box (spills right 40px)' }])
    const r = resolveSize(applyDesignOps(d, ops), '9:16').layers.find((l) => l.id === 'offer')!
    expect(r.style.fontSize!).toBeLessThan(14.345)
    // No size given: the master changes.
    const m = fitRepairOps(d, [{ element: 'subhead', kind: 'fit', note: 'spills bottom 12px' }])
    expect(applyDesignOps(d, m.ops).layers.find((l) => l.id === 'subhead')!.style.fontSize).toBeLessThan(3.2)
  })
})

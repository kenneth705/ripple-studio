import { describe, expect, it } from 'vitest'
import { compileDesign } from './design-compile'
import { campaignDesignSchema, resolveForFrame, resolveVariant } from './design'

const design = campaignDesignSchema.parse({
  format: 'campaign-design-v1', mechanism: 'sizes', seed: 1, duration: 4, background: { color: '#000000' },
  base: { width: 1080, height: 1080 },
  layers: [
    {
      id: 'hero', role: 'character', kind: 'shape', z: 0, box: { x: 60, y: 60, w: 20, h: 20 },
      motion: { start: 0, end: 4, keyframes: [{ t: 0, center: 1, scale: 1.5 }, { t: 2, center: 0, scale: 1, ease: 'out' }] }
    }
  ],
  variants: {
    square: { width: 1080, height: 1350, layers: { hero: { box: { x: 10, y: 70, w: 20, h: 20 } } } },
    tall: { width: 1080, height: 1920, layers: { hero: { box: { x: 40, y: 10 } } } }
  }
})

describe('resolveForFrame', () => {
  it('keeps the base for the size it was laid out for, the square variant for 4:5', () => {
    expect(resolveForFrame(design, 1080, 1080).layers[0]!.box).toEqual({ x: 60, y: 60, w: 20, h: 20 })
    const fourFive = resolveForFrame(design, 1080, 1350)
    expect(fourFive.base).toEqual({ width: 1080, height: 1350 })
    expect(fourFive.layers[0]!.box).toEqual({ x: 10, y: 70, w: 20, h: 20 })
    expect(resolveForFrame(design, 1080, 1920).layers[0]!.box).toEqual({ x: 40, y: 10, w: 20, h: 20 })
  })
  it('matches resolveVariant when the base is in another family', () => {
    const tallBase = { ...design, base: { width: 1080, height: 1920 } }
    expect(resolveForFrame(tallBase, 1080, 1080)).toEqual(resolveVariant(tallBase, 'square'))
  })
})

describe('keyframe center', () => {
  it('moves the box centre onto the frame centre, resolved per size', () => {
    const at = (w: number, h: number) => compileDesign(resolveForFrame(design, w, h), { target: 'render', mode: 'video', mediaUrl: () => '', fontUrl: () => '' })
    // 1:1 base box centre (70 %, 70 %) → offset (-20 %, -20 %) of 1080.
    expect(at(1080, 1080)).toContain('tl.fromTo("#M-hero", {"x":-216,"y":-216,"scale":1.5}')
    // 4:5 variant box centre (20 %, 80 %) → (+30 % of 1080, -30 % of 1350).
    expect(at(1080, 1350)).toContain('tl.fromTo("#M-hero", {"x":324,"y":-405,"scale":1.5}')
    // center 0 returns to the box (x / y back to 0).
    expect(at(1080, 1080)).toContain('tl.to("#M-hero", {"x":0,"y":0,"scale":1')
  })
})

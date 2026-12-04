/**
 * Static design → motion master (V2 lifecycle "animate").
 *
 * Tracy's rule: THE LAST FRAME EQUALS THE STATIC. Every layer enters, then holds at its static box / style /
 * opacity, so the final rendered frame of the motion ad is pixel-for-pixel the static it came from. The motion
 * itself is one of the layered treatments in `motion-treatments.ts` (assemble / parallax / kinetic / product).
 *
 * Pure module: no Node imports.
 */
import type { CampaignDesign } from './design'
import { animateWithTreatment, type AnimateOptions } from './motion-treatments'

export type { AnimateOptions } from './motion-treatments'

/**
 * The motion master of a static design (treatment: `opts.treatment`, else the one that suits the ad's layers).
 * Throws if the result would not end on the static.
 */
export function animateDesign(design: CampaignDesign, opts: AnimateOptions = {}): CampaignDesign {
  const next = animateWithTreatment(design, opts)
  const bad = endStateViolations(next)
  if (bad.length) throw new Error(`animateDesign: last frame differs from the static (${bad.join('; ')})`)
  return next
}

/**
 * Why a design's last rendered frame (t = duration − 1/fps, the compiler's last frame) would not equal its static
 * settled state: a layer still entering, a keyframe that ends away from the base, an exit, an unfinished loop, or a
 * clip window that ends early. Empty = the last frame IS the static. Mirrors design-compile's timeline semantics.
 */
export function endStateViolations(design: CampaignDesign): string[] {
  const out: string[] = []
  const frame = 1 / design.fps
  const lastFrame = design.duration - frame
  const eps = 1e-6
  for (const layer of design.layers) {
    if (!layer.visible) continue
    const m = layer.motion
    if (!m) continue
    const start = Math.min(m.start, design.duration)
    const end = Math.min(m.end, design.duration)
    if (start > lastFrame + eps || end < design.duration - eps) {
      out.push(`${layer.id} is not on screen at the last frame`)
      continue
    }
    if (m.exit && m.exit.preset !== 'none') out.push(`${layer.id} exits (${m.exit.preset})`)
    if (m.enter && m.enter.preset !== 'none') {
      const at = Math.max(start, m.enter.at)
      const dur = Math.max(frame, Math.min(m.enter.dur, lastFrame - at))
      if (at + dur > lastFrame + eps) out.push(`${layer.id} is still entering at the last frame`)
    }
    const kfs = m.keyframes ?? []
    if (kfs.length) {
      const last = kfs[kfs.length - 1]!
      const off: string[] = []
      if (last.x !== undefined && last.x !== 0) off.push(`x ${last.x}`)
      if (last.y !== undefined && last.y !== 0) off.push(`y ${last.y}`)
      if (last.scale !== undefined && last.scale !== 1) off.push(`scale ${last.scale}`)
      if (last.rotation !== undefined && last.rotation !== 0) off.push(`rotation ${last.rotation}`)
      if (last.opacity !== undefined && last.opacity !== 1) off.push(`opacity ${last.opacity}`)
      // Every property a keyframe touches must be brought back by the final keyframe.
      for (const k of ['x', 'y', 'scale', 'rotation', 'opacity'] as const) {
        if (kfs.some((f) => f[k] !== undefined) && last[k] === undefined) off.push(`${k} never returns`)
      }
      if (off.length) out.push(`${layer.id} ends off its static (${off.join(', ')})`)
    }
    if (m.loop && m.loop !== 'none') out.push(`${layer.id} loops (${m.loop})`)
    if (m.sweep && Math.max(start, m.sweep.at) + m.sweep.dur > lastFrame + eps) out.push(`${layer.id} light sweep still crossing at the last frame`)
  }
  return out
}

/** True when the motion design's last frame equals its static. */
export function endsOnStatic(design: CampaignDesign): boolean {
  return endStateViolations(design).length === 0
}

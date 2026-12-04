/**
 * Layered motion treatments: a static design → a motion master that actually uses its separate layers.
 *
 * Each treatment is a choreography over the ad's CAST (what each layer is: backdrop, decor, hero visual, headline,
 * subhead, chips, CTA, logo, small print), worked out from roles, boxes and stacking, with layers that belong
 * together (a button and its label, a pill and its dot) grouped so they move as one piece (motion.anchor).
 *
 *   assemble  layers build the ad piece by piece: the hero reveals through a wipe while it settles, the logo and
 *             eyebrow fly in from off-frame, the headline rises line by line through masks, chips pop in sequence
 *             and the CTA flies up last with a small overshoot.
 *   parallax  2.5D depth: every layer starts displaced along one camera drift, scaled by its depth (backdrop least,
 *             CTA most), and they converge on the static framing together; backdrop blur-to-sharp, words blur in.
 *   kinetic   the headline is the hero: it opens oversized in the middle of the frame, rising word by word, then
 *             settles into its static box while the visuals fade up behind it and the rest of the copy follows.
 *   product   the product / hero visual is revealed first (iris or spring pop with a turn), a light band sweeps
 *             across it, then the copy builds around it from the side it sits on.
 *
 * Tracy's rule holds for every treatment: THE LAST FRAME EQUALS THE STATIC (checked with endStateViolations).
 * Only entrances and opening poses that settle back to the base state are used: no exits, no loops, every keyframe
 * track returns to x 0 / y 0 / scale 1 / rotation 0 / opacity 1.
 *
 * Pure module: no Node imports.
 */
import { splitTextWords, splitTiming } from './design-compile'
import {
  campaignDesignSchema,
  type CampaignDesign,
  type DesignBox,
  type DesignEase,
  type DesignKeyframe,
  type DesignLayer,
  type LayerMotion
} from './design'

export const MOTION_TREATMENTS = ['assemble', 'parallax', 'kinetic', 'product'] as const
export type MotionTreatment = (typeof MOTION_TREATMENTS)[number]

export const TREATMENT_INFO: Record<MotionTreatment, { label: string; description: string }> = {
  assemble: { label: 'Assemble', description: 'Layers build the ad piece by piece: wipes, fly-ins, line-by-line type, the CTA lands last' },
  parallax: { label: 'Parallax depth', description: 'Layers drift at different depths and converge on the static framing (2.5D)' },
  kinetic: { label: 'Kinetic type', description: 'The headline opens big and word by word, then settles while the visual fades up' },
  product: { label: 'Product reveal', description: 'The product or hero image is revealed first with a light sweep; the copy builds around it' }
}

export const isMotionTreatment = (t: unknown): t is MotionTreatment => (MOTION_TREATMENTS as readonly unknown[]).includes(t)

export interface AnimateOptions {
  /** Video length in seconds (default 6). */
  duration?: number
  /** Minimum seconds the finished static holds at the end (default 1.6; the choreography is squeezed to fit). */
  hold?: number
  /** Which treatment (default: pickTreatment). */
  treatment?: MotionTreatment
}

// ---------------------------------------------------------------------------
// Cast

export type Slot = 'backdrop' | 'decor' | 'hero' | 'headline' | 'subhead' | 'chip' | 'cta' | 'logo' | 'minor' | 'other'

export interface CastMember {
  layer: DesignLayer
  slot: Slot
  /** Layers that ride on this one (inside its box, above it): they get the same motion with anchor = this id. */
  members: DesignLayer[]
}

export interface Cast {
  /** Group roots in reading order within each slot (top-to-bottom, left-to-right). */
  roots: CastMember[]
  /** Member layer id → root layer id. */
  memberOf: Map<string, string>
  bySlot: (slot: Slot) => CastMember[]
}

const area = (b: DesignBox) => (Math.max(0, Math.min(100, b.x + b.w) - Math.max(0, b.x)) * Math.max(0, Math.min(100, b.y + b.h) - Math.max(0, b.y))) / 10000
const overlap = (a: DesignBox, b: DesignBox) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? (w * h) / 10000 : 0
}
const cx = (b: DesignBox) => b.x + b.w / 2
const cy = (b: DesignBox) => b.y + b.h / 2
const readingOrder = (a: CastMember, b: CastMember) => a.layer.box.y - b.layer.box.y || a.layer.box.x - b.layer.box.x

function isBackdrop(l: DesignLayer): boolean {
  if (l.role === 'plate' || l.role === 'footage') return true
  return l.kind !== 'text' && area(l.box) >= 0.9
}

/** What each layer is, with containment groups. */
export function castOf(design: CampaignDesign): Cast {
  const layers = design.layers
  // Containment: a layer sits on the smallest small, lower-z, non-backdrop layer that holds ≥ 80 % of it.
  const parent = new Map<string, DesignLayer>()
  for (const l of layers) {
    if (isBackdrop(l)) continue
    let best: DesignLayer | undefined
    for (const c of layers) {
      if (c === l || isBackdrop(c) || c.z >= l.z) continue
      const ca = area(c.box)
      // A label may fill its pill / button exactly; anything else must be clearly smaller than its holder.
      if (ca >= 0.25 || (area(l.box) >= ca * 0.7 && !(l.kind === 'text' && c.kind !== 'text'))) continue
      if (overlap(l.box, c.box) < area(l.box) * 0.8) continue
      if (c.kind === 'text' && l.kind !== 'text') continue // a picture never rides on a text box
      if (!best || ca < area(best.box)) best = c
    }
    if (best) parent.set(l.id, best)
  }
  const rootOf = (l: DesignLayer): DesignLayer => {
    let cur = l
    for (let i = 0; i < 8 && parent.has(cur.id); i++) cur = parent.get(cur.id)!
    return cur
  }
  const memberOf = new Map<string, string>()
  const groups = new Map<string, DesignLayer[]>()
  for (const l of layers) {
    const r = rootOf(l)
    if (r === l) continue
    memberOf.set(l.id, r.id)
    groups.set(r.id, [...(groups.get(r.id) ?? []), l])
  }
  const rootLayers = layers.filter((l) => !memberOf.has(l.id))

  // Headline: its role, else the biggest type.
  const texts = rootLayers.filter((l) => l.kind === 'text')
  const headline =
    rootLayers.find((l) => l.role === 'headline') ??
    [...texts].filter((l) => l.role !== 'cta' && l.role !== 'logo').sort((a, b) => (b.style.fontSize ?? 0) - (a.style.fontSize ?? 0))[0]
  // Hero visual: a character cutout, else the largest picture that is not the backdrop.
  const pictures = rootLayers.filter((l) => (l.kind === 'image' || l.kind === 'video') && !isBackdrop(l) && l.role !== 'logo')
  const hero =
    pictures.filter((l) => l.role === 'character').sort((a, b) => area(b.box) - area(a.box))[0] ??
    pictures.filter((l) => l.role === 'image' || l.role === 'footage' || l.role === 'other').sort((a, b) => area(b.box) - area(a.box))[0] ??
    pictures.filter((l) => area(l.box) >= 0.12).sort((a, b) => area(b.box) - area(a.box))[0]

  const slotOf = (l: DesignLayer): Slot => {
    const members = groups.get(l.id) ?? []
    const all = [l, ...members]
    if (isBackdrop(l)) return 'backdrop'
    if (l === headline) return 'headline'
    if (l === hero) return 'hero'
    if (all.some((x) => x.role === 'cta')) return 'cta'
    if (l.role === 'logo') return 'logo'
    if (l.role === 'subhead') return 'subhead'
    if (l.role === 'badge') return 'chip'
    const hasText = all.some((x) => x.kind === 'text')
    if (l.kind === 'text' && l.style.background !== undefined) return 'chip'
    if (l.kind !== 'text' && hasText && area(l.box) < 0.06) return 'chip' // a pill / tag with its label
    if (l.kind === 'text') return 'minor'
    if (l.role === 'shape' || l.kind === 'shape' || l.kind === 'image') return 'decor'
    return 'other'
  }
  const roots = rootLayers.map((layer) => ({ layer, slot: slotOf(layer), members: groups.get(layer.id) ?? [] }))
  const bySlot = (slot: Slot) => roots.filter((r) => r.slot === slot).sort(readingOrder)
  return { roots, memberOf, bySlot }
}

/** The treatment that suits an ad best, from what its layers are. */
export function pickTreatment(design: CampaignDesign): MotionTreatment {
  const cast = castOf(design)
  const hero = cast.bySlot('hero')[0]
  if (hero?.layer.role === 'character') return 'product'
  const parts = cast.roots.filter((r) => r.slot !== 'backdrop').length + cast.memberOf.size
  if (hero && area(hero.layer.box) >= 0.15 && parts >= 7) return 'assemble'
  if (hero) return parts >= 7 ? 'assemble' : 'product'
  const backdropPicture = cast.bySlot('backdrop').some((r) => r.layer.kind === 'image' || r.layer.kind === 'video')
  return backdropPicture ? 'parallax' : 'kinetic'
}

// ---------------------------------------------------------------------------
// Choreography helpers

type EnterPreset = NonNullable<LayerMotion['enter']>['preset']
interface Move {
  enter?: { preset: EnterPreset; at: number; dur: number; ease?: DesignEase; stagger?: number }
  keyframes?: DesignKeyframe[]
  sweep?: { at: number; dur: number }
}
type Plan = Map<string, Move>

/** Presets that clip or split (per-layer effects): a group root uses a transform preset instead, so members stay attached. */
const GROUP_SAFE: Partial<Record<EnterPreset, EnterPreset>> = {
  'wipe-up': 'rise', 'wipe-down': 'rise', wipe: 'rise', iris: 'pop', 'type-on': 'fade',
  'words-up': 'rise', 'lines-up': 'rise', 'words-pop': 'pop', 'words-blur': 'blur-in'
}

const r3 = (n: number) => Math.round(n * 1000) / 1000

/** Fill in a member's move from its root's (same transform track; split text members follow the root's lines). */
function memberMove(root: DesignLayer, rootMove: Move, member: DesignLayer, fps: number): Move {
  const e = rootMove.enter
  if (e && (e.preset === 'lines-up' || e.preset === 'words-up') && root.kind === 'text') {
    if (member.kind !== 'text') return { enter: { preset: 'fade', at: e.at + e.dur * 0.5, dur: e.dur * 0.5 } }
    // An overlay span of the root's copy (a coloured phrase): rise with the root line it sits on.
    const lines = splitTextWords(root.text ?? '').filter((l) => l.length > 0).length
    const { stagger, unit } = splitTiming(e.preset === 'lines-up' ? lines : (root.text ?? '').split(/\s+/).filter(Boolean).length, e.dur, e.stagger, fps)
    const li = Math.max(0, Math.min(lines - 1, Math.floor(((cy(member.box) - root.box.y) / root.box.h) * lines)))
    const at = e.preset === 'lines-up' ? e.at + li * stagger : e.at + e.dur * (li / Math.max(1, lines)) * 0.8
    return { enter: { preset: 'lines-up', at: r3(at), dur: r3(e.preset === 'lines-up' ? unit : Math.min(e.dur, unit * 2)), ease: e.ease } }
  }
  if (e && (e.preset === 'words-blur' || e.preset === 'words-pop') && root.kind === 'text') {
    return { ...rootMove, enter: { preset: member.kind === 'text' ? e.preset : 'fade', at: r3(e.at + e.dur * 0.4), dur: r3(e.dur * 0.6), ease: e.ease } }
  }
  return rootMove
}

function toMotion(move: Move | undefined, duration: number, anchor?: string): LayerMotion {
  const m: LayerMotion = { start: 0, end: duration }
  if (move?.enter) m.enter = { preset: move.enter.preset, at: r3(move.enter.at), dur: r3(move.enter.dur), ease: move.enter.ease ?? 'out', ...(move.enter.stagger !== undefined ? { stagger: move.enter.stagger } : {}) }
  if (move?.keyframes?.length) m.keyframes = move.keyframes.map((k) => ({ ...k, t: r3(k.t) }))
  if (move?.sweep) m.sweep = { at: r3(move.sweep.at), dur: r3(move.sweep.dur) }
  if (anchor) m.anchor = anchor
  return m
}

/** Scale every time in a move (squeezing a choreography into a shorter video). */
function scaleMove(move: Move, k: number): Move {
  if (k === 1) return move
  return {
    enter: move.enter && { ...move.enter, at: move.enter.at * k, dur: Math.max(0.1, move.enter.dur * k), ...(move.enter.stagger !== undefined ? { stagger: move.enter.stagger * k } : {}) },
    keyframes: move.keyframes?.map((f) => ({ ...f, t: f.t * k })),
    sweep: move.sweep && { at: move.sweep.at * k, dur: Math.max(0.1, move.sweep.dur * k) }
  }
}

const moveEnd = (m: Move) =>
  Math.max(m.enter ? m.enter.at + m.enter.dur : 0, ...(m.keyframes ?? []).map((k) => k.t), m.sweep ? m.sweep.at + m.sweep.dur : 0)

const isPicture = (l: DesignLayer) => l.kind === 'image' || l.kind === 'video'

// ---------------------------------------------------------------------------
// Treatments (nominal timings for a 6 s ad; squeezed when the video is shorter)

function assemble(cast: Cast): Plan {
  const plan: Plan = new Map()
  const set = (c: CastMember, m: Move) => plan.set(c.layer.id, m)
  const hero = cast.bySlot('hero')[0]
  cast.bySlot('backdrop').forEach((c, i) =>
    set(c, isPicture(c.layer)
      ? { enter: { preset: 'focus-in', at: 0, dur: 1.2 }, keyframes: [{ t: 0, opacity: 0 }, { t: 0.6, opacity: 1, ease: 'out' }] }
      : { enter: { preset: 'fade', at: i * 0.1, dur: 0.5 } }))
  cast.bySlot('decor').forEach((c, i) => {
    const big = area(c.layer.box) > 0.1
    set(c, big
      ? { enter: { preset: 'fade', at: 0.1 + i * 0.12, dur: 1.0 }, keyframes: [{ t: 0, scale: 1.25 }, { t: 1.8, scale: 1, ease: 'out' }] }
      : { enter: { preset: 'wipe', at: 1.0 + i * 0.12, dur: 0.6, ease: 'in-out' } })
  })
  if (hero) {
    set(hero, {
      enter: { preset: 'wipe-up', at: 0.25, dur: 1.0, ease: 'expo-out' },
      keyframes: [{ t: 0, scale: 1.18 }, { t: 1.8, scale: 1, ease: 'out' }]
    })
  }
  cast.bySlot('logo').forEach((c, i) => set(c, { enter: { preset: 'fly-right', at: 0.35 + i * 0.1, dur: 0.95, ease: 'expo-out' } }))
  const head = cast.bySlot('headline')[0]
  const headTop = head ? head.layer.box.y : 100
  cast.bySlot('chip').forEach((c, i) => {
    const onHero = hero && overlap(c.layer.box, hero.layer.box) >= area(c.layer.box) * 0.8
    // Chips on the picture pop in sequence once it is revealed; an eyebrow above the copy flies in with the logo.
    if (onHero) set(c, { enter: { preset: 'pop', at: 1.45 + i * 0.14, dur: 0.55, ease: 'back-out' } })
    else if (c.layer.box.y < headTop) set(c, { enter: { preset: 'fly-right', at: 0.5 + i * 0.12, dur: 0.95, ease: 'expo-out' } })
    else set(c, { enter: { preset: 'pop', at: 1.9 + i * 0.12, dur: 0.55, ease: 'back-out' } })
  })
  if (head) set(head, { enter: { preset: 'lines-up', at: 0.8, dur: 1.0, ease: 'expo-out' } })
  cast.bySlot('subhead').forEach((c, i) => set(c, { enter: { preset: 'lines-up', at: 1.35 + i * 0.15, dur: 0.85, ease: 'expo-out' } }))
  cast.bySlot('cta').forEach((c, i) => set(c, { enter: { preset: 'fly-up', at: 1.85 + i * 0.12, dur: 0.95, ease: 'back-out' } }))
  cast.bySlot('minor').forEach((c, i) => set(c, { enter: { preset: 'wipe', at: 2.25 + i * 0.1, dur: 0.6, ease: 'in-out' } }))
  cast.bySlot('other').forEach((c, i) => set(c, { enter: { preset: 'rise', at: 1.2 + i * 0.1, dur: 0.8, ease: 'expo-out' } }))
  return plan
}

function parallax(cast: Cast): Plan {
  const plan: Plan = new Map()
  // A camera orbiting a focal plane just behind the hero: layers in front of it start displaced one way (more the
  // nearer they are), layers behind it the other way, and all converge on the static framing together.
  const DRIFT = { x: 14, y: 5, scale: 0.1 }
  const FOCAL = 0.5
  const T = 3.8
  const drift = (depth: number, land = T): DesignKeyframe[] => [
    { t: 0, x: r3(DRIFT.x * (depth - FOCAL)), y: r3(DRIFT.y * (depth - FOCAL)), scale: r3(1 + DRIFT.scale * (depth - FOCAL)) },
    { t: land, x: 0, y: 0, scale: 1, ease: 'out' }
  ]
  const set = (c: CastMember, m: Move) => plan.set(c.layer.id, m)
  cast.bySlot('backdrop').forEach((c) =>
    set(c, isPicture(c.layer)
      ? { enter: { preset: 'focus-in', at: 0, dur: 1.8 }, keyframes: [{ t: 0, x: -2, y: -1, scale: 1.1 }, { t: T + 0.3, x: 0, y: 0, scale: 1, ease: 'out' }] }
      : { enter: { preset: 'fade', at: 0, dur: 0.5 } }))
  // Decor (glows, scrims) often bleeds off the frame edge: it breathes in scale only, so no edge is ever exposed.
  cast.bySlot('decor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 0.1 + i * 0.08, dur: 1.0 }, keyframes: [{ t: 0, scale: 1.14 }, { t: T + 0.2, scale: 1, ease: 'out' }] }))
  cast.bySlot('hero').forEach((c) => set(c, { enter: { preset: 'blur-in', at: 0.15, dur: 1.1 }, keyframes: drift(0.6, T + 0.1) }))
  cast.bySlot('logo').forEach((c) => set(c, { enter: { preset: 'fade', at: 0.4, dur: 0.8 }, keyframes: drift(0.8) }))
  cast.bySlot('headline').forEach((c) => set(c, { enter: { preset: 'words-blur', at: 0.45, dur: 1.2, ease: 'out' }, keyframes: drift(1.0, T - 0.2) }))
  cast.bySlot('subhead').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 0.95 + i * 0.1, dur: 0.8 }, keyframes: drift(1.1, T - 0.25) }))
  cast.bySlot('chip').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 0.8 + i * 0.12, dur: 0.6 }, keyframes: drift(0.9, T - 0.1) }))
  cast.bySlot('cta').forEach((c) => set(c, { enter: { preset: 'fade', at: 1.25, dur: 0.7 }, keyframes: drift(1.3, T - 0.3) }))
  cast.bySlot('minor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 1.5 + i * 0.1, dur: 0.7 }, keyframes: drift(1.0, T - 0.2) }))
  cast.bySlot('other').forEach((c) => set(c, { enter: { preset: 'fade', at: 0.6, dur: 0.8 }, keyframes: drift(0.7) }))
  return plan
}

function kinetic(cast: Cast): Plan {
  const plan: Plan = new Map()
  const set = (c: CastMember, m: Move) => plan.set(c.layer.id, m)
  const head = cast.bySlot('headline')[0]
  const SETTLE = 2.3 // the headline lands in its static box
  const after = head ? 1.5 : 0.2 // everything else waits for the type
  if (head) {
    const b = head.layer.box
    const S = r3(Math.max(1.1, Math.min(1.6, 94 / b.w, 55 / b.h)))
    const dx = r3(50 - cx(b))
    const dy = r3(50 - cy(b))
    set(head, {
      enter: { preset: 'words-up', at: 0.15, dur: 1.15, ease: 'expo-out' },
      keyframes: [
        { t: 0, x: dx, y: dy, scale: S },
        { t: 1.55, scale: r3(S * 1.04), ease: 'in-out' }, // slow push while it reads
        { t: SETTLE, x: 0, y: 0, scale: 1, ease: 'expo-out' }
      ]
    })
  }
  cast.bySlot('backdrop').forEach((c) =>
    set(c, isPicture(c.layer)
      ? { enter: { preset: 'blur-in', at: after, dur: 1.0 }, keyframes: [{ t: 0, scale: 1.08 }, { t: after + 1.6, scale: 1, ease: 'out' }] }
      : { enter: { preset: 'fade', at: 0, dur: 0.4 } }))
  cast.bySlot('decor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: after + 0.2 + i * 0.08, dur: 0.9 } }))
  cast.bySlot('hero').forEach((c) => set(c, { enter: { preset: 'blur-in', at: after + 0.1, dur: 1.0 }, keyframes: [{ t: 0, scale: 1.1 }, { t: after + 1.4, scale: 1, ease: 'out' }] }))
  cast.bySlot('subhead').forEach((c, i) => set(c, { enter: { preset: 'words-blur', at: SETTLE - 0.15 + i * 0.12, dur: 0.9, ease: 'out' } }))
  cast.bySlot('logo').forEach((c) => set(c, { enter: { preset: 'fade', at: SETTLE, dur: 0.6 } }))
  cast.bySlot('chip').forEach((c, i) => set(c, { enter: { preset: 'pop', at: SETTLE + 0.2 + i * 0.12, dur: 0.5, ease: 'back-out' } }))
  cast.bySlot('cta').forEach((c) => set(c, { enter: { preset: 'pop', at: SETTLE + 0.45, dur: 0.6, ease: 'back-out' } }))
  cast.bySlot('minor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: SETTLE + 0.6 + i * 0.1, dur: 0.5 } }))
  cast.bySlot('other').forEach((c) => set(c, { enter: { preset: 'fade', at: after + 0.4, dur: 0.8 } }))
  return plan
}

function product(cast: Cast): Plan {
  const plan: Plan = new Map()
  const set = (c: CastMember, m: Move) => plan.set(c.layer.id, m)
  const hero = cast.bySlot('hero')[0]
  cast.bySlot('backdrop').forEach((c) =>
    set(c, isPicture(c.layer)
      ? { enter: { preset: 'focus-in', at: 0, dur: 1.4 }, keyframes: [{ t: 0, opacity: 0, scale: 1.05 }, { t: 0.5, opacity: 1, ease: 'out' }, { t: 2.4, scale: 1, opacity: 1, ease: 'out' }] }
      : { enter: { preset: 'fade', at: 0, dur: 0.5 } }))
  cast.bySlot('decor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 0.3 + i * 0.1, dur: 0.9 } }))
  const REVEALED = 1.6
  if (hero) {
    const cutout = hero.layer.role === 'character'
    set(hero, cutout
      ? {
          // A cutout springs up with a turn.
          enter: { preset: 'fade', at: 0.2, dur: 0.35 },
          keyframes: [{ t: 0, y: 8, scale: 0.72, rotation: -9 }, { t: REVEALED, y: 0, scale: 1, rotation: 0, ease: 'back-out' }],
          sweep: { at: REVEALED - 0.2, dur: 0.9 }
        }
      : {
          // A picture opens through an iris while it turns and settles.
          enter: { preset: 'iris', at: 0.15, dur: 1.1, ease: 'out' },
          keyframes: [{ t: 0, scale: 1.25, rotation: -5 }, { t: REVEALED + 0.2, scale: 1, rotation: 0, ease: 'out' }],
          sweep: { at: REVEALED - 0.3, dur: 0.9 }
        })
  }
  // Copy builds around the product, from the side it sits on.
  const heroX = hero ? cx(hero.layer.box) : 50
  const fromSide = (c: CastMember): EnterPreset => (cx(c.layer.box) < heroX ? 'slide-right' : 'slide-left')
  const head = cast.bySlot('headline')[0]
  if (head) set(head, { enter: { preset: 'lines-up', at: 1.0, dur: 0.9, ease: 'expo-out' } })
  cast.bySlot('subhead').forEach((c, i) => set(c, { enter: { preset: fromSide(c), at: 1.65 + i * 0.12, dur: 0.8, ease: 'expo-out' } }))
  cast.bySlot('chip').forEach((c, i) => set(c, { enter: { preset: 'pop', at: 1.85 + i * 0.12, dur: 0.5, ease: 'back-out' } }))
  cast.bySlot('cta').forEach((c) => set(c, { enter: { preset: 'pop', at: 2.15, dur: 0.6, ease: 'back-out' } }))
  cast.bySlot('logo').forEach((c) => set(c, { enter: { preset: 'fade', at: 2.2, dur: 0.6 } }))
  cast.bySlot('minor').forEach((c, i) => set(c, { enter: { preset: 'fade', at: 2.4 + i * 0.1, dur: 0.5 } }))
  cast.bySlot('other').forEach((c, i) => set(c, { enter: { preset: fromSide(c), at: 1.3 + i * 0.1, dur: 0.8, ease: 'expo-out' } }))
  return plan
}

const TREATMENTS: Record<MotionTreatment, (cast: Cast) => Plan> = { assemble, parallax, kinetic, product }

// ---------------------------------------------------------------------------
// Entry point

/**
 * The motion master of a static design with a layered treatment: same layers, boxes, styles, variants and audio;
 * every layer gets its part of the choreography and holds its static state to the end.
 * Throws if the result would not end on the static.
 */
export function animateWithTreatment(design: CampaignDesign, opts: AnimateOptions = {}): CampaignDesign {
  const duration = opts.duration ?? 6
  const treatment = opts.treatment ?? pickTreatment(design)
  const cast = castOf(design)
  const plan = TREATMENTS[treatment](cast)
  // Group roots that clip or split get a transform preset so their members stay attached.
  for (const c of cast.roots) {
    const m = plan.get(c.layer.id)
    if (c.members.length && m?.enter && GROUP_SAFE[m.enter.preset] && !(c.layer.kind === 'text' && c.members.every((x) => x.kind === 'text'))) {
      plan.set(c.layer.id, { ...m, enter: { ...m.enter, preset: GROUP_SAFE[m.enter.preset]! } })
    }
  }
  // Squeeze into the time before the hold.
  const hold = Math.min(opts.hold ?? 1.6, duration / 2)
  const end = Math.max(0.1, ...[...plan.values()].map(moveEnd))
  const k = Math.min(1, (duration - hold) / end)
  const byId = new Map(design.layers.map((l) => [l.id, l]))
  const layers = design.layers.map((layer): DesignLayer => {
    const rootId = cast.memberOf.get(layer.id)
    if (rootId) {
      const root = byId.get(rootId)!
      const rm = plan.get(rootId)
      const mm = rm ? memberMove(root, rm, layer, design.fps) : undefined
      const transformTrack = !mm?.enter || mm.enter.preset !== 'lines-up'
      return { ...layer, motion: toMotion(mm && scaleMove(mm, k), duration, transformTrack ? rootId : undefined) }
    }
    const m = plan.get(layer.id) ?? { enter: { preset: 'fade', at: 0.5, dur: 0.6 } }
    return { ...layer, motion: toMotion(scaleMove(m, k), duration) }
  })
  return campaignDesignSchema.parse({ ...design, duration, layers })
}

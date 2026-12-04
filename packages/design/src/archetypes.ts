/**
 * Static ad layout archetypes (V4 competitor recreate = an on-brand redesign, not a trace).
 *
 * An archetype is DATA: named slots with roles (eyebrow, headline, offer, cta, logo, hero picture, accent shapes…),
 * and for every output size (4:5 master, 9:16, 1:1) the regions those slots flow into, in percent of the frame,
 * inside the size's safe zone. Adapted from the tiered static-ad templates in coreyhaines31/marketingskills
 * (`ad-creative/references/static-ad-templates.md`, MIT; see packages/design/skills/).
 *
 * `layoutFromArchetype` is the deterministic layout engine: archetype + LOOK (brand colour roles, brand fonts, a type
 * scale ratio) + copy → design layers for one size. Text is set on a modular type scale, fitted to its region by
 * an estimated measure (cut lines / shrink one step at a time, never below each step's minimum; optional slots are
 * dropped before anything gets small). `buildArchetypeDesign` assembles all three sizes into one CampaignDesign: the
 * 4:5 layout is the master (base), 9:16 and 1:1 are full per-size overrides (`design.sizes`).
 *
 * Pure module: no Node imports.
 */
import { campaignDesignSchema, SIZE_FRAMES, type CampaignDesign, type DesignBox, type DesignFont, type DesignLayerInput, type DesignLayerRole, type VariantLayerOverride } from './design'

// ---------------------------------------------------------------------------
// Types

export const AD_SIZES = ['4:5', '9:16', '1:1'] as const
export type AdSize = (typeof AD_SIZES)[number]
export const MASTER_SIZE: AdSize = '4:5'

/** Layout families: a recreate must not pick the reference's own family. */
export const LAYOUT_FAMILIES = ['type-led', 'number-led', 'image-led', 'split', 'card', 'question', 'list', 'callout'] as const
export type LayoutFamily = (typeof LAYOUT_FAMILIES)[number]

export const SLOT_IDS = [
  'eyebrow', 'headline', 'subhead', 'offer', 'offer-label', 'body', 'cta', 'legal', 'attribution',
  'label-a', 'line-a', 'label-b', 'line-b', 'item-1', 'item-2', 'item-3'
] as const
export type SlotId = (typeof SLOT_IDS)[number]

export type ColorRole = 'ground' | 'surface' | 'accent' | 'ink' | 'primary' | 'deep' | 'light' | 'secondary' | 'white'
export type TypeStep = 'small' | 'body' | 'cta' | 'h2' | 'h1' | 'display' | 'mega'
type B = readonly [number, number, number, number]

export interface TextSlot {
  step: TypeStep
  font: 'display' | 'body'
  /** Fixed weight; otherwise the LOOK's display / body weight. */
  weight?: number
  maxLines: number
  optional?: boolean
  /** Crowded region: optional slots with the highest `drop` go first. */
  drop?: number
  color?: 'ink' | 'accent'
  role: DesignLayerRole
  /** Set as a chip / button on this fill. */
  pill?: ColorRole
  /** em. */
  tracking?: number
  lineHeight?: number
  /** A list item: a small accent square before the text. */
  bullet?: boolean
  /** What the slot is for (shown to the design planner). */
  hint: string
}

export interface Region {
  id: string
  box: B
  slots: readonly (SlotId | 'logo')[]
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'center' | 'bottom'
  /** The colour directly behind the region (inks are picked to read on it). Default: the archetype's ground. */
  on?: ColorRole
  /** Lay the slots out in a row (first at the start edge, last at the end edge), else a column. */
  row?: boolean
}

export interface Decor {
  id: string
  box: B
  fill: ColorRole
  radius?: number
  rotation?: number
  shadow?: boolean
  /** Drawn over the hero picture (default under it). */
  over?: boolean
}

export interface HeroSpec {
  box: B
  radius?: number
  shadow?: boolean
  /** A full-frame background picture (layer role "plate"). */
  full?: boolean
}

export interface ArchetypeLayout {
  regions: readonly Region[]
  decor?: readonly Decor[]
  hero?: HeroSpec
}

export interface Archetype {
  id: string
  name: string
  family: LayoutFamily
  /** The static-ad template it adapts (static-ad-templates.md). */
  source: string
  summary: string
  bestFor: string
  /** Colour role of the frame. */
  ground: ColorRole
  slots: Partial<Record<SlotId, TextSlot>>
  sizes: Record<AdSize, ArchetypeLayout>
}

// ---------------------------------------------------------------------------
// Slots

const S: Record<SlotId, TextSlot> = {
  eyebrow: { step: 'body', font: 'body', weight: 700, maxLines: 1, optional: true, drop: 3, color: 'accent', role: 'caption', hint: 'who it is for or the context, 2-5 words' },
  headline: { step: 'display', font: 'display', maxLines: 4, role: 'headline', tracking: -0.03, lineHeight: 1.02, hint: 'the claim, ≤ 8 words a line, 2-4 lines' },
  subhead: { step: 'body', font: 'body', maxLines: 3, optional: true, drop: 2, role: 'subhead', lineHeight: 1.3, hint: 'one supporting sentence, ≤ 14 words' },
  offer: { step: 'mega', font: 'display', weight: 800, maxLines: 2, role: 'badge', tracking: -0.04, lineHeight: 0.95, hint: 'the number or offer itself, ≤ 3 words ("$5,000", "50% off")' },
  'offer-label': { step: 'h2', font: 'body', weight: 600, maxLines: 2, role: 'caption', lineHeight: 1.15, hint: 'what the number IS, right under it, 3-7 words ("in payroll credits for your first year*", "off every annual plan"); never a bare number' },
  body: { step: 'body', font: 'body', maxLines: 4, optional: true, drop: 1, role: 'caption', lineHeight: 1.35, hint: '1-2 short sentences of proof or detail' },
  cta: { step: 'cta', font: 'display', weight: 700, maxLines: 1, role: 'cta', pill: 'accent', tracking: -0.01, lineHeight: 1.1, hint: 'button text, 2-4 words, verb first' },
  legal: { step: 'small', font: 'body', maxLines: 2, optional: true, drop: 0.5, role: 'caption', lineHeight: 1.25, hint: 'one legal line, only when the offer needs it' },
  attribution: { step: 'small', font: 'body', weight: 600, maxLines: 2, optional: true, drop: 1.5, role: 'caption', lineHeight: 1.25, hint: 'who said it (name, role) — only a real person from the brief' },
  'label-a': { step: 'small', font: 'body', weight: 700, maxLines: 1, optional: true, drop: 2.5, role: 'other', hint: 'name of the old way, 1-3 words' },
  'line-a': { step: 'h1', font: 'display', maxLines: 3, role: 'other', tracking: -0.02, lineHeight: 1.08, hint: 'what the old way costs you, ≤ 8 words' },
  'label-b': { step: 'small', font: 'body', weight: 700, maxLines: 1, optional: true, drop: 2.5, color: 'accent', role: 'other', hint: 'name of our way, 1-3 words' },
  'line-b': { step: 'h1', font: 'display', maxLines: 3, role: 'other', tracking: -0.02, lineHeight: 1.08, hint: 'what our way gives you, ≤ 8 words' },
  'item-1': { step: 'h2', font: 'display', weight: 650, maxLines: 2, role: 'other', bullet: true, lineHeight: 1.22, hint: 'benefit 1, ≤ 7 words' },
  'item-2': { step: 'h2', font: 'display', weight: 650, maxLines: 2, role: 'other', bullet: true, lineHeight: 1.22, hint: 'benefit 2, ≤ 7 words' },
  'item-3': { step: 'h2', font: 'display', weight: 650, maxLines: 2, optional: true, drop: 1, role: 'other', bullet: true, lineHeight: 1.22, hint: 'benefit 3, ≤ 7 words' }
}
const pick = (ids: SlotId[], over: Partial<Record<SlotId, Partial<TextSlot>>> = {}): Partial<Record<SlotId, TextSlot>> =>
  Object.fromEntries(ids.map((id) => [id, { ...S[id], ...(over[id] ?? {}) }]))

// ---------------------------------------------------------------------------
// The library. Boxes: [x, y, w, h] in % of the frame. Text stays inside the safe zones
// (4:5 / 1:1: y 5-95 %, x 7.5-92.5 %; 9:16: y 10.5-78 %, the bottom band is imagery only).

export const ARCHETYPES: readonly Archetype[] = [
  {
    id: 'big-statement',
    name: 'Big statement',
    family: 'type-led',
    source: 'Headline Statement',
    summary: 'One enormous left-aligned claim owns the top; a short accent rule, one line of support and the button + logo hold a strong left column, with a fresh picture beside it (the lower band in 9:16, the right side in 1:1).',
    bestFor: 'a sharp, specific claim or an audience call-out that can carry the ad alone',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'subhead', 'cta'], { headline: { step: 'mega', maxLines: 5, tracking: -0.04, lineHeight: 0.98 } }),
    sizes: {
      '4:5': {
        hero: { box: [52, 55, 48, 45] },
        regions: [
          { id: 'main', box: [7.5, 7, 85, 44], slots: ['eyebrow', 'headline'], valign: 'top' },
          { id: 'support', box: [7.5, 57, 39, 17], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 77, 39, 16], slots: ['cta', 'logo'], valign: 'bottom' }
        ],
        decor: [{ id: 'rule', box: [7.5, 53, 14, 0.9], fill: 'accent' }]
      },
      '9:16': {
        hero: { box: [0, 64, 100, 36] },
        regions: [
          { id: 'main', box: [7.5, 11, 85, 31], slots: ['eyebrow', 'headline'], valign: 'top' },
          { id: 'support', box: [7.5, 45.5, 85, 7.5], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 54.5, 85, 6.5], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ],
        decor: [{ id: 'rule', box: [7.5, 43.6, 18, 0.6], fill: 'accent' }]
      },
      '1:1': {
        hero: { box: [60, 0, 40, 100] },
        regions: [
          { id: 'main', box: [7.5, 7, 46, 52], slots: ['eyebrow', 'headline'], valign: 'top' },
          { id: 'support', box: [7.5, 63, 46, 12], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 78, 46, 14], slots: ['cta', 'logo'], valign: 'bottom' }
        ],
        decor: [{ id: 'rule', box: [7.5, 60.5, 12, 1.1], fill: 'accent' }]
      }
    }
  },
  {
    id: 'offer-hero',
    name: 'Offer hero',
    family: 'number-led',
    source: 'Stat Callout / Simple Guarantee',
    summary: 'The offer or number is the hero, set huge on an accent block that bleeds off the left edge with a label saying what it is; a fresh picture completes the band beside the block (the lower band in 9:16); a short headline above, one line of support below, then button + logo and the legal line.',
    bestFor: 'a concrete offer, price, credit or number the brief gives you',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'offer', 'offer-label', 'subhead', 'cta', 'legal'], { headline: { step: 'h1', maxLines: 3, lineHeight: 1.04 } }),
    sizes: {
      '4:5': {
        hero: { box: [62, 25, 38, 37] },
        regions: [
          { id: 'top', box: [7.5, 5.5, 85, 17], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'offer', box: [7.5, 27.5, 50, 32], slots: ['offer', 'offer-label'], valign: 'center', on: 'accent' },
          { id: 'support', box: [7.5, 65, 85, 9], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 76.5, 85, 9], slots: ['cta', 'logo'], row: true, valign: 'center' },
          { id: 'legal', box: [7.5, 88.5, 70, 5], slots: ['legal'], valign: 'top' }
        ],
        decor: [{ id: 'block', box: [-2, 25, 64, 37], fill: 'accent', radius: 1.6 }]
      },
      '9:16': {
        hero: { box: [0, 71, 100, 29] },
        regions: [
          { id: 'top', box: [7.5, 10.5, 85, 13], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'offer', box: [7.5, 27, 70, 19], slots: ['offer', 'offer-label'], valign: 'center', on: 'accent' },
          { id: 'support', box: [7.5, 50.5, 85, 6.5], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 58, 85, 6], slots: ['cta', 'logo'], row: true, valign: 'center' },
          { id: 'legal', box: [7.5, 65.5, 80, 3.5], slots: ['legal'], valign: 'top' }
        ],
        decor: [{ id: 'block', box: [-2, 25.5, 84, 22], fill: 'accent', radius: 1.6 }]
      },
      '1:1': {
        hero: { box: [58, 24, 42, 42] },
        regions: [
          { id: 'top', box: [7.5, 5.5, 85, 15.5], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'offer', box: [7.5, 27, 45, 36], slots: ['offer', 'offer-label'], valign: 'center', on: 'accent' },
          { id: 'support', box: [7.5, 69, 85, 7], slots: ['subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 78, 85, 9], slots: ['cta', 'logo'], row: true, valign: 'center' },
          { id: 'legal', box: [7.5, 89, 70, 4.5], slots: ['legal'], valign: 'top' }
        ],
        decor: [{ id: 'block', box: [-2, 24, 60, 42], fill: 'accent', radius: 1.6 }]
      }
    }
  },
  {
    id: 'hero-top',
    name: 'Picture over copy',
    family: 'image-led',
    source: 'Lifestyle Hero / Problem-Solution',
    summary: 'A fresh picture fills the top half edge to edge (the right half in 1:1, the lower half in 9:16); the copy block sits on the solid ground beside it with button + logo.',
    bestFor: 'a promise a picture can show: a moment, a place, the product at work',
    ground: 'ground',
    slots: pick(['offer', 'headline', 'subhead', 'cta'], { headline: { step: 'h1', maxLines: 3 }, offer: { step: 'body', pill: 'accent', weight: 700, maxLines: 1, optional: true, drop: 3, tracking: 0, lineHeight: 1.1, role: 'badge', hint: 'optional short offer chip on the picture, ≤ 5 words' } }),
    sizes: {
      '4:5': {
        hero: { box: [0, 0, 100, 53] },
        regions: [
          { id: 'chip', box: [7.5, 6, 70, 7], slots: ['offer'], valign: 'top' },
          { id: 'copy', box: [7.5, 58, 85, 24], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 84, 85, 9], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        hero: { box: [0, 49, 100, 51] },
        regions: [
          { id: 'copy', box: [7.5, 11, 85, 25], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 38.5, 85, 7], slots: ['cta', 'logo'], row: true, valign: 'center' },
          { id: 'chip', box: [7.5, 53, 70, 5], slots: ['offer'], valign: 'top' }
        ]
      },
      '1:1': {
        hero: { box: [48, 0, 52, 100] },
        regions: [
          { id: 'chip', box: [53, 7, 40, 7], slots: ['offer'], valign: 'top' },
          { id: 'copy', box: [7.5, 8, 35, 58], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 72, 35, 20], slots: ['cta', 'logo'], valign: 'bottom' }
        ]
      }
    }
  },
  {
    id: 'split-contrast',
    name: 'Old way / our way',
    family: 'split',
    source: 'Us vs. Them / With-Without / Before-After',
    summary: 'The frame splits in two: the old way on a muted surface, our way on the brand ground with the accent label and a fresh picture of the better way beside it (the lower band in 9:16); headline on top, button + logo close it.',
    bestFor: 'a switch story: what the old way costs vs what ours gives',
    ground: 'ground',
    slots: pick(['headline', 'label-a', 'line-a', 'label-b', 'line-b', 'cta'], { headline: { step: 'h2', maxLines: 2, lineHeight: 1.08 } }),
    sizes: {
      '4:5': {
        decor: [{ id: 'side-a', box: [0, 0, 100, 44], fill: 'surface' }],
        hero: { box: [58, 49, 34.5, 29], radius: 2.4 },
        regions: [
          { id: 'head', box: [7.5, 6, 85, 11], slots: ['headline'], valign: 'top', on: 'surface' },
          { id: 'a', box: [7.5, 19, 85, 22], slots: ['label-a', 'line-a'], valign: 'bottom', on: 'surface' },
          { id: 'b', box: [7.5, 49, 46, 29], slots: ['label-b', 'line-b'], valign: 'top' },
          { id: 'sign', box: [7.5, 82, 85, 10], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        decor: [{ id: 'side-a', box: [0, 0, 100, 36], fill: 'surface' }],
        hero: { box: [0, 69, 100, 31] },
        regions: [
          { id: 'head', box: [7.5, 10.5, 85, 8], slots: ['headline'], valign: 'top', on: 'surface' },
          { id: 'a', box: [7.5, 19.5, 85, 14], slots: ['label-a', 'line-a'], valign: 'bottom', on: 'surface' },
          { id: 'b', box: [7.5, 39, 85, 15], slots: ['label-b', 'line-b'], valign: 'top' },
          { id: 'sign', box: [7.5, 57.5, 85, 7], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        decor: [{ id: 'side-a', box: [0, 0, 47, 100], fill: 'surface' }],
        hero: { box: [54, 51, 38.5, 22], radius: 2.4 },
        regions: [
          { id: 'a', box: [7.5, 30, 33, 46], slots: ['label-a', 'line-a'], valign: 'top', on: 'surface' },
          { id: 'head', box: [54, 7, 38.5, 15], slots: ['headline'], valign: 'top' },
          { id: 'b', box: [54, 24, 38.5, 26], slots: ['label-b', 'line-b'], valign: 'top' },
          { id: 'sign', box: [54, 76, 38.5, 16], slots: ['cta', 'logo'], valign: 'bottom' }
        ]
      }
    }
  },
  {
    id: 'note-card',
    name: 'Note card',
    family: 'card',
    source: 'Founder Message / Apology Letter / Important Update',
    summary: 'A tilted paper card lies on a full-frame picture and carries the message as a short note in the body face, attribution under it; a solid brand band carries button + logo. Text never sits on the picture.',
    bestFor: 'a personal, plain-spoken message, a founder note, an update or a promise',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'attribution', 'cta'], {
      eyebrow: { color: 'accent', weight: 700 },
      headline: { step: 'h1', font: 'body', weight: 600, maxLines: 5, tracking: -0.015, lineHeight: 1.12, hint: 'the note itself, 1-2 plain sentences, ≤ 22 words' }
    }),
    sizes: {
      '4:5': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [
          { id: 'card', box: [7.5, 7, 85, 63], fill: 'surface', radius: 2.2, rotation: -1.5, shadow: true, over: true },
          { id: 'band', box: [0, 77, 100, 23], fill: 'ground', over: true }
        ],
        regions: [
          { id: 'note', box: [14, 13, 72, 51], slots: ['eyebrow', 'headline', 'attribution'], valign: 'center', on: 'surface' },
          { id: 'sign', box: [7.5, 81, 85, 11], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [
          { id: 'card', box: [7.5, 12, 85, 44], fill: 'surface', radius: 2.2, rotation: -1.5, shadow: true, over: true },
          { id: 'band', box: [0, 61, 100, 15], fill: 'ground', over: true }
        ],
        regions: [
          { id: 'note', box: [14, 16.5, 72, 35], slots: ['eyebrow', 'headline', 'attribution'], valign: 'center', on: 'surface' },
          { id: 'sign', box: [7.5, 64.5, 85, 8], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [
          { id: 'card', box: [7.5, 6, 85, 64], fill: 'surface', radius: 2.2, rotation: -1.5, shadow: true, over: true },
          { id: 'band', box: [0, 76, 100, 24], fill: 'ground', over: true }
        ],
        regions: [
          { id: 'note', box: [14, 12, 72, 52], slots: ['eyebrow', 'headline', 'attribution'], valign: 'center', on: 'surface' },
          { id: 'sign', box: [7.5, 80, 85, 12], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      }
    }
  },
  {
    id: 'question-hook',
    name: 'Question and answer',
    family: 'question',
    source: 'FAQ Card / Challenging Your Beliefs',
    summary: 'A big question owns the top of the frame beside a fresh picture that bleeds off the right edge (the lower band in 9:16); the answer sits on a light surface panel with the button and logo.',
    bestFor: 'an objection or a question the audience is already asking themselves',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'subhead', 'cta'], { headline: { hint: 'the question, ≤ 10 words' }, subhead: { step: 'h2', font: 'display', maxLines: 3, optional: false, lineHeight: 1.12, tracking: -0.015, hint: 'the answer, one short sentence' } }),
    sizes: {
      '4:5': {
        hero: { box: [61, 0, 39, 58] },
        decor: [{ id: 'panel', box: [0, 58, 100, 42], fill: 'surface' }],
        regions: [
          { id: 'q', box: [7.5, 8, 49, 46], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'a', box: [7.5, 62.5, 85, 18], slots: ['subhead'], valign: 'top', on: 'surface' },
          { id: 'sign', box: [7.5, 83, 85, 9.5], slots: ['cta', 'logo'], row: true, valign: 'center', on: 'surface' }
        ]
      },
      '9:16': {
        hero: { box: [0, 73, 100, 27] },
        decor: [{ id: 'panel', box: [0, 40, 100, 33], fill: 'surface' }],
        regions: [
          { id: 'q', box: [7.5, 11, 85, 26], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'a', box: [7.5, 43.5, 85, 14], slots: ['subhead'], valign: 'top', on: 'surface' },
          { id: 'sign', box: [7.5, 61.5, 85, 7.5], slots: ['cta', 'logo'], row: true, valign: 'center', on: 'surface' }
        ]
      },
      '1:1': {
        hero: { box: [61, 0, 39, 57] },
        decor: [{ id: 'panel', box: [0, 57, 100, 43], fill: 'surface' }],
        regions: [
          { id: 'q', box: [7.5, 7, 49, 46], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'a', box: [7.5, 61.5, 85, 17], slots: ['subhead'], valign: 'top', on: 'surface' },
          { id: 'sign', box: [7.5, 81, 85, 11], slots: ['cta', 'logo'], row: true, valign: 'center', on: 'surface' }
        ]
      }
    }
  },
  {
    id: 'benefit-list',
    name: 'Three reasons',
    family: 'list',
    source: 'Signs Checklist / Reassurance List',
    summary: 'A headline, then three short benefits set big with markers beside a fresh picture (the lower band in 9:16), then button + logo. No icons, no cards.',
    bestFor: 'replacing several tools / steps: three concrete outcomes the brief supports',
    ground: 'ground',
    slots: pick(['headline', 'item-1', 'item-2', 'item-3', 'cta'], { headline: { step: 'h1', maxLines: 3 } }),
    sizes: {
      '4:5': {
        hero: { box: [62, 35, 38, 43], radius: 2.4 },
        regions: [
          { id: 'head', box: [7.5, 7, 85, 25], slots: ['headline'], valign: 'top' },
          { id: 'list', box: [7.5, 36, 50, 41], slots: ['item-1', 'item-2', 'item-3'], valign: 'top' },
          { id: 'sign', box: [7.5, 82, 85, 10], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        hero: { box: [0, 68, 100, 32] },
        regions: [
          { id: 'head', box: [7.5, 11, 85, 17], slots: ['headline'], valign: 'top' },
          { id: 'list', box: [7.5, 30.5, 85, 25], slots: ['item-1', 'item-2', 'item-3'], valign: 'top' },
          { id: 'sign', box: [7.5, 58, 85, 7.5], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        hero: { box: [62, 30, 38, 46], radius: 2.4 },
        regions: [
          { id: 'head', box: [7.5, 7, 85, 20], slots: ['headline'], valign: 'top' },
          { id: 'list', box: [7.5, 31, 50, 45], slots: ['item-1', 'item-2', 'item-3'], valign: 'top' },
          { id: 'sign', box: [7.5, 81, 85, 11], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      }
    }
  },
  {
    id: 'ui-card',
    name: 'Product in a frame',
    family: 'card',
    source: 'Feature Spotlight / Callout',
    summary: 'The picture sits in a rounded, lifted card that straddles a surface band; headline above, button + logo on the band (above the card in 9:16, where the card fills the lower frame).',
    bestFor: 'showing the product or its result as the proof',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'cta'], { headline: { step: 'h1', maxLines: 3 } }),
    sizes: {
      '4:5': {
        decor: [{ id: 'band', box: [0, 58, 100, 42], fill: 'surface' }],
        hero: { box: [12, 30, 76, 45], radius: 2.4, shadow: true },
        regions: [
          { id: 'head', box: [7.5, 6, 85, 21], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'sign', box: [7.5, 81, 85, 11], slots: ['cta', 'logo'], row: true, valign: 'center', on: 'surface' }
        ]
      },
      '9:16': {
        decor: [{ id: 'band', box: [0, 58, 100, 42], fill: 'surface' }],
        hero: { box: [7.5, 37, 85, 52], radius: 2.4, shadow: true },
        regions: [
          { id: 'head', box: [7.5, 10.5, 85, 16], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'sign', box: [7.5, 28, 85, 6.5], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        decor: [{ id: 'band', box: [0, 57, 100, 43], fill: 'surface' }],
        hero: { box: [16, 27, 68, 46], radius: 2.4, shadow: true },
        regions: [
          { id: 'head', box: [7.5, 6, 85, 18], slots: ['eyebrow', 'headline'], valign: 'bottom' },
          { id: 'sign', box: [7.5, 80, 85, 12], slots: ['cta', 'logo'], row: true, valign: 'center', on: 'surface' }
        ]
      }
    }
  },
  {
    id: 'audience-callout',
    name: 'Audience call-out',
    family: 'callout',
    source: 'Headline Statement + Callout treatment',
    summary: 'The audience is named in an accent chip, the promise follows big, button + logo sit right under it, and a fresh picture fills the bottom of the frame.',
    bestFor: 'speaking to one named audience ("SF startups", "first-time founders")',
    ground: 'ground',
    slots: pick(['eyebrow', 'headline', 'subhead', 'cta'], {
      eyebrow: { pill: 'accent', step: 'body', weight: 700, maxLines: 2, optional: false, color: 'ink', lineHeight: 1.1, hint: 'the audience, 2-5 words ("SF startups, this one\'s for you")' },
      headline: { step: 'h1', maxLines: 3 }
    }),
    sizes: {
      '4:5': {
        hero: { box: [0, 61, 100, 39] },
        regions: [
          { id: 'who', box: [7.5, 7, 85, 7], slots: ['eyebrow'], valign: 'top' },
          { id: 'main', box: [7.5, 17, 85, 30], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 49, 85, 9], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        hero: { box: [0, 56, 100, 44] },
        regions: [
          { id: 'who', box: [7.5, 11, 85, 5], slots: ['eyebrow'], valign: 'top' },
          { id: 'main', box: [7.5, 18, 85, 26], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 46, 85, 7], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        hero: { box: [55, 0, 45, 100] },
        regions: [
          { id: 'who', box: [7.5, 7, 43, 12], slots: ['eyebrow'], valign: 'top' },
          { id: 'main', box: [7.5, 22, 43, 47], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 72, 43, 20], slots: ['cta', 'logo'], valign: 'bottom' }
        ]
      }
    }
  },
  {
    id: 'poster-panel',
    name: 'Poster with a copy panel',
    family: 'image-led',
    source: 'Exaggerated Visual',
    summary: 'A striking full-frame picture; a solid brand panel carries all the copy across the bottom (a side panel in 1:1, a mid-frame band in 9:16 so the picture also fills the lower band). The picture never sits under text.',
    bestFor: 'one bold visual idea that stops the scroll, with plain copy',
    ground: 'ground',
    slots: pick(['offer', 'headline', 'subhead', 'cta'], { headline: { step: 'h1', maxLines: 3 }, offer: { step: 'body', pill: 'accent', weight: 700, maxLines: 1, optional: true, drop: 3, tracking: 0, lineHeight: 1.1, role: 'badge', hint: 'optional short offer chip on the picture, ≤ 5 words' } }),
    sizes: {
      '4:5': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [{ id: 'panel', box: [0, 57, 100, 43], fill: 'ground', over: true }],
        regions: [
          { id: 'chip', box: [7.5, 6, 70, 7], slots: ['offer'], valign: 'top' },
          { id: 'copy', box: [7.5, 61, 85, 21], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 84, 85, 9], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '9:16': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [{ id: 'panel', box: [0, 43, 100, 35], fill: 'ground', over: true }],
        regions: [
          { id: 'chip', box: [7.5, 11, 70, 5], slots: ['offer'], valign: 'top' },
          { id: 'copy', box: [7.5, 46.5, 85, 19], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 67.5, 85, 7.5], slots: ['cta', 'logo'], row: true, valign: 'center' }
        ]
      },
      '1:1': {
        hero: { box: [0, 0, 100, 100], full: true },
        decor: [{ id: 'panel', box: [0, 0, 47, 100], fill: 'ground', over: true }],
        regions: [
          { id: 'chip', box: [52, 7, 40, 7], slots: ['offer'], valign: 'top' },
          { id: 'copy', box: [7.5, 8, 33, 58], slots: ['headline', 'subhead'], valign: 'top' },
          { id: 'sign', box: [7.5, 72, 33, 20], slots: ['cta', 'logo'], valign: 'bottom' }
        ]
      }
    }
  }
]

export function archetypeById(id: string): Archetype | undefined {
  return ARCHETYPES.find((a) => a.id === id)
}

/** One line per archetype for the design planner's system prompt. */
export function archetypeCatalogue(exclude: readonly string[] = []): string {
  return ARCHETYPES.filter((a) => !exclude.includes(a.id))
    .map((a) => {
      const slots = Object.entries(a.slots)
        .map(([id, s]) => `${id}${s!.optional ? '?' : ''} (${s!.hint})`)
        .join('; ')
      return `- ${a.id} [family: ${a.family}] "${a.name}": ${a.summary} Best for: ${a.bestFor}. Copy slots: ${slots}. Always: logo${a.sizes['4:5'].hero ? ', a picture (plate)' : ''}.`
    })
    .join('\n')
}

// ---------------------------------------------------------------------------
// LOOK + brand

export interface ArchetypeLook {
  ground: string
  ink: string
  accent: string
  surface: string
  displayWeight: number
  bodyWeight: number
  /** Modular type-scale ratio (1.2 - 1.7). */
  scaleRatio: number
  ctaShape: 'pill' | 'rounded' | 'square'
  /**
   * The CTA button's fill (a brand hex). Default: the accent — unless the accent is already used on this frame (an
   * accent panel, an accent chip): the accent goes on ONE element per frame, so the CTA then takes the ink / deep primary.
   */
  ctaFill?: string
}

export interface ArchetypeBrand {
  colors: { primary: string; secondary: string; accent: string; background: string; text: string; primary_deep?: string; primary_light?: string }
  fonts: { heading: string; body: string }
}

/** Every colour a design may use: the brand's tokens plus white (a brand's own neutral). */
export function brandPalette(b: ArchetypeBrand): string[] {
  const c = b.colors
  return [...new Set([c.primary, c.secondary, c.accent, c.background, c.text, c.primary_deep, c.primary_light, '#FFFFFF'].filter((x): x is string => !!x).map((x) => x.slice(0, 7).toUpperCase()))]
}

// Colour maths (WCAG), local so the module stays dependency-free.
function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const f = h.length === 3 ? h.split('').map((x) => x + x).join('') : h.slice(0, 6)
  return [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16)) as [number, number, number]
}
export function relLuminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export function contrast(a: string, b: string): number {
  const x = relLuminance(a)
  const y = relLuminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

function resolveRole(role: ColorRole, look: ArchetypeLook, b: ArchetypeBrand): string {
  const c = b.colors
  const v = {
    ground: look.ground, surface: look.surface, accent: look.accent, ink: look.ink,
    primary: c.primary, deep: c.primary_deep ?? c.primary, light: c.primary_light ?? c.primary, secondary: c.secondary, white: '#FFFFFF'
  }[role]
  return v.slice(0, 7).toUpperCase()
}

/** The first preferred brand colour that reads on `bg` at `min`:1, else the palette colour with the most contrast. */
export function readableOn(bg: string, prefer: string[], b: ArchetypeBrand, min = 4.5): string {
  const pool = [...prefer.map((x) => x.slice(0, 7).toUpperCase()), ...brandPalette(b)]
  return pool.find((x) => contrast(x, bg) >= min) ?? [...pool].sort((p, q) => contrast(q, bg) - contrast(p, bg))[0]!
}

// ---------------------------------------------------------------------------
// Type scale + measure

const BASE_BODY: Record<AdSize, number> = { '4:5': 3.2, '9:16': 3.5, '1:1': 3.1 }
const STEP_EXP: Record<TypeStep, number> = { small: -0.6, body: 0, cta: 0.2, h2: 1, h1: 2, display: 3, mega: 3.7 }
/** Minimum size per step, cqmin (2.6 = 28 px at 1080, the phone floor). */
export const STEP_MIN: Record<TypeStep, number> = { small: 2.6, body: 2.8, cta: 3.0, h2: 3.6, h1: 4.6, display: 5.8, mega: 7.5 }
const STEP_MAX: Record<TypeStep, number> = { small: 3.2, body: 4.2, cta: 4.6, h2: 7.5, h1: 11, display: 15, mega: 22 }
/**
 * Height of a line's glyph box (ascent + descent) in em, with headroom over common grotesques (~1.21-1.25). Tight
 * display leading (0.95-1.1) makes the first line's glyph box stick out above a box that starts at the line box, and
 * the shared overflow rule (text-overflow.ts: the text's range rect vs its box) flags that. So text set tighter than
 * this gets half the difference as padding above and below, inside its box (`leadPad`).
 */
export const CONTENT_EM = 1.3
/** Padding (px) above and below text at `fs` px with line height `lh` so its glyph box stays inside its own box. */
export const leadPad = (fs: number, lh: number): number => Math.max(0, ((CONTENT_EM - lh) / 2) * fs)

export function stepSize(step: TypeStep, ratio: number, size: AdSize): number {
  const r = Math.min(1.7, Math.max(1.2, ratio || 1.5))
  const v = BASE_BODY[size] * r ** STEP_EXP[step]
  return r3(Math.min(STEP_MAX[step], Math.max(STEP_MIN[step], v)))
}

/** Rough rendered width in px of one line at `fs` px (grotesque proportions; weight + tracking aware). */
export function measureText(text: string, fs: number, weight = 400, tracking = 0): number {
  let w = 0
  for (const ch of text) {
    w += /\p{Extended_Pictographic}/u.test(ch) ? 1.1
      : /[MW@%]/.test(ch) ? 0.86
      : /[A-Z#&mw]/.test(ch) ? 0.66
      : /[0-9$€£]/.test(ch) ? 0.58
      : /[ il.,'!|:;]/.test(ch) ? 0.27
      : /[frtj()\-]/.test(ch) ? 0.36
      : 0.52
    w += tracking
  }
  return w * fs * (1 + Math.max(0, weight - 400) / 2000)
}

/** Lines `text` wraps to in `width` px (greedy by words, explicit breaks kept); `fits` false when a word is wider. */
export function wrapText(text: string, fs: number, width: number, weight = 400, tracking = 0): { lines: number; fits: boolean } {
  let lines = 0
  let fits = true
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean)
    lines += 1
    let cur = ''
    for (const w of words) {
      if (measureText(w, fs, weight, tracking) > width) fits = false
      const next = cur ? `${cur} ${w}` : w
      if (cur && measureText(next, fs, weight, tracking) > width) {
        lines += 1
        cur = w
      } else cur = next
    }
  }
  return { lines, fits }
}

const r3 = (n: number) => Math.round(n * 1000) / 1000
const clean = (t?: string) => (t ?? '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim()

// ---------------------------------------------------------------------------
// Layout engine

export interface LogoInput {
  /** Asset id of the logo for light grounds. */
  primary?: { id: string; aspect: number }
  /** Asset id of the logo for dark grounds. */
  inverse?: { id: string; aspect: number }
}

export interface LayoutInput {
  archetype: Archetype
  look: ArchetypeLook
  copy: Partial<Record<SlotId, string>>
  brand: ArchetypeBrand
  size: AdSize
  logo?: LogoInput
  /** The picture for this size (asset id); without it the hero slot stays empty (ground shows). */
  hero?: string
  /** Layer id for this size's hero (default "hero"). */
  heroLayerId?: string
  /** The master's logo tone: a size whose logo needs the other tone gets its own layer ("logo-alt"). */
  masterLogoTone?: 'primary' | 'inverse'
}

export interface SizeLayout {
  size: AdSize
  layers: DesignLayerInput[]
  /** Optional slots left out because the region was full. */
  dropped: SlotId[]
  warnings: string[]
  logoTone?: 'primary' | 'inverse'
}

interface Item {
  slot: SlotId | 'logo'
  spec?: TextSlot
  text?: string
  fs: number
  min: number
  w: number
  h: number
  lines: number
  weight: number
  tracking: number
  lh: number
  pad?: [number, number]
  /** Leading padding above (and below) plain text, px (see `leadPad`). */
  lead?: number
  tone?: 'primary' | 'inverse'
}

const LOGO_H: Record<AdSize, number> = { '4:5': 4.6, '9:16': 4.8, '1:1': 4.4 }

/**
 * One size of an archetype: design layers (boxes in % of that size's frame; type in cqmin). Deterministic.
 */
export function layoutFromArchetype(o: LayoutInput): SizeLayout {
  const { archetype: A, look, brand, size } = o
  const frame = SIZE_FRAMES[size]
  const W = frame.width
  const H = frame.height
  const U = Math.min(W, H) / 100 // px per cqmin
  const L = A.sizes[size]
  const layers: DesignLayerInput[] = []
  const warnings: string[] = []
  const dropped: SlotId[] = []
  const col = (r: ColorRole) => resolveRole(r, look, brand)
  const ground = col(A.ground)
  const pctBox = (x: number, y: number, w: number, h: number): DesignBox => ({ x: r3((x / W) * 100), y: r3((y / H) * 100), w: r3(Math.max(0.1, (w / W) * 100)), h: r3(Math.max(0.1, (h / H) * 100)) })
  const fromB = (b: B): DesignBox => ({ x: b[0], y: b[1], w: b[2], h: b[3] })
  const family = { display: brand.fonts.heading, body: brand.fonts.body }
  const roundRadius = (hCq: number) => (look.ctaShape === 'pill' ? r3(hCq / 2 + 0.5) : look.ctaShape === 'rounded' ? r3(Math.min(1.6, hCq * 0.22)) : 0.3)
  let order = 0
  const motion = (at: number, preset: 'fade' | 'rise' | 'wipe' | 'pop' = 'rise') => ({ start: 0, end: 6, enter: { preset, at: r3(Math.min(at, 2.4)), dur: 0.6, ease: 'out' as const } })

  // 1. Decor under the picture, the picture, decor over it.
  const decor = (d: Decor, z: number) =>
    layers.push({
      id: d.id, role: 'shape', kind: 'shape', z, box: fromB(d.box), rotation: d.rotation ?? 0,
      style: { background: col(d.fill), borderRadius: d.radius ?? 0, ...(d.shadow ? { boxShadow: '0 18px 48px rgba(0, 0, 0, 0.22)' } : {}) },
      motion: motion(0.05 * order++, 'fade')
    })
  ;(L.decor ?? []).filter((d) => !d.over).forEach((d, i) => decor(d, 1 + i))
  if (L.hero && o.hero) {
    layers.push({
      id: o.heroLayerId ?? 'hero', role: L.hero.full ? 'plate' : 'image', kind: 'image', z: 10, box: fromB(L.hero.box), src: { revisionId: o.hero }, fit: 'cover',
      style: { borderRadius: L.hero.radius ?? 0, ...(L.hero.shadow ? { boxShadow: '0 24px 60px rgba(0, 0, 0, 0.28)' } : {}) },
      motion: motion(0, 'fade')
    })
  }
  ;(L.decor ?? []).filter((d) => d.over).forEach((d, i) => decor(d, 11 + i))

  // One accent per frame (ad-design.md §3): the first claim wins — an accent panel / rule, an accent chip, the CTA
  // (unless the plan gave it another fill), accent-coloured text, the list markers. Every other element that asked for
  // the accent falls back: the CTA to the ink / deep primary, chips to the surface, text and markers to the ink.
  const accent = look.accent.slice(0, 7).toUpperCase()
  const placed = (Object.keys(A.slots) as SlotId[]).filter((id) => !!clean(o.copy[id]) && L.regions.some((r) => r.slots.includes(id)))
  const ctaWantsAccent = !look.ctaFill || look.ctaFill.slice(0, 7).toUpperCase() === accent
  const accentDecor = (L.decor ?? []).find((d) => d.fill === 'accent' || col(d.fill) === accent)
  const accentOwner: string | undefined = accentDecor
    ? `decor:${accentDecor.id}`
    : placed.find((id) => id !== 'cta' && A.slots[id]!.pill && col(A.slots[id]!.pill!) === accent) ??
      (ctaWantsAccent && placed.includes('cta') ? 'cta' : undefined) ??
      placed.find((id) => A.slots[id]!.color === 'accent') ??
      (placed.some((id) => A.slots[id]!.bullet) ? 'bullets' : undefined)
  /** A button / chip fill that isn't the accent, reads against `on` and carries a readable ink. */
  const nonAccentFill = (on: string, prefer: (string | undefined)[]) => {
    const pool = [...prefer, look.ink, col('deep'), brand.colors.primary, brand.colors.text, '#FFFFFF', ...brandPalette(brand)]
      .filter((x): x is string => !!x)
      .map((x) => x.slice(0, 7).toUpperCase())
      .filter((x) => x !== accent)
    const ok = (x: string) => contrast(x, on) >= 1.5 && contrast(readableOn(x, [look.ground, look.ink, '#FFFFFF', brand.colors.text], brand, 4.5), x) >= 4.5
    return pool.find(ok) ?? pool[0] ?? look.ink
  }

  // 2. Regions.
  let z = 20
  let logoTone: 'primary' | 'inverse' | undefined
  for (const region of L.regions) {
    const on = col(region.on ?? A.ground)
    const rx = (region.box[0] / 100) * W
    const ry = (region.box[1] / 100) * H
    const rw = (region.box[2] / 100) * W
    const rh = (region.box[3] / 100) * H
    const items: Item[] = []
    for (const slot of region.slots) {
      if (slot === 'logo') {
        const darkOn = relLuminance(on) < 0.3
        const tone = darkOn && o.logo?.inverse ? 'inverse' : o.logo?.primary ? 'primary' : o.logo?.inverse ? 'inverse' : undefined
        const logo = tone ? o.logo![tone]! : undefined
        if (!logo) continue
        let h = LOGO_H[size] * U
        let w = h * logo.aspect
        const cap = (region.row ? 0.36 : 0.6) * rw
        if (w > cap) {
          h *= cap / w
          w = cap
        }
        items.push({ slot, fs: 0, min: 0, w, h, lines: 1, weight: 0, tracking: 0, lh: 1, tone })
        continue
      }
      const spec = A.slots[slot]
      const text = clean(o.copy[slot])
      if (!spec || !text) {
        if (spec && !spec.optional) warnings.push(`${size}: no copy for the required "${slot}" slot`)
        continue
      }
      const weight = spec.weight ?? (spec.font === 'display' ? look.displayWeight : look.bodyWeight)
      const tracking = spec.tracking ?? 0
      const lh = spec.lineHeight ?? 1.15
      const target = stepSize(spec.step, look.scaleRatio, size)
      items.push({ slot, spec, text, fs: target * U, min: STEP_MIN[spec.step] * U, w: 0, h: 0, lines: 1, weight, tracking, lh, ...(spec.pill ? { pad: [0.62, 1.2] as [number, number] } : {}) })
    }
    const indent = (it: Item) => (it.spec?.bullet ? it.fs * 1.25 : 0)
    const measure = (it: Item) => {
      if (it.slot === 'logo') return
      const avail = (region.row ? rw * 0.62 : rw) - indent(it) - (it.pad ? it.pad[1] * it.fs * 2 : 0)
      const wr = wrapText(it.text!, it.fs, avail * 0.97, it.weight, it.tracking)
      it.lines = wr.lines
      const longest = Math.max(...it.text!.split('\n').map((ln) => measureText(ln, it.fs, it.weight, it.tracking)))
      const textW = Math.min(avail, longest * 1.04)
      it.w = it.pad ? textW + it.pad[1] * it.fs * 2 : region.row ? textW : rw
      // Plain text: tight leading gets padding so the glyph box stays inside the box (the shared overflow rule).
      it.lead = it.pad ? 0 : leadPad(it.fs, it.lh)
      it.h = it.lines * it.fs * it.lh + (it.pad ? it.pad[0] * it.fs * 2 : Math.max(it.fs * 0.12, 2 * it.lead))
      return wr.fits
    }
    // a. each text item: the largest size ≤ its step that keeps every word whole and within its line budget.
    for (const it of items) {
      if (it.slot === 'logo') continue
      for (;;) {
        const fits = measure(it)
        if ((fits && it.lines <= it.spec!.maxLines) || it.fs <= it.min + 0.01) break
        it.fs = Math.max(it.min, it.fs * 0.95)
      }
    }
    const gapAfter = (a: Item, b: Item) => {
      if (a.slot === 'logo' || b.slot === 'logo') return 2.2 * U
      if (a.spec!.step === 'small' || a.slot === 'eyebrow') return Math.max(1.2 * U, a.fs * 0.9)
      return Math.min(5 * U, Math.max(1.8 * U, 0.42 * Math.max(a.fs, b.fs)))
    }
    const total = () =>
      region.row
        ? Math.max(0, ...items.map((i) => i.h))
        : items.reduce((s, it, i) => s + it.h + (i ? gapAfter(items[i - 1]!, it) : 0), 0)
    // b. too tall for the region: shrink the biggest shrinkable text a step at a time, then drop optional slots.
    let guard = 0
    while (total() > rh + 0.5 && guard++ < 200) {
      const shrink = items.filter((i) => i.slot !== 'logo' && i.fs > i.min + 0.01).sort((a, b) => b.fs - a.fs)[0]
      if (shrink) {
        shrink.fs = Math.max(shrink.min, shrink.fs * 0.95)
        measure(shrink)
        continue
      }
      const drop = items.filter((i) => i.spec?.optional).sort((a, b) => (b.spec!.drop ?? 1) - (a.spec!.drop ?? 1))[0]
      if (!drop) {
        warnings.push(`${size}: the ${region.id} copy is taller than its region at the minimum type sizes; cut words`)
        break
      }
      dropped.push(drop.slot as SlotId)
      items.splice(items.indexOf(drop), 1)
    }
    for (const it of items) if (it.slot !== 'logo' && it.lines > it.spec!.maxLines) warnings.push(`${size}: ${it.slot} runs to ${it.lines} lines (max ${it.spec!.maxLines}); cut words`)

    // c. place.
    const t = total()
    let y = region.valign === 'bottom' ? ry + rh - t : region.valign === 'center' ? ry + (rh - t) / 2 : ry
    const xFor = (it: Item, i: number) => {
      if (region.row) return i === 0 ? rx : i === items.length - 1 ? rx + rw - it.w : rx + (rw - it.w) / 2
      if (region.align === 'center') return rx + (rw - it.w) / 2
      if (region.align === 'right') return rx + rw - it.w
      return rx
    }
    items.forEach((it, i) => {
      if (!region.row && i) y += gapAfter(items[i - 1]!, it)
      const iy = region.row ? ry + (region.valign === 'top' ? 0 : region.valign === 'bottom' ? rh - it.h : (rh - it.h) / 2) : y
      const ix = xFor(it, i)
      const at = 0.25 + 0.12 * order++
      if (it.slot === 'logo') {
        const tone = it.tone!
        logoTone ??= tone
        const id = o.masterLogoTone && tone !== o.masterLogoTone ? 'logo-alt' : 'logo'
        layers.push({ id, role: 'logo', kind: 'image', z: 30, box: pctBox(ix, iy, it.w, it.h), src: { revisionId: o.logo![tone]!.id }, fit: 'contain', style: { objectPosition: region.row ? 'right center' : 'left center' }, motion: motion(at, 'fade') })
      } else {
        const s = it.spec!
        const fs = r3(it.fs / U)
        const base = {
          fontFamily: family[s.font], fontWeight: it.weight, fontSize: fs, lineHeight: it.lh, letterSpacing: it.tracking,
          textAlign: (region.align ?? 'left') as 'left' | 'center' | 'right', verticalAlign: 'top' as const
        }
        if (s.pill) {
          const isCta = s.role === 'cta'
          let fill = isCta ? (ctaWantsAccent ? accent : look.ctaFill!.slice(0, 7).toUpperCase()) : col(s.pill)
          if (fill === accent && accentOwner !== (isCta ? 'cta' : it.slot)) fill = nonAccentFill(on, isCta ? [look.ctaFill] : [look.surface])
          if (contrast(fill, on) < 1.5) fill = fill === accent ? readableOn(on, [brand.colors.primary, look.ink], brand, 1.5) : nonAccentFill(on, [])
          const ink = readableOn(fill, [look.ground, look.ink, '#FFFFFF', brand.colors.text], brand, 4.5)
          const hCq = it.h / U
          layers.push({
            id: s.role === 'cta' ? 'cta' : it.slot, role: s.role, kind: 'text', z: z++, box: pctBox(ix, iy, it.w, it.h), text: it.text!,
            style: { ...base, textAlign: 'center', verticalAlign: 'middle', color: ink, background: fill, padding: [r3(it.pad![0] * fs), r3(it.pad![1] * fs)], borderRadius: roundRadius(hCq) },
            motion: motion(at, s.role === 'cta' ? 'pop' : 'rise')
          })
        } else {
          const large = it.fs >= 4.2 * U && it.weight >= 600
          const min = large ? 3 : 4.5
          const color = s.color === 'accent' && accentOwner === it.slot && contrast(accent, on) >= min ? accent : readableOn(on, [look.ink, '#FFFFFF', brand.colors.text], brand, min)
          const ind = indent(it)
          const lead = it.lead ?? 0
          if (s.bullet) {
            const d = it.fs * 0.42
            const markColor = accentOwner === 'bullets' && contrast(accent, on) >= 1.6 ? accent : color
            layers.push({ id: `${it.slot}-mark`, role: 'shape', kind: 'shape', z: z++, box: pctBox(ix, iy + lead + (it.fs * it.lh - d) / 2, d, d), style: { background: markColor, borderRadius: r3(d / U / 5) }, motion: motion(at, 'pop') })
          }
          const extra = it.h - it.lines * it.fs * it.lh
          const padding = lead > 0 ? { padding: [r3(lead / U), 0, r3(Math.max(0, extra - lead) / U), 0] as [number, number, number, number] } : {}
          layers.push({ id: it.slot, role: s.role, kind: 'text', z: z++, box: pctBox(ix + ind, iy, it.w - ind, it.h), text: it.text!, style: { ...base, color, ...padding }, motion: motion(at, 'rise') })
        }
      }
      if (!region.row) y += it.h
    })
  }
  return { size, layers, dropped, warnings, ...(logoTone ? { logoTone } : {}) }
}

// ---------------------------------------------------------------------------
// All sizes → one design

export interface BuildInput {
  archetype: Archetype
  look: ArchetypeLook
  copy: Partial<Record<SlotId, string>>
  brand: ArchetypeBrand
  logo?: LogoInput
  /** Picture per size (asset id). Sizes sharing one asset share one layer. */
  heroes?: Partial<Record<AdSize, string>>
  /** Font declarations for the design (the brand's heading / body faces). */
  fonts: DesignFont[]
  mechanism?: string
  seed?: number
  duration?: number
}

export interface BuildResult {
  design: CampaignDesign
  sizes: Record<AdSize, SizeLayout>
  warnings: string[]
}

const slugOf = (s: AdSize) => s.replace(':', 'x')

/**
 * The archetype laid out at 4:5 (the master / base layout) plus full per-size overrides for 9:16 and 1:1. Layers a
 * size doesn't use are hidden in that size; layers only another size uses are hidden in the base.
 */
export function buildArchetypeDesign(o: BuildInput): BuildResult {
  const heroId = (s: AdSize) => {
    const src = o.heroes?.[s]
    if (!src) return undefined
    return src === o.heroes?.[MASTER_SIZE] ? 'hero' : `hero-${slugOf(s)}`
  }
  const master = layoutFromArchetype({ ...o, size: MASTER_SIZE, hero: o.heroes?.[MASTER_SIZE], heroLayerId: 'hero' })
  const per: Record<AdSize, SizeLayout> = { '4:5': master } as Record<AdSize, SizeLayout>
  for (const s of AD_SIZES) {
    if (s === MASTER_SIZE) continue
    per[s] = layoutFromArchetype({ ...o, size: s, hero: o.heroes?.[s], heroLayerId: heroId(s), masterLogoTone: master.logoTone })
  }
  const base = new Map<string, DesignLayerInput>()
  for (const l of master.layers) base.set(l.id, l)
  for (const s of AD_SIZES) for (const l of per[s].layers) if (!base.has(l.id)) base.set(l.id, { ...l, visible: false })
  const sizes: NonNullable<CampaignDesign['sizes']> = {}
  for (const s of AD_SIZES) {
    if (s === MASTER_SIZE) continue
    const own = new Map(per[s].layers.map((l) => [l.id, l]))
    const layers: Record<string, VariantLayerOverride> = {}
    for (const id of base.keys()) {
      const l = own.get(id)
      layers[id] = l ? { box: l.box, rotation: l.rotation ?? 0, visible: true, style: { ...(l.style ?? {}) } } : { visible: false }
    }
    sizes[s] = { layers }
  }
  const frame = SIZE_FRAMES[MASTER_SIZE]
  const design = campaignDesignSchema.parse({
    format: 'campaign-design-v1',
    mechanism: (o.mechanism ?? `archetype: ${o.archetype.name}`).slice(0, 200),
    seed: o.seed ?? 1,
    duration: o.duration ?? 6,
    background: { color: resolveRole(o.archetype.ground, o.look, o.brand) },
    base: { width: frame.width, height: frame.height },
    fonts: o.fonts,
    layers: [...base.values()],
    sizes
  })
  const warnings = [...new Set(AD_SIZES.flatMap((s) => per[s].warnings))]
  return { design, sizes: per, warnings }
}

/** Pixel aspect (w / h) of an archetype's picture box in a size, or undefined when it has none. */
export function heroAspect(a: Archetype, size: AdSize): number | undefined {
  const h = a.sizes[size].hero
  if (!h) return undefined
  const f = SIZE_FRAMES[size]
  return (h.box[2] * f.width) / (h.box[3] * f.height)
}

/**
 * Where copy will sit over the picture of a size, in % of the picture itself (for the plate brief: keep these calm).
 * Text regions and panels drawn over the picture count.
 */
export function heroCopyZones(a: Archetype, size: AdSize): DesignBox[] {
  const L = a.sizes[size]
  if (!L.hero) return []
  const [hx, hy, hw, hh] = L.hero.box
  const zones: DesignBox[] = []
  const add = (b: B) => {
    const x0 = Math.max(hx, b[0]), y0 = Math.max(hy, b[1])
    const x1 = Math.min(hx + hw, b[0] + b[2]), y1 = Math.min(hy + hh, b[1] + b[3])
    if (x1 - x0 < 1 || y1 - y0 < 1) return
    zones.push({ x: r3(((x0 - hx) / hw) * 100), y: r3(((y0 - hy) / hh) * 100), w: r3(((x1 - x0) / hw) * 100), h: r3(((y1 - y0) / hh) * 100) })
  }
  for (const r of L.regions) add(r.box)
  for (const d of L.decor ?? []) if (d.over) add(d.box)
  return zones.slice(0, 8)
}

// ---------------------------------------------------------------------------
// Trace metric

/**
 * How much two layouts put their words in the same places: Jaccard overlap of the text layers' occupancy on a
 * 24 × 24 grid of the frame (boxes in % of their own frames, so different aspect ratios compare by position).
 * 1 = the same text arrangement; a redesign sits well under 0.5.
 */
export function textLayoutOverlap(a: readonly { kind: string; visible?: boolean; box: DesignBox }[], b: readonly { kind: string; visible?: boolean; box: DesignBox }[], grid = 24): number {
  const cells = (ls: readonly { kind: string; visible?: boolean; box: DesignBox }[]) => {
    const out = new Set<number>()
    for (const l of ls) {
      if (l.kind !== 'text' || l.visible === false) continue
      const x0 = Math.max(0, Math.floor((l.box.x / 100) * grid)), x1 = Math.min(grid - 1, Math.floor(((l.box.x + l.box.w) / 100) * grid - 1e-6))
      const y0 = Math.max(0, Math.floor((l.box.y / 100) * grid)), y1 = Math.min(grid - 1, Math.floor(((l.box.y + l.box.h) / 100) * grid - 1e-6))
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.add(y * grid + x)
    }
    return out
  }
  const A = cells(a)
  const Bc = cells(b)
  if (!A.size || !Bc.size) return 0
  let inter = 0
  for (const c of A) if (Bc.has(c)) inter++
  return inter / (A.size + Bc.size - inter)
}

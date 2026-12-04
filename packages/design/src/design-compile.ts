/**
 * campaign-design-v1 → HyperFrames composition HTML (one standalone
 * `index.html`). Pure: no Node imports, no model-produced code. The design is
 * re-validated here (this is the security boundary); the output contains only
 * escaped text, whitelisted CSS values, enum-mapped strings and numbers.
 *
 * DOM per visible layer (bottom → top by z, then array order):
 *
 *   <div id="L-{id}" class="clip L" data-layer-id data-start data-duration>  position / z / blend
 *     <div id="M-{id}" class="M">          enter / exit / keyframe tweens (GSAP)
 *       <div id="P-{id}" class="P">        loop tweens (GSAP)
 *         <div class="B" style="transform:rotate();opacity">   static base (never tweened)
 *           <div|img id="C-{id}" class="C">  content + style
 *
 * Video layers are the exception required by the HyperFrames lint
 * (`video_nested_in_timed_element`): the `L-` wrapper is untimed and the
 * timing sits on `<video id="C-{id}" data-start data-duration muted playsinline>`.
 * Audio: `<audio id="A-{id}" data-audio-id …>` children of the root, volume
 * fades as timeline tweens on `volume`.
 *
 * Static mode: every layer spans the whole (1 s) root, no audio, an empty
 * paused timeline — the settled base state. Video mode: one paused timeline at
 * `window.__timelines[compositionId]`.
 *
 * ---------------------------------------------------------------------------
 * HyperFrames runtime parent protocol (verified in hyperframes@0.8.47
 * dist/hyperframe.runtime.iife.js). The runtime boots on DOMContentLoaded,
 * creates `window.__timelines` before inline scripts, and listens for window
 * `message` events whose `event.source` is `window.parent` (or itself).
 *
 * Parent → frame (`iframe.contentWindow.postMessage(msg, '*')`):
 *   { source: 'hf-parent', type: 'control', action, ...args }
 *   action 'play' | 'pause' | 'stop-media' | 'tick'
 *          'seek'            { timeSeconds } | { frame, fps?: {numerator, denominator} }
 *                            optional seekMode (default 'commit')
 *          'set-muted'       { muted: boolean }
 *          'set-volume'      { volume: 0..1 }
 *          'set-playback-rate' { playbackRate }
 *          'set-root-duration' { durationSeconds }
 *          'set-media-output-muted' { muted } · 'enable-pick-mode' · 'disable-pick-mode'
 *          'flash-elements'  { selectors: string[], duration?: ms }
 *          'set-runtime-data' { channel, payload, requestId } · 'clear-runtime-data' { channel, requestId }
 *   Optional `protocolVersion: 1` (+ `capabilities: string[]`, `fps`); omit it
 *   for "legacy" handling; a wrong version is rejected with a diagnostic.
 *
 * Frame → parent (`window.parent.postMessage(msg, '*')`); EVERY message is
 * spread with { protocolVersion: 1, capabilities: ['seconds-time',
 * 'rational-fps', 'seek-keep-playing', 'composition-manifest-v1',
 * 'runtime-data'], fps: { numerator, denominator } }:
 *   { source: 'hf-preview', type: 'ready' }                       listener installed
 *   { source: 'hf-preview', type: 'state', frame, isPlaying, muted, playbackRate }
 *   { source: 'hf-preview', type: 'timeline', compositionContractVersion: 1,
 *     durationSeconds, durationInFrames, clips: [...], scenes: [...],
 *     compositionWidth, compositionHeight }
 *   { source: 'hf-preview', type: 'stage-size', width, height }
 *   { source: 'hf-preview', type: 'diagnostic', code, details }
 *   { source: 'hf-preview', type: 'media-autoplay-blocked' }
 *   also: 'analytics', 'element-hovered', 'element-picked', 'element-picked-many',
 *   'element-pick-candidates', 'pick-mode-cancelled', 'runtime-data-applied',
 *   'runtime-data-error'.
 * In-frame globals: window.__timelines, window.__player, window.__hyperframes
 * ({ getVariables, fitTextFontSize, ... }), window.__renderReady.
 * ---------------------------------------------------------------------------
 *
 * Pure module: no Node imports.
 */
import {
  campaignDesignSchema,
  resolveVariant,
  GENERIC_FONT_FAMILIES,
  isSplitPreset,
  type CampaignDesign,
  type DesignBox,
  type DesignEase,
  type DesignFamily,
  type DesignLayer,
  type DesignStyle
} from './design'

export interface CompileDesignOptions {
  /** preview: inline runtime/gsap/bridge; render: relative gsap.min.js, no runtime (the CLI injects it). */
  target: 'preview' | 'render'
  mode: 'static' | 'video'
  /** Flatten this family's variant first (see `resolveVariant`). */
  family?: DesignFamily
  placementId?: string
  /** Root data-composition-id + timeline key. Default 'main'. */
  compositionId?: string
  /** Ripple asset id → URL. Render target: return relative `assets/<file>`. */
  mediaUrl: (revisionId: string) => string
  fontUrl: (revisionId: string) => string
  /** Whether a clip revision has an audio stream (footage sound is emitted only for those). */
  hasAudio?: (revisionId: string) => boolean
  runtimeJs?: string
  gsapJs?: string
  bridgeJs?: string
  runtimeUrl?: string
  gsapUrl?: string
}

/** Root length of a static composition (seconds). */
export const STATIC_DURATION = 1

/** Footage / gameplay clips play their own sound at this level by default … */
export const CLIP_SOUND_DEFAULT = 0.5
/** … and at this share of it while the voiceover speaks (0.5 → 0.25). */
export const CLIP_SOUND_DUCK = 0.5

export interface ClipSoundSegment {
  layerId: string
  revisionId: string
  /** Composition seconds. */
  start: number
  duration: number
  /** Seconds into the clip (the video plays from 0 at its layer start). */
  mediaStart: number
  volume: number
}

/** Layers whose own clip audio plays: visible footage / plate VIDEO layers (character and overlay clips stay silent). */
export function hasClipSound(layer: DesignLayer): boolean {
  return layer.kind === 'video' && (layer.role === 'footage' || layer.role === 'plate') && layer.visible && !!layer.src?.revisionId && !layer.src.pending && layer.sound?.muted !== true
}

/**
 * Voiceover windows in composition seconds: each VO track from its start for
 * its known `duration`, else until the last caption ends, else the end.
 */
export function voWindows(design: CampaignDesign, duration: number): Array<[number, number]> {
  const captionEnd = Math.max(0, ...design.layers.filter((l) => l.role === 'caption' && l.visible).map((l) => l.motion?.end ?? 0))
  return design.audio
    .filter((a) => a.role === 'vo' && a.volume > 0)
    .map((a): [number, number] => {
      const s = Math.min(a.start, duration)
      const e = a.duration !== undefined ? s + a.duration : captionEnd > s ? captionEnd + 0.2 : duration
      return [s, Math.min(duration, e)]
    })
    .filter(([s, e]) => e > s)
}

/**
 * Each sounding clip's audio as constant-volume pieces (HyperFrames plays
 * `<audio data-start data-duration data-media-start data-volume>` identically
 * in preview and in the CLI render): full level outside the VO, ducked under it.
 */
export function clipSoundSegments(design: CampaignDesign, duration: number, hasAudio: (revisionId: string) => boolean = () => true): ClipSoundSegment[] {
  const vo = voWindows(design, duration)
  const out: ClipSoundSegment[] = []
  for (const layer of design.layers) {
    if (!hasClipSound(layer) || !hasAudio(layer.src!.revisionId!)) continue
    const start = Math.min(layer.motion?.start ?? 0, duration)
    const end = Math.min(layer.motion?.end ?? duration, duration)
    if (end - start <= 0.01) continue
    const base = layer.sound?.volume ?? CLIP_SOUND_DEFAULT
    if (base <= 0) continue
    const cuts = new Set<number>([start, end])
    for (const [s, e] of vo) for (const t of [s, e]) if (t > start && t < end) cuts.add(t)
    const points = [...cuts].sort((x, y) => x - y)
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]!
      const b = points[i + 1]!
      if (b - a < 0.01) continue
      const mid = (a + b) / 2
      const ducked = vo.some(([s, e]) => mid >= s && mid < e)
      const volume = Math.round(base * (ducked ? CLIP_SOUND_DUCK : 1) * 1000) / 1000
      const prev = out[out.length - 1]
      // Merge neighbours at the same level (keeps one element per steady stretch).
      if (prev && prev.layerId === layer.id && prev.volume === volume && Math.abs(prev.start + prev.duration - a) < 1e-6) {
        prev.duration = Math.round((b - prev.start) * 1000) / 1000
        continue
      }
      out.push({ layerId: layer.id, revisionId: layer.src!.revisionId!, start: a, duration: Math.round((b - a) * 1000) / 1000, mediaStart: Math.round((a - start) * 1000) / 1000, volume })
    }
  }
  return out
}

const EASES: Record<DesignEase, string> = {
  linear: 'none',
  in: 'power2.in',
  out: 'power2.out',
  'in-out': 'power2.inOut',
  'expo-out': 'expo.out',
  'back-out': 'back.out(1.7)',
  'elastic-out': 'elastic.out(1, 0.4)',
  'circ-out': 'circ.out'
}

// ---------------------------------------------------------------------------
// Escaping

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** URL from our own callbacks, made safe inside a CSS `url("…")`. */
function cssUrl(url: string): string {
  return url.replace(/["'\\\n\r<>()]/g, (c) => encodeURIComponent(c))
}

/** Prevent an inlined script from closing its own <script> element. */
function inlineScript(js: string): string {
  return `<script>${js.replace(/<\/(script)/gi, '<\\/$1')}</script>`
}

const num = (n: number): string => String(Math.round(n * 10000) / 10000)

const isCompositionId = (id: string): boolean => /^[a-z][a-z0-9-]{0,47}$/.test(id)

// ---------------------------------------------------------------------------
// CSS

function fontStack(family: string | undefined): string {
  if (!family) return 'sans-serif'
  if ((GENERIC_FONT_FAMILIES as readonly string[]).includes(family)) return family
  return `"${family}", sans-serif`
}

function contentCss(layer: DesignLayer): string {
  const s: DesignStyle = layer.style
  const out: string[] = []
  if (layer.kind === 'text') {
    out.push(`font-family:${fontStack(s.fontFamily)}`)
    out.push('display:flex', 'flex-direction:column', 'white-space:pre-line', 'overflow-wrap:break-word', 'text-wrap:balance')
    out.push(`justify-content:${s.verticalAlign === 'top' ? 'flex-start' : s.verticalAlign === 'bottom' ? 'flex-end' : 'center'}`)
    out.push(`text-align:${s.textAlign ?? 'left'}`)
    if (s.fontWeight !== undefined) out.push(`font-weight:${s.fontWeight}`)
    if (s.fontSize !== undefined) out.push(`font-size:${num(s.fontSize)}cqmin`)
    if (s.lineHeight !== undefined) out.push(`line-height:${num(s.lineHeight)}`)
    if (s.letterSpacing !== undefined) out.push(`letter-spacing:${num(s.letterSpacing)}em`)
    if (s.textTransform !== undefined) out.push(`text-transform:${s.textTransform}`)
    if (s.color !== undefined) out.push(`color:${s.color.trim()}`)
    if (s.textShadow !== undefined) out.push(`text-shadow:${s.textShadow.trim()}`)
  }
  if (s.background !== undefined) out.push(`background:${s.background.trim()}`)
  if (s.borderRadius !== undefined) out.push(`border-radius:${num(s.borderRadius)}cqmin`, 'overflow:hidden')
  if (s.padding !== undefined) {
    const p = Array.isArray(s.padding) ? s.padding : [s.padding]
    out.push(`padding:${p.map((v) => `${num(v)}cqmin`).join(' ')}`)
  }
  if (s.boxShadow !== undefined) out.push(`box-shadow:${s.boxShadow.trim()}`)
  if (layer.kind === 'image' || layer.kind === 'video') {
    out.push(`object-fit:${layer.fit}`, `object-position:${s.objectPosition?.trim() ?? 'center'}`)
  }
  const filters = [s.blur ? `blur(${num(s.blur)}cqmin)` : '', s.brightness !== undefined && s.brightness !== 1 ? `brightness(${num(s.brightness)})` : ''].filter(Boolean)
  if (filters.length) out.push(`filter:${filters.join(' ')}`)
  return out.join(';')
}

function layerBoxCss(layer: DesignLayer, track: number): string {
  const b = layer.box
  const out = [
    `left:${num(b.x)}%`,
    `top:${num(b.y)}%`,
    `width:${num(b.w)}%`,
    `height:${num(b.h)}%`,
    `z-index:${track + 1}`
  ]
  if (layer.style.mixBlendMode && layer.style.mixBlendMode !== 'normal') out.push(`mix-blend-mode:${layer.style.mixBlendMode}`)
  return out.join(';')
}

// ---------------------------------------------------------------------------
// Timeline

interface Frame {
  width: number
  height: number
  fps: number
}

type Vars = Record<string, number | string | boolean>

class TimelineWriter {
  readonly lines: string[] = []
  private add(method: 'fromTo' | 'to' | 'set', target: string, a: Vars, b: Vars | null, at: number): void {
    const args = [JSON.stringify(target), JSON.stringify(a)]
    if (b) args.push(JSON.stringify(b))
    args.push(num(Math.max(0, at)))
    this.lines.push(`tl.${method}(${args.join(', ')});`)
  }
  fromTo(target: string, from: Vars, to: Vars, at: number): void {
    this.add('fromTo', target, from, to, at)
  }
  to(target: string, vars: Vars, at: number): void {
    this.add('to', target, vars, null, at)
  }
  set(target: string, vars: Vars, at: number): void {
    this.add('set', target, vars, null, at)
  }
}

// ---------------------------------------------------------------------------
// Per-word text (split presets)

/**
 * A text layer's words, line by line (lines = the text's own line breaks, as `white-space: pre-line` shows them).
 * Pure; shared by the compiler and the motion treatments (stagger maths).
 */
export function splitTextWords(text: string): string[][] {
  return text.split('\n').map((line) => line.split(/[ \t]+/).filter((w) => w.length > 0))
}

/** Number of stagger units of a split preset: lines for lines-up, else words. */
export function splitUnits(text: string, preset: string): number {
  const lines = splitTextWords(text).filter((l) => l.length > 0)
  return Math.max(1, preset === 'lines-up' ? lines.length : lines.reduce((n, l) => n + l.length, 0))
}

/** Seconds between units and each unit's own tween length, for a split entrance of total length `dur`. */
export function splitTiming(units: number, dur: number, stagger: number | undefined, fps: number): { stagger: number; unit: number } {
  if (units <= 1) return { stagger: 0, unit: dur }
  const s = Math.max(0, Math.min(stagger ?? (dur * 0.45) / (units - 1), (dur - 1 / fps) / (units - 1)))
  return { stagger: s, unit: Math.max(1 / fps, dur - s * (units - 1)) }
}

/**
 * Word spans for a split text layer. Masked presets (words-up / lines-up) wrap each word in an inline-block whose
 * clip-path is the mask the word rises through (clip-path never changes layout), so the settled text lays out
 * exactly like the plain text.
 */
function splitTextHtml(text: string, masked: boolean): string {
  return splitTextWords(text)
    .map((words, li) =>
      words
        .map((w) => {
          const inner = `<span class="w l${li}">${escapeHtml(w)}</span>`
          return masked ? `<span class="wm">${inner}</span>` : inner
        })
        .join(' ')
    )
    .join('\n')
}

function enterVars(layer: DesignLayer, f: Frame, anchor: DesignBox): { from: Vars; to: Vars } | null {
  const e = layer.motion?.enter
  if (!e || e.preset === 'none') return null
  const blur = Math.round(Math.min(f.width, f.height) * 0.02)
  const shown = { opacity: 1 }
  const gap = 3 // % of frame past the edge, so nothing peeks in on frame 0
  switch (e.preset) {
    case 'fly-left':
      return { from: { x: ((100 - anchor.x + gap) / 100) * f.width }, to: { x: 0 } }
    case 'fly-right':
      return { from: { x: (-(anchor.x + anchor.w + gap) / 100) * f.width }, to: { x: 0 } }
    case 'fly-up':
      return { from: { y: ((100 - anchor.y + gap) / 100) * f.height }, to: { y: 0 } }
    case 'fly-down':
      return { from: { y: (-(anchor.y + anchor.h + gap) / 100) * f.height }, to: { y: 0 } }
    case 'wipe-up':
      return { from: { clipPath: 'inset(100% 0% 0% 0%)' }, to: { clipPath: 'inset(0% 0% 0% 0%)' } }
    case 'wipe-down':
      return { from: { clipPath: 'inset(0% 0% 100% 0%)' }, to: { clipPath: 'inset(0% 0% 0% 0%)' } }
    case 'iris':
      return { from: { clipPath: 'circle(0% at 50% 50%)' }, to: { clipPath: 'circle(75% at 50% 50%)' } }
    case 'zoom-out':
      return { from: { scale: 1.35, opacity: 0, filter: `blur(${blur}px)` }, to: { scale: 1, opacity: 1, filter: 'blur(0px)' } }
    case 'spin-in':
      return { from: { scale: 0.6, rotation: -12, opacity: 0 }, to: { scale: 1, rotation: 0, opacity: 1 } }
    case 'focus-in':
      return { from: { filter: `blur(${Math.round(blur * 1.5)}px)` }, to: { filter: 'blur(0px)' } }
    // Split presets on a non-text layer: the whole-layer equivalent.
    case 'words-up':
    case 'lines-up':
      return { from: { y: f.height * 0.06, opacity: 0 }, to: { y: 0, opacity: 1 } }
    case 'words-pop':
      return { from: { scale: 0.5, opacity: 0 }, to: { scale: 1, opacity: 1 } }
    case 'words-blur':
      return { from: { filter: `blur(${blur}px)`, opacity: 0 }, to: { filter: 'blur(0px)', opacity: 1 } }
    case 'fade':
      return { from: { opacity: 0 }, to: shown }
    case 'rise':
      return { from: { y: f.height * 0.06, opacity: 0 }, to: { y: 0, opacity: 1 } }
    case 'slide-left':
      return { from: { x: f.width * 0.08, opacity: 0 }, to: { x: 0, opacity: 1 } }
    case 'slide-right':
      return { from: { x: -f.width * 0.08, opacity: 0 }, to: { x: 0, opacity: 1 } }
    case 'slide-up':
      return { from: { y: f.height * 0.25 }, to: { y: 0 } }
    case 'scale-in':
      return { from: { scale: 0.85, opacity: 0 }, to: { scale: 1, opacity: 1 } }
    case 'pop':
      return { from: { scale: 0.5, opacity: 0 }, to: { scale: 1, opacity: 1 } }
    case 'wipe':
      return { from: { clipPath: 'inset(0% 100% 0% 0%)' }, to: { clipPath: 'inset(0% 0% 0% 0%)' } }
    case 'type-on':
      return { from: { clipPath: 'inset(0% 100% 0% 0%)' }, to: { clipPath: 'inset(0% 0% 0% 0%)' } }
    case 'blur-in':
      return { from: { filter: `blur(${blur}px)`, opacity: 0 }, to: { filter: 'blur(0px)', opacity: 1 } }
  }
}

function exitVars(layer: DesignLayer, f: Frame): { from?: Vars; to: Vars } | null {
  const x = layer.motion?.exit
  if (!x || x.preset === 'none') return null
  const blur = Math.round(Math.min(f.width, f.height) * 0.02)
  switch (x.preset) {
    case 'fade':
      return { to: { opacity: 0 } }
    case 'sink':
      return { to: { y: f.height * 0.06, opacity: 0 } }
    case 'slide-left':
      return { to: { x: -f.width * 0.08, opacity: 0 } }
    case 'slide-right':
      return { to: { x: f.width * 0.08, opacity: 0 } }
    case 'slide-down':
      return { to: { y: f.height * 0.25 } }
    case 'scale-out':
      return { to: { scale: 0.85, opacity: 0 } }
    case 'pop-out':
      return { to: { scale: 1.15, opacity: 0 } }
    case 'wipe':
      return { from: { clipPath: 'inset(0% 0% 0% 0%)' }, to: { clipPath: 'inset(0% 0% 0% 100%)' } }
    case 'blur-out':
      return { from: { filter: 'blur(0px)' }, to: { filter: `blur(${blur}px)`, opacity: 0 } }
  }
}

/** Per-word entrance of a split text layer (word spans written by the compiler). */
function writeSplitEnter(tl: TimelineWriter, layer: DesignLayer, at: number, dur: number, f: Frame): void {
  const e = layer.motion!.enter!
  const text = layer.text ?? ''
  const { stagger, unit } = splitTiming(splitUnits(text, e.preset), dur, e.stagger, f.fps)
  const ease = EASES[e.ease]
  const words = `#C-${layer.id} .w`
  const blur = Math.round(Math.min(f.width, f.height) * 0.012)
  switch (e.preset) {
    case 'lines-up': {
      let k = 0
      splitTextWords(text).forEach((l, li) => {
        if (!l.length) return
        tl.fromTo(`#C-${layer.id} .l${li}`, { yPercent: 140 }, { yPercent: 0, duration: unit, ease }, at + k * stagger)
        k += 1
      })
      return
    }
    case 'words-up':
      tl.fromTo(words, { yPercent: 140 }, { yPercent: 0, duration: unit, ease, stagger }, at)
      return
    case 'words-pop':
      tl.fromTo(words, { scale: 0.4, yPercent: 25, opacity: 0 }, { scale: 1, yPercent: 0, opacity: 1, duration: unit, ease, stagger }, at)
      return
    case 'words-blur':
      tl.fromTo(words, { yPercent: 35, opacity: 0, filter: `blur(${blur}px)` }, { yPercent: 0, opacity: 1, filter: 'blur(0px)', duration: unit, ease, stagger }, at)
      return
  }
}

/** True when a layer compiles to word spans (a text layer whose entrance is a split preset). */
export function isSplitLayer(layer: DesignLayer): boolean {
  return layer.kind === 'text' && isSplitPreset(layer.motion?.enter?.preset) && (layer.text ?? '').trim().length > 0
}

function writeLayerMotion(tl: TimelineWriter, layer: DesignLayer, start: number, end: number, f: Frame, anchor: DesignBox): void {
  const m = layer.motion
  if (!m) return
  const target = `#M-${layer.id}`
  const lastFrame = end - 1 / f.fps
  let settledAt = start
  const split = isSplitLayer(layer)
  const enter = split ? null : enterVars(layer, f, anchor)
  if (split && m.enter) {
    const at = Math.max(start, m.enter.at)
    const dur = Math.max(1 / f.fps, Math.min(m.enter.dur, lastFrame - at))
    writeSplitEnter(tl, layer, at, dur, f)
    settledAt = at + dur
  } else if (enter && m.enter) {
    const at = Math.max(start, m.enter.at)
    const dur = Math.max(1 / f.fps, Math.min(m.enter.dur, lastFrame - at))
    const ease =
      m.enter.preset === 'type-on'
        ? `steps(${Math.max(1, Math.min(200, (layer.text ?? '').replace(/\s/g, '').length || 12))})`
        : EASES[m.enter.ease]
    tl.fromTo(target, enter.from, { ...enter.to, duration: dur, ease }, at)
    // A circle that covers the box is visually no clip; drop it so the settled frame carries no clip-path at all.
    if (m.enter.preset === 'iris') tl.set(target, { clipPath: 'none' }, at + dur)
    settledAt = at + dur
  }
  // Keyframes: base (settled) state → each keyframe in turn. A first keyframe at / before the entrance starts an
  // independent track from that opening pose (runs alongside the entrance).
  const kfs = m.keyframes ?? []
  const concurrent = !!m.enter && m.enter.preset !== 'none' && kfs.length > 0 && kfs[0]!.t <= Math.max(start, m.enter.at) + 1e-6
  const hasEnter = (!!enter || split) && !concurrent
  let prevT = concurrent ? start : settledAt
  for (const k of kfs) {
    const vars: Vars = {}
    const c = k.center ?? 0
    const cx = c ? ((50 - (layer.box.x + layer.box.w / 2)) / 100) * f.width * c : 0
    const cy = c ? ((50 - (layer.box.y + layer.box.h / 2)) / 100) * f.height * c : 0
    if (k.x !== undefined || k.center !== undefined) vars.x = cx + ((k.x ?? 0) / 100) * f.width
    if (k.y !== undefined || k.center !== undefined) vars.y = cy + ((k.y ?? 0) / 100) * f.height
    if (k.scale !== undefined) vars.scale = k.scale
    if (k.rotation !== undefined) vars.rotation = k.rotation
    if (k.opacity !== undefined) vars.opacity = k.opacity
    if (Object.keys(vars).length === 0) continue
    const t = Math.min(k.t, lastFrame)
    const from = Math.min(prevT, t)
    if (!hasEnter && prevT === start && t <= start) {
      // Opening pose: a keyframe at the layer's start (no entrance) is where the layer begins, from frame 0,
      // instead of a one-frame jump away from the base state (lets a plate settle INTO the static).
      tl.fromTo(target, vars, { ...vars, duration: 1 / f.fps, ease: 'none' }, start)
      prevT = start + 1 / f.fps
      continue
    }
    tl.to(target, { ...vars, duration: Math.max(1 / f.fps, t - from), ease: EASES[k.ease ?? 'in-out'] }, from)
    prevT = Math.max(prevT, t)
  }
  if (m.sweep) {
    const at = Math.max(start, m.sweep.at)
    const dur = Math.max(1 / f.fps, Math.min(m.sweep.dur, lastFrame - at))
    tl.fromTo(`#SW-${layer.id}`, { xPercent: -110, opacity: 1 }, { xPercent: 230, duration: dur, ease: 'power2.inOut' }, at)
    tl.set(`#SW-${layer.id}`, { opacity: 0 }, at + dur)
  }
  let loopEnd = lastFrame
  const exit = exitVars(layer, f)
  if (exit && m.exit) {
    const at = Math.min(Math.max(start, m.exit.at), lastFrame - 1 / f.fps)
    const dur = Math.max(1 / f.fps, Math.min(m.exit.dur, lastFrame - at))
    const to = { ...exit.to, duration: dur, ease: EASES[m.exit.ease] }
    if (exit.from) tl.fromTo(target, exit.from, { ...to, immediateRender: false }, at)
    else tl.to(target, to, at)
    loopEnd = Math.min(loopEnd, at)
  }
  if (m.loop && m.loop !== 'none') {
    const loopStart = Math.max(settledAt, prevT)
    const half = m.loop === 'pulse' ? 0.6 : 1.5
    let repeat = Math.floor((loopEnd - loopStart) / half) - 1
    if (repeat % 2 === 0) repeat -= 1 // odd repeat + yoyo → ends back at rest
    if (repeat >= 1) {
      const vars: Vars = m.loop === 'pulse' ? { scale: 1.04 } : { y: -f.height * 0.012 }
      tl.to(`#P-${layer.id}`, { ...vars, duration: half, ease: 'sine.inOut', repeat, yoyo: true }, loopStart)
    }
  }
}

// ---------------------------------------------------------------------------
// Compile

export function compileDesign(input: CampaignDesign, opts: CompileDesignOptions): string {
  const parsed = campaignDesignSchema.parse(input)
  const design = opts.family ? resolveVariant(parsed, opts.family, opts.placementId) : parsed
  const compositionId = opts.compositionId ?? 'main'
  if (!isCompositionId(compositionId)) throw new Error(`invalid compositionId ${compositionId}`)
  const video = opts.mode === 'video'
  const duration = video ? design.duration : STATIC_DURATION
  const f: Frame = { width: design.base.width, height: design.base.height, fps: design.fps }

  const layers = design.layers
    .map((layer, order) => ({ layer, order }))
    .filter(({ layer }) => layer.visible)
    .sort((a, b) => a.layer.z - b.layer.z || a.order - b.order)
    .map(({ layer }) => layer)

  const boxes = new Map(layers.map((l) => [l.id, l.box]))
  const tl = new TimelineWriter()
  const css: string[] = []
  const body: string[] = []

  // Fonts
  for (const font of design.fonts) {
    if (!('revisionId' in font)) continue
    const parts = [`font-family:"${font.family}"`, `src:url("${cssUrl(opts.fontUrl(font.revisionId))}")`, 'font-display:block']
    if (font.weight !== undefined) parts.push(`font-weight:${font.weight}`)
    if (font.style !== undefined) parts.push(`font-style:${font.style}`)
    css.push(`@font-face{${parts.join(';')}}`)
  }
  const bg = design.background.color.trim()
  css.push(
    `html,body{margin:0;padding:0;background:${bg}}`,
    `#root{position:relative;width:100%;height:100%;overflow:hidden;container-type:size;background:${bg}}`,
    '.L{position:absolute;box-sizing:border-box}',
    '.M,.P,.B{position:absolute;inset:0}',
    '.C{position:absolute;inset:0;box-sizing:border-box;width:100%;height:100%;margin:0;display:block}'
  )
  if (video && layers.some(isSplitLayer)) {
    css.push(
      '.ws{display:block}',
      '.w{display:inline-block}',
      // The mask is a clip-path (no overflow / padding), so the settled layout and the fit-text measure are exactly
      // the plain text's; the inset reaches past the box so ascenders / descenders are never cut.
      '.wm{display:inline-block;clip-path:inset(-0.35em -0.15em -0.12em -0.15em)}',
      '.fit-measure .w{transform:none!important}'
    )
  }
  if (video && layers.some((l) => l.motion?.sweep)) {
    css.push(
      '.SW{position:absolute;inset:0;overflow:hidden;pointer-events:none}',
      '.SWb{position:absolute;top:-10%;bottom:-10%;left:0;width:60%;opacity:0;mix-blend-mode:screen;' +
        'background:linear-gradient(112deg,rgba(255,255,255,0) 22%,rgba(255,255,255,0.65) 50%,rgba(255,255,255,0) 78%)}'
    )
  }

  layers.forEach((layer, track) => {
    const start = video ? Math.min(layer.motion?.start ?? 0, duration) : 0
    const end = video ? Math.min(layer.motion?.end ?? duration, duration) : duration
    if (end - start <= 0) return
    css.push(`#L-${layer.id}{${layerBoxCss(layer, track)}}`)
    const contentStyle = contentCss(layer)
    if (contentStyle) css.push(`#C-${layer.id}{${contentStyle}}`)
    const anchorBox = (layer.motion?.anchor && boxes.get(layer.motion.anchor)) || layer.box
    if (video && anchorBox !== layer.box) {
      // Pivot on the anchor's centre so a group scales / rotates as one piece.
      const ox = ((anchorBox.x + anchorBox.w / 2 - layer.box.x) / layer.box.w) * 100
      const oy = ((anchorBox.y + anchorBox.h / 2 - layer.box.y) / layer.box.h) * 100
      css.push(`#M-${layer.id}{transform-origin:${num(ox)}% ${num(oy)}%}`)
    }
    // Preview: layers that run to the end stay on screen AT t = duration (the
    // runtime parks there when playback finishes; clip windows are end-exclusive,
    // so without this the end card went black). Render frames stop before it.
    const hold = video && opts.target === 'preview' && end >= duration - 1e-3 ? 1 : 0
    const timing = `data-start="${num(start)}" data-duration="${num(end - start + hold)}" data-track-index="${track}"`
    const meta = `data-layer-id="${layer.id}" data-layer-role="${layer.role}" data-layer-kind="${layer.kind}"`
    const base = `transform:rotate(${num(layer.rotation)}deg);opacity:${num(layer.opacity)}`
    const pending = layer.src?.pending === true || !layer.src?.revisionId
    let content: string
    if (layer.kind === 'text') {
      const preset = layer.motion?.enter?.preset
      const inner = video && isSplitLayer(layer)
        ? // One block child: the content box is a flex column, so loose word spans would each become a flex item.
          `<span class="ws">${splitTextHtml(layer.text ?? '', preset === 'words-up' || preset === 'lines-up')}</span>`
        : escapeHtml(layer.text ?? '')
      content = `<div id="C-${layer.id}" class="C">${inner}</div>`
    } else if (layer.kind === 'shape') {
      content = `<div id="C-${layer.id}" class="C"></div>`
    } else if (pending) {
      content = `<div id="C-${layer.id}" class="C" data-pending="true" style="background:rgba(128,128,128,0.25)"></div>`
    } else {
      const src = escapeHtml(opts.mediaUrl(layer.src!.revisionId!))
      content =
        layer.kind === 'image'
          ? `<img id="C-${layer.id}" class="C" src="${src}" alt="" />`
          : `<video id="C-${layer.id}" class="C" src="${src}" ${timing} muted playsinline></video>`
    }
    if (video && layer.motion?.sweep) {
      // The band only lights the layer's own pixels: an image masks it with its own alpha (same fit / position).
      let mask = ''
      if (layer.kind === 'image' && !pending) {
        const u = `url(&quot;${escapeHtml(cssUrl(opts.mediaUrl(layer.src!.revisionId!)))}&quot;)`
        const pos = layer.style.objectPosition?.trim() ?? 'center'
        const parts = [`mask-image:${u}`, `mask-size:${layer.fit}`, 'mask-repeat:no-repeat', `mask-position:${pos}`]
        mask = ` style="${parts.flatMap((p) => [`-webkit-${p}`, p]).join(';')}"`
      }
      content += `<div class="SW"${mask}><div id="SW-${layer.id}" class="SWb"></div></div>`
    }
    const timedVideo = layer.kind === 'video' && !pending
    const wrapperAttrs = timedVideo ? `class="L"` : `class="clip L" ${timing}`
    body.push(
      `<div id="L-${layer.id}" ${wrapperAttrs} ${meta}>` +
        `<div id="M-${layer.id}" class="M"><div id="P-${layer.id}" class="P">` +
        `<div class="B" style="${base}">${content}</div></div></div></div>`
    )
    if (video) writeLayerMotion(tl, layer, start, end, f, anchorBox)
  })

  if (video) {
    design.audio.forEach((a, i) => {
      const start = Math.min(a.start, duration)
      const len = duration - start
      if (len <= 0) return
      const attrs = [
        `id="A-${a.id}"`,
        `data-audio-id="${a.id}"`,
        `data-audio-role="${a.role}"`,
        `src="${escapeHtml(opts.mediaUrl(a.revisionId))}"`,
        `data-start="${num(start)}"`,
        `data-duration="${num(len)}"`,
        `data-track-index="${100 + i}"`,
        `data-volume="${num(a.volume)}"`
      ]
      if (a.trimIn !== undefined) attrs.push(`data-media-start="${num(a.trimIn)}"`)
      // The runtime mixes through WebAudio; inside the opaque-origin preview
      // iframe a non-CORS media element is tainted and outputs SILENCE
      // ("MediaElementAudioSource outputs zeroes due to CORS access
      // restrictions"). falmm-media answers Access-Control-Allow-Origin: *.
      if (opts.target === 'preview') attrs.push('crossorigin="anonymous"')
      body.push(`<audio ${attrs.join(' ')}></audio>`)
      const target = `#A-${a.id}`
      if (a.fadeIn > 0) {
        tl.fromTo(target, { volume: 0 }, { volume: a.volume, duration: Math.min(a.fadeIn, len), ease: 'none' }, start)
      }
      if (a.fadeOut > 0) {
        const d = Math.min(a.fadeOut, len)
        const at = start + len - d
        tl.fromTo(target, { volume: a.volume }, { volume: 0, duration: d, ease: 'none', immediateRender: false }, at)
      }
    })
  }

  if (video) {
    // Footage / gameplay clips' own sound (the <video> stays muted: framework-owned media).
    clipSoundSegments(design, duration, opts.hasAudio ?? (() => false)).forEach((seg, i) => {
      const attrs = [
        `id="S-${seg.layerId}-${i}"`,
        `data-clip-sound="${seg.layerId}"`,
        `data-audio-role="clip"`,
        `src="${escapeHtml(opts.mediaUrl(seg.revisionId))}"`,
        `data-start="${num(seg.start)}"`,
        `data-duration="${num(seg.duration)}"`,
        `data-media-start="${num(seg.mediaStart)}"`,
        `data-track-index="${200 + i}"`,
        `data-volume="${num(seg.volume)}"`
      ]
      if (opts.target === 'preview') attrs.push('crossorigin="anonymous"')
      body.push(`<audio ${attrs.join(' ')}></audio>`)
    })
  }

  const head: string[] = [
    '<meta charset="UTF-8" />',
    `<meta name="viewport" content="width=${f.width}, height=${f.height}" />`,
    `<title>${escapeHtml(design.mechanism)}</title>`
  ]
  if (opts.target === 'render') {
    head.push('<script src="gsap.min.js"></script>')
  } else {
    if (opts.gsapUrl) head.push(`<script src="${escapeHtml(opts.gsapUrl)}"></script>`)
    if (opts.runtimeUrl) head.push(`<script src="${escapeHtml(opts.runtimeUrl)}"></script>`)
    if (opts.gsapJs) head.push(inlineScript(opts.gsapJs))
    if (opts.runtimeJs) head.push(inlineScript(opts.runtimeJs))
    if (opts.bridgeJs) head.push(inlineScript(opts.bridgeJs))
  }
  head.push(`<style>${css.join('\n')}</style>`)

  const root =
    `<div id="root" data-composition-id="${compositionId}" data-start="0" data-width="${f.width}" ` +
    `data-height="${f.height}" data-fps="${f.fps}" data-duration="${num(duration)}" ` +
    `data-design-mode="${opts.mode}">`
  const script = [
    'window.__timelines = window.__timelines || {};',
    'const tl = gsap.timeline({ paused: true });',
    ...tl.lines,
    `window.__timelines[${JSON.stringify(compositionId)}] = tl;`
  ].join('\n')

  return [
    '<!doctype html>',
    '<html lang="en">',
    `<head>\n${head.join('\n')}\n</head>`,
    '<body>',
    root,
    ...body,
    '</div>',
    `<script>\n${FIT_TEXT_JS}\n</script>`,
    `<script>\n${script}\n</script>`,
    '</body>',
    '</html>',
    ''
  ].join('\n')
}

/**
 * Safety net for the layout's estimated text widths: a text box whose real
 * (loaded-font) wrap overflows it is shrunk in small steps (down to 60 %) so
 * it never prints over the next line of copy. Fixed app code, not model output.
 */
const FIT_TEXT_JS = `(function () {
  function fitAll() {
    var els = document.querySelectorAll('[data-layer-kind="text"] .C');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      el.classList.add('fit-measure'); // word spans mid-entrance must not count as overflow
      el.style.fontSize = '';
      var base = parseFloat(getComputedStyle(el).fontSize);
      var fs = base;
      for (var n = 0; n < 14 && fs > base * 0.6 && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1); n++) {
        fs = fs * 0.96;
        el.style.fontSize = fs + 'px';
      }
      el.classList.remove('fit-measure');
    }
  }
  fitAll();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);
})();`

export interface CompiledAssets {
  media: string[]
  fonts: string[]
  audio: string[]
  /** Unique union, in that order. */
  all: string[]
}

/** Revision ids a compiled design needs on disk (pending srcs excluded). */
export function compiledAssetsFor(design: CampaignDesign): CompiledAssets {
  const uniq = (xs: string[]): string[] => [...new Set(xs)]
  const media = uniq(
    design.layers.flatMap((l) => (l.src?.revisionId && l.src.pending !== true ? [l.src.revisionId] : []))
  )
  const fonts = uniq(design.fonts.flatMap((f) => ('revisionId' in f ? [f.revisionId] : [])))
  const audio = uniq(design.audio.map((a) => a.revisionId))
  return { media, fonts, audio, all: uniq([...media, ...fonts, ...audio]) }
}

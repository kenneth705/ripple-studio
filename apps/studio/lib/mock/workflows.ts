/**
 * Mock workflow definitions: what each pipeline would analyze, generate, bind and render.
 * Endpoint ids are deliberately `mock/<task>` — the real pipelines record the exact fal ids.
 */
import path from "node:path";
import type { Asset, AssetKind, AspectRatio, Manifest, Scene } from "@ripple/core/schema";
import { REF_DIR, type RenderSource, type Source } from "./media";
import { projectDir } from "../paths";

export interface Spec {
  role: string;
  kind: AssetKind;
  scene_id?: string;
  endpoint_id: string;
  input: Record<string, unknown>;
  /** Endpoint takes a seed (regenerate picks a new one); otherwise regenerate adds `_nonce`. */
  seeded: boolean;
  depends_on: string[];
  references?: string[];
  source: Source;
  output?: unknown;
  cost: number;
  /** Simulated fal latency range, ms. */
  latency: [number, number];
}

export interface Ctx {
  m: Manifest;
  active(role: string, sceneId?: string): Asset | undefined;
}

export type SceneSpec = Omit<Scene, "asset_ids">;

export interface WorkflowDef {
  template: string;
  analysis(ctx: Ctx): Spec;
  scenes(m: Manifest): SceneSpec[];
  /** Builders run in order so later specs can reference assets produced by earlier ones. */
  media(m: Manifest): ((ctx: Ctx) => Spec)[];
  /** Media variable id → [role, scene_id?] */
  bindings(m: Manifest): Record<string, [string, string?]>;
  /** Workflow extras added to composition variables (also used for render-history labels). */
  extras(m: Manifest): Record<string, string>;
  render(m: Manifest, aspect: AspectRatio): RenderSource;
}

const p = (m: Manifest) => m.params as Record<string, unknown>;
const approvedClaims = (m: Manifest) => m.brief.claims.filter((c) => c.approved).map((c) => c.text);
const need = (a: Asset | undefined, what: string): Asset => {
  if (!a) throw new Error(`mock pipeline: missing upstream asset ${what}`);
  return a;
};

// ---------------------------------------------------------------------------
// Static → Motion
// ---------------------------------------------------------------------------

const STATIC_FOCUS: Record<string, { fx: number; fy: number; crop: string; logo: string }> = {
  "product-offer.jpg": { fx: 0.85, fy: 0.85, crop: "crop=iw*0.44:ih*0.38:iw*0.55:ih*0.58", logo: "crop=iw*0.42:ih*0.08:iw*0.05:ih*0.9" },
  "hr-gift-card.jpg": { fx: 0.8, fy: 0.55, crop: "crop=iw*0.46:ih*0.24:iw*0.54:ih*0.42", logo: "crop=iw*0.6:ih*0.2:iw*0.07:ih*0.08" },
  "device-offer.jpg": { fx: 0.5, fy: 0.6, crop: "crop=iw*0.8:ih*0.35:iw*0.1:ih*0.45", logo: "crop=iw*0.6:ih*0.1:iw*0.2:ih*0.03" },
};

function staticRef(m: Manifest) {
  const id = String(p(m).source_reference_id ?? "");
  const ref = m.brief.references.find((r) => r.id === id) ?? m.brief.references[0];
  if (!ref) throw new Error("static-to-motion: brief has no reference static");
  // Uploaded statics live in the project folder (inputs/<sha>.<ext>); media.ts resolves files under REF_DIR.
  const file = ref.url.startsWith("inputs/") ? path.relative(REF_DIR, path.join(projectDir(m.id), ref.url)) : path.basename(ref.url);
  return { ref, file, focus: STATIC_FOCUS[file] ?? { fx: 0.5, fy: 0.5, crop: "crop=iw*0.6:ih*0.4:iw*0.2:ih*0.4", logo: "crop=iw*0.5:ih*0.1:iw*0.05:ih*0.88" } };
}

const TREATMENT_PROMPTS: Record<string, { bg: string; motion: string; zoom: number; filter?: string }> = {
  subtle: { bg: "Clean plate: remove text and product, extend the existing gradient, keep halftone texture.", motion: "Gentle float and parallax, 4% scale drift, no camera cut.", zoom: 1.06 },
  product: { bg: "Clean plate: remove text and product, darken edges to frame the product.", motion: "Slow orbit and push-in on the product, soft specular highlight sweep.", zoom: 1.28 },
  reinterpretation: { bg: "Reimagine the background as soft 3D ribbons in brand plum and gold, no text, no logos.", motion: "Product drops in with a bounce, ribbons swirl behind it.", zoom: 1.16, filter: "hue=h=35:s=1.15" },
};

const staticToMotion: WorkflowDef = {
  template: "static-to-motion",
  analysis(ctx) {
    const { ref } = staticRef(ctx.m);
    const c = ctx.m.brief.approved_copy;
    return {
      role: "layer_analysis",
      kind: "text",
      endpoint_id: "mock/llm-vision",
      input: { image_url: ref.url, prompt: "Identify text, product, background, logo and graphic layers. Return bounding boxes and reading order as JSON." },
      seeded: false,
      depends_on: ["params.source_reference_id"],
      references: [ref.id],
      source: { type: "text" },
      output: {
        layers: [
          { id: "headline", type: "text", text: c.headline, bbox: [0.06, 0.03, 0.6, 0.09] },
          { id: "offer", type: "text", text: c.subhead ?? c.offer ?? "", bbox: [0.06, 0.13, 0.62, 0.22] },
          { id: "product", type: "product", bbox: [0.55, 0.58, 0.99, 0.96] },
          { id: "logo", type: "logo", bbox: [0.05, 0.9, 0.42, 0.97] },
          { id: "background", type: "gradient", colors: ["#ff8a00", "#c2185b", "#7a005d"] },
        ],
      },
      cost: 0.004,
      latency: [700, 1300],
    };
  },
  scenes: () => [
    { id: "s1", index: 0, duration_s: 2.5, description: "Headline types on over the background plate", params: {}, depends_on: ["params.treatment"] },
    { id: "s2", index: 1, duration_s: 4, description: "Product enters; offer copy builds line by line", params: {}, depends_on: ["params.treatment"] },
    { id: "s3", index: 2, duration_s: 2.5, description: "Logo lockup, CTA and terms", params: {}, depends_on: [] },
  ],
  media: (m) => {
    const { ref, file, focus } = staticRef(m);
    const t = TREATMENT_PROMPTS[String(p(m).treatment)] ?? TREATMENT_PROMPTS.subtle;
    return [
      () => ({
        role: "product_cutout", kind: "image", scene_id: "s2", endpoint_id: "mock/bg-removal",
        input: { image_url: ref.url, crop_hint: "product" }, seeded: false,
        depends_on: ["params.source_reference_id"], references: [ref.id],
        source: { type: "still", file, filter: focus.crop }, cost: 0.01, latency: [600, 1100],
      }),
      () => ({
        role: "background_plate", kind: "image", scene_id: "s1", endpoint_id: "mock/image-edit",
        input: { image_url: ref.url, prompt: t.bg }, seeded: true,
        depends_on: ["params.source_reference_id", "params.treatment"], references: [ref.id],
        source: { type: "still", file, filter: ["boxblur=18:2", t.filter].filter(Boolean).join(",") }, cost: 0.04, latency: [1200, 2000],
      }),
      (ctx) => {
        const cut = need(ctx.active("product_cutout", "s2"), "product_cutout");
        return {
          role: "motion_clip", kind: "video", scene_id: "s2", endpoint_id: "mock/image-to-video",
          input: { image_url: cut.output_url, prompt: t.motion, duration: 4 }, seeded: true,
          depends_on: [`asset:${cut.id}`, "params.treatment"], references: [cut.id],
          source: { type: "kenburns", file, dur: 4, zoom: t.zoom, fx: focus.fx, fy: focus.fy, filter: t.filter }, cost: 0.35, latency: [1800, 2800],
        };
      },
      () => ({
        role: "logo_lockup", kind: "image", scene_id: "s3", endpoint_id: "local:brand-kit",
        input: { logo_asset: m.brand.logo_asset }, seeded: false, depends_on: ["brand.logo_asset"],
        source: { type: "still", file, filter: focus.logo }, cost: 0, latency: [100, 200],
      }),
    ];
  },
  bindings: () => ({ scene_1_media: ["background_plate", "s1"], scene_2_media: ["motion_clip", "s2"], product_image: ["product_cutout", "s2"], logo_src: ["logo_lockup", "s3"] }),
  extras: (m) => ({ treatment: String(p(m).treatment ?? "subtle"), source_reference: String(p(m).source_reference_id ?? "") }),
  render(m) {
    const { file, focus } = staticRef(m);
    const treatment = String(p(m).treatment);
    const t = TREATMENT_PROMPTS[treatment] ?? TREATMENT_PROMPTS.subtle;
    const centered = treatment === "subtle";
    return { type: "image", file, dur: 6, zoom: t.zoom, fx: centered ? 0.5 : focus.fx, fy: centered ? 0.5 : focus.fy, filter: t.filter };
  },
};

// ---------------------------------------------------------------------------
// Localized B-roll
// ---------------------------------------------------------------------------

const MARKET_DATA: Record<string, { city: string; landmarks: string; light: string; offsets: number[]; filter?: string }> = {
  singapore: { city: "Singapore", landmarks: "Marina Bay skyline and Gardens by the Bay", light: "golden hour, humid haze", offsets: [1.5, 5, 9, 13] },
  london: { city: "London", landmarks: "the Thames embankment and the City skyline", light: "soft overcast morning", offsets: [16, 19, 22, 25], filter: "hue=s=0.35" },
  tokyo: { city: "Tokyo", landmarks: "Shibuya crossing and Shinjuku towers", light: "blue hour, neon reflections", offsets: [2.5, 6.5, 10.5, 14.5], filter: "hue=h=-28:s=1.25" },
};
const market = (m: Manifest) => MARKET_DATA[String(p(m).market)] ?? MARKET_DATA.singapore;
const sceneCount = (m: Manifest) => Math.max(1, Math.min(4, Number(p(m).scene_count ?? 4)));
const BROLL = "your-world-on-command.mp4";

function shots(m: Manifest): string[] {
  const k = market(m);
  return [
    `Aerial establishing shot over ${k.landmarks}`,
    `Morning commute in ${k.city}, people crossing with coffee`,
    `Team member at a desk in a bright ${k.city} office`,
    `Close-up: onboarding checklist on a laptop, ${k.city} window light`,
  ].slice(0, sceneCount(m));
}

const localizedBroll: WorkflowDef = {
  template: "localized-broll",
  analysis(ctx) {
    const m = ctx.m;
    return {
      role: "shot_list", kind: "text", endpoint_id: "mock/llm-text",
      input: { prompt: `Write a ${sceneCount(m)}-shot B-roll list for "${m.brief.approved_copy.headline}" set in ${market(m).city}. Keep the reference structure.`, market: p(m).market, scene_count: sceneCount(m) },
      seeded: false, depends_on: ["params.market", "params.scene_count", "brief.approved_copy.headline"],
      source: { type: "text" }, output: { market: market(m).city, shots: shots(m) }, cost: 0.002, latency: [600, 1100],
    };
  },
  scenes: (m) => shots(m).map((shot, i) => ({ id: `s${i + 1}`, index: i, duration_s: i === 0 ? 4 : 3, description: shot, params: { shot }, depends_on: ["params.market"] })),
  media: (m) => {
    const k = market(m);
    const out: ((ctx: Ctx) => Spec)[] = [];
    shots(m).forEach((shot, i) => {
      const sid = `s${i + 1}`;
      out.push(() => ({
        role: "reference_image", kind: "image", scene_id: sid, endpoint_id: "mock/image-gen",
        input: { prompt: `${shot}. Cinematic, 35mm, ${k.light}, natural colour, no text.`, aspect_ratio: "16:9" }, seeded: true,
        depends_on: ["params.market", `scene:${sid}`],
        source: { type: "frame", file: BROLL, at: k.offsets[i], filter: k.filter }, cost: 0.03, latency: [900, 1600],
      }));
      out.push((ctx) => {
        const ref = need(ctx.active("reference_image", sid), "reference_image");
        return {
          role: "broll_clip", kind: "video", scene_id: sid, endpoint_id: "mock/image-to-video",
          input: { image_url: ref.output_url, prompt: "Slow cinematic push-in, subtle parallax, no people looking at camera.", duration: 3 }, seeded: true,
          depends_on: [`asset:${ref.id}`], references: [ref.id],
          source: { type: "clip", file: BROLL, at: k.offsets[i], dur: 3, filter: k.filter }, cost: 0.3, latency: [1600, 2600],
        };
      });
    });
    out.push(() => {
      const lc = (p(m).localized_copy ?? {}) as Record<string, string>;
      return {
        role: "localized_copy", kind: "text", endpoint_id: "mock/llm-text",
        input: { headline: m.brief.approved_copy.headline, market: p(m).market, localized_copy: lc }, seeded: false,
        depends_on: ["params.market", "params.localized_copy", "brief.approved_copy.headline"],
        source: { type: "text" },
        output: { headline: lc.headline || m.brief.approved_copy.headline, subhead: lc.subhead || m.brief.approved_copy.subhead, locale: k.city },
        cost: 0.001, latency: [400, 800],
      };
    });
    out.push(() => ({
      role: "music", kind: "audio", endpoint_id: "mock/music",
      input: { prompt: "Uplifting minimal electronic, 96 bpm, warm pads, 15 seconds", duration: 15 }, seeded: true, depends_on: [],
      source: { type: "tone", freq: 196, dur: 15 }, cost: 0.08, latency: [1200, 1800],
    }));
    out.push(() => ({
      role: "logo_end_card", kind: "image", endpoint_id: "local:brand-kit",
      input: { logo_asset: m.brand.logo_asset, background: m.brand.colors.primary }, seeded: false, depends_on: ["brand.logo_asset"],
      source: { type: "frame", file: BROLL, at: 28.5 }, cost: 0, latency: [100, 200],
    }));
    return out;
  },
  bindings: (m) => {
    const b: Record<string, [string, string?]> = { music_src: ["music"], logo_src: ["logo_end_card"] };
    shots(m).forEach((_s, i) => (b[`scene_${i + 1}_media`] = ["broll_clip", `s${i + 1}`]));
    return b;
  },
  extras: (m) => ({ market: String(p(m).market ?? "singapore") }),
  render: (m) => ({ type: "video", file: BROLL, at: market(m).offsets[0], dur: 8, filter: market(m).filter }),
};

// ---------------------------------------------------------------------------
// Talking head / UGC
// ---------------------------------------------------------------------------

const UGC = "working-2015-vs-2026.mp4";
const UGC_FORMATS: Record<string, { beats: { label: string; mono?: boolean }[]; offsets: number[]; renderAt: number }> = {
  "2015-vs-2026": {
    beats: [
      { label: "2015: drowning in spreadsheets and printer jams", mono: true },
      { label: "2026: one dashboard, coffee still warm" },
      { label: "2015: payroll-day panic", mono: true },
      { label: "2026: payroll done in a few clicks" },
    ],
    offsets: [1, 8, 15, 22],
    renderAt: 0,
  },
  "direct-to-camera": {
    beats: [
      { label: "Hook: “Quick question for ops people…”" },
      { label: "Problem: five tools for one new hire" },
      { label: "Product: one system, onboarding in clicks" },
      { label: "CTA: try Rippling" },
    ],
    offsets: [4, 11, 18, 24],
    renderAt: 12,
  },
};
const fmt = (m: Manifest) => UGC_FORMATS[String(p(m).format)] ?? UGC_FORMATS["2015-vs-2026"];

function scriptLines(m: Manifest): { scene: string; line: string }[] {
  const custom = String(p(m).script ?? "").trim();
  if (custom) return custom.split(/\n+/).slice(0, 4).map((line, i) => ({ scene: `s${i + 1}`, line }));
  const claims = approvedClaims(m);
  const c = m.brief.approved_copy;
  return fmt(m).beats.map((b, i) => ({
    scene: `s${i + 1}`,
    line: i === 0 ? c.headline : i === 3 ? `${c.cta_text}.` : claims[(i - 1) % Math.max(1, claims.length)] ?? c.headline,
  }));
}

const ugc: WorkflowDef = {
  template: "ugc",
  analysis(ctx) {
    const m = ctx.m;
    return {
      role: "script", kind: "text", endpoint_id: "mock/llm-text",
      input: { format: p(m).format, presenter: p(m).presenter, headline: m.brief.approved_copy.headline, approved_claims: approvedClaims(m), script: p(m).script ?? null },
      seeded: false, depends_on: ["params.format", "params.script", "brief.approved_copy.headline", "brief.claims"],
      source: { type: "text" }, output: { format: p(m).format, lines: scriptLines(m), disclosure: m.brief.approved_copy.disclosure ?? "AI-generated presenter." },
      cost: 0.003, latency: [800, 1400],
    };
  },
  scenes: (m) => fmt(m).beats.map((b, i) => ({ id: `s${i + 1}`, index: i, duration_s: 3, description: b.label, params: { beat: b.label, monochrome: !!b.mono }, depends_on: ["params.format"] })),
  media: (m) => {
    const f = fmt(m);
    const out: ((ctx: Ctx) => Spec)[] = [
      () => ({
        role: "presenter_image", kind: "image", endpoint_id: "mock/image-gen",
        input: { prompt: `${p(m).presenter ?? (p(m).creator as { description?: string } | undefined)?.description ?? "the creator"}. Photorealistic portrait of a fictional person, natural light, eye level.`, aspect_ratio: "9:16" }, seeded: true,
        depends_on: ["params.presenter"], source: { type: "frame", file: UGC, at: 3 }, cost: 0.03, latency: [1000, 1600],
      }),
    ];
    f.beats.forEach((b, i) => {
      const sid = `s${i + 1}`;
      out.push((ctx) => {
        const pres = need(ctx.active("presenter_image"), "presenter_image");
        const script = need(ctx.active("script"), "script");
        const line = (script.output as { lines?: { scene: string; line: string }[] })?.lines?.find((l) => l.scene === sid)?.line ?? "";
        return {
          role: "presenter_clip", kind: "video", scene_id: sid, endpoint_id: "mock/talking-head",
          input: { image_url: pres.output_url, line, direction: b.label, duration: 3 }, seeded: true,
          depends_on: [`asset:${pres.id}`, `asset:${script.id}`, `scene:${sid}`], references: [pres.id],
          source: { type: "clip", file: UGC, at: f.offsets[i], dur: 3, filter: b.mono ? "hue=s=0" : undefined }, cost: 0.5, latency: [2000, 3200],
        };
      });
    });
    out.push((ctx) => {
      const script = need(ctx.active("script"), "script");
      const lines = (script.output as { lines?: { line: string }[] })?.lines ?? [];
      return {
        role: "voiceover", kind: "audio", endpoint_id: "mock/tts",
        input: { text: lines.map((l) => l.line).join(" "), voice: "warm-conversational-f1" }, seeded: false,
        depends_on: [`asset:${script.id}`], references: [script.id], source: { type: "tone", freq: 247, dur: 12 }, cost: 0.03, latency: [700, 1200],
      };
    });
    out.push(() => ({
      role: "music", kind: "audio", endpoint_id: "mock/music",
      input: { prompt: "Light comedic office bed, pizzicato and claps, 15 seconds", duration: 15 }, seeded: true, depends_on: [],
      source: { type: "tone", freq: 330, dur: 15 }, cost: 0.08, latency: [1200, 1800],
    }));
    return out;
  },
  bindings: (m) => {
    const b: Record<string, [string, string?]> = { voiceover_src: ["voiceover"], music_src: ["music"], presenter_image: ["presenter_image"] };
    fmt(m).beats.forEach((_b, i) => (b[`scene_${i + 1}_media`] = ["presenter_clip", `s${i + 1}`]));
    return b;
  },
  extras: (m) => ({ format: String(p(m).format ?? "2015-vs-2026") }),
  render: (m) => ({ type: "video", file: UGC, at: fmt(m).renderAt, dur: 8 }),
};

export const WORKFLOW_DEFS = { "static-to-motion": staticToMotion, "localized-broll": localizedBroll, ugc } as const;

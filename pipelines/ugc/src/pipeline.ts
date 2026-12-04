/**
 * Demo 3: talking head / UGC pipeline ("ugc"). Stages: analyze -> generate -> compose -> render.
 *
 * Asset graph (one slot per row; every asset input carries a private `_slot` key so slots survive
 * regenerateAsset, which copies input):
 *   presenter_image:a|b ---+
 *   voiceover:<scene> -----+--> presenter_clip:<scene> --(local ffmpeg pad)--> presenter_clip_fit:<scene>
 *        +--> transcript:<scene> (word timestamps for captions)
 * Changing one script line (scene.params.line) invalidates `scene:<id>` -> only that beat's voice,
 * transcript and clip regenerate; the presenter images and every other beat are reused.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  asPipeline, buildBundle, compositionReviewTarget, createReviewStage, definePipeline, generate, inputHash, lineageInput, newAssetId, projectDir, regenerateAsset, render, templateDirFor, uploadFile, withManifest, brandDir as defaultBrandDir,
  type FalContext, type FalTransport, type PipelineDefinition, type PricingFn, type RunCommand, type StageContext,
} from "@ripple/core/node";
import { TemplateSpec, UGC_DISCLOSURES, WORKFLOW_PARAMS, ugcDisclosureText, ugcFormatProfile, type Asset, type UgcCreator, type Manifest, type RenderQuality, type Scene, type VariableValue } from "@ripple/core/schema";
import type { ModelTask } from "@ripple/core/models";
import { brandScopedCopy } from "@ripple/core/brand";
import modelsJson from "./models.json" with { type: "json" };
import { wordsFromTranscript } from "./captions";
import { ffmpegTools, type MediaTools } from "./media";
import { loadBrollSource, sha256File, type BrollSource } from "./broll";
import { MAX_LAST_LINE_WORDS, MAX_LINE_WORDS, MIN_LINE_WORDS, TEMPLATE_FORMAT, isCutawayIndex, parseStoryboard, validateStoryboard, type Beat, type Storyboard, type UgcFormat } from "./storyboard";

/** Upper bound on beats; the template's media slots decide the actual count (real ugc template: 4). */
export const BEAT_COUNT = 6;
/** The skit format's fixed on-screen title (mirrors the reference ad). */
export const SKIT_HEADLINE = "Working in 2015 vs. Working in 2026";
export const DEFAULT_SLOT_S = 4;

export interface UgcOptions {
  transport?: FalTransport;
  fetch?: typeof fetch;
  models?: Partial<Record<ModelTask, string>>;
  sttEndpoint?: string;
  llmModel?: string;
  /** ElevenLabs voice per presenter gender (default `models.json` voices). */
  voices?: { male: string; female: string };
  seeds?: { image: number; voice: number };
  templateDir?: string;
  brandDir?: string;
  media?: MediaTools;
  backend?: "agent" | "endpoint" | "local";
  quality?: RenderQuality;
  runCommand?: RunCommand;
  /** Parallel beats during generate (default 3). */
  concurrency?: number;
  dataDir?: string;
}

type Price = { per: "call" | "second" | "minute" | "1000_chars"; usd: number };
const PRICES = modelsJson.pricing_usd as unknown as Record<string, Price>;

/** Estimated USD for one fal call (fal responses carry no cost). `durationS` = output (or, for STT, input audio) length. */
export function estimateCost(endpointId: string, input: Record<string, unknown>, durationS?: number): number | undefined {
  const p = PRICES[endpointId];
  if (!p) return undefined;
  const d = durationS ?? 0;
  switch (p.per) {
    case "call": return p.usd;
    case "second": return p.usd * d;
    case "minute": return (p.usd * d) / 60;
    case "1000_chars": return (p.usd * String(input.text ?? "").length) / 1000;
  }
}

/**
 * Core pricing hook: runs at generation time, so the estimate is stored on the asset and in the cache entry.
 * Speech-to-text is billed on its input audio, looked up by URL in the manifest or in `durations` (this run).
 */
export function ugcPricing(durations: Map<string, number> = new Map()): PricingFn {
  return ({ endpoint_id, input, media, manifest }) => {
    const audioUrl = typeof input.audio_url === "string" ? input.audio_url : undefined;
    const inDur = audioUrl ? durations.get(audioUrl) ?? manifest?.assets.find((a) => a.output_url === audioUrl)?.media?.duration_s : undefined;
    return estimateCost(endpoint_id, input, endpoint_id.includes("speech-to-text") ? inDur : media?.duration_s);
  };
}

const live = (m: Manifest, role: string, slot: string) => m.assets.find((a) => a.role === role && a.status !== "superseded" && a.input._slot === slot);

async function readSpec(dir: string): Promise<TemplateSpec | undefined> {
  try {
    return TemplateSpec.parse(JSON.parse(await fs.readFile(path.join(dir, "template.json"), "utf8")));
  } catch {
    return undefined;
  }
}

/** Beat slots of a template: scenes that carry a media variable (an end-card scene has none). */
const beatSlots = (spec?: TemplateSpec) => spec?.scenes.filter((x) => x.media_variable) ?? [];

async function hashDir(dir: string): Promise<string> {
  const h = createHash("sha256");
  const files: string[] = [];
  const rec = async (d: string, rel: string) => {
    for (const e of (await fs.readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r.split("/").some((s) => s.startsWith(".") || s === "__MACOSX")) continue;
      if (e.isDirectory()) await rec(path.join(d, e.name), r);
      else files.push(r);
    }
  };
  await rec(dir, "");
  for (const f of files) {
    h.update(f + "\0");
    h.update(await fs.readFile(path.join(dir, f)));
  }
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// analyze
// ---------------------------------------------------------------------------

/**
 * Exactly the brief fields buildAnalyzePrompt sends to the LLM (depends_on is not part of the input hash).
 * Disclosure, offer, cta_url and approved_copy.extra are composition-only: editing them re-composes, never re-scripts.
 */
export const SCRIPT_DEPENDS = [
  "brief.product", "brief.audience", "brief.goal", "brief.claims",
  "brief.approved_copy.headline", "brief.approved_copy.subhead", "brief.approved_copy.body", "brief.approved_copy.cta_text",
  "params.format", "params.presenter", "params.script", "params.creator", "params.broll_source",
] as const;

/** Who speaks, as one line for the script writer and the voice guess. */
export function speakerOf(params: Record<string, unknown>): string {
  const c = params.creator as UgcCreator | null | undefined;
  if (c?.kind === "built") return `${c.name ? `${c.name}, ` : ""}${c.description} (an AI-generated creator)`;
  if (c?.kind === "upload") return `${c.name ?? "The creator"}${c.description ? `, ${c.description}` : ""} (a real creator who agreed to appear; the video is AI-generated)`;
  return String(params.presenter ?? "a fictional presenter");
}

/**
 * Format the script is written in: creator-with-broll needs B-roll shots to cut to; without them it falls back to
 * direct-to-camera (the creator carries the whole message).
 */
export function effectiveFormat(params: Record<string, unknown>, broll?: BrollSource): UgcFormat {
  const f = ugcFormatProfile(params) as UgcFormat;
  return f === "creator-with-broll" && !broll?.shots.length ? "direct-to-camera" : f;
}

/** The format analyze settled on (stored in analysis), else the params' profile. */
const formatOf = (m: Manifest): UgcFormat => ((m.analysis as { format?: UgcFormat } | undefined)?.format ?? (ugcFormatProfile(m.params) as UgcFormat));

export function buildAnalyzePrompt(m: Manifest, format: UgcFormat, beatCount: number, authorScript?: string, slotS = DEFAULT_SLOT_S, broll?: BrollSource): { system: string; prompt: string } {
  const approved = m.brief.claims.filter((c) => c.approved);
  const copy = m.brief.approved_copy;
  const skit = format === "2015-vs-2026";
  const cutaways = format === "creator-with-broll" && !!broll?.shots.length;
  const real = (m.params.creator as UgcCreator | null | undefined)?.kind === "upload";
  const system = [
    "You write short, funny, believable UGC-style ad scripts for a B2B software brand. Return ONLY one JSON object, no prose, no code fences.",
    `HARD RULES: use only the approved claims and approved copy given below. Never invent statistics, numbers, savings, awards, customer names, quotes or testimonials. ${real ? "The presenter is a creator presenting the product, never a customer" : "The presenters are fictional actors, never real customers"}: do not say or imply they use the product at their own company, and do not frame anything as a customer story. No superlatives (best, fastest, #1, guaranteed).`,
    `Lines are spoken aloud over ${slotS}-second jump cuts: conversational, ${MIN_LINE_WORDS} to ${MAX_LINE_WORDS} words each (under ${(slotS - 0.6).toFixed(1)} seconds spoken), one beat per line. The LAST beat plays over a product insert: 2 to ${MAX_LAST_LINE_WORDS} words, and its caption is 2 or 3 words.`,
  ].join(" ");
  const shape = `{"title": string, "headline": string (big on-screen headline, max 8 words), "beats": [{"presenter": "a"|"b", "side": "2015"|"2026"|"none", "line": string, "caption": string (the line, or its punchiest 3-8 words), "shot": string (performance direction: expression, gesture; presenter stays seated, camera fixed), "claim_ids": string[] (ids of approved claims used; [] if none)${cutaways ? `, "cutaway": string|null (B-roll shot id on cutaway beats, null when the creator is on camera)` : ""}}]}`;
  const structure = cutaways
    ? `FORMAT: creator with B-roll. Exactly ${beatCount} beats, all side "none", presenter "a". The creator talks about the ad's message while the video cuts between them and the ad's B-roll footage. Beat 1${beatCount > 2 ? " and beat 3" : ""} = the creator ON CAMERA (cutaway null): ${beatCount > 2 ? "beat 1 is a hook naming the problem or the promise, beat 3 the product benefit in their own words" : "a hook naming the problem or the promise"}. Beat 2${beatCount > 3 ? " and beat 4" : ""} = B-ROLL CUTAWAYS: set "cutaway" to the id of the B-roll shot that best shows what the line says; the creator's voice keeps talking over that footage, so the line must describe or react to what the shot shows. ${beatCount > 3 ? "Use a different shot for each cutaway. " : ""}The last beat lands on the approved call to action. Warm, direct, human, like a creator explaining something they find genuinely useful.`
    : skit
    ? `FORMAT: comedic skit "Working in 2015 vs. Working in 2026". Exactly ${beatCount} beats that ALTERNATE, starting with 2015: odd beats = side "2015", presenter "a" (the weary 2015 worker describing the old painful way: fragmented tools, manual steps); even beats = side "2026", presenter "b" (the relaxed 2026 worker describing the same moment with the product). Each 2026 beat answers the 2015 beat before it and leans on an approved claim. Dry, deadpan humor about the PROBLEM, never about people. headline should read like "Working in 2015 vs. Working in 2026".`
    : beatCount <= 4
      ? `FORMAT: direct-to-camera. Exactly ${beatCount} beats, all side "none", presenter "a": a hook naming the problem, a relatable agitation beat, the product benefit leaning on an approved claim, and a short closing payoff. Warm, direct, human.`
      : `FORMAT: direct-to-camera. Exactly ${beatCount} beats, all side "none", presenter "a": hook naming the problem, a relatable agitation beat, the product benefit, one proof beat leaning on an approved claim, one more benefit beat, a closing beat that lands on the approved call to action. Warm, direct, human.`;
  const note = typeof m.params.format_note === "string" ? m.params.format_note.trim() : "";
  const prompt = [
    structure,
    // Custom formats ride on a built-in structure; their direction shapes tone and content within it.
    note ? `FORMAT DIRECTION (keeps the structure above): ${note}` : "",
    `PROBLEM: ${m.brief.goal}`,
    `PRODUCT: ${m.brief.product}`,
    `PRODUCT BENEFIT / HEADLINE (approved): ${copy.headline}${copy.subhead ? ` | ${copy.subhead}` : ""}${copy.body ? ` | ${copy.body}` : ""}`,
    `AUDIENCE: ${m.brief.audience}`,
    `CALL TO ACTION (approved): ${copy.cta_text}`,
    `APPROVED CLAIMS:\n${approved.map((c) => `- [${c.id}] ${c.text}`).join("\n") || "- (none)"}`,
    `PRESENTER: ${speakerOf(m.params)}`,
    cutaways ? `B-ROLL FOOTAGE (from the same ad${broll!.summary ? `; what it is about: ${broll!.summary}` : ""}). Shot ids you may cut to:\n${broll!.shots.map((s) => `- [${s.id}] ${s.description}${s.caption ? ` (on-screen text: "${s.caption}")` : ""}`).join("\n")}` : "",
    authorScript ? `AUTHOR SCRIPT (keep its wording and intent; split it into beats):\n${authorScript}` : "",
    `Return JSON of exactly this shape: ${shape}`,
  ].filter(Boolean).join("\n\n");
  return { system, prompt };
}

function makeAnalyze(opts: UgcOptions) {
  return async function analyze(m: Manifest, ctx: StageContext): Promise<Manifest> {
    const params = WORKFLOW_PARAMS.ugc.parse(m.params);
    const brollId = ugcFormatProfile(params) === "creator-with-broll" ? params.broll_source?.project_id : undefined;
    const broll = brollId ? await loadBrollSource(brollId, ctx.dataDir ?? opts.dataDir) : undefined;
    const format = effectiveFormat(params, broll);
    if (brollId && format !== "creator-with-broll") ctx.emit({ message: `analyze: B-roll ${brollId} has no usable clips; writing direct-to-camera instead` });
    const spec = await readSpec(opts.templateDir ?? templateDirFor(m.composition.template));
    const beatCount = Math.min(BEAT_COUNT, spec ? beatSlots(spec).length : BEAT_COUNT);
    const slots = beatSlots(spec).map((x) => x.duration_s);
    const slotS = slots.length ? Math.min(...slots) : DEFAULT_SLOT_S;
    const { system, prompt } = buildAnalyzePrompt(m, format, beatCount, params.script, slotS, broll);
    const model = opts.llmModel ?? modelsJson.llm_model;
    const prior = m.assets.find((a) => a.role === "script" && a.status === "succeeded");
    // An invalidated script whose LLM request is unchanged (same model, system prompt and prompt; retries append
    // feedback to the prompt) was invalidated by a field the script does not read (e.g. a disclosure edit under the
    // old, broader depends_on): keep it instead of re-planning (a re-plan could re-voice every beat).
    const sameRequest = !!prior && prior.input.model === model && prior.input.system_prompt === system && typeof prior.input.prompt === "string" && prior.input.prompt.startsWith(prompt);
    // A script written for another beat count (e.g. before the template changed) is re-planned.
    if (prior && (!prior.invalidated || sameRequest) && m.analysis && m.scenes.length === beatCount) {
      ctx.emit({ message: "analyze: script already valid, skipped", asset_id: prior.id, cache_hit: true, cost_usd: 0 });
      const deps = [...SCRIPT_DEPENDS] as Asset["depends_on"];
      if (!prior.invalidated && prior.depends_on.join() === deps.join()) return m;
      return { ...m, assets: m.assets.map((a) => (a.id === prior.id ? { ...a, invalidated: false, depends_on: deps } : a)) };
    }
    const fctx = falCtx(m, ctx, opts);
    let feedback = "";
    let script: Asset | undefined;
    let sb: Storyboard | undefined;
    let issues: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      ctx.throwIfAborted();
      script = await generate(
        {
          task: "llm_text",
          input: { model, system_prompt: system, prompt: prompt + feedback, temperature: 0.7, max_tokens: 3000, _slot: "script" },
          role: "script", kind: "text", depends_on: [...SCRIPT_DEPENDS],
        },
        fctx,
      );
      const text = String((script.output as { output?: string } | undefined)?.output ?? "");
      try {
        sb = parseStoryboard(text);
        issues = validateStoryboard(sb, m, format, beatCount, { shots: broll?.shots.map((s) => s.id) });
      } catch (e) {
        sb = undefined;
        issues = [`output was not valid storyboard JSON: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`];
      }
      ctx.emit({ asset_id: script.id, cache_hit: script.cache_hit, cost_usd: script.cache_hit ? 0 : script.cost_usd ?? 0, message: issues.length ? `analyze attempt ${attempt + 1}: ${issues.length} issue(s)` : "analyze: storyboard valid" });
      if (!issues.length) break;
      feedback = `\n\nYour previous answer was rejected for these reasons; fix them and return the full JSON again:\n- ${issues.join("\n- ")}`;
    }
    if (!sb || issues.length || !script) throw new Error(`analyze: storyboard failed validation after retries: ${issues.join("; ")}`);
    const scenes: Scene[] = sb.beats.map((b, i) => ({
      id: `s${i + 1}`, index: i, duration_s: beatSlots(spec)[i]?.duration_s ?? DEFAULT_SLOT_S, description: b.shot,
      params: { presenter: b.presenter, side: b.side, line: b.line, caption: b.caption, shot: b.shot, claim_ids: b.claim_ids, ...(format === "creator-with-broll" && isCutawayIndex(i, sb!.beats.length) && b.cutaway ? { cutaway: b.cutaway } : {}) },
      asset_ids: [], depends_on: [],
    }));
    return {
      ...m,
      analysis: {
        format, title: sb.title, headline: sb.headline, beat_count: beatCount, script_asset_id: script.id, llm: { endpoint_id: script.endpoint_id, model: script.input.model },
        ...(format === "creator-with-broll" && broll ? { broll: { project_id: broll.project_id, name: broll.name, shots: broll.shots.map((s) => s.id) } } : {}),
      },
      scenes,
      assets: [...m.assets.map((a) => (a.role === "script" && a.status !== "superseded" ? { ...a, status: "superseded" as const } : a)), script],
    };
  };
}

function falCtx(m: Manifest, ctx: StageContext, opts: UgcOptions, durations?: Map<string, number>): FalContext {
  return {
    projectId: m.id, manifest: m, dataDir: ctx.dataDir ?? opts.dataDir, signal: ctx.signal, transport: opts.transport, fetch: opts.fetch,
    models: { ...(modelsJson.tasks as Partial<Record<ModelTask, string>>), ...opts.models }, onProgress: (message) => ctx.emit({ message }),
    pricing: ugcPricing(durations), probe: opts.media ? (f) => opts.media!.probe(f) : undefined,
  };
}

// ---------------------------------------------------------------------------
// generate
// ---------------------------------------------------------------------------

interface Slot {
  slot: string;
  role: string;
  kind: Asset["kind"];
  endpoint_id: string;
  input: Record<string, unknown>;
  scene_id?: string;
  depends_on: string[];
  references?: string[];
}
interface Ensured {
  asset: Asset;
  supersedes?: string;
  reused: boolean;
}

export const IMAGE_SEED = 20261203;
export const VOICE_SEED = 7;

export type PresenterGender = "male" | "female";
const GENDER_WORD = /\b(?:(woman|women|female|girl|lady|she|her|hers|mother|mom|wife|daughter|sister|businesswoman)|(man|men|male|guy|boy|gentleman|he|him|his|father|dad|husband|son|brother|businessman))\b/i;

/**
 * Deterministic presenter gender from the brief's presenter description (`params.presenter`):
 * the first gendered word wins ("a woman in her 30s" -> female, "a fictional man ..." -> male); no gendered word -> male.
 * Picks the TTS voice (and the skit outfit-edit pronoun) so the voice always matches the face.
 */
export function presenterGender(description: unknown): PresenterGender {
  const m = GENDER_WORD.exec(String(description ?? ""));
  return m?.[1] ? "female" : "male";
}

/** The ElevenLabs voice for a presenter description. Skit presenters a/b are one person, so they share it. */
export function voiceFor(description: unknown, voices: { male: string; female: string } = modelsJson.voices): string {
  return voices[presenterGender(description)];
}

export function presenterPrompts(m: Manifest, format: UgcFormat): { a: string; b?: string } {
  const who = String(m.params.presenter ?? "a fictional presenter");
  const frame = "Photorealistic vertical video frame with a smartphone front-camera look. Seated at a desk, centered chest-up framing, a keyboard visible at the bottom edge, bright home office with bookshelves behind, fixed camera, soft natural window light, mouth closed, facing the camera. No text and no logos anywhere.";
  if (format === "direct-to-camera") return { a: `${who}. Wearing a plain navy henley. Warm, friendly, relaxed expression. ${frame}` };
  return {
    a: `${who}. Wearing a black baseball cap and a dark crewneck sweatshirt. Weary, slightly resigned expression. ${frame}`,
    b: `Keep the exact same person: identical face, age, hair, facial hair and skin tone, same room, same desk, same camera framing and lighting. Change only the outfit: remove the cap and put ${presenterGender(who) === "female" ? "her" : "him"} in a navy quarter-zip vest over a light grey shirt. Calm, upbeat, relaxed expression, mouth closed. No text and no logos.`,
  };
}

/** Reframe prompt for a creator photo that is not a vertical frame: extend, never re-imagine the person. */
export const CREATOR_REFRAME_PROMPT =
  "Reframe this photo as a vertical 9:16 smartphone front-camera video frame. Keep the person exactly as they are: identical face, identity, age, skin tone, hair, expression and clothing; do not beautify, restyle or replace them. Extend the background naturally around them so they sit centered, chest-up, facing the camera, with headroom above. Mouth closed. No text and no logos.";
/** Width/height within this of 9:16 is used as-is. */
const VERTICAL_TOLERANCE = 0.04;

interface CreatorCtx {
  ensure: (s: Slot) => Promise<Ensured>;
  ctx: StageContext;
  opts: UgcOptions;
  models: Record<string, string>;
  imageSeed: number;
  pdir: string;
  stats: { generated: number; reused: number };
}

/** presenter_image:a from the creator's reference image (an uploaded person or a built portrait). */
async function creatorImage(m: Manifest, creator: UgcCreator, c: CreatorCtx): Promise<Ensured> {
  const ref = m.brief.references.find((r) => r.id === creator.reference_id);
  if (!ref) throw new Error(`generate: creator reference ${creator.reference_id} is missing from the brief`);
  if (!/^inputs\//.test(ref.url) || /\.(mp4|mov|webm|m4v)$/i.test(ref.url)) throw new Error(`generate: creator reference ${ref.id} must be an uploaded image`);
  const abs = path.join(c.pdir, ref.url);
  const sha = ref.media?.sha256 ?? (await sha256File(abs));
  const w = ref.media?.width;
  const h = ref.media?.height;
  const vertical = !!w && !!h && Math.abs(w / h - 9 / 16) <= VERTICAL_TOLERANCE;
  const url = await uploadFile(abs, { dataDir: c.ctx.dataDir ?? c.opts.dataDir, transport: c.opts.transport, signal: c.ctx.signal }, ref.media?.content_type);
  if (!vertical) {
    return c.ensure({
      slot: "presenter_image:a", role: "presenter_image", kind: "image", endpoint_id: c.models.image_edit!,
      input: { prompt: CREATOR_REFRAME_PROMPT, image_urls: [url], aspect_ratio: "9:16", resolution: "1K", seed: c.imageSeed, output_format: "png", _creator_sha: sha },
      depends_on: ["params.creator"],
    });
  }
  // Already vertical: the reference itself is the presenter frame (no generation, no cost).
  const slot = "presenter_image:a";
  const input = { _slot: slot, reference_id: ref.id, sha256: sha, image_url: url };
  const hash = inputHash("local:reference", { _slot: slot, reference_id: ref.id, sha256: sha });
  const existing = live(m, "presenter_image", slot);
  if (existing && existing.status === "succeeded" && existing.input_hash === hash) {
    c.stats.reused++;
    return { asset: existing.invalidated ? { ...existing, invalidated: false } : existing, reused: true };
  }
  c.stats.generated++;
  const asset: Asset = {
    id: newAssetId("presenter_image", "a"), kind: "image", role: "presenter_image", endpoint_id: "local:reference", input, input_hash: hash,
    references: [], depends_on: ["params.creator"] as Asset["depends_on"], output_url: url, local_path: ref.url,
    media: { width: w, height: h, content_type: ref.media?.content_type }, cost_usd: 0, latency_ms: 0,
    status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false, parent_asset_id: existing?.id,
  };
  c.ctx.emit({ asset_id: asset.id, cache_hit: false, cost_usd: 0, message: `presenter_image:a: creator photo ${ref.id} used as-is` });
  return { asset, supersedes: existing?.id, reused: false };
}

function makeGenerate(opts: UgcOptions) {
  return async function generateStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    const params = WORKFLOW_PARAMS.ugc.parse(m0.params);
    const format: UgcFormat = formatOf(m0);
    const skit = format === "2015-vs-2026";
    const models = { ...(modelsJson.tasks as Record<string, string>), ...(opts.models as Record<string, string> | undefined) };
    const stt = opts.sttEndpoint ?? modelsJson.speech_to_text;
    const creator = params.creator ?? undefined;
    // One person -> one voice (skit a and b too): the creator's pick, else guessed from who they are.
    const voice = creator?.voice ?? voiceFor(creator ? creator.description ?? creator.name ?? "" : m0.params.presenter, opts.voices ?? modelsJson.voices);
    const imageSeed = opts.seeds?.image ?? IMAGE_SEED;
    const voiceSeed = opts.seeds?.voice ?? VOICE_SEED;
    let m = m0;
    if (!m.scenes.length) throw new Error("generate: no scenes (run analyze first)");

    const durations = new Map<string, number>(); // output_url -> duration of audio produced in this run (STT pricing)
    const fctx = (): FalContext => falCtx(m0, ctx, opts, durations);
    const stats = { generated: 0, reused: 0 };

    // One slot -> asset. Reuse when the desired input (after core's regeneration lineage) matches; else generate.
    async function ensure(s: Slot): Promise<Ensured> {
      const existing = live(m0, s.role, s.slot);
      const input = { ...s.input, _slot: s.slot };
      if (existing && existing.status === "succeeded" && existing.input_hash === inputHash(s.endpoint_id, lineageInput(s.endpoint_id, input, m0))) {
        stats.reused++;
        return { asset: existing.invalidated ? { ...existing, invalidated: false } : existing, reused: true };
      }
      ctx.throwIfAborted();
      const a = await generate(
        { endpoint_id: s.endpoint_id, input, role: s.role, kind: s.kind, scene_id: s.scene_id, depends_on: s.depends_on as Asset["depends_on"], references: s.references, parent_asset_id: existing?.id },
        fctx(),
      );
      if (a.output_url && a.media?.duration_s) durations.set(a.output_url, a.media.duration_s);
      if (a.cache_hit) stats.reused++;
      else stats.generated++;
      // Event cost = spent by this call (0 on a cache hit; the asset keeps the original generation cost).
      ctx.emit({ asset_id: a.id, cache_hit: a.cache_hit, cost_usd: a.cache_hit ? 0 : a.cost_usd ?? 0, message: `${s.slot}: ${a.cache_hit ? "cache hit" : `generated ${Math.round(a.latency_ms / 100) / 10}s`}` });
      return { asset: a, supersedes: existing?.id, reused: false };
    }
    const apply = (e: Ensured) => {
      const assets = m.assets.map((a) => (a.id === e.supersedes ? { ...a, status: "superseded" as const } : a.id === e.asset.id ? e.asset : a));
      m = { ...m, assets: assets.some((a) => a.id === e.asset.id) ? assets : [...assets, e.asset] };
      if (e.supersedes) m = { ...m, scenes: m.scenes.map((sc) => ({ ...sc, asset_ids: sc.asset_ids.map((x) => (x === e.supersedes ? e.asset.id : x)) })) };
    };

    // 1. presenter reference image(s). b is an edit of a (same face, other outfit/seed) for continuity.
    // A creator (uploaded person or built portrait) is used as-is when it is already a vertical frame, else reframed
    // to 9:16 by an image edit that keeps the person; never regenerated from text.
    const prompts = presenterPrompts(m0, format);
    const imgA = creator
      ? await creatorImage(m0, creator, { ensure, ctx, opts, models, imageSeed, pdir: projectRoot(m0, ctx, opts), stats })
      : await ensure({
        slot: "presenter_image:a", role: "presenter_image", kind: "image", endpoint_id: models.image_gen!,
        input: { prompt: prompts.a, aspect_ratio: "9:16", resolution: "1K", seed: imageSeed, output_format: "png" },
        depends_on: ["params.presenter", "params.format"],
      });
    apply(imgA);
    const images: Record<"a" | "b", Asset> = { a: imgA.asset, b: imgA.asset };
    if (skit) {
      const imgB = await ensure({
        slot: "presenter_image:b", role: "presenter_image", kind: "image", endpoint_id: models.image_edit!,
        input: { prompt: prompts.b!, image_urls: [imgA.asset.output_url], aspect_ratio: "9:16", resolution: "1K", seed: imageSeed, output_format: "png" },
        depends_on: [`asset:${imgA.asset.id}`, "params.presenter"], references: [imgA.asset.id],
      });
      apply(imgB);
      images.b = imgB.asset;
    }

    // 2. per beat: voice -> (transcript | clip), a few beats at a time.
    // Each beat pushes into its own `out` as assets land, so a beat that fails part-way still hands back what it paid for.
    // B-roll cutaways (creator-with-broll): the shot's clip is copied into this project; the voice plays over it.
    const wantsBroll = m0.scenes.some((sc) => (sc.params as { cutaway?: string }).cutaway);
    const brollId = params.broll_source?.project_id ?? (m0.analysis as { broll?: { project_id?: string } } | undefined)?.broll?.project_id;
    const broll = wantsBroll && brollId ? await loadBrollSource(brollId, ctx.dataDir ?? opts.dataDir) : undefined;
    const pdir = projectRoot(m0, ctx, opts);
    async function cutaway(sc: Scene, shotId: string): Promise<Ensured> {
      const slot = `broll_cutaway:${sc.id}`;
      const existing = live(m0, "broll_cutaway", slot);
      const shot = broll?.shots.find((s) => s.id === shotId);
      if (!shot) {
        // The B-roll project is gone or re-cut: keep the copy we already have for this shot.
        if (existing && existing.status === "succeeded" && existing.input.shot === shotId) return { asset: existing.invalidated ? { ...existing, invalidated: false } : existing, reused: true };
        throw new Error(`generate: B-roll shot ${shotId} of ${brollId ?? "(no B-roll project)"} has no usable clip; pick another B-roll or re-run analyze`);
      }
      const sha = await sha256File(shot.file);
      const input = { _slot: slot, source_project: broll!.project_id, source_asset: shot.asset_id, shot: shot.id, sha256: sha };
      const hash = inputHash("local:copy", input);
      if (existing && existing.status === "succeeded" && existing.input_hash === hash) {
        stats.reused++;
        return { asset: existing.invalidated ? { ...existing, invalidated: false } : existing, reused: true };
      }
      const rel = `assets/broll/${sha}${path.extname(shot.file) || ".mp4"}`;
      await fs.mkdir(path.join(pdir, "assets/broll"), { recursive: true });
      await fs.copyFile(shot.file, path.join(pdir, rel)).catch(async (e) => {
        if (!(await fs.stat(path.join(pdir, rel)).then(() => true, () => false))) throw e;
      });
      stats.generated++;
      const asset: Asset = {
        id: newAssetId("broll_cutaway", sc.id), kind: "video", role: "broll_cutaway", scene_id: sc.id, endpoint_id: "local:copy", input, input_hash: hash,
        references: [], depends_on: [`scene:${sc.id}`, "params.broll_source"] as Asset["depends_on"], output_url: null, local_path: rel,
        media: { width: shot.width, height: shot.height, duration_s: shot.duration_s, content_type: "video/mp4" }, cost_usd: 0, latency_ms: 0,
        status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false, parent_asset_id: existing?.id,
      };
      ctx.emit({ asset_id: asset.id, cache_hit: false, cost_usd: 0, message: `${slot}: B-roll ${shot.id} from ${broll!.project_id}` });
      return { asset, supersedes: existing?.id, reused: false };
    }

    const beatJobs = m0.scenes.map((sc) => async (out: Ensured[]) => {
      const p = sc.params as unknown as Pick<Beat, "presenter" | "line" | "shot" | "cutaway">;
      const vo = await ensure({
        slot: `voiceover:${sc.id}`, role: "voiceover", kind: "audio", endpoint_id: models.tts!,
        input: { text: p.line, voice, stability: p.presenter === "a" ? 0.4 : 0.55, similarity_boost: 0.75, seed: voiceSeed, output_format: "mp3_44100_128" },
        scene_id: sc.id, depends_on: [`scene:${sc.id}`, "params.presenter", "params.creator"],
      });
      out.push(vo);
      const img = images[p.presenter];
      const settled = await Promise.allSettled([
        ensure({
          slot: `transcript:${sc.id}`, role: "transcript", kind: "text", endpoint_id: stt,
          input: { audio_url: vo.asset.output_url, diarize: false, tag_audio_events: false, language_code: "eng" },
          scene_id: sc.id, depends_on: [`asset:${vo.asset.id}`], references: [vo.asset.id],
        }),
        // Lip-sync only where the creator is on camera; a cutaway beat shows B-roll under the same voice.
        p.cutaway
          ? cutaway(sc, p.cutaway)
          : ensure({
            slot: `presenter_clip:${sc.id}`, role: "presenter_clip", kind: "video", endpoint_id: models.talking_head!,
            input: { image_url: img.output_url, audio_url: vo.asset.output_url, resolution: "1080p", motion_prompt: `${p.shot} Talks straight to camera with natural lip-sync, small head movements and hand gestures. Stays seated, camera fixed, no zoom.` },
            scene_id: sc.id, depends_on: [`asset:${img.id}`, `asset:${vo.asset.id}`, `scene:${sc.id}`], references: [img.id, vo.asset.id],
          }),
      ]);
      for (const r of settled) if (r.status === "fulfilled") out.push(r.value);
      const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    });
    // Worker pool: after a failure no new beat starts, but in-flight beats (billing fal calls) are awaited.
    const limit = opts.concurrency ?? 3;
    const results: { sc: Scene; out: Ensured[]; ok: boolean }[] = [];
    const errors: unknown[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, beatJobs.length) }, async () => {
      while (next < beatJobs.length && !errors.length) {
        const i = next++;
        const out: Ensured[] = [];
        try {
          await beatJobs[i]!(out);
          results.push({ sc: m0.scenes[i]!, out, ok: true });
        } catch (e) {
          errors.push(e);
          results.push({ sc: m0.scenes[i]!, out, ok: false });
        }
      }
    }));
    for (const r of results.sort((a, b) => a.sc.index - b.sc.index)) {
      for (const e of r.out) apply(e);
      if (r.ok) m = { ...m, scenes: m.scenes.map((sc) => (sc.id === r.sc.id ? { ...sc, asset_ids: r.out.map((e) => e.asset.id) } : sc)) };
    }
    if (errors.length) {
      const first = errors.find((e) => e instanceof Error && e.name === "AbortError") ?? errors[0];
      throw withManifest(first, m);
    }
    ctx.emit({ message: `generate: ${stats.generated} generated, ${stats.reused} reused/cache`, progress: 1 });
    return m;
  };
}

function projectRoot(m: Manifest, ctx: StageContext, opts: UgcOptions): string {
  return projectDir(m.id, ctx.dataDir ?? opts.dataDir);
}

// ---------------------------------------------------------------------------
// compose
// ---------------------------------------------------------------------------

const wordsJson = (a: Asset | undefined, line: string, dur?: number, speed = 1) =>
  JSON.stringify(wordsFromTranscript(a?.output, line, dur).map((w) => (speed === 1 ? w : { w: w.w, s: Math.round((w.s / speed) * 1000) / 1000, e: Math.round((w.e / speed) * 1000) / 1000 })));
/** UGC-style speed-up for a clip that overruns its slot (audio pitch kept); beyond this the line must be shortened. */
export const MAX_FIT_SPEED = 1.35;
/** A B-roll shot shorter than its cutaway slot is slowed by up to this much, then holds its last frame. */
export const MAX_BROLL_STRETCH = 1.5;

function makeCompose(opts: UgcOptions) {
  const media = opts.media ?? ffmpegTools;
  return async function compose(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    const params = WORKFLOW_PARAMS.ugc.parse(m0.params);
    const format: UgcFormat = formatOf(m0);
    const tdir = opts.templateDir ?? templateDirFor(m0.composition.template);
    const spec = await readSpec(tdir);
    const pdir = projectRoot(m0, ctx, opts);
    if (spec && m0.scenes.length > beatSlots(spec).length) throw new Error(`compose: ${m0.scenes.length} beats but template has ${beatSlots(spec).length} slots`);
    let m = m0;
    const bindings: Record<string, string> = {};
    const vars: Record<string, VariableValue> = {};
    const analysis = (m.analysis ?? {}) as { headline?: string };
    const copy = brandScopedCopy(m.brief.approved_copy, m.brand);
    const kinds: string[] = [];
    for (const sc of m.scenes) {
      const n = sc.index + 1;
      const slot = beatSlots(spec)[sc.index];
      const shotId = (sc.params as { cutaway?: string }).cutaway;
      // compose-owned derivations (clip_fit) are rebuilt below by hash, so only the generated assets this beat uses must be fresh
      const uses = new Set(["voiceover", "transcript", shotId ? "broll_cutaway" : "presenter_clip"]);
      const stale = m.assets.filter((a) => a.invalidated && a.scene_id === sc.id && a.status !== "superseded" && a.endpoint_id !== "local:ffmpeg" && uses.has(a.role));
      if (stale.length) throw new Error(`compose: scene ${sc.id} has invalidated assets (${stale.map((a) => a.id).join(", ")}); run generate first`);
      kinds[sc.index] = shotId ? "cutaway" : "presenter";
      if (shotId) {
        // B-roll cutaway: the footage (slowed a little when short, then held) under this beat's voice-over.
        const video = live(m, "broll_cutaway", `broll_cutaway:${sc.id}`);
        const voice = live(m, "voiceover", `voiceover:${sc.id}`);
        const tr = live(m, "transcript", `transcript:${sc.id}`);
        if (!video?.local_path || !voice?.local_path) throw new Error(`compose: scene ${sc.id} is missing its B-roll clip or voice`);
        const slotS = slot?.duration_s ?? sc.duration_s;
        const voiceS = voice.media?.duration_s ?? (await media.probe(path.join(pdir, voice.local_path))).duration_s;
        const videoS = video.media?.duration_s;
        const speed = voiceS !== undefined && voiceS > slotS - 0.1 ? Math.round(Math.min(MAX_FIT_SPEED, voiceS / (slotS - 0.15)) * 1000) / 1000 : 1;
        const stretch = videoS !== undefined && videoS < slotS ? Math.round(Math.min(MAX_BROLL_STRETCH, slotS / videoS) * 1000) / 1000 : 1;
        const input = { _slot: `cutaway_fit:${sc.id}`, video_asset: video.id, video_hash: video.input_hash, voice_asset: voice.id, voice_hash: voice.input_hash, target_s: slotS, mode: "cutaway_mux_v1", speed, stretch };
        const hash = inputHash("local:ffmpeg", input);
        let fit = m.assets.find((a) => a.role === "cutaway_fit" && a.status !== "superseded" && a.input_hash === hash);
        if (fit?.invalidated) {
          const cleared = { ...fit, invalidated: false };
          m = { ...m, assets: m.assets.map((a) => (a.id === cleared.id ? cleared : a)) };
          fit = cleared;
        }
        if (!fit) {
          const id = newAssetId("cutaway_fit", sc.id);
          const rel = `assets/gen/${id}.mp4`;
          const t0 = Date.now();
          await media.muxCutaway(path.join(pdir, video.local_path), path.join(pdir, voice.local_path), path.join(pdir, rel), slotS, { speed, stretch });
          const pr = await media.probe(path.join(pdir, rel));
          const old = m.assets.find((a) => a.role === "cutaway_fit" && a.status !== "superseded" && a.input._slot === input._slot);
          const f: Asset = {
            id, kind: "video", role: "cutaway_fit", scene_id: sc.id, endpoint_id: "local:ffmpeg", input, input_hash: hash, references: [video.id, voice.id], depends_on: [`asset:${video.id}`, `asset:${voice.id}`] as Asset["depends_on"],
            output_url: null, local_path: rel, media: { width: pr.width, height: pr.height, duration_s: pr.duration_s ?? slotS, content_type: "video/mp4" }, cost_usd: 0, latency_ms: Date.now() - t0,
            status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false, parent_asset_id: old?.id,
          };
          m = { ...m, assets: [...m.assets.map((a) => (a.id === old?.id ? { ...a, status: "superseded" as const } : a)), f] };
          fit = f;
          ctx.emit({ asset_id: f.id, message: `scene ${sc.id}: B-roll ${shotId}${stretch > 1 ? ` slowed x${stretch}` : ""} under the voice-over${speed > 1 ? ` (voice x${speed})` : ""}` });
        }
        bindings[`scene_${n}_media`] = fit.id;
        vars[`caption_${n}`] = String((sc.params as { caption?: string }).caption ?? "");
        vars[`caption_${n}_words`] = wordsJson(tr, String((sc.params as { line?: string }).line ?? ""), voiceS, speed);
        continue;
      }
      const clip = live(m, "presenter_clip", `presenter_clip:${sc.id}`);
      const voice = live(m, "voiceover", `voiceover:${sc.id}`);
      const tr = live(m, "transcript", `transcript:${sc.id}`);
      if (!clip || !voice) throw new Error(`compose: scene ${sc.id} is missing its clip or voice`);
      let bound = clip;
      const slotS = slot?.duration_s ?? sc.duration_s;
      const clipS = clip.media?.duration_s;
      // Overrunning clips are sped up (video + pitch-kept audio) to end 0.1 s before the cut, then held to the slot.
      const speed = clipS !== undefined && clipS > slotS + 0.02 ? Math.round(Math.min(MAX_FIT_SPEED, clipS / (slotS - 0.1)) * 1000) / 1000 : 1;
      if (clipS !== undefined && (clipS < slotS - 0.05 || speed > 1)) {
        const input = speed > 1
          ? { _slot: `presenter_clip_fit:${sc.id}`, src_asset: clip.id, src_hash: clip.input_hash, target_s: slotS, mode: "speed_pad_v1", speed }
          : { _slot: `presenter_clip_fit:${sc.id}`, src_asset: clip.id, src_hash: clip.input_hash, target_s: slotS, mode: "pad_hold_v1" };
        const hash = inputHash("local:ffmpeg", input);
        let fit = m.assets.find((a) => a.role === "presenter_clip_fit" && a.status !== "superseded" && a.input_hash === hash);
        if (fit?.invalidated) {
          const cleared = { ...fit, invalidated: false };
          m = { ...m, assets: m.assets.map((a) => (a.id === cleared.id ? cleared : a)) };
          fit = cleared;
        }
        if (!fit) {
          const id = newAssetId("presenter_clip_fit", sc.id);
          const rel = `assets/gen/${id}.mp4`;
          if (!clip.local_path) throw new Error(`compose: clip ${clip.id} has no local file`);
          const t0 = Date.now();
          await media.padToDuration(path.join(pdir, clip.local_path), path.join(pdir, rel), slotS, speed);
          const pr = await media.probe(path.join(pdir, rel));
          const old = m.assets.find((a) => a.role === "presenter_clip_fit" && a.status !== "superseded" && a.input._slot === input._slot);
          fit = {
            id, kind: "video", role: "presenter_clip_fit", scene_id: sc.id, endpoint_id: "local:ffmpeg", input, input_hash: hash, references: [clip.id], depends_on: [`asset:${clip.id}`],
            output_url: null, local_path: rel, media: { width: pr.width, height: pr.height, duration_s: pr.duration_s ?? slotS, content_type: "video/mp4" }, cost_usd: 0, latency_ms: Date.now() - t0,
            status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false, parent_asset_id: old?.id,
          };
          const f = fit;
          m = { ...m, assets: [...m.assets.map((a) => (a.id === old?.id ? { ...a, status: "superseded" as const } : a)), f] };
          ctx.emit({ asset_id: f.id, message: `scene ${sc.id}: clip ${clipS.toFixed(2)}s ${speed > 1 ? `sped up x${speed} and ` : ""}held to slot ${slotS}s` });
        }
        bound = fit;
      }
      bindings[`scene_${n}_media`] = bound.id;
      if (clipS !== undefined && clipS / speed > slotS + 0.05) ctx.emit({ message: `scene ${sc.id}: clip ${clipS.toFixed(2)}s overruns its ${slotS}s slot even at x${speed}; the template trims it (shorten the line)` });
      vars[`caption_${n}`] = String((sc.params as { caption?: string }).caption ?? "");
      // Word-level captions: speech-to-text timings, highlighted word by word in the template.
      vars[`caption_${n}_words`] = wordsJson(tr, String((sc.params as { line?: string }).line ?? ""), voice.media?.duration_s, speed);
    }
    m = { ...m, scenes: m.scenes.map((sc) => ({ ...sc, duration_s: beatSlots(spec)[sc.index]?.duration_s ?? sc.duration_s, asset_ids: [...new Set([...sc.asset_ids.filter((id) => m.assets.find((a) => a.id === id)?.status !== "superseded"), ...(bindings[`scene_${sc.index + 1}_media`] ? [bindings[`scene_${sc.index + 1}_media`]!] : [])])] })) };

    vars.format = TEMPLATE_FORMAT[format];
    vars.scene_kinds = kinds.map((k) => k ?? "presenter").join(",");
    vars.headline = format === "2015-vs-2026" ? SKIT_HEADLINE : (analysis.headline ?? copy.headline);
    if (format === "2015-vs-2026") {
      vars.year_then = "2015";
      vars.year_now = "2026";
    }
    if (copy.subhead) vars.subhead = copy.subhead;
    vars.cta_text = copy.cta_text;
    if (copy.cta_url) vars.cta_url = copy.cta_url;
    if (copy.offer) vars.offer = copy.offer;
    // One short line on screen. An approved disclosure that already says "AI" is used as written; otherwise the
    // standard badge (prefixing it onto the brief's sentence read as a repeated, two-line disclosure).
    // Built creator: "AI-generated presenter"; an uploaded real person: "AI-generated video" (never "fictional").
    vars.disclosure = ugcDisclosureText(params, copy.disclosure);
    // Product insert + end card copy come from approved_copy.extra (contracts: brief copy only); unset keys keep
    // the template's illustrative defaults.
    for (const k of ["payroll_title", "payroll_amount", "payroll_meta", "payroll_status", "end_line", "end_tagline"]) {
      const v = copy.extra?.[k];
      if (typeof v === "string" && v) vars[k] = v;
    }

    // Template declares its variables: strict render rejects anything else, so keep only declared ones.
    const declared = spec ? new Set(spec.variables.map((v) => v.id)) : undefined;
    const keep = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([k]) => !declared || declared.has(k)));
    const template_hash = await hashDir(tdir);
    ctx.emit({ message: `compose: ${Object.keys(bindings).length} media bindings, template ${template_hash.slice(0, 8)}`, progress: 1 });
    return {
      ...m,
      composition: { ...m.composition, template_hash, variables: { ...m.composition.variables, ...keep(vars) } as Record<string, VariableValue>, bindings: keep(bindings) as Record<string, string>, updated_at: new Date().toISOString() },
    };
  };
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

function makeRender(opts: UgcOptions) {
  return async function renderStage(m0: Manifest, ctx: StageContext): Promise<Manifest> {
    let manifest = m0;
    const tdir = opts.templateDir ?? templateDirFor(m0.composition.template);
    for (const aspect of ctx.aspects) {
      ctx.throwIfAborted();
      const bundle = await buildBundle({ manifest, aspect, dataDir: ctx.dataDir ?? opts.dataDir, templateDir: tdir, brandDir: opts.brandDir ?? defaultBrandDir(), fetch: opts.fetch, signal: ctx.signal });
      const res = await render(bundle, { fps: 30, quality: opts.quality ?? "standard" }, {
        manifest, dataDir: ctx.dataDir ?? opts.dataDir, backend: opts.backend, transport: opts.transport, fetch: opts.fetch, signal: ctx.signal, run: opts.runCommand, onProgress: (message) => ctx.emit({ message: `${aspect}: ${message}` }),
      });
      manifest = res.manifest;
      // The record render() returned: a reused render is not the last one in manifest.renders.
      ctx.emit({ render_id: res.record.id, message: `rendered ${aspect}` });
    }
    return manifest;
  };
}

// ---------------------------------------------------------------------------

export function createUgcDefinition(opts: UgcOptions = {}): PipelineDefinition {
  const generateStage = makeGenerate(opts);
  return definePipeline({
    id: "ugc",
    workflow: "ugc",
    stages: {
      analyze: makeAnalyze(opts), generate: generateStage, compose: makeCompose(opts), render: makeRender(opts),
      // QA: watch each render (vision + rubric) for caption legibility; reports only (no auto-fix here).
      review: createReviewStage({ dataDir: opts.dataDir, transport: opts.transport, target: (m, aspect) => compositionReviewTarget(m, aspect, opts.templateDir) }),
    },
    // Regenerate one asset, then rebuild its dependants in the same call (contracts section 7).
    async regenerate(m, assetId, ctx) {
      const r = await regenerateAsset(m, assetId, {
        dataDir: ctx.dataDir ?? opts.dataDir, signal: ctx.signal, transport: opts.transport, fetch: opts.fetch, models: { ...(modelsJson.tasks as Partial<Record<ModelTask, string>>), ...opts.models },
        onProgress: (message) => ctx.emit({ message }), pricing: ugcPricing(), probe: opts.media ? (f) => opts.media!.probe(f) : undefined,
      });
      ctx.emit({ asset_id: r.asset.id, cache_hit: false, cost_usd: r.asset.cost_usd ?? 0, message: `regenerated ${assetId} -> ${r.asset.id}` });
      // If rebuilding dependants fails, the error carries a manifest with the new (paid) asset for the caller to persist.
      try {
        return await generateStage(r.manifest, ctx);
      } catch (e) {
        throw withManifest(e, r.manifest);
      }
    },
  });
}

/** Default on-screen synthetic-media disclosure for UGC renders. */
export const UGC_DISCLOSURE = UGC_DISCLOSURES.fictional;

export interface VoiceOption {
  id: string;
  gender: "male" | "female" | "neutral";
  label: string;
}
/** Creator voice choices (models.json voice_catalog): the studio's voice select. */
export const VOICE_CATALOG = modelsJson.voice_catalog.voices as VoiceOption[];
/** Image model + its estimated price per portrait (built-creator candidates). */
export const PORTRAIT_ENDPOINT = modelsJson.tasks.image_gen;
export const PORTRAIT_USD = (modelsJson.pricing_usd as unknown as Record<string, { usd: number }>)[modelsJson.tasks.image_gen]?.usd ?? 0.08;

export function createUgcPipeline(opts: UgcOptions = {}) {
  return asPipeline(createUgcDefinition(opts), { dataDir: opts.dataDir });
}

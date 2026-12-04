/**
 * Review stage (node-only): watches each aspect's newest render and stores a RenderQa on its RenderRecord.
 *
 *  1. Samples frames every 0.5 s plus the workflow's beats (text reveals, scene cuts) with ffmpeg.
 *  2. Deterministic pre-check (free): for text boxes the pipeline knows (frame px + visible window), the contrast of
 *     the text colour against the rendered pixels behind it.
 *  3. Vision QA: the frames as contact sheets → `openrouter/router/vision` with a strict rubric, JSON issues back.
 *     Cached by input hash (same frames = same answer, no second call). One call per aspect, ~$0.002–0.01.
 *  2b. Layout check (free): the render's composed HTML in headless Chrome (node/layout-check.ts): text overflowing
 *     its shape, text / logo / CTA off the frame, text over the product or the logo. Source "layout", high when settled.
 *  4. When a high-severity legibility/logo issue is found and the pipeline gave a `fix`, it is applied once
 *     (composition-only, local re-render) and the new render is reviewed again; what is left is reported, no loop.
 *
 * Env: RIPPLE_QA=off skips the stage; RIPPLE_QA=contrast runs only the free deterministic check;
 * RIPPLE_QA_LAYOUT=off skips the layout check; RIPPLE_QA_MODEL overrides the vision model; RIPPLE_QA_AUTOFIX=off reports without fixing; RIPPLE_QA_FORCE=1 re-reviews.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { inputHash } from "../hash";
import { contrastOfLuminance, relLuminance, type Rect } from "../legibility";
import { QA_SYSTEM, blockingIssues, inkIssues, needsLegibilityFix, parseVisionQa, policySeverity, qaPrompt, qaSampleTimes, type QaInkCheck, type QaIssue, type RenderQa } from "../qa";
import { layoutCheck } from "./layout-check";
import { ASPECTS, type AspectRatio, type Manifest, type RenderRecord } from "../schema";
import { readCacheEntry, writeCacheEntry } from "./cache";
import { templateDirFor } from "./bundle";
import { getTransport, stripPrivateKeys, uploadFile, type FalTransport } from "./fal";
import { probeMedia, runTool } from "./media";
import { dataDir as resolveDataDir, projectDir } from "./paths";
import type { StageContext, StageFn } from "./runner";

export const QA_ENDPOINT = "openrouter/router/vision";
/** Same family as the STM analyze stage (pipelines/static-to-motion/models.json llm_vision.model). */
export const QA_DEFAULT_MODEL = "google/gemini-3.8-flash";
/** Rough per-call cost when the reply carries no usage.cost (a few sheets of images + short JSON). */
export const QA_CALL_ESTIMATE_USD = 0.01;

/** A text (or logo) box the pipeline placed: frame px at the render's native size, visible over [from, to). */
export interface QaTextBox {
  element: string;
  rect: Rect;
  /** Text colour as rendered (#rrggbb). */
  color: string;
  from: number;
  to: number;
  /** Logos / graphics: the WCAG non-text target (3:1) instead of 4.5:1. */
  graphic?: boolean;
  /** Large display type (headline): 3:1 instead of 4.5:1. */
  large?: boolean;
}

export interface ReviewTarget {
  /** Extra sample times (text reveals, cuts) on top of the 0.5 s grid. */
  beats?: number[];
  /** What should be on screen, for the rubric ("Headline: …; Subhead: …; Rippling logo top-left"). */
  context?: string;
  boxes?: QaTextBox[];
  /** Planned ink vs backing colour checks (free, no frames): see qa.ts inkIssues. */
  inks?: QaInkCheck[];
}

export interface ReviewStageOptions {
  dataDir?: string;
  transport?: FalTransport;
  /** Vision endpoint + model (default openrouter/router/vision + QA_DEFAULT_MODEL / env RIPPLE_QA_MODEL). */
  endpoint_id?: string;
  model?: string;
  /** What to look for in one aspect's render. */
  target(m: Manifest, aspect: AspectRatio, rec: RenderRecord): ReviewTarget | Promise<ReviewTarget>;
  /**
   * Apply the strongest legibility treatment for `aspect` and re-render it (composition-only, no paid generation).
   * Returns the manifest with the new render appended, or undefined when nothing can be done.
   */
  fix?(m: Manifest, aspect: AspectRatio, qa: RenderQa, ctx: StageContext): Promise<{ manifest: Manifest; applied: string } | undefined>;
  /** Off / contrast-only / full; default from env RIPPLE_QA. */
  mode?: QaMode;
  /** Process spawning for ffmpeg (tests). */
  run?: typeof runTool;
  /** Re-review renders that already have a QA result (default env RIPPLE_QA_FORCE=1). */
  force?: boolean;
  /** Run the headless-browser layout check (default: on unless env RIPPLE_QA_LAYOUT=off). */
  layout?: boolean;
  /** Free checks only (contrast + layout), never the vision model: design-doc projects. */
  layoutOnly?: boolean;
}

export const layoutEnabled = (o: { layout?: boolean }) => o.layout ?? !["off", "0", "false", "no"].includes((process.env.RIPPLE_QA_LAYOUT ?? "").toLowerCase());

export type QaMode = "off" | "contrast" | "full";
export function qaMode(env = process.env.RIPPLE_QA): QaMode {
  const v = (env ?? "").trim().toLowerCase();
  if (["off", "0", "false", "no", "skip"].includes(v)) return "off";
  if (v === "contrast" || v === "cheap") return "contrast";
  return "full";
}

const ffmpeg = () => process.env.HYPERFRAMES_FFMPEG_PATH ?? "ffmpeg";

/** Sheet layout per aspect: frame width in the sheet and columns (2 rows per sheet). */
function sheetLayout(aspect: AspectRatio) {
  const { width, height } = ASPECTS[aspect];
  const fw = aspect === "9:16" ? 400 : 440;
  return { fw, fh: Math.round((fw * height) / width / 2) * 2, cols: 4, rows: 2 };
}

/** Extract frames at `times` (s) as JPEGs scaled to width `w` (one ffmpeg call per frame: exact seeks). */
export async function extractFrames(video: string, times: number[], outDir: string, w: number, run = runTool): Promise<string[]> {
  await fs.mkdir(outDir, { recursive: true });
  const out: string[] = [];
  for (const [i, t] of times.entries()) {
    const f = path.join(outDir, `f${String(i).padStart(3, "0")}.jpg`);
    const r = await run(ffmpeg(), ["-y", "-v", "error", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", `scale=${w}:-2`, "-q:v", "3", f]);
    if (r.code !== 0) throw new Error(`ffmpeg frame @${t}s failed: ${r.stderr.slice(-300)}`);
    out.push(f);
  }
  return out;
}

/** Tile frames into sheets of cols×rows (dark gutter). Returns sheet paths. */
export async function tileSheets(frames: string[], outPrefix: string, cols: number, rows: number, run = runTool): Promise<string[]> {
  const per = cols * rows;
  const sheets: string[] = [];
  for (let s = 0; s * per < frames.length; s++) {
    const chunk = frames.slice(s * per, (s + 1) * per);
    const listDir = path.dirname(chunk[0]!);
    // ffmpeg image2 sequence from a renumbered copy (tile needs a contiguous pattern).
    const seqDir = path.join(listDir, `sheet${s}`);
    await fs.rm(seqDir, { recursive: true, force: true });
    await fs.mkdir(seqDir, { recursive: true });
    for (const [i, f] of chunk.entries()) await fs.copyFile(f, path.join(seqDir, `${String(i).padStart(3, "0")}.jpg`));
    const r2 = Math.ceil(chunk.length / cols);
    const out = `${outPrefix}-${s + 1}.jpg`;
    const r = await run(ffmpeg(), ["-y", "-v", "error", "-framerate", "1", "-i", path.join(seqDir, "%03d.jpg"), "-vf", `tile=${cols}x${Math.min(rows, r2)}:padding=6:margin=6:color=0x202020`, "-frames:v", "1", "-q:v", "3", out]);
    if (r.code !== 0) throw new Error(`ffmpeg tile failed: ${r.stderr.slice(-300)}`);
    sheets.push(out);
  }
  return sheets;
}

/** Raw RGB24 of the frame at `t`, at the video's native size. */
export async function frameRgb(video: string, t: number, w: number, h: number): Promise<Buffer> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg(), ["-v", "error", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", `scale=${w}:${h}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (b: Buffer) => chunks.push(b));
    p.stderr.on("data", (b) => (err += b));
    p.on("error", reject);
    p.on("close", (code) => {
      const buf = Buffer.concat(chunks);
      if (code !== 0 || buf.length < w * h * 3) reject(new Error(`ffmpeg raw frame @${t}s failed: ${err.slice(-200)}`));
      else resolve(buf);
    });
  });
}

/**
 * Contrast of text of colour `text` inside `rect` of a rendered frame: pixels close to the text colour are the type
 * (and its anti-aliasing); the rest is the ground behind it. Returns the worst-case ratio against the ground's
 * 10th / 90th luminance percentile, or undefined when the box holds almost no text-coloured pixels (not shown).
 */
export function renderedTextContrast(rgb: Buffer, w: number, h: number, rect: Rect, text: string, otherInks: string[] = []): { contrast: number; ink: number } | undefined {
  const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) as [number, number, number];
  const [tr, tg, tb] = hex(text);
  // Other text colours on screen (e.g. the headline's last line reaching into the subhead's box) are not ground.
  const others = otherInks.filter((c) => c.toLowerCase() !== text.toLowerCase()).map(hex);
  const isInk = (i: number) => Math.abs(rgb[i]! - tr) + Math.abs(rgb[i + 1]! - tg) + Math.abs(rgb[i + 2]! - tb) < 60;
  let x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
  let x1 = Math.min(w, Math.ceil(rect.x + rect.w)), y1 = Math.min(h, Math.ceil(rect.y + rect.h));
  // The box is an estimate: tighten it to where text-coloured pixels actually are (plus a small margin), so the
  // ground is what sits right behind the letters.
  // Text block = the first run of ink rows; a gap of ≥ 28 px without ink ends it (dark scenery further down that
  // happens to match the ink colour is not text).
  let iy0 = Infinity, iy1 = -1, ix0 = Infinity, ix1 = -1;
  for (let y = y0; y < y1; y += 2) {
    if (iy1 >= 0 && y - iy1 >= 28) break;
    for (let x = x0; x < x1; x += 2)
      if (isInk((y * w + x) * 3)) { iy0 = Math.min(iy0, y); iy1 = Math.max(iy1, y); ix0 = Math.min(ix0, x); ix1 = Math.max(ix1, x); }
  }
  if (iy1 < 0) return undefined;
  const mg = 10;
  [x0, y0, x1, y1] = [Math.max(x0, ix0 - mg), Math.max(y0, iy0 - mg), Math.min(x1, ix1 + mg), Math.min(y1, iy1 + mg)];
  const ground: number[] = [];
  let ink = 0, n = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 60000)));
  for (let y = y0; y < y1; y += step)
    for (let x = x0; x < x1; x += step) {
      const i = (y * w + x) * 3;
      const d = Math.abs(rgb[i]! - tr) + Math.abs(rgb[i + 1]! - tg) + Math.abs(rgb[i + 2]! - tb);
      n++;
      if (d < 60) ink++;
      else if (d > 150 && !others.some(([r, g, b]) => Math.abs(rgb[i]! - r) + Math.abs(rgb[i + 1]! - g) + Math.abs(rgb[i + 2]! - b) < 90)) ground.push(relLuminance([rgb[i]!, rgb[i + 1]!, rgb[i + 2]!]));
    }
  if (!n || ink / n < 0.01 || ground.length < 20) return undefined;
  ground.sort((a, b) => a - b);
  const q = (p: number) => ground[Math.round(p * (ground.length - 1))]!;
  const lt = relLuminance([tr, tg, tb]);
  return { contrast: Math.min(contrastOfLuminance(lt, q(0.1)), contrastOfLuminance(lt, q(0.9))), ink: ink / n };
}

/** Deterministic check of known text boxes at one settled time each (the middle of the box's visible window). */
export async function contrastIssues(video: string, aspect: AspectRatio, boxes: QaTextBox[]): Promise<QaIssue[]> {
  const { width, height } = ASPECTS[aspect];
  const issues: QaIssue[] = [];
  const frames = new Map<number, Buffer>();
  for (const b of boxes) {
    const t = Math.round(((b.from + b.to) / 2) * 100) / 100;
    if (!frames.has(t)) frames.set(t, await frameRgb(video, t, width, height));
    const r = renderedTextContrast(frames.get(t)!, width, height, b.rect, b.color, boxes.map((x) => x.color));
    if (!r) continue;
    const target = b.graphic || b.large ? 3 : 4.5;
    if (r.contrast >= target) continue;
    const severity = r.contrast < (b.graphic || b.large ? 1.8 : 2.5) ? "high" : "medium";
    issues.push({
      t, t_end: Math.round(b.to * 100) / 100, element: b.element, kind: b.graphic ? "logo" : "legibility", severity, source: "contrast",
      note: `contrast ${r.contrast.toFixed(2)}:1 against the ground behind it (target ${target}:1)`,
    });
  }
  return issues;
}

function replyText(data: unknown): string {
  const d = data as { output?: unknown; text?: unknown } | undefined;
  if (typeof d?.output === "string") return d.output;
  if (typeof d?.text === "string") return d.text;
  if (typeof data === "string") return data;
  throw new Error("vision reply has no text output");
}

/** Review one render. Never throws for QA problems: a failed review returns status "failed" with the error. */
export async function reviewRender(m: Manifest, rec: RenderRecord, target: ReviewTarget, o: Omit<ReviewStageOptions, "target" | "fix"> & { signal?: AbortSignal; onProgress?: (msg: string) => void }): Promise<RenderQa> {
  const mode = o.mode ?? qaMode();
  const checked_at = new Date().toISOString();
  if (mode === "off") return { status: "skipped", checked_at, frames: [], issues: [], sheets: [], cost_usd: 0 };
  const pdir = projectDir(m.id, o.dataDir);
  if (!rec.local_path) return { status: "failed", checked_at, frames: [], issues: [], sheets: [], cost_usd: 0, error: "render has no local file" };
  const video = path.join(pdir, rec.local_path);
  let deterministic: QaIssue[] = [];
  try {
    const duration = rec.output?.video.duration ?? (await probeMedia(video)).duration_s ?? 10;
    const frames = qaSampleTimes(duration, target.beats ?? []);
    const issues: QaIssue[] = [...inkIssues(target.inks ?? []), ...(target.boxes?.length ? await contrastIssues(video, rec.aspect, target.boxes) : [])];
    if (layoutEnabled(o)) {
      const lc = await layoutCheck(pdir, rec, frames, o.run);
      if (lc.error) o.onProgress?.(`QA ${rec.aspect}: layout check skipped (${lc.error.slice(0, 160)})`);
      else o.onProgress?.(`QA ${rec.aspect}: layout check, ${lc.issues.length} issue${lc.issues.length === 1 ? "" : "s"} on ${lc.samples.length} frames`);
      issues.push(...lc.issues);
    }
    for (const i of issues) if (i.source !== "layout") i.severity = policySeverity(i); // layout: severity = persistence
    if (mode === "contrast") return { status: issues.some((i) => i.severity !== "low") ? "issues" : "pass", checked_at, frames, issues, sheets: [], cost_usd: 0 };
    deterministic = issues;

    const lay = sheetLayout(rec.aspect);
    const work = path.join(pdir, "qa", rec.id);
    const frameFiles = await extractFrames(video, frames, path.join(work, "frames"), lay.fw, o.run);
    const sheets = await tileSheets(frameFiles, path.join(work, "sheet"), lay.cols, lay.rows, o.run);
    o.onProgress?.(`QA ${rec.aspect}: ${frames.length} frames on ${sheets.length} sheet(s)`);
    const urls: string[] = [];
    for (const s of sheets) urls.push(await uploadFile(s, { dataDir: o.dataDir, transport: o.transport, signal: o.signal }, "image/jpeg"));
    const endpoint_id = o.endpoint_id ?? QA_ENDPOINT;
    const model = o.model ?? process.env.RIPPLE_QA_MODEL ?? QA_DEFAULT_MODEL;
    const input = {
      model, temperature: 0, max_tokens: 4000, reasoning: true,
      system_prompt: QA_SYSTEM,
      prompt: qaPrompt({ frames, sheets: sheets.length, cols: lay.cols, aspect: rec.aspect, context: target.context }),
      image_urls: urls,
    };
    const root = resolveDataDir(o.dataDir);
    let cost = 0;
    let cache_hit = false;
    let parsed: ReturnType<typeof parseVisionQa> | undefined;
    let lastErr: unknown;
    // A reply that is not valid JSON is retried once (new cache key) and never cached.
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      const keyed = attempt ? { ...input, _attempt: attempt } : input;
      const hash = inputHash(endpoint_id, keyed);
      const hit = await readCacheEntry(hash, root);
      let data: unknown;
      let paid = 0;
      if (hit?.output !== undefined && !hit.provisional) {
        data = hit.output;
      } else {
        if (o.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        const res = await getTransport(o).subscribe(endpoint_id, { input: stripPrivateKeys(keyed), signal: o.signal });
        data = res.data;
        const usage = (data as { usage?: { cost?: unknown } })?.usage;
        paid = typeof usage?.cost === "number" ? usage.cost : QA_CALL_ESTIMATE_USD;
        cost += paid;
      }
      try {
        parsed = parseVisionQa(replyText(data), { duration, frames });
        if (paid) await writeCacheEntry({ endpoint_id, input_hash: hash, output_url: null, output: data, cost_usd: paid, created_at: checked_at }, root);
        else cache_hit = true;
      } catch (e) {
        lastErr = e;
        o.onProgress?.(`QA ${rec.aspect}: unreadable vision reply${attempt ? "" : ", retrying"}`);
      }
    }
    if (!parsed) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    const all = [...issues, ...parsed.issues].sort((a, b) => a.t - b.t);
    return {
      status: all.some((i) => i.severity !== "low") ? "issues" : "pass",
      checked_at, endpoint_id, model, frames, issues: all, cost_usd: cost, cache_hit, summary: parsed.summary,
      sheets: sheets.map((s) => path.relative(pdir, s).split(path.sep).join("/")),
    };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    const error = e instanceof Error ? e.message.slice(0, 400) : String(e);
    // The vision call failed but the free checks found problems: report them (the render still needs work).
    if (deterministic.some((i) => i.severity !== "low")) return { status: "issues", checked_at, frames: [], issues: deterministic, sheets: [], cost_usd: 0, error: `vision QA: ${error}` };
    return { status: "failed", checked_at, frames: [], issues: [], sheets: [], cost_usd: 0, error };
  }
}

const setQa = (m: Manifest, id: string, qa: RenderQa): Manifest => ({ ...m, renders: m.renders.map((r) => (r.id === id ? { ...r, qa } : r)) });

/** Newest succeeded render per aspect. */
export function latestRender(m: Manifest, aspect: AspectRatio): RenderRecord | undefined {
  return [...m.renders].reverse().find((r) => r.aspect === aspect && r.status === "succeeded");
}

/**
 * The generic review stage: QA the newest render of each requested aspect (skipping ones already reviewed), apply
 * the pipeline's legibility fix once when a high-severity legibility issue shows, re-review, and report.
 */
export function createReviewStage(o: ReviewStageOptions): StageFn {
  return async (m0, ctx) => {
    let m = m0;
    const asked = o.mode ?? qaMode();
    const mode: QaMode = o.layoutOnly && asked === "full" ? "contrast" : asked;
    if (mode === "off") {
      ctx.emit({ message: "QA off (RIPPLE_QA=off)" });
      return m;
    }
    const autofix = !["off", "0", "false", "no"].includes((process.env.RIPPLE_QA_AUTOFIX ?? "").toLowerCase());
    const common = { ...o, mode, dataDir: o.dataDir ?? ctx.dataDir, signal: ctx.signal, onProgress: (message: string) => ctx.emit({ message }) };
    for (const aspect of ctx.aspects) {
      ctx.throwIfAborted();
      const rec = latestRender(m, aspect);
      if (!rec) continue;
      if (rec.qa && rec.qa.status !== "failed" && rec.qa.status !== "skipped" && !(o.force ?? process.env.RIPPLE_QA_FORCE === "1")) {
        ctx.emit({ render_id: rec.id, cache_hit: true, message: `QA ${aspect}: already reviewed (${rec.qa.status})` });
        continue;
      }
      let qa = await reviewRender(m, rec, await o.target(m, aspect, rec), common);
      m = setQa(m, rec.id, qa);
      ctx.emit({ render_id: rec.id, cost_usd: qa.cache_hit ? 0 : qa.cost_usd, cache_hit: qa.cache_hit, message: `QA ${aspect}: ${describe(qa)}` });
      if (autofix && o.fix && needsLegibilityFix(qa)) {
        // The fix is best-effort: a failed re-render is reported, never fails the run.
        let fixed: Awaited<ReturnType<NonNullable<ReviewStageOptions["fix"]>>>;
        try {
          fixed = await o.fix(m, aspect, qa, ctx);
        } catch (e) {
          if (e instanceof Error && e.name === "AbortError") throw e;
          ctx.emit({ message: `QA ${aspect}: automatic fix failed (${e instanceof Error ? e.message.slice(0, 200) : String(e)}); issues reported as is` });
          fixed = undefined;
        }
        if (fixed) {
          m = fixed.manifest;
          const next = latestRender(m, aspect);
          if (next && next.id !== rec.id) {
            m = setQa(m, rec.id, { ...qa, fixed_by: next.id });
            qa = await reviewRender(m, next, await o.target(m, aspect, next), common);
            qa = { ...qa, fix: { applied: fixed.applied, from_render_id: rec.id } };
            m = setQa(m, next.id, qa);
            ctx.emit({ render_id: next.id, cost_usd: qa.cache_hit ? 0 : qa.cost_usd, cache_hit: qa.cache_hit, message: `QA ${aspect} after ${fixed.applied}: ${describe(qa)}` });
          }
        }
      }
      // High issues left after the (single) fix attempt block approval until someone overrides.
      const final = latestRender(m, aspect);
      if (final?.qa) {
        const high = blockingIssues(final.qa);
        m = setQa(m, final.id, { ...final.qa, blocking: final.qa.status === "issues" && high.length > 0 });
        if (high.length && final.qa.status === "issues") ctx.emit({ render_id: final.id, message: `QA ${aspect}: needs work (${high.length} high: ${[...new Set(high.map((i) => i.element))].slice(0, 4).join(", ")})` });
      }
    }
    return m;
  };
}

function describe(qa: RenderQa): string {
  if (qa.status === "failed") return `could not run (${qa.error})`;
  if (qa.status === "skipped") return "skipped";
  const n = qa.issues.filter((i) => i.severity !== "low").length;
  return n ? `${n} issue${n > 1 ? "s" : ""} (${qa.issues.filter((i) => i.severity === "high").length} high)` : "pass";
}

/**
 * Generic review target from the composition (B-roll, UGC and any template): beats at each scene's entrance and
 * middle (template.json), and the on-screen copy = the composition's plain string variables (captions, overlays,
 * titles), so the rubric knows what text to expect. No text boxes: the free contrast check needs pipeline geometry.
 */
export async function compositionReviewTarget(m: Manifest, aspect: AspectRatio, templateDir?: string): Promise<ReviewTarget> {
  const beats: number[] = [];
  const copy: string[] = [];
  try {
    const spec = JSON.parse(await fs.readFile(path.join(templateDir ?? templateDirFor(m.composition.template), "template.json"), "utf8")) as {
      scenes?: { start_s: number; duration_s: number }[];
      variables?: { id: string; type: string; label?: string; media?: boolean }[];
    };
    for (const s of spec.scenes ?? []) beats.push(s.start_s + 0.6, s.start_s + s.duration_s / 2);
    const vals = { ...m.composition.variables, ...(m.composition.aspect_overrides[aspect] ?? {}) };
    for (const v of spec.variables ?? []) {
      const val = vals[v.id];
      if (v.type !== "string" || v.media || typeof val !== "string" || !val.trim()) continue;
      if (/_(words|src|side|json)$/.test(v.id) || /^[[{#]/.test(val.trim()) || /^assets\//.test(val)) continue;
      copy.push(`${v.label ?? v.id}: "${val.replace(/\*/g, "").slice(0, 120)}"`);
    }
  } catch {
    /* template unreadable: grid only */
  }
  return { beats, context: copy.length ? `${copy.slice(0, 24).join("; ")}; ${m.brand.name} logo on the end card` : undefined };
}

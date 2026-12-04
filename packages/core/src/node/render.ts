/**
 * Render client. Backend from ctx.backend, else env RIPPLE_RENDER=local|agent|endpoint (default local;
 * RIPPLE_RENDER=agent opts into the fal Agent).
 *  - endpoint: upload the bundle zip to fal storage, call resolveModel("render") through the queue.
 *  - local (default): `npx hyperframes@0.9.13 render` on the unzipped build
 *    folder (contracts §5).
 *  - agent (RIPPLE_RENDER=agent): Hyperframes in the fal Agent sandbox (render-agent.ts). Variables are validated locally first.
 *    There is no fallback: 429 fails as `agent_rate_limited`, every other agent failure (403, timeout, a
 *    question/approval, wrong video count, ffprobe mismatch, sandbox render error) as `agent_render_failed`, with
 *    the reason in error.details. Only a transient network error is retried, once.
 * All append a RenderRecord to manifest.renders and return the same RenderOutput shape.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../hash";
import { resolveModel } from "../models";
import { ASPECTS, RenderInput, renderVariant, RenderOutput, type Manifest, type RenderErrorType, type RenderFormat, type RenderInputArg, type RenderQuality, type RenderRecord, type VariableValue } from "../schema";
import type { Bundle } from "./bundle";
import { abortError, downloadTo, getTransport, uploadFile, type FalTransport } from "./fal";
import { projectDir } from "./paths";
import { AgentRenderError, parseComposition, renderViaAgent, validateVariables, type AgentFalClient } from "./render-agent";

export const HYPERFRAMES_VERSION = "0.9.13";

export interface RenderOptions {
  composition?: string;
  fps?: 24 | 30 | 60;
  quality?: RenderQuality;
  format?: RenderFormat;
  /** Defaults to bundle.variables. */
  variables?: Record<string, VariableValue>;
  width?: number;
  height?: number;
  strict_variables?: boolean;
  /** Reuse an existing succeeded render with the same bundle_hash and input (default true). */
  reuse?: boolean;
  /**
   * Poster frame (renders/<id>.jpg): "early" (default, ~1 s in: a video's opening) or "end" (the settled last frame).
   * Design projects pass "end": their last frame IS the static ad, so the poster must never catch an entrance mid-way.
   */
  poster?: "early" | "end";
}

export type RunCommand = (cmd: string, args: string[], o: { cwd: string; signal?: AbortSignal; onLine?: (l: string) => void }) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface RenderContext {
  manifest: Manifest;
  dataDir?: string;
  backend?: RenderBackend;
  /** fal Agent client override (tests); default createAgentFalClient() (FAL_AGENT_KEY, else FAL_KEY). */
  agentClient?: AgentFalClient;
  /** fal Agent deadline (default 15 min); past it the agent render falls back to local. */
  agentTimeoutMs?: number;
  transport?: FalTransport;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  /** Override process spawning (tests). */
  run?: RunCommand;
  /** Override the render app id (else resolveModel("render")). */
  endpointId?: string;
}

export class RenderFailedError extends Error {
  constructor(public record: RenderRecord, message: string) {
    super(message);
    this.name = "RenderFailedError";
  }
}

export const defaultRun: RunCommand = (cmd, args, o) =>
  new Promise((resolve, reject) => {
    // Without these the CLI phones home, may auto-install a newer version and costs ~70 s
    // of timeouts offline. Caller env still wins.
    const env = { HYPERFRAMES_NO_UPDATE_CHECK: "1", HYPERFRAMES_NO_AUTO_INSTALL: "1", HYPERFRAMES_NO_TELEMETRY: "1", ...process.env };
    const p = spawn(cmd, args, { cwd: o.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const feed = (b: Buffer, which: "o" | "e") => {
      const s = b.toString();
      if (which === "o") stdout += s;
      else stderr += s;
      if (o.onLine) for (const l of s.split("\n")) if (l.trim()) o.onLine(l.trim());
    };
    p.stdout.on("data", (b) => feed(b, "o"));
    p.stderr.on("data", (b) => feed(b, "e"));
    const onAbort = () => p.kill("SIGTERM");
    o.signal?.addEventListener("abort", onAbort, { once: true });
    p.on("error", reject);
    p.on("close", (code) => {
      o.signal?.removeEventListener("abort", onAbort);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

export type RenderBackend = "endpoint" | "local" | "agent";

/** RIPPLE_RENDER=agent|endpoint, else the local Hyperframes CLI. */
export function renderBackend(): RenderBackend {
  const env = process.env.RIPPLE_RENDER;
  return env === "endpoint" || env === "agent" ? env : "local";
}

const CONTENT_TYPE: Record<RenderFormat, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };

/** Billed seconds: ffprobe duration rounded up to 0.1 s (contracts §5). */
export const billedSeconds = (duration: number) => Math.ceil(duration * 10 - 1e-9) / 10;

/** Friendly copy for a 429 from the fal Agent (the studio shows it as is). */
export const AGENT_RATE_LIMIT_MESSAGE = "fal Agent daily limit reached — try again later.";

function mapError(e: unknown): { type: RenderErrorType; message: string; details?: unknown } {
  if (e instanceof AgentRenderError) {
    const details = { reason: e.reason, detail: e.message, ...(e.responseId ? { agent_response_id: e.responseId } : {}) };
    if (e.reason === "rate_limited") return { type: "agent_rate_limited", message: AGENT_RATE_LIMIT_MESSAGE, details };
    return { type: "agent_render_failed", message: `fal Agent render failed: ${e.message}`, details };
  }
  const body = (e as { body?: { detail?: unknown } })?.body;
  const detail = Array.isArray(body?.detail) ? (body!.detail as { type?: string; msg?: string; ctx?: unknown }[])[0] : undefined;
  const known = ["invalid_input", "invalid_archive", "invalid_variables", "render_failed", "timeout"];
  if (detail?.type && known.includes(detail.type)) return { type: detail.type as RenderErrorType, message: detail.msg ?? detail.type, details: detail.ctx };
  return { type: "render_failed", message: e instanceof Error ? e.message : String(e) };
}

/** Render one bundle. Appends a RenderRecord to the returned manifest (success or failure; failures also throw RenderFailedError). */
export async function render(bundle: Bundle, opts: RenderOptions, ctx: RenderContext): Promise<{ manifest: Manifest; record: RenderRecord }> {
  const backend = ctx.backend ?? renderBackend();
  const recBackend = backend === "endpoint" ? ("fal" as const) : backend === "agent" ? ("agent" as const) : ("local" as const);
  const pdir = projectDir(ctx.manifest.id, ctx.dataDir);
  const id = `render-${bundle.slug}-${randomBytes(3).toString("hex")}`;
  const variables = opts.variables ?? bundle.variables;
  const baseInput: RenderInputArg = {
    project_url: "https://pending.invalid/bundle.zip",
    composition: opts.composition ?? bundle.composition,
    fps: opts.fps ?? 30,
    quality: opts.quality ?? "standard",
    format: opts.format ?? "mp4",
    variables,
    strict_variables: opts.strict_variables ?? true,
    ...(opts.width && opts.height ? { width: opts.width, height: opts.height } : {}),
  };
  const sig = (inp: RenderInputArg) => canonicalJson({ ...RenderInput.parse(inp), project_url: undefined });

  if (opts.reuse !== false) {
    const hit = ctx.manifest.renders.find((r) => r.status === "succeeded" && r.backend === recBackend && r.bundle_hash === bundle.bundle_hash && r.aspect === bundle.aspect && sig(r.input) === sig(baseInput));
    if (hit) {
      ctx.onProgress?.("render reused (same bundle_hash and input)");
      // An older render whose poster was grabbed mid-animation: re-grab the last frame (local ffmpeg, no render).
      if (opts.poster === "end" && hit.poster_at !== "end" && hit.local_path) {
        const ok = await lastFramePoster(path.join(pdir, hit.local_path), path.join(pdir, posterRel(hit.local_path)), ctx.run ?? defaultRun, pdir);
        if (ok) {
          const record = { ...hit, poster_at: "end" as const };
          return { manifest: { ...ctx.manifest, renders: ctx.manifest.renders.map((r) => (r.id === hit.id ? record : r)) }, record };
        }
      }
      return { manifest: ctx.manifest, record: hit };
    }
  }

  const t0 = Date.now();
  const created_at = new Date().toISOString();
  const mk = (patch: Partial<RenderRecord>, input: RenderInputArg): RenderRecord => ({
    id, aspect: bundle.aspect, status: "failed", backend: recBackend, bundle_hash: bundle.bundle_hash, input: RenderInput.parse(input), latency_ms: Date.now() - t0, created_at, variant: renderVariant(ctx.manifest, bundle.aspect), ...patch,
  });
  let input: RenderInputArg = baseInput;
  try {
    if (ctx.signal?.aborted) throw abortError();
    const r =
      backend === "agent" ? await renderAgent(bundle, baseInput, pdir, id, ctx)
      : backend === "endpoint" ? await renderEndpoint(bundle, baseInput, pdir, id, ctx)
      : await renderLocal(bundle, baseInput, pdir, id, ctx);
    input = r.input;
    let poster_at: "early" | "end" | undefined;
    if (opts.poster === "end") poster_at = (await lastFramePoster(path.join(pdir, r.local_path), path.join(pdir, posterRel(r.local_path)), ctx.run ?? defaultRun, pdir)) ? "end" : "early";
    const record = mk({ ...(poster_at ? { poster_at } : {}), status: "succeeded", output: r.output, local_path: r.local_path, endpoint_id: r.endpoint_id, request_id: r.request_id, cost_usd: r.cost_usd, ...(r.agent_response_id ? { agent_response_id: r.agent_response_id } : {}) }, input);
    return { manifest: { ...ctx.manifest, renders: [...ctx.manifest.renders, record] }, record };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    const err = mapError(e);
    if (e instanceof AgentRenderError) console.warn(`[ripple render] fal Agent render failed (${e.reason}): ${e.message.slice(0, 200)}`);
    const record = mk({ error: err, ...(e instanceof AgentRenderError && e.responseId ? { agent_response_id: e.responseId, endpoint_id: "fal-agent" } : {}) }, input);
    // e.manifest = the input manifest plus this failed record (callers persist it); ctx is not mutated.
    const manifest: Manifest = { ...ctx.manifest, renders: [...ctx.manifest.renders, record] };
    throw Object.assign(new RenderFailedError(record, err.message), { manifest });
  }
}

/** renders/<id>.mp4 → renders/<id>.jpg */
const posterRel = (videoRel: string) => videoRel.replace(/\.[a-z0-9]+$/i, ".jpg");

/**
 * Write the video's LAST frame as its poster JPEG (seek to the final half second, keep overwriting, so the file ends
 * on the last decoded frame). Returns false when ffmpeg failed (the backend's own poster stays).
 */
export async function lastFramePoster(video: string, out: string, run: RunCommand, cwd: string): Promise<boolean> {
  const r = await run("ffmpeg", ["-y", "-v", "error", "-sseof", "-0.5", "-i", video, "-update", "1", "-q:v", "3", out], { cwd }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  return r.code === 0;
}

interface BackendResult {
  input: RenderInputArg;
  output: RenderOutput;
  local_path: string;
  endpoint_id?: string;
  request_id?: string;
  cost_usd?: number;
  agent_response_id?: string;
}

/** Throw a contract `invalid_variables` error (mapped by mapError) if the bundle's variables would fail a strict render. */
async function checkVariablesLocally(bundle: Bundle, input: RenderInputArg): Promise<void> {
  const parsed = RenderInput.parse(input);
  const html = await fs.readFile(path.join(bundle.folder, parsed.composition), "utf8").catch(() => "");
  const issues = validateVariables(parsed.variables, parseComposition(html), bundle.entries, parsed.strict_variables);
  if (!issues.length) return;
  const msg = `${issues.length} variable issue(s): ${issues.map((i) => `${i.variable} (${i.issue})`).join(", ")}`;
  throw Object.assign(new Error(msg), { body: { detail: [{ type: "invalid_variables", msg, ctx: { issues } }] } });
}

async function renderAgent(bundle: Bundle, input: RenderInputArg, pdir: string, id: string, ctx: RenderContext): Promise<BackendResult> {
  await checkVariablesLocally(bundle, input);
  const params = {
    zipPath: bundle.zipPath, entries: bundle.entries, folder: bundle.folder, aspect: bundle.aspect, input: RenderInput.parse(input), pdir, id,
    run: ctx.run ?? defaultRun, client: ctx.agentClient, fetch: ctx.fetch, signal: ctx.signal, onProgress: ctx.onProgress, timeoutMs: ctx.agentTimeoutMs,
  };
  let r;
  try {
    r = await renderViaAgent(params);
  } catch (e) {
    // Retry once, only for a transient network error (connection reset, DNS, 502/503/504).
    if (!(e instanceof AgentRenderError) || e.reason !== "network") throw e;
    ctx.onProgress?.("fal Agent · network error, retrying once");
    r = await renderViaAgent(params);
  }
  return {
    input: { ...input, project_url: pathToFileURL(bundle.zipPath).href }, output: r.output, local_path: r.local_path,
    endpoint_id: "fal-agent", request_id: r.agent_response_id, cost_usd: r.cost_usd, agent_response_id: r.agent_response_id,
  };
}

async function renderEndpoint(bundle: Bundle, input: RenderInputArg, pdir: string, id: string, ctx: RenderContext): Promise<BackendResult> {
  const endpoint = ctx.endpointId ?? resolveModel("render");
  ctx.onProgress?.("uploading bundle");
  const project_url = await uploadFile(bundle.zipPath, ctx, "application/zip");
  const sent: RenderInputArg = { ...input, project_url };
  const { data, requestId } = await getTransport(ctx).subscribe(endpoint, { input: RenderInput.parse(sent), signal: ctx.signal, onLog: ctx.onProgress });
  const output = RenderOutput.parse(data);
  const ext = path.extname(new URL(output.video.url).pathname).slice(1) || (RenderInput.parse(sent).format as string);
  const local_path = `renders/${id}.${ext}`;
  await downloadTo(output.video.url, path.join(pdir, local_path), ctx.fetch, ctx.signal);
  await downloadTo(output.thumbnail.url, path.join(pdir, `renders/${id}.jpg`), ctx.fetch, ctx.signal).catch(() => undefined);
  const cost = (data as { cost_usd?: unknown }).cost_usd;
  return { input: sent, output, local_path, endpoint_id: endpoint, request_id: requestId, cost_usd: typeof cost === "number" ? cost : undefined };
}

async function ffprobe(file: string, run: RunCommand, cwd: string): Promise<{ width: number; height: number; duration: number }> {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file], { cwd });
  if (r.code !== 0) throw new Error(`ffprobe failed: ${r.stderr.slice(-300)}`);
  const j = JSON.parse(r.stdout) as { streams?: { width: number; height: number }[]; format?: { duration?: string } };
  const s = j.streams?.[0];
  const duration = Number(j.format?.duration);
  if (!s || !Number.isFinite(duration) || duration <= 0) throw new Error("ffprobe: unplayable output");
  return { width: s.width, height: s.height, duration };
}

/**
 * Hyperframes prints a progress bar, trace JSON and per-browser init lines. Forward only what a person reads:
 * one line per 10% of progress, warnings/errors and the final summary.
 */
export function renderLineFilter(onProgress?: (message: string) => void): ((line: string) => void) | undefined {
  if (!onProgress) return undefined;
  let lastPct = -1;
  return (line) => {
    const l = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    const hf = /^@hf-progress (\{.*\})$/.exec(l);
    if (hf) {
      try {
        const p = JSON.parse(hf[1]!) as { code?: string; pct?: number };
        if (typeof p.pct === "number" && Math.floor(p.pct / 10) > Math.floor(lastPct / 10)) {
          lastPct = p.pct;
          onProgress(`render ${p.pct}% (${p.code ?? ""})`);
        }
      } catch {
        /* ignore */
      }
      return;
    }
    if (/^(npm notice|\[INFO\]|\[initSession|\[BrowserManager\]|\[HyperFrames\]|\[hyperframes\]|\[engine\]|[█░]|Keep editing|Checking browser|Browser:|GPU:|◆|\d+fps ·)/.test(l)) return;
    onProgress(l);
  };
}

async function renderLocal(bundle: Bundle, input: RenderInputArg, pdir: string, id: string, ctx: RenderContext): Promise<BackendResult> {
  const run = ctx.run ?? defaultRun;
  const parsed = RenderInput.parse(input);
  const size = ASPECTS[bundle.aspect];
  const scale = parsed.width ? Math.round(parsed.width / size.width) : 1;
  if (parsed.width && (parsed.width !== size.width * scale || parsed.height !== size.height * scale || ![1, 2].includes(scale))) {
    throw Object.assign(new Error("width/height must be 1x or 2x the authored size"), { body: { detail: [{ type: "invalid_input", msg: "width/height must be 1x or 2x the authored size" }] } });
  }
  const outRel = `renders/${id}.${parsed.format}`;
  const out = path.join(pdir, outRel);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const varsFile = path.join(pdir, "renders", `${id}.variables.json`);
  await fs.writeFile(varsFile, JSON.stringify(parsed.variables));
  const args = [`hyperframes@${HYPERFRAMES_VERSION}`, "render", bundle.folder, "-c", parsed.composition, "-o", out, "--fps", String(parsed.fps), "--quality", parsed.quality, "--format", parsed.format, "--variables-file", varsFile];
  if (parsed.strict_variables) args.push("--strict-variables");
  if (scale === 2) args.push("--resolution", bundle.aspect === "9:16" ? "portrait-4k" : bundle.aspect === "1:1" ? "square-4k" : "landscape-4k");
  ctx.onProgress?.("Rendering with Hyperframes");
  const t0 = Date.now();
  const r = await run("npx", ["--yes", ...args], { cwd: bundle.folder, signal: ctx.signal, onLine: renderLineFilter(ctx.onProgress) });
  if (ctx.signal?.aborted) throw abortError();
  if (r.code !== 0) throw new Error(`hyperframes render failed (exit ${r.code}): ${(r.stderr || r.stdout).slice(-500)}`);
  const probe = await ffprobe(out, run, pdir);
  const thumbRel = `renders/${id}.jpg`;
  await run("ffmpeg", ["-y", "-v", "error", "-ss", String(Math.min(1, probe.duration / 2)), "-i", out, "-frames:v", "1", "-q:v", "3", path.join(pdir, thumbRel)], { cwd: pdir }).catch(() => undefined);
  const output: RenderOutput = {
    video: { url: pathToFileURL(out).href, width: probe.width, height: probe.height, duration: probe.duration, fps: parsed.fps, content_type: CONTENT_TYPE[parsed.format] },
    thumbnail: { url: pathToFileURL(path.join(pdir, thumbRel)).href },
    render_time_seconds: (Date.now() - t0) / 1000,
    billed_output_seconds: billedSeconds(probe.duration),
  };
  await fs.rm(varsFile, { force: true });
  return { input: { ...input, project_url: pathToFileURL(bundle.zipPath).href }, output, local_path: outRel };
}


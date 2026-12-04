/**
 * fal Agent render backend (RIPPLE_RENDER=agent).
 *
 * The bundle zip and variables are uploaded to fal storage; the fal Agent (skill `video-compositing`,
 * reviewBeforeGenerating on) is told in plain language to unzip and run one exact `hyperframes render` command in
 * its sandbox, save_output the video and reply with one `RIPPLE_RESULT {json}` line. Any approval or question is
 * rejected and cancelled. The single video artifact is downloaded and ffprobed against the template.
 *
 * Every failure here throws AgentRenderError with a short `reason`; render.ts records it as a failed render
 * (`agent_rate_limited` for 429, else `agent_render_failed`). There is no local fallback.
 * Prompts stay free of code blocks: fal's edge firewall answers a bare 403 to prompts that embed programs.
 * Credentials: FAL_AGENT_KEY, else FAL_KEY (read lazily, never logged).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createFalClient, type AgentRequest, type AgentResponseView, type AgentStreamOptions } from "@fal-ai/client";
import { ASPECTS, type AspectRatio, type RenderInput, type RenderOutput, type VariableValue } from "../schema";
import { abortError, downloadTo } from "./fal";
import type { RunCommand } from "./render";

/** The slice of `createFalClient()` this backend uses (inject a fake in tests). */
export interface AgentFalClient {
  storage: { upload(file: Blob): Promise<string> };
  agent: {
    stream(request: AgentRequest, options?: AgentStreamOptions): AsyncIterable<AgentResponseView>;
    responses: {
      answer(id: string, input: { input_request_id: string; answer: { kind: "approval"; decision: "reject" } }): Promise<unknown>;
      cancel(id: string): Promise<unknown>;
    };
  };
}

/** Why an agent render did not produce a usable video. Only "network" is retried (once, by render.ts). */
export type AgentFailureReason =
  | "no_credentials"
  | "rate_limited"
  | "forbidden"
  | "request_failed"
  | "network"
  | "timeout"
  | "input_requested"
  | "video_count"
  | "probe_mismatch"
  | "render_failed";

export class AgentRenderError extends Error {
  constructor(public reason: AgentFailureReason, message: string, public responseId?: string) {
    super(message);
    this.name = "AgentRenderError";
  }
}

/** Real client over @fal-ai/client. FAL_AGENT_KEY wins over FAL_KEY (the agent needs the AGENT permission preset). */
export function createAgentFalClient(opts: { fetch?: typeof fetch } = {}): AgentFalClient {
  const key = process.env.FAL_AGENT_KEY || process.env.FAL_KEY;
  if (!key) throw new AgentRenderError("no_credentials", "FAL_AGENT_KEY / FAL_KEY not set (set it in your environment)");
  // The client's default retryableStatusCodes are [429, 502, 503, 504]; drop 429 so a rate-limited account is hit once, not 4 times.
  const c = createFalClient({ credentials: key, retry: { retryableStatusCodes: [502, 503, 504] }, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return { storage: { upload: (b) => c.storage.upload(b) }, agent: c.agent as unknown as AgentFalClient["agent"] };
}

export interface AgentRenderParams {
  zipPath: string;
  /** Bundle-relative entries, for the media-path check. */
  entries: string[];
  folder: string;
  aspect: AspectRatio;
  input: RenderInput;
  /** Project dir; output goes to <pdir>/renders/<id>.<ext>. */
  pdir: string;
  id: string;
  run: RunCommand;
  client?: AgentFalClient;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  /** Overall deadline for the agent turn (default 15 min). */
  timeoutMs?: number;
  /** Agent reasoning model (default: account default). */
  model?: string;
}

export interface AgentRenderResult {
  output: RenderOutput;
  local_path: string;
  agent_response_id: string;
  cost_usd?: number;
}

const CONTENT_TYPE = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" } as const;
/** ffprobe duration may differ from data-duration by a frame or a container rounding step. */
export const DURATION_TOLERANCE_S = 0.15;

// --------------------------------------------------------------------------- composition + variables (local checks)

export interface CompositionInfo {
  width?: number;
  height?: number;
  duration?: number;
  /** null = the root declares no data-composition-variables. */
  variables: Record<string, { type?: string; options?: unknown; values?: unknown; choices?: unknown }> | null;
  srcBound: Set<string>;
}

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const TAG = /<([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g;
const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Root size/duration and declared variables of a Hyperframes root HTML (mirrors endpoint/hf_render/composition.py). */
export function parseComposition(html: string): CompositionInfo {
  const info: CompositionInfo = { variables: null, srcBound: new Set() };
  let rootSeen = false;
  for (const m of html.matchAll(TAG)) {
    const tag = m[1]!.toLowerCase();
    const a: Record<string, string> = {};
    for (const x of (m[2] ?? "").matchAll(ATTR)) a[x[1]!.toLowerCase()] = decode(x[2] ?? x[3] ?? x[4] ?? "");
    if (tag === "html" && info.variables === null && "data-composition-variables" in a) {
      info.variables = {};
      try {
        const items = JSON.parse(a["data-composition-variables"]!) as unknown;
        if (Array.isArray(items)) for (const it of items) if (it && typeof it === "object" && typeof (it as { id?: unknown }).id === "string") info.variables[(it as { id: string }).id] = it as never;
      } catch {
        /* unparseable declarations: strict validation reports every key */
      }
    }
    if (!rootSeen && "data-composition-id" in a && a["data-width"] && a["data-height"]) {
      rootSeen = true;
      const n = (k: string) => (a[k] ? Number(a[k]) : undefined);
      info.width = n("data-width");
      info.height = n("data-height");
      const d = n("data-duration");
      if (d !== undefined && Number.isFinite(d) && d > 0) info.duration = d;
    }
    if (a["data-var-src"]) info.srcBound.add(a["data-var-src"]);
  }
  return info;
}

const MEDIA_TYPES = new Set(["image", "video", "audio", "media", "file", "asset", "src", "url"]);
const URLISH = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;

function typeOk(t: string, v: VariableValue, decl: { options?: unknown; values?: unknown; choices?: unknown }): boolean {
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  if (t === "boolean") return typeof v === "boolean";
  if (t === "enum") {
    if (typeof v !== "string") return false;
    const opts = (decl.options ?? decl.values ?? decl.choices) as unknown;
    if (Array.isArray(opts) && opts.length) return opts.map((o) => (o && typeof o === "object" ? (o as { value?: unknown }).value : o)).includes(v);
    return true;
  }
  return typeof v === "string";
}

export interface VariableIssue {
  variable: string;
  issue: string;
}

/**
 * Same rules the endpoint and `hyperframes render --strict-variables` apply: undeclared keys and type mismatches
 * (strict only), non-finite numbers, media values that are URLs or not files in the bundle.
 */
export function validateVariables(variables: Record<string, VariableValue>, info: CompositionInfo, entries: string[], strict: boolean): VariableIssue[] {
  const files = new Set(entries);
  const issues: VariableIssue[] = [];
  for (const [key, value] of Object.entries(variables)) {
    const decl = info.variables?.[key];
    if (typeof value === "number" && !Number.isFinite(value)) {
      issues.push({ variable: key, issue: "non-finite number" });
      continue;
    }
    if (strict) {
      if (!decl) {
        issues.push({ variable: key, issue: "not declared in data-composition-variables" });
        continue;
      }
      const t = String(decl.type ?? "string").toLowerCase();
      if (!typeOk(t, value, decl)) {
        issues.push({ variable: key, issue: `expected ${t}, got ${typeof value}` });
        continue;
      }
    }
    const media = info.srcBound.has(key) || key.endsWith("_src") || key.endsWith("_media") || (!!decl && MEDIA_TYPES.has(String(decl.type ?? "").toLowerCase()));
    if (media && typeof value === "string" && value) {
      if (URLISH.test(value)) issues.push({ variable: key, issue: "media values must be bundle-relative paths, not URLs" });
      else if (value.startsWith("/") || value.split("/").includes("..") || value.includes("\\")) issues.push({ variable: key, issue: "media path must stay inside the bundle" });
      else if (!files.has(value.replace(/^\.\//, ""))) issues.push({ variable: key, issue: `media file not found in bundle: ${value}` });
    }
  }
  return issues;
}

// --------------------------------------------------------------------------- prompt + result parsing

export interface JobSpec {
  zipUrl: string;
  varsUrl: string;
  job: string;
  composition: string;
  fps: number;
  quality: string;
  format: string;
  strict: boolean;
  resolution?: string;
}

/** Plain-language job description with the exact CLI command (no code blocks: see header). */
export function buildAgentPrompt(p: JobSpec): string {
  const dir = `/home/user/workspace/ripple-render-${p.job}`;
  const cmd = [
    `hyperframes render ${dir}/project -c ${p.composition} -o ${dir}/out.${p.format}`,
    `--fps ${p.fps} --quality ${p.quality} --format ${p.format} --variables-file ${dir}/vars.json`,
    p.strict ? "--strict-variables" : "",
    p.resolution ? `--resolution ${p.resolution}` : "",
  ].filter(Boolean).join(" ");
  return [
    "This is an automated render job from a production pipeline, not a creative task. There is no human in the loop.",
    "Use the sandbox (run_python, timeout_seconds=600, a single call if possible) to do exactly this:",
    `1. Download the project zip ${p.zipUrl} and extract it into ${dir}/project (the zip root is the project root).`,
    `2. Download ${p.varsUrl} to ${dir}/vars.json byte-for-byte. Do not change it.`,
    "3. Record the output of `hyperframes --version`.",
    "4. Run this command exactly once, with environment HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_NO_AUTO_INSTALL=1 HYPERFRAMES_NO_TELEMETRY=1, and time it:",
    `   ${cmd}`,
    "5. If it exits 0, save_output the output video file (only that file, once).",
    "Final reply: exactly one line, `RIPPLE_RESULT ` followed by compact JSON with keys rc (exit code), hyperframes_version, render_s (seconds the command took), nproc, and log_tail (last 800 characters of the command's combined output).",
    "Hard rules:",
    "- Do NOT generate, edit, upscale or re-synthesize any media with any model. No generation calls at all.",
    "- Do NOT edit, fix, scaffold, re-author or improve the HTML/CSS/JS, assets or variables. The project is final and must render exactly as authored.",
    "- Do NOT run hyperframes init/check/lint or install anything. Use the hyperframes binary on PATH (not npx).",
    "- If anything fails, do NOT retry or fix it: reply with the RIPPLE_RESULT line (rc non-zero, log_tail with the error) and stop.",
    "- Do not ask questions.",
  ].join("\n");
}

export interface SandboxResult {
  rc?: unknown;
  hyperframes_version?: unknown;
  render_s?: unknown;
  log_tail?: unknown;
  [k: string]: unknown;
}

function parseResultLine(text: string): SandboxResult | null {
  const m = /RIPPLE_RESULT (\{.*\})/.exec(text);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as SandboxResult;
  } catch {
    return null;
  }
}

/** The agent's RIPPLE_RESULT line (final text first, then any tool output that carries one). */
export function findSandboxResult(resp: AgentResponseView): SandboxResult | null {
  const r = parseResultLine(resp.output_text ?? "");
  if (r) return r;
  for (const a of resp.fal?.activities ?? []) {
    if (a.kind !== "tool" || a.output == null) continue;
    const t = parseResultLine(typeof a.output === "string" ? a.output : JSON.stringify(a.output).replace(/\\"/g, '"'));
    if (t) return t;
  }
  return null;
}

/** Classify a thrown agent client error (AgentRequestError carries `status`). */
function classifyRequestError(e: unknown, responseId?: string): AgentRenderError {
  const err = e as { name?: string; status?: number; message?: string; cause?: { name?: string } };
  const status = err.status;
  const msg = String(err.message ?? e).slice(0, 300);
  if (status === 429) return new AgentRenderError("rate_limited", `fal Agent rate limited (HTTP 429): ${msg}`, responseId);
  if (status === 403) return new AgentRenderError("forbidden", `fal Agent refused the request (HTTP 403): ${msg}`, responseId);
  if (err.name === "TimeoutError" || err.cause?.name === "TimeoutError" || /timed out/i.test(msg)) return new AgentRenderError("timeout", `fal Agent timed out: ${msg}`, responseId);
  // Transient network trouble (no HTTP answer, or a gateway error): render.ts retries these once.
  const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
  if (status === 502 || status === 503 || status === 504 || (!status && (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_\w+)$/.test(code ?? "") || /fetch failed|network|socket hang up/i.test(msg)))) {
    return new AgentRenderError("network", `fal Agent network error${status ? ` (HTTP ${status})` : ""}: ${msg}`, responseId);
  }
  return new AgentRenderError("request_failed", `fal Agent request failed${status ? ` (HTTP ${status})` : ""}: ${msg}`, responseId);
}

async function probe(file: string, run: RunCommand, cwd: string): Promise<{ width: number; height: number; duration: number; fps?: number }> {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", file], { cwd });
  if (r.code !== 0) throw new AgentRenderError("probe_mismatch", `ffprobe failed on the agent output: ${r.stderr.slice(-300)}`);
  let j: { streams?: { width: number; height: number; r_frame_rate?: string }[]; format?: { duration?: string } };
  try {
    j = JSON.parse(r.stdout);
  } catch {
    throw new AgentRenderError("probe_mismatch", "ffprobe returned unreadable output for the agent video");
  }
  const s = j.streams?.[0];
  const duration = Number(j.format?.duration);
  if (!s || !Number.isFinite(duration) || duration <= 0) throw new AgentRenderError("probe_mismatch", "agent video is unplayable");
  const [n, d] = (s.r_frame_rate ?? "").split("/").map(Number);
  const fps = n && d ? n / d : n || undefined;
  return { width: s.width, height: s.height, duration, fps };
}

// --------------------------------------------------------------------------- the render

/**
 * Render one bundle in the fal Agent sandbox. Variables must already be validated (render.ts does it). Throws
 * AgentRenderError (fallback-worthy) or an AbortError when `signal` fires; on abort the agent response is cancelled.
 */
export async function renderViaAgent(p: AgentRenderParams): Promise<AgentRenderResult> {
  const log = p.onProgress ?? (() => undefined);
  const { input } = p;
  const authored = ASPECTS[p.aspect];
  const scale = input.width ? Math.round(input.width / authored.width) : 1;
  const resolution = scale === 2 ? (p.aspect === "9:16" ? "portrait-4k" : p.aspect === "1:1" ? "square-4k" : "landscape-4k") : undefined;
  const html = await fs.readFile(path.join(p.folder, input.composition), "utf8").catch(() => "");
  const comp = parseComposition(html);
  const expected = { width: (comp.width ?? authored.width) * scale, height: (comp.height ?? authored.height) * scale, duration: comp.duration };

  const client = p.client ?? createAgentFalClient();
  const timeoutMs = p.timeoutMs ?? 15 * 60_000;
  // One signal for the caller's abort and our deadline; the client also enforces timeoutMs.
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = p.signal ? AbortSignal.any([p.signal, deadline]) : deadline;
  const aborted = () => p.signal?.aborted === true;
  const T0 = Date.now();

  // 1. Upload bundle + variables (input_file parts only reference URLs).
  log("fal Agent · uploading bundle");
  let zipUrl: string, varsUrl: string;
  try {
    const zip = await fs.readFile(p.zipPath);
    zipUrl = await client.storage.upload(new Blob([zip], { type: "application/zip" }));
    varsUrl = await client.storage.upload(new Blob([JSON.stringify(input.variables)], { type: "application/json" }));
  } catch (e) {
    if (aborted()) throw abortError();
    throw e instanceof AgentRenderError ? e : classifyRequestError(e);
  }
  if (aborted()) throw abortError();

  const job = randomBytes(4).toString("hex");
  const prompt = buildAgentPrompt({ zipUrl, varsUrl, job, composition: input.composition, fps: input.fps, quality: input.quality, format: input.format, strict: input.strict_variables, resolution });
  const request: AgentRequest = {
    ...(p.model ? { model: p.model } : {}),
    input: [{ role: "user", content: [{ type: "input_text", text: prompt }, { type: "input_file", file_url: zipUrl, mime_type: "application/zip" }] }],
    // Any generation must be reviewed first; every review is rejected, so no paid generation can run.
    fal: { skills: ["video-compositing"], generation_settings_overrides: { reviewBeforeGenerating: true } },
  } as AgentRequest;

  // 2. Stream until the response stops (terminal or waiting_for_input). Progress → onProgress.
  let last: AgentResponseView | undefined;
  let acceptedId: string | undefined;
  const seen = new Map<string, string>();
  const unexpected = new Set<string>();
  const cancel = async () => {
    const id = last?.id ?? acceptedId;
    if (id) await client.agent.responses.cancel(id).catch(() => undefined);
  };
  log("fal Agent · rendering with Hyperframes");
  try {
    for await (const resp of client.agent.stream(request, { timeoutMs, signal, onAccepted: (r) => { acceptedId = r.id; log(`fal Agent · job ${r.id} accepted`); } })) {
      last = resp;
      if (aborted()) break;
      for (const a of resp.fal?.activities ?? []) {
        const key = `${a.label}|${a.status}`;
        if (seen.get(a.id) === key) continue;
        seen.set(a.id, key);
        if (a.kind === "tool") {
          const name = `${a.name ?? ""} ${a.node ?? ""}`.trim();
          log(`fal Agent · ${a.label} (${a.name ?? a.node}, ${a.status})`);
          if (!/run_python|save_output|skill|load|read_skill/i.test(name)) unexpected.add(name);
        }
      }
      for (const op of resp.output ?? []) {
        if (op.type === "fal.operation" && !seen.has(`op:${op.id}`)) {
          seen.set(`op:${op.id}`, op.kind);
          log(`fal Agent · ${op.kind} ${op.name} (${op.status})`);
        }
      }
    }
  } catch (e) {
    await cancel();
    if (aborted()) throw abortError();
    if (deadline.aborted) throw new AgentRenderError("timeout", `fal Agent did not finish within ${Math.round(timeoutMs / 1000)} s`, last?.id ?? acceptedId);
    throw classifyRequestError(e, last?.id ?? acceptedId);
  }
  if (aborted()) {
    await cancel();
    throw abortError();
  }
  if (!last) throw new AgentRenderError("request_failed", "fal Agent returned no response", acceptedId);
  const rid = last.id;

  // 3. Any question/approval is a deviation: reject approvals (never approve paid work), cancel, fail.
  if (last.fal?.phase === "waiting_for_input" || last.pending_inputs?.length) {
    for (const req of last.pending_inputs ?? []) {
      if (req.kind === "approval") await client.agent.responses.answer(rid, { input_request_id: req.id, answer: { kind: "approval", decision: "reject" } }).catch(() => undefined);
    }
    await client.agent.responses.cancel(rid).catch(() => undefined);
    const what = (last.pending_inputs ?? []).map((q) => `${q.kind}: ${String((q as { prompt?: unknown }).prompt ?? "").slice(0, 120)}`).join(" | ") || "waiting for input";
    throw new AgentRenderError("input_requested", `fal Agent asked for input (${what})`, rid);
  }
  if (unexpected.size) log(`fal Agent · warning: unexpected tools used: ${[...unexpected].join(", ")}`);

  const sandbox = findSandboxResult(last);
  if (sandbox && Number(sandbox.rc) !== 0) {
    throw new AgentRenderError("render_failed", `sandbox hyperframes exited ${String(sandbox.rc)}: ${String(sandbox.log_tail ?? "").trim().slice(-400)}`, rid);
  }
  if (last.status !== "completed") throw new AgentRenderError("render_failed", `fal Agent response ${last.status}: ${(last.error?.message ?? last.output_text ?? "").slice(-300)}`, rid);
  log(`fal Agent · rendered (hyperframes ${String(sandbox?.hyperframes_version ?? "?")}, render ${String(sandbox?.render_s ?? "?")} s)`);

  // 4. Exactly one video artifact.
  const files = (last.artifacts ?? []).flatMap((a) => a.files ?? []);
  const videos = files.filter((f) => (f.mime_type ?? "").startsWith("video/") || /\.(mp4|webm|mov)(\?|$)/i.test(f.url));
  if (videos.length !== 1) throw new AgentRenderError("video_count", `expected exactly 1 video from the fal Agent, got ${videos.length}`, rid);

  // 5. Download + verify against the template.
  const local_path = `renders/${p.id}.${input.format}`;
  const out = path.join(p.pdir, local_path);
  try {
    await downloadTo(videos[0]!.url, out, p.fetch, p.signal);
  } catch (e) {
    if (aborted()) throw abortError();
    throw new AgentRenderError("network", `downloading the agent video failed: ${(e as Error).message}`, rid);
  }
  const pr = await probe(out, p.run, p.pdir);
  const mismatch: string[] = [];
  if (pr.width !== expected.width || pr.height !== expected.height) mismatch.push(`size ${pr.width}x${pr.height}, expected ${expected.width}x${expected.height}`);
  if (expected.duration !== undefined && Math.abs(pr.duration - expected.duration) > DURATION_TOLERANCE_S) mismatch.push(`duration ${pr.duration.toFixed(2)} s, expected ${expected.duration} s`);
  if (mismatch.length) {
    await fs.rm(out, { force: true });
    throw new AgentRenderError("probe_mismatch", `agent video does not match the template: ${mismatch.join("; ")}`, rid);
  }
  const thumbRel = `renders/${p.id}.jpg`;
  await p.run("ffmpeg", ["-y", "-v", "error", "-ss", String(Math.min(1, pr.duration / 2)), "-i", out, "-frames:v", "1", "-q:v", "3", path.join(p.pdir, thumbRel)], { cwd: p.pdir }).catch(() => undefined);

  const c = last.usage?.cost as { settled?: number | null; estimated?: number | null } | undefined;
  const cost = c?.settled ?? c?.estimated ?? undefined;
  const output: RenderOutput = {
    video: { url: pathToFileURL(out).href, width: pr.width, height: pr.height, duration: pr.duration, fps: pr.fps ?? input.fps, content_type: CONTENT_TYPE[input.format] },
    thumbnail: { url: pathToFileURL(path.join(p.pdir, thumbRel)).href },
    render_time_seconds: (Date.now() - T0) / 1000,
    billed_output_seconds: Math.ceil(pr.duration * 10 - 1e-9) / 10,
  };
  return { output, local_path, agent_response_id: rid, cost_usd: typeof cost === "number" && cost >= 0 ? cost : undefined };
}

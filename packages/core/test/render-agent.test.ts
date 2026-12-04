import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRequest, AgentResponseView } from "@fal-ai/client";
import { buildBundle } from "../src/node/bundle";
import { AGENT_RATE_LIMIT_MESSAGE, render, renderBackend, type RunCommand } from "../src/node/render";
import type { RenderRecord } from "../src/schema";
import { createAgentFalClient, parseComposition, validateVariables, type AgentFalClient } from "../src/node/render-agent";
import { fakeFetch, makeManifest, tmpDir } from "./helpers";

const ROOT = `<!doctype html>
<html data-composition-variables='[{"id":"headline","type":"string"},{"id":"speed","type":"number"},{"id":"scene_1_media","type":"image"}]'>
<body><div data-composition-id="root" data-width="1080" data-height="1080" data-duration="8"></div></body></html>`;

async function setup() {
  const root = await tmpDir();
  const t = path.join(root, "tpl");
  await fs.mkdir(path.join(t, "assets"), { recursive: true });
  for (const f of ["index.html", "index-4x5.html", "index-1x1.html"]) await fs.writeFile(path.join(t, f), ROOT);
  await fs.writeFile(path.join(t, "assets", "a.png"), "png");
  const dataDir = path.join(root, "data");
  const m = makeManifest();
  const bundle = await buildBundle({ manifest: m, aspect: "1:1", dataDir, templateDir: t, brandDir: path.join(root, "nobrand") });
  return { dataDir, m, bundle };
}

const VARS = { headline: "Hi", speed: 2, scene_1_media: "assets/a.png" };

/** Fake hyperframes/ffprobe/ffmpeg. `probe` controls what ffprobe reports for any file. */
function fakeRun(probe = { width: 1080, height: 1080, duration: "8.02" }) {
  const calls: string[][] = [];
  const run: RunCommand = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "npx") await fs.writeFile(args[args.indexOf("-o") + 1]!, "video");
    if (cmd === "ffprobe") return { code: 0, stdout: JSON.stringify({ streams: [{ width: probe.width, height: probe.height, r_frame_rate: "30/1" }], format: { duration: probe.duration } }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls, localRenders: () => calls.filter((c) => c[0] === "npx").length };
}

type View = Partial<AgentResponseView> & { id: string };
const view = (v: Partial<View> = {}): AgentResponseView =>
  ({
    id: "resp_1",
    status: "completed",
    output: [],
    output_text: 'RIPPLE_RESULT {"rc":0,"hyperframes_version":"0.9.13","render_s":12}',
    artifacts: [{ id: "art_1", files: [{ url: "https://fal.test/out.mp4", mime_type: "video/mp4" }] }],
    final_artifacts: [],
    pending_inputs: [],
    fal: { phase: "completed", conversation_id: "conv_1", activities: [{ id: "a1", kind: "tool", name: "run_python", node: "run_python", label: "render", status: "completed" }] },
    usage: { cost: { settled: 0 } },
    ...v,
  }) as unknown as AgentResponseView;

/** Fake agent client: `script` yields the stream's views (or throws). */
function fakeAgent(script: (req: AgentRequest, signal?: AbortSignal) => AsyncIterable<AgentResponseView>) {
  const log = { uploads: 0, streams: 0, cancels: [] as string[], answers: [] as unknown[], requests: [] as AgentRequest[] };
  const client: AgentFalClient = {
    storage: {
      async upload() {
        log.uploads++;
        return `https://fal.test/upload-${log.uploads}`;
      },
    },
    agent: {
      stream(req, opts) {
        log.streams++;
        log.requests.push(req);
        return script(req, opts?.signal);
      },
      responses: {
        async answer(_id, input) {
          log.answers.push(input);
        },
        async cancel(id) {
          log.cancels.push(id);
        },
      },
    },
  };
  return { client, log };
}

async function* once(...views: AgentResponseView[]) {
  for (const v of views) yield v;
}

afterEach(() => vi.restoreAllMocks());

describe("render backend=agent", () => {
  it("success: uploads, runs the agent, downloads + verifies, records backend agent with the response id", async () => {
    const { dataDir, m, bundle } = await setup();
    const { run, localRenders } = fakeRun();
    const { client, log } = fakeAgent(() => once(view({ status: "in_progress" } as never), view()));
    const progress: string[] = [];
    const r = await render(bundle, { variables: VARS }, { manifest: m, dataDir, backend: "agent", agentClient: client, run, fetch: fakeFetch, onProgress: (p) => progress.push(p) });
    expect(r.record).toMatchObject({ backend: "agent", status: "succeeded", agent_response_id: "resp_1", endpoint_id: "fal-agent", local_path: `renders/${r.record.id}.mp4` });
    expect(r.record.output!.video).toMatchObject({ width: 1080, height: 1080, fps: 30 });
    expect(localRenders()).toBe(0);
    expect(log.uploads).toBe(2);
    const req = log.requests[0]!;
    expect(req.fal).toMatchObject({ skills: ["video-compositing"], generation_settings_overrides: { reviewBeforeGenerating: true } });
    const text = (req.input as [{ content: { type: string; text?: string }[] }])[0].content[0]!.text!;
    expect(text).toContain("hyperframes render");
    expect(text).toContain("--strict-variables");
    expect(text).not.toContain("```");
    expect(progress.some((p) => p.includes("fal Agent"))).toBe(true);
    await expect(fs.stat(path.join(dataDir, "projects", m.id, r.record.local_path!))).resolves.toBeTruthy();
  });

  /** Render with the agent and expect a failed RenderFailedError; no local render may run. */
  async function expectAgentFailure(client: AgentFalClient, runner = fakeRun(), extra: Record<string, unknown> = {}) {
    const { dataDir, m, bundle } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = await render(bundle, { variables: VARS, reuse: false }, { manifest: m, dataDir, backend: "agent", agentClient: client, run: runner.run, fetch: fakeFetch, ...extra }).catch((e) => e);
    expect(err).toMatchObject({ name: "RenderFailedError", record: { status: "failed", backend: "agent" } });
    expect(err.manifest.renders).toEqual([err.record]);
    expect(runner.localRenders()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    return err.record as RenderRecord;
  }

  it("429 → agent_rate_limited with the friendly message, no local render", async () => {
    const { client, log } = fakeAgent(() => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new Error("You've reached the daily fal Agent usage limit"), { name: "AgentRequestError", status: 429 })) }),
    }));
    const rec = await expectAgentFailure(client);
    expect(rec.error).toMatchObject({ type: "agent_rate_limited", message: AGENT_RATE_LIMIT_MESSAGE, details: { reason: "rate_limited" } });
    expect(log.streams).toBe(1); // 429 is not retried
  });

  it("real client: a 429 on the start request is sent exactly once (no SDK retry) → agent_rate_limited", async () => {
    vi.stubEnv("FAL_AGENT_KEY", "test-key");
    try {
      const requests: string[] = [];
      const fetch429 = (async (input: unknown) => {
        requests.push(String(input));
        return new Response(JSON.stringify({ detail: "You've reached the daily fal Agent usage limit" }), { status: 429, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const client = { ...createAgentFalClient({ fetch: fetch429 }), storage: { upload: async () => "https://fal.test/bundle.zip" } };
      const rec = await expectAgentFailure(client);
      expect(rec.error).toMatchObject({ type: "agent_rate_limited", details: { reason: "rate_limited" } });
      expect(requests).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("403 → agent_render_failed (forbidden)", async () => {
    const { client } = fakeAgent(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 })) }) }));
    const rec = await expectAgentFailure(client);
    expect(rec.error).toMatchObject({ type: "agent_render_failed", details: { reason: "forbidden" } });
  });

  it("transient network error → retried once, then succeeds", async () => {
    const { dataDir, m, bundle } = await setup();
    let n = 0;
    const { client, log } = fakeAgent(() => {
      if (n++ === 0) return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })) }) };
      return once(view());
    });
    const r = await render(bundle, { variables: VARS }, { manifest: m, dataDir, backend: "agent", agentClient: client, run: fakeRun().run, fetch: fakeFetch });
    expect(r.record).toMatchObject({ backend: "agent", status: "succeeded" });
    expect(log.streams).toBe(2);
  });

  it("approval request → rejected, cancelled, agent_render_failed", async () => {
    const { client, log } = fakeAgent(() =>
      once(view({ id: "resp_q", status: "in_progress", output_text: "", artifacts: [], pending_inputs: [{ id: "req_1", kind: "approval", prompt: "Generate an image?" }], fal: { phase: "waiting_for_input", conversation_id: "c", activities: [] } } as never)),
    );
    const rec = await expectAgentFailure(client);
    expect(log.answers).toEqual([{ input_request_id: "req_1", answer: { kind: "approval", decision: "reject" } }]);
    expect(log.cancels).toContain("resp_q");
    expect(rec).toMatchObject({ agent_response_id: "resp_q", error: { type: "agent_render_failed", details: { reason: "input_requested" } } });
  });

  it.each([
    ["zero", []],
    ["two", [{ id: "a", files: [{ url: "https://fal.test/1.mp4", mime_type: "video/mp4" }] }, { id: "b", files: [{ url: "https://fal.test/2.mp4", mime_type: "video/mp4" }] }]],
  ])("%s videos → agent_render_failed", async (_n, artifacts) => {
    const { client } = fakeAgent(() => once(view({ artifacts } as never)));
    const rec = await expectAgentFailure(client);
    expect(rec).toMatchObject({ agent_response_id: "resp_1", error: { type: "agent_render_failed", details: { reason: "video_count" } } });
  });

  it("ffprobe mismatch (wrong duration or size) → agent_render_failed", async () => {
    const a = fakeAgent(() => once(view()));
    const r1 = await expectAgentFailure(a.client, fakeRun({ width: 1080, height: 1080, duration: "5.0" }));
    expect(r1.error).toMatchObject({ type: "agent_render_failed", details: { reason: "probe_mismatch" } });
    expect(r1.error!.message).toMatch(/duration 5\.00 s, expected 8 s/);
    vi.restoreAllMocks();
    const b = fakeAgent(() => once(view()));
    const r2 = await expectAgentFailure(b.client, fakeRun({ width: 720, height: 720, duration: "8.0" }));
    expect(r2.error!.message).toMatch(/size 720x720, expected 1080x1080/);
  });

  it("sandbox render failure (RIPPLE_RESULT rc≠0) → agent_render_failed", async () => {
    const { client } = fakeAgent(() => once(view({ output_text: 'RIPPLE_RESULT {"rc":1,"log_tail":"Error: boom"}', artifacts: [] } as never)));
    const rec = await expectAgentFailure(client);
    expect(rec.error).toMatchObject({ type: "agent_render_failed", details: { reason: "render_failed" } });
    expect(rec.error!.message).toMatch(/boom/);
  });

  it("invalid variables → invalid_variables error, agent never called", async () => {
    const { dataDir, m, bundle } = await setup();
    const { run, localRenders } = fakeRun();
    const { client, log } = fakeAgent(() => once(view()));
    const err = await render(bundle, { variables: { headline: "Hi", bogus: 1, speed: "fast", scene_1_media: "https://x.test/a.png" } }, { manifest: m, dataDir, backend: "agent", agentClient: client, run, fetch: fakeFetch }).catch((e) => e);
    expect(err).toMatchObject({ name: "RenderFailedError", record: { status: "failed", backend: "agent", error: { type: "invalid_variables" } } });
    expect(err.record.error.details.issues.map((i: { variable: string }) => i.variable).sort()).toEqual(["bogus", "scene_1_media", "speed"]);
    expect(log.streams).toBe(0);
    expect(log.uploads).toBe(0);
    expect(localRenders()).toBe(0);
  });

  it("abort mid-stream cancels the agent response and rejects with AbortError", async () => {
    const { dataDir, m, bundle } = await setup();
    const { run, localRenders } = fakeRun();
    const ac = new AbortController();
    const { client, log } = fakeAgent((_req, signal) =>
      (async function* () {
        yield view({ id: "resp_a", status: "in_progress" } as never);
        ac.abort(); // the combined signal the client sees is already aborted: a real client rejects right away
        if (signal!.aborted) throw new DOMException("Aborted", "AbortError");
      })(),
    );
    const err = await render(bundle, { variables: VARS }, { manifest: m, dataDir, backend: "agent", agentClient: client, run, fetch: fakeFetch, signal: ac.signal }).catch((e) => e);
    expect(err.name).toBe("AbortError");
    expect(log.cancels).toContain("resp_a");
    expect(localRenders()).toBe(0);
  });

  it("timeout → response cancelled, agent_render_failed", async () => {
    const { client, log } = fakeAgent((_req, signal) =>
      (async function* () {
        yield view({ id: "resp_t", status: "in_progress" } as never);
        await new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
      })(),
    );
    const rec = await expectAgentFailure(client, fakeRun(), { agentTimeoutMs: 50 });
    expect(rec).toMatchObject({ agent_response_id: "resp_t", error: { type: "agent_render_failed", details: { reason: "timeout" } } });
    expect(log.cancels).toContain("resp_t");
  });
});

describe("backend selection", () => {
  it("defaults to local Hyperframes; RIPPLE_RENDER=agent|endpoint opt in", () => {
    const prev = process.env.RIPPLE_RENDER;
    delete process.env.RIPPLE_RENDER;
    expect(renderBackend()).toBe("local");
    process.env.RIPPLE_RENDER = "agent";
    expect(renderBackend()).toBe("agent");
    process.env.RIPPLE_RENDER = "local";
    expect(renderBackend()).toBe("local");
    process.env.RIPPLE_RENDER = "endpoint";
    expect(renderBackend()).toBe("endpoint");
    if (prev === undefined) delete process.env.RIPPLE_RENDER;
    else process.env.RIPPLE_RENDER = prev;
  });
  it("parseComposition + validateVariables mirror the endpoint rules", () => {
    const info = parseComposition(ROOT);
    expect(info).toMatchObject({ width: 1080, height: 1080, duration: 8 });
    expect(validateVariables(VARS, info, ["assets/a.png"], true)).toEqual([]);
    expect(validateVariables({ scene_1_media: "assets/missing.png" }, info, ["assets/a.png"], true)[0]!.issue).toMatch(/not found/);
    expect(validateVariables({ extra: "x" }, info, [], false)).toEqual([]);
  });
});

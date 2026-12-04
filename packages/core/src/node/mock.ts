/**
 * Mock pipeline for studio UI testing: fakes progress and produces placeholder assets/renders.
 * No fal calls, no network, no ffmpeg. Placeholder media are small SVG files under assets/gen/.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { inputHash } from "../hash";
import { ASPECTS, type Asset, type Manifest, type RenderRecord, type Scene, type Workflow } from "../schema";
import { abortError } from "./fal";
import { projectDir } from "./paths";
import { asPipeline, definePipeline, type PipelineDefinition, type StageContext } from "./runner";

export interface MockOptions {
  /** Delay per fake step in ms (default 120; use 0 in tests). */
  delayMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(() => (signal.removeEventListener("abort", ab), resolve()), ms);
    const ab = () => (clearTimeout(t), reject(abortError()));
    signal.addEventListener("abort", ab, { once: true });
  });

const svg = (label: string, w = 540, h = 960) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#222"/><text x="50%" y="50%" fill="#ddd" font-family="sans-serif" font-size="28" text-anchor="middle">${label.replace(/[<&]/g, "")}</text></svg>`;

export function createMockPipelineDefinition(workflow: Workflow = "localized-broll", opts: MockOptions = {}): PipelineDefinition {
  const delay = opts.delayMs ?? 120;
  const step = async (ctx: StageContext, message: string, progress: number, extra: Parameters<StageContext["emit"]>[0] = {}) => {
    await sleep(delay, ctx.signal);
    ctx.emit({ message, progress, ...extra });
  };
  return definePipeline({
    id: `mock-${workflow}`,
    workflow,
    stages: {
      async analyze(m, ctx) {
        await step(ctx, "Analyzing brief (mock)", 0.5);
        const scenes: Scene[] =
          m.scenes.length > 0
            ? m.scenes
            : [0, 1, 2].map((i) => ({ id: `s${i + 1}`, index: i, duration_s: 3, description: `Mock scene ${i + 1}`, params: {}, asset_ids: [], depends_on: [] }));
        await step(ctx, "Plan ready", 1);
        return { ...m, scenes, analysis: { mock: true, note: "placeholder analysis" } };
      },
      async generate(m, ctx) {
        const pdir = projectDir(m.id, ctx.dataDir);
        const assets = [...m.assets];
        const todo = m.scenes.filter((s) => !assets.some((a) => s.asset_ids.includes(a.id) && a.status === "succeeded" && !a.invalidated));
        const scenes = [...m.scenes];
        const bindings = { ...m.composition.bindings };
        let i = 0;
        for (const s of todo) {
          ctx.throwIfAborted();
          const id = `mock-${s.id}-${Math.random().toString(16).slice(2, 8)}`;
          const rel = `assets/gen/${id}.svg`;
          await fs.mkdir(path.join(pdir, "assets/gen"), { recursive: true });
          await fs.writeFile(path.join(pdir, rel), svg(`Mock ${s.id}`));
          const input = { prompt: s.description, mock: true };
          const a: Asset = {
            id, kind: "image", role: "broll_clip", scene_id: s.id, endpoint_id: "mock:placeholder", input, input_hash: inputHash("mock:placeholder", input),
            references: [], depends_on: [`scene:${s.id}`], output_url: null, local_path: rel, media: { width: 540, height: 960, content_type: "image/svg+xml" },
            cost_usd: 0, latency_ms: delay, status: "succeeded", cache_hit: false, created_at: new Date().toISOString(), invalidated: false,
          };
          for (const old of assets) if (s.asset_ids.includes(old.id) && old.invalidated) old.status = "superseded";
          assets.push(a);
          scenes[scenes.indexOf(s)] = { ...s, asset_ids: [a.id] };
          bindings[`scene_${s.index + 1}_media`] = a.id;
          await step(ctx, `Generated ${s.id} (mock)`, ++i / Math.max(todo.length, 1), { asset_id: id, cache_hit: false, cost_usd: 0 });
        }
        if (todo.length === 0) await step(ctx, "All assets valid, nothing to generate", 1);
        return { ...m, assets, scenes, composition: { ...m.composition, bindings } };
      },
      async compose(m, ctx) {
        await step(ctx, "Composing (mock)", 1);
        return { ...m, composition: { ...m.composition, template_hash: "mock", updated_at: new Date().toISOString() } };
      },
      async render(m, ctx) {
        const pdir = projectDir(m.id, ctx.dataDir);
        const renders: RenderRecord[] = [...m.renders];
        let i = 0;
        for (const aspect of ctx.aspects) {
          ctx.throwIfAborted();
          const { width, height, slug } = ASPECTS[aspect];
          const id = `render-${slug}-${Math.random().toString(16).slice(2, 8)}`;
          await fs.mkdir(path.join(pdir, "renders"), { recursive: true });
          await fs.writeFile(path.join(pdir, `renders/${id}.svg`), svg(`Mock render ${aspect}`, width / 2, height / 2));
          renders.push({
            id, aspect, status: "succeeded", backend: "local",
            input: { project_url: "https://mock.invalid/bundle.zip", composition: "index.html", fps: 30, quality: "standard", format: "mp4", variables: {}, strict_variables: true },
            bundle_hash: "mock", local_path: `renders/${id}.svg`,
            output: { video: { url: "about:blank", width, height, duration: 9, fps: 30, content_type: "video/mp4" }, thumbnail: { url: "about:blank" }, render_time_seconds: 0, billed_output_seconds: 9 },
            cost_usd: 0, latency_ms: delay, created_at: new Date().toISOString(),
          });
          await step(ctx, `Rendered ${aspect} (mock)`, ++i / ctx.aspects.length, { render_id: id });
        }
        return { ...m, renders };
      },
    },
  });
}

/** Ready-to-use mock `Pipeline` (contracts §7 interface). */
export function createMockPipeline(workflow: Workflow = "localized-broll", opts: MockOptions & { dataDir?: string; persist?: boolean } = {}) {
  return asPipeline(createMockPipelineDefinition(workflow, opts), { dataDir: opts.dataDir, persist: opts.persist });
}
export type { Manifest };

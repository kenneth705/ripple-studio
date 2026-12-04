/**
 * Demo CLI:  npm run demo -w pipelines/ugc -- --format skit --aspect 9:16
 *   --format skit|dtc        creative format (default skit)
 *   --aspect 9:16[,4:5,1:1]  render aspects (default 9:16)
 *   --project <id>           project id (default ugc-<format>); reruns resume from the manifest
 *   --stage <name>           run one stage only
 *   --edit "s3=new line"     edit one beat's spoken line + caption, invalidate only that beat, rerun generate -> render
 *   --template <dir>         template folder (default packages/compositions/templates/ugc)
 *   --reset-brand            replace the project's brand with packages/compositions/brand/brand.json (re-compose/render only)
 *   --quality draft|standard|high   --data <dir>
 * FAL_KEY comes from the environment only. Nothing here reads or prints keys.
 */
import path from "node:path";
import { changedDependencyKeys, invalidateAssets } from "@ripple/core/invalidate";
import { createProject, loadDefaultBrand, loadManifest, manifestExists, runPipeline, saveManifest, templateDirFor } from "@ripple/core/node";
import type { AspectRatio, Manifest, ProgressEvent, RenderQuality, Stage } from "@ripple/core/schema";
import { DEMO_BRIEF, FALLBACK_BRAND, PRESENTER } from "./demo";
import { createUgcDefinition } from "./pipeline";


function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}


function resolveTemplate(): string {
  const explicit = arg("template");
  return explicit ? path.resolve(explicit) : templateDirFor("ugc");
}

async function main() {
  const fmtArg = arg("format") ?? "skit";
  const format = fmtArg.startsWith("skit") || fmtArg === "2015-vs-2026" ? "2015-vs-2026" : "direct-to-camera";
  const aspects = (arg("aspect") ?? "9:16").split(",") as AspectRatio[];
  const pid = arg("project") ?? `ugc-${format === "2015-vs-2026" ? "skit" : "dtc"}`;
  const dataDir = arg("data");
  const quality = (arg("quality") ?? "standard") as RenderQuality;
  const templateDir = resolveTemplate();
  const edit = arg("edit");
  const only = arg("stage") as Stage | undefined;

  let m: Manifest;
  if (await manifestExists(pid, dataDir)) {
    m = await loadManifest(pid, dataDir);
    if (process.argv.includes("--reset-brand")) m = await saveManifest({ ...m, brand: await loadDefaultBrand() }, dataDir);
  } else {
    const brand = await loadDefaultBrand().catch(() => FALLBACK_BRAND);
    m = await createProject(
      { name: `UGC ${format}`, workflow: "ugc", brief: DEMO_BRIEF, params: { format, presenter: PRESENTER, synthetic_disclosure: true }, aspect_ratios: aspects },
      { id: pid, dataDir, brand },
    );
  }
  const def = createUgcDefinition({ templateDir, quality, dataDir });
  const stages = new Map<string, { t0: number; ms?: number }>();
  const onProgress = (e: ProgressEvent) => {
    if (e.status === "started") stages.set(e.stage, { t0: Date.now() });
    if (e.status === "completed" || e.status === "failed") stages.get(e.stage)!.ms = Date.now() - stages.get(e.stage)!.t0;
    const tag = `[${e.stage}${e.status === "progress" ? "" : " " + e.status}]`;
    if (e.message || e.status !== "progress") process.stderr.write(`${tag} ${e.message ?? e.error ?? ""}\n`);
  };

  const before = new Set(m.assets.map((a) => a.id));
  let run = { aspects, onProgress, dataDir } as Parameters<typeof runPipeline>[2];
  if (edit) {
    const [sid, ...rest] = edit.split("=");
    const text = rest.join("=").trim();
    const sc = m.scenes.find((s) => s.id === sid);
    if (!sc || !text) throw new Error(`--edit expects "<scene id>=<new line>"; scenes: ${m.scenes.map((s) => s.id).join(", ")}`);
    const next: Manifest = { ...m, scenes: m.scenes.map((s) => (s.id === sid ? { ...s, params: { ...s.params, line: text, caption: text } } : s)) };
    const keys = [...changedDependencyKeys(m, next), `scene:${sid}`];
    m = invalidateAssets(next, keys).manifest;
    await saveManifest(m, dataDir);
    process.stderr.write(`edit: ${sid} -> "${text}"; invalidated: ${m.assets.filter((a) => a.invalidated).map((a) => a.id).join(", ")}\n`);
    run = { ...run, stage: undefined };
    for (const st of ["generate", "compose", "render"] as const) m = await runPipeline(def, m, { ...run, stage: st });
  } else {
    m = await runPipeline(def, m, only ? { ...run, stage: only } : run);
  }

  // Report
  const fresh = m.assets.filter((a) => !before.has(a.id) && a.endpoint_id !== "local:ffmpeg");
  const called = fresh.filter((a) => !a.cache_hit);
  const cost = m.assets.filter((a) => !before.has(a.id)).reduce((s, a) => s + (a.cost_usd ?? 0), 0);
  const report = {
    project: m.id,
    data_dir: dataDir ?? "(default)",
    stage_ms: Object.fromEntries([...stages].map(([k, v]) => [k, v.ms])),
    new_assets: fresh.map((a) => ({ id: a.id, role: a.role, scene: a.scene_id, endpoint: a.endpoint_id, latency_ms: a.latency_ms, cache_hit: a.cache_hit, cost_usd: a.cost_usd })),
    fal_calls_this_run: called.length,
    est_cost_usd_this_run: Math.round(cost * 1000) / 1000,
    renders: m.renders.filter((r) => r.status === "succeeded").map((r) => ({ id: r.id, aspect: r.aspect, backend: r.backend, ms: r.latency_ms, path: r.local_path })),
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

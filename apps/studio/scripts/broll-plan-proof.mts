/**
 * Prove the grounded B-roll on a real project: read the ad (vision LLM), derive a B-roll child exactly like the studio's
 * "Make B-roll" dialog, run its analyze stage (the plan; + the sample's structure read), and write the understanding and
 * the plan to <out>/. With --stages analyze,generate,compose,render the child is generated and rendered end to end and
 * the MP4 is copied next to the JSON. Only CREATES projects (an existing child of the same parent/market/sample is reused).
 *
 *   cd apps/studio && RIPPLE_DATA_DIR=<data> npx tsx scripts/broll-plan-proof.mts --parent <id> --out <dir>
 *       [--market london] [--sample none|fixture:<stem>|render:<project>/<render>|upload:<sha>] [--stages analyze]
 *       [--aspects 9:16] [--quality draft]
 */
import fs from "node:fs";
import path from "node:path";
import { runPipeline } from "@ripple/core/node";
import type { AspectRatio, RenderQuality, Stage } from "@ripple/core/schema";
import { createLocalizedBroll } from "@ripple/localized-broll";
import { deriveProject } from "../lib/lifecycle";
import { DATA_DIR } from "../lib/paths";
import { loadManifest, saveManifest } from "../lib/store";
import { understandProject } from "../lib/understanding";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const parentId = opt("--parent");
const out = path.resolve(opt("--out") ?? "");
if (!parentId || !opt("--out")) throw new Error("--parent and --out are required");
const market = opt("--market") ?? "london";
const sq = opt("--sample") ?? "none";
const sample = sq === "none" ? null : { kind: sq.slice(0, sq.indexOf(":")) as "render" | "upload" | "fixture", id: sq.slice(sq.indexOf(":") + 1) };
const stages = (opt("--stages") ?? "analyze").split(",") as Stage[];
const aspects = (opt("--aspects") ?? "9:16").split(",") as AspectRatio[];
const quality = (opt("--quality") ?? "draft") as RenderQuality;
fs.mkdirSync(out, { recursive: true });
const write = (f: string, v: unknown) => fs.writeFileSync(path.join(out, f), JSON.stringify(v, null, 2) + "\n");

const parent = await loadManifest(parentId);
if (!parent) throw new Error(`no project ${parentId} in ${DATA_DIR}`);
console.log(`data ${DATA_DIR}\nparent ${parent.id} (${parent.name})`);

const t0 = Date.now();
const read = await understandProject(parent);
console.log(`understanding: ${read.cache_hit ? "cached" : `read in ${((Date.now() - t0) / 1000).toFixed(1)} s`} by ${read.model.model}`);
write("understanding.json", { parent: parent.id, ...read });

const d = await deriveProject(parent.id, { to: "broll", options: { market }, sample, understanding: read.understanding });
console.log(`child ${d.projectId} (${d.created ? "created" : "existing"}); first Run ≈ $${d.estimate.usd} (${d.estimate.note})`);
let m = (await loadManifest(d.projectId))!;
// Only the asked aspects are rendered (the child keeps the parent's aspect list otherwise).
if (stages.includes("render") && aspects.join() !== m.aspect_ratios.join()) m = await saveManifest({ ...m, aspect_ratios: aspects });

const def = createLocalizedBroll({ dataDir: DATA_DIR, renderQuality: quality });
let spent = 0;
for (const stage of stages) {
  const ts = Date.now();
  m = await runPipeline(def, m, {
    stage, aspects, dataDir: DATA_DIR,
    onProgress: (e) => {
      if (e.cost_usd && !e.cache_hit) spent += e.cost_usd;
      if (e.message && !/^(reused|cache_hit|queue:)/.test(e.message)) console.log(`  [${stage}] ${e.message}`);
    },
  });
  console.log(`${stage} done in ${((Date.now() - ts) / 1000).toFixed(1)} s`);
}

const an = m.analysis as Record<string, any>;
const planAsset = m.assets.find((a) => a.id === an?.plan_assets?.plan);
write("plan.json", {
  parent: { id: parent.id, name: parent.name },
  child: { id: m.id, name: m.name, market, aspects: m.aspect_ratios },
  structure_source: an?.source_mode, sample: (m.params as { sample?: unknown }).sample ?? null,
  brief: { product: m.brief.product, audience: m.brief.audience, approved_copy: m.brief.approved_copy },
  models: {
    understanding: read.model, plan: an?.llm?.text, structure_read: an?.source_mode === "sample" ? an?.llm?.vision : undefined,
    plan_cost_usd: planAsset?.cost_usd, plan_cache_hit: planAsset?.cache_hit,
  },
  broll_plan: an?.broll_plan,
  cut: {
    duration_s: an?.structure?.source?.duration_s,
    shots: (an?.shots ?? []).map((s: any) => ({ id: s.id, duration_s: s.duration_s, source: s.source, shot_type: s.shot_type, camera_move: s.camera_move, text: s.text, image_prompt: s.image_prompt, motion_prompt: s.motion_prompt })),
  },
  sample_structure: an?.source_mode === "sample" ? { concept: an.structure.concept, subject: an.structure.subject, shots: an.structure.shots.length } : undefined,
  fal_spend_this_run_usd: Math.round(spent * 1000) / 1000,
});
const r = [...m.renders].reverse().find((x) => x.status === "succeeded" && x.local_path);
if (stages.includes("render") && r?.local_path) {
  fs.copyFileSync(path.join(DATA_DIR, "projects", m.id, r.local_path), path.join(out, `${m.id}-${r.aspect.replace(":", "x")}.mp4`));
  console.log(`render → ${out}`);
}
console.log(`wrote ${out}`);

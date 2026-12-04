/**
 * Diversity variants from the command line (same code path as POST /api/projects/[id]/variants + /apply).
 *   npx tsx apps/studio/scripts/variants-batch.mts --project design-sample [--n 8] [--prefix v2-var] [--fallback] [--skip-judge]
 * --fallback skips the LLM planner (deterministic rotation, no scenes = no image spend).
 * FAL_KEY from the environment only.
 */
import { contextOf, loadBrandRules, loadManifest, planVariants, runVariantBatch, startBatch } from "@ripple/core/node";
import { masterParts, estimateVariantCost, fallbackSpecs } from "@ripple/core/diversity";
import { copyWarnings } from "@ripple/core/brand-rules";

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (k: string) => process.argv.includes(`--${k}`);
const project = arg("project") ?? "design-sample";
const n = Number(arg("n") ?? 8);
const o = { idPrefix: arg("prefix"), skipJudge: flag("skip-judge"), onProgress: (m: string) => console.log(`· ${m}`) };

let plan;
if (flag("fallback")) {
  const m = await loadManifest(project);
  const specs = fallbackSpecs(contextOf(m), m.brand, n);
  const p = masterParts(m.design!);
  plan = { specs, repairs: [], warnings: copyWarnings({ headline: p.headline?.text, subhead: p.subhead?.text }, (await loadBrandRules(m.brand.preset_id)).rules), models: { planner: { endpoint_id: "none", model: "fallback", cost_usd: 0 } }, cost: estimateVariantCost(specs) };
} else {
  plan = await planVariants(project, n, o);
  console.log(`plan ${plan.id}: ${plan.specs.length} specs, est $${plan.cost.usd} (${plan.cost.image_gens} image gens)${plan.models.planner.fallback ? ` FALLBACK: ${plan.models.planner.fallback}` : ""}`);
}
for (const s of plan.specs) console.log(`  ${s.id} ${s.family} / ${s.visual.kind}${s.visual.scene_id ? `:${s.visual.scene_id}` : ""} / ${s.color.ground}${s.color.gradient_to ? `>${s.color.gradient_to}` : ""} — ${s.angle}`);
for (const r of plan.repairs) console.log(`  repair: ${r}`);
const batch = await startBatch(project, "id" in plan ? (plan as { id: string }).id : undefined);
const done = await runVariantBatch(batch, plan, o);
console.log(JSON.stringify({ id: done.id, status: done.status, error: done.error, diversity: done.diversity, cost_usd: done.cost_usd, children: done.children.map((c) => ({ id: c.project_id, family: c.family, visual: c.visual, legibility: c.legibility, judge: c.judge, regenerated: c.regenerated })) }, null, 2));

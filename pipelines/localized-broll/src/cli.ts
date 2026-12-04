/**
 * Demo CLI:  npm run demo -w pipelines/localized-broll -- --market tokyo --aspect 1:1
 * One project (default id "localized-broll-demo") is reused across runs; a different --market is applied
 * like a studio PATCH (diff keys -> invalidate dependants) so only location-dependent assets regenerate.
 * FAL_KEY comes from the environment; it is never printed or written.
 */
import path from "node:path";
import { brandDir as defaultBrandDir, createProject, dataDir, loadDefaultBrand, loadManifest, manifestExists, runPipeline, saveManifest, templateDirFor, type PipelineDefinition } from "@ripple/core/node";
import { ASPECTS, type AspectRatio, type Manifest } from "@ripple/core/schema";
import { MARKETS } from "./config";
import { demoBrand, demoProjectBody, switchMarket } from "./market";
import { createLocalizedBroll, type RunStats, type StatEvent } from "./pipeline";


function parseArgs(argv: string[]) {
  const a: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (!k.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) a[k.slice(2)] = "true";
    else {
      a[k.slice(2)] = next;
      i++;
    }
  }
  return a;
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function summarize(stats: StatEvent[]): string[] {
  const lines: string[] = [];
  const by = (o: StatEvent["outcome"]) => stats.filter((e) => e.outcome === o);
  const fal = by("fal_call");
  const hits = by("cache_hit");
  const reused = by("reused");
  const cost = fal.reduce((s, e) => s + e.cost_usd, 0);
  lines.push(`new fal calls: ${fal.length}  cache hits: ${hits.length}  reused in place: ${reused.length}  local text: ${by("local").length}  est. cost: $${cost.toFixed(2)}`);
  const key = (e: StatEvent) => `${e.role}${e.scene_id ? `:${e.scene_id}` : ""}`;
  const fmt = (es: StatEvent[]) => (es.length ? es.map((e) => `${key(e)}${e.latency_ms ? ` (${sec(e.latency_ms)})` : ""}`).join(", ") : "-");
  lines.push(`  fal calls : ${fmt(fal)}`);
  lines.push(`  cache hits: ${fmt(hits)}`);
  lines.push(`  reused    : ${fmt(reused.filter((e) => e.role !== "ui_text" && e.role !== "caption"))}${reused.some((e) => e.role === "ui_text") ? ", ui_text x" + reused.filter((e) => e.role === "ui_text").length : ""}`);
  return lines;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const market = (args.market ?? "singapore").toLowerCase();
  if (!MARKETS[market]) console.warn(`note: "${market}" has no preset; known markets: ${Object.keys(MARKETS).join(", ")}`);
  const aspects = (args.aspect ?? "1:1").split(",").map((s) => s.trim()) as AspectRatio[];
  for (const a of aspects) if (!(a in ASPECTS)) throw new Error(`unknown aspect ${a}`);
  const projectId = args.project ?? "localized-broll-demo";
  const stage = args.stage as "analyze" | "generate" | "compose" | "render" | undefined;

  const templateDir = args.template ? path.resolve(args.template) : templateDirFor("localized-broll");
  const brandDir = defaultBrandDir();
  console.log(`template: ${templateDir}`);

  const stats: RunStats = { events: [] };
  const def: PipelineDefinition = createLocalizedBroll({ templateDir, brandDir, stats, renderQuality: (args.quality as "draft" | "standard" | "high") ?? "standard" });

  let m: Manifest;
  if (await manifestExists(projectId)) {
    m = await loadManifest(projectId);
    const cur = (m.params as { market?: string }).market;
    if (cur !== market) {
      const sw = switchMarket(m, market);
      const roles = new Map<string, number>();
      for (const id of sw.invalidated) {
        const a = sw.manifest.assets.find((x) => x.id === id)!;
        roles.set(a.role, (roles.get(a.role) ?? 0) + 1);
      }
      console.log(`market ${cur} -> ${market}`);
      console.log(`  changed dependency keys: ${sw.changedKeys.join(", ")}`);
      console.log(`  invalidated ${sw.invalidated.length} assets: ${[...roles].map(([r, n]) => `${r} x${n}`).join(", ")}`);
      const kept = sw.manifest.assets.filter((a) => a.status !== "superseded" && !a.invalidated).map((a) => a.role);
      const keptCount = new Map<string, number>();
      for (const r of kept) keptCount.set(r, (keptCount.get(r) ?? 0) + 1);
      console.log(`  untouched: ${[...keptCount].map(([r, n]) => `${r} x${n}`).join(", ")}`);
      m = await saveManifest(sw.manifest);
    }
    if (args["reset-brand"]) {
      // Projects created before the brand kit landed carry a stand-in brand; brand edits only re-compose/render.
      m = await saveManifest({ ...m, brand: await loadDefaultBrand() });
      console.log("brand reset to packages/compositions/brand/brand.json");
    }
  } else {
    m = await createProject(demoProjectBody(market, await demoBrand()), { id: projectId });
  }

  const t0 = Date.now();
  const onProgress = (e: { stage: string; status: string; message?: string }) => {
    if (e.status === "started" || e.status === "completed" || e.status === "failed") console.log(`[${e.stage}] ${e.status}${e.message ? ` ${e.message}` : ""}`);
    else if (e.message && !/^queue:|^cache hit|^(reused|fal_call|cache_hit|local) /.test(e.message)) console.log(`   ${e.stage}: ${e.message}`);
  };

  if (args.regen) {
    const sceneId = args.regen;
    const target = m.assets.find((a) => a.role === "reference_image" && a.scene_id === sceneId && a.status !== "superseded");
    if (!target) throw new Error(`no current reference_image for scene ${sceneId}`);
    console.log(`regenerating ${target.id} (${sceneId}) and its clip`);
    const { asPipeline } = await import("@ripple/core/node");
    const p = asPipeline(def, {});
    m = await saveManifest(await p.regenerateAsset(m, target.id, { onProgress: () => undefined, signal: new AbortController().signal }));
    m = await runPipeline(def, m, { stage: "compose", onProgress });
    m = await runPipeline(def, m, { stage: "render", aspects, onProgress });
  } else {
    m = await runPipeline(def, m, { stage, aspects, onProgress });
  }

  console.log("\n== stage latency ==");
  for (const s of ["analyze", "generate", "compose", "render"] as const) {
    const st = m.stages[s];
    if (st.started_at && st.finished_at) console.log(`${s.padEnd(9)} ${sec(Date.parse(st.finished_at) - Date.parse(st.started_at))}`);
  }
  console.log(`total     ${sec(Date.now() - t0)}`);
  console.log("\n== generation (this run) ==");
  for (const l of summarize(stats.events)) console.log(l);
  const lastRenders = m.renders.filter((r) => r.status === "succeeded").slice(-aspects.length);
  console.log("\n== renders ==");
  for (const r of lastRenders) console.log(`${r.aspect}  ${path.join(dataDir(), "projects", m.id, r.local_path ?? "")}  (${sec(r.latency_ms)})`);
}

main().catch((e) => {
  const body = (e as { body?: unknown }).body;
  console.error(e instanceof Error ? `${e.name}: ${e.message}${body ? " " + JSON.stringify(body).slice(0, 800) : ""}` : e);
  process.exit(1);
});

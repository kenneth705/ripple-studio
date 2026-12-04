/**
 * Run pipeline stages for one project with a fal transport that REFUSES every call and upload, so the run can only
 * use reused / cached assets and local work (compose, local Hyperframes render). Optional B-roll market switch,
 * applied exactly like the studio's PATCH (market preset copy + core invalidation).
 *
 *   npx tsx apps/studio/scripts/cache-only-run.mts --data <dir> --project <id> [--market singapore]
 *       [--stages analyze,generate,compose,render] [--aspects 9:16,4:5] [--quality draft] [--dry-run] [--qa]
 *
 * --qa lets the review stage's vision QA through (~$0.01 per aspect); every other fal call is still refused.
 *
 * --dry-run works on a copy-on-write clone of the data dir (the source is never written) and stops before render.
 * A real run backs the manifest up to <data>/backups/ first, saves after every stage, and writes a studio-format
 * run log (runs/run-<base36>-<hex6>.jsonl) so the studio shows it. Any refused fal call aborts with exit code 1.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changedDependencyKeys, invalidateAssets } from "@ripple/core";
import { getTransport, runPipeline, type FalTransport, type PipelineDefinition } from "@ripple/core/node";
import { Manifest, type AspectRatio, type ProgressEvent, type RenderQuality, type Stage } from "@ripple/core/schema";
import { createLocalizedBroll, MARKETS } from "@ripple/localized-broll";
import { createUgcDefinition } from "@ripple/pipeline-ugc";
import { createStaticToMotion } from "@ripple/static-to-motion";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const src = path.resolve(opt("--data") ?? process.env.RIPPLE_DATA_DIR ?? "data");
const id = opt("--project");
if (!id) throw new Error("--project required");
const dryRun = args.includes("--dry-run");
const market = opt("--market");
const quality = (opt("--quality") ?? "draft") as RenderQuality;
const aspects = opt("--aspects")?.split(",") as AspectRatio[] | undefined;
let stages = (opt("--stages") ?? "analyze,generate,compose,render").split(",") as Stage[];
if (dryRun) stages = stages.filter((s) => s !== "render");

let data = src;
let tmp: string | undefined;
if (dryRun) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-cache-only-"));
  data = path.join(tmp, "data");
  execFileSync("cp", ["-c", "-R", src, data]);
}

const calls: string[] = [];
// --qa: the review stage's vision QA goes through (openrouter/router/vision + its frame-sheet uploads, ~$0.01 per
// aspect, cached by input); every other fal call is still refused.
const allowQa = args.includes("--qa");
const qaCalls: string[] = [];
const transport: FalTransport = {
  async subscribe(endpointId, o) {
    if (allowQa && endpointId === "openrouter/router/vision") {
      qaCalls.push(endpointId);
      return getTransport().subscribe(endpointId, o);
    }
    calls.push(`subscribe ${endpointId} ${JSON.stringify(o.input).slice(0, 160)}`);
    throw new Error(`FAL CALL REFUSED: ${endpointId}`);
  },
  async upload(file, o) {
    if (allowQa) return getTransport().upload(file, o);
    calls.push("upload");
    throw new Error("FAL UPLOAD REFUSED");
  },
};

const file = path.join(data, "projects", id, "manifest.json");
const raw = fs.readFileSync(file, "utf8");
let m = Manifest.parse(JSON.parse(raw));
const save = (next: Manifest) => {
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(Manifest.parse(next), null, 2));
  fs.renameSync(tmpFile, file);
};
if (!dryRun) {
  const dir = path.join(src, "backups", `cache-only-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), raw);
  console.log(`backup ${path.join(dir, `${id}.json`)}`);
}

if (market) {
  if (m.workflow !== "localized-broll") throw new Error("--market only applies to localized-broll");
  const presetKeys = new Set(Object.values(MARKETS).flatMap((mk) => Object.keys(mk.localized_copy)));
  const own = Object.fromEntries(Object.entries((m.params.localized_copy ?? {}) as Record<string, string>).filter(([k]) => !presetKeys.has(k)));
  const next = { ...m, params: { ...m.params, market, localized_copy: { ...(MARKETS[market]?.localized_copy ?? {}), ...own } }, updated_at: new Date().toISOString() };
  const keys = changedDependencyKeys(m, next);
  const r = invalidateAssets(next, keys);
  console.log(`market ${String(m.params.market)} -> ${market}: keys ${keys.join(", ")}; invalidated ${r.invalidated.length}`);
  m = r.manifest;
  if (!dryRun) save(m);
}

const def: PipelineDefinition =
  m.workflow === "static-to-motion"
    ? createStaticToMotion({ dataDir: data, transport, quality })
    : m.workflow === "localized-broll"
      ? createLocalizedBroll({ dataDir: data, transport, renderQuality: quality })
      : createUgcDefinition({ dataDir: data, transport, quality });

const runId = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const log = path.join(data, "projects", id, "runs", `${runId}.jsonl`);
let seq = 0;
const onProgress = (e: ProgressEvent) => {
  const ev = { ...e, project_id: id, run_id: runId, seq: ++seq };
  if (!dryRun) fs.appendFileSync(log, JSON.stringify(ev) + "\n");
  if (e.status !== "progress" || e.asset_id || e.render_id) console.log(`  ${e.stage} ${e.status} ${(e.error ?? e.message ?? "").slice(0, 110)}${e.cache_hit ? " [cache]" : ""}`);
};
if (!dryRun) fs.mkdirSync(path.dirname(log), { recursive: true });

const before = new Set(m.assets.map((a) => a.id));
let error: string | undefined;
try {
  for (const stage of stages) {
    m = await runPipeline(def, m, { stage, aspects, dataDir: data, persist: false, runId, onProgress });
    if (!dryRun) save({ ...m, updated_at: new Date().toISOString() });
  }
} catch (e) {
  error = e instanceof Error ? e.message : String(e);
  const em = (e as { manifest?: Manifest }).manifest;
  if (em && !dryRun) save(em);
}
const added = m.assets.filter((a) => !before.has(a.id));
const paid = added.filter((a) => !a.endpoint_id.startsWith("local:") && !a.cache_hit);
console.log(
  `${id}: stages ${stages.join(",")} new assets ${added.length} (cache_hit ${added.filter((a) => a.cache_hit).length}, local ${added.filter((a) => a.endpoint_id.startsWith("local:")).length}, paid ${paid.length}) fal_calls ${calls.length}${error ? ` ERROR ${error}` : ""}`,
);
for (const c of calls) console.log(`  refused: ${c}`);
if (qaCalls.length) console.log(`  vision QA calls (--qa): ${qaCalls.length}`);
console.log(`stages: ${Object.entries(m.stages).map(([k, v]) => `${k}=${v.status}`).join(" ")}; renders ${m.renders.length}`);
if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
process.exit(error || calls.length || paid.length ? 1 : 0);

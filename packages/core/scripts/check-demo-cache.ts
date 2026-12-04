/**
 * Demo cache check (no fal calls, no renders). Clones a data dir (APFS clone, the source is never written),
 * loads every project manifest and runs each workflow's analyze + generate stages with the CURRENT code and a
 * transport that refuses every fal call/upload. Passes only when every project completes with zero fal calls,
 * i.e. every already-generated asset still reuses or cache-hits (its input hash did not change).
 *
 *   npx tsx packages/core/scripts/check-demo-cache.ts [/path/to/data]   (default: $RIPPLE_DATA_DIR or <repo>/data)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPipeline, repoRoot, type FalTransport, type Manifest, type PipelineDefinition } from "@ripple/core/node";
import { createStaticToMotion } from "@ripple/static-to-motion";
import { createLocalizedBroll } from "@ripple/localized-broll";
import { createUgcDefinition } from "@ripple/pipeline-ugc";

const src = path.resolve(process.argv[2] ?? process.env.RIPPLE_DATA_DIR ?? path.join(repoRoot(), "data"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-cache-check-"));
const data = path.join(tmp, "data");
execFileSync("cp", ["-c", "-R", src, data]); // copy-on-write clone; the checks write asset clones into it
console.log(`source ${src}\nclone  ${data}\n`);

const calls: string[] = [];
const transport: FalTransport = {
  async subscribe(endpointId, o) {
    calls.push(`subscribe ${endpointId} ${JSON.stringify(o.input).slice(0, 160)}`);
    throw new Error(`FAL CALL REFUSED: ${endpointId}`);
  },
  async upload() {
    calls.push("upload");
    throw new Error("FAL UPLOAD REFUSED");
  },
};
// Downloads of already-paid fal storage files (e.g. SAM masks) are not billed: allowed, counted for information.
const fetches: string[] = [];
const fetchCounted = ((u: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  fetches.push(String(u));
  return fetch(u, init);
}) as typeof fetch;

function defFor(m: Manifest): PipelineDefinition {
  if (m.workflow === "static-to-motion") return createStaticToMotion({ dataDir: data, transport, fetch: fetchCounted });
  if (m.workflow === "localized-broll") return createLocalizedBroll({ dataDir: data, transport, fetch: fetchCounted });
  return createUgcDefinition({ dataDir: data, transport, fetch: fetchCounted });
}

let failed = 0;
for (const id of fs.readdirSync(path.join(data, "projects")).sort()) {
  const file = path.join(data, "projects", id, "manifest.json");
  if (!fs.existsSync(file)) continue;
  const before = JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
  calls.length = 0;
  fetches.length = 0;
  let m = before;
  let error: string | undefined;
  try {
    for (const stage of ["analyze", "generate"] as const) m = await runPipeline(defFor(m), m, { stage, dataDir: data, persist: false });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const known = new Set(before.assets.map((a) => a.id));
  const added = m.assets.filter((a) => !known.has(a.id));
  const paid = added.filter((a) => !a.endpoint_id.startsWith("local:") && !a.cache_hit);
  const ok = !error && calls.length === 0 && paid.length === 0;
  if (!ok) failed++;
  const live = m.assets.filter((a) => a.status === "succeeded");
  console.log(
    `${ok ? "OK  " : "FAIL"} ${id.padEnd(42)} ${m.workflow.padEnd(17)} live=${live.length} new=${added.length} (cache_hit=${added.filter((a) => a.cache_hit).length}, local=${added.filter((a) => a.endpoint_id.startsWith("local:")).length}) fal_calls=${calls.length} downloads=${fetches.length}${error ? ` error=${error.slice(0, 200)}` : ""}`,
  );
  for (const c of calls) console.log(`       ${c}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} project(s) would make fal calls` : "\nall projects: zero fal calls (every asset reuses or cache-hits)");
process.exit(failed ? 1 : 0);

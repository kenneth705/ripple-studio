/**
 * V3 reference ad, end to end from the command line (the same code as POST /api/projects/import?kind=reference_ad):
 * upload a competitor static, read it into layers (analyze + generate on fal), recreate it with a brand, wait.
 *
 *   cd apps/studio && npx tsx scripts/reference-recreate.mts \
 *     --file <competitor.jpg> --brand rippling [--brief "…"] [--line "Hey, SF startups" --line "$500 off your first bill"]
 *
 * RIPPLE_DATA_DIR picks the data folder. Prints the project id, status and the recreate report.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { inputDef } from "../lib/registry";
import { ingestUpload } from "../lib/uploads";
import { analyzeGenerateRecreate, importReferenceAd } from "../lib/reference-recreate";
import { loadManifest } from "../lib/store";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const all = (n: string) => args.flatMap((a, i) => (a === n && args[i + 1] ? [args[i + 1]!] : []));
// --project <id>: resume an existing reference project (re-run analyze + generate + recreate on it).
const resume = opt("--project");
if (resume) {
  const { setReferenceStatus } = await import("../lib/reference-recreate");
  await setReferenceStatus(resume, "analyzing");
  await analyzeGenerateRecreate(resume);
  const m = await loadManifest(resume);
  console.log(JSON.stringify({ id: resume, reference: m?.params.reference, copy: m?.brief.approved_copy }, null, 2));
  process.exit(0);
}
const file = opt("--file");
if (!file) throw new Error("--file or --project required");
const buf = await fs.readFile(file);
const up = await ingestUpload(new Blob([new Uint8Array(buf)]).stream(), { limits: inputDef("static-to-motion", "source")!, declaredBytes: buf.length, name: path.basename(file) });
let job: Promise<void> = Promise.resolve();
const t0 = Date.now();
const res = await importReferenceAd(
  { upload_sha: up.id, brand_id: opt("--brand") ?? "rippling", brief: opt("--brief"), lines: all("--line"), name: opt("--name") },
  (id) => (job = analyzeGenerateRecreate(id)),
  async (id) => {
    const { recreateReference } = await import("../lib/reference-recreate");
    job = recreateReference(id).then(() => {});
  },
);
console.log(`project ${res.manifest.id} (${res.status})`);
await job;
const m = await loadManifest(res.manifest.id);
console.log(JSON.stringify({ id: m?.id, secs: Math.round((Date.now() - t0) / 1000), reference: m?.params.reference, copy: m?.brief.approved_copy }, null, 2));
process.exit(0);

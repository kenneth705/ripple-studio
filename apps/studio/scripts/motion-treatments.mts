/**
 * Make layered motion projects from a static (same path as the lifecycle strip's Make motion, no fal calls):
 *   npx tsx scripts/motion-treatments.mts <projectId> [assemble|parallax|kinetic|product …] [--build]
 * No treatment = the one that suits the ad. An existing child with the same treatment is reused. --build also builds
 * every aspect's bundle and prints its folder (render with `npx hyperframes@0.9.13 render <folder>` after copying
 * index-*.html to index.html).
 */
import { buildBundle } from "@ripple/core/node";
import { isMotionTreatment } from "@ripple/design";
import { deriveProject } from "../lib/lifecycle";
import { DATA_DIR } from "../lib/paths";

const args = process.argv.slice(2);
const build = args.includes("--build");
const [parent, ...rest] = args.filter((a) => !a.startsWith("--"));
if (!parent) throw new Error("usage: motion-treatments.mts <projectId> [treatment …] [--build]");
const wanted = rest.filter(isMotionTreatment);
for (const treatment of wanted.length ? wanted : [undefined]) {
  const r = await deriveProject(parent, { to: "animate", options: treatment ? { treatment } : {} });
  const m = r.manifest;
  console.log(`${treatment ?? "default"} → ${m.id} (${r.created ? "new" : "existing"}) ${(m.params as { motion_treatment?: string }).motion_treatment ?? ""}${r.note ? `\n  note: ${r.note}` : ""}`);
  if (build && m.design) for (const aspect of m.aspect_ratios) console.log(`  bundle ${aspect}: ${(await buildBundle({ manifest: m, aspect, dataDir: DATA_DIR })).folder}`);
}

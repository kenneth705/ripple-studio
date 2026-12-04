/**
 * Static → design doc on an existing analysed Static → Motion project, with zero fal calls:
 *   npx tsx scripts/static-to-design.mts <projectId> [--id <newId>]
 * Creates a sibling project (composition.template "design", lineage derived_via "import", parent = the source),
 * then builds the design bundle for each of its aspects and prints the bundle folders (snapshot them with
 * `npx hyperframes@0.9.13 snapshot <folder> --at 5.5`). Never modifies the source project.
 */
import { buildBundle } from "@ripple/core/node";
import { designFromStaticProject } from "../lib/design-import";
import { loadManifest } from "../lib/store";
import { DATA_DIR } from "../lib/paths";

const [sourceId, ...rest] = process.argv.slice(2);
if (!sourceId) throw new Error("usage: static-to-design.mts <projectId> [--id <newId>]");
const idIdx = rest.indexOf("--id");
const id = idIdx >= 0 ? rest[idIdx + 1] : undefined;
const source = await loadManifest(sourceId);
if (!source) throw new Error(`project ${sourceId} not found in ${DATA_DIR}`);
const { manifest, warnings } = await designFromStaticProject(source, { id, adId: source.ad_id ?? source.id });
console.log(`Created ${manifest.id} (${manifest.design!.layers.length} layers: ${manifest.design!.layers.map((l) => `${l.id}:${l.role}`).join(", ")})`);
for (const w of warnings) console.log(`warning: ${w}`);
for (const aspect of manifest.aspect_ratios) {
  const b = await buildBundle({ manifest, aspect, dataDir: DATA_DIR });
  console.log(`bundle ${aspect}: ${b.folder}`);
}

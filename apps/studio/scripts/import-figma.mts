/**
 * Import Figma SVG exports from the command line (same path as POST /api/projects/import, no fal calls):
 *   npx tsx scripts/import-figma.mts <file.svg> [more.svg …] [--build]
 * Each file → upload library (private) → a new design project; --build also builds every aspect's bundle and prints
 * its folder (snapshot with `npx hyperframes@0.9.13 snapshot <folder>` after renaming index-*.html to index.html).
 */
import fs from "node:fs";
import path from "node:path";
import { buildBundle } from "@ripple/core/node";
import { importSvgProject, ingestSvg } from "../lib/design-import";
import { DATA_DIR } from "../lib/paths";

const args = process.argv.slice(2);
const build = args.includes("--build");
for (const file of args.filter((a) => !a.startsWith("--"))) {
  const buf = fs.readFileSync(file);
  const up = await ingestSvg(new Blob([new Uint8Array(buf)]).stream(), { declaredBytes: buf.length, name: path.basename(file) });
  const res = await importSvgProject({ upload_sha: up.id });
  const d = res.manifest.design!;
  console.log(`${path.basename(file)} → ${res.manifest.id} (${d.base.width}×${d.base.height}, aspects ${res.manifest.aspect_ratios.join(",")})`);
  for (const m of res.mapped ?? []) console.log(`  ${m.id.padEnd(16)} ${m.role.padEnd(9)} ${m.kind.padEnd(6)} via ${m.via}`);
  for (const w of res.warnings) console.log(`  warning: ${w}`);
  if (build) for (const aspect of res.manifest.aspect_ratios) console.log(`  bundle ${aspect}: ${(await buildBundle({ manifest: res.manifest, aspect, dataDir: DATA_DIR })).folder}`);
}

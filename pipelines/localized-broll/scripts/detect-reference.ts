/**
 * Print the shots detected in a reference video (local only, no fal): `npx tsx scripts/detect-reference.ts <video>`.
 * Uses the same detector + sha256 cache as the analyze stage.
 */
import { detectReference } from "../src/reference";

const file = process.argv[2];
if (!file) {
  console.error("usage: tsx scripts/detect-reference.ts <video>");
  process.exit(2);
}
const d = await detectReference(file);
console.log(`${d.probe.width}x${d.probe.height} ${d.probe.duration_s} s @ ${d.probe.fps} fps, ${d.shots.length} shots, ${d.keyframes.length} keyframes`);
for (const s of d.shots) console.log(`  shot ${s.index}: ${s.start_s.toFixed(2)}-${s.end_s.toFixed(2)} (${s.duration_s.toFixed(2)} s)`);

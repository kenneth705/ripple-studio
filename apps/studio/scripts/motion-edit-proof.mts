/**
 * "Edit this motion" proof: make (or reuse) the editable copy of a rendered Static → Motion treatment project, build
 * and render every size locally (draft), and write side-by-side contact sheets (original render | editable copy) at
 * the same times. No fal calls; the source project is only read.
 *
 *   RIPPLE_DATA_DIR=<data> npx tsx scripts/motion-edit-proof.mts <projectId> [--out <dir>] [--at 0.4,1.2,2.4,3.6,5.5,8.5]
 *       [--no-render] (build only)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { buildBundle } from "@ripple/core/node";
import { ASPECTS, type AspectRatio } from "@ripple/core/schema";
import { makeEditable } from "../lib/design-import";
import { DATA_DIR, projectDir } from "../lib/paths";
import { loadManifest } from "../lib/store";

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const id = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!id) throw new Error("usage: motion-edit-proof.mts <projectId> [--out dir] [--at t,…] [--no-render]");
const out = path.resolve(opt("--out") ?? "motion-edit-proof");
const times = (opt("--at") ?? "0.4,1.2,2.4,3.6,5.5,8.5").split(",").map(Number);
fs.mkdirSync(out, { recursive: true });

const src = await loadManifest(id);
if (!src) throw new Error(`no project ${id} in ${DATA_DIR}`);
const res = await makeEditable(id);
const m = res.manifest;
console.log(`${id} → ${m.id} (${res.created ? "new" : "existing"})`);
for (const w of res.warnings) console.log(`  warning: ${w}`);

const frame = (video: string, t: number, file: string) =>
  execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(t), "-i", video, "-frames:v", "1", file]);

for (const aspect of m.aspect_ratios as AspectRatio[]) {
  const b = await buildBundle({ manifest: m, aspect, dataDir: DATA_DIR });
  console.log(`  ${aspect}: bundle ${b.folder}`);
  if (args.includes("--no-render")) continue;
  if (b.composition !== "index.html") fs.copyFileSync(path.join(b.folder, b.composition), path.join(b.folder, "index.html"));
  const mp4 = path.join(out, `${m.id}-${ASPECTS[aspect].slug}.mp4`);
  execFileSync("npx", ["hyperframes@0.9.13", "render", "--quality", "draft", "--output", mp4], { cwd: b.folder, stdio: "ignore" });
  const orig = [...src.renders].reverse().find((r) => r.aspect === aspect && r.status === "succeeded" && r.local_path && !r.endpoint_id?.startsWith("mock/"))
    ?? [...src.renders].reverse().find((r) => r.aspect === aspect && r.status === "succeeded" && r.local_path);
  if (!orig?.local_path) { console.log(`  ${aspect}: no original render to compare`); continue; }
  const origMp4 = path.join(projectDir(src.id), orig.local_path);
  // Sheet: one row per time, original left, editable right, each scaled to 360 px wide.
  const cw = 360, ch = Math.round((cw * ASPECTS[aspect].height) / ASPECTS[aspect].width), label = 34;
  const tiles: sharp.OverlayOptions[] = [];
  for (const [row, t] of times.entries()) {
    for (const [col, video] of [origMp4, mp4].entries()) {
      const png = path.join(out, `.f-${col}-${row}.png`);
      frame(video, t, png);
      tiles.push({ input: await sharp(png).resize(cw, ch).toBuffer(), left: col * (cw + 8), top: label + row * (ch + label) });
      fs.rmSync(png);
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cw * 2 + 8}" height="${label}"><text x="6" y="24" font-family="Helvetica" font-size="20" fill="#ddd">t = ${t}s   original (${orig.id})  |  editable (${m.id.slice(-6)})</text></svg>`;
    tiles.push({ input: Buffer.from(svg), left: 0, top: row * (ch + label) });
  }
  const sheet = path.join(out, `${src.id}-${ASPECTS[aspect].slug}.jpg`);
  await sharp({ create: { width: cw * 2 + 8, height: times.length * (ch + label), channels: 3, background: "#111" } }).composite(tiles).jpeg({ quality: 82 }).toFile(sheet);
  console.log(`  ${aspect}: ${sheet}`);
}

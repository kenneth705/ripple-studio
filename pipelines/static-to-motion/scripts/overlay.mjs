#!/usr/bin/env node
/** Debug: draw the layer-analysis boxes of a project over its upscaled source.
 *   node pipelines/static-to-motion/scripts/overlay.mjs <project_dir> <out.jpg> */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const [, , pdir, out] = process.argv;
const m = JSON.parse(fs.readFileSync(path.join(pdir, "manifest.json"), "utf8"));
const a = m.analysis.layers;
const up = [...m.assets].reverse().find((x) => x.role === "source_upscaled" && x.status === "succeeded");
const img = path.join(pdir, up.local_path);
const { width: W, height: H } = await sharp(img).metadata();
const boxes = [
  ...a.text_blocks.map((t) => [t.bbox, "red"]),
  ...a.products.map((p) => [p.bbox, "lime"]),
  ...(a.logo ? [[a.logo.bbox, "blue"]] : []),
  ...a.other_graphics.filter((g) => g.bbox).map((g) => [g.bbox, "orange"]),
];
const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${boxes
  .map(([b, c]) => `<rect x="${(b[0] * W) / 1000}" y="${(b[1] * H) / 1000}" width="${((b[2] - b[0]) * W) / 1000}" height="${((b[3] - b[1]) * H) / 1000}" fill="none" stroke="${c}" stroke-width="6"/>`)
  .join("")}</svg>`;
const full = await sharp(img).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
await sharp(full).resize({ width: 700 }).jpeg().toFile(out);
console.log(`${W}x${H} -> ${out}`);

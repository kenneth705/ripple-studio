#!/usr/bin/env node
/** Debug: contact sheet of a project's live generated layers on a blue checker-free backdrop.
 *   node pipelines/static-to-motion/scripts/contact.mjs <project_dir> <out.jpg> */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const [, , pdir, out] = process.argv;
const m = JSON.parse(fs.readFileSync(path.join(pdir, "manifest.json"), "utf8"));
const roles = ["product_cutout", "logo_cutout", "background_plate", "background_alt"];
const tiles = [];
for (const role of roles) {
  const a = [...m.assets].reverse().find((x) => x.role === role && x.status === "succeeded" && x.local_path);
  if (!a) continue;
  const buf = await sharp(path.join(pdir, a.local_path)).resize({ width: 420, height: 740, fit: "inside" }).png().toBuffer();
  tiles.push({ role, buf, meta: await sharp(buf).metadata() });
}
const W = tiles.length * 440 + 20;
const composites = tiles.map((t, i) => ({ input: t.buf, left: 20 + i * 440, top: 20 }));
await sharp({ create: { width: W, height: 780, channels: 3, background: "#3a6ea5" } }).composite(composites).jpeg().toFile(out);
console.log(tiles.map((t) => `${t.role} ${t.meta.width}x${t.meta.height}`).join(", "), "->", out);
console.log(JSON.stringify(m.analysis?.layers?.products), JSON.stringify(m.analysis?.warnings));

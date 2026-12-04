/**
 * Re-run the static → design conversion on an imported static (a design project that still holds its analysis,
 * plate and cutouts), in place, with zero fal calls: picks up import fixes (backing panels, text overlap, ink
 * guarantee) without re-uploading. Backs the manifest up to <data>/backups/ first; the old renders stay in history.
 *
 *   npx tsx apps/studio/scripts/redesign-static.mts --data <dir> --project <id> [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import { Manifest } from "@ripple/core/schema";
import { staticToDesign } from "@ripple/static-to-motion";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const data = path.resolve(opt("--data") ?? process.env.RIPPLE_DATA_DIR ?? "data");
const id = opt("--project");
if (!id) throw new Error("--project required");
const file = path.join(data, "projects", id, "manifest.json");
const raw = fs.readFileSync(file, "utf8");
const m = Manifest.parse(JSON.parse(raw));
const fontAssets = m.assets.filter((a) => a.role === "design_font" && a.status === "succeeded").map((a) => ({ family: (m.design?.fonts.find((f) => "revisionId" in f && f.revisionId === a.id)?.family ?? "Inter"), revisionId: a.id }));
const res = await staticToDesign(m, { projectDir: path.join(data, "projects", id), fontAssets, fontFamily: fontAssets[0]?.family ?? "Inter" });
for (const w of res.warnings) console.log(`warning: ${w}`);
for (const l of res.design.layers) console.log(`  ${String(l.z).padStart(2)} ${l.id.padEnd(14)} ${l.kind.padEnd(5)} box ${[l.box.x, l.box.y, l.box.w, l.box.h].map((n) => n.toFixed(1)).join(",")}${l.style.color ? ` color ${l.style.color}` : ""}${l.style.background ? ` bg ${l.style.background}` : ""}`);
if (args.includes("--dry-run")) process.exit(0);
const dir = path.join(data, "backups", `redesign-${new Date().toISOString().replace(/[:.]/g, "-")}`);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${id}.json`), raw);
const next = Manifest.parse({
  ...m, design: res.design, composition: { ...m.composition, template: "design" },
  stages: { ...m.stages, render: { status: "idle" }, review: { status: "idle" } }, updated_at: new Date().toISOString(),
});
fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
fs.renameSync(`${file}.tmp`, file);
console.log(`backup ${path.join(dir, `${id}.json`)}; ${id}: design rebuilt (${res.design.layers.length} layers). Now render: cache-only-run.mts --stages render,review`);

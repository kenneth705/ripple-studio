/**
 * Remove Rippling defaults seeded into non-Rippling projects (lib/seed-cleanup.ts). Every manifest it changes is
 * backed up byte-for-byte to <data>/backups/<ts>-seed-cleanup/<id>.json first. Rippling projects are never touched.
 *
 *   npx tsx apps/studio/scripts/seed-cleanup.mts [--data data] [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import { Manifest } from "@ripple/core/schema";
import { cleanSeededRippling } from "../lib/seed-cleanup";

const args = process.argv.slice(2);
const i = args.indexOf("--data");
const data = path.resolve(i >= 0 ? args[i + 1]! : process.env.RIPPLE_DATA_DIR ?? "data");
const dryRun = args.includes("--dry-run");
const backup = path.join(data, "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-seed-cleanup`);
const projects = path.join(data, "projects");

let changed = 0;
for (const id of fs.readdirSync(projects).sort()) {
  const file = path.join(projects, id, "manifest.json");
  if (!fs.existsSync(file)) continue;
  const raw = fs.readFileSync(file, "utf8");
  const m = Manifest.parse(JSON.parse(raw));
  const r = cleanSeededRippling(m);
  if (!r.changes.length) continue;
  changed++;
  console.log(`${id} (${m.brand.name}): ${r.changes.join(", ")}${r.invalidated.length ? `; invalidated ${r.invalidated.join(", ")}` : ""}`);
  if (dryRun) continue;
  fs.mkdirSync(backup, { recursive: true });
  fs.writeFileSync(path.join(backup, `${id}.json`), raw);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Manifest.parse({ ...r.manifest, updated_at: new Date().toISOString() }), null, 2));
  fs.renameSync(tmp, file);
}
console.log(`${changed} project(s) ${dryRun ? "would change" : "changed"}${changed && !dryRun ? `; backups in ${path.relative(process.cwd(), backup)}` : ""}`);

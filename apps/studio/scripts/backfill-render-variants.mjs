#!/usr/bin/env node
/**
 * Backfill `variant` (workflow / aspect / market / treatment / format) on existing RenderRecords.
 * New renders get it from core's render(); this fixes manifests written before that.
 *
 *   node apps/studio/scripts/backfill-render-variants.mjs [--data <dir>] [--dry-run]
 *
 * Idempotent: renders that already carry a variant are left alone. Before a manifest is changed, its exact
 * bytes are copied to <data>/backups/manifests-<timestamp>/<id>.json. Writes are atomic (tmp + rename).
 *
 * Inference: static-to-motion and ugc projects hold one variant each, so the project params are the truth.
 * Localized B-roll projects switch market over time, so the market is read from the render's own variables
 * (lower third / subhead name the city); only when nothing matches do we fall back to the project's market.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = path.resolve(opt("--data") ?? process.env.RIPPLE_DATA_DIR ?? path.join(here, "../../../data"));
const dryRun = args.includes("--dry-run");
const MARKETS = { singapore: "Singapore", london: "London", tokyo: "Tokyo" };

function marketFromVariables(vars) {
  const text = Object.values(vars ?? {})
    .filter((v) => typeof v === "string")
    .join(" | ")
    .toLowerCase();
  const hits = Object.keys(MARKETS).filter((k) => text.includes(MARKETS[k].toLowerCase()));
  return hits.length === 1 ? hits[0] : undefined;
}

function variantFor(m, r) {
  const p = m.params ?? {};
  const v = { workflow: m.workflow, aspect: r.aspect };
  if (m.workflow === "localized-broll") v.market = marketFromVariables(r.input?.variables) ?? p.market;
  if (m.workflow === "static-to-motion") {
    v.treatment = p.treatment;
    v.source_reference_id = p.source_reference_id;
  }
  if (m.workflow === "ugc") v.format = p.format;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string" && x));
}

const projectsDir = path.join(dataDir, "projects");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(dataDir, "backups", `manifests-${stamp}`);
let changedProjects = 0;
let changedRenders = 0;

for (const id of (await fs.readdir(projectsDir)).sort()) {
  const file = path.join(projectsDir, id, "manifest.json");
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    continue;
  }
  const m = JSON.parse(raw);
  let n = 0;
  const renders = (m.renders ?? []).map((r) => {
    if (r.variant) return r;
    n++;
    return { ...r, variant: variantFor(m, r) };
  });
  if (!n) {
    console.log(`${id}: up to date`);
    continue;
  }
  const summary = renders.filter((r) => r.status === "succeeded").map((r) => `${r.aspect}=${r.variant.market ?? r.variant.treatment ?? r.variant.format ?? "?"}`);
  console.log(`${id}: ${n} render(s) ${dryRun ? "would get" : "get"} a variant · ${summary.join(" ")}`);
  if (dryRun) continue;
  await fs.mkdir(backupDir, { recursive: true });
  await fs.writeFile(path.join(backupDir, `${id}.json`), raw);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ ...m, renders }, null, 2));
  await fs.rename(tmp, file);
  changedProjects++;
  changedRenders += n;
}
console.log(dryRun ? "dry run: nothing written" : `${changedRenders} render(s) in ${changedProjects} project(s) updated${changedProjects ? `; backups in ${backupDir}` : ""}`);

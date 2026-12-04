#!/usr/bin/env node
// Build + validate the composition templates. No dependencies beyond Node 22+ (and zod via @ripple/core
// for TemplateSpec validation when Node can strip TypeScript types).
//
//   node packages/compositions/scripts/build.mjs           sync brand, write 4:5 + 1:1 roots, validate
//   node packages/compositions/scripts/build.mjs --check   validate only; exit 1 if anything is stale or wrong
//
// What it does, per template (templates/<name>/) and for brand-preview/:
//  1. Copies brand/ into <dir>/assets/brand/ (tokens, motion helpers, fonts, logos, blocks, vendored GSAP),
//     so every template folder renders standalone and bundles carry their brand files.
//  2. Writes the root's data-composition-variables from template.json (single source of truth for ids,
//     types, labels, defaults, enum options) into index.html.
//  3. Derives index-4x5.html (1080x1350) and index-1x1.html (1080x1080) from index.html (the 9:16
//     authored root): only data-aspect, the canvas height and the viewport meta change. Layout differences
//     live in CSS keyed on html[data-aspect]. Edit index.html, never the derived roots.
//  4. Validates: TemplateSpec (zod), scene hosts match template.json timing, root duration, every
//     declared variable is bound somewhere, media defaults exist on disk.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, mkdirSync, cpSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const BRAND = join(PKG, "brand");
const CHECK = process.argv.includes("--check");
const ASPECTS = [
  { slug: "9x16", file: "index.html", h: 1920 },
  { slug: "4x5", file: "index-4x5.html", h: 1350 },
  { slug: "1x1", file: "index-1x1.html", h: 1080 },
];

let problems = 0;
const fail = (msg) => { problems++; console.error("  ✗ " + msg); };
const ok = (msg) => console.log("  ✓ " + msg);

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

function syncBrand(dir) {
  const dest = join(dir, "assets", "brand");
  const srcFiles = listFiles(BRAND).map((p) => relative(BRAND, p)).sort();
  const same =
    existsSync(dest) &&
    JSON.stringify(listFiles(dest).map((p) => relative(dest, p)).sort()) === JSON.stringify(srcFiles) &&
    srcFiles.every((f) => readFileSync(join(BRAND, f)).equals(readFileSync(join(dest, f))));
  if (same) return ok("assets/brand in sync");
  if (CHECK) return fail(`${relative(PKG, dest)} is out of sync with brand/ (run build.mjs)`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(BRAND, dest, { recursive: true });
  ok("assets/brand synced");
}

function declFromSpec(v) {
  const d = { id: v.id, type: v.type, label: v.label ?? v.id, default: v.default };
  if (v.type === "enum") d.options = v.options;
  if (v.description) d.description = v.description;
  return d;
}

function writeIfChanged(path, text) {
  const prev = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (prev === text) return false;
  if (CHECK) { fail(`${relative(PKG, path)} is stale (run build.mjs)`); return false; }
  writeFileSync(path, text);
  return true;
}

async function loadTemplateSpec() {
  try {
    const mod = await import(join(PKG, "..", "core", "src", "schema.ts"));
    return mod.TemplateSpec;
  } catch (e) {
    console.warn("  ! TemplateSpec zod validation skipped (" + String(e.message).split("\n")[0] + ")");
    return null;
  }
}

function buildTemplate(dir, TemplateSpec) {
  const spec = JSON.parse(readFileSync(join(dir, "template.json"), "utf8"));
  if (TemplateSpec) {
    const r = TemplateSpec.safeParse(spec);
    if (r.success) ok("template.json is a valid TemplateSpec");
    else fail("template.json: " + JSON.stringify(r.error.issues.slice(0, 3)));
  }
  const rootPath = join(dir, "index.html");
  let root = readFileSync(rootPath, "utf8");

  // 2. variables attribute from template.json
  const decl = spec.variables.map(declFromSpec);
  const attr = "data-composition-variables='[\n" + decl.map((d) => "      " + JSON.stringify(d).replace(/'/g, "&#39;")).join(",\n") + "\n    ]'";
  if (!/data-composition-variables='[^']*'/.test(root)) fail("index.html has no data-composition-variables='…' attribute");
  root = root.replace(/data-composition-variables='[^']*'/, attr);
  if (writeIfChanged(rootPath, root)) ok("index.html variables written");

  // 3. derived roots
  for (const a of ASPECTS.slice(1)) {
    const derived = root
      .replace(/(<html\b[^>]*?)data-aspect="9x16"/, `$1data-aspect="${a.slug}"`)
      .replace(/data-height="1920"/g, `data-height="${a.h}"`)
      .replace(/height: 1920px/g, `height: ${a.h}px`)
      .replace(/height=1920/g, `height=${a.h}`)
      .replace("<!-- AUTHORED ROOT (9:16). -->", `<!-- GENERATED from index.html by scripts/build.mjs: do not edit. ${a.slug} root. -->`);
    if (writeIfChanged(join(dir, a.file), derived)) ok(`${a.file} written`);
  }

  // 4. validation
  if (JSON.stringify(spec.roots) !== JSON.stringify({ "9:16": "index.html", "4:5": "index-4x5.html", "1:1": "index-1x1.html" }))
    fail("template.json roots must map 9:16/4:5/1:1 to index.html/index-4x5.html/index-1x1.html");
  const rootDur = /id="root"[^>]*data-duration="([\d.]+)"/.exec(root);
  if (!rootDur || Number(rootDur[1]) !== spec.duration_s) fail(`root data-duration ${rootDur && rootDur[1]} != duration_s ${spec.duration_s}`);
  for (const s of spec.scenes) {
    const m = new RegExp(`<div[^>]*\\bid="${s.id}"[^>]*>`).exec(root);
    if (!m) { fail(`scene host #${s.id} missing in index.html`); continue; }
    const st = /data-start="([\d.]+)"/.exec(m[0]), du = /data-duration="([\d.]+)"/.exec(m[0]);
    if (!st || Number(st[1]) !== s.start_s || !du || Number(du[1]) !== s.duration_s)
      fail(`scene #${s.id}: host ${st && st[1]}+${du && du[1]} != template.json ${s.start_s}+${s.duration_s}`);
  }
  const corpus = listFiles(dir)
    .filter((p) => /\.(html|js|css)$/.test(p) && !p.includes(`${join("assets", "brand")}/vendor`))
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
  for (const v of spec.variables) {
    const used =
      corpus.includes(`data-var-text="${v.id}"`) || corpus.includes(`data-var-src="${v.id}"`) ||
      corpus.includes(`var(--${v.id}`) || new RegExp(`\\b(RP|R)\\.get\\("${v.id}"`).test(corpus) ||
      corpus.includes(`data-v-${v.id.replace(/_/g, "-")}`);
    if (!used) fail(`variable ${v.id} is declared but never bound`);
    if (v.media && typeof v.default === "string" && !existsSync(join(dir, v.default))) fail(`variable ${v.id} default ${v.default} missing on disk`);
    if (v.media && typeof v.default === "string" && /^https?:/.test(v.default)) fail(`variable ${v.id} default is a URL`);
  }
  if (corpus.includes("cdn.jsdelivr") || /src="https?:/.test(corpus)) fail("network URL found in a composition file");
  ok(`${spec.variables.length} variables, ${spec.scenes.length} scenes checked`);
}

const TemplateSpec = await loadTemplateSpec();
const dirs = readdirSync(join(PKG, "templates")).filter((n) => existsSync(join(PKG, "templates", n, "template.json")));
for (const name of dirs) {
  const dir = join(PKG, "templates", name);
  console.log(`templates/${name}`);
  syncBrand(dir);
  buildTemplate(dir, TemplateSpec);
}
if (existsSync(join(PKG, "brand-preview"))) {
  console.log("brand-preview");
  syncBrand(join(PKG, "brand-preview"));
}
if (problems) { console.error(`\n${problems} problem(s)`); process.exit(1); }
console.log("\nall good");

/** Bundle builder (contracts §4, §6): template + brand + generated assets → build folder → deterministic zip. */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import yazl from "yazl";
import { ASPECTS, ROOT_FILE, TemplateSpec, type AspectRatio, type Manifest, type VariableValue } from "../schema";
import { downloadTo } from "./fal";
import { cloneFile, dataDir as defaultDataDir, projectDir, repoRoot } from "./paths";
import { USER_BRAND_FILE, brandCss, brandFontStack, brandScopedCopy, brandVariables } from "../brand";
import { buildDesignBundle } from "./design-bundle";

export const BUNDLE_LIMITS = {
  zipBytes: 200 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024,
  entries: 2000,
  fileBytes: 500 * 1024 * 1024,
  ratio: 100,
  depth: 16,
  pathLength: 255,
} as const;

export const ALLOWED_EXTENSIONS = new Set(
  "html htm css js mjs json txt md svg png jpg jpeg webp gif avif mp4 webm mov m4v mp3 wav m4a aac ogg woff woff2 ttf otf glb gltf bin lottie".split(" "),
);

export class BundleError extends Error {
  constructor(message: string, public details?: unknown) {
    super(message);
    this.name = "BundleError";
  }
}

const isHidden = (p: string) => p.split("/").some((s) => s.startsWith(".") || s === "__MACOSX");

/** Pure path-safety check for one zip entry name. Returns an error string, or null when fine. */
export function checkEntryPath(name: string): string | null {
  if (name.length === 0) return "empty path";
  if (name.length > BUNDLE_LIMITS.pathLength) return "path too long";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) return "control character in path";
  if (name.includes("\\")) return "backslash in path";
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return "absolute path";
  const segs = name.replace(/\/$/, "").split("/");
  if (segs.some((s) => s === ".." || s === "." || s === "")) return "empty or dot segment";
  if (segs.length > BUNDLE_LIMITS.depth) return "path too deep";
  const ext = path.posix.extname(name).slice(1).toLowerCase();
  if (!name.endsWith("/") && !ALLOWED_EXTENSIONS.has(ext)) return `extension not allowed: .${ext || "(none)"}`;
  return null;
}

/** Validate a list of entry names (hidden files are skipped by callers). Throws BundleError listing problems. */
export function validateEntryNames(names: string[]): void {
  const problems: string[] = [];
  const seen = new Set<string>();
  if (names.length > BUNDLE_LIMITS.entries) problems.push(`too many entries (${names.length})`);
  for (const n of names) {
    const e = checkEntryPath(n);
    if (e) problems.push(`${n}: ${e}`);
    const k = n.toLowerCase();
    if (seen.has(k)) problems.push(`${n}: duplicate path`);
    seen.add(k);
  }
  if (problems.length) throw new BundleError(`Invalid bundle: ${problems.slice(0, 10).join("; ")}`, problems);
}

interface FileEntry {
  rel: string;
  abs: string;
  size: number;
}

async function walk(root: string): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const rec = async (dir: string, relDir: string) => {
    for (const d of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (isHidden(rel)) continue;
      const abs = path.join(dir, d.name);
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) throw new BundleError(`Symlink not allowed in bundle: ${rel}`);
      if (st.isDirectory()) await rec(abs, rel);
      else if (st.isFile()) out.push({ rel, abs, size: st.size });
      else throw new BundleError(`Non-regular file in bundle: ${rel}`);
    }
  };
  await rec(root, "");
  return out;
}

async function sha256File(p: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(p), h);
  return h.digest("hex");
}

/** Zip a folder (root of zip == folder) obeying contracts §6. Deterministic (sorted, fixed mtime). Returns zip path + sha256. */
export async function zipFolder(folder: string, outDir: string, name: string): Promise<{ zipPath: string; bundle_hash: string; entries: string[]; bytes: number }> {
  const files = await walk(folder);
  validateEntryNames(files.map((f) => f.rel));
  let total = 0;
  for (const f of files) {
    if (f.size > BUNDLE_LIMITS.fileBytes) throw new BundleError(`File too large: ${f.rel}`);
    total += f.size;
  }
  if (total > BUNDLE_LIMITS.totalBytes) throw new BundleError("Bundle uncompressed size exceeds 1 GB");
  await fs.mkdir(outDir, { recursive: true });
  const tmp = path.join(outDir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  const stored = new Set<string>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const zip = new yazl.ZipFile();
    const done = pipeline(zip.outputStream, createWriteStream(tmp));
    for (const f of files) zip.addFile(f.abs, f.rel, { mtime: new Date("2020-01-01T00:00:00Z"), mode: 0o100644, compress: !stored.has(f.rel) });
    zip.end();
    await done;
    const bad = (await readZipEntries(tmp)).filter((e) => e.uncompressed > 0 && e.uncompressed / Math.max(e.compressed, 1) > BUNDLE_LIMITS.ratio).map((e) => e.name);
    if (!bad.length) break;
    if (attempt === 1) {
      await fs.rm(tmp, { force: true });
      throw new BundleError(`Compression ratio exceeds ${BUNDLE_LIMITS.ratio}:1`, bad);
    }
    for (const b of bad) stored.add(b); // store highly compressible files uncompressed, then re-verify
  }
  const st = await fs.stat(tmp);
  if (st.size > BUNDLE_LIMITS.zipBytes) {
    await fs.rm(tmp, { force: true });
    throw new BundleError("Zip exceeds 200 MB");
  }
  const bundle_hash = await sha256File(tmp);
  const zipPath = path.join(outDir, `${name}-${bundle_hash.slice(0, 12)}.zip`);
  await fs.rename(tmp, zipPath);
  return { zipPath, bundle_hash, entries: files.map((f) => f.rel), bytes: st.size };
}

export interface ZipEntryInfo {
  name: string;
  compressed: number;
  uncompressed: number;
}
/** Read a zip's central directory (names + sizes). */
export function readZipEntries(zipPath: string): Promise<ZipEntryInfo[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, validateEntrySizes: true, decodeStrings: true }, (err, z) => {
      if (err || !z) return reject(err);
      const out: ZipEntryInfo[] = [];
      z.on("entry", (e: yauzl.Entry) => {
        out.push({ name: e.fileName, compressed: e.compressedSize, uncompressed: e.uncompressedSize });
        z.readEntry();
      });
      z.on("end", () => resolve(out));
      z.on("error", reject);
      z.readEntry();
    });
  });
}

/** Validate an existing zip against the contracts §6 rules (as the endpoint will). Throws BundleError. */
export async function validateZip(zipPath: string): Promise<ZipEntryInfo[]> {
  const entries = (await readZipEntries(zipPath)).filter((e) => !isHidden(e.name));
  validateEntryNames(entries.map((e) => e.name));
  let total = 0;
  for (const e of entries) {
    total += e.uncompressed;
    if (e.uncompressed > BUNDLE_LIMITS.fileBytes) throw new BundleError(`File too large: ${e.name}`);
    if (e.uncompressed / Math.max(e.compressed, 1) > BUNDLE_LIMITS.ratio && e.uncompressed > 0) throw new BundleError(`Compression ratio exceeded: ${e.name}`);
  }
  if (total > BUNDLE_LIMITS.totalBytes) throw new BundleError("Uncompressed size exceeds 1 GB");
  return entries;
}

export function templateDirFor(template: string): string {
  return path.join(repoRoot(), "packages/compositions/templates", template);
}
export function brandDir(): string {
  return path.join(repoRoot(), "packages/compositions/brand");
}
/** User brand presets: data/config/brands/<id>/ (brand.json + logo / font files). */
export function brandsDir(dataDirOverride?: string): string {
  return path.join(defaultDataDir(dataDirOverride), "config", "brands");
}
/** Transparent 1x1 PNG in the kit: the logo variables point here for a brand without a logo (CSS also hides the slot). */
export const NO_LOGO_FILE = "logo/none.png";

/**
 * Absolute path of a brand file: kit-relative (logo/…, fonts/…) under `kitDir`, or brands/<id>/<file> under
 * <dataDir>/config/. Throws BundleError for anything that escapes its root.
 */
export function resolveBrandFile(rel: string, o: { kitDir?: string; dataDir?: string } = {}): string {
  const user = USER_BRAND_FILE.test(rel);
  const root = user ? path.join(defaultDataDir(o.dataDir), "config") : (o.kitDir ?? brandDir());
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(path.resolve(root) + path.sep) || rel.includes("..")) throw new BundleError(`Brand asset escapes brand dir: ${rel}`);
  return abs;
}

export interface Bundle {
  aspect: AspectRatio;
  slug: string;
  /** Root composition file for this aspect (bundle-relative). */
  composition: string;
  folder: string;
  zipPath: string;
  bundle_hash: string;
  /** Resolved variables, also written to <folder>/variables.json. */
  variables: Record<string, VariableValue>;
  entries: string[];
  bytes: number;
  template_hash: string;
}

export interface BuildBundleOptions {
  manifest: Manifest;
  aspect: AspectRatio;
  dataDir?: string;
  templateDir?: string;
  brandDir?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Keep earlier zips of the same aspect in bundles/ (default: delete them). */
  keepOldBundles?: boolean;
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  for (const d of await fs.readdir(src, { withFileTypes: true })) {
    if (d.name.startsWith(".") || d.name === "__MACOSX") continue;
    const s = path.join(src, d.name);
    const t = path.join(dest, d.name);
    const st = await fs.lstat(s);
    if (st.isSymbolicLink()) throw new BundleError(`Symlink in template: ${d.name}`);
    if (st.isDirectory()) await copyDir(s, t);
    else await cloneFile(s, t);
  }
}

async function hashDir(dir: string): Promise<string> {
  const h = createHash("sha256");
  for (const f of await walk(dir)) {
    h.update(f.rel + "\0");
    h.update(await fs.readFile(f.abs));
  }
  return h.digest("hex");
}

async function readTemplateSpec(dir: string): Promise<TemplateSpec | undefined> {
  try {
    return TemplateSpec.parse(JSON.parse(await fs.readFile(path.join(dir, "template.json"), "utf8")));
  } catch {
    return undefined;
  }
}

/** Resolve variables per contracts §4: brand/copy defaults ← composition.variables ← aspect override ← bindings. */
export function resolveVariables(
  manifest: Manifest,
  aspect: AspectRatio,
  bound: Record<string, VariableValue>,
  declared?: Set<string>,
  extras: Record<string, VariableValue> = {},
): Record<string, VariableValue> {
  // Seeded Rippling end-card defaults in a non-Rippling project are no override (brandScopedCopy).
  const copy = brandScopedCopy(manifest.brief.approved_copy, manifest.brand);
  // Lowest first: brand (colours, gradient stops, logo flag, end-card mode, tagline, website), then copy, then the
  // bundle extras (logo paths). Copy wins over brand defaults (cta_url "" in the copy hides the URL row).
  const defaults: Record<string, VariableValue | undefined> = {
    ...brandVariables(manifest.brand),
    headline: copy.headline, subhead: copy.subhead, body: copy.body, cta_text: copy.cta_text, offer: copy.offer, disclosure: copy.disclosure,
    ...(copy.cta_url !== undefined ? { cta_url: copy.cta_url } : {}),
    ...(typeof copy.extra?.tagline === "string" ? { end_tagline: copy.extra.tagline } : {}),
    ...extras,
  };
  const out: Record<string, VariableValue> = {};
  for (const [k, v] of Object.entries(defaults)) if (v !== undefined && (!declared || declared.has(k))) out[k] = v;
  Object.assign(out, manifest.composition.variables, manifest.composition.aspect_overrides[aspect] ?? {}, bound);
  // Strict renders reject undeclared ids; stale keys (e.g. from an older template version) are dropped here.
  if (declared) for (const k of Object.keys(out)) if (!declared.has(k)) delete out[k];
  return out;
}

/**
 * Assemble the build folder for one aspect and zip it.
 * data/projects/<id>/build/<slug>/ (fresh) → data/projects/<id>/bundles/<slug>-<sha[:12]>.zip
 */
export async function buildBundle(o: BuildBundleOptions): Promise<Bundle> {
  if (o.manifest.composition.template === "design" && o.manifest.design) return buildDesignBundle(o);
  const { manifest, aspect } = o;
  const { slug } = ASPECTS[aspect];
  const pdir = projectDir(manifest.id, o.dataDir);
  const tdir = o.templateDir ?? templateDirFor(manifest.composition.template);
  const bdir = o.brandDir ?? brandDir();
  const folder = path.join(pdir, "build", slug);
  const composition = ROOT_FILE[aspect];

  try {
    await fs.access(path.join(tdir, composition));
  } catch {
    throw new BundleError(`Template ${manifest.composition.template} has no ${composition}`);
  }
  await fs.rm(folder, { recursive: true, force: true });
  await copyDir(tdir, folder);
  const template_hash = await hashDir(tdir);
  const spec = await readTemplateSpec(tdir);
  const declared = spec ? new Set(spec.variables.map((v) => v.id)) : undefined;

  // Brand files → assets/brand/<rel> (logos, uploaded font; kit or data/config/brands/<id>/), preserving relative paths.
  const extras: Record<string, VariableValue> = {};
  const brand = manifest.brand;
  const copied = new Set<string>();
  for (const rel of [brand.logo_asset, brand.logo_asset_inverse, brand.fonts.file].filter((x): x is string => !!x)) {
    const src = resolveBrandFile(rel, { kitDir: bdir, dataDir: o.dataDir });
    try {
      await fs.mkdir(path.dirname(path.join(folder, "assets/brand", rel)), { recursive: true });
      await fs.copyFile(src, path.join(folder, "assets/brand", rel));
      copied.add(rel);
    } catch {
      continue; // missing brand file: leave the template's fallback
    }
  }
  // Templates (B3) name the inverse logo logo_inverse_src; logo_src_inverse kept for older stand-in templates.
  const noLogo = `assets/brand/${NO_LOGO_FILE}`;
  const logo = brand.logo_asset ? (copied.has(brand.logo_asset) ? `assets/brand/${brand.logo_asset}` : undefined) : noLogo;
  const inv = brand.logo_asset_inverse && copied.has(brand.logo_asset_inverse) ? `assets/brand/${brand.logo_asset_inverse}` : brand.logo_asset ? undefined : noLogo;
  if (logo) extras.logo_src = logo;
  if (inv) extras.logo_inverse_src = extras.logo_src_inverse = inv;
  try {
    await copyDir(path.join(bdir, "fonts"), path.join(folder, "assets/brand/fonts"));
  } catch {
    /* no fonts dir */
  }
  // Per-project brand stylesheet (font stack + uploaded @font-face); brand.css @imports it.
  await fs.mkdir(path.join(folder, "assets/brand"), { recursive: true });
  const fonts = brand.fonts.file && !copied.has(brand.fonts.file) ? { ...brand.fonts, file: undefined } : brand.fonts;
  const projectCss = brandCss({ fonts });
  await fs.writeFile(path.join(folder, "assets/brand/project.css"), projectCss);
  // The renderer's font resolver reads stylesheets it inlines but not their @imports: inline project.css into the
  // bundle's brand.css in place of its @import so the brand family (e.g. "Poppins") is fetched for the render.
  const brandCssPath = path.join(folder, "assets/brand/brand.css");
  const kitCss = await fs.readFile(brandCssPath, "utf8").catch(() => undefined);
  if (kitCss?.includes('@import url("project.css");')) await fs.writeFile(brandCssPath, kitCss.replace('@import url("project.css");', projectCss));
  // The local renderer resolves bundled families (Poppins, Montserrat…) from <style> declarations in the root
  // document only: name the brand family there too (inert class rule; the stack itself lives in brand.css).
  const rootPath = path.join(folder, composition);
  const rootHtml = await fs.readFile(rootPath, "utf8");
  const rule = `<style id="rp-brand-font">.rp-brand-font { font-family: ${brandFontStack({ fonts: { ...fonts, file: undefined } })}; }</style>`;
  if (fonts.heading !== "Inter" && rootHtml.includes("</head>")) await fs.writeFile(rootPath, rootHtml.replace("</head>", `  ${rule}\n  </head>`));

  // Bound generated assets → assets/gen/
  const bound: Record<string, VariableValue> = {};
  for (const [varId, assetId] of Object.entries(manifest.composition.bindings)) {
    const a = manifest.assets.find((x) => x.id === assetId);
    if (!a) throw new BundleError(`Binding ${varId} points at unknown asset ${assetId}`);
    if (a.status !== "succeeded") throw new BundleError(`Asset ${assetId} (bound to ${varId}) is ${a.status}`);
    if (a.invalidated) throw new BundleError(`Asset ${assetId} (bound to ${varId}) is invalidated; regenerate before composing`);
    if (a.kind === "text") {
      bound[varId] = typeof a.output === "string" ? a.output : JSON.stringify(a.output ?? "");
      continue;
    }
    const ext = a.local_path ? path.extname(a.local_path) : path.extname(new URL(a.output_url ?? "http://x/x.bin").pathname) || ".bin";
    const rel = `assets/gen/${a.id}${ext}`;
    const dest = path.join(folder, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const local = a.local_path ? path.join(pdir, a.local_path) : undefined;
    if (local && (await fs.stat(local).then(() => true, () => false))) await cloneFile(local, dest);
    else if (a.output_url) await downloadTo(a.output_url, dest, o.fetch, o.signal);
    else throw new BundleError(`Asset ${assetId} has no local file or output_url`);
    bound[varId] = rel;
  }

  const variables = resolveVariables(manifest, aspect, bound, declared, extras);
  await fs.writeFile(path.join(folder, "variables.json"), JSON.stringify(variables, null, 2));

  const z = await zipFolder(folder, path.join(pdir, "bundles"), slug);
  // Older zips of this aspect are intermediates (render records keep only bundle_hash): drop them to save disk.
  if (o.keepOldBundles !== true) {
    const bdirOut = path.join(pdir, "bundles");
    for (const f of await fs.readdir(bdirOut).catch(() => [] as string[])) {
      if (f.startsWith(`${slug}-`) && f.endsWith(".zip") && path.join(bdirOut, f) !== z.zipPath) await fs.rm(path.join(bdirOut, f), { force: true });
    }
  }
  return { aspect, slug, composition, folder, zipPath: z.zipPath, bundle_hash: z.bundle_hash, variables, entries: z.entries, bytes: z.bytes, template_hash };
}

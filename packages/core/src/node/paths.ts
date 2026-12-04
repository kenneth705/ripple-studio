/** Data-dir and path helpers (node-only). Root data dir: env RIPPLE_DATA_DIR, default <repo>/data. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** A directory is the repo root when it holds the compositions package and a workspace package.json. */
function isRepoRoot(dir: string): boolean {
  return fs.existsSync(path.join(dir, "packages", "compositions")) && fs.existsSync(path.join(dir, "packages", "core")) && fs.existsSync(path.join(dir, "package.json"));
}

function findUp(start: string | undefined): string | undefined {
  if (!start) return undefined;
  let dir = path.resolve(start);
  for (;;) {
    if (isRepoRoot(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function moduleDir(): string | undefined {
  try {
    const u = import.meta.url;
    return u?.startsWith("file:") ? path.dirname(fileURLToPath(u)) : undefined;
  } catch {
    return undefined;
  }
}

let cachedRoot: string | undefined;
/**
 * Repo root, independent of who imports core (tsx pipelines, Next route handlers, vitest).
 * Order: env RIPPLE_ROOT > walk up from this module's file (when import.meta.url is a real file URL)
 * > walk up from process.cwd() (Next bundles may rewrite import.meta.url) > the old fixed offset.
 */
export function repoRoot(): string {
  if (process.env.RIPPLE_ROOT) return path.resolve(process.env.RIPPLE_ROOT);
  if (cachedRoot) return cachedRoot;
  const here = moduleDir();
  cachedRoot = findUp(here) ?? findUp(process.cwd()) ?? (here ? path.resolve(here, "../../../..") : process.cwd());
  return cachedRoot;
}

export function dataDir(override?: string): string {
  return path.resolve(override ?? process.env.RIPPLE_DATA_DIR ?? path.join(repoRoot(), "data"));
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function assertSafeId(id: string, what = "id"): string {
  if (!ID_RE.test(id) || id.includes("..")) throw new Error(`Invalid ${what}: ${JSON.stringify(id)}`);
  return id;
}

export function projectDir(projectId: string, dataDirOverride?: string): string {
  return path.join(dataDir(dataDirOverride), "projects", assertSafeId(projectId, "project id"));
}

export function cacheDir(dataDirOverride?: string): string {
  return path.join(dataDir(dataDirOverride), "cache");
}

/** Resolve `rel` inside `root`; throws if it escapes. */
export function safeJoin(root: string, rel: string): string {
  const full = path.resolve(root, rel);
  if (full !== path.resolve(root) && !full.startsWith(path.resolve(root) + path.sep)) throw new Error(`Path escapes root: ${rel}`);
  return full;
}

/** Copy a file, cloning on APFS/btrfs when possible (no extra disk use), plain copy otherwise. */
export async function cloneFile(src: string, dest: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_FICLONE);
}

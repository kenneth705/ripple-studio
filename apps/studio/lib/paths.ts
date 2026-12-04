import path from "node:path";

/** Repo root. `next dev/build` runs with cwd = apps/studio. Override with RIPPLE_ROOT. */
export const REPO_ROOT = process.env.RIPPLE_ROOT ?? path.resolve(process.cwd(), "../..");

/** Contract §8: data/projects/<id>/..., data/cache/... (gitignored). Override with RIPPLE_DATA_DIR. */
export const DATA_DIR = process.env.RIPPLE_DATA_DIR ?? path.join(REPO_ROOT, "data");
export const PROJECTS_DIR = path.join(DATA_DIR, "projects");
export const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

export function projectDir(id: string): string {
  return path.join(PROJECTS_DIR, id);
}

/** Resolve `rel` under `base`, or null if it escapes `base` (path traversal guard). */
export function safeJoin(base: string, rel: string): string | null {
  if (rel.includes("\0")) return null;
  const resolved = path.resolve(base, rel);
  const root = path.resolve(base) + path.sep;
  return resolved.startsWith(root) ? resolved : null;
}

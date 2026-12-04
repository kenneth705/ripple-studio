/** Project store (contracts §8): data/projects/<id>/manifest.json (atomic writes) + runs/<run_id>.jsonl. */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Brand, Manifest, SCHEMA_VERSION, WORKFLOW_PARAMS, type CreateProjectBody, type ProgressEvent } from "../schema";
import { assertSafeId, dataDir, projectDir, repoRoot } from "./paths";

export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function loadManifest(id: string, dir?: string): Promise<Manifest> {
  const raw = await fs.readFile(path.join(projectDir(id, dir), "manifest.json"), "utf8");
  return Manifest.parse(JSON.parse(raw));
}

export async function manifestExists(id: string, dir?: string): Promise<boolean> {
  return fs.stat(path.join(projectDir(id, dir), "manifest.json")).then(() => true, () => false);
}

/** Validates, bumps updated_at, writes atomically. Returns the saved manifest. */
export async function saveManifest(m: Manifest, dir?: string): Promise<Manifest> {
  const next = Manifest.parse({ ...m, updated_at: new Date().toISOString() });
  await writeFileAtomic(path.join(projectDir(next.id, dir), "manifest.json"), JSON.stringify(next, null, 2));
  return next;
}

export interface ProjectSummary {
  id: string;
  name: string;
  workflow: Manifest["workflow"];
  updated_at: string;
  stages: Manifest["stages"];
}

export async function listProjects(dir?: string): Promise<ProjectSummary[]> {
  const root = path.join(dataDir(dir), "projects");
  let names: string[] = [];
  try {
    names = await fs.readdir(root);
  } catch {
    return [];
  }
  const out: ProjectSummary[] = [];
  for (const n of names) {
    try {
      const m = await loadManifest(n, dir);
      out.push({ id: m.id, name: m.name, workflow: m.workflow, updated_at: m.updated_at, stages: m.stages });
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** The Rippling brand kit at packages/compositions/brand/brand.json. */
export async function loadDefaultBrand(): Promise<Brand> {
  const f = path.join(repoRoot(), "packages/compositions/brand/brand.json");
  return Brand.parse(JSON.parse(await fs.readFile(f, "utf8")));
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";

/** Create and persist a new project from a CreateProjectBody (brand defaults to the Rippling kit). */
export async function createProject(body: CreateProjectBody, opts: { dataDir?: string; brand?: Brand; id?: string } = {}): Promise<Manifest> {
  const now = new Date().toISOString();
  const id = opts.id ?? `${slug(body.name)}-${randomBytes(3).toString("hex")}`;
  assertSafeId(id, "project id");
  const params = WORKFLOW_PARAMS[body.workflow].parse(body.params ?? {});
  const m = Manifest.parse({
    schema_version: SCHEMA_VERSION,
    id,
    name: body.name,
    workflow: body.workflow,
    created_at: now,
    updated_at: now,
    brief: body.brief,
    brand: body.brand ?? opts.brand ?? (await loadDefaultBrand()),
    params,
    ...(body.aspect_ratios ? { aspect_ratios: body.aspect_ratios } : {}),
    composition: { template: body.workflow },
  });
  return saveManifest(m, opts.dataDir);
}

export function newRunId(): string {
  return `run-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(2).toString("hex")}`;
}

export async function appendEvent(projectId: string, runId: string, e: ProgressEvent, dir?: string): Promise<void> {
  assertSafeId(runId, "run id");
  const f = path.join(projectDir(projectId, dir), "runs", `${runId}.jsonl`);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.appendFile(f, JSON.stringify(e) + "\n");
}

export async function readEvents(projectId: string, runId: string, dir?: string): Promise<ProgressEvent[]> {
  assertSafeId(runId, "run id");
  try {
    const raw = await fs.readFile(path.join(projectDir(projectId, dir), "runs", `${runId}.jsonl`), "utf8");
    return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as ProgressEvent);
  } catch {
    return [];
  }
}

/** Most recent run id (by file mtime), or undefined. */
export async function lastRunId(projectId: string, dir?: string): Promise<string | undefined> {
  const d = path.join(projectDir(projectId, dir), "runs");
  try {
    const files = (await fs.readdir(d)).filter((f) => f.endsWith(".jsonl"));
    const stats = await Promise.all(files.map(async (f) => ({ f, t: (await fs.stat(path.join(d, f))).mtimeMs })));
    return stats.sort((a, b) => b.t - a.t)[0]?.f.replace(/\.jsonl$/, "");
  } catch {
    return undefined;
  }
}

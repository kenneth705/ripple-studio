/**
 * Brand presets on disk (node-only). Built-ins: "rippling" (packages/compositions/brand/brand.json) and "none".
 * User presets: data/config/brands/<id>/brand.json + their files (logo.png, logo-inverse.png, font.woff2, ...),
 * referenced from a brand as brands/<id>/<file>. Writes are atomic (tmp + rename).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { NO_BRAND, NO_BRAND_PRESET_ID, isBrandId, slugBrandId } from "../brand";
import { Brand, RIPPLING_PRESET_ID } from "../schema";
import { brandsDir } from "./bundle";
import { loadDefaultBrand } from "./store";

export interface BrandPreset {
  id: string;
  name: string;
  builtin: boolean;
  brand: Brand;
  updated_at?: string;
}

export function brandPresetDir(id: string, dataDir?: string): string {
  if (!isBrandId(id)) throw new Error(`bad brand id: ${id}`);
  return path.join(brandsDir(dataDir), id);
}

async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function listBrandPresets(dataDir?: string): Promise<BrandPreset[]> {
  const out: BrandPreset[] = [
    { id: RIPPLING_PRESET_ID, name: "Rippling", builtin: true, brand: { ...(await loadDefaultBrand()), preset_id: RIPPLING_PRESET_ID } },
    { id: NO_BRAND_PRESET_ID, name: NO_BRAND.name, builtin: true, brand: NO_BRAND },
  ];
  const dir = brandsDir(dataDir);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const user: BrandPreset[] = [];
  for (const n of names.sort()) {
    if (!isBrandId(n) || n === RIPPLING_PRESET_ID || n === NO_BRAND_PRESET_ID) continue;
    const p = await loadBrandPreset(n, dataDir).catch(() => undefined);
    if (p) user.push(p);
  }
  user.sort((a, b) => a.name.localeCompare(b.name));
  return [...out, ...user];
}

export async function loadBrandPreset(id: string, dataDir?: string): Promise<BrandPreset | undefined> {
  if (id === RIPPLING_PRESET_ID) return (await listBrandPresets(dataDir))[0];
  if (id === NO_BRAND_PRESET_ID) return { id, name: NO_BRAND.name, builtin: true, brand: NO_BRAND };
  if (!isBrandId(id)) return undefined;
  const f = path.join(brandPresetDir(id, dataDir), "brand.json");
  let raw: string;
  try {
    raw = await fs.readFile(f, "utf8");
  } catch {
    return undefined;
  }
  const j = JSON.parse(raw) as { brand: unknown; updated_at?: string };
  const brand = Brand.parse(j.brand);
  return { id, name: brand.name, builtin: false, brand: { ...brand, preset_id: id }, updated_at: j.updated_at };
}

/** A free preset id for `name` (slug, then slug-2, slug-3 ...; never a built-in id). */
export async function newBrandId(name: string, dataDir?: string): Promise<string> {
  const base = slugBrandId(name);
  for (let i = 1; i < 1000; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (id === RIPPLING_PRESET_ID || id === NO_BRAND_PRESET_ID) continue;
    if (!(await fs.access(brandPresetDir(id, dataDir)).then(() => true, () => false))) return id;
  }
  throw new Error("no free brand id");
}

/** Save a user preset (never a built-in). The brand's files must already be under brands/<id>/ or the kit. */
export async function saveBrandPreset(id: string, brand: Brand, dataDir?: string): Promise<BrandPreset> {
  if (id === RIPPLING_PRESET_ID || id === NO_BRAND_PRESET_ID) throw new Error("built-in brands are read-only");
  const b = Brand.parse({ ...brand, preset_id: id });
  const updated_at = new Date().toISOString();
  await writeAtomic(path.join(brandPresetDir(id, dataDir), "brand.json"), JSON.stringify({ brand: b, updated_at }, null, 2) + "\n");
  return { id, name: b.name, builtin: false, brand: b, updated_at };
}

/** Write one file into a user preset folder; returns its brand path (brands/<id>/<file>). */
export async function writeBrandFile(id: string, file: string, data: Uint8Array | string, dataDir?: string): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(file)) throw new Error(`bad brand file name: ${file}`);
  await writeAtomic(path.join(brandPresetDir(id, dataDir), file), data);
  return `brands/${id}/${file}`;
}

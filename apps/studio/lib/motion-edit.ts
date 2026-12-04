/**
 * "Edit this motion": a rendered Static → Motion treatment project (template static-to-motion: subtle / product /
 * reinterpretation) → an editable copy OF THAT MOTION, as a linked design project.
 *
 * The child reproduces the rendered composition as design layers (pipelines/static-to-motion motion-to-design): plate,
 * product cutout (or a bound clip as a video layer), copy, logo, badge, kinetic lines, background clip, end card, at
 * the template's per-size layouts and timing. The original project, its template and its renders stay exactly as they
 * are (the user liked those renders); the editable copy is a sibling in the same ad (lineage parent = the motion
 * project, derived_via "animate", source "edit-motion"), so it sits in the lifecycle's Motion stage.
 * Zero fal calls: asset files are cloned from the parent, brand logos copied from the brand kit.
 */
import { constants as fsc, promises as fs } from "node:fs";
import path from "node:path";
import { Manifest } from "@ripple/core/schema";
import { copyAssetFiles, isMotionProject, motionToDesign } from "@ripple/static-to-motion";
import { attachFonts, localAsset } from "./design-import";
import { brandLogoFiles } from "./design-edit";
import { projectDir } from "./paths";
import { newProjectId } from "./project-inputs";
import { createProject } from "./projects";
import { isDesignProject } from "./runs";
import { listManifests, loadManifest, saveManifest } from "./store";

export { isMotionProject };

/** lineage.source marking an editable copy of a motion (vs a still master, which is derived_via "import"). */
export const MOTION_EDIT_SOURCE = "edit-motion";

const now = () => new Date().toISOString();

/** The editable copy already made from this motion project, if any (newest first). */
export async function linkedMotionEdit(id: string): Promise<Manifest | undefined> {
  return (await listManifests())
    .filter((x) => x.lineage?.parent_project_id === id && x.lineage.source === MOTION_EDIT_SOURCE && isDesignProject(x))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
}

/** Build the editable copy of a motion project (a new design project next to it). */
export async function editableMotion(source: Manifest): Promise<{ manifest: Manifest; warnings: string[] }> {
  const id = newProjectId("static-to-motion", `${source.name} editable motion`);
  try {
    const dir = projectDir(id);
    await fs.mkdir(dir, { recursive: true });
    const fonts = await attachFonts(id, source.brand);
    // Brand logos (the template shows brand.logo_asset / logo_asset_inverse when no logo cutout is bound).
    const logoAssets: ReturnType<typeof localAsset>[] = [];
    const brandLogos: Parameters<typeof motionToDesign>[1]["brandLogos"] = {};
    const addLogo = async (key: "logo" | "inverse", file: string | undefined) => {
      if (!file) return;
      const ext = path.extname(file).slice(1).toLowerCase();
      const assetId = key === "logo" ? "brand-logo" : "brand-logo-inverse";
      const rel = `assets/brand/${assetId}.${ext}`;
      await fs.mkdir(path.join(dir, "assets/brand"), { recursive: true });
      await fs.copyFile(file, path.join(dir, rel), fsc.COPYFILE_FICLONE);
      logoAssets.push(localAsset({ id: assetId, role: key === "logo" ? "brand_logo" : "brand_logo_inverse", kind: "image", local_path: rel, input: { source: path.basename(file) } }));
      brandLogos[key] = { id: assetId, file: path.join(dir, rel) };
    };
    // One file at a time (brandLogoFiles falls back to the inverse as "primary" when only that exists).
    await addLogo("logo", (await brandLogoFiles({ brand: { ...source.brand, logo_asset_inverse: undefined } }))?.primary);
    await addLogo("inverse", (await brandLogoFiles({ brand: { ...source.brand, logo_asset: undefined as unknown as string } }))?.primary);
    const res = await motionToDesign(source, { projectDir: projectDir(source.id), fontAssets: fonts.fontAssets, fontFamily: fonts.fallback, brandLogos });
    const fromParent = source.assets.filter((a) => res.assetIds.includes(a.id));
    const copied = await copyAssetFiles(projectDir(source.id), dir, fromParent);
    const keptLogos = logoAssets.filter((a) => res.assetIds.includes(a.id));
    for (const a of logoAssets) if (!keptLogos.includes(a)) await fs.rm(path.join(dir, a.local_path!), { force: true });
    const created = await createProject(
      { name: `${source.name} (editable motion)`.slice(0, 120), workflow: "static-to-motion", brief: source.brief, brand: source.brand, params: source.params, aspect_ratios: res.aspects },
      { id },
    );
    const manifest = await saveManifest(Manifest.parse({
      ...created,
      assets: [...fonts.assets, ...keptLogos, ...copied],
      // The analysis travels along so copy / layer reads keep working in the editor.
      analysis: source.analysis,
      design: res.design,
      composition: { ...created.composition, template: "design" },
      ad_id: source.ad_id ?? source.id,
      lineage: { parent_project_id: source.id, derived_via: "animate", source: MOTION_EDIT_SOURCE, created_at: now() },
      stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } },
      updated_at: now(),
    }));
    await fs.writeFile(path.join(dir, "import.json"), JSON.stringify({ at: now(), kind: "motion", source_project: source.id, treatment: res.treatment, warnings: res.warnings }, null, 2));
    return { manifest, warnings: res.warnings };
  } catch (e) {
    if (!(await loadManifest(id).catch(() => null))) await fs.rm(projectDir(id), { recursive: true, force: true });
    throw e;
  }
}

/** Build one aspect of a design document without touching template bundles. */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { compileDesign, compiledAssetsFor, resolveSize, type DesignFamily } from "@ripple/design";
import { ASPECTS, ROOT_FILE } from "../schema";
import { ALLOWED_EXTENSIONS, BUNDLE_LIMITS, BundleError, zipFolder, type BuildBundleOptions, type Bundle } from "./bundle";
import { cloneFile, projectDir, repoRoot, safeJoin } from "./paths";
import { probeMedia } from "./media";

/** Design family selection; 16:9 is ready for a future Ripple aspect addition. */
export function designFamilyForAspect(aspect: "9:16" | "4:5" | "1:1" | "16:9"): DesignFamily {
  return aspect === "9:16" ? "tall" : aspect === "16:9" ? "landscape" : "square";
}

export async function buildDesignBundle(o: BuildBundleOptions): Promise<Bundle> {
  const { manifest, aspect } = o;
  if (!manifest.design) throw new BundleError("Design document is missing");
  const { width, height, slug } = ASPECTS[aspect];
  const composition = ROOT_FILE[aspect];
  const pdir = projectDir(manifest.id, o.dataDir);
  const folder = path.join(pdir, "build", slug);
  await fs.rm(folder, { recursive: true, force: true });
  await fs.mkdir(path.join(folder, "assets"), { recursive: true });

  // Each size renders its own layout: auto reflow of the master + that size's own overrides (packages/design reflow.ts).
  const design = resolveSize(manifest.design, aspect);
  const sized = { ...design, base: { width, height } };
  const urls = new Map<string, string>();
  /** Video assets whose file carries an audio stream (their footage / plate layers play their own sound). */
  const withAudio = new Set<string>();
  let total = 0;
  for (const id of compiledAssetsFor(sized).all) {
    const asset = manifest.assets.find((a) => a.id === id);
    if (!asset || asset.status !== "succeeded" || asset.invalidated || !asset.local_path)
      throw new BundleError(`Design asset ${id} needs a valid local file`);
    const ext = path.extname(asset.local_path).slice(1).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) throw new BundleError(`Design asset ${id} has disallowed extension .${ext}`);
    const source = safeJoin(pdir, asset.local_path);
    const stat = await fs.lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new BundleError(`Design asset ${id} is not a regular file`);
    if (stat.size > BUNDLE_LIMITS.fileBytes) throw new BundleError(`Design asset ${id} exceeds file limit`);
    total += stat.size;
    if (total > BUNDLE_LIMITS.totalBytes) throw new BundleError("Design assets exceed bundle limit");
    const rel = `assets/${id}.${ext}`;
    await cloneFile(source, path.join(folder, rel));
    urls.set(id, rel);
    if (asset.kind === "video" && (await probeMedia(source).catch(() => ({ has_audio: false }))).has_audio) withAudio.add(id);
  }
  const gsap = path.join(repoRoot(), "packages/compositions/brand/vendor/gsap.min.js");
  await cloneFile(gsap, path.join(folder, "gsap.min.js"));
  for (const file of ["LICENSE-gsap.txt", "LICENSE-hyperframes.txt", "NOTICE.md"])
    await cloneFile(path.join(repoRoot(), "packages/design/vendor", file), path.join(folder, file));
  const html = compileDesign(sized, {
    target: "render", mode: "video",
    mediaUrl: (id) => urls.get(id) ?? "",
    fontUrl: (id) => urls.get(id) ?? "",
    hasAudio: (id) => withAudio.has(id),
  });
  await fs.writeFile(path.join(folder, composition), html);
  const variables = {};
  await fs.writeFile(path.join(folder, "variables.json"), "{}");
  // Clip sound is part of the output: a design whose clips carry audio hashes differently from a silent render of it.
  const template_hash = createHash("sha256").update(JSON.stringify({ design: sized, aspect, compiler: 2, ...(withAudio.size ? { clip_audio: [...withAudio].sort() } : {}) })).digest("hex");
  const z = await zipFolder(folder, path.join(pdir, "bundles"), slug);
  if (!o.keepOldBundles) {
    for (const f of await fs.readdir(path.join(pdir, "bundles")))
      if (f.startsWith(`${slug}-`) && f.endsWith(".zip") && path.join(pdir, "bundles", f) !== z.zipPath)
        await fs.rm(path.join(pdir, "bundles", f));
  }
  return { aspect, slug, composition, folder, zipPath: z.zipPath, bundle_hash: z.bundle_hash, variables, entries: z.entries, bytes: z.bytes, template_hash };
}

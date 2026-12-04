/**
 * An uploaded motion ad (a video) is already the ad's motion: it needs no master static. Import makes it the ad's
 * root as an editable design project whose one job is to blow the video out to every size: per aspect, the video
 * plays in full with its own sound, fitted (contain, nothing cropped) over a blurred, dimmed cover-filled copy of
 * itself; at its own aspect it is simply full bleed. Rendered locally with Hyperframes, no fal generation.
 * `params.source_kind = "video"` marks it (lifecycle: stage Motion, no Master, B-roll uses the video's own footage).
 * Relative imports only (scripts run this file with tsx).
 */
import { promises as fs } from "node:fs";
import { DESIGN_FORMAT, type CampaignDesign } from "@ripple/design";
import { NO_BRAND_PRESET_ID } from "@ripple/core/brand";
import { loadBrandPreset } from "@ripple/core/node";
import { Manifest, type AspectRatio, type Brand } from "@ripple/core/schema";
import { localAsset, startEnrichment } from "./design-import";
import { ApiError } from "./http";
import { isUploadId } from "./media-types";
import { DATA_DIR, projectDir } from "./paths";
import { baseBrief, newProjectId, PENDING_HEADLINE } from "./project-inputs";
import { createProject } from "./projects";
import { activeRun, startRun } from "./runs";
import { loadManifest, saveManifest } from "./store";
import { getUpload, materializeUpload } from "./uploads";
import { VIDEO_AD_KIND } from "./video-ad-kind";

export { isVideoAd, VIDEO_AD_KIND } from "./video-ad-kind";

const DEFAULT_SIZES: AspectRatio[] = ["9:16", "4:5", "1:1"];
const now = () => new Date().toISOString();
const even = (n: number) => Math.max(16, Math.min(8192, Math.round(n / 2) * 2));

/** The resize design (pure; tested): blurred cover fill (silent) under the video fitted whole (with its sound). */
export function videoAdDesign(o: { assetId: string; width: number; height: number; duration: number; name: string }): CampaignDesign {
  const src = { revisionId: o.assetId };
  return {
    format: DESIGN_FORMAT,
    mechanism: `Uploaded motion ad, resized: ${o.name}`.slice(0, 200),
    seed: 1,
    fps: 30,
    duration: Math.min(600, Math.max(0.5, o.duration)),
    background: { color: "#000000" },
    base: { width: even(o.width), height: even(o.height) },
    fonts: [],
    layers: [
      // Oversized so the blur never shows a soft edge; the reflow keeps a full-bleed layer full bleed at every size.
      { id: "fill", role: "plate", kind: "video", z: 0, box: { x: -6, y: -6, w: 112, h: 112 }, rotation: 0, opacity: 1, visible: true, src, fit: "cover", style: { blur: 4, brightness: 0.55 }, sound: { muted: true } },
      { id: "video", role: "footage", kind: "video", z: 10, box: { x: 0, y: 0, w: 100, h: 100 }, rotation: 0, opacity: 1, visible: true, src, fit: "contain", style: {}, sound: { volume: 1 } },
    ],
    audio: [],
    variants: {},
    plateBriefs: [],
    mediaSlots: {},
  };
}

/**
 * Uploaded video → a new video-ad project (ad root, lineage import), then render every size in the background.
 * The copy / brief are read off the rendered frames afterwards (ad understanding), untouched fields only.
 */
export async function importVideoAd(o: { upload_sha: string; name?: string; brand_id?: string; aspect_ratios?: AspectRatio[] }): Promise<Manifest> {
  if (!isUploadId(o.upload_sha)) throw new ApiError(400, "invalid_input", "upload_sha must be a sha256");
  const up = await getUpload(o.upload_sha);
  if (!up || up.kind !== "video") throw new ApiError(404, "upload_not_found", "That video is no longer in the upload library. Upload it again.");
  if (!up.duration_s) throw new ApiError(400, "invalid_input", "Couldn't read that video's length. Try exporting it again as MP4.");
  const name = (o.name?.trim() || up.original_name.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "Motion ad").slice(0, 120);
  const brand: Brand | undefined = (await loadBrandPreset(o.brand_id || NO_BRAND_PRESET_ID, DATA_DIR))?.brand;
  if (!brand) throw new ApiError(404, "brand_not_found", `brand ${o.brand_id} not found`);
  const id = newProjectId("static-to-motion", name);
  try {
    await fs.mkdir(projectDir(id), { recursive: true });
    const ref = await materializeUpload(id, up.id, "reference_video");
    const brief = baseBrief("static-to-motion", name, brand);
    brief.approved_copy = { ...brief.approved_copy, headline: PENDING_HEADLINE };
    brief.references = [ref];
    const created = await createProject(
      { name, workflow: "static-to-motion", brief, brand, params: { source_kind: VIDEO_AD_KIND, source_reference_id: ref.id, treatment: "subtle" }, aspect_ratios: o.aspect_ratios?.length ? o.aspect_ratios : DEFAULT_SIZES },
      { id },
    );
    const asset = localAsset({ id: "source-video", role: "footage", kind: "video", local_path: ref.url, input: { upload: up.id }, media: { width: up.width, height: up.height, duration_s: up.duration_s, content_type: up.mime } });
    const design = videoAdDesign({ assetId: asset.id, width: up.width, height: up.height, duration: up.duration_s, name });
    const manifest = await saveManifest(
      Manifest.parse({
        ...created,
        assets: [asset],
        design,
        composition: { ...created.composition, template: "design" },
        ad_id: id,
        lineage: { derived_via: "import", source: up.id, created_at: now() },
        stages: { analyze: { status: "succeeded" }, generate: { status: "succeeded" }, compose: { status: "succeeded" }, render: { status: "idle" }, review: { status: "idle" } },
        updated_at: now(),
      }),
    );
    void renderThenRead(id);
    return manifest;
  } catch (e) {
    if (!(await loadManifest(id).catch(() => null))) await fs.rm(projectDir(id), { recursive: true, force: true });
    throw e;
  }
}

/** Render every size (local, free), then read the ad's copy / brief off the rendered frames. Logs, never throws. */
export async function renderThenRead(id: string): Promise<void> {
  try {
    await startRun(id, { type: "run" });
    while (activeRun(id)) await new Promise((r) => setTimeout(r, 1500));
    const m = await loadManifest(id);
    if (m?.renders.some((r) => r.status === "succeeded")) await startEnrichment(id, "static");
  } catch (e) {
    console.error(`[video ad ${id}]`, e);
  }
}

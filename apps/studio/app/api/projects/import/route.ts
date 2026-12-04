import { z } from "zod";
import { ApiError, errorResponse, readJson } from "@/lib/http";
import { analyzeGenerateConvert, importStaticImage, importSvgProject, ingestSvg } from "@/lib/design-import";
import { markChecking, startMasterGate } from "@/lib/master-gate";
import { importReferenceAd } from "@/lib/reference-recreate";
import { inputDef } from "@/lib/registry";
import { UploadError, ingestUpload } from "@/lib/uploads";
import { importVideoAd } from "@/lib/video-ad";
import { AspectRatio } from "@ripple/core/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z
  .object({
    upload_sha: z.string().regex(/^[a-f0-9]{64}$/, "upload_sha must be a sha256"),
    kind: z.enum(["figma_svg", "static_image", "reference_ad", "video_ad"]),
    name: z.string().trim().min(1).max(120).optional(),
    brand_id: z.string().max(48).optional(),
    /** reference_ad only: what the recreated ad should say / do. */
    brief: z.string().trim().max(2000).optional(),
    /** reference_ad only: lines that must appear verbatim on the ad (at most 8). */
    lines: z.array(z.string().trim().min(1).max(200)).max(8).optional(),
    /** video_ad only: the sizes to render (default 9:16, 4:5, 1:1). */
    aspect_ratios: z.array(AspectRatio).min(1).max(4).optional(),
  })
  .strict();

/** `?line=a&line=b` (repeatable) or `?lines=a%0Ab` (newline-separated). */
function queryLines(url: URL): string[] | undefined {
  const all = [...url.searchParams.getAll("line"), ...url.searchParams.getAll("lines").flatMap((v) => v.split("\n"))].map((s) => s.trim()).filter(Boolean);
  return all.length ? all : undefined;
}

/**
 * POST /api/projects/import → a NEW editable design project (lineage derived_via "import", ad_id = its own id).
 * JSON body `{ upload_sha, kind: "figma_svg" | "static_image" | "reference_ad", name?, brand_id?, brief?, lines? }`
 * for a file already in the upload library, or the raw file as the body with `?kind=…&name=…&brand_id=…` (header
 * x-file-name) to upload + import in one go; reference_ad also takes `&brief=…&line=…&line=…` there.
 * 201 `{ id, status: "ready", warnings, mapped? }`, or 202 `{ id, status: "analyzing" | "recreating" }` for a static
 * that runs analyze + generate first (progress streams on the project's events like any run).
 * reference_ad (V3): a competitor's static recreated with the project's brand (brand_id required, not "none"); poll
 * GET /api/projects/<id> → `params.reference.status` analyzing → recreating → done | failed (`error`), or listen to
 * /events for `manifest`. When done, `params.reference` holds the report (copy from → to, competitors, models, cost).
 * Master gate: every import ends with a render of every aspect + the full review (lib/master-gate.ts); the master is
 * "checking" until then (GET /api/projects/<id>/master-gate), and a recreate reports status needs_work when QA blocks.
 */
export async function POST(req: Request) {
  try {
    const url = new URL(req.url);
    const json = (req.headers.get("content-type") ?? "").includes("application/json");
    let body: z.infer<typeof Body>;
    if (json) body = Body.parse(await readJson(req));
    else {
      const kind = url.searchParams.get("kind");
      const len = req.headers.get("content-length");
      const declaredBytes = len ? Number(len) : undefined;
      const name = req.headers.get("x-file-name");
      let upload_sha: string;
      if (kind === "figma_svg") upload_sha = (await ingestSvg(req.body, { declaredBytes, name })).id;
      else if (kind === "static_image" || kind === "reference_ad") upload_sha = (await ingestUpload(req.body, { limits: inputDef("static-to-motion", "source")!, declaredBytes, name })).id;
      else if (kind === "video_ad") upload_sha = (await ingestUpload(req.body, { limits: inputDef("localized-broll", "reference")!, declaredBytes, name })).id;
      else throw new ApiError(400, "invalid_input", "?kind=figma_svg|static_image|reference_ad|video_ad is required with a raw file body");
      body = Body.parse({
        upload_sha, kind, name: url.searchParams.get("name") ?? undefined, brand_id: url.searchParams.get("brand_id") ?? undefined,
        ...(kind === "reference_ad" ? { brief: url.searchParams.get("brief") ?? undefined, lines: queryLines(url) } : {}),
      });
    }
    if (body.kind === "video_ad") {
      // An uploaded motion ad is the ad's Motion: no master gate; every size renders in the background (free, local).
      const m = await importVideoAd({ upload_sha: body.upload_sha, name: body.name, brand_id: body.brand_id, aspect_ratios: body.aspect_ratios });
      return Response.json({ id: m.id, status: "rendering", warnings: [] }, { status: 202 });
    }
    if (body.kind === "reference_ad") {
      const res = await importReferenceAd({ upload_sha: body.upload_sha, name: body.name, brand_id: body.brand_id ?? "", brief: body.brief, lines: body.lines });
      return Response.json({ id: res.manifest.id, status: res.status, warnings: res.warnings }, { status: 202 });
    }
    // Analyze + generate (when the static is new), then the master gate: render every aspect + full QA.
    const thenGate = async (id: string) => {
      await markChecking(id);
      await analyzeGenerateConvert(id);
      startMasterGate(id);
    };
    const res = body.kind === "figma_svg" ? await importSvgProject(body) : await importStaticImage(body, thenGate);
    if (res.status === "ready") {
      await markChecking(res.manifest.id);
      startMasterGate(res.manifest.id);
    }
    return Response.json(
      { id: res.manifest.id, status: res.status, warnings: res.warnings, ...(res.mapped ? { mapped: res.mapped } : {}) },
      { status: res.status === "ready" ? 201 : 202 },
    );
  } catch (err) {
    if (err instanceof UploadError) return Response.json({ error: { type: err.r.type, message: err.r.message } }, { status: err.r.status });
    return errorResponse(err);
  }
}

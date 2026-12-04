import { Workflow } from "@ripple/core/schema";
import { ApiError, errorResponse } from "@/lib/http";
import { inputDef } from "@/lib/registry";
import { UploadError, ingestUpload, listUploads } from "@/lib/uploads";
import { ingestSvg } from "@/lib/design-import";
import { CREATOR_LIMITS } from "@/lib/creators";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The input slot an upload is for (its limits come from the workflow registry). */
function slot(url: URL) {
  const w = Workflow.safeParse(url.searchParams.get("workflow"));
  const def = w.success ? inputDef(w.data, url.searchParams.get("input") ?? "") : undefined;
  if (!def) throw new ApiError(400, "invalid_input", "?workflow=<id>&input=<key> must name a declared input");
  return def;
}

/** Recent uploads that fit an input, plus that input's fixtures. */
export async function GET(req: Request) {
  try {
    const def = slot(new URL(req.url));
    return Response.json({ uploads: await listUploads(def.accept), fixtures: def.fixtures ?? [] });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * `?kind=figma_svg`: an SVG export of a Figma frame (see lib/design-import.ts); everything else needs ?workflow&input.
 * Streaming upload: the raw file is the request body (no multipart buffering). Headers: `x-file-name`
 * (URI-encoded, display only). Limits, accepted types and dimension rules come from the input's registry entry.
 */
export async function POST(req: Request) {
  try {
    const url = new URL(req.url);
    // Figma frames: ?kind=figma_svg. Stored privately and parsed server-side only (never served as SVG).
    if (url.searchParams.get("kind") === "figma_svg") {
      const len = req.headers.get("content-length");
      const svg = await ingestSvg(req.body, { declaredBytes: len ? Number(len) : undefined, name: req.headers.get("x-file-name") });
      return Response.json({ upload: svg }, { status: 201 });
    }
    // UGC creator photo / video (lib/creators.ts): its own slot, not a workflow input card.
    const def = url.searchParams.get("kind") === "creator" ? CREATOR_LIMITS : slot(url);
    const len = req.headers.get("content-length");
    const meta = await ingestUpload(req.body, { limits: def, declaredBytes: len ? Number(len) : undefined, name: req.headers.get("x-file-name") });
    return Response.json({ upload: meta }, { status: 201 });
  } catch (err) {
    if (err instanceof UploadError) return Response.json({ error: { type: err.r.type, message: err.r.message } }, { status: err.r.status });
    return errorResponse(err);
  }
}

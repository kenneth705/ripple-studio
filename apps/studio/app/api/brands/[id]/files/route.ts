import { ingestBrandFile, type BrandFileKind } from "@/lib/brands";
import { ApiError, errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };
const KINDS: BrandFileKind[] = ["logo", "logo_inverse", "font"];

/**
 * Upload a logo (PNG / WebP / SVG; SVG sanitised), an inverse logo, or a font (WOFF2 / WOFF / TTF / OTF) into a user
 * brand. Raw file body; `?kind=logo|logo_inverse|font`, `&name=` (font display name). A logo also regenerates the
 * white inverse. Returns the updated brand preset.
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const url = new URL(req.url);
    const kind = url.searchParams.get("kind") as BrandFileKind;
    if (!KINDS.includes(kind)) throw new ApiError(400, "invalid_input", "?kind= must be logo, logo_inverse or font");
    return Response.json({ brand: await ingestBrandFile((await params).id, kind, req.body, { fontName: url.searchParams.get("name") ?? undefined }) }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

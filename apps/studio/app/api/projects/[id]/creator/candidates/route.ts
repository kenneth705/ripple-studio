import { errorResponse, readJson } from "@/lib/http";
import { buildCandidates } from "@/lib/creators";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST {description, count?, round?}: generate candidate portraits for a built creator (fal image_gen, 9:16; the
 * price is shown by GET /creator before this is called). Returns upload-library images to pick from.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await buildCandidates(id, await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

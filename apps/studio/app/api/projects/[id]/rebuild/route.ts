import { errorResponse } from "@/lib/http";
import { rebuildFromReference } from "@/lib/project-inputs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Sample-cut B-roll project that carries the user's own video: create (or return) the project that follows that
 * video, with the market, aspects, brand and typed copy carried over. The sample project is not changed.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const r = await rebuildFromReference(id);
    return Response.json(r, { status: r.created ? 201 : 200 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { makeEditable } from "@/lib/design-import";
import { errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/projects/[id]/design/editable → "Make editable" for a Static → Motion project without a design doc.
 * `{ id, created, status, warnings, manifest }` (201 when something was made): `id` is the project to open, the project
 * itself when it was converted in place, else its linked master. `status: "analyzing"` when that master first reads the
 * layers off the static (Analyze + Generate on fal, progress on its events), "ready" when it is editable now.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const res = await makeEditable((await params).id);
    return Response.json({ id: res.manifest.id, created: res.created, status: res.status, warnings: res.warnings, manifest: res.manifest }, { status: res.created ? 201 : 200 });
  } catch (err) {
    return errorResponse(err);
  }
}

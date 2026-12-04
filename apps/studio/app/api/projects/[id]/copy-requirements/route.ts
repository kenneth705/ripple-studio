import { copyRequirements } from "@/lib/copy-requirements";
import { errorResponse } from "@/lib/http";
import { getProjectOr404 } from "@/lib/projects";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Required copy fields of this project's template: `{ required: [{ id, field, label }] }`. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json({ required: await copyRequirements(await getProjectOr404(id)) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { errorResponse } from "@/lib/http";
import { archiveProject } from "@/lib/project-inputs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Soft delete: moves the project folder to data/archive/<id>--<timestamp>. Never deletes files. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await archiveProject(id));
  } catch (err) {
    return errorResponse(err);
  }
}

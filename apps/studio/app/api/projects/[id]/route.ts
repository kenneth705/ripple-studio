import { getProjectOr404, patchProject } from "@/lib/projects";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    return Response.json(await getProjectOr404(id));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: Request, { params }: Ctx) {
  try {
    const { id } = await params;
    return Response.json(await patchProject(id, await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

import { errorResponse, readJson } from "@/lib/http";
import { setProjectInput } from "@/lib/project-inputs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string; key: string }> };

/** Set a comparison input in place: body { upload: <sha256> } or { fixture: <id> }. Driving inputs answer 409. */
export async function PUT(req: Request, { params }: Ctx) {
  try {
    const { id, key } = await params;
    return Response.json(await setProjectInput(id, key, await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: Request, { params }: Ctx) {
  try {
    const { id, key } = await params;
    return Response.json(await setProjectInput(id, key, { clear: true }));
  } catch (err) {
    return errorResponse(err);
  }
}

import { listEdits, proposeEdit } from "@/lib/design-edit";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json({ proposals: await listEdits((await params).id) });
  } catch (err) {
    return errorResponse(err);
  }
}

/** {prompt, selection: {layerIds} | {rect, family, t}} → a routed proposal with its cost. Nothing is applied. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await proposeEdit(id, await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

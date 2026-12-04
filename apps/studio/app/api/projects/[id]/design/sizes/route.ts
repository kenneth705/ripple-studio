import { addAllSizes } from "@/lib/design-edit";
import { errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST → the project carries every Ripple size (9:16, 4:5, 1:1); new sizes start from the automatic layout. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json(await addAllSizes((await params).id));
  } catch (err) {
    return errorResponse(err);
  }
}

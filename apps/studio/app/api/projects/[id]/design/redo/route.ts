import { stepHistory } from "@/lib/design-edit";
import { errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Redo the last undone design edit. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json(await stepHistory((await params).id, "redo"));
  } catch (err) {
    return errorResponse(err);
  }
}

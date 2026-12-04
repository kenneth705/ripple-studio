import { stepHistory } from "@/lib/design-edit";
import { errorResponse } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Undo the last design edit (one applied edit = one undo, however many ops or paid jobs it took). */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json(await stepHistory((await params).id, "undo"));
  } catch (err) {
    return errorResponse(err);
  }
}

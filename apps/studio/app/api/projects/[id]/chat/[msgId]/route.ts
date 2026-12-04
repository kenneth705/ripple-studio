import { z } from "zod";
import { applyProposal, dismissProposal, loadThread } from "@/lib/chat";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ action: z.enum(["apply", "dismiss"]) });

/** Apply (runs in the background, progress via SSE `chat` events) or dismiss a proposal. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  try {
    const { id, msgId } = await params;
    const { action } = Body.parse(await readJson(req));
    if (action === "dismiss") return Response.json(await dismissProposal(id, msgId));
    await applyProposal(id, msgId);
    return Response.json(await loadThread(id), { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

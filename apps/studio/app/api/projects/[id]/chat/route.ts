import { z } from "zod";
import { loadThread, postUserMessage } from "@/lib/chat";
import { errorResponse, readJson } from "@/lib/http";
import { getProjectOr404 } from "@/lib/projects";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    await getProjectOr404(id);
    return Response.json(await loadThread(id));
  } catch (err) {
    return errorResponse(err);
  }
}

const Body = z.object({ text: z.string().trim().min(1).max(2000) });

/** User message → assistant reply with a proposed change set (nothing is applied). Returns the thread. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { text } = Body.parse(await readJson(req));
    return Response.json(await postUserMessage(id, text));
  } catch (err) {
    return errorResponse(err);
  }
}

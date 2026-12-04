import { z } from "zod";
import { applyEdit, dismissEdit } from "@/lib/design-edit";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ proposal_id: z.string().regex(/^edit-[a-z0-9]+-[0-9a-f]{6}$/), action: z.enum(["apply", "dismiss"]).default("apply") });

/** Apply (or dismiss) a proposal. Free edits return the new design state; paid ones return state "applying" and report over SSE. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { proposal_id, action } = Body.parse(await readJson(req));
    if (action === "dismiss") return Response.json({ proposal: await dismissEdit(id, proposal_id) });
    return Response.json(await applyEdit(id, proposal_id));
  } catch (err) {
    return errorResponse(err);
  }
}

import { z } from "zod";
import { approvalState, approveProject, unapproveProject } from "@/lib/approval";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ render_ids: z.array(z.string().min(1)).max(24).optional(), override: z.boolean().optional() }).strict();

/** Approval state + the ad's next stage (existing project, or how to make it and its price). Changes nothing. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await approvalState(id));
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * POST {render_ids?, override?}: approve. Renders whose QA left high-severity issues answer 409 `qa_blocking`
 * (details.qa_blocking: [{render_id, aspect, issues}]) unless `override: true` ("Approve anyway"). Approve this project's renders (default: the newest per aspect). Replies with the approval and
 * `next: {stage, label, from, existing_project_id?, derive?, price?}` (null after UGC). Nothing is made or run here.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await approveProject(id, Body.parse((await readJson(req)) ?? {})));
  } catch (err) {
    return errorResponse(err);
  }
}

/** DELETE: take the approval back. */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await unapproveProject(id));
  } catch (err) {
    return errorResponse(err);
  }
}

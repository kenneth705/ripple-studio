import { z } from "zod";
import { designOpSchema } from "@ripple/design";
import { commitDesign, designState, opsLabel } from "@/lib/design-edit";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Current design + undo/redo availability. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json(await designState((await params).id));
  } catch (err) {
    return errorResponse(err);
  }
}

const Body = z.object({ ops: z.array(designOpSchema).min(1).max(64), label: z.string().trim().max(120).optional() });

/** Direct editor edits: ops validated through design-ops, one design_history entry (one undo). */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { ops, label } = Body.parse(await readJson(req));
    return Response.json(await commitDesign(id, ops, label || opsLabel(ops)));
  } catch (err) {
    return errorResponse(err);
  }
}

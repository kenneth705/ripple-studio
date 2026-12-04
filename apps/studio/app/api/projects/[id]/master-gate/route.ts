import { z } from "zod";
import { ApiError, errorResponse, readJson } from "@/lib/http";
import { masterGate, reportEditorOverflow, runMasterGate } from "@/lib/master-gate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const Body = z.union([
  /** The design editor's text-overflow flags for the size on screen (empty = none). */
  z.object({ overflow: z.object({ size: z.enum(["9:16", "4:5", "1:1", "16:9"]), layer_ids: z.array(z.string().max(80)).max(50) }).strict() }).strict(),
  /** Check the master again (render every aspect + full review, ≈ $0.01 / aspect). Answers 202 right away. */
  z.object({ recheck: z.literal(true) }).strict(),
]);

/** GET: the master's gate state {status: checking | ready | needs_work | unchecked, label, issues}. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!ID.test(id)) throw new ApiError(400, "invalid_id", "bad project id");
    return Response.json({ gate: await masterGate(id) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!ID.test(id)) throw new ApiError(400, "invalid_id", "bad project id");
    const body = Body.parse(await readJson(req));
    if ("overflow" in body) return Response.json({ gate: await reportEditorOverflow(id, body.overflow.size, body.overflow.layer_ids) });
    void runMasterGate(id).catch((e) => console.error(`[master gate ${id}]`, e));
    return Response.json({ gate: await masterGate(id) }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

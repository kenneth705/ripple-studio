import { RunProjectBody } from "@ripple/core/schema";
import { errorResponse, readJson } from "@/lib/http";
import { startRun } from "@/lib/runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = RunProjectBody.parse(await readJson(req));
    const run_id = await startRun(id, { type: "run", stage: body.stage, aspects: body.aspects, fresh: body.fresh });
    return Response.json({ run_id }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

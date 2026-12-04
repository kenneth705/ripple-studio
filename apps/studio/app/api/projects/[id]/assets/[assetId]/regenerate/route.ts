import { z } from "zod";
import { errorResponse, readJson } from "@/lib/http";
import { startRun } from "@/lib/runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ note: z.string().trim().max(400).optional() });

/** regenerate → compose → render (contracts §8). Optional `note` amends the asset's prompt for this regeneration. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  try {
    const { id, assetId } = await params;
    const { note } = Body.parse(await readJson(req));
    const run_id = await startRun(id, { type: "regenerate", assetId, note });
    return Response.json({ run_id }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

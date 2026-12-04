import { z } from "zod";
import { readBatch, readPlan, runVariantBatch, startBatch } from "@ripple/core/node";
import { assertMayDerive } from "@/lib/approval";
import { assertMasterReady } from "@/lib/master-gate";
import { ApiError, errorResponse, readJson } from "@/lib/http";
import { getProjectOr404 } from "@/lib/projects";
import { listManifests } from "@/lib/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const Body = z.object({ plan_id: z.string().regex(/^plan-[0-9]{14}-[0-9a-f]{4}$/), override: z.boolean().optional() });

/**
 * Apply a variants proposal: creates one child project per spec (template "design", ad_id shared with the parent,
 * lineage derived_via "variant"), generates scene plates, renders a still of each and judges the batch. Runs in the
 * background; the reply is the batch record (status "running"); poll GET .../variants?batch=<id>.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!ID.test(id)) throw new ApiError(400, "invalid_id", "bad project id");
    const { plan_id, override } = Body.parse(await readJson(req));
    const plan = await readPlan(id, plan_id).catch(() => null);
    if (!plan) throw new ApiError(404, "not_found", "proposal not found; plan the variants again");
    // Step-by-step review: variants are made only from an approved master.
    const parent = await getProjectOr404(id);
    const all = await listManifests();
    assertMayDerive(parent, "variants", all);
    // Master gate: no variants of a master QA says needs work, unless overridden.
    await assertMasterReady(parent, all, { override });
    const latest = await readBatch(id);
    if (latest?.status === "running" && Date.now() - Date.parse(latest.updated_at) < 10 * 60_000)
      throw new ApiError(409, "busy", "A variants batch is already running for this project.");
    const batch = await startBatch(id, plan_id);
    void runVariantBatch(batch, plan).catch((e) => console.error("variants batch failed", e));
    return Response.json({ batch }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

import { z } from "zod";
import { loadManifest, planVariants, readBatch } from "@ripple/core/node";
import { ApiError, errorResponse, readJson } from "@/lib/http";
import { assertMasterReady } from "@/lib/master-gate";
import { listManifests } from "@/lib/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const Body = z.object({ n: z.number().int().min(2).max(12).default(8), override: z.boolean().optional() });

/** Latest diversity batch of a design project (or `?batch=<id>`); `{batch: null}` when none exists. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!ID.test(id)) throw new ApiError(400, "invalid_id", "bad project id");
    const batchId = new URL(req.url).searchParams.get("batch") ?? undefined;
    return Response.json({ batch: (await readBatch(id, batchId)) ?? null });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Proposal: plan N diverse variants of this design project (one LLM call, ~$0.02). Nothing is generated or created
 * until `POST .../variants/apply {plan_id}`; the reply carries the specs, the cost estimate (image gens counted) and
 * the brand copy-rule warnings.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!ID.test(id)) throw new ApiError(400, "invalid_id", "bad project id");
    const { n, override } = Body.parse(await readJson(req));
    const m = await loadManifest(id).catch(() => null);
    if (!m) throw new ApiError(404, "not_found", "project not found");
    if (!m.design) throw new ApiError(409, "not_design", "Diverse variants need a design project (an editable static).");
    // Master gate: planning variants of a master QA says needs work is refused before any spend, unless overridden.
    await assertMasterReady(m, await listManifests(), { override });
    const plan = await planVariants(id, n);
    return Response.json({ plan });
  } catch (err) {
    return errorResponse(err);
  }
}

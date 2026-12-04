import { z } from "zod";
import { errorResponse, readJson } from "@/lib/http";
import { getProjectOr404 } from "@/lib/projects";
import { understandProject, UNDERSTAND_USD } from "@/lib/understanding";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET: the price of reading the ad (shown before the first read; a cached read is free). */
export async function GET() {
  return Response.json({ estimate_usd: UNDERSTAND_USD });
}

/**
 * POST {refresh?}: what this project's ad is about (vision LLM via fal `openrouter/router/vision`, cached by content
 * hash): product, claims, proof points, audience, tone, visual world, verbatim headline / CTA, B-roll direction.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = z.object({ refresh: z.boolean().optional() }).parse(await readJson(req));
    return Response.json(await understandProject(await getProjectOr404(id), body));
  } catch (err) {
    return errorResponse(err);
  }
}

import { z } from "zod";
import { errorResponse, readJson } from "@/lib/http";
import { draftMarket } from "@/lib/options";
import { loadManifest } from "@/lib/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ name: z.string().trim().min(1).max(60), project_id: z.string().optional() });

/** LLM-drafted market preset (fal openrouter/router) for the user to review; nothing is saved here. */
export async function POST(req: Request) {
  try {
    const b = Body.parse(await readJson(req));
    const m = b.project_id ? await loadManifest(b.project_id).catch(() => null) : null;
    return Response.json(await draftMarket(b.name, m?.brief));
  } catch (err) {
    return errorResponse(err);
  }
}

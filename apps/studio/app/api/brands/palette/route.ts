import { proposePalette } from "@/lib/brands";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Palette proposal (deterministic): `{ project_id }` reads the project's reference static, `{ logo }` a brand logo path. */
export async function POST(req: Request) {
  try {
    return Response.json(await proposePalette(await readJson(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

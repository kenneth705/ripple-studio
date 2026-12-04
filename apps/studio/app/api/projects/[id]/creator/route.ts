import { errorResponse, readJson } from "@/lib/http";
import { creatorView, useCreator } from "@/lib/creators";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET: the project's creator, the creator library, voices, the build price and the B-roll it can cut to. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await creatorView(id));
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * POST: set who speaks. `{kind:"upload", upload_id, consent:true, name?, voice?}` (a real person, with permission),
 * `{kind:"built", upload_id, description, name?, voice?}` (a picked candidate; saved to the library),
 * `{kind:"library", creator_id, voice?}`, `{kind:"voice", voice|null}` or `{kind:"none"}`. Spends nothing.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const manifest = await useCreator(id, await readJson(req));
    return Response.json({ manifest, view: await creatorView(id) });
  } catch (err) {
    return errorResponse(err);
  }
}

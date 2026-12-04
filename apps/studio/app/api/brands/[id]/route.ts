import { getBrand, updateBrand } from "@/lib/brands";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  try {
    return Response.json({ brand: await getBrand((await params).id) });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Replace a user brand (a full `Brand`); built-ins are read-only (403). */
export async function PUT(req: Request, { params }: Ctx) {
  try {
    return Response.json({ brand: await updateBrand((await params).id, await readJson(req)) });
  } catch (err) {
    return errorResponse(err);
  }
}

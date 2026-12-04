import { createBrand, listBrands } from "@/lib/brands";
import { errorResponse, readJson } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Brand presets: built-ins (Rippling, No brand) + user brands from data/config/brands/. */
export async function GET() {
  try {
    return Response.json({ brands: await listBrands() });
  } catch (err) {
    return errorResponse(err);
  }
}

/** New user brand: `{ name, from? }` (from = the brand to start from, e.g. the project's current one). */
export async function POST(req: Request) {
  try {
    return Response.json({ brand: await createBrand(await readJson(req)) }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

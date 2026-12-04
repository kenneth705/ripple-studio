import { errorResponse } from "@/lib/http";
import { listAds } from "@/lib/history";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/ads → `{ ads: AdSummary[] }`: every ad (projects sharing an ad_id), newest activity first, with the
 * master's still and each project as a lifecycle node (stage, status, thumbnail, approved). Feeds the History panel.
 */
export async function GET() {
  try {
    return Response.json({ ads: await listAds() });
  } catch (err) {
    return errorResponse(err);
  }
}

import path from "node:path";
import { DATA_DIR, REPO_ROOT } from "@/lib/paths";
import { serveFile } from "@/lib/serve-file";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Read-only brand files for the brand panel: kit files (logo/…, fonts/…) from packages/compositions/brand, user brand
 * files (brands/<id>/…) from data/config/brands.
 */
export async function GET(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path: segs } = await params;
  if (segs[0] === "brands") return serveFile(req, path.join(DATA_DIR, "config"), segs);
  return serveFile(req, path.join(REPO_ROOT, "packages/compositions/brand"), segs);
}

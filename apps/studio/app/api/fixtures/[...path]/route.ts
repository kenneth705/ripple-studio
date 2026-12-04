import { FIXTURES_DIR } from "@/lib/paths";
import { serveFile } from "@/lib/serve-file";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Read-only access to fixtures/ (reference ads) for brief reference thumbnails. */
export async function GET(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  return serveFile(req, FIXTURES_DIR, path);
}

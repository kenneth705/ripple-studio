import { projectDir } from "@/lib/paths";
import { serveFile } from "@/lib/serve-file";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string; path: string[] }> }) {
  const { id, path } = await params;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return Response.json({ error: { type: "invalid_path", message: "bad project id" } }, { status: 400 });
  return serveFile(req, projectDir(id), path);
}

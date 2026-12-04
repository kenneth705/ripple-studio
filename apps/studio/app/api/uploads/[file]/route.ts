import { serveFile } from "@/lib/serve-file";
import { UPLOAD_FILE, uploadsDir } from "@/lib/uploads";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Library files only: <sha256>.<ext>, .thumb.jpg, .poster.jpg (never metadata, temp files or anything else). */
export async function GET(req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  if (!UPLOAD_FILE.test(file)) return Response.json({ error: { type: "invalid_path", message: "path rejected" } }, { status: 400 });
  const res = await serveFile(req, uploadsDir(), [file]);
  // Content-addressed: the bytes behind a name never change.
  if (res.ok) res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return res;
}

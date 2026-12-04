import fs from "node:fs/promises";
import path from "node:path";
import { repoRoot } from "@ripple/core/node";

export const runtime = "nodejs";

// Allowlist: only the vendored preview runtime files, served as JavaScript (serveFile has no .js mime type).
const FILES = new Set(["hyperframe.runtime.iife.js", "gsap.min.js"]);

export async function GET(_req: Request, { params }: { params: Promise<{ id: string; file: string }> }) {
  const { id, file } = await params;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes("..") || !FILES.has(file))
    return new Response("Not found", { status: 404 });
  const body = await fs.readFile(path.join(repoRoot(), "packages/design/vendor", file));
  return new Response(new Uint8Array(body), {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}

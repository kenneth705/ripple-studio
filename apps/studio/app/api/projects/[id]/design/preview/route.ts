import { compileDesign, compiledAssetsFor, DESIGN_SIZES, HF_BRIDGE_JS, resolveSize, resolveVariant, type DesignFamily, type DesignSize } from "@ripple/design";
import { loadManifest } from "@ripple/core/node";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes("..")) return new Response("Bad project id", { status: 400 });
  const q = new URL(req.url).searchParams;
  const family = q.get("family") ?? "square";
  if (!["square", "tall", "landscape"].includes(family)) return new Response("Bad family", { status: 400 });
  // ?size=9:16|4:5|1:1|16:9 → that exact size (auto layout + its own overrides); ?family= is the legacy view.
  const size = q.get("size");
  if (size && !(DESIGN_SIZES as readonly string[]).includes(size)) return new Response("Bad size", { status: 400 });
  const manifest = await loadManifest(id).catch(() => null);
  if (!manifest?.design) return new Response("Design not found", { status: 404 });
  const designFamily = family as DesignFamily;
  const design = size ? resolveSize(manifest.design, size as DesignSize) : resolveVariant(manifest.design, designFamily);
  const assets = new Map(manifest.assets.map((a) => [a.id, a]));
  const urls = new Map<string, string>();
  for (const assetId of compiledAssetsFor(design).all) {
    const asset = assets.get(assetId);
    if (!asset?.local_path || asset.status !== "succeeded" || asset.invalidated) return new Response(`Missing design asset ${assetId}`, { status: 409 });
    const segments = asset.local_path.split("/");
    if (segments.some((s) => !s || s === "." || s === ".." || s.startsWith("."))) return new Response("Bad asset path", { status: 409 });
    urls.set(assetId, `/api/projects/${encodeURIComponent(id)}/files/${segments.map(encodeURIComponent).join("/")}`);
  }
  const runtimeBase = `/api/projects/${encodeURIComponent(id)}/design/runtime`;
  const html = compileDesign(design, {
    target: "preview", mode: "video",
    mediaUrl: (assetId) => urls.get(assetId) ?? "",
    fontUrl: (assetId) => urls.get(assetId) ?? "",
    gsapUrl: `${runtimeBase}/gsap.min.js`,
    runtimeUrl: `${runtimeBase}/hyperframe.runtime.iife.js`,
    bridgeJs: HF_BRIDGE_JS,
  });
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; font-src 'self'; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    },
  });
}

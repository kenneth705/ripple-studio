import { errorResponse, readJson } from "@/lib/http";
import { DeriveBody, deriveEstimate, deriveProject } from "@/lib/lifecycle";
import { getProjectOr404 } from "@/lib/projects";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET ?to=animate|broll|ugc[&market=…][&format=…][&treatment=…]: what deriving that stage will cost on its first Run
 * (deriving itself never spends), so the lifecycle strip can show the price before anything is created.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const q = new URL(req.url).searchParams;
    const opt = (k: string) => q.get(k) ?? undefined;
    // B-roll: ?sample=none (new structure) | <kind>:<id> (render / upload / fixture).
    const sq = q.get("sample");
    const sample = sq === null ? undefined : sq === "none" ? null : { kind: sq.slice(0, sq.indexOf(":")), id: sq.slice(sq.indexOf(":") + 1) };
    const body = DeriveBody.parse({ to: q.get("to"), options: { market: opt("market"), format: opt("format"), treatment: opt("treatment"), ...(sample !== undefined ? { sample } : {}) } });
    const parent = await getProjectOr404(id);
    return Response.json({ to: body.to, estimate: await deriveEstimate(parent, body.to, body.options) });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * POST {to: "animate"|"broll"|"ugc", options?} (animate: options.treatment = assemble | parallax | kinetic | product): create the next lifecycle stage from this project (same message,
 * brand and aspects; ad_id + lineage set). Nothing is generated: the new project runs with the normal Run.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const r = await deriveProject(id, await readJson(req));
    return Response.json({ projectId: r.projectId, projectIds: r.projectIds, created: r.created, estimate: r.estimate, ...(r.note ? { note: r.note } : {}) }, { status: r.created ? 201 : 200 });
  } catch (err) {
    return errorResponse(err);
  }
}

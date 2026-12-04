import { errorResponse } from "@/lib/http";
import { adTree, brollMaster, deriveEstimate, masterThumb, motionChoices, type DeriveEstimate, type DeriveTarget } from "@/lib/lifecycle";
import { masterGate, type MasterGate } from "@/lib/master-gate";
import { getProjectOr404 } from "@/lib/projects";
import { listManifests } from "@/lib/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The ad this project belongs to (every project sharing its ad_id) for the lifecycle strip, plus the cost of each
 * stage it can still derive. `from` is the project a "Make it" derives from: the open project when it is a static
 * (master or variant), else the ad's master. `motion` lists the layered motion treatments Make motion offers.
 * `broll_master` is the master ad a B-roll made from here is written from (Make B-roll dialog). `gates`: the master
 * gate (render + QA) of every master node, for the Master chip ("Checking…" / "Ready" / "Needs work · N issues").
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const tree = await adTree(id);
    const current = tree.nodes.find((n) => n.id === id)!;
    const from = current.stage === "master" || current.stage === "variants" ? id : tree.root_id;
    const parent = await getProjectOr404(from);
    const all = await listManifests();
    const estimates: Partial<Record<DeriveTarget, DeriveEstimate>> = {};
    for (const to of ["animate", "broll", "ugc"] as const) estimates[to] = await deriveEstimate(parent, to, {}, all);
    const master = brollMaster(parent, all);
    const broll_master = { id: master.id, name: master.name, thumbnail: masterThumb(master) };
    const gates: Record<string, MasterGate> = {};
    for (const n of tree.nodes.filter((x) => x.stage === "master")) gates[n.id] = await masterGate(n.id).catch(() => undefined as never);
    return Response.json({ tree, from, estimates, motion: motionChoices(parent), broll_master, gates });
  } catch (err) {
    return errorResponse(err);
  }
}

import { createProject } from "@/lib/projects";
import { errorResponse, readJson } from "@/lib/http";
import { isPinned, newProject } from "@/lib/project-inputs";
import { drivingInput } from "@/lib/registry";
import { referenceThumb } from "@/lib/seeds";
import { listManifests } from "@/lib/store";
import { renderVariant, type Manifest } from "@ripple/core/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The reference a project is shown with in the picker: its driving input, else its first media reference. */
function summaryReference(m: Manifest) {
  const drive = drivingInput(m.workflow);
  const id = drive?.param ? (m.params as Record<string, unknown>)[drive.param] : undefined;
  const ref = m.brief.references.find((r) => r.id === id) ?? m.brief.references.find((r) => r.role === "comparison_reference");
  if (!ref) return undefined;
  return { id: ref.id, label: ref.description?.split(",")[0], thumb: referenceThumb(ref, m.id), sha256: ref.media?.sha256, video: /\.(mp4|mov|webm)$/i.test(ref.url) };
}

export async function GET() {
  try {
    // `variant` lets the studio group sibling projects (same ad, other treatment / format) for the variant picker
    // and the compare view without loading every manifest.
    const projects = (await listManifests()).map((m) => ({
      id: m.id,
      name: m.name,
      workflow: m.workflow,
      created_at: m.created_at,
      updated_at: m.updated_at,
      stages: m.stages,
      variant: renderVariant(m),
      renders: m.renders.filter((r) => r.status === "succeeded").length,
      pinned: isPinned(m.id),
      reference: summaryReference(m),
    }));
    return Response.json({ projects });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Two shapes: a full CreateProjectBody (brief included; e.g. a treatment sibling made from another project), or a
 * New project body `{ workflow, name?, params?, inputs }` built from the workflow's declared inputs.
 */
export async function POST(req: Request) {
  try {
    const body = (await readJson(req)) as Record<string, unknown>;
    const m = body && typeof body === "object" && !("brief" in body) ? await newProject(body) : await createProject(body);
    return Response.json(m, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

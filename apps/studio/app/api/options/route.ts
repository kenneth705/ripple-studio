import { errorResponse, readJson } from "@/lib/http";
import { addOption, loadCustomOptions } from "@/lib/options";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** User-added options per workflow and group (built-ins live in lib/registry.ts). */
export async function GET() {
  try {
    return Response.json({ custom: await loadCustomOptions() });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Add (or update) a user option: {workflow, group, label, description, profile?, preset?}. */
export async function POST(req: Request) {
  try {
    const option = await addOption(await readJson(req));
    return Response.json({ option, custom: await loadCustomOptions() }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

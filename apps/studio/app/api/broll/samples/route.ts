import { errorResponse } from "@/lib/http";
import { listSampleVideos } from "@/lib/broll-samples";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET [?exclude=<project id>]: every previous video that can give a new B-roll its structure — renders of other
 * projects (newest per project), uploaded videos and the seed reference ads — with poster, duration and project name.
 */
export async function GET(req: Request) {
  try {
    const exclude = new URL(req.url).searchParams.get("exclude") ?? undefined;
    return Response.json({ samples: await listSampleVideos({ excludeProject: exclude }) });
  } catch (err) {
    return errorResponse(err);
  }
}

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Manifest } from "@ripple/core/schema";

/**
 * History (V3 S1): GET /api/ads groups projects by ad_id (one row per ad), newest activity first, the master first
 * among its nodes, each node with its lifecycle stage and an `approved` flag read from `manifest.approval`.
 */
describe("history: GET /api/ads", () => {
  let dir: string;
  type H = typeof import("@/lib/history");
  let H: H;
  let GET: () => Promise<Response>;
  let ms: Record<string, Manifest>;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ripple-history-"));
    vi.stubEnv("RIPPLE_DATA_DIR", dir);
    vi.stubEnv("RIPPLE_BACKEND", "mock");
    vi.resetModules();
    H = await import("@/lib/history");
    ({ GET } = await import("@/app/api/ads/route"));
    const PR = await import("@/lib/projects");
    const ST = await import("@/lib/store");
    const { SEED_PROJECTS } = await import("@/lib/seeds");
    const stm = SEED_PROJECTS["static-to-motion"];
    const at = (iso: string) => ({ created_at: iso, updated_at: iso });
    const save = async (id: string, name: string, extra: Partial<Manifest> & Record<string, unknown>) => {
      const m = await PR.createProject({ ...stm, name }, { id });
      return ST.saveManifest({ ...m, ...extra } as Manifest);
    };
    ms = {
      // Ad A: a master + a variant + a motion child (approved). Its motion child is the newest activity overall.
      master: await save("ad-a-master", "Ad A", { ad_id: "ad-a-master", ...at("2026-12-01T10:00:00.000Z") }),
      variant: await save("ad-a-variant", "Ad A · bold", {
        ad_id: "ad-a-master", lineage: { parent_project_id: "ad-a-master", derived_via: "variant", created_at: "2026-12-01T11:00:00.000Z" }, ...at("2026-12-01T11:00:00.000Z"),
      }),
      motion: await save("ad-a-motion", "Ad A · motion", {
        ad_id: "ad-a-master", lineage: { parent_project_id: "ad-a-master", derived_via: "animate", created_at: "2026-12-02T09:00:00.000Z" }, ...at("2026-12-02T09:00:00.000Z"),
      }),
      // Ad B: a legacy project without ad_id (its own ad), older.
      legacy: await save("ad-b-legacy", "Ad B", at("2026-11-30T08:00:00.000Z")),
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("groups by ad_id, newest activity first, master first", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const { ads } = (await res.json()) as { ads: import("@/lib/history").AdSummary[] };
    expect(ads.map((a) => a.ad_id)).toEqual(["ad-a-master", "ad-b-legacy"]);
    const a = ads[0]!;
    expect(a.root_id).toBe("ad-a-master");
    expect(a.name).toBe("Ad A");
    expect(a.updated_at).toBe(ms.motion!.updated_at);
    expect(a.nodes.map((n) => [n.id, n.stage])).toEqual([
      ["ad-a-master", "master"],
      ["ad-a-variant", "variants"],
      ["ad-a-motion", "motion"],
    ]);
    expect(ads[1]!.nodes.map((n) => n.stage)).toEqual(["master"]);
  });

  it("marks approved nodes from manifest.approval (absent = not approved)", () => {
    // In memory: the schema field lands with S2 (saveManifest would strip it until then).
    const approved = { ...ms.motion!, approval: { status: "approved", at: "2026-12-02T09:30:00.000Z", render_ids: [] } } as Manifest;
    const ads = H.groupAds([ms.master!, ms.variant!, approved, ms.legacy!]);
    const nodes = ads.flatMap((a) => a.nodes);
    expect(nodes.find((n) => n.id === "ad-a-motion")?.approved).toBe(true);
    expect(nodes.find((n) => n.id === "ad-a-master")?.approved).toBe(false);
    expect(H.isApproved({ ...ms.master!, approval: { status: "approved" } } as Manifest)).toBe(true);
  });

  it("a member that isn't the ad's own id still files under the master; pins are flagged", () => {
    const ads = H.groupAds(Object.values(ms), (id) => id === "ad-b-legacy");
    expect(ads.find((a) => a.ad_id === "ad-b-legacy")?.nodes[0]?.pinned).toBe(true);
    expect(ads.find((a) => a.ad_id === "ad-a-master")?.nodes.every((n) => !n.pinned)).toBe(true);
  });
});

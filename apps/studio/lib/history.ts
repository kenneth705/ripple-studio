/**
 * History: every ad (projects sharing an ad_id) as one row, newest activity first, for the left panel's History view.
 * A row carries the master's still and its lifecycle nodes (master → variants → motion → B-roll → UGC) so the
 * studio can reopen any stage of an earlier ad and continue it from the strip.
 */
import { isVideoAd } from "./video-ad-kind";
import type { Manifest } from "@ripple/core/schema";
import { adIdOf, toNode, type AdNode } from "./lifecycle";
import { isPinned } from "./project-inputs";
import { listManifests } from "./store";

export interface HistoryNode extends Omit<AdNode, "approved"> {
  /** Approved at its stage (S2 fills `manifest.approval`; false until then). */
  approved: boolean;
  updated_at: string;
  /** Demo pin: can't be archived. */
  pinned: boolean;
}

export interface AdSummary {
  ad_id: string;
  root_id: string;
  /** The master's name. */
  name: string;
  /** The master's still (else the first node with one). */
  thumbnail?: string;
  created_at: string;
  /** Newest activity across the ad's projects. */
  updated_at: string;
  /** Oldest first; the master is always stage "master". */
  nodes: HistoryNode[];
}

/** Approval written by the Approve step (S2): `manifest.approval.status === "approved"`. Tolerates its absence. */
export function isApproved(m: Manifest): boolean {
  return (m as Manifest & { approval?: { status?: string } | null }).approval?.status === "approved";
}

/** Pure grouping (tested). Root = the project whose id IS the ad_id, else the oldest without lineage, else the oldest. */
export function groupAds(manifests: Manifest[], pinned: (id: string) => boolean = () => false): AdSummary[] {
  const byAd = new Map<string, Manifest[]>();
  for (const m of manifests) {
    const k = adIdOf(m);
    byAd.set(k, [...(byAd.get(k) ?? []), m]);
  }
  const ads: AdSummary[] = [];
  for (const [adId, list] of byAd) {
    const members = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const root = members.find((m) => m.id === adId) ?? members.find((m) => !m.lineage) ?? members[0]!;
    const nodes: HistoryNode[] = members.map((m) => {
      const n = toNode(m);
      // The root is the master, except an uploaded motion ad, which is its own Motion.
      const stage = m.id === root.id ? (isVideoAd(root) ? ("motion" as const) : ("master" as const)) : n.stage === "master" ? ("variants" as const) : n.stage;
      return { ...n, stage, approved: isApproved(m), updated_at: m.updated_at, pinned: pinned(m.id) };
    });
    const rootNode = nodes.find((n) => n.id === root.id)!;
    ads.push({
      ad_id: adId,
      root_id: root.id,
      name: root.name,
      thumbnail: rootNode.thumbnail ?? nodes.find((n) => n.thumbnail)?.thumbnail,
      created_at: root.created_at,
      updated_at: members.reduce((t, m) => (m.updated_at > t ? m.updated_at : t), root.updated_at),
      nodes,
    });
  }
  return ads.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at));
}

export async function listAds(): Promise<AdSummary[]> {
  return groupAds(await listManifests(), isPinned);
}

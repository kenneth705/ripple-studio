/**
 * Localized B-roll: what a project is cut from (browser-safe, pure; tested).
 *
 * - "reference": the project follows an uploaded / picked reference video (`params.reference_id`): its own shots are
 *   re-imagined for each market.
 * - "plan": a grounded B-roll (lifecycle "Make B-roll") with no video: the cut is written from the source ad itself.
 *   With a picked sample video (`structure_mode: "sample"`) it is "reference" mode whose footage is all generated.
 * - "sample": the built-in sample cut (a fixed five-scene Rippling ad). Editing copy, brand or market there only
 *   re-skins the sample; a video attached for comparison is never used. A sample project that carries someone's own
 *   video, or a non-Rippling brand, cannot run: it would put their words over the sample footage. The studio offers
 *   one click to build a new project from the video instead.
 */
import type { Manifest, ReferenceInput } from "@ripple/core/schema";
import { isRipplingBrand } from "@ripple/core/brand";

type M = Pick<Manifest, "workflow" | "params" | "brief" | "brand">;

const VIDEO_RE = /\.(mp4|mov|m4v|webm)$/i;
const isVideo = (r: ReferenceInput) => VIDEO_RE.test(r.url) || !!r.media?.content_type?.startsWith("video/");

/** The user's own uploaded video on a project (any role), if there is one. */
export function uploadedVideo(m: Pick<Manifest, "brief">): ReferenceInput | undefined {
  return m.brief.references.find((r) => r.url.startsWith("inputs/") && isVideo(r));
}

export type BrollCut =
  | { mode: "reference"; reference: ReferenceInput | undefined; /** Structure only (a previous video picked as sample). */ structureOnly?: boolean }
  | { mode: "plan" }
  | {
      mode: "sample";
      /** The user's video that sits on this project for comparison only. */
      upload?: ReferenceInput;
      /** Why this project must not run as it is (undefined = it may: the untouched Rippling sample). */
      blocked?: { type: "needs_reference_project"; message: string };
    };

export function brollCut(m: M): BrollCut | null {
  if (m.workflow !== "localized-broll") return null;
  const p = m.params as { reference_id?: string; structure_mode?: string; ad_understanding?: unknown; source_master?: unknown };
  const id = p.reference_id;
  // Written from the source ad (or its lineage's master): never the built-in sample cut.
  if ((p.structure_mode === "plan" || p.source_master) && p.ad_understanding && !id) return { mode: "plan" };
  if (id) return { mode: "reference", reference: m.brief.references.find((r) => r.id === id), ...(p.structure_mode === "sample" ? { structureOnly: true } : {}) };
  const upload = uploadedVideo(m);
  const name = upload?.media?.original_name ?? upload?.description ?? "your video";
  const blocked = upload
    ? {
        type: "needs_reference_project" as const,
        message: `This project is the built-in sample ad. “${name}” is only attached for comparison here, so a run would put your copy over the sample footage. Make a new project from your video instead (one click on the Setup tab).`,
      }
    : !isRipplingBrand(m.brand)
      ? {
          type: "needs_reference_project" as const,
          message: "This project is the built-in sample ad (Rippling footage and product screens). For another brand, start a new project from your own video (+ New).",
        }
      : undefined;
  return { mode: "sample", upload, blocked };
}

type AnalysisShot = { source?: string; duration_s?: number };
const shotsOf = (m: Pick<Manifest, "analysis">) => ((m.analysis as { mode?: string; shots?: AnalysisShot[] } | undefined)?.mode === "structure" ? ((m.analysis as { shots?: AnalysisShot[] }).shots ?? []) : null);

export interface CutSummary {
  reshot: number;
  kept: number;
  cards: number;
  reshot_s: number;
  kept_s: number;
}

/** How a reference-driven cut is built (null before the first analyze). */
export function cutSummary(m: Pick<Manifest, "analysis">): CutSummary | null {
  const shots = shotsOf(m);
  if (!shots) return null;
  const of = (s: string) => shots.filter((x) => x.source === s);
  const secs = (xs: AnalysisShot[]) => Math.round(xs.reduce((t, x) => t + (x.duration_s ?? 0), 0));
  return { reshot: of("generate").length, kept: of("reference").length, cards: of("card").length, reshot_s: secs(of("generate")), kept_s: secs(of("reference")) };
}

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/** One line under the Market picker: what this project does per market. */
export function cutLine(m: M & Pick<Manifest, "analysis">, marketLabel: string): string {
  const cut = brollCut(m);
  if (!cut) return "";
  if (cut.mode === "sample") return "Sample ad: only its three city shots and the on-screen place names change per market.";
  const s = cutSummary(m);
  if (cut.mode === "plan")
    return s ? `${marketLabel}: a ${n(s.reshot + s.cards, "shot")} cut written from the source ad; ${n(s.reshot, "shot")} (${s.reshot_s} s) generated for ${marketLabel}.` : `The first run writes the B-roll from the source ad (shots, on-screen lines, end card) and generates every shot for ${marketLabel}.`;
  if (cut.structureOnly)
    return s ? `${marketLabel}: the sample video's ${n(s.reshot + s.cards, "shot")} and timing, every shot generated for this ad (${s.reshot_s} s of new footage).` : `The first run reads the sample video's shots and timing, then fills every shot with this ad's world for ${marketLabel}.`;
  if (!s) return `The first run reads your video shot by shot, then re-imagines every shot that shows a place or people for ${marketLabel}; product and screen shots stay yours.`;
  if (!s.reshot) return `Nothing in your video shows a place or people, so only titles and music change for ${marketLabel}.`;
  return `${marketLabel}: ${n(s.reshot, "shot")} (${s.reshot_s} s) re-imagined from your footage, ${n(s.kept, "shot")} (${s.kept_s} s) kept from your video${s.cards ? `, ${n(s.cards, "title card")} rewritten` : ""}.`;
}

/** Confirmation text before a market switch on a reference-driven project (usd = regeneration at original prices). */
export function marketSwitchText(m: M & Pick<Manifest, "analysis">, fromLabel: string, toLabel: string, usd: string | null): string {
  const s = cutSummary(m);
  const cost = usd ? ` It costs about ${usd} on the next run (anything already made for ${toLabel} comes from the cache for free).` : "";
  if (!s) return `Switch to ${toLabel}? The next run re-imagines your video's location shots for ${toLabel}.${cost}`;
  return [
    `Switch this ad from ${fromLabel} to ${toLabel}?`,
    "",
    `• ${n(s.reshot, "shot")} (${s.reshot_s} s) re-imagined for ${toLabel}: your subject and framing, a ${toLabel} setting.`,
    `• ${n(s.kept, "shot")} (${s.kept_s} s) of your own product footage stay exactly as they are.`,
    `• Titles and music are rewritten for ${toLabel}.`,
    "",
    `The ${fromLabel} renders stay in Render history.${cost}`,
  ].join("\n");
}

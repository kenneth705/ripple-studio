/**
 * V4 design-quality checks for a competitor recreate (server).
 *
 * - Trace check: is our master a trace of the reference? Deterministic part: `textLayoutOverlap` of the text layers
 *   (where the words sit) against the reference's layers as they were read off the ad. Vision part: the reference and
 *   our 4:5 still side by side, judged for the same arrangement / structure / palette roles / graphic devices. Either
 *   one blocking → the caller redesigns once with a different archetype (and family).
 * - impeccable detect (pbakaus/impeccable, Apache-2.0): its deterministic AI-design-pattern rules on the compiled 4:5
 *   HTML, advisory only, when the npm package is available offline (`npx --offline`). `RIPPLE_IMPECCABLE=off`
 *   disables it. Findings about the brand's own font being "overused" are dropped (the brand chose it).
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { compileDesign, resolveSize, textLayoutOverlap, type CampaignDesign } from "@ripple/design";
import { extractFirstJson } from "./reference-plan";

/** Text-layout overlap above which the deterministic check calls it a trace. */
export const TRACE_OVERLAP = 0.6;
/** Vision similarity (0-10) at or above which the judge calls it a trace. */
export const TRACE_SIMILARITY = 7;

export function layoutOverlap(reference: Pick<CampaignDesign, "layers">, ours: CampaignDesign): number {
  return Math.round(textLayoutOverlap(reference.layers, resolveSize(ours, "4:5").layers) * 1000) / 1000;
}

export const TRACE_SYSTEM = `You are a strict creative director judging whether a new ad copies a competitor's ad. Reply with one JSON object only.`;

export function tracePrompt(o: { brandName: string }): string {
  return [
    `Image 1 is a competitor's ad. Image 2 is the new ad for "${o.brandName}" that was made from it.`,
    `The new ad must keep the competitor's reason to click but be its OWN design. Judge only the design, not the message:`,
    `- the same arrangement of elements (headline, picture, offer, button, logo in the same places)?`,
    `- the same structure or layout family (e.g. both a big headline over a graphic, both split screens)?`,
    `- the same palette roles in the same places (e.g. dark ground with one loud accent on the offer)?`,
    `- the same graphic device (their illustration, badges, pills, shapes) redrawn?`,
    `Return {"similarity": 0-10 (0 = unrelated designs, 10 = the same ad recoloured; 7+ = a viewer would see a copy), "trace": true|false, "same": ["what is copied"], "notes": "one sentence"}`,
  ].join("\n");
}

export const TraceReply = z.object({
  similarity: z.coerce.number().min(0).max(10).catch(0),
  trace: z.boolean().catch(false),
  same: z.array(z.string().trim().max(200)).max(10).catch([]),
  notes: z.string().trim().max(400).catch(""),
});
export type TraceReply = z.infer<typeof TraceReply>;

export function parseTrace(text: string): TraceReply & { blocking: boolean } {
  const r = TraceReply.parse(extractFirstJson(text));
  return { ...r, blocking: r.trace || r.similarity >= TRACE_SIMILARITY };
}

// ---------------------------------------------------------------------------------------------------------------
// impeccable detect (advisory)
// ---------------------------------------------------------------------------------------------------------------

export const IMPECCABLE_PKG = "impeccable@4.13.1";

export interface AdvisoryFinding {
  rule: string;
  name: string;
  severity: string;
  note: string;
}
export type AdvisoryRunner = (htmlFile: string) => Promise<AdvisoryFinding[] | null>;

/** `npx --offline impeccable detect --json <file>`: null when the tool isn't available (or times out). */
export const runImpeccable: AdvisoryRunner = (htmlFile) =>
  new Promise((resolve) => {
    if (process.env.RIPPLE_IMPECCABLE === "off") return resolve(null);
    execFile("npx", ["--offline", "--yes", IMPECCABLE_PKG, "detect", "--json", "--no-config", htmlFile], { timeout: 60_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      // detect exits 2 when it finds something: only a missing / broken tool is a failure.
      const out = String(stdout ?? "").trim();
      if (!out.startsWith("[")) return resolve(err ? null : []);
      try {
        const rows = JSON.parse(out) as { antipattern?: string; name?: string; severity?: string; snippet?: string; description?: string }[];
        resolve(rows.map((r) => ({ rule: r.antipattern ?? "?", name: r.name ?? r.antipattern ?? "?", severity: r.severity ?? "warning", note: (r.snippet ?? r.description ?? "").slice(0, 300) })));
      } catch {
        resolve(null);
      }
    });
  });

/** Drop findings that only restate a brand decision (its own font). */
export function filterAdvisory(findings: AdvisoryFinding[], brandFonts: string[]): AdvisoryFinding[] {
  const own = brandFonts.map((f) => f.toLowerCase());
  return findings.filter((f) => !(f.rule === "overused-font" && own.some((x) => f.note.toLowerCase().includes(x))));
}

/** Compile the 4:5 master to a standalone HTML file (fonts / media by relative path) for the detector. */
export async function writeMasterHtml(design: CampaignDesign, dir: string, assetPath: (id: string) => string | undefined): Promise<string> {
  const d = resolveSize(design, "4:5");
  const url = (id: string) => assetPath(id) ?? "";
  const html = compileDesign(d, { target: "preview", mode: "static", mediaUrl: url, fontUrl: url, runtimeJs: "", gsapJs: "", bridgeJs: "" });
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "master-4x5.html");
  await fs.writeFile(file, html);
  return file;
}

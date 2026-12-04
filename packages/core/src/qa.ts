/**
 * Render QA (pure, browser-safe): the result the `review` stage stores on each RenderRecord, the vision rubric, and
 * tolerant parsing/validation of the vision model's JSON reply.
 */
import { z } from "zod";

// The zod types live in schema.ts (it must stay importable on its own, e.g. by build.mjs); re-exported here.
export { QaIssue, QaIssueKind, QaSeverity, RenderQa } from "./schema";
import { QaIssue, type QaIssueKind, type QaSeverity, type RenderQa } from "./schema";
import { minContrast } from "./legibility";

/**
 * A planned text colour against the backing it sits on (panel / scrim fill over the plate, brand ground, CTA button):
 * checked without decoding a frame, so a text colour that can never read there (brand orange on a white panel) is
 * caught even when the rendered-frame check cannot isolate the ink.
 */
export interface QaInkCheck {
  element: string;
  /** Ink as planned (#rrggbb). */
  color: string;
  /** Backing colours it sits on (#rrggbb); the worst one counts. */
  backings: string[];
  /** Large display type: 3:1, else 4.5:1. */
  large?: boolean;
  /** What the backing is, for the note ("panel 0.86", "brand ground"). */
  backing?: string;
  t: number;
  t_end?: number;
}

/** Colour-vs-backing issues: below 3:1 (large) / 4.5:1 (body) = medium, below 80 % of that = high. */
export function inkIssues(checks: QaInkCheck[]): QaIssue[] {
  const out: QaIssue[] = [];
  for (const c of checks) {
    if (!c.backings.length) continue;
    const target = c.large ? 3 : 4.5;
    const r = minContrast(c.color, c.backings);
    if (r >= target) continue;
    out.push({
      t: Math.round(c.t * 100) / 100, ...(c.t_end !== undefined ? { t_end: Math.round(c.t_end * 100) / 100 } : {}),
      element: c.element, kind: "legibility", severity: r < target * 0.8 ? "high" : "medium", source: "contrast",
      note: `text colour ${c.color} on its ${c.backing ?? "backing"}: ${r.toFixed(2)}:1 (target ${target}:1)`,
    });
  }
  return out;
}

/** What the model is asked to return (the parser is tolerant of extra keys / fences / aliases). */
export const VisionQaReply = z.object({
  summary: z.string().optional(),
  issues: z.array(z.unknown()).default([]),
});

const KIND_ALIASES: Record<string, QaIssueKind> = {
  legibility: "legibility", contrast: "legibility", readability: "legibility", illegible: "legibility", text: "legibility",
  overlap: "overlap", occlusion: "overlap", collision: "overlap",
  clipped: "clipped", clipping: "clipped", cropped: "clipped", cutoff: "clipped", "cut-off": "clipped", truncated: "clipped",
  logo: "logo", cutout: "cutout", matte: "cutout", edges: "cutout", artifact: "artifact", artifacts: "artifact", glitch: "artifact",
  missing: "missing", absent: "missing", "missing cta": "missing",
  copy: "copy", consistency: "copy", inconsistency: "copy", mismatch: "copy", contradiction: "copy", contradicts: "copy",
  fit: "fit", crammed: "fit", cramped: "fit", overflow: "fit", overflowing: "fit", "text fit": "fit",
};

/** Elements a viewer must read or see whole: text, the CTA, the logo, a badge / button that carries copy. */
const MUST_READ = /headline|subhead|sub-head|body|caption|cta|button|call to action|text|copy|offer|badge|logo|fine print|title|tagline|line|price|claim/i;

/**
 * Severity policy (applied to every source): clipped / overlapping / crammed text, logo or CTA is high (the viewer
 * cannot read or see it whole), and so are a missing CTA and copy that contradicts itself or the product. Everything
 * else keeps the severity it was given.
 */
export function policySeverity(i: Pick<QaIssue, "kind" | "element" | "severity">): QaSeverity {
  if (i.severity === "high") return "high";
  if ((i.kind === "clipped" || i.kind === "overlap" || i.kind === "fit") && MUST_READ.test(i.element)) return "high";
  if (i.kind === "missing" && /cta|button|call to action|logo/i.test(i.element)) return "high";
  if (i.kind === "copy") return "high"; // copy that contradicts itself or the product must not ship
  return i.severity;
}

/** High-severity issues: what blocks approval when they survive the automatic fix. */
export function blockingIssues(qa: Pick<RenderQa, "issues"> | undefined): QaIssue[] {
  return qa?.issues.filter((i) => i.severity === "high") ?? [];
}

/** The render needs work before it can be approved (high issues left after the single auto-fix attempt). */
export function isQaBlocking(qa: Pick<RenderQa, "issues" | "blocking" | "status"> | undefined): boolean {
  return !!qa && qa.status === "issues" && (qa.blocking ?? blockingIssues(qa).length > 0);
}

/** Strip ```json fences / prose around the first JSON object. */
export function extractJsonObject(text: string): unknown {
  const t = text.replace(/```(?:json)?/gi, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in the reply");
  return JSON.parse(t.slice(start, end + 1));
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const m = /(\d+(?:\.\d+)?)/.exec(v);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/**
 * Parse the vision model's reply into validated issues. Unknown kinds become "other", unknown severities "medium",
 * timestamps are clamped to [0, duration] and snapped to the nearest sampled frame when `frames` is given; issues
 * without an element are dropped. Throws only when the reply holds no JSON object at all.
 */
export function parseVisionQa(text: string, o: { duration?: number; frames?: number[] } = {}): { summary?: string; issues: QaIssue[] } {
  const raw = VisionQaReply.parse(extractJsonObject(text));
  const issues: QaIssue[] = [];
  for (const it of raw.issues) {
    if (!it || typeof it !== "object") continue;
    const r = it as Record<string, unknown>;
    const element = String(r.element ?? r.target ?? r.what ?? "").trim();
    if (!element) continue;
    let t = num(r.t ?? r.time ?? r.timestamp ?? r.t_start ?? r.start) ?? 0;
    let tEnd = num(r.t_end ?? r.end);
    if (o.duration !== undefined) {
      t = Math.min(Math.max(0, t), o.duration);
      if (tEnd !== undefined) tEnd = Math.min(Math.max(t, tEnd), o.duration);
    }
    if (o.frames?.length) t = o.frames.reduce((best, f) => (Math.abs(f - t) < Math.abs(best - t) ? f : best), o.frames[0]!);
    const kindRaw = String(r.kind ?? r.type ?? r.category ?? "other").toLowerCase().trim();
    const sevRaw = String(r.severity ?? r.level ?? "medium").toLowerCase().trim();
    const sev: QaSeverity = sevRaw.startsWith("hi") || sevRaw === "critical" || sevRaw === "major" ? "high" : sevRaw.startsWith("lo") || sevRaw === "minor" ? "low" : "medium";
    const kind = KIND_ALIASES[kindRaw] ?? "other";
    issues.push(
      QaIssue.parse({
        t: Math.round(t * 100) / 100,
        t_end: tEnd !== undefined ? Math.round(tEnd * 100) / 100 : undefined,
        element: element.slice(0, 80),
        kind,
        severity: policySeverity({ kind, element, severity: sev }),
        note: String(r.note ?? r.description ?? r.detail ?? "").slice(0, 400),
        source: "vision",
      }),
    );
  }
  return { summary: typeof raw.summary === "string" ? raw.summary.slice(0, 600) : undefined, issues };
}

/** High-severity legibility problems (text or logo the viewer cannot read/see): what triggers the automatic fix. */
export function needsLegibilityFix(qa: Pick<RenderQa, "issues"> | undefined): boolean {
  return !!qa?.issues.some((i) => i.severity === "high" && (i.kind === "legibility" || i.kind === "logo"));
}

/** Badge text for the studio: "QA pass" / "QA: 3 issues" (low-severity notes do not count against a pass). */
export function qaBadge(qa: RenderQa | undefined): { label: string; tone: "pass" | "warn" | "fail" | "muted" } | undefined {
  if (!qa) return undefined;
  if (qa.status === "skipped") return { label: "QA skipped", tone: "muted" };
  if (qa.status === "failed") return { label: "QA failed to run", tone: "muted" };
  const counted = qa.issues.filter((i) => i.severity !== "low");
  if (!counted.length) return { label: "QA pass", tone: "pass" };
  const high = counted.some((i) => i.severity === "high");
  return { label: `QA: ${counted.length} issue${counted.length > 1 ? "s" : ""}${qa.blocking ? " · needs work" : ""}`, tone: high ? "fail" : "warn" };
}

/** Sample times: every `step` s over [0, duration) plus each beat, deduped within 0.12 s, sorted. */
export function qaSampleTimes(duration: number, beats: number[] = [], step = 0.5): number[] {
  const end = Math.max(0, duration - 0.05);
  const ts = [...beats.filter((b) => b >= 0 && b <= end)];
  for (let t = 0.25; t <= end; t += step) ts.push(Math.round(t * 100) / 100);
  ts.push(end);
  ts.sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of ts) if (!out.length || t - out[out.length - 1]! > 0.12) out.push(Math.round(t * 100) / 100);
  return out;
}

export const QA_SYSTEM = "You are a strict creative QA reviewer for video ads. You return only valid JSON, no prose, no markdown.";

/** The vision rubric. `context` names what text should be on screen (so the model can tell missing from unreadable). */
export function qaPrompt(o: { frames: number[]; sheets: number; cols: number; aspect: string; context?: string }): string {
  return `You are checking a rendered ${o.aspect} video ad by watching sampled frames.
The attached image${o.sheets > 1 ? "s are contact sheets" : " is a contact sheet"}: frames in reading order (left to right, top to bottom, ${o.cols} per row${o.sheets > 1 ? ", continuing on the next sheet" : ""}).
Frame timestamps in seconds, in that order: ${o.frames.map((t) => t.toFixed(2)).join(", ")}.
${o.context ? `Text and logo that should appear: ${o.context}\n` : ""}
Judge every frame like a viewer on a phone. Report a problem when:
- legibility: any word of on-screen text (headline, subhead, body, captions, CTA, fine print) cannot be read comfortably because of low contrast with what is behind it, a busy background, or size. Text that is mid-animation (fading/blurring in for a fraction of a second) is NOT a problem; text that has settled and is still hard to read IS.
- overlap: text, a badge or the CTA sits on top of the product / hero subject / presenter's face, or collides with the logo or other text.
- clipped: text, the logo, a badge or the product is cut off by the frame edge or another element (also a shape such as a round badge that runs off the frame).
- fit: text crammed into a shape: a long sentence squeezed into a small badge / circle / pill / button, letters touching or spilling past the shape's edge, type shrunk to fit. A badge should hold a few words, not a paragraph.
- missing: an element from the list above that never appears; in particular the CTA button (with its text) must be visible on the end card when a CTA is listed.
- copy: the copy contradicts itself or the product: e.g. the headline promises a different product, prize or offer than the badge / body / end line, or names a product that is not the one shown or listed. Check every listed line against the others and against the product.
- logo: the brand logo is missing where expected, invisible against the background, or distorted.
- cutout: the product cutout has a halo, hard fringe, missing parts or leftover background.
- artifact: rendering glitches, duplicated elements, stray text fragments, blank frames.
Severity: high = a viewer cannot read/see it, or it must not ship (clipped / crammed / overlapping text, missing CTA, contradicting copy); medium = readable with effort or clearly unpolished; low = minor nit.
Use the timestamp of the first frame where the problem shows; add t_end when it persists.
Return ONE JSON object: {"summary": "<one sentence verdict>", "issues": [{"t": <seconds>, "t_end": <seconds or omit>, "element": "<headline|subhead|body|caption|cta|fine print|logo|product|...>", "kind": "legibility|overlap|clipped|fit|missing|copy|logo|cutout|artifact|other", "severity": "high|medium|low", "note": "<what you see, short>"}]}
Return {"summary": "...", "issues": []} when every frame is clean. Do not invent problems.`;
}

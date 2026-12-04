import type { ApprovedCopy, Claim, Manifest } from "@ripple/core/schema";

/** Text fields edited in the left panel and saved together (immediate controls PATCH directly). */
export interface Draft {
  product: string;
  audience: string;
  goal: string;
  approved_copy: ApprovedCopy;
  claims: Claim[];
  tone: string;
  presenter: string;
  script: string;
  localized_headline: string;
}

export function fromManifest(m: Manifest): Draft {
  const p = m.params as Record<string, unknown>;
  const lc = (p.localized_copy ?? {}) as Record<string, string>;
  return {
    product: m.brief.product,
    audience: m.brief.audience,
    goal: m.brief.goal,
    approved_copy: { ...m.brief.approved_copy },
    claims: m.brief.claims.map((c) => ({ ...c })),
    tone: m.brand.tone,
    presenter: String(p.presenter ?? ""),
    script: String(p.script ?? ""),
    localized_headline: lc.headline ?? "",
  };
}

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function isDirty(d: Draft | null, m: Manifest | null): boolean {
  return !!d && !!m && !eq(d, fromManifest(m));
}

/** Minimal PATCH body: only sections that actually changed, so invalidation stays narrow. */
export function toPatch(d: Draft, m: Manifest): Record<string, unknown> {
  const base = fromManifest(m);
  const body: Record<string, unknown> = {};
  const brief: Record<string, unknown> = {};
  for (const k of ["product", "audience", "goal"] as const) if (d[k] !== base[k]) brief[k] = d[k];
  if (!eq(d.approved_copy, base.approved_copy)) {
    const ac: Record<string, unknown> = { ...d.approved_copy };
    for (const k of Object.keys(ac)) if (ac[k] === "") delete ac[k];
    brief.approved_copy = ac;
  }
  if (!eq(d.claims, base.claims)) brief.claims = d.claims;
  if (Object.keys(brief).length) body.brief = brief;
  if (d.tone !== base.tone) body.brand = { tone: d.tone };
  const params: Record<string, unknown> = {};
  if (m.workflow === "ugc") {
    if (d.presenter !== base.presenter) params.presenter = d.presenter;
    if (d.script !== base.script) params.script = d.script.trim() ? d.script : "";
  }
  if (m.workflow === "localized-broll" && d.localized_headline !== base.localized_headline) {
    const lc = { ...((m.params as Record<string, unknown>).localized_copy as Record<string, string> | undefined) };
    if (d.localized_headline.trim()) lc.headline = d.localized_headline;
    else delete lc.headline;
    params.localized_copy = lc;
  }
  if (Object.keys(params).length) body.params = params;
  return body;
}

/** Value of an approved-copy path ("headline", "extra.end_line"). */
export function copyValue(copy: ApprovedCopy, field: string): string {
  let cur: unknown = copy;
  for (const k of field.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined;
  return typeof cur === "string" ? cur : "";
}

/** Required copy fields that are still empty in the draft. */
export function missingCopy<F extends { field: string }>(copy: ApprovedCopy, required: F[]): F[] {
  return required.filter((f) => !copyValue(copy, f.field).trim());
}

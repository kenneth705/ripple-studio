/**
 * Browser-safe variant helpers: which param distinguishes variants per workflow, how a render / project is labelled,
 * and how sibling projects (same ad, other treatment / format) are found for the picker and the compare view.
 */
import type { Manifest, RenderRecord, RenderVariant, Workflow } from "@ripple/core/schema";
import demoConfig from "../demo.config.json";
import { optionsFor, workflowDef, type OptionDef } from "./registry";
import { STATIC_REFERENCES } from "./seeds";

/**
 * The param that distinguishes variants in a workflow (its first registry option group), for the compare view and
 * render labels. Options include user-added ones (lib/registry.ts client cache).
 */
export function compareFor(workflow: Workflow): { key: string; noun: string; options: OptionDef[] } {
  const g = workflowDef(workflow).groups[0];
  return { key: g.key, noun: g.plural, options: optionsFor(workflow, g.key) };
}

/** Project summary as returned by GET /api/projects. */
export type ProjectSummary = Pick<Manifest, "id" | "name" | "workflow" | "updated_at" | "stages"> & {
  created_at?: string;
  variant?: RenderVariant;
  renders?: number;
  /** Demo pin (demo.config.json): opened by default, can't be archived. */
  pinned?: boolean;
  /** Driving / comparison reference: browser thumb + label (uploads carry their sha256). */
  reference?: { id: string; label?: string; thumb: string; sha256?: string; video?: boolean };
};

const param = (m: Pick<Manifest, "params">, k: string) => {
  const v = (m.params as Record<string, unknown>)[k];
  return typeof v === "string" ? v : undefined;
};

/** Variant value of a render: recorded `variant` first, else (old records) the project's current param. */
export function renderVariantValue(m: Manifest, r: RenderRecord): string | undefined {
  const key = compareFor(m.workflow).key;
  return (r.variant as Record<string, string | undefined> | undefined)?.[key] ?? param(m, key);
}

export function variantValueLabel(workflow: Workflow, value: string | undefined): string | undefined {
  if (!value) return undefined;
  return compareFor(workflow).options.find((o) => o.id === value)?.label ?? value;
}

export function variantLabel(m: Manifest, r: RenderRecord): string | undefined {
  return variantValueLabel(m.workflow, renderVariantValue(m, r));
}

/** "a · b" without leading / trailing separators when a part is missing. */
export const joinDot = (...parts: (string | undefined | null | false)[]) => parts.filter(Boolean).join(" · ");

export const referenceLabel = (id: string | undefined) => STATIC_REFERENCES.find((r) => r.id === id)?.description.split(/[,(]/)[0].trim() ?? id;

/** Picker label for a project, from its variant. */
export function projectLabel(p: ProjectSummary): string {
  const v = p.variant ?? {};
  if (p.workflow === "static-to-motion" && v.source_reference_id) return joinDot(referenceLabel(v.source_reference_id), variantValueLabel(p.workflow, v.treatment));
  if (p.workflow === "ugc" && v.format) return variantValueLabel(p.workflow, v.format) ?? p.name;
  return p.name;
}

/** Sibling group: STM projects of the same source ad; every other workflow groups by workflow. */
export function sameGroup(a: ProjectSummary | Manifest, b: ProjectSummary | Manifest): boolean {
  if (a.workflow !== b.workflow) return false;
  if (a.workflow !== "static-to-motion") return true;
  const ref = (x: ProjectSummary | Manifest) => ("params" in x ? param(x, "source_reference_id") : x.variant?.source_reference_id);
  return ref(a) === ref(b);
}

/** Project whose variant matches `want` (e.g. {source_reference_id, treatment}); newest first. */
export function findVariantProject(projects: ProjectSummary[], workflow: Workflow, want: Partial<RenderVariant>): ProjectSummary | undefined {
  return projects
    .filter((p) => p.workflow === workflow && Object.entries(want).every(([k, v]) => (p.variant as Record<string, unknown> | undefined)?.[k] === v))
    .sort((a, b) => (b.renders ?? 0) - (a.renders ?? 0) || b.updated_at.localeCompare(a.updated_at))[0];
}

/**
 * The project in `m`'s sibling group (same source static for Static → Motion) whose `key` param is `value`:
 * the one with renders first, then the newest. Used by project-mode option groups.
 */
export function siblingFor(projects: ProjectSummary[], m: Manifest, key: string, value: string): ProjectSummary | undefined {
  return projects
    .filter((p) => sameGroup(p, m) && (p.variant as Record<string, unknown> | undefined)?.[key] === value)
    .sort((a, b) => (b.renders ?? 0) - (a.renders ?? 0) || b.updated_at.localeCompare(a.updated_at))[0];
}

export const DEMO_DEFAULTS = demoConfig.default_projects as Partial<Record<Workflow, string>>;
export const REFERENCE_VIDEOS = demoConfig.reference_videos as Partial<Record<Workflow, { url: string; ratio: number; sub?: string }>>;

/**
 * Required copy per project, read from the project's template.json (required string variables sourced from
 * brief.approved_copy). The Copy tab marks these fields; a run with any of them empty is refused before the pipeline
 * starts (422 missing_copy) instead of failing in compose.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { TemplateSpec, listLabels, missingRequiredCopy, requiredCopyFields, type Manifest, type RequiredCopyField } from "@ripple/core/schema";
import { ApiError } from "./http";
import { REPO_ROOT } from "./paths";

export async function templateSpecFor(m: Pick<Manifest, "composition">): Promise<TemplateSpec | null> {
  const name = m.composition.template;
  if (!/^[a-z0-9-]+$/.test(name)) return null;
  try {
    const raw = await fs.readFile(path.join(REPO_ROOT, "packages/compositions/templates", name, "template.json"), "utf8");
    return TemplateSpec.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function copyRequirements(m: Pick<Manifest, "composition">): Promise<RequiredCopyField[]> {
  const spec = await templateSpecFor(m);
  return spec ? requiredCopyFields(spec) : [];
}

export function missingCopyMessage(missing: RequiredCopyField[]): string {
  const labels = missing.map((f) => f.label);
  return `Add ${labels.length > 1 ? "the" : "a"} ${listLabels(labels)} before running: the video can't be built without ${labels.length > 1 ? "them" : "it"}.`;
}

/** Throws 422 missing_copy (with the fields) when required copy is empty. */
export async function assertRequiredCopy(m: Manifest): Promise<void> {
  const spec = await templateSpecFor(m);
  if (!spec) return;
  const missing = missingRequiredCopy(m.brief.approved_copy, spec);
  if (missing.length) throw new ApiError(422, "missing_copy", missingCopyMessage(missing), { fields: missing });
}

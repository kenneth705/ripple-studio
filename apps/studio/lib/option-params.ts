/**
 * Pure param resolution for registry option groups (used by every create / PATCH via lib/projects.ts).
 */
import type { Workflow } from "@ripple/core/schema";
import { ApiError } from "./http";
import { mergeOptions, workflowDef, type CustomOptions, type OptionGroup } from "./registry";

const extraKeys = (g: OptionGroup) => [`${g.key}_profile`, `${g.key}_note`, `${g.key}_preset`];

/**
 * Params as stored: each option-group value must be a known option; custom options bring `<key>_profile` and
 * `<key>_note` (profile groups) or `<key>_preset` (preset groups); built-ins drop those keys.
 */
export function resolveOptionParams(workflow: Workflow, params: Record<string, unknown>, custom: CustomOptions): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  for (const g of workflowDef(workflow).groups) {
    const id = out[g.key];
    if (id === undefined) continue;
    const opt = mergeOptions(g, custom[workflow]?.[g.key]).find((o) => o.id === id);
    if (!opt) throw new ApiError(400, "unknown_option", `Unknown ${g.noun} "${String(id)}". Add it from the ${g.label} menu first.`);
    for (const k of extraKeys(g)) delete out[k];
    if (opt.builtin) continue;
    if (g.profiles) {
      out[`${g.key}_profile`] = opt.profile;
      if (opt.description) out[`${g.key}_note`] = opt.description;
    }
    if (g.preset) out[`${g.key}_preset`] = opt.preset;
  }
  return out;
}

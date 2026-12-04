/**
 * User-added options (treatments, markets, formats, ...) persisted in data/config/options.json, plus the param
 * resolution every create / PATCH goes through: an option id must exist in the registry, and a custom option's
 * profile / note / preset is written next to it so the pipeline needs nothing but the manifest.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { MarketPreset, type Brief, type Workflow } from "@ripple/core/schema";
import { MARKETS } from "@ripple/localized-broll";
import { z } from "zod";
import { ApiError } from "./http";
import { callLlm, extractJson } from "./llm";
import { DATA_DIR } from "./paths";
import { groupDef, mergeOptions, slugify, workflowDef, type CustomOptions, type OptionDef } from "./registry";
import { writeFileAtomic } from "./store";
import { BACKEND } from "./backend";

export const OPTIONS_FILE = () => path.join(DATA_DIR, "config", "options.json");

const OptionFile = z.object({
  version: z.literal(1).default(1),
  options: z.record(z.string(), z.record(z.string(), z.array(z.any()))).default({}),
});

export async function loadCustomOptions(): Promise<CustomOptions> {
  try {
    const raw = JSON.parse(await fs.readFile(OPTIONS_FILE(), "utf8"));
    return OptionFile.parse(raw).options as CustomOptions;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

async function saveCustomOptions(c: CustomOptions) {
  await writeFileAtomic(OPTIONS_FILE(), JSON.stringify({ version: 1, options: c }, null, 2) + "\n");
}

export async function listOptions(workflow: Workflow, key: string): Promise<OptionDef[]> {
  const g = groupDef(workflow, key);
  if (!g) return [];
  return mergeOptions(g, (await loadCustomOptions())[workflow]?.[key]);
}

export const AddOptionBody = z.object({
  workflow: z.string(),
  group: z.string(),
  label: z.string().trim().min(1).max(60),
  description: z.string().trim().max(600).default(""),
  profile: z.string().optional(),
  preset: MarketPreset.optional(),
  drafted_by: z.string().optional(),
});

/** Validate and store a new option; returns it (with its slug id). Re-adding the same name updates it. */
export async function addOption(raw: unknown): Promise<OptionDef> {
  const b = AddOptionBody.parse(raw);
  const w = workflowDef(b.workflow as Workflow);
  const g = w.groups.find((x) => x.key === b.group);
  if (!g) throw new ApiError(400, "invalid_input", `unknown option group ${b.group} for ${w.id}`);
  const id = slugify(b.label);
  if (!id) throw new ApiError(400, "invalid_input", "name needs at least one letter or digit");
  if (g.builtins.some((o) => o.id === id)) throw new ApiError(409, "exists", `${b.label} is already a built-in ${g.noun}`);
  if (g.profiles && !g.profiles.some((p) => p.id === b.profile))
    throw new ApiError(400, "invalid_input", `pick a ${g.profileLabel?.toLowerCase() ?? "profile"}: ${g.profiles.map((p) => p.id).join(" | ")}`);
  if (g.preset === "market" && !b.preset) throw new ApiError(400, "invalid_input", "a market needs a preset (city and localized copy); draft one first");
  const opt: OptionDef = {
    id,
    label: b.label,
    description: b.description || undefined,
    profile: g.profiles ? b.profile : undefined,
    preset: b.preset,
    drafted_by: b.drafted_by,
    created_at: new Date().toISOString(),
  };
  const all = await loadCustomOptions();
  const list = (all[w.id]?.[g.key] ?? []).filter((o) => o.id !== id);
  all[w.id] = { ...(all[w.id] ?? {}), [g.key]: [...list, opt] };
  await saveCustomOptions(all);
  return opt;
}

export { resolveOptionParams } from "./option-params";

/** Approved localized copy a market brings on a switch (built-in pipeline preset, or a custom market's preset). */
export function marketCopy(id: string, custom: CustomOptions): Record<string, string> {
  if (MARKETS[id]) return MARKETS[id].localized_copy;
  return custom["localized-broll"]?.market?.find((o) => o.id === id)?.preset?.localized_copy ?? {};
}

/** Every localized_copy key any market preset defines (so a switch replaces them and keeps the user's own keys). */
export function marketPresetKeys(custom: CustomOptions): Set<string> {
  const keys = Object.values(MARKETS).flatMap((mk) => Object.keys(mk.localized_copy));
  for (const o of custom["localized-broll"]?.market ?? []) keys.push(...Object.keys(o.preset?.localized_copy ?? {}));
  return new Set(keys);
}

// ---------------------------------------------------------------------------------------------------------------
// Market preset drafting (LLM via fal). The user reviews / edits the draft before it is saved.
// ---------------------------------------------------------------------------------------------------------------

const DraftReply = z.object({
  label: z.string().optional(),
  description: z.string().optional(),
  preset: MarketPreset,
});
export type MarketDraft = { label: string; description: string; preset: MarketPreset; drafted_by: string; cost_usd?: number };

export async function draftMarket(name: string, brief?: Pick<Brief, "product" | "audience" | "approved_copy">): Promise<MarketDraft> {
  const example = MARKETS.london;
  if (BACKEND.id === "mock") return mockDraft(name);
  const system =
    "You localise B2B brand films for new markets. Output ONE JSON object only, no prose. Copy is short, calm, confident, sentence case. Never invent statistics, prices, awards or features.";
  const prompt = `Draft a market preset for: ${name}

The film is a 30 second brand film for ${brief?.product ?? "Rippling global payroll and HR"}${brief?.audience ? `, for ${brief.audience}` : ""}.
Global headline (approved, do not rewrite): ${brief?.approved_copy.headline ?? "Your world on command."}

Existing preset for London, for shape and tone:
${JSON.stringify(example, null, 1)}

Pick the market's main business city. localized_copy must have exactly these keys: subhead (same pattern as the example), lower_third_title (the city), lower_third_subtitle, prompt_text ("Onboard <local first name> in <city>"), checklist_title ("Onboarding <same first name>"), checklist_subtitle ("<job title> · <city>"). Use a common local first name.
setting_hints: one or two sentences of illustrative visual cues for the shot list (architecture, transit, street life, light); no brand names or readable signs.

JSON shape:
{"label": "<market name as the user would say it>", "description": "<city: 3-6 visual cues>", "preset": {"city": "...", "country": "...", "locale": "<BCP-47>", "language": "...", "currency": "<ISO 4217>", "setting_hints": "...", "localized_copy": {"subhead": "...", "lower_third_title": "...", "lower_third_subtitle": "...", "prompt_text": "...", "checklist_title": "...", "checklist_subtitle": "..."}}}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await callLlm({ system, prompt, maxTokens: 900 });
    try {
      const d = DraftReply.parse(extractJson(r.text));
      return { label: d.label?.trim() || name, description: d.description?.trim() ?? "", preset: d.preset, drafted_by: `${r.endpoint_id} · ${r.model}`, cost_usd: r.cost_usd };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new ApiError(502, "draft_failed", `Could not draft a preset for ${name}: ${(lastErr as Error)?.message ?? "invalid reply"}`);
}

function mockDraft(name: string): MarketDraft {
  const city = name.trim().replace(/^./, (c) => c.toUpperCase());
  return {
    label: city,
    description: `${city}: skyline, transit and street life.`,
    drafted_by: "mock",
    preset: {
      city,
      setting_hints: `Recognisable ${city} architecture, transit and street life.`,
      localized_copy: {
        subhead: `Onboard in ${city}. Pay everywhere.`,
        lower_third_title: city,
        lower_third_subtitle: "Global HR & Payroll",
        prompt_text: `Onboard Alex in ${city}`,
        checklist_title: "Onboarding Alex",
        checklist_subtitle: `Product Designer · ${city}`,
      },
    },
  };
}

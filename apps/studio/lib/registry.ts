/**
 * Workflow + option registry (browser-safe). The studio's tabs, option dropdowns, compare view and chat actions all
 * read from here; nothing about a specific treatment, market or format is hard-coded in the UI.
 *
 * - A workflow = a pipeline (lib/backend.ts) + a template (packages/compositions) + one entry below.
 * - An option group is one manifest param with a list of choices (built-ins here, user-added ones in
 *   data/config/options.json via lib/options.ts). Custom options map onto a built-in *profile* the pipeline already
 *   knows and carry a description that flows into the generation prompts (`<param>_profile`, `<param>_note`), or,
 *   for markets, an LLM-drafted preset (`market_preset`). lib/options.ts resolves those params on create / PATCH.
 */
import type { MarketPreset, Workflow } from "@ripple/core/schema";
import { IMAGE_TYPES, VIDEO_TYPES, type InputLimits } from "./media-types";

export interface OptionDef {
  id: string;
  label: string;
  description?: string;
  /** Built-ins ship with the code; everything else was added by a user. */
  builtin?: boolean;
  /** Custom options: the built-in profile this option renders with. */
  profile?: string;
  /** Custom markets: the reviewed, LLM-drafted preset. */
  preset?: MarketPreset;
  /** Short code shown in the dropdown (e.g. market country code). */
  code?: string;
  created_at?: string;
  /** Model that drafted the preset, when one did (fal endpoint + model id). */
  drafted_by?: string;
}

export interface ProfileDef {
  id: string;
  label: string;
  hint: string;
}

export interface OptionGroup {
  /** Manifest param this group sets (params[key]). */
  key: string;
  label: string;
  noun: string;
  plural: string;
  /**
   * "project": every option is its own project (switching opens the sibling project, or creates one that the next
   * Run generates). "patch": switching edits this project in place (only dependent assets regenerate).
   */
  mode: "project" | "patch";
  /** Custom options pick one of these (the behaviour the pipeline + template implement). */
  profiles?: ProfileDef[];
  profileLabel?: string;
  /** Custom options carry an LLM-drafted preset of this kind (reviewed before saving). */
  preset?: "market";
  /**
   * Shown as "<numbered> 1", "<numbered> 2"… instead of each option's own name (product decision, 2026-12-03: B-roll markets read
   * Example 1/2/3). Display only: the id, description and preset still drive generation, so each one comes out different.
   */
  numbered?: string;
  /** Add-dialog placeholders. */
  examples: { name: string; description: string };
  builtins: OptionDef[];
}

/**
 * An uploadable input a workflow declares. The New project dialog, the setup panel's input cards, the upload route's
 * validation and project creation all read this; nothing about a specific input is hard-coded elsewhere.
 */
export interface InputDef extends InputLimits {
  /** Stable key (used in API bodies: `inputs.<key>`). */
  key: string;
  label: string;
  /**
   * "drives": the pipeline is built from it; replacing it starts a NEW project (paid assets are never mutated).
   * "comparison": shown next to the renders only; replaced in place, regenerates nothing.
   */
  role: "drives" | "comparison";
  required: boolean;
  /** brief.references[].role it is stored under. */
  referenceRole: string;
  /** Manifest param that points at the reference id (drives inputs). */
  param?: string;
  /** Short help under the drop zone. */
  hint: string;
  /** Fixture references offered in "Recent" next to the user's uploads (repo paths under fixtures/). */
  fixtures?: FixtureRef[];
}

export interface FixtureRef {
  id: string;
  url: string;
  label: string;
  width: number;
  height: number;
}

export interface WorkflowDef {
  id: Workflow;
  label: string;
  blurb: string;
  /** Uploadable inputs (first `drives` input names new projects). */
  inputs: InputDef[];
  /** First group is the one the compare view and the header picker vary. */
  groups: OptionGroup[];
  /** Chat starters shown on an empty thread. */
  suggestions: string[];
}

const MB = 1024 * 1024;

/** Optional side-by-side reference (UGC): a video or a still, not fed to the pipeline (yet). */
const comparisonInput = (fixture: FixtureRef): InputDef => ({
  key: "comparison",
  label: "Reference ad",
  role: "comparison",
  required: false,
  referenceRole: "comparison_reference",
  accept: [...VIDEO_TYPES, ...IMAGE_TYPES],
  maxBytes: 250 * MB,
  minSide: 240,
  maxSide: 4096,
  maxDurationS: 180,
  hint: "Optional. For now it only plays next to your renders for comparison; it doesn't change what gets generated.",
  fixtures: [fixture],
});

/** Fixture statics (fixtures/reference-ads), offered in Recent. */
export const FIXTURE_STATICS: FixtureRef[] = [
  { id: "product-offer", url: "fixtures/reference-ads/product-offer.jpg", label: "Earbuds offer", width: 480, height: 600 },
  { id: "hr-gift-card", url: "fixtures/reference-ads/hr-gift-card.jpg", label: "HR gift card", width: 338, height: 600 },
  { id: "device-offer", url: "fixtures/reference-ads/device-offer.jpg", label: "Game Console offer", width: 338, height: 600 },
];

const MOTION_PROFILES: ProfileDef[] = [
  { id: "subtle", label: "Subtle", hint: "Gentle parallax and type motion. Layout untouched." },
  { id: "product", label: "Product", hint: "Product-led moves: reveal, orbit, push-in." },
  { id: "reinterpretation", label: "Reinterpretation", hint: "Generated backdrop and ambient clip around the same copy." },
];

const UGC_PROFILES: ProfileDef[] = [
  { id: "2015-vs-2026", label: "Before / after skit", hint: "Two presenters alternate: the old way, then the new way." },
  { id: "direct-to-camera", label: "Direct to camera", hint: "One presenter: hook, problem, product, call to action." },
  { id: "creator-with-broll", label: "Creator + B-roll", hint: "Your creator talks about the ad; their voice continues over the ad's B-roll." },
];

export const WORKFLOW_DEFS: WorkflowDef[] = [
  {
    id: "static-to-motion",
    label: "Static → Motion",
    blurb: "Animate an approved static ad into motion treatments.",
    inputs: [
      {
        key: "source",
        label: "Reference static",
        role: "drives",
        required: true,
        referenceRole: "source_static",
        param: "source_reference_id",
        accept: IMAGE_TYPES,
        maxBytes: 20 * MB,
        minSide: 300,
        maxSide: 8192,
        hint: "The approved static to animate. Copy, product and logo are read from the image.",
        fixtures: FIXTURE_STATICS,
      },
    ],
    groups: [
      {
        key: "treatment",
        label: "Treatment",
        noun: "treatment",
        plural: "Treatments",
        mode: "project",
        profiles: MOTION_PROFILES,
        profileLabel: "Motion profile",
        examples: { name: "Cinematic push", description: "Slow dolly-in, deeper shadows, a premium night-time mood." },
        builtins: MOTION_PROFILES.map((p) => ({ id: p.id, label: p.label, description: p.hint, builtin: true })),
      },
    ],
    suggestions: ["Make the headline shorter", "Try a punchier call to action", "Only render 9:16 and 4:5"],
  },
  {
    id: "localized-broll",
    label: "Localized B-roll",
    blurb: "Swap market footage and copy inside a proven structure.",
    inputs: [
      {
        key: "reference",
        label: "Reference video",
        role: "drives",
        required: false,
        referenceRole: "reference_video",
        param: "reference_id",
        accept: VIDEO_TYPES,
        maxBytes: 250 * MB,
        minSide: 240,
        maxSide: 4096,
        maxDurationS: 180,
        hint: "The ad to follow. Its shots, timing, camera moves and text beats are read from the video; the market version swaps the footage and copy inside that structure.",
        fixtures: [{ id: "your-world-on-command", url: "fixtures/reference-ads/your-world-on-command.mp4", label: "Your world on command", width: 360, height: 360 }],
      },
    ],
    groups: [
      {
        key: "market",
        label: "Example",
        noun: "market",
        plural: "Markets",
        mode: "patch",
        preset: "market",
        numbered: "Example",
        examples: { name: "Ireland", description: "Dublin: Georgian doors, the Liffey, Silicon Docks offices." },
        builtins: [
          { id: "singapore", label: "Singapore", code: "SG", description: "Marina Bay skyline, shophouses, MRT.", builtin: true },
          { id: "london", label: "London", code: "UK", description: "The City, red buses, Thames light.", builtin: true },
          { id: "tokyo", label: "Tokyo", code: "JP", description: "Shibuya crossings, neon, quiet side streets.", builtin: true },
        ],
      },
    ],
    suggestions: ["Make the headline shorter", "Make the lower third say “Global payroll”", "Show me this in Tokyo"],
  },
  {
    id: "ugc",
    label: "Talking Head / UGC",
    blurb: "A creator you upload or build, scripted from approved claims.",
    inputs: [comparisonInput({ id: "working-2015-vs-2026", url: "fixtures/reference-ads/working-2015-vs-2026.mp4", label: "Working 2015 vs 2026", width: 360, height: 640 })],
    groups: [
      {
        key: "format",
        label: "Script format",
        noun: "format",
        plural: "Formats",
        mode: "project",
        profiles: UGC_PROFILES,
        profileLabel: "Structure",
        examples: { name: "Day in the life", description: "Morning to evening with a busy office manager; light, upbeat." },
        builtins: [
          { id: "2015-vs-2026", label: "2015 vs 2026 skit", description: "Before/after jump cuts, monochrome to colour.", builtin: true },
          { id: "direct-to-camera", label: "Direct to camera", description: "One presenter, hook → problem → product → CTA.", builtin: true },
          { id: "creator-with-broll", label: "Creator + B-roll", description: "Your creator on camera, cut with the ad's B-roll under their voice.", builtin: true },
        ],
      },
    ],
    suggestions: ["Make the headline shorter", "Make the last line punchier", "Change the CTA to “Book a demo”"],
  },
];

export const WORKFLOW_IDS = WORKFLOW_DEFS.map((w) => w.id);

export function workflowDef(id: Workflow): WorkflowDef {
  const w = WORKFLOW_DEFS.find((x) => x.id === id);
  if (!w) throw new Error(`unknown workflow ${id}`);
  return w;
}

/**
 * Option groups that apply to this project. An editable design (composition.template "design") has no project-mode
 * groups: switching e.g. the Static → Motion treatment would clone its brief into a legacy template project and drop
 * the ad's own layout (card, CTA…). Motion for a design goes through Animate instead.
 */
export function groupsFor(m: { workflow: Workflow; composition: { template: string } }): OptionGroup[] {
  const groups = workflowDef(m.workflow).groups;
  return m.composition.template === "design" ? groups.filter((g) => g.mode !== "project") : groups;
}

export function inputDef(workflow: Workflow, key: string): InputDef | undefined {
  return workflowDef(workflow).inputs.find((i) => i.key === key);
}

/** The input that drives the pipeline (replacing it = new project), if the workflow has one. */
export function drivingInput(workflow: Workflow): InputDef | undefined {
  return workflowDef(workflow).inputs.find((i) => i.role === "drives");
}

export function groupDef(workflow: Workflow, key: string): OptionGroup | undefined {
  return workflowDef(workflow).groups.find((g) => g.key === key);
}

/** User-added options per workflow and group, as stored in data/config/options.json. */
export type CustomOptions = Partial<Record<string, Record<string, OptionDef[]>>>;

/** Built-ins first, then user-added options (a custom option never shadows a built-in id). */
export function mergeOptions(group: OptionGroup, custom: OptionDef[] = []): OptionDef[] {
  const ids = new Set(group.builtins.map((o) => o.id));
  return [...group.builtins, ...custom.filter((o) => !ids.has(o.id)).map((o) => ({ ...o, builtin: false }))];
}

// Client-side cache of user-added options so label helpers (variants, compare view) see them. Set by the studio
// after GET /api/options; server code passes options explicitly instead.
let clientCustom: CustomOptions = {};
export function setClientOptions(c: CustomOptions) {
  clientCustom = c;
}
export function optionsFor(workflow: Workflow, key: string, custom: CustomOptions = clientCustom): OptionDef[] {
  const g = groupDef(workflow, key);
  return g ? mergeOptions(g, custom[workflow]?.[key]) : [];
}
export function optionLabel(workflow: Workflow, key: string, id: string | undefined): string | undefined {
  if (!id) return undefined;
  return shownOptions(workflow, key).find((o) => o.id === id)?.label ?? id;
}
/** Options as the UI shows them: a `numbered` group reads "Example 1"… (no place name, code or place description). */
export function shownOptions(workflow: Workflow, key: string, custom: CustomOptions = clientCustom): OptionDef[] {
  const opts = optionsFor(workflow, key, custom);
  const n = groupDef(workflow, key)?.numbered;
  return n ? opts.map((o, i) => ({ ...o, label: `${n} ${i + 1}`, code: undefined, description: undefined })) : opts;
}

/** "Cinematic push!" → "cinematic-push" (option ids are lowercase slugs). */
export function slugify(label: string): string {
  return label
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

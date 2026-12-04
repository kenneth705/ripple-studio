/**
 * Ripple Studio shared contracts (see docs/contracts.md — that document is normative,
 * this file is its machine-readable form). Browser-safe: no Node imports here.
 *
 * Conventions: snake_case field names everywhere (they cross into Python/pydantic and
 * Hyperframes variables), ISO-8601 UTC timestamps, money in USD, durations in seconds
 * unless the field name says `_ms`.
 */
import { z } from "zod";
import { campaignDesignSchema } from "@ripple/design";
import { AdUnderstanding } from "./ad-understanding";

export const SCHEMA_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Enums & constants
// ---------------------------------------------------------------------------

export const Workflow = z.enum(["static-to-motion", "localized-broll", "ugc"]);
export type Workflow = z.infer<typeof Workflow>;

export const AspectRatio = z.enum(["9:16", "4:5", "1:1"]);
export type AspectRatio = z.infer<typeof AspectRatio>;

/** Canvas size per aspect. `slug` is used in file names (`index-4x5.html`, `build/4x5/`). */
export const ASPECTS: Record<AspectRatio, { width: number; height: number; slug: string }> = {
  "9:16": { width: 1080, height: 1920, slug: "9x16" },
  "4:5": { width: 1080, height: 1350, slug: "4x5" },
  "1:1": { width: 1080, height: 1080, slug: "1x1" },
};

/** Root composition file inside a template folder for each aspect. */
export const ROOT_FILE: Record<AspectRatio, string> = {
  "9:16": "index.html",
  "4:5": "index-4x5.html",
  "1:1": "index-1x1.html",
};

export const Stage = z.enum(["analyze", "generate", "compose", "render", "review"]);
export type Stage = z.infer<typeof Stage>;
export const STAGES: readonly Stage[] = Stage.options;

export const AssetKind = z.enum(["image", "video", "audio", "text", "mask"]);
export type AssetKind = z.infer<typeof AssetKind>;

export const AssetStatus = z.enum(["pending", "running", "succeeded", "failed", "superseded"]);
export type AssetStatus = z.infer<typeof AssetStatus>;

const IsoDate = z.iso.datetime({ offset: true });
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "id: [A-Za-z0-9._-], no leading punctuation");
const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/, "color: #rrggbb or #rrggbbaa");
const SnakeId = z.string().regex(/^[a-z][a-z0-9_]*$/, "snake_case id");

// ---------------------------------------------------------------------------
// Brief & brand
// ---------------------------------------------------------------------------

export const Claim = z.object({
  id: Id,
  text: z.string().min(1),
  /** Only approved claims may appear in generated copy, scripts or captions. */
  approved: z.boolean(),
  source: z.string().optional(),
});
export type Claim = z.infer<typeof Claim>;

export const ApprovedCopy = z.object({
  headline: z.string().min(1),
  subhead: z.string().optional(),
  body: z.string().optional(),
  cta_text: z.string().min(1),
  cta_url: z.string().optional(),
  offer: z.string().optional(),
  /** Synthetic-media / offer-terms disclosure shown on screen. */
  disclosure: z.string().optional(),
  /** Any further approved strings, keyed by snake_case id. */
  extra: z.record(SnakeId, z.string()).default({}),
});
export type ApprovedCopy = z.infer<typeof ApprovedCopy>;

/** Probed metadata of an uploaded reference (studio uploads; fixtures carry none). */
export const ReferenceMedia = z.object({
  content_type: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  duration_s: z.number().nonnegative().optional(),
  /** Poster frame (videos), project-relative like `url`. */
  poster: z.string().optional(),
  /** Small preview image (320 px), project-relative like `url`. */
  thumb: z.string().optional(),
  original_name: z.string().max(255).optional(),
  uploaded_at: IsoDate.optional(),
});
export type ReferenceMedia = z.infer<typeof ReferenceMedia>;

export const ReferenceInput = z.object({
  id: Id,
  url: z.string().min(1),
  /** e.g. "source_static" (drives static-to-motion) or "comparison_reference" (shown next to the renders only). */
  role: z.string().min(1),
  description: z.string().optional(),
  media: ReferenceMedia.optional(),
});
export type ReferenceInput = z.infer<typeof ReferenceInput>;

export const Brief = z.object({
  product: z.string().min(1),
  audience: z.string().min(1),
  goal: z.string().min(1),
  approved_copy: ApprovedCopy,
  claims: z.array(Claim).default([]),
  notes: z.string().optional(),
  /**
   * Reference inputs (e.g. a static ad to animate). `url`: a repo path under fixtures/, a project-relative
   * `inputs/<sha256>.<ext>` (a user upload, immutable, content-addressed) or an http(s) URL.
   */
  references: z.array(ReferenceInput).default([]),
});
export type Brief = z.infer<typeof Brief>;

// Migration (manifests written before brand presets existed)

const RIPPLING_STOPS = { primary_deep: "#4a0039", primary_light: "#a8327f" };

/**
 * Old manifests carry the Rippling kit without preset fields: tag them `rippling` and fill the gradient stops,
 * tagline and website the templates used to hard-code, so their renders stay identical. Idempotent.
 */
export function migrateBrand(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const b = raw as Record<string, unknown>;
  if (b.preset_id !== undefined) return raw;
  const colors = (b.colors ?? {}) as Record<string, unknown>;
  const isRippling = b.name === "Rippling" && typeof colors.primary === "string" && colors.primary.toLowerCase() === "#7a005d";
  if (!isRippling) return raw;
  return {
    ...b,
    preset_id: RIPPLING_PRESET_ID,
    colors: { ...RIPPLING_STOPS, ...colors },
    tagline: b.tagline ?? RIPPLING_TAGLINE,
    website: b.website ?? RIPPLING_WEBSITE,
    cta_text: b.cta_text ?? "Book a demo",
    end_card: b.end_card ?? "full",
  };
}

export const RIPPLING_PRESET_ID = "rippling";
/** Rippling's end-card tagline / site (they used to live only in template defaults and the seed copy). */
export const RIPPLING_TAGLINE = "Global HR & Payroll · IT · Finance";
export const RIPPLING_WEBSITE = "rippling.com";

/** Brand file path: kit-relative (logo/…, fonts/…) or a user preset file (brands/<id>/<file>, under data/config/). */
const BrandFile = z.string().min(1).max(200).refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").some((x) => x === ".." || x === "." || x === ""), "brand file: a relative path (logo/<f>, fonts/<f> or brands/<id>/<f>)");

export const BrandObject = z.object({
  /** Preset this brand was taken from: "rippling" | "none" | a user preset id (data/config/brands/<id>/). */
  preset_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional(),
  name: z.string().min(1),
  colors: z.object({
    primary: HexColor,
    secondary: HexColor,
    accent: HexColor,
    background: HexColor,
    text: HexColor,
    /** Gradient floor / dark scrim (default: primary darkened). */
    primary_deep: HexColor.optional(),
    /** Gradient highlight (default: primary lightened). */
    primary_light: HexColor.optional(),
  }),
  /** `heading`/`body`: family names (bundled set or the uploaded font's display name). `file`: uploaded woff2/ttf/otf. */
  fonts: z.object({ heading: z.string().min(1), body: z.string().min(1), file: BrandFile.optional() }),
  /** Primary logo (light grounds). Absent = no logo ("No brand"). */
  logo_asset: BrandFile.optional(),
  /** Inverse/light logo for dark grounds (auto-generated white version of the logo when not uploaded). */
  logo_asset_inverse: BrandFile.optional(),
  tone: z.string().default(""),
  /** End-card tagline under the logo (copy `extra.tagline` overrides per project). */
  tagline: z.string().max(120).optional(),
  /** Website shown under the CTA (copy `cta_url` overrides per project). */
  website: z.string().max(120).optional(),
  /** Default CTA label for new projects. */
  cta_text: z.string().max(60).optional(),
  /** "full": line + logo + tagline + CTA. "cta": CTA (and URL) only on the brand ground. */
  end_card: z.enum(["full", "cta"]).optional(),
});
/** Brand with the pre-preset migration applied on parse (old manifests become preset "rippling"). */
export const Brand = z.preprocess(migrateBrand, BrandObject);
export type Brand = z.infer<typeof Brand>;

// ---------------------------------------------------------------------------
// Workflow params (manifest.params is parsed with the schema for manifest.workflow)
// ---------------------------------------------------------------------------

/**
 * Option values (treatment / market / format) are open slugs: the built-ins below plus options a user adds in the
 * studio (its option registry validates them). A custom treatment or format maps onto a built-in *profile* (what the
 * pipeline and template know how to do) and carries a free-text note that flows into the generation prompts.
 */
const OptionSlug = z.string().max(64).regex(/^[a-z0-9][a-z0-9-]*$/, "option id: lowercase slug");
export const MOTION_PROFILES = ["subtle", "product", "reinterpretation"] as const;
export const MotionProfile = z.enum(MOTION_PROFILES);
export type MotionProfile = z.infer<typeof MotionProfile>;
export const UGC_FORMAT_PROFILES = ["2015-vs-2026", "direct-to-camera", "creator-with-broll"] as const;
export const UgcFormatProfile = z.enum(UGC_FORMAT_PROFILES);
export type UgcFormatProfile = z.infer<typeof UgcFormatProfile>;

/**
 * How a project moves through its ad's lifecycle: "step" = a full run-through that pauses for approval at every stage
 * (master → variants → motion → B-roll → UGC); nothing is derived from an unapproved stage. Absent / "free" = no gate.
 */
export const ReviewMode = z.enum(["step", "free"]);
export type ReviewMode = z.infer<typeof ReviewMode>;

export const StaticToMotionParams = z
  .object({
    review_mode: ReviewMode.optional(),
    /** brief.references[].id of the static ad being animated. */
    source_reference_id: Id,
    /** Built-in profile id, or a custom treatment id (then `treatment_profile` is required). */
    treatment: OptionSlug,
    treatment_profile: MotionProfile.optional(),
    /** Custom treatment direction; appended to the generation prompts that the treatment drives. */
    treatment_note: z.string().max(600).optional(),
    /**
     * "video": an uploaded motion ad (apps/studio lib/video-ad.ts). It is the ad's own motion, laid out for every size
     * (design doc with the video fitted over a blurred fill); the ad has no master static.
     */
    source_kind: z.literal("video").optional(),
    /**
     * New project from an uploaded static: the analyze stage fills brief.approved_copy from the copy it reads off the
     * image, then clears this flag (one-shot, so later copy edits stick). `true` = every field comes from the static;
     * `"empty"` (the user typed copy before the first run) = only fields still empty are filled, typed values win.
     */
    copy_from_source: z.union([z.boolean(), z.literal("empty")]).optional(),
    /**
     * V3 reference ad: this master recreates a competitor's static with the project's brand (apps/studio
     * lib/reference-recreate.ts). `sha` is the competitor upload; `status` tracks the background recreate; the rest is
     * its report (new copy, competitor names found, models used, cost, warnings).
     */
    reference: z
      .object({
        sha: z.string().regex(/^[a-f0-9]{64}$/),
        kind: z.literal("competitor"),
        status: z.enum(["analyzing", "recreating", "done", "failed"]).optional(),
        brief: z.string().max(2000).optional(),
        lines: z.array(z.string().max(200)).max(8).optional(),
      })
      .passthrough()
      .optional(),
  })
  .refine((p) => p.treatment_profile || (MOTION_PROFILES as readonly string[]).includes(p.treatment), {
    message: "custom treatment needs treatment_profile (subtle | product | reinterpretation)",
    path: ["treatment_profile"],
  });

/** Market preset for a user-added market (built-in markets keep theirs in the localized-broll pipeline). */
export const MarketPreset = z.object({
  /** City the footage shows, e.g. "Dublin". */
  city: z.string().min(1),
  country: z.string().optional(),
  /** BCP-47 locale, e.g. "en-IE". */
  locale: z.string().optional(),
  language: z.string().optional(),
  currency: z.string().optional(),
  /** Setting / landmark hints for the shot list (illustrative, never exact replicas). */
  setting_hints: z.string().max(600).optional(),
  /** Approved localized copy (subhead + overlay keys such as lower_third_title, prompt_text, checklist_title). */
  localized_copy: z.record(SnakeId, z.string()).default({}),
});
export type MarketPreset = z.infer<typeof MarketPreset>;

export const LocalizedBrollParams = z.object({
  review_mode: ReviewMode.optional(),
  /** Lowercase market slug, e.g. "singapore" | "london" | "tokyo" | a user-added market. */
  market: OptionSlug,
  /** Present for user-added markets only (built-ins resolve from the pipeline's MARKETS). */
  market_preset: MarketPreset.optional(),
  /** Localized copy overrides keyed like ApprovedCopy fields; must still be approved copy. */
  localized_copy: z.record(SnakeId, z.string()).default({}),
  scene_count: z.number().int().min(1).max(8).default(4),
  /**
   * The reference video the cut follows (a `brief.references[].id`). When set, analyze reads its structure (shots,
   * durations, shot types, camera moves, text beats) and the plan, generation and template follow it; replacing
   * it starts a new project. Absent = the fixed 5-slot template (projects made before reference-driven B-roll).
   */
  reference_id: z.string().min(1).optional(),
  /**
   * Brief fields analyze still reads off the reference video ("product", "audience", "goal", "approved_copy.headline",
   * "approved_copy.subhead", "approved_copy.cta_text"); set for new projects from an upload, emptied after the first
   * analyze. A user edit of a field removes it here, so typed values always win.
   */
  brief_from_source: z.array(z.string()).optional(),
  /** Product / UI shots reuse the reference's own footage (trimmed, reframed); false re-shoots them too. Default true. */
  use_reference_footage: z.boolean().optional(),
  /**
   * Grounded B-roll (lifecycle "Make B-roll", needs ad_understanding): "plan" = no video, the LLM designs the cut from
   * the source ad; "sample" = a previous video (reference_id) gives the structure only, every shot shows the source ad.
   */
  structure_mode: z.enum(["plan", "sample"]).optional(),
  /** What the source ad is about (vision LLM read of the parent project); the grounded B-roll plan is written from it. */
  ad_understanding: AdUnderstanding.optional(),
  /** The previous video picked as the structure sample (for the studio: where it came from). */
  sample: z.object({ kind: z.enum(["render", "upload", "fixture"]), id: z.string().min(1), label: z.string().optional() }).optional(),
  /**
   * Grounded B-roll made from an ad lineage: the master ad it comes from. `reference_id` is its still on this project
   * (role "source_ad"), `product_reference_id` its product picture (role "source_product"); product shots are edited
   * from it. Absent on older projects (every shot text-to-image).
   */
  source_master: z
    .object({ project_id: z.string().min(1), reference_id: z.string().min(1), product_reference_id: z.string().min(1).optional(), name: z.string() })
    .optional(),
});
/**
 * UGC creator (who speaks). "upload": a real person from a photo / video frame the user uploaded, only with their
 * permission (`consent` must be true). "built": a synthetic person generated from a description and picked from
 * candidates (also kept in the reusable creator library). Either way the face is `reference_id`, a
 * brief.references[] entry with role "creator_reference"; the pipeline never regenerates it from text.
 */
export const UgcCreator = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("upload"),
    reference_id: Id,
    /** "I have this person's permission to make AI video of them." Required to use a real person. */
    consent: z.literal(true),
    name: z.string().max(80).optional(),
    /** TTS voice id (see pipelines/ugc models.json voices); absent = auto from the description / default. */
    voice: z.string().max(40).optional(),
    /** Optional look hint (used only to guess a voice). */
    description: z.string().max(400).optional(),
  }),
  z.object({
    kind: z.literal("built"),
    reference_id: Id,
    /** What the user asked for (age, look, setting, vibe). */
    description: z.string().min(1).max(400),
    /** Creator library entry (data/config/creators/<id>.json) it was saved as. */
    creator_id: z.string().max(80).optional(),
    name: z.string().max(80).optional(),
    voice: z.string().max(40).optional(),
  }),
]);
export type UgcCreator = z.infer<typeof UgcCreator>;

export const UgcParams = z
  .object({
    review_mode: ReviewMode.optional(),
    /** Built-in format id, or a custom format id (then `format_profile` is required). */
    format: OptionSlug,
    format_profile: UgcFormatProfile.optional(),
    /** Custom format direction; appended to the script prompt. */
    format_note: z.string().max(600).optional(),
    /** Description of the fictional presenter (no creator set). Never a real person. */
    presenter: z.string().min(1).optional(),
    /** Who speaks: an uploaded (consented) person or a built synthetic creator. null / absent = `presenter` text. */
    creator: UgcCreator.nullable().optional(),
    /** B-roll project of the same ad whose footage is cut in (creator-with-broll). null = none chosen. */
    broll_source: z.object({ project_id: Id, label: z.string().max(200).optional() }).nullable().optional(),
    /** Optional author-supplied script; if absent the analyze stage writes one from approved copy. */
    script: z.string().optional(),
    /** Always true for UGC: on-screen "AI-generated presenter" disclosure. */
    synthetic_disclosure: z.literal(true).default(true),
  })
  .refine((p) => p.format_profile || (UGC_FORMAT_PROFILES as readonly string[]).includes(p.format), {
    message: "custom format needs format_profile (2015-vs-2026 | direct-to-camera | creator-with-broll)",
    path: ["format_profile"],
  })
  .refine((p) => !!p.presenter || !!p.creator, { message: "a presenter description or a creator is required", path: ["presenter"] });

/** Motion profile a static-to-motion manifest renders with (built-in treatment, or a custom one's profile). */
export function motionProfile(params: Record<string, unknown>): MotionProfile {
  const p = (params.treatment_profile ?? params.treatment) as string;
  return (MOTION_PROFILES as readonly string[]).includes(p) ? (p as MotionProfile) : "subtle";
}
/** Script structure a UGC manifest uses (built-in format, or a custom one's profile). */
export function ugcFormatProfile(params: Record<string, unknown>): UgcFormatProfile {
  const p = (params.format_profile ?? params.format) as string;
  return (UGC_FORMAT_PROFILES as readonly string[]).includes(p) ? (p as UgcFormatProfile) : "direct-to-camera";
}
/** Default on-screen disclosure of a UGC render, by who speaks. */
export const UGC_DISCLOSURES = {
  /** `presenter` text only (legacy): a generated, fictional person. */
  fictional: "AI-generated · fictional presenter",
  /** A built creator: a generated person. */
  built: "AI-generated presenter",
  /** An uploaded (consented) real person: the person is real, the video is generated. */
  upload: "AI-generated video",
} as const;

/**
 * The disclosure a UGC render shows. An approved disclosure that already says "AI" is used as written, except that
 * a real (uploaded) person is never called fictional.
 */
export function ugcDisclosureText(params: Record<string, unknown>, approved?: string): string {
  const kind = (params.creator as { kind?: string } | null | undefined)?.kind;
  const own = approved && /\bAI\b/.test(approved) && !(kind === "upload" && /fiction|synthetic person|not a real/i.test(approved)) ? approved : undefined;
  return own ?? (kind === "upload" ? UGC_DISCLOSURES.upload : kind === "built" ? UGC_DISCLOSURES.built : UGC_DISCLOSURES.fictional);
}

export const WORKFLOW_PARAMS = {
  "static-to-motion": StaticToMotionParams,
  "localized-broll": LocalizedBrollParams,
  ugc: UgcParams,
} as const;
export type StaticToMotionParams = z.infer<typeof StaticToMotionParams>;
export type LocalizedBrollParams = z.infer<typeof LocalizedBrollParams>;
export type UgcParams = z.infer<typeof UgcParams>;

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

/**
 * Dependency key grammar (see contracts §3):
 *   "brief.<field>" | "brief.approved_copy.<field>" | "brand.<field>" |
 *   "params.<field>" | "asset:<asset_id>" | "scene:<scene_id>"
 */
export const DependencyKey = z
  .string()
  .regex(/^(brief|brand|params)(\.[a-z0-9_]+)+$|^(asset|scene):[A-Za-z0-9][A-Za-z0-9._-]*$/, "invalid dependency key");
export type DependencyKey = z.infer<typeof DependencyKey>;

export const Asset = z.object({
  id: Id,
  kind: AssetKind,
  /** Free-form snake_case role, e.g. "layer_cutout", "broll_clip", "presenter_clip", "voiceover", "script". */
  role: SnakeId,
  scene_id: Id.optional(),
  /** Exact fal endpoint id (copied from the fal MCP), or "local:<tool>" for local derivations, or "upload" for user files. */
  endpoint_id: z.string().min(1),
  /** Exact input sent to the endpoint (after uploads were replaced by URLs). */
  input: z.record(z.string(), z.unknown()),
  /** inputHash(endpoint_id, input) — the cache key. */
  input_hash: z.string().regex(/^[0-9a-f]{64}$/),
  seed: z.number().int().optional(),
  /** Asset ids or URLs used as references/conditioning. */
  references: z.array(z.string()).default([]),
  depends_on: z.array(DependencyKey).default([]),
  /** Primary media URL (fal storage). null for text assets or before success. */
  output_url: z.string().nullable().default(null),
  /** Structured/raw result for text assets (LLM JSON or string). */
  output: z.unknown().optional(),
  /** Path relative to the project dir, e.g. "assets/broll-london-1.mp4". */
  local_path: z.string().optional(),
  /** Media metadata when known. */
  media: z.object({ width: z.number().int().optional(), height: z.number().int().optional(), duration_s: z.number().optional(), content_type: z.string().optional() }).optional(),
  cost_usd: z.number().nonnegative().optional(),
  latency_ms: z.number().nonnegative().default(0),
  status: AssetStatus,
  cache_hit: z.boolean().default(false),
  error: z.string().optional(),
  created_at: IsoDate,
  parent_asset_id: Id.optional(),
  invalidated: z.boolean().default(false),
});
export type Asset = z.infer<typeof Asset>;

// ---------------------------------------------------------------------------
// Scenes, composition, renders
// ---------------------------------------------------------------------------

export const Scene = z.object({
  id: Id,
  index: z.number().int().nonnegative(),
  /** Seconds this scene occupies in the template (must match the template slot). */
  duration_s: z.number().positive(),
  description: z.string().default(""),
  /** Scene-local values (shot prompt, location, caption text...). */
  params: z.record(z.string(), z.unknown()).default({}),
  asset_ids: z.array(Id).default([]),
  depends_on: z.array(DependencyKey).default([]),
});
export type Scene = z.infer<typeof Scene>;

export const VariableValue = z.union([z.string(), z.number(), z.boolean()]);
export type VariableValue = z.infer<typeof VariableValue>;

export const Composition = z.object({
  /** Template folder name under packages/compositions/templates/ (normally == workflow). */
  template: z.string().min(1),
  /** sha256 of the template folder contents at compose time (set by the compose stage). */
  template_hash: z.string().optional(),
  /** Variable values for all aspects, keyed by Hyperframes variable id (snake_case). */
  variables: z.record(SnakeId, VariableValue).default({}),
  /** Per-aspect overrides merged over `variables`. */
  aspect_overrides: z.partialRecord(AspectRatio, z.record(SnakeId, VariableValue)).default({}),
  /** Media variable id → asset id. Compose writes "assets/gen/<asset_id>.<ext>" into the variable. */
  bindings: z.record(SnakeId, Id).default({}),
  updated_at: IsoDate.optional(),
});
export type Composition = z.infer<typeof Composition>;

export const RenderQuality = z.enum(["draft", "standard", "high"]);
export type RenderQuality = z.infer<typeof RenderQuality>;
export const RenderFormat = z.enum(["mp4", "webm", "mov"]);
export type RenderFormat = z.infer<typeof RenderFormat>;
export const Fps = z.union([z.literal(24), z.literal(30), z.literal(60)]);
export type Fps = z.infer<typeof Fps>;

/** agent_rate_limited = fal Agent HTTP 429 (daily limit); agent_render_failed = any other fal Agent failure (reason in details). */
export const RenderErrorType = z.enum(["invalid_input", "invalid_archive", "invalid_variables", "render_failed", "timeout", "agent_rate_limited", "agent_render_failed"]);
export type RenderErrorType = z.infer<typeof RenderErrorType>;

export const RenderError = z.object({
  type: RenderErrorType,
  message: z.string(),
  details: z.unknown().optional(),
});
export type RenderError = z.infer<typeof RenderError>;

// --- fal render endpoint I/O (route /render). Mirrors endpoint/SCHEMA.md. ---

export const RenderInput = z.object({
  project_url: z.url(),
  composition: z.string().default("index.html"),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: Fps.default(30),
  quality: RenderQuality.default("standard"),
  format: RenderFormat.default("mp4"),
  variables: z.record(z.string(), VariableValue).default({}),
  strict_variables: z.boolean().default(true),
});
export type RenderInput = z.infer<typeof RenderInput>;
export type RenderInputArg = z.input<typeof RenderInput>;

export const RenderOutput = z.object({
  video: z.object({
    url: z.string(),
    width: z.number().int(),
    height: z.number().int(),
    duration: z.number(),
    fps: z.number(),
    content_type: z.string(),
  }),
  thumbnail: z.object({ url: z.string() }),
  render_time_seconds: z.number(),
  billed_output_seconds: z.number(),
});
export type RenderOutput = z.infer<typeof RenderOutput>;

/**
 * Which variant a render shows (workflow param snapshot at render time). Recorded explicitly so the studio can
 * compare markets / treatments / formats without guessing from template variables.
 */
export const RenderVariant = z.object({
  workflow: Workflow.optional(),
  aspect: AspectRatio.optional(),
  /** localized-broll */
  market: z.string().optional(),
  /** static-to-motion */
  treatment: z.string().optional(),
  source_reference_id: z.string().optional(),
  /** ugc */
  format: z.string().optional(),
});
export type RenderVariant = z.infer<typeof RenderVariant>;

/** Snapshot the variant-defining params of a manifest for a render record. */
export function renderVariant(m: Pick<Manifest, "workflow" | "params">, aspect?: AspectRatio): RenderVariant {
  const p = (m.params ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof p[k] === "string" && p[k] ? (p[k] as string) : undefined);
  const v: RenderVariant = { workflow: m.workflow, aspect };
  if (m.workflow === "localized-broll") v.market = str("market");
  if (m.workflow === "static-to-motion") {
    v.treatment = str("treatment");
    v.source_reference_id = str("source_reference_id");
  }
  if (m.workflow === "ugc") v.format = str("format");
  return v;
}

// ---------------------------------------------------------------------------
// Render QA (review stage); helpers in qa.ts
// ---------------------------------------------------------------------------

/** missing = expected copy (CTA) absent; copy = copy contradicts itself / the product; fit = text crammed into its shape. */
export const QaIssueKind = z.enum(["legibility", "overlap", "clipped", "logo", "cutout", "artifact", "missing", "copy", "fit", "other"]);
export type QaIssueKind = z.infer<typeof QaIssueKind>;
export const QaSeverity = z.enum(["high", "medium", "low"]);
export type QaSeverity = z.infer<typeof QaSeverity>;

export const QaIssue = z.object({
  /** Seconds into the video where it is visible (first frame it shows). */
  t: z.number().min(0),
  /** Last second it is visible, when the model gave a range. */
  t_end: z.number().min(0).optional(),
  /** What is affected, in plain words ("headline", "subhead", "logo", "caption 2", "product"). */
  element: z.string().min(1),
  kind: QaIssueKind,
  severity: QaSeverity,
  note: z.string().default(""),
  /**
   * vision = the vision model; contrast = the deterministic rendered-frame check; layout = the deterministic box check
   * of the composed HTML in the headless browser (text overflowing its shape, off frame, over the product / logo).
   */
  source: z.enum(["vision", "contrast", "layout"]),
});
export type QaIssue = z.infer<typeof QaIssue>;

export const RenderQa = z.object({
  status: z.enum(["pass", "issues", "skipped", "failed"]),
  checked_at: z.string(),
  /** Vision endpoint + model actually called (absent when skipped / contrast-only). */
  endpoint_id: z.string().optional(),
  model: z.string().optional(),
  /** Seconds sampled. */
  frames: z.array(z.number()).default([]),
  issues: z.array(QaIssue).default([]),
  /** Contact sheets sent to the model, project-relative. */
  sheets: z.array(z.string()).default([]),
  cost_usd: z.number().nonnegative().default(0),
  cache_hit: z.boolean().optional(),
  /** Plain-words verdict from the model. */
  summary: z.string().optional(),
  /** When this render is an automatic legibility fix: what was applied and which render it replaced. */
  fix: z.object({ applied: z.string(), from_render_id: z.string() }).optional(),
  /** A later render that auto-fixed this one. */
  fixed_by: z.string().optional(),
  /**
   * High-severity issues survived the (single) automatic fix: the render is not approvable without an explicit
   * override (POST /approve {override: true}). The stage itself still succeeds.
   */
  blocking: z.boolean().optional(),
  error: z.string().optional(),
});
export type RenderQa = z.infer<typeof RenderQa>;


export const RenderRecord = z.object({
  id: Id,
  aspect: AspectRatio,
  status: z.enum(["pending", "running", "succeeded", "failed"]),
  /**
   * Where it rendered: "local" = Hyperframes CLI (default), "agent" = Hyperframes in the fal Agent sandbox
   * (RIPPLE_RENDER=agent), "fal" = deployed endpoint.
   */
  backend: z.enum(["fal", "local", "agent"]),
  endpoint_id: z.string().optional(),
  request_id: z.string().optional(),
  /** Input as sent (project_url included). */
  input: RenderInput,
  /** sha256 of the bundle zip. Same bundle_hash + same input ⇒ identical video. */
  bundle_hash: z.string(),
  output: RenderOutput.optional(),
  /** Path relative to the project dir, e.g. "renders/<id>.mp4". */
  local_path: z.string().optional(),
  cost_usd: z.number().nonnegative().optional(),
  latency_ms: z.number().nonnegative().default(0),
  error: RenderError.optional(),
  created_at: IsoDate,
  /** Variant this render shows (market / treatment / format + aspect); see renderVariant(). */
  variant: RenderVariant.optional(),
  /** fal Agent response id (agent renders, including failed ones that got as far as an accepted response). */
  agent_response_id: z.string().optional(),
  /** Result of the review stage (vision QA + rendered-frame contrast check); see qa.ts. */
  qa: RenderQa.optional(),
  /** Which frame the poster (renders/<id>.jpg) shows: "end" = the settled last frame (design projects: last frame = static). */
  poster_at: z.enum(["early", "end"]).optional(),
});
export type RenderRecord = z.infer<typeof RenderRecord>;

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/**
 * Step-by-step review: the user approved this project's renders, so the ad may move on to its next lifecycle stage.
 * `render_ids` are the renders that were approved; `design_hash` fingerprints the design doc at approval time (an edit
 * after approval makes it stale). A re-render or an edit clears it (`clearApproval`).
 */
export const Approval = z.object({
  status: z.literal("approved"),
  at: IsoDate,
  render_ids: z.array(z.string()).default([]),
  by: z.literal("user").optional(),
  design_hash: z.string().optional(),
  /** Approved although QA left blocking issues on these renders ("Approve anyway"). */
  qa_override: z.array(z.string()).optional(),
});
export type Approval = z.infer<typeof Approval>;

/** Why an approval was dropped (re-render, edit), so the studio can say so. */
export const ApprovalCleared = z.object({ at: IsoDate, reason: z.string(), approved_at: IsoDate.optional() });
export type ApprovalCleared = z.infer<typeof ApprovalCleared>;

/** The manifest without its approval, with a short note of why in `approval_cleared`. Unchanged when not approved. */
export function clearApproval<T extends { approval?: Approval; approval_cleared?: ApprovalCleared }>(m: T, reason: string, at = new Date().toISOString()): T {
  if (!m.approval) return m;
  const { approval, ...rest } = m;
  return { ...rest, approval_cleared: { at, reason, approved_at: approval.at } } as T;
}

export const StageState = z.object({
  status: z.enum(["idle", "running", "succeeded", "failed", "stale"]),
  started_at: IsoDate.optional(),
  finished_at: IsoDate.optional(),
  error: z.string().optional(),
});
export type StageState = z.infer<typeof StageState>;

export const Manifest = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  id: Id,
  name: z.string().min(1),
  workflow: Workflow,
  created_at: IsoDate,
  updated_at: IsoDate,
  brief: Brief,
  brand: Brand,
  /** Workflow-specific; validate with WORKFLOW_PARAMS[workflow]. */
  params: z.record(z.string(), z.unknown()).default({}),
  aspect_ratios: z.array(AspectRatio).min(1).default(["9:16", "4:5", "1:1"]),
  /** Output of the analyze stage (LLM plan, layer analysis, shot list...), free-form JSON. */
  analysis: z.unknown().optional(),
  scenes: z.array(Scene).default([]),
  assets: z.array(Asset).default([]),
  composition: Composition,
  /** V2 lifecycle: every project derived from one ad shares its ad_id (the root project's id when absent). */
  ad_id: z.string().optional(),
  /** V2 lifecycle: where this project came from. */
  lineage: z
    .object({
      parent_project_id: z.string().optional(),
      derived_via: z.enum(["import", "variant", "animate", "broll", "ugc", "talking_head"]),
      /** Source of an import: an uploaded file sha (figma svg / static image) or a project id. */
      source: z.string().optional(),
      created_at: IsoDate.optional(),
    })
    .optional(),
  design: campaignDesignSchema.optional(),
  /**
   * Fields the studio filled in by itself from an imported frame (Figma SVG / static): text layer roles, the ad
   * understanding (vision LLM), the frame's colours and font. `values[path]` is what was written ("brief.product",
   * "brief.approved_copy.headline", "brand.colors" …); a field still equal to it is untouched by the user (later
   * passes may refine it, the studio tags it), a field the user changed is never overwritten. `filled` lists the
   * paths that carry auto-filled content.
   */
  autofill: z
    .object({
      source: z.enum(["figma", "static"]),
      status: z.enum(["pending", "done", "failed"]).default("done"),
      values: z.record(z.string(), z.unknown()).default({}),
      filled: z.array(z.string()).default([]),
      model: z.string().optional(),
      error: z.string().optional(),
      at: IsoDate.optional(),
    })
    .optional(),
  /** Recent typed operations, capped by callers when editing is added. */
  design_history: z.array(z.object({ at: IsoDate, ops: z.array(z.unknown()), label: z.string().optional() })).default([]),
  renders: z.array(RenderRecord).default([]),
  /** Step-by-step review: the approved renders (absent = not approved). */
  approval: Approval.optional(),
  /** The last approval dropped by a re-render or an edit. */
  approval_cleared: ApprovalCleared.optional(),
  stages: z
    .object({
      analyze: StageState,
      generate: StageState,
      compose: StageState,
      render: StageState,
      /** QA of the renders (added after v1 manifests: absent = idle). */
      review: StageState.default({ status: "idle" }),
    })
    .default({
      analyze: { status: "idle" },
      generate: { status: "idle" },
      compose: { status: "idle" },
      render: { status: "idle" },
      review: { status: "idle" },
    }),
});
export type Manifest = z.infer<typeof Manifest>;
export type ManifestInput = z.input<typeof Manifest>;

// ---------------------------------------------------------------------------
// Templates (packages/compositions/templates/<name>/template.json)
// ---------------------------------------------------------------------------

export const TemplateVariable = z.object({
  id: SnakeId,
  type: z.enum(["string", "number", "color", "boolean", "enum"]),
  /** true for media variables bound via data-var-src (value = bundle-relative path). */
  media: z.boolean().default(false),
  media_kind: AssetKind.optional(),
  /** Where the pipeline fills it from, e.g. "brief.approved_copy.headline", "brand.colors.primary", "asset_role:broll_clip#scene_2". Informational. */
  source: z.string().optional(),
  required: z.boolean().default(true),
  /** Human label (studio fields, error messages). */
  label: z.string().optional(),
  description: z.string().optional(),
});
export const TemplateSpec = z.object({
  name: z.string().min(1),
  workflow: Workflow,
  version: z.string().min(1),
  /** Root file per aspect; must match ROOT_FILE. */
  roots: z.record(AspectRatio, z.string()),
  /** Root data-duration in seconds (same for all aspects). */
  duration_s: z.number().positive(),
  scenes: z.array(z.object({ id: Id, start_s: z.number().nonnegative(), duration_s: z.number().positive(), media_variable: SnakeId.optional() })),
  variables: z.array(TemplateVariable),
});
export type TemplateSpec = z.infer<typeof TemplateSpec>;
export type TemplateVariable = z.infer<typeof TemplateVariable>;

/** A required copy slot of a template: `field` is the path under brief.approved_copy (e.g. "headline", "extra.end_line"). */
export interface RequiredCopyField {
  id: string;
  field: string;
  label: string;
}

/**
 * Copy fields the user must provide: required string variables sourced from a top-level brief.approved_copy field.
 * `extra.*` slots are left out: workflows fill those themselves (market presets, derived end lines…).
 */
export function requiredCopyFields(spec: Pick<TemplateSpec, "variables">): RequiredCopyField[] {
  const P = "brief.approved_copy.";
  return spec.variables
    .filter((v) => v.required && !v.media && v.type === "string" && v.source?.startsWith(P) && !v.source.slice(P.length).includes("."))
    .map((v) => ({ id: v.id, field: v.source!.slice(P.length), label: v.label ?? v.id }));
}

/** Required copy fields that are empty (missing or whitespace) in this approved copy. */
export function missingRequiredCopy(copy: ApprovedCopy | Record<string, unknown>, spec: Pick<TemplateSpec, "variables">): RequiredCopyField[] {
  return requiredCopyFields(spec).filter((f) => {
    let cur: unknown = copy;
    for (const k of f.field.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined;
    return typeof cur !== "string" || !cur.trim();
  });
}

/** "Headline", "Headline and CTA", "Headline, Sub-copy and CTA". */
export function listLabels(labels: string[]): string {
  return labels.length <= 1 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

// ---------------------------------------------------------------------------
// Pipeline interface
// ---------------------------------------------------------------------------

export const ProgressEvent = z.object({
  project_id: Id,
  run_id: z.string().min(1),
  ts: IsoDate,
  stage: Stage,
  status: z.enum(["started", "progress", "completed", "failed", "skipped"]),
  message: z.string().optional(),
  /** 0..1 within the stage. */
  progress: z.number().min(0).max(1).optional(),
  asset_id: Id.optional(),
  render_id: Id.optional(),
  cache_hit: z.boolean().optional(),
  cost_usd: z.number().nonnegative().optional(),
  error: z.string().optional(),
});
export type ProgressEvent = z.infer<typeof ProgressEvent>;

export interface RunOptions {
  /** Run only this stage. Omitted = analyze → generate → compose → render → review, skipping valid cached work. */
  stage?: Stage;
  onProgress: (event: ProgressEvent) => void;
  signal: AbortSignal;
  /** Limit render stage to these aspects (default: manifest.aspect_ratios). */
  aspects?: AspectRatio[];
}

export interface Pipeline {
  workflow: Workflow;
  /** Returns a NEW manifest (never mutates the argument). Persisting is the caller's job. */
  run(manifest: Manifest, opts: RunOptions): Promise<Manifest>;
  /**
   * Re-generate one asset bypassing the cache (new seed where supported). Appends a new
   * asset with parent_asset_id = assetId, marks the old one "superseded", repoints
   * scene.asset_ids / composition.bindings, and invalidates + regenerates dependants ("asset:<id>").
   * Does not compose/render; the caller follows with run({stage:"compose"}) then render.
   */
  regenerateAsset(manifest: Manifest, assetId: string, opts: Omit<RunOptions, "stage" | "aspects">): Promise<Manifest>;
}

// ---------------------------------------------------------------------------
// Studio API bodies
// ---------------------------------------------------------------------------

export const CreateProjectBody = z.object({
  name: z.string().min(1),
  workflow: Workflow,
  brief: Brief,
  /** Defaults to the Rippling brand kit (packages/compositions/brand/brand.json). */
  brand: Brand.optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  aspect_ratios: z.array(AspectRatio).min(1).optional(),
});
export type CreateProjectBody = z.infer<typeof CreateProjectBody>;

export const PatchProjectBody = z.object({
  name: z.string().min(1).optional(),
  brief: Brief.partial().optional(),
  brand: BrandObject.partial().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  aspect_ratios: z.array(AspectRatio).min(1).optional(),
  composition: z.object({ variables: z.record(SnakeId, VariableValue).optional(), aspect_overrides: z.partialRecord(AspectRatio, z.record(SnakeId, VariableValue)).optional() }).optional(),
  /** Scene param edits (e.g. one UGC line): merged into scene.params; invalidates `scene:<id>` only (contracts §3). */
  scenes: z.array(z.object({ id: Id, params: z.record(z.string(), z.unknown()) })).optional(),
});
export type PatchProjectBody = z.infer<typeof PatchProjectBody>;

export const RunProjectBody = z.object({
  stage: Stage.optional(),
  aspects: z.array(AspectRatio).optional(),
  /** Rerun: regenerate everything fresh (no cache, new seeds) in case the last generation came out bad. */
  fresh: z.boolean().optional(),
});
export type RunProjectBody = z.infer<typeof RunProjectBody>;

export const RunAccepted = z.object({ run_id: z.string() });
export type RunAccepted = z.infer<typeof RunAccepted>;

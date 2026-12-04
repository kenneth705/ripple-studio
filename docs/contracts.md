# Ripple Studio contracts

Normative. Every agent codes against this file plus its machine-readable form in
`packages/core/src/schema.ts` (zod). If the two disagree, raise it; do not silently diverge.

General rules: snake_case field names (they cross into Python and Hyperframes), ISO-8601 UTC
timestamps, seconds unless a name ends `_ms`, money in USD. Ids match `[A-Za-z0-9][A-Za-z0-9._-]*`.

## 1. Project manifest

One JSON file per project: `data/projects/<id>/manifest.json`. Schema `Manifest`.

| Field | Meaning |
|---|---|
| `schema_version` | `1` |
| `id`, `name`, `created_at`, `updated_at` | identity |
| `workflow` | `"static-to-motion" \| "localized-broll" \| "ugc"` |
| `brief` | `product`, `audience`, `goal`, `approved_copy` {`headline`, `subhead?`, `body?`, `cta_text`, `cta_url?`, `offer?`, `disclosure?`, `extra{}`}, `claims[]` {`id`, `text`, `approved`, `source?`}, `notes?`, `references[]` {`id`, `url` (`fixtures/…`, project-relative `inputs/<sha256>.<ext>` upload, or https), `role`, `description?`, `media?` {`content_type`, `bytes`, `sha256`, `width?`, `height?`, `duration_s?`, `poster?`, `thumb?`, `original_name?`, `uploaded_at?`}} |
| `brand` | `preset_id?` (`rippling` \| `none` \| user brand id), `name`, `colors` {`primary`, `secondary`, `accent`, `background`, `text`, `primary_deep?`, `primary_light?`} as `#rrggbb`, `fonts` {`heading`, `body`, `file?`}, `logo_asset?` / `logo_asset_inverse?` / `fonts.file` (kit path `logo/…`, `fonts/…` under `packages/compositions/brand/`, or `brands/<id>/<file>` under `data/config/`), `tone`, `tagline?`, `website?`, `cta_text?`, `end_card?` (`full` \| `cta`). A snapshot of a preset plus per-project edits; pre-preset Rippling brands migrate on parse (`migrateBrand`). Brand edits re-run compose + render only. |
| `params` | workflow-specific, validated with `WORKFLOW_PARAMS[workflow]` (below) |
| `aspect_ratios` | subset of `9:16` (1080x1920), `4:5` (1080x1350), `1:1` (1080x1080); default all three |
| `analysis` | free-form JSON written by the analyze stage (layer analysis, shot list, script) |
| `scenes[]` | `id`, `index`, `duration_s`, `description`, `params{}`, `asset_ids[]`, `depends_on[]` |
| `assets[]` | see below |
| `composition` | `template`, `template_hash?`, `variables{}`, `aspect_overrides{aspect: {}}`, `bindings{variable_id: asset_id}`, `updated_at?` |
| `renders[]` | `RenderRecord` (section 5) |
| `stages` | `{analyze, generate, compose, render, review}` each (`review` added 2026-12-01; absent in older manifests = idle) `{status: idle\|running\|succeeded\|failed\|stale, started_at?, finished_at?, error?}` |

Workflow params:
- `static-to-motion`: `source_reference_id` (a `brief.references[].id`), `treatment: "subtle" | "product" | "reinterpretation"`, `copy_from_source?: true | "empty"` (analyze fills `approved_copy` from the static once, then sets it false; `"empty"` = the user typed copy first, only empty fields are filled).
- `localized-broll`: `market` (lowercase slug: `singapore`, `london`, `tokyo`), `localized_copy{}`, `scene_count` (default 4), `reference_id?` (a `brief.references[].id` of a video: the cut follows its structure; analysis `{mode:"structure", structure, shots[]}`, template `broll-structure` generated per project into `data/projects/<id>/template/`; replacing it = a new project), `copy_from_source?` (as static-to-motion: product + headline/subhead read from the reference once).
- `ugc`: `format: "2015-vs-2026" | "direct-to-camera"`, `presenter` (fictional description), `script?`, `synthetic_disclosure: true` (always).

Content rules: generated copy, scripts and captions may only use `approved_copy` and claims
with `approved: true`. UGC presenters are fictional; no testimonials; the disclosure is on screen.

### Asset

| Field | Meaning |
|---|---|
| `id` | unique within the project; recommended `<role>-<scene_id or n>-<6 hex>` |
| `kind` | `image \| video \| audio \| text \| mask` |
| `role` | snake_case, e.g. `layer_cutout`, `product_mask`, `reference_image`, `broll_clip`, `presenter_image`, `presenter_clip`, `voiceover`, `music`, `script`, `layer_analysis` |
| `scene_id?` | owning scene |
| `endpoint_id` | exact fal endpoint id as returned by the fal MCP; `local:<tool>` for local derivations (ffmpeg crop etc.); `upload` for user files |
| `input` | exact input object sent (file inputs already replaced by URLs) |
| `input_hash` | `inputHash(endpoint_id, input)` (section 2) |
| `seed?` | when the endpoint supports one (it is also inside `input`) |
| `references[]` | asset ids or URLs used as conditioning |
| `depends_on[]` | dependency keys (section 3) |
| `output_url` | primary media URL (fal storage); `null` for text assets / before success |
| `output?` | raw/structured result (LLM JSON) for text assets |
| `local_path?` | relative to the project dir, `assets/<asset_id>.<ext>` |
| `media?` | `{width?, height?, duration_s?, content_type?}` |
| `cost_usd?`, `latency_ms` | measured; latency includes queue time; `0` on cache hit |
| `status` | `pending \| running \| succeeded \| failed \| superseded` |
| `cache_hit` | true when served from the cache |
| `error?`, `created_at` | |
| `parent_asset_id?` | set on regenerated assets (lineage) |
| `invalidated` | true when an upstream input changed; must be regenerated before compose |

## 2. Cache rule

- `canonicalJson(x)`: object keys sorted (default JS string sort), no whitespace, `undefined`
  members dropped, arrays keep order, non-finite numbers rejected.
- `input_hash = sha256_hex(endpoint_id + "\n" + canonicalJson(input))` (`inputHash` in core).
  Golden: `inputHash("fal-ai/x", {a:1})` = `d5f98c29...dbe83a` (see `packages/core/test`).
- Cache store (B2): `data/cache/<input_hash>.json` = `{endpoint_id, input_hash, output_url, output?, media?, local_file?, cost_usd?, created_at}`, shared across projects. A generate step whose hash is in the cache copies the result into a new asset with `cache_hit: true` and makes no fal call.
- Inputs must be stable: reference other assets by their `output_url`; local files are uploaded once and their fal URL is cached by file sha256 (`data/cache/uploads/<sha256>.json`).
- Regeneration bypasses the cache by changing the seed (new random int recorded in `input` and `seed`); for seedless endpoints it adds `"_nonce": <int>` to `input`. Rule: top-level `input` keys starting with `_` are part of the hash but are stripped by the fal client wrapper before the request is sent.
- **Composition-only changes never trigger generation.** Editing `composition.variables`, `aspect_overrides`, aspect ratios, fps/quality, or the template re-runs compose + render only. Only `brief`/`brand`/`params`/scene changes (section 3) or explicit regenerate create fal generation calls.
- Render reuse (optional, B2): a render with identical `bundle_hash` and identical render input may be reused.

## 3. Invalidation (`depends_on`)

Dependency key grammar:
`brief.<field>[.<field>...]`, `brand.<field>[...]`, `params.<field>[...]`, `asset:<asset_id>`, `scene:<scene_id>`.

- Each asset lists exactly what its generation input was derived from. Examples (localized-broll):
  `reference_image` for a London street scene: `["params.market", "scene:s2"]`; the clip made from
  it: `["asset:ref-s2-ab12cd"]`; the logo end card: `[]`; localized caption text asset:
  `["params.market", "params.localized_copy", "brief.approved_copy.headline"]`.
- After a PATCH, the server computes `changedDependencyKeys(prev, next)` (every changed path at every
  depth, e.g. `params.market`) plus `scene:<id>` for scenes whose `params` changed, and calls
  `invalidateAssets(manifest, keys)`: matching non-superseded assets get `invalidated: true`,
  transitively through `asset:<id>`; generate/compose/render stages become `stale`.
- The generate stage regenerates only invalidated or missing assets (cache still applies: switching
  back to London is a cache hit). Changing market therefore re-generates only location-dependent
  assets; overlays, logo cards and music stay.
- Prefer leaf keys (`params.market`, not `params`) so invalidation stays narrow.

## 4. Composition conventions (Hyperframes 0.9.13)

Layout:
```
packages/compositions/
  brand/            brand.json (a valid `Brand`), logo/, fonts/ (woff2 + @font-face css), shared blocks
  templates/<name>/ one per workflow: static-to-motion, localized-broll, ugc
    template.json   `TemplateSpec`: name, workflow, version, roots, duration_s, scenes[], variables[]
    index.html      9:16 root (1080x1920)
    index-4x5.html  4:5 root (1080x1350)
    index-1x1.html  1:1 root (1080x1080)
    compositions/   scene sub-compositions (may be per aspect: compositions/<slug>/<scene>.html)
    assets/         template-owned media, fonts, placeholder media (real fallback src)
```
- Each root declares the video's variables on its `<html>` element:
  `data-composition-variables='[{"id":"headline","type":"string","label":"Headline","default":"..."}]'`.
  Types: `string`, `number`, `color`, `boolean`, `enum`. All three roots declare the **same** variable set.
- Binding without script: `data-var-text="headline"`, `data-var-src="scene_1_media"` (keep a real
  fallback `src` pointing at a placeholder in `assets/`), CSS `var(--brand_primary)`. Script logic reads
  `window.__hyperframes.getVariables()` once at init. Only root variables are set by renders; sub-
  composition values are passed via the host's `data-variable-values`. Variables cannot change `data-duration`.
- Variable ids are snake_case. Standard ids every template uses where applicable:
  `headline`, `subhead`, `body`, `cta_text`, `cta_url`, `offer`, `disclosure`,
  `brand_primary`, `brand_secondary`, `brand_accent`, `brand_background`, `brand_text`, `brand_primary_deep`,
  `brand_primary_light` (type `color`), `brand_show_logo` (boolean), `brand_end_card` (`full`|`cta`), `end_tagline`,
  `logo_src` (media). Scene media: `scene_<n>_media` (n from 1), scene text `scene_<n>_text`,
  captions `caption_<n>`, audio `voiceover_src`, `music_src`. Workflow-specific extras are declared in
  `template.json` with a `source` hint.
- Media variable values are bundle-relative paths: `assets/gen/<asset_id>.<ext>`. Never URLs (the
  renderer has no network).
- Fonts: bundled Hyperframes fonts by name; anything else via `@font-face` to `assets/fonts/`.
- Exception: `broll-structure` is generated per project by `packages/compositions/scripts/broll-structure.mjs` (N shot scenes at a reference video's timing); its `template.json` lives in the project's `template/` folder and pipelines pass that folder as `templateDir`.
- Scene timing is fixed by the template (`template.json` `scenes[].start_s/duration_s` == the hosts'
  `data-start/data-duration`). Generated clips longer than a slot are trimmed by the slot.

How a pipeline produces a renderable project (compose stage), per aspect:
1. Copy `templates/<template>/` to `data/projects/<id>/build/<slug>/` (fresh each compose).
2. Copy brand files referenced by the template into `assets/brand/`.
3. Copy every bound asset's local file to `assets/gen/<asset_id>.<ext>` (download from `output_url` if no `local_path`).
4. Resolve variables: `composition.variables` ← `aspect_overrides[aspect]` ← bindings (`assets/gen/...`) ← brand colors. Write `variables.json` at the folder root (for local `hyperframes render --variables-file`).
5. Zip the folder (rules in section 6) to `data/projects/<id>/bundles/<slug>-<sha256[:12]>.zip`; `bundle_hash` = sha256 of the zip.
6. Render with `composition: ROOT_FILE[aspect]` (`index.html`, `index-4x5.html`, `index-1x1.html`) and the resolved variables passed in the request (`variables.json` is informational for the endpoint).

## 5. fal render endpoint (route `/render`)

Full field list for the Python agent: `endpoint/SCHEMA.md`. Summary:

Input `RenderInput`: `project_url` (https zip URL), `composition` (default `index.html`, bundle-relative),
`width?`, `height?`, `fps` (24|30|60, default 30), `quality` (`draft|standard|high`, default `standard`),
`format` (`mp4|webm|mov`, default `mp4`), `variables` (object of string|number|boolean, default `{}`),
`strict_variables` (bool, default `true`).

Output `RenderOutput`: `video {url, width, height, duration, fps, content_type}`, `thumbnail {url}`
(JPEG of the frame at `min(1.0, duration/2)` s), `render_time_seconds`, `billed_output_seconds`.

Errors (fal error response; nothing is billed on any error):

| type | when | HTTP |
|---|---|---|
| `invalid_input` | request fields fail validation (bad width/height, unknown enum) | 422 |
| `invalid_archive` | download fails, archive rule broken (section 6), composition file missing | 422 |
| `invalid_variables` | `strict_variables` and an undeclared key or type mismatch; or a media value that is not a bundle-relative path | 422 |
| `render_failed` | hyperframes exits non-zero, empty/unplayable output, ffprobe fails | 500 |
| `timeout` | render exceeds 600 s wall clock or output would exceed 180 s | 504 |
| `agent_rate_limited` | fal Agent backend only: HTTP 429 (usage limit) | — |
| `agent_render_failed` | fal Agent backend only: any other agent failure; `details.reason` says which (core README) | — |

Body: `{"detail": [{"type": "<type>", "msg": "<human message>", "ctx": {...}}]}` (fal/pydantic style).

**Billing units:** `billed_output_seconds` = ffprobe duration rounded up to 0.1 s; failure ⇒ 0 units.

Width/height: optional; default the root's `data-width`/`data-height`. If given, both must be set,
keep the composition's aspect ratio, and equal either 1x or 2x the authored size (2x maps to the
CLI's supersampling `--resolution ...-4k`); otherwise `invalid_input`. Quality maps to the CLI's
`--quality draft|standard|high`; format to `--format`; `mov` content type `video/quicktime`.

`RenderRecord` in the manifest: `id`, `aspect`, `status`, `backend` (`agent|fal|local`; `local` = Hyperframes CLI on
this machine, the default; `agent` = Hyperframes in the fal Agent sandbox, opt-in via
`RIPPLE_RENDER=agent`), `agent_response_id?`, `endpoint_id?`,
`request_id?`, `input`, `bundle_hash`, `output?`, `local_path?` (`renders/<id>.<ext>`), `cost_usd?`,
`latency_ms`, `error?` (`{type, message, details?}`), `created_at`, `qa?` (`RenderQa`, section 10). The local fallback (B2) produces
the same `RenderOutput` shape (local file URLs, `billed_output_seconds` computed the same way).

## 6. Project bundle (zip) rules

- Root of the zip == project root (`index.html` etc. at top level, no wrapping folder).
- Limits: zip ≤ 200 MB; total uncompressed ≤ 1 GB; ≤ 2,000 entries; any single file ≤ 500 MB;
  per-entry compression ratio ≤ 100:1 (zip-bomb guard); path depth ≤ 16; path length ≤ 255.
- Rejected: symlinks / non-regular entries, absolute paths, drive letters, backslashes, any `..`
  segment, NUL or control chars, duplicate paths (case-insensitive), encrypted entries.
- Allowed extensions (case-insensitive): `html htm css js mjs json txt md svg png jpg jpeg webp gif avif
  mp4 webm mov m4v mp3 wav m4a aac ogg woff woff2 ttf otf glb gltf bin lottie`. Anything else ⇒
  `invalid_archive`. Hidden files (`.DS_Store`, `__MACOSX/`) are ignored, not errors.
- The renderer runs with no network egress; everything must be in the bundle. Pipelines must not put
  remote URLs in HTML or variables.

## 7. Pipeline interface (`Pipeline` in schema.ts)

```ts
run(manifest, { stage?, onProgress, signal, aspects? }): Promise<Manifest>
regenerateAsset(manifest, assetId, { onProgress, signal }): Promise<Manifest>
```
- Each pipeline package (`pipelines/<workflow>/`) default-exports a `Pipeline` with `workflow` set.
- Stages in order: `analyze`, `generate`, `compose`, `render`, `review` (section 10). Details: `analyze` (LLM via fal: layer analysis / shot list / script → `analysis`, `scenes`,
  text assets), `generate` (all media assets; cache + invalidation aware), `compose` (section 4; sets
  `composition.bindings`, `template_hash`), `render` (one `RenderRecord` per aspect via core's render client).
- `stage` given ⇒ run only that stage; omitted ⇒ all four, skipping work that is valid and cached.
- Pure with respect to its argument: return a new manifest; the caller persists. Persist-on-progress
  is allowed via the server wrapping `onProgress`.
- `signal` aborts between fal calls and cancels queued fal requests; the returned promise rejects
  with `AbortError`; the stage is marked `failed` with `error: "aborted"` by the caller.
- `ProgressEvent`: `{project_id, run_id, ts, stage, status: started|progress|completed|failed|skipped,
  message?, progress? (0..1 within stage), asset_id?, render_id?, cache_hit?, cost_usd?, error?}`.
  Emit `started` and `completed|failed|skipped` per stage, plus one `progress` per asset/render.
- `regenerateAsset`: new asset (new id, `parent_asset_id` = old id, new seed, cache bypassed), old asset
  `superseded`, `scene.asset_ids` and `composition.bindings` repointed, dependants (`asset:<old>`)
  invalidated and regenerated in the same call. Does not compose/render; the studio follows with
  `run({stage:"compose"})` then `run({stage:"render"})`.

## 8. Studio ↔ backend API (Next.js route handlers in `apps/studio`)

Storage: `data/projects/<id>/` = `manifest.json`, `assets/`, `build/<slug>/`, `bundles/`, `renders/`,
`runs/<run_id>.jsonl` (progress events). `data/` is gitignored. Writes are atomic (write tmp + rename).
One run per project at a time.

| Method + path | Body | Response |
|---|---|---|
| `GET /api/projects` | | `200 {projects: [{id, name, workflow, updated_at, stages}]}` |
| `POST /api/projects` | `CreateProjectBody` | `201 Manifest` |
| `GET /api/projects/:id` | | `200 Manifest` / `404` |
| `PATCH /api/projects/:id` | `PatchProjectBody` (incl. optional `scenes: [{id, params}]` → `scene:<id>` invalidation) | `200 Manifest` (with invalidation applied, section 3) |
| `POST /api/projects/:id/run` | `RunProjectBody {stage?, aspects?}` | `202 {run_id}`; `409` if a run is active |
| `POST /api/projects/:id/assets/:assetId/regenerate` | `{}` | `202 {run_id}` (regenerate → compose → render) |
| `GET /api/projects/:id/events` | `?run_id=` optional | SSE stream |
| `GET /api/projects/:id/files/<path>` | | serves files under the project dir (assets, renders, thumbnails); path traversal rejected |

SSE: `event: progress` + `data: <ProgressEvent JSON>`; `event: manifest` + `data: <Manifest JSON>` after
each stage completes; `event: done` + `data: {run_id, status: "succeeded"|"failed"|"aborted", error?}`.
On connect the server replays the active/last run's `runs/<run_id>.jsonl`. Heartbeat comment `: ping` every 15 s.
Errors from route handlers: `{error: {type, message}}` with 400/404/409/500.

Imports: Next.js must set `transpilePackages: ["@ripple/core"]`. Client components import from
`@ripple/core/schema` (browser-safe); server code may import `@ripple/core` (uses `node:crypto`).

## 9. Config

- fal model ids: `packages/core/src/models.ts` `MODELS` map by task (`llm_vision`, `llm_text`, `bg_removal`,
  `segmentation`, `image_gen`, `image_edit`, `image_to_video`, `text_to_video`, `tts`, `lipsync`,
  `talking_head`, `music`, `render`). Values are `TODO`; pipeline agents pick them with the fal MCP and
  copy endpoint ids exactly. `resolveModel(task, overrides?)`: overrides > env `RIPPLE_MODEL_<TASK>` >
  map; throws on TODO. Every asset records the `endpoint_id` actually used.
- Keys: `process.env.FAL_KEY` only (set in the environment, e.g. from your secrets manager). Never read key files, never log or write keys.

## 10. Legibility + render QA (2026-12-01)

**Legibility by construction (static-to-motion compose).** For each aspect, compose measures the bound background
plate where the copy block and the logo land (the template's per-aspect layout, cover-mapped exactly like
`#ad-bg-img`; copy height from a greedy word-wrap estimate that errs tall) and writes per-aspect template variables:
`copy_tone` (`dark` brand type | `light`), `copy_treatment` (`none | shadow | scrim | panel`), `copy_scrim` (fill
opacity), `logo_tone` (`auto` = template logic | `brand` | `inverse`), `logo_backing` (soft vignette behind the mark),
`bg_pos_y` (background focus, object-position y %; 100 = authored bottom anchor, tried down to 70 when a calmer
region removes the need for a backing). Decision (core `legibility.ts`, pure): per element (headline = large type,
subhead/body = body copy; fine print does not decide) worst-case WCAG contrast against the ground's 10th/90th
luminance percentile vs a requirement of 3:1 (large) / 4.5:1 (body) plus 0.5 per 0.01 of edge density above 0.03.
All pass → authored look (defaults, so calm demo plates render pixel-identical). Else the lightest of: shadow (≥ 85 %
of the requirement on a calm-ish ground), scrim 0.5–0.82 (weakest that meets every element, texture modelled as
`edge·√(1-α)`), panel (edge density > 0.2 or no scrim suffices). Plans are stored in `analysis.legibility[aspect]`;
`analysis.legibility_boost[aspect]` (set by the QA auto-fix) forces the panel + logo backing.
Inks: each element's colour is checked against its actual backing (scrim / panel fill blended over the plate's
deciles, or the plate). Dark-tone candidates (core `darkInks`): headline = brand primary, then it darkened, then brand
text; body = brand text, then darker; the first meeting the requirement wins (else the first meeting flat 3:1 / 4.5:1).
Written as `headline_ink`, `copy_ink`, plus `kinetic_ink` / `kinetic_hl_ink` (on the brand ground) and
`kinetic_over_ink` / `kinetic_over_shadow` (line 2 over the scene); "" = the template's authored colour. The brand
end-card block keeps the line ≥ 3:1 and tagline / URL ≥ 4.5:1 on the brand ground (core `endCardInks` mirrors it).
**Brand-level copy precedence:** end-card tagline and website come from `brand` unless `approved_copy.extra.tagline` /
`cta_url` override them; a value equal to Rippling's default in a non-Rippling project is a seed, not an override
(core `brandScopedCopy`).

**Review stage.** `createReviewStage` (core `node/review.ts`) runs after `render` for every workflow (STM, B-roll,
UGC). For the newest succeeded render of each aspect without a QA result:
1. frames every 0.5 s (from 0.25) + the workflow's beats (STM: reveal/hold/end-card times per motion profile;
   B-roll/UGC: each scene's entrance + middle from template.json) via ffmpeg;
2. deterministic contrast pre-check (free) on text boxes the pipeline knows (STM headline/subhead, coloured per
   `copy_tone`, sampled mid-way through the settled-copy window; box tightened to the actual ink, other text colours
   and the product rest box excluded): < 4.5:1 medium (headline 3:1), < 2.5:1 high, `source: "contrast"`; plus the
   colour-vs-backing check (`inkIssues` over the pipeline's `inks`: planned ink vs panel/scrim/plate/brand-ground
   colours, no frames; below target medium, below 80 % of it high);
3. vision QA: 4×2 contact sheets → `openrouter/router/vision` with the model the analyze stage uses
   (`google/gemini-3.8-flash`, STM `models.json`; env `RIPPLE_QA_MODEL` overrides) and the rubric `qaPrompt` (legibility,
   overlap, clipped, logo, cutout, artifact; severity high/medium/low; timestamps) plus what text should be on screen;
   reply parsed tolerantly (`parseVisionQa`). Cached by input hash in `data/cache/` (same frames = no second call).
   ~$0.01–0.02 per aspect.
4. a high-severity legibility/logo issue + a pipeline `fix` (STM only): boost that aspect, re-compose, re-render
   locally (no generation), review the new render once; the old render gets `qa.fixed_by`, the new one `qa.fix`.
   No loop: an already-boosted aspect is reported, not fixed again. B-roll/UGC report only.

`RenderQa` (`qa.ts`, zod): `status: pass | issues | skipped | failed`, `checked_at`, `endpoint_id?`, `model?`,
`frames[]`, `issues[]` {`t`, `t_end?`, `element`, `kind`, `severity`, `note`, `source: vision | contrast`},
`sheets[]` (project-relative `qa/<render_id>/sheet-<n>.jpg`), `cost_usd`, `cache_hit?`, `summary?`, `fix?`
{`applied`, `from_render_id`}, `fixed_by?`, `error?`. QA never fails a run (errors → `status: "failed"`).
Env: `RIPPLE_QA=off` skip · `contrast` free check only · `RIPPLE_QA_AUTOFIX=off` report only · `RIPPLE_QA_FORCE=1`
re-review. Studio: QA badge on each player caption + render-history row (`qaBadge`: "QA pass" / "QA: N issues"),
click → issue list under the transport, timestamp click pauses and seeks all players.

## Open points
- Whether fal's error envelope lets us return the custom `type` exactly as above — B1 confirms and updates section 5.
- Exact `--quality` mapping and 2x supersampling flag to be confirmed against the Hyperframes CLI.

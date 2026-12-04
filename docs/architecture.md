# Architecture

How Ripple Studio works. Read `AGENTS.md` first for the repo map and where to make changes. `docs/contracts.md`
is the normative spec for the manifest, cache, invalidation, templates and bundles; this file explains how the
pieces fit and points at the code.

## Big picture

```mermaid
flowchart LR
  UI["Studio UI<br/>apps/studio/components"] -->|fetch + SSE| API["Route handlers<br/>apps/studio/app/api"]
  API --> LIB["Studio server logic<br/>apps/studio/lib"]
  LIB -->|run stage| PIPE["Pipelines<br/>pipelines/*"]
  PIPE --> CORE["@ripple/core<br/>generate · cache · bundle · render · review"]
  LIB --> DESIGN["@ripple/design<br/>design doc · ops · compile · reflow"]
  CORE --> DESIGN
  CORE -->|queue API| FAL[("fal endpoints<br/>image · video · voice · music · LLM")]
  CORE -->|npx hyperframes@0.9.13| HF["Hyperframes render<br/>HTML → MP4"]
  CORE --> TPL["Templates + brand kit<br/>packages/compositions"]
  LIB <--> DATA[("data/<br/>projects · uploads · config · cache")]
  CORE <--> DATA
```

The studio is a single Next.js process. There is no database and no job queue: state is JSON files under `data/`,
and runs execute inside the server process (one run per project), streaming progress to the browser over SSE.

## Data model

### The manifest

Each project is one JSON file, `data/projects/<id>/manifest.json`, validated by `Manifest` in
`packages/core/src/schema.ts` (field-by-field description in contracts section 1). The main parts:

| Field | What it holds |
|---|---|
| `workflow` | `static-to-motion`, `localized-broll` or `ugc`: which pipeline runs it. |
| `brief` | Product, audience, goal, `approved_copy` (headline, subhead, CTA, ...), `claims[]` (approved or not), `references[]` (input files). |
| `brand` | A snapshot of a brand preset (colours, fonts, logo files, tone, tagline, website) plus per-project edits. |
| `params` | Workflow-specific options, validated by `WORKFLOW_PARAMS[workflow]` (treatment, market, format, `review_mode`, ...). |
| `aspect_ratios` | Subset of `9:16` (1080x1920), `4:5` (1080x1350), `1:1` (1080x1080). |
| `analysis`, `scenes[]` | Analyze-stage output: layer analysis, shot list or script; scenes with timing and params. |
| `assets[]` | Every generated or uploaded file: `endpoint_id`, exact `input`, `input_hash`, `depends_on`, `status`, `cost_usd`, `parent_asset_id`, `invalidated`. |
| `composition` | `template`, `variables`, `aspect_overrides`, `bindings` (variable id → asset id). `template: "design"` marks a design project. |
| `design`, `design_history` | The V2 design doc (layers, timing, audio, per-size overrides) for design projects. |
| `renders[]` | One `RenderRecord` per render: aspect, backend, bundle hash, output, cost, optional `qa`. |
| `stages` | Status of `analyze`, `generate`, `compose`, `render`, `review` (`idle`, `running`, `succeeded`, `failed`, `stale`). |
| `ad_id`, `lineage` | Which ad the project belongs to and how it was made (below). |
| `approval`, `approval_cleared` | Review state. |
| `autofill` | Fields the studio filled from an imported frame; user-changed fields are never overwritten. |

### Files on disk

```
data/
  projects/<id>/
    manifest.json        the project (atomic writes via lib/store.ts / core store)
    inputs/              uploaded inputs cloned in, named by sha256
    assets/, assets/gen/ generated and derived media
    template/            per-project template (B-roll that follows a reference cut)
    build/<slug>/        composed Hyperframes folder per aspect (rebuilt on each compose)
    bundles/             zipped build folders; bundle_hash = sha256 of the zip
    renders/             rendered MP4s + thumbnails
    runs/<run_id>.jsonl  progress events per run (replayed to SSE clients)
    qa/<render_id>/      QA contact sheets
    chat.json            chat thread
    master-gate.json, import.json, reference.json, design-undo.json, ...   feature state
  uploads/               content-addressed upload library: <sha256>.<ext> + .json, .thumb.jpg, .poster.jpg
  config/options.json    user-added workflow options
  config/brands/<id>/    user brands (brand JSON, logos, fonts)
  config/creators/       UGC creator library
  cache/                 generation cache <input_hash>.json, cache/uploads/, and per-feature LLM caches
  archive/               archived projects (moved, never deleted)
```

All paths come from `apps/studio/lib/paths.ts` (`RIPPLE_ROOT`, `RIPPLE_DATA_DIR`) and `packages/core/src/node/paths.ts`.

### Ads, lineage and the lifecycle

One ad is a group of projects sharing `ad_id` (the root project's id when absent). `lineage` records
`parent_project_id` and `derived_via` (`import`, `variant`, `animate`, `broll`, `ugc`, `talking_head`). The
lifecycle stages (`apps/studio/lib/lifecycle.ts`) are:

```
Master ──► (Variants) ──► Motion ──► B-roll
   │                         │
   └─────────────────────────┴────► UGC
```

- **Master**: a design project made by an import (static image, Figma SVG) or a competitor recreate. Every import
  passes the master gate (`lib/master-gate.ts`): all sizes are rendered and checked before it counts as the master.
- **Variants**: diverse design alternatives of the master (`lib/variants.ts`, core `diversity.ts`).
- **Motion**: the master animated (`packages/design/src/animate.ts`, `motion-treatments.ts`), or a static-to-motion
  pipeline project. "Edit this motion" turns a template motion into an editable design child (`lib/motion-edit.ts`).
- **B-roll** and **UGC**: `localized-broll` and `ugc` projects derived from the ad (`POST /api/projects/:id/derive`).
  "Make B-roll" walks up to the master and feeds its still and product picture into the shot plan.

An **uploaded video ad** (`import kind=video_ad`, `lib/video-ad.ts`) has no master. It becomes the ad's Motion: a
design doc with the video fitted into each size over a blurred, dimmed copy, rendered with its own sound. Its brief
is read off the frames. B-roll from it reuses its footage.

The History panel (`/api/ads`, `lib/history.ts`) and the lifecycle strip (`/api/projects/:id/lifecycle`) are both
views over this grouping.

## Pipelines and runs

A pipeline is defined with `definePipeline` (core `node/runner.ts`) and wrapped with `asPipeline`. Stages:

1. **analyze**: LLM/vision calls read the inputs. Static-to-motion: layer analysis, OCR, segmentation, copy from the
   image. B-roll: reference structure or a planned shot list (`broll-plan.ts`, `structured.ts`). UGC: script and
   storyboard.
2. **generate**: media via core `generate()`. Only missing or invalidated assets are produced.
3. **compose**: copy the template to `build/<slug>/`, copy brand and bound assets in, resolve variables
   (`composition.variables` ← `aspect_overrides` ← bindings ← brand colours), zip a bundle. Static-to-motion also
   plans legibility per aspect here (core `legibility.ts`).
4. **render**: one render per aspect (below).
5. **review**: QA (below).

The studio side (`apps/studio/lib/runs.ts`) starts a run, calls `pipeline.run(m, {stage})` stage by stage, saves the
manifest after each, appends events to `runs/<run_id>.jsonl`, and publishes `progress`, `manifest` and `done` SSE
events on `GET /api/projects/:id/events`. Aborts are honoured between fal calls. `lib/backend.ts` picks the real
pipelines or the mocks (`RIPPLE_BACKEND=mock`).

Design projects bypass the pipeline stages: a run validates the design doc, compiles and renders it, and runs the
free layout check. No fal calls.

## Generation and the cache

`generate(req, ctx)` in `packages/core/src/node/fal.ts`:

1. Resolve the endpoint (pipeline `models.json` override, then `RIPPLE_MODEL_<TASK>`).
2. Compute `input_hash = sha256(endpoint_id + "\n" + canonicalJson(input))`. Keys starting with `_` are hashed but
   stripped before the request.
3. **Lineage reuse**: if this project has a newer regeneration of the same request (same input apart from seed /
   `_nonce`), use its seed so later runs keep the regenerated result (`lineageInput`).
4. **Cache lookup**: manifest assets with that hash, then `data/cache/<hash>.json` (shared across projects). A hit
   copies the result (APFS clone) with `cache_hit: true`. No fal call.
5. Otherwise call fal through the queue, write a provisional cache entry, download the output into the project,
   probe media duration, record cost.

Local files are uploaded to fal storage once and cached by sha256 (`data/cache/uploads/`).

**Invalidation** (contracts section 3): each asset lists `depends_on` keys such as `params.market`,
`brief.approved_copy.headline`, `scene:s2` or `asset:<id>`. A PATCH computes changed keys
(`changedDependencyKeys`) and marks matching assets `invalidated`, transitively. The next generate rebuilds only
those. Composition-only edits (copy bound as variables, brand, layout, sizes) never invalidate generated assets.

**Regenerate** (`regenerateAsset`): new seed or `_nonce`, new asset with `parent_asset_id`, old one `superseded`,
bindings repointed, dependants invalidated. Policy (`packages/core/src/policy.ts`, `canRegenerate`) refuses
analyze-stage outputs, uploads, local derivations and mock assets.

**Rerun** (`POST /run {fresh: true}`): runs the whole pipeline inside a "fresh" scope where every `generate()`
call gets a new seed / `_nonce` and skips the cache, linked as a regeneration so later runs keep it.
**Re-render** runs only compose + render and is free.

## Design docs (V2)

`packages/design/src/design.ts` defines `campaign-design-v1`: a declarative ad made of layers (`text`, `image`,
`video`, `shape`; each with a role such as `headline`, `cta`, `logo`, `plate`) with boxes in percent of the frame, styles from a whitelisted grammar, entrance/exit and
keyframes in seconds, and audio tracks. LLMs write this JSON, never HTML.

```
design.ts (zod schema)
   │  resolveSize(design, aspect)        reflow.ts: auto layout for 9:16 / 4:5 / 1:1 (/16:9),
   │                                     then design.sizes[aspect] per-size overrides
   ▼
design-compile.ts  ──►  Hyperframes HTML (validated values only, escaped text)
   │
   ▼
core node/design-bundle.ts  ──►  build/<slug>/ + bundle zip  ──►  render
```

- Edits are typed ops (`design-ops.ts`: `setText`, `setStyle`, `setBox`, `replaceSrc`, `setTiming`, `addLayer`,
  `setAudio`, ...), applied by `applyDesignOps`. Each edit is one undo step (`/design/undo`, `/design/redo`).
- Per-size editing writes overrides into `design.sizes[aspect]`; untouched layers keep following the master.
- `import-svg.ts` turns a Figma SVG into layers; `apps/studio/lib/design-import.ts` turns a static image into a
  design via the static-to-motion analysis (`pipelines/static-to-motion/src/to-design.ts`).
- `archetypes.ts` is a library of static ad layouts (each in three sizes) used by competitor recreate.
- `hf-bridge.ts` and the vendored runtime in `vendor/` power the in-browser editor preview.

## Rendering

Core `render(bundle, opts, ctx)` (`packages/core/src/node/render.ts`) picks a backend from `ctx.backend`, else
`RIPPLE_RENDER`, else `local`:

| Backend | What runs | Notes |
|---|---|---|
| `local` (default) | `npx hyperframes@0.9.13 render <build> -c <root> --variables-file ...` on this machine | Free. Needs ffmpeg and ~1 GB free disk. |
| `agent` | Uploads the bundle and asks the fal Agent sandbox to run the same render | Needs `FAL_AGENT_KEY` or `FAL_KEY`. |
| `endpoint` | The fal serverless render app in `endpoint/` via the queue | Needs the app deployed and `RIPPLE_MODEL_RENDER` set. |

There is no automatic fallback between backends. A render with the same backend, bundle hash and input is reused.
Template renders pick the root file per aspect (`index.html`, `index-4x5.html`, `index-1x1.html`). Bundles carry
everything (no network in the renderer); limits and allowed file types are in contracts section 6.

## QA

The review stage (`packages/core/src/node/review.ts`) checks the newest render of each aspect:

1. frames every 0.5 s plus the workflow's key beats (ffmpeg);
2. free checks: text contrast against what is actually behind it, ink-vs-backing colours, and a headless layout
   check (`hyperframes inspect`, `layout-qa.ts`: text that does not fit, off-frame, over the product or logo);
3. vision QA on contact sheets through fal's OpenRouter vision endpoint (rubric `qaPrompt` in `qa.ts`), cached by
   input hash;
4. static-to-motion only: one automatic fix for a high-severity legibility issue (stronger backing, re-render).

QA results live on `RenderRecord.qa`. QA never fails a run. `RIPPLE_QA` selects `off` / `contrast` / `full`
(`run.sh` sets `off`). By default QA does not block anything; `RIPPLE_QA_BLOCKS=1` makes blocking issues stop
Approve and derive unless overridden, and `NEXT_PUBLIC_RIPPLE_SHOW_QA=1` shows verdicts in the UI.

## Chat and prompt edits

**Chat** (`lib/chat.ts`, `lib/chat-actions.ts`): a message plus a compact project summary goes to fal's
`openrouter/router`. The reply must be one of a fixed set of actions (`set_copy`, `set_brief`, `set_option`,
`regenerate_asset`, `set_aspects`, `run`, ...). It is validated against the project and registry, priced with the
invalidation rules (paid regeneration vs free re-render) and stored as a proposal. Apply
(`POST /chat/:msgId`) executes it through the same code paths as the UI.

**Prompt edits on design projects** (`lib/design-edit-plan.ts` plans, `lib/design-edit.ts` executes): an LLM turns
a prompt about a selection into a typed intent, routed deterministically:

| Target | Becomes | Cost |
|---|---|---|
| text, style, layout, visibility | design ops | free |
| logo + quality request | brand logo file swap (or upscale) | free / small |
| image layer | image edit of the layer source (`fal-ai/nano-banana-pro/edit`) → `replaceSrc` | paid |
| background region | masked edit of the plate | paid |
| video layer | image-to-video regenerate with the note | paid |
| audio | existing regenerate path with the note | paid |

Proposals show their cost and run only on `POST /design/edit/apply`.

## Competitor ad recreate

`POST /api/projects/import?kind=reference_ad&brand_id=<brand>&line=<copy line>...` (brand required;
`lib/reference-recreate.ts`, planning in `reference-plan.ts` and `reference-design.ts`). The goal is a new
on-brand design inspired by the reference's idea, not a trace of its layout.

1. Normal static import reads the competitor ad into layers (kept only as the thing not to copy).
2. **Audit** (vision LLM): competitor names, the idea (hook, angle, offer, proof) and the design grammar. No
   coordinates.
3. **Design plan** (text LLM): picks a layout archetype from a different family than the reference, a look built
   only from brand tokens, copy for the archetype's slots (user lines verbatim), and a picture brief. Validated in
   code, revised once, then enforced (brand colours, names scrubbed).
4. **Picture**: a freshly generated plate per aspect from the brief (never an edit of the competitor's image);
   a deterministic brand plate if generation fails. Logo from the brand's files.
5. **Layout**: `buildArchetypeDesign` builds the 4:5 master plus 9:16 and 1:1 overrides with brand fonts.
6. **Checks**: trace check (layout overlap with the reference + a vision judge) triggers one redesign with another
   archetype; a vision check for surviving competitor content; then the master gate with one repair pass.

Status is in `params.reference.status`: `analyzing` → `recreating` → `done` | `needs_work` | `failed`. LLM
replies are cached under `data/cache/reference-recreate/`.

## Brands and options

- Brand presets: built-in `rippling` (`packages/compositions/brand/`) and `none`; user brands under
  `data/config/brands/<id>/` (`lib/brands.ts`, `/api/brands`). Uploaded logos are sanitised and an inverse is made;
  `/api/brands/palette` proposes a palette from a static or logo. A project keeps a snapshot of its brand.
- Options: `WORKFLOW_DEFS` in `lib/registry.ts` declares inputs and option groups per workflow; user-added options
  are stored in `data/config/options.json`. B-roll markets added by users get an LLM-drafted preset (city, language,
  currency, setting, localized copy) that the user edits before saving.

## API routes

All under `apps/studio/app/api/`. Errors are `{error: {type, message}}` with 400/403/404/409/413/415/422/500.

| Route | Methods | Purpose |
|---|---|---|
| `/api/projects` | GET, POST | List projects; create from declared inputs. |
| `/api/projects/import` | POST | Import `figma_svg`, `static_image`, `reference_ad` or `video_ad` (raw body + `?kind=`, or JSON with `upload_sha`). |
| `/api/projects/:id` | GET, PATCH | Read; patch brief/brand/params/composition/scenes with invalidation. |
| `/api/projects/:id/run` | POST | Start a run `{stage?, aspects?, fresh?}`; 409 if one is active. |
| `/api/projects/:id/events` | GET | SSE: `progress`, `manifest`, `done`, `chat`, `design`; replays the last run. |
| `/api/projects/:id/assets/:assetId/regenerate` | POST | Regenerate one asset, then compose + render. |
| `/api/projects/:id/files/...` | GET | Project files (assets, renders, thumbnails); traversal rejected. |
| `/api/projects/:id/inputs/:key` | PUT, DELETE | Set or clear a comparison input in place. |
| `/api/projects/:id/archive` | POST | Move the project to `data/archive/`. |
| `/api/projects/:id/approve` | GET, POST, DELETE | Approval state; approve; take it back. |
| `/api/projects/:id/lifecycle` | GET | The ad's lifecycle nodes and derive costs. |
| `/api/projects/:id/derive` | GET, POST | Estimate / make Motion, B-roll or UGC from this ad. |
| `/api/projects/:id/master-gate` | GET, POST | Gate status; re-run the gate. |
| `/api/projects/:id/variants`, `/variants/apply` | GET, POST / POST | Propose diverse variants; apply a proposal. |
| `/api/projects/:id/rebuild` | POST | Make a B-roll project that follows the user's own video. |
| `/api/projects/:id/understanding` | GET, POST | Price of / run the cached vision read of the ad. |
| `/api/projects/:id/copy-requirements` | GET | Required copy fields of the project's template. |
| `/api/projects/:id/creator`, `/creator/candidates` | GET, POST / POST | UGC creator: set who speaks; generate candidate portraits. |
| `/api/projects/:id/chat`, `/chat/:msgId` | GET, POST / POST | Chat thread and message; apply or dismiss a proposal. |
| `/api/projects/:id/design/ops` | GET, PATCH | Read the design doc; apply typed ops. |
| `/api/projects/:id/design/edit`, `/design/edit/apply` | GET, POST / POST | Prompt-edit proposal; apply it. |
| `/api/projects/:id/design/undo`, `/design/redo` | POST | Undo / redo one edit. |
| `/api/projects/:id/design/sizes` | POST | Give the project every size. |
| `/api/projects/:id/design/editable` | POST | "Make editable" for a static-to-motion project. |
| `/api/projects/:id/design/preview` | GET | Compiled preview HTML for a size. |
| `/api/projects/:id/design/runtime/:file` | GET | Vendored Hyperframes runtime for the preview. |
| `/api/uploads`, `/api/uploads/:file` | GET, POST / GET | Upload library (streamed, sniffed, probed); serve upload files. |
| `/api/brands`, `/api/brands/:id`, `/api/brands/:id/files`, `/api/brands/palette` | various | Brand presets, files and palette proposals. |
| `/api/brand/...` | GET | Serve user brand files. |
| `/api/options`, `/api/options/draft` | GET, POST / POST | User options; LLM draft of a market preset. |
| `/api/ads` | GET | All ads with their lifecycle nodes (History). |
| `/api/broll/samples` | GET | Previous videos that can give a new B-roll its structure. |
| `/api/fixtures/...` | GET | Read-only fixture files. |

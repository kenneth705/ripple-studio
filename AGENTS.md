# AGENTS.md: working on Ripple Studio

Guide for coding agents. Read this first, then `docs/architecture.md` for how things fit together and
`docs/contracts.md` for the normative data contracts. `README.md` covers install and features.

## Ground rules

- The app is **generic**. Inputs are uploaded, options come from the registry, each project carries its own brand.
  Never hard-code a brand, market, sample project or file name into pipeline or UI logic. Rippling is only the
  built-in example brand.
- **Keys come from the environment only** (`FAL_KEY`, `FAL_AGENT_KEY`). Never read key files, never print, log,
  write or pass a key as a command-line argument.
- **fal endpoint ids are exact strings.** Copy them from fal's model pages or schema; never guess or prepend
  `fal-ai/`. Every generated asset records the `endpoint_id` actually used.
- **Model output is data, never code.** LLMs write JSON (design docs, plans, copy) that is validated with zod and
  compiled by our code. Do not let a model emit HTML/CSS/JS that gets executed.
- **Copy rules:** generated copy, scripts and captions use only `brief.approved_copy` and claims with
  `approved: true`. UGC presenters are fictional (or uploaded with consent) and the synthetic disclosure stays on
  screen.
- **Spend is explicit.** Paid work (generation, image edits) is shown with a cost and runs only on Apply / Run.
  Copy, brand, layout and size edits must stay free (compose + render only).
- `data/` is gitignored and created at runtime. Do not commit anything under it.

## Repo map

```
apps/studio/            Next.js 16 app (App Router). UI + route handlers + server-side orchestration.
  app/api/              Route handlers (list in docs/architecture.md).
  components/           UI. components/editor/* = design editor + prompt bar.
  lib/                  Server + shared logic (see "Where to change things").
  scripts/              tsx maintenance scripts (cache-only-run.mts, import-figma.mts, ...).
  test/                 vitest suites.
packages/core/          @ripple/core: manifest schema (zod), fal client + cache, invalidation, policy, store,
                        bundle builder, render client (local / agent / endpoint), runner, QA, legibility.
packages/design/        @ripple/design: design doc schema (design.ts), ops (design-ops.ts), compiler to
                        Hyperframes HTML (design-compile.ts), reflow per size, motion presets, archetypes,
                        SVG import, editor math. Vendored Hyperframes runtime in vendor/; design skill text in skills/.
packages/compositions/  Hyperframes templates (templates/<name>/), brand kit (brand/), build + check scripts.
                        Not an npm workspace (no package.json); scripts are run with node/bash.
pipelines/static-to-motion/   @ripple/static-to-motion  (models.json at package root)
pipelines/localized-broll/    @ripple/localized-broll   (models.json at package root)
pipelines/ugc/                @ripple/pipeline-ugc      (models.json in src/)
endpoint/               Optional fal serverless Hyperframes render app (Python). Not needed to run the studio.
                        endpoint/sample-bundle/ = minimal composition used by its tests and smoke test.
fixtures/reference-ads/ Synthetic placeholder sample statics and videos offered as inputs (and used by mock + tests).
docs/                   contracts.md (normative), architecture.md.
```

npm workspaces: `packages/*`, `pipelines/*`, `apps/*`. Packages export TypeScript source directly (`main:
./src/index.ts`); Next transpiles them. Client components may import only browser-safe entry points
(`@ripple/core/schema`, `/models`, `/invalidate`, `/policy`, ...). Server code may import `@ripple/core` /
`@ripple/core/node`.

## The pipeline model

Every workflow is a `Pipeline` (contracts section 7) built with `definePipeline` from `@ripple/core/node`, with
five stages that run in order:

| Stage | Does | Paid? |
|---|---|---|
| `analyze` | LLM / vision reads the inputs: layer analysis, shot list, script. Writes `analysis`, `scenes`, text assets. | yes (cached) |
| `generate` | All media assets via `generate()`. Only missing or `invalidated` assets; cache hits are free. | yes (cached) |
| `compose` | Copies the template, binds assets to variables, resolves brand + per-aspect overrides, writes bundles. | free |
| `render` | One `RenderRecord` per aspect via core `render()`. Reuses a render with the same bundle hash. | free locally |
| `review` | QA of the newest render per aspect (contrast, layout, vision). Never fails a run. | vision ~cents |

The studio runs one stage at a time (`pipeline.run(m, {stage})`), saves the manifest and emits an SSE `manifest`
event after each. One run per project at a time (`apps/studio/lib/runs.ts`).

Design projects (`composition.template === "design"` with `manifest.design`, see `isDesignProject` in
`apps/studio/lib/runs.ts`) skip analyze/generate: a run validates the doc, compiles and renders it, and runs the
free layout check. Zero fal calls.

## Where to change things

**Add a workflow**
1. `packages/core/src/schema.ts`: add the id to `Workflow` and a params schema to `WORKFLOW_PARAMS`.
2. `packages/core/src/policy.ts`: `ANALYZE_OUTPUT_ROLES`, `GENERATION_TRIGGER_KEYS`, `SCENE_PARAM_TRIGGERS`.
3. A pipeline package under `pipelines/<id>/` (copy the shape of an existing one; default-export a `Pipeline`).
4. Wire it in `apps/studio/lib/backend.ts` (`realPipelines`) and add a mock spec in `apps/studio/lib/mock/workflows.ts`.
5. A template in `packages/compositions/templates/<id>/`.
6. A `WORKFLOW_DEFS` entry in `apps/studio/lib/registry.ts` (label, inputs, option groups, chat suggestions) and a
   seed in `SEED_PROJECTS` (`apps/studio/lib/seeds.ts`).

**Add an option group or built-in option**: `WORKFLOW_DEFS[].groups` in `apps/studio/lib/registry.ts`.
`mode: "project"` = each option is its own project; `mode: "patch"` = switch in place and let invalidation
regenerate only dependent assets. Values are validated in `lib/option-params.ts`. User-added options persist in
`data/config/options.json` (`/api/options`).

**Add or change an input**: `WORKFLOW_DEFS[].inputs` (`InputDef`: role `drives` or `comparison`, accepted types,
size and duration limits). Upload validation is in `lib/uploads.ts`; media types in `lib/media-types.ts`.

**Brands**: built-ins are `rippling` (kit in `packages/compositions/brand/brand.json`, logos, fonts) and `none`
(`packages/core/src/brand.ts`). User brands are created in the UI / `/api/brands` and stored in
`data/config/brands/<id>/` (`apps/studio/lib/brands.ts`). Brand edits re-run compose + render only. After changing
files in `packages/compositions/brand/`, run `node packages/compositions/scripts/build.mjs` then `--check`.

**Add or edit a template**: `packages/compositions/templates/<name>/`. `template.json` is the single source of truth
for variables and scene timing. Edit `index.html` (the 9:16 root) only; `build.mjs` derives `index-4x5.html` and
`index-1x1.html` and writes the variable declarations. Follow contracts section 4 (snake_case ids, `data-var-*`
bindings, bundle-relative media, no network). `broll-structure` is generated per project by
`scripts/broll-structure.mjs`.

**Change a model / endpoint**: per pipeline in `pipelines/static-to-motion/models.json`,
`pipelines/localized-broll/models.json`, `pipelines/ugc/src/models.json`. Env `RIPPLE_MODEL_<TASK>` overrides
(e.g. `RIPPLE_MODEL_IMAGE_TO_VIDEO`). `packages/core/src/models.ts` `MODELS` is intentionally `TODO`;
pipelines pass their own overrides. Studio-side endpoints: `apps/studio/lib/design-edit-plan.ts`
(`IMAGE_EDIT_ENDPOINT`, `LOGO_UPSCALE_ENDPOINT`). LLM model overrides are env vars (table below). Update the
pricing estimates next to any endpoint you change.

**Add a prompt-edit / design op**: schema in `packages/design/src/design-ops.ts` (`designOpSchema`,
`applyDesignOps`, `describeDesignOp`). Routing of a prompt to ops or paid media edits: `apps/studio/lib/
design-edit-plan.ts` (pure). Execution on Apply: `apps/studio/lib/design-edit.ts`. Compiler support:
`packages/design/src/design-compile.ts`. Add tests in `packages/design/src/*.test.ts`.

**Chat actions**: `apps/studio/lib/chat-actions.ts` (action schema, validation, pricing) and `lib/chat.ts`.

**QA**: rubric and result schema `packages/core/src/qa.ts`; the stage `packages/core/src/node/review.ts`; free
layout check `layout-qa.ts` + `node/layout-check.ts`; legibility planning `legibility.ts`. Whether QA blocks
Approve / derive: `apps/studio/lib/approval.ts`, `lib/master-gate.ts` (only with `RIPPLE_QA_BLOCKS=1`).

**Ad lifecycle / derive**: `apps/studio/lib/lifecycle.ts` (stages, `deriveProject`), `lib/history.ts`,
`lib/variants.ts`, `lib/video-ad.ts`, `lib/motion-edit.ts`. Imports: `lib/design-import.ts`,
`lib/reference-recreate.ts` (+ `reference-plan.ts`, `reference-design.ts`).

## Commands

Run vitest **from each package's own folder**. Studio tests resolve the repo root as `cwd/../..`, so running
vitest from the repo root with `--root` gives false failures.

```bash
cd apps/studio && npx vitest run              # or: npm test --workspace @ripple/studio
cd apps/studio && npx tsc --noEmit            # studio typecheck
cd packages/core && npx vitest run            # fal is mocked; RIPPLE_LIVE=1 enables one live smoke test
cd packages/design && npx vitest run
cd pipelines/static-to-motion && npx vitest run
cd pipelines/localized-broll && npx vitest run
cd pipelines/ugc && npx vitest run
node packages/compositions/scripts/build.mjs           # sync brand, derive 4:5 + 1:1 roots, validate
node packages/compositions/scripts/build.mjs --check   # validate only; exit 1 if stale
bash packages/compositions/scripts/check-all.sh        # build --check + hyperframes lint/check per root
npm run build --workspace @ripple/studio               # production build
```

Re-render existing projects without any fal calls (uses the cache only; draft quality by default):

```bash
npx tsx apps/studio/scripts/cache-only-run.mts --data data --project <id> --stages compose,render --aspects 9:16,4:5,1:1
```

`npx tsx packages/core/scripts/check-demo-cache.ts [dataDir]` checks that analyze + generate would be all cache hits.

`apps/studio/AGENTS.md` is managed by `next dev`: Next.js 16 has breaking changes; read the guides in
`node_modules/next/dist/docs/` before writing Next-specific code.

## Environment switches

| Variable | Default | Effect |
|---|---|---|
| `FAL_KEY` | unset | fal key for all generation and LLM calls. |
| `FAL_AGENT_KEY` | `FAL_KEY` | Only for `RIPPLE_RENDER=agent`. |
| `RIPPLE_BACKEND` | real | `mock` = mock pipelines in `apps/studio/lib/mock/`, no fal calls. |
| `RIPPLE_RENDER` | `local` | `local` (Hyperframes CLI here), `agent` (fal Agent sandbox), `endpoint` (fal render app). No fallback between them. |
| `RIPPLE_RENDER_QUALITY` | `standard` | `draft` / `standard` / `high`. |
| `RIPPLE_DATA_DIR` | `<repo>/data` | Where projects, uploads, config and cache live. |
| `RIPPLE_ROOT` | repo root | Repo root (set by `run.sh`). |
| `RIPPLE_QA` | `full` in code, `off` via `run.sh` | `off` / `contrast` (free checks only) / `full` (adds vision). |
| `RIPPLE_QA_LAYOUT` | on | `off` skips the headless layout check. |
| `RIPPLE_QA_AUTOFIX` | on | `off` = report only (static-to-motion otherwise auto-fixes once). |
| `RIPPLE_QA_FORCE` | unset | `1` re-reviews renders that already have QA. |
| `RIPPLE_QA_MODEL` | pipeline vision model | Vision model for QA. |
| `RIPPLE_QA_BLOCKS` | unset | `1` = blocking QA issues block Approve and derive (needs `override`). |
| `NEXT_PUBLIC_RIPPLE_SHOW_QA` | unset | `1` shows QA verdicts in the UI (build-time for the client). |
| `RIPPLE_STEP_GATE` | unset | `1` = in step mode, a stage must be approved before the next is derived. |
| `RIPPLE_MODEL_<TASK>` | unset | Override a pipeline endpoint, e.g. `RIPPLE_MODEL_IMAGE_EDIT`. |
| `RIPPLE_STUDIO_CHAT_MODEL`, `RIPPLE_STUDIO_LLM_MODEL`, `RIPPLE_DESIGN_EDIT_MODEL`, `RIPPLE_UNDERSTAND_MODEL`, `RIPPLE_RECREATE_DESIGN_MODEL`, `RIPPLE_RECREATE_COPY_MODEL`, `RIPPLE_RECREATE_VISION_MODEL`, `RIPPLE_DIVERSITY_MODEL`, `RIPPLE_DIVERSITY_JUDGE_MODEL` | per code | LLM model ids routed through fal's OpenRouter endpoints. |
| `RIPPLE_IMPECCABLE` | on | `off` skips the advisory design-quality check in competitor recreate. |
| `RIPPLE_STM_TEMPLATE_DIR` | template folder | Alternative static-to-motion template. |
| `HYPERFRAMES_FFMPEG_PATH`, `HYPERFRAMES_FFPROBE_PATH` | `ffmpeg`, `ffprobe` | Tool paths. |

## Gotchas

- **Hyperframes is pinned to `hyperframes@0.9.13`** (`HYPERFRAMES_VERSION` in `packages/core/src/node/render.ts`,
  also in `check-all.sh` and `layout-check.ts`). Change all of them together, and re-check templates.
- **Hyperframes refuses renders with under ~1 GB free disk.** Renders, bundles and cache files add up; git
  worktrees with their own `node_modules` cost ~700 MB each.
- **Cache semantics:** `input_hash = sha256(endpoint_id + "\n" + canonicalJson(input))`. Same input = same result,
  shared across projects (`data/cache/`). Input keys starting with `_` (e.g. `_nonce`) are hashed but not sent.
  Regenerate changes the seed or `_nonce` and links the new asset via `parent_asset_id`; later runs reuse that
  regenerated result (`lineageInput`). Rerun (`fresh: true`) does this for every fal call in the run.
- **Composition-only changes must never trigger generation.** If your change makes a copy or brand edit call fal,
  it is a bug. Use narrow dependency keys (`params.market`, not `params`) in `depends_on`.
- **Mock assets** (`endpoint_id: mock/...`) cannot be regenerated on fal; a real Generate must replace them.
- **Agent worktrees have no `data/`.** Pass `RIPPLE_DATA_DIR=<main checkout>/data` when running there.
- **Pipelines must be pure:** return a new manifest; the caller persists. Failed stages hand back their partial
  manifest on `e.manifest` so paid work is not lost.
- **Bundles have no network.** Media variables are bundle-relative paths (`assets/gen/<id>.<ext>`), never URLs.
- After merges that touch brand assets, run `build.mjs` then `build.mjs --check`.
- `next-env.d.ts` and `package-lock.json` churn often; restore them before merging if they block.
- Writes to manifests are atomic (tmp + rename) via the store; do not write `manifest.json` by hand from the app.

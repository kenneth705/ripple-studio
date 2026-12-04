# apps/studio — Ripple Creative Studio

Next.js 16 (App Router, Turbopack) + TypeScript. One studio for three registry-driven workflows (Static → Motion,
Localized B-roll, Talking Head / UGC). There are no workflow tabs: the open project decides the workflow, and the
last-opened project is remembered per viewer (localStorage `ripple-project-last`). **+ New** ("Start an ad") picks the
workflow for a new project; the History panel lists every ad and its lifecycle versions. Dark by default, light/dark
toggle.

## Layout (fits the window, no page scroll at 1280×800 and up)

- **Left: setup**, tabbed (Setup · Script (UGC) · Copy · Brief). Setup holds the workflow's option dropdowns, the
  reference picker and aspects. Unsaved text edits show a Save / Revert bar at the bottom of the panel.
- **Center: outputs.** Run bar (4 stages · cost · Run), the reference-vs-renders stage with the synced Play all /
  sound transport, then two disclosures, closed by default and remembered per viewer: **Assets (n)** and
  **Render history (n)** (render list + run log). Opening one scrolls the center column, never the page.
- **Right: Chat**, full height (see below).

## Options and workflows are data (`lib/registry.ts`)

Each workflow lists option groups (`treatment`, `market`, `format`): label, built-ins, and how switching works —
`mode: "project"` (each option is its own project: switching opens the sibling, or creates it and Run generates it)
or `"patch"` (switch in place; core invalidation regenerates only dependent assets). Every group renders as a
dropdown with **+ Add …**:
- treatments / formats: name + description + one built-in *profile* (`profiles`). Stored params:
  `treatment_profile` / `treatment_note` (`format_profile` / `format_note`); pipelines render with the profile and
  append the note to their prompts (`motionProfile()` / `ugcFormatProfile()` in core).
- markets: an LLM (fal `openrouter/router`, model from localized-broll's models.json) drafts a preset — city,
  language, currency, locale, setting hints, localized copy — that the user edits before saving; stored as
  `market_preset` and read by the pipeline when the market is not built in.
User-added options persist in **`data/config/options.json`** (`GET/POST /api/options`, `POST /api/options/draft`).
Every create / PATCH validates option values against the registry (`lib/option-params.ts`).

**Add a workflow:** (1) add its id to `Workflow` + the policy maps in `packages/core` (schema, `ANALYZE_OUTPUT_ROLES`,
`GENERATION_TRIGGER_KEYS`, `SCENE_PARAM_TRIGGERS`); (2) its pipeline in `lib/backend.ts`; (3) its template under
`packages/compositions/templates/<id>`; (4) a `WORKFLOW_DEFS` entry (label, option groups, chat suggestions) and a
seed brief in `lib/seeds.ts`. The New dialog, dropdowns, compare view and chat pick it up from there.

## Inputs, uploads and projects

**A workflow declares its inputs** in `WORKFLOW_DEFS[].inputs` (`InputDef`, `lib/registry.ts`):

```ts
{ key: "source", label: "Reference static", role: "drives", required: true,
  referenceRole: "source_static", param: "source_reference_id",
  accept: ["png", "jpeg", "webp"], maxBytes: 20 * MB, minSide: 300, maxSide: 8192,
  hint: "…", fixtures: FIXTURE_STATICS }
```

- `role: "drives"` — the pipeline is built from it (Static → Motion's static; Localized B-roll's reference video, whose shots,
  timing, camera moves and text beats the market cut follows; an upload also sets `copy_from_source`). Replacing it **starts a new project**;
  the server refuses (409 `starts_new_project`) any PATCH that would swap it under existing paid assets.
- `role: "comparison"` — shown next to the renders only (UGC "Reference ad": video or still, optional; comparison-only for
  now). B-roll projects made before the reference drove the cut keep their `comparison_reference` and the fixed template.
  Set / cleared in place (`PUT|DELETE /api/projects/:id/inputs/:key`); regenerates nothing.
- `accept` uses the media table in `lib/media-types.ts` (png, jpeg, webp, mp4, mov, webm); `maxBytes`, `minSide`,
  `maxSide`, `maxDurationS` are enforced by the client (early message) and the server (authoritative).
- `fixtures` are offered in **Recent** next to the user's uploads.

The setup panel renders one card per input (`components/InputCards.tsx`), the New project dialog one drop zone per
input (`components/NewProjectDialog.tsx`); nothing about a specific input is hard-coded in the UI.

**Uploads** (`lib/uploads.ts`, `POST /api/uploads?workflow=&input=`): the raw file is the request body (streamed, never
buffered; `x-file-name` header is display-only). The server sniffs the real type from magic bytes (a `.txt` renamed
`.png` is a 415), aborts the stream the moment the byte cap is crossed (413), probes with ffprobe (dimensions with
rotation, duration, container must agree with the sniffed type) and decodes a 320 px thumb (+ a poster frame for
videos) to prove the file is sound (422 otherwise). Files land atomically in the content-addressed library
`data/uploads/<sha256>.<ext>` (+ `.json`, `.thumb.jpg`, `.poster.jpg`), read-only; the same bytes twice are one entry.
`GET /api/uploads/<file>` serves only names matching that pattern.

**Projects:** `POST /api/projects` with `{workflow, name?, params, inputs: {<key>: {upload: sha256} | {fixture: id}},
aspect_ratios?}` (no `brief`) creates a project from the declared inputs. Uploads are cloned (APFS clone) into
`data/projects/<id>/inputs/<sha256>.<ext>`; the brief reference is `{id: "upload-<sha16>", url: "inputs/<sha256>.<ext>",
media: {sha256, width, height, …}}`. A different file is a different reference id, url, fal upload (core `uploadFile`
caches by sha256) and therefore different input hashes: nothing stale can be reused. Nothing goes to fal storage until
a stage needs the file (STM analyze → upscale; the fal URL is in that asset's input and `analysis.source.source_url`).
An uploaded static starts with brand-default copy and `params.copy_from_source: true`: the analyze stage fills
`brief.approved_copy` from the copy it reads off the image, once (typing copy before the first run turns it off).
Big statics are upscaled to ~2400 px on the long side (the fixtures keep 4x and their cache keys).
Reference urls are validated everywhere (`fixtures/…` without traversal, `inputs/<sha256>.<ext>`, or https).
Rename = PATCH `name`. **Archive** = `POST /api/projects/:id/archive`: the folder moves to
`data/archive/<id>--<timestamp>/` (with `archived.json` and its restore command); nothing is deleted. Projects pinned
in `demo.config.json` (`default_projects`, empty by default) and projects with an active run can't be archived.

**Brands:** `GET/POST /api/brands` (list; create `{name, from?}`), `GET/PUT /api/brands/:id` (user brands only;
built-ins `rippling` / `none` are read-only, 403), `POST /api/brands/:id/files?kind=logo|logo_inverse|font[&name=]`
(raw body ≤ 5 MB, sniffed: PNG/WebP re-encoded + trimmed, SVG sanitised by core `sanitizeSvg` and test-rasterised,
WOFF2/WOFF/TTF/OTF; a logo also writes its white inverse; names are content-addressed so project snapshots keep their
bytes), `POST /api/brands/palette` `{project_id}` (reference static) or `{logo}` → deterministic `extractPalette`
proposal. `GET /api/brand/brands/<id>/<file>` serves user brand files (SVGs with a no-script CSP). A PATCH whose
`brand` is a complete Brand replaces the project's brand (partial = merge, e.g. tone); copy that only repeated the old
brand's tagline / website is cleared (`lib/brand-change.ts`) without invalidating anything. New projects:
`brand_id` in the body, default `none` for an uploaded driving input, else `rippling`. Library code: `lib/brands.ts`.
UI: the **Brand** tab (`components/BrandPanel.tsx`, styles `app/brand.css`).

**UI:** **+ New** starts an ad; the **History** panel lists all ads grouped by lineage (search, pins marked, Rename /
Archive). Drop, browse or paste (⌘V) a static on the Setup tab's reference card to start a new project with it;
Recent opens the project that already uses a static, or starts one.

## Chat (`lib/chat.ts`, `lib/chat-actions.ts`, `components/ChatPanel.tsx`)

Per-project thread in `data/projects/<id>/chat.json`. A message goes to `openrouter/router` on fal (Claude Sonnet 5 by
default, `RIPPLE_STUDIO_CHAT_MODEL` to override; the model id is recorded on each reply) with a compact project
summary (brief, copy, options, scenes, asset ids + roles, latest renders) and the allowed actions: `set_copy`,
`set_brief`, `set_tone`, `set_claim`, `set_localized_copy`, `set_line`, `set_option`, `add_option`,
`regenerate_asset` (with a prompt note), `set_aspects`, `run`. The reply is validated against the project and
registry, priced with core's invalidation rules (paid regeneration vs free re-render) and shown as a proposal card.
**Nothing runs until Apply.** Apply runs server-side through the same operations as the UI (PATCH, regenerate, run),
streams notes into the thread over the project SSE (`chat` events) and the new render lands in the stage.
`RIPPLE_BACKEND=mock` answers with a deterministic stand-in (shortens the headline). Tests: `npm test -w apps/studio`.

## Run

```bash
./run.sh                                     # from the repo root: checks node/ffmpeg, installs deps, http://localhost:3100
RIPPLE_BACKEND=mock ./run.sh                 # no fal calls (mock pipelines)
npm run build --workspace @ripple/studio
```

All three workflows run the real pipelines: fal generation, then a **local Hyperframes render**
(`npx hyperframes@0.9.13`, the default). `RIPPLE_RENDER=agent` renders in the **fal Agent sandbox** instead (no
fallback: an HTTP 429 shows a usage-limit message). Needs `ffmpeg`/`ffprobe` on PATH (probes and thumbnails).

| Env | Default | What |
|---|---|---|
| `FAL_KEY` | (none) | fal generation; set it in your environment (e.g. from your secrets manager) |
| `FAL_AGENT_KEY` | `FAL_KEY` | only for `RIPPLE_RENDER=agent`; needs the AGENT permission preset |
| `RIPPLE_RENDER` | `local` | `local` (Hyperframes CLI on this machine, default); `agent` (fal Agent sandbox, opt-in) or `endpoint` (the optional fal render app in `endpoint/`) |
| `RIPPLE_RENDER_QUALITY` | `standard` | `draft` / `standard` / `high` |

Render chips come from `RenderRecord.backend`: "Hyperframes render" for `local` (and older records with no backend
field), "fal Agent render" (tooltip and note: Rendered with Hyperframes in the fal Agent sandbox) for `agent`, "fal
endpoint" for `fal`. While rendering, the Render stage reads "Rendering with Hyperframes · N%".
Data lives in `<repo>/data/` (gitignored): `data/projects/<id>/` per contracts §8, `data/cache/` shared across projects.
Override with `RIPPLE_DATA_DIR` / `RIPPLE_ROOT`. On first load the studio opens the viewer's last project, else a
pinned project (`demo.config.json`), else the newest project, else seeds a new Static → Motion project from
`lib/seeds.ts` (a fresh seed generates everything on Run).

## Layout

| Path | What |
|---|---|
| `app/api/...` | Route handlers exactly as `docs/contracts.md` §8 (+ read-only `/api/fixtures/*` for reference thumbnails) |
| `lib/backend.ts` | **Adapter swap point** — pipeline per workflow + default brand |
| `lib/mock/` | Mock `Pipeline` implementations (`pipeline.ts` engine, `workflows.ts` per-workflow specs, `media.ts` ffmpeg) |
| `lib/store.ts` | File-backed manifests, atomic writes |
| `lib/runs.ts` | One-run-per-project registry, `runs/<run_id>.jsonl`, event bus for SSE |
| `lib/projects.ts` | Create / PATCH with `changedDependencyKeys` + `invalidateAssets` from `@ripple/core` |
| `components/` | UI: `Studio` (shell), `LeftPanel` (setup tabs), `OptionSelect` + `AddOptionDialog`, `StatusBar` (run bar), `Preview` + `SyncedPlayers` (Play all), `Disclosure`, `AssetInspector`, `RightPanel` (render history + run log), `ChatPanel` |
| `lib/registry.ts`, `lib/options.ts`, `lib/option-params.ts` | Workflow + option registry, user options store, param resolution |
| `lib/chat.ts`, `lib/chat-actions.ts`, `lib/impact.ts`, `lib/llm.ts` | Chat thread + apply, action schema / validation / pricing, generation-cost estimates, fal LLM call |

The server runs every stage as `pipeline.run(m, {stage})` so it can persist and emit an SSE
`manifest` event after each stage. Regenerate = `pipeline.regenerateAsset` → compose → render.

The mock honours the real rules: input hashing (`inputHash`), a shared cache (switching a market
back is all cache hits), `depends_on` invalidation, regenerate lineage (`parent_asset_id`,
superseded versions), and render reuse by bundle hash. Endpoint ids are `mock/<task>` and
renders are flagged "Mock render" in the UI and header.

## Backend wiring

`lib/backend.ts` maps each workflow to its pipeline package (`@ripple/static-to-motion`, `@ripple/localized-broll`,
`@ripple/pipeline-ugc`), created with the studio's `DATA_DIR`; `RIPPLE_BACKEND=mock` switches back to `lib/mock/`.
Those packages are in `transpilePackages` (`next.config.ts`); `sharp`, `yauzl`, `yazl` stay server-external.

Studio-side behaviour on top of contracts §8:
- `PATCH /api/projects/:id` also takes `scenes: [{id, params}]` (merged into `scene.params`, invalidates `scene:<id>` only).
  The UGC Script tab's "Spoken lines" fields use it, so one edited line regenerates that beat's voice, transcript and clip.
- A B-roll market switch without explicit `localized_copy` applies the pipeline's market preset (lower third, prompt bar,
  checklist header) while keeping user-entered keys.
- Local renders store `file://` URLs; `browserUrl()` (`lib/seeds.ts`) maps them to `/api/projects/<id>/files/<path>`
  for preview, history thumbnails and downloads. https URLs (endpoint renders) pass through.

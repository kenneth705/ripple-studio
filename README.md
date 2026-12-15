# Ripple Studio

**Snapshot: December 4, 2026**

Ripple Studio is a creative studio for ads. You give it an ad (a static image, a Figma frame, a video, or a
competitor's ad) plus a brand. It makes an editable master ad, then motion versions, localized B-roll and
UGC-style talking-head videos from it, in three sizes (9:16, 4:5, 1:1).

- Media is generated on [fal](https://fal.ai) (image, video, voice, music and LLM endpoints).
- Videos are rendered with [Hyperframes](https://www.npmjs.com/package/hyperframes) (HTML compositions to MP4),
  locally by default.
- The app is a Next.js 16 studio backed by plain files on disk. There is no database.

Rippling is the example brand used in the built-in brand kit and samples. The app itself is generic: inputs are
uploaded, options are data-driven, and every project carries its own brand.

## Quick start

### Prerequisites

| Tool | Why |
|---|---|
| Node.js 22 or newer, with npm | The studio and all packages. `run.sh` refuses older Node. |
| `ffmpeg` and `ffprobe` on `PATH` | Probing uploads, thumbnails, frame grabs for QA (`brew install ffmpeg` on macOS). |
| Network access to npm on first render | Renders run `npx hyperframes@0.9.13`, which is fetched on first use and drives its own headless Chrome. |
| ~1 GB free disk, or more | Hyperframes refuses to render when free disk space is under about 1 GB. Projects and caches grow over time. |
| A fal API key in `FAL_KEY` | Any real generation. Not needed with `RIPPLE_BACKEND=mock`. |

Python is not needed to run the studio. A Python virtualenv is only used for `endpoint/` (an optional fal
serverless render app, see `endpoint/README.md`).

### Install and run

```bash
npm install                      # npm workspaces: packages/*, pipelines/*, apps/*
export FAL_KEY=...               # or inject it per process with your secrets manager
./run.sh                         # http://localhost:3100
```

`run.sh` checks Node, npm, ffmpeg and ffprobe, runs `npm install` on first use, then starts `next dev` in
`apps/studio`. It warns (but still starts) if `FAL_KEY` is missing.

Useful variants:

```bash
RIPPLE_BACKEND=mock ./run.sh     # no fal calls: mock pipelines, placeholder media, "Mock render" labels
PORT=3200 ./run.sh               # another port
RIPPLE_QA=full ./run.sh          # turn render QA back on (run.sh defaults RIPPLE_QA=off for speed)
RIPPLE_RENDER_QUALITY=draft ./run.sh
```

`.env.example` lists the variables. Set `FAL_KEY` in your environment (e.g. from your secrets manager);
`.env` files are gitignored. Never commit a key to the repo.

### Where data goes

Everything the app makes lives in `data/` at the repo root (gitignored, created at runtime): projects, uploads,
user brands, user options and the generation cache. Set `RIPPLE_DATA_DIR` to put it elsewhere. A fresh clone starts
with no projects. `fixtures/reference-ads/` holds synthetic placeholder sample ads (grey stills and test-card
videos) so the sample pickers, mock backend and tests work; swap in your own samples there.

## Feature tour

### The ad lifecycle

Every project belongs to an ad. The lifecycle strip at the top of the studio shows its stages:

1. **Master**: an editable design (layers, copy, brand) imported from a static image or a Figma SVG, or
   recreated from a competitor ad. Each import is rendered in all sizes before it counts as the master.
2. **Motion**: the master animated (several motion treatments), still editable layer by layer.
3. **B-roll**: a localized video cut, either from the master, from a reference video's structure, or from
   your own footage.
4. **UGC**: a scripted talking-head video with a fictional or uploaded (with consent) creator.

Each derived project records its parent, so the History panel groups all versions of one ad together.
An uploaded video ad skips the master: it becomes the ad's Motion directly (fitted into every size over a
blurred fill, with its own sound).

### Workflows

There are three pipelines. The open project decides which one runs.

| Workflow | What it makes | Options |
|---|---|---|
| `static-to-motion` | A static ad into motion. Reads the copy, product and logo off the image, cuts out layers, animates them. | Treatment: `subtle`, `product`, `reinterpretation`, or your own |
| `localized-broll` | A B-roll video in a market's setting and language, following a reference cut or a planned shot list. | Market (three built-in examples, or add one; an LLM drafts its preset) |
| `ugc` | A talking-head or skit video scripted only from approved copy and claims, with an on-screen synthetic disclosure. | Format: `2015-vs-2026`, `direct-to-camera`, `creator-with-broll` |

### Editor

Design projects open in a layer editor. You can move, resize and restyle layers, change text, and edit each size
separately (every size is reflowed automatically from the master design, and you can override any layer per size). A prompt bar takes
plain-language edits on a selection:

- text, style and layout edits are free and instant;
- image layers go to an image-edit model, background regions to a masked edit;
- video and audio layers are regenerated with your note.

Paid edits are shown as proposals with a cost. Nothing runs until you click Apply. Each edit has one undo.

### Chat

Each project has a chat panel. It can change copy, brief, tone, options and sizes, regenerate an asset with a
note, or start a run. Replies come back as proposals with a cost; they run only on Apply.

### Import

- **Static image** or **Figma SVG**: becomes an editable master. Copy, brief and brand colours are prefilled
  from the frame; anything you type is never overwritten later.
- **Video**: becomes the ad's Motion (see above), or a reference for B-roll.
- **Competitor ad**: pick a brand, drop the competitor's static. The studio audits the idea behind the ad,
  then builds a new on-brand design from a layout archetype, a freshly generated picture, your brand's colours,
  fonts and logo, and new copy with competitor names removed. It checks the result is not a trace of the
  original's layout.

### Run, Rerun and Re-render

- **Run / Generate** runs the pipeline stages that are missing or stale. Generation is cached by input, so
  anything already made is reused for free.
- **Rerun** (shown once a project is rendered) generates every fal asset again with new seeds and no cache, for
  when the last generation came out badly. It costs about as much as the first run.
- **Re-render** only re-renders the current composition. It is free (local Hyperframes) and makes no fal calls.

Copy, brand and layout edits only need a re-render. Changing inputs that feed generation (for example the
market) marks just the dependent assets for regeneration.

### Review

Projects can be approved (Approve sits next to Render). Approval is a marker by default. With
`RIPPLE_STEP_GATE=1`, an ad in step mode (`params.review_mode = "step"`) cannot derive its next lifecycle stage
until the previous one is approved. A review stage can check renders for contrast, layout and (with a vision
model) legibility and logo problems. It is off by default in `run.sh`, and its verdicts are hidden in the UI
unless `NEXT_PUBLIC_RIPPLE_SHOW_QA=1`.

## Documentation

| File | For |
|---|---|
| [`AGENTS.md`](AGENTS.md) | Coding agents (and humans) changing the code: repo map, where to make common changes, tests, gotchas. |
| [`docs/architecture.md`](docs/architecture.md) | How it works: data model, pipeline stages, cache, design docs, rendering, QA, edits, API routes. |
| [`docs/contracts.md`](docs/contracts.md) | The normative contracts: manifest fields, cache rule, invalidation, template conventions, bundle rules. |
| [`apps/studio/README.md`](apps/studio/README.md) | Studio details: registry, inputs and uploads, brands, chat, backend wiring. |
| [`packages/core/README.md`](packages/core/README.md) | Core library: `generate()`, cache, regeneration, render backends, writing a pipeline. |
| [`packages/compositions/README.md`](packages/compositions/README.md) | Hyperframes templates and the brand kit. |
| `pipelines/*/README.md` | Per-pipeline notes. |

# Ripple Studio: notes for coding agents

Creative studio that turns an ad (static, Figma SVG, video or a competitor's ad) plus a brand into an editable
master, motion versions, localized B-roll and UGC videos in 9:16 / 4:5 / 1:1. Generation runs on fal; videos are
rendered with Hyperframes (HTML to MP4). Next.js 16 + npm workspaces, plain files on disk, no database.
Rippling is the built-in example brand; the app itself must stay generic (uploaded inputs, data-driven options,
per-project brands, no hard-coded samples).

Read first: [`AGENTS.md`](AGENTS.md) (repo map, where to change things, env switches, gotchas), then
[`docs/architecture.md`](docs/architecture.md) and the normative [`docs/contracts.md`](docs/contracts.md).
Install and feature tour: [`README.md`](README.md).

## Run
- `./run.sh` → http://localhost:3100 (`PORT=3200 ./run.sh` for another port). Needs Node 22+, ffmpeg/ffprobe.
- `FAL_KEY` comes from the environment only (e.g. from your secrets manager). Never write keys to files, logs or args.
- `RIPPLE_BACKEND=mock ./run.sh` = no fal calls (placeholder media). `RIPPLE_DATA_DIR` moves `data/` (gitignored).
- Renders default to the local Hyperframes CLI (`hyperframes@0.9.13`, pinned); `RIPPLE_RENDER=agent|endpoint` opt in.

## Test
- Run vitest from each package's own folder (studio resolves the repo root as `cwd/../..`):
  `cd apps/studio && npx vitest run`, same for `packages/core`, `packages/design`, `pipelines/*`.
- Typecheck: `cd apps/studio && npx tsc --noEmit`.
- Templates: `node packages/compositions/scripts/build.mjs` then `--check` (also after brand-kit changes).

## Gotchas
- Copy, brand, layout and size edits must never call fal (compose + render only). Paid work runs only on Apply / Run.
- Model output is JSON validated with zod, never executable HTML/CSS/JS. Endpoint ids are exact strings.
- Generation cache = sha256(endpoint_id + input); `_`-prefixed input keys are hashed but not sent.
- Mock assets (`endpoint_id: mock/…`) can't be regenerated on fal; a real Generate replaces them.
- Hyperframes refuses renders under ~1 GB free disk.
- Git worktrees have no `data/`: pass `RIPPLE_DATA_DIR=<main checkout>/data`.
- `fixtures/reference-ads/` holds synthetic placeholder samples; replace them with your own.
- Next.js 16 has breaking changes: check `node_modules/next/dist/docs/` before Next-specific code.

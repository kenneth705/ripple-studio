# @ripple/core

Manifest schema, fal client wrapper, asset cache, project store, bundle builder, render client, pipeline runner.

## Entry points

| Import | Contents | Safe in browser? |
|---|---|---|
| `@ripple/core/schema` | zod schemas/types, `ASPECTS`, `ROOT_FILE` | yes |
| `@ripple/core/models`, `@ripple/core/invalidate` | `resolveModel`, `invalidateAssets`, `changedDependencyKeys` | yes |
| `@ripple/core/policy` | `canRegenerate`, `regenerateBlock`, `generationTriggers`, `GENERATION_TRIGGER_KEYS`, `SCENE_PARAM_TRIGGERS`, `projectCost` | yes |
| `@ripple/core/node` (also re-exported by `@ripple/core`) | everything below | no (node:fs, node:crypto, child_process) |

Studio client components import `@ripple/core/schema` only. Env: `FAL_KEY` (from the environment, never logged),
`FAL_AGENT_KEY` (`RIPPLE_RENDER=agent` only; falls back to `FAL_KEY`; needs the AGENT permission preset),
`RIPPLE_DATA_DIR` (default `<repo>/data`), `RIPPLE_RENDER=local|agent|endpoint` (default `local`),
`RIPPLE_MODEL_<TASK>` model overrides, `RIPPLE_LIVE=1` enables the live smoke test.

## Render backends

`render()` picks `ctx.backend`, else `RIPPLE_RENDER`, else **`local`** (the default). `RIPPLE_RENDER=agent` opts into
the fal Agent (which may rate-limit with HTTP 429); there is **no automatic
fallback** between backends.

| Backend | What runs | Record `backend` |
|---|---|---|
| `agent` (`RIPPLE_RENDER=agent`) | `render-agent.ts`: uploads the bundle zip + `vars.json` to fal storage, runs the fal Agent (skill `video-compositing`, `reviewBeforeGenerating: true`) with a plain-language job (one exact `hyperframes render … --strict-variables`, no code blocks: fal's edge 403s those), streams `fal.activities` to `onProgress` as `fal Agent · …`, parses the `RIPPLE_RESULT {json}` line, downloads the single video, ffprobes it against the root's `data-width/height/duration` (±0.15 s) and cuts a thumbnail. | `agent` + `agent_response_id`, `endpoint_id: "fal-agent"` |
| `local` (default) | `npx hyperframes@0.9.13 render` on this machine. | `local` |
| `endpoint` | Our fal serverless render app via the queue (`resolveModel("render")`). | `fal` |

Agent flow details:
- Variables are validated **locally first** with the endpoint's rules (`validateVariables`: undeclared keys and type
  mismatches under strict, non-finite numbers, media values that are URLs or missing from the bundle). Invalid ⇒
  `invalid_variables`, the agent is never called.
- Errors (record appended with `status: "failed"`, `RenderFailedError` thrown): HTTP 429 ⇒ `agent_rate_limited`
  ("fal Agent daily limit reached — try again later."); anything else ⇒ `agent_render_failed` with
  `details.reason` = `forbidden` (403) · `timeout` (default 15 min, `ctx.agentTimeoutMs`) · `input_requested` (any
  approval/question: approvals are rejected, the response cancelled) · `video_count` (≠ 1 video) ·
  `probe_mismatch` (size/duration) · `render_failed` (sandbox `rc ≠ 0` or response not completed) ·
  `request_failed` · `network` · `no_credentials`, plus `details.agent_response_id`.
- Only `network` errors (connection reset/DNS, 502/503/504, failed download) are retried, once.
- `ctx.signal` aborts: the agent response is cancelled and the render rejects with `AbortError` (no record).
- Inject `ctx.agentClient` (`AgentFalClient`: `storage.upload`, `agent.stream`, `agent.responses.answer/cancel`) in
  tests; `test/render-agent.test.ts` covers success and every failure mode with no network.
- Client: `@fal-ai/client` is pinned to `1.11.0-alpha.4` (the release 1.11.0 has no `createFalClient().agent`); the
  queue/storage APIs `fal.ts` uses are unchanged.

## Writing a pipeline

```ts
import { definePipeline, asPipeline, generate, buildBundle, render } from "@ripple/core/node";

const def = definePipeline({
  id: "localized-broll",
  workflow: "localized-broll",
  stages: {
    async analyze(m, ctx) { /* LLM via generate({task:"llm_text", kind:"text", ...}) */ return { ...m, analysis: {} }; },
    async generate(m, ctx) {
      let manifest = m;
      for (const scene of m.scenes) {
        ctx.throwIfAborted();                        // abort between fal calls
        const asset = await generate(
          { task: "image_gen", input: { prompt: scene.description }, role: "reference_image", kind: "image",
            scene_id: scene.id, depends_on: ["params.market", `scene:${scene.id}`] },
          { projectId: m.id, manifest, signal: ctx.signal, onProgress: (message) => ctx.emit({ message }) },
        ); // cache-aware: asset.cache_hit tells you
        manifest = { ...manifest, assets: [...manifest.assets, asset] };
        ctx.emit({ asset_id: asset.id, cache_hit: asset.cache_hit, cost_usd: asset.cost_usd });
      }
      return manifest;
    },
    async compose(m) { return m; /* set composition.bindings (variable id -> asset id) + template_hash */ },
    async render(m, ctx) {
      let manifest = m;
      for (const aspect of ctx.aspects) {
        const bundle = await buildBundle({ manifest, aspect });
        ({ manifest } = await render(bundle, { fps: 30 }, { manifest, signal: ctx.signal, onProgress: (message) => ctx.emit({ message }) }));
        ctx.emit({ render_id: manifest.renders.at(-1)!.id });
      }
      return manifest;
    },
  },
});
export default asPipeline(def); // the `Pipeline` of contracts section 7
```

The runner (`runPipeline(def, manifest, {stage?, onProgress, signal, aspects?, runId?, dataDir?, persist?})`)
emits `started`/`completed|failed|skipped` per stage, marks stage state, saves the manifest and appends
`runs/<run_id>.jsonl` after each stage. Stages decide what to skip (e.g. generate only handles missing or
`invalidated` assets). A stage that throws an error carrying `.manifest` (like `render` on failure) has that
partial manifest saved.

## API summary

- `generate(req, ctx) -> Asset`: `req = {task | endpoint_id, input, seed?, references?, depends_on?, role, kind, scene_id?, id?, bypass_cache?}`; `ctx = {projectId, dataDir?, manifest?, transport?, fetch?, onProgress?, signal?, models?, pricing?, probe?}`. Keys starting with `_` are hashed but stripped before sending. Output downloaded to `data/projects/<id>/assets/gen/<asset_id>.<ext>`.
  - **Regeneration lineage**: before the cache lookup, `lineageInput(endpoint, input, manifest)` swaps in the seed/`_nonce` of the newest regeneration of the same request (same input apart from seed/`_nonce`), so a later pass keeps the regenerated result. Callers that set `_nonce` themselves opt out. Pipelines use `lineageInput` for their own "reuse in place" check.
  - **Media**: audio/video get `media.duration_s` (and size) from ffprobe (`probeMedia`, injectable as `ctx.probe`), also on cache hits.
  - **Cost**: `pricing({endpoint_id, input, output, media, manifest}) -> usd` runs once per real fal call; the result is stored on the asset and in the cache entry.
  - **Cache**: manifest assets (live first, then superseded) with the same `input_hash`, then `data/cache/<hash>.json`. Cached files are APFS-cloned, not copied.
- `repoRoot()`: `RIPPLE_ROOT`, else walks up from the module file or `cwd` to the folder holding `packages/compositions` (works under tsx, vitest and Next). `templateDirFor`, `brandDir`, `loadDefaultBrand` (reads `packages/compositions/brand/brand.json`) build on it.
- `padVideoToDuration(src, dest, s)`: hold the last frame to fill a template slot (`local:ffmpeg` derivations).
- `uploadFile(path, ctx) -> url` (cached by sha256), `createFalTransport()`, `FalTransport` (inject a fake in tests).
- `regenerateAsset(manifest, assetId, ctx) -> {manifest, asset, invalidated}`: new seed or `_nonce`, `parent_asset_id`, old `superseded`, repoints scenes and bindings, invalidates `asset:<old>` dependants (your generate stage rebuilds those). Refuses (`RegenerateRefusedError` with `code`, before any fal call) unknown/superseded/failed assets, `local:*`/`upload`, invalidated assets and analyze-stage outputs (`ANALYZE_OUTPUT_ROLES`); the studio hides the button with `canRegenerate(asset, manifest)`. Pipelines that rebuild dependants wrap that step so a failure rethrows with `e.manifest` (the new, paid asset included; `withManifest`).
- **Failures hand back manifests**: `runPipeline` sets `e.manifest` (failed-stage state + partial work) on every stage error; with `asPipeline(def, {persist: false})` the caller must save `e.manifest` on rejection (and the resolved manifest on success). `regenerateAsset` never persists.
- **Cost**: an asset's `cost_usd` is the original generation cost, also on cache hits; progress events carry `cache_hit` and `cost_usd` = spent by that call (0 on hits). Totals: `projectCost(manifest, {since?}) -> {total_generated_usd, this_run_usd, renders_usd}` (distinct live input hashes counted once; `this_run_usd` = non-cache-hit assets created at/after `since`).
- **Provisional cache entries**: right after fal returns (before the download) the cache entry is written with `provisional: true`; a failed download no longer loses the paid output, the next generate with the same hash completes the download without a fal call.
- **Demo cache check**: `npx tsx packages/core/scripts/check-demo-cache.ts [dataDir]` clones the data dir and runs analyze + generate for every project with fal refused; it fails if any asset would be paid for again.
- Store: `createProject`, `loadManifest`, `saveManifest` (atomic), `listProjects`, `appendEvent`, `readEvents`, `lastRunId`, `newRunId`.
- Bundles: `buildBundle({manifest, aspect, dataDir?, templateDir?, brandDir?, keepOldBundles?}) -> Bundle` (older zips of the same aspect are deleted; variables not declared by the template are dropped), `zipFolder`, `validateZip`, `checkEntryPath`, `BUNDLE_LIMITS`.
- `render(bundle, opts, {manifest, backend?, agentClient?, agentTimeoutMs?, run?, signal?, onProgress?, ...}) -> {manifest, record}` (reuses a succeeded render with the same backend, bundle_hash and input). Agent and local renders record `file://` URLs of the downloaded/rendered file; the studio maps them to its files route. Hyperframes output reaches `onProgress` filtered (`renderLineFilter`).
- `createMockPipeline(workflow?, {delayMs?, dataDir?})`: fake progress, placeholder SVG assets, no fal calls.

Tests: `npx vitest run` (fal is mocked; `RIPPLE_LIVE=1` enables one live smoke test).

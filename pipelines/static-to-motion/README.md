# pipelines/static-to-motion

Demo 1: static ad to motion. Owned by B4. Default export: the `Pipeline` of contracts §7 (`definePipeline` id `static-to-motion`).

```
npm run demo -w pipelines/static-to-motion -- --ad product-offer --treatment product --aspect 4:5
#   --ad product-offer|device-offer|hr-gift-card  --treatment subtle|product|reinterpretation
#   --aspect 9:16,4:5 (default 9:16 + native)  --quality draft|standard|high  --template <dir>
#   --headline "..." (copy-only change: compose + render, zero generation calls)  --fresh  --summary out.json
```
`FAL_KEY` from the environment only. Output: `data/projects/stm-<ad>-<treatment>/renders/*.mp4` and a JSON summary
(stage timings, fal calls, cache hits, generation cost, copy check).

## Stages
| Stage | What | Endpoint (models.json) |
|---|---|---|
| analyze | upload static → **upscale** first (role `source_upscaled`) | `topaz/upscale/image/precision` (Text Refine, 4x) |
| analyze | layer analysis JSON (text blocks with exact copy, product, logo, palette), zod-validated, 3 tries | `openrouter/router/vision` (model `google/gemini-2.5-pro`) |
| generate | locate product + logo: text-prompted instance masks (`product_segmentation`, `logo_segmentation`); falls back to a SAM box prompt from the analysis box | `fal-ai/sam-3/image` |
| generate | crop original pixels → background removal → SAM-guided alpha (fills holes, drops stray text) → trim | `fal-ai/birefnet/v2` + `local:sharp` |
| generate | logo: original pixels keyed off the (gradient-aware) background, grown from the mark to the wordmark | `local:sharp` |
| generate | text regions (pixel-accurate) for blanking; keyboards detected as single-char clusters | `fal-ai/florence-2-large/ocr-with-region` |
| generate | clean background plate: text/product/logo blanked locally first (`plate_input`), then edited + extended to 9:16 | `fal-ai/nano-banana-pro/edit` |
| generate | reinterpretation only: alternate background + ambient clip | `fal-ai/nano-banana-pro/edit`, `fal-ai/kling-video/v2.5-turbo/pro/image-to-video` |
| compose | template variables per aspect from template.json `source` hints (`brief.*`, `brand.*`, `params.*`, `analysis.*`, `asset_role:*`, `derived:*`); roles aliased (`layer_cutout`→`product_cutout`, `layer_background`→`background_plate`/`background_alt`, `background_video`→`background_clip`); `logo_src` gets the static's own keyed logo when there is one, else the brand kit; `use_bg_video` derived | — |
| render | core `buildBundle` + `render` per aspect (local Hyperframes by default; `RIPPLE_RENDER=agent|endpoint`) | — |

Vision-LLM boxes (Gemini via OpenRouter) are coarse, so pixel work uses SAM/OCR boxes; the LLM supplies roles, copy, palette
and the SAM prompt. Products and logos are never redrawn by a model: only crops/alpha of the original (upscaled) pixels. Copy comes from
`brief.approved_copy`; `analysis.copy_check` records how closely the static's OCR matches it.

Endpoint IDs live in `models.json` (passed to core through the `models` ctx override; `RIPPLE_MODEL_<STEP>` env wins).
Template: `RIPPLE_STM_TEMPLATE_DIR`, else B3's `packages/compositions/templates/static-to-motion` (default, 10 s), else the
stand-in `test-fixtures/template/` (regenerate with `node scripts/gen-standin-template.mjs`). Brand kit: B3's
`packages/compositions/brand` when present, else `test-fixtures/brand/` (logo keyed from a sample static).

Debug helpers: `scripts/overlay.mjs` (analysis boxes over the source), `scripts/contact.mjs` (generated layers),
`scripts/frames.sh` (frame strip of a render). Tests: `npx vitest run` (fal mocked, renderer faked).

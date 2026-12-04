# pipelines/ugc

Demo 3: talking head / UGC (B6, integrated by C1). `definePipeline({id: "ugc"})`, default export is a core `Pipeline`
(the studio uses `createUgcPipeline({dataDir})`).

```
npm run demo -w pipelines/ugc -- --format skit --aspect 9:16            # 2015-vs-2026 skit
npm run demo -w pipelines/ugc -- --format dtc  --aspect 9:16,4:5        # direct-to-camera
npm run demo -w pipelines/ugc -- --format skit --edit "s3=new spoken line"   # re-run only that beat
npm run demo -w pipelines/ugc -- --format skit --reset-brand            # older projects: adopt the brand kit
npm test -w pipelines/ugc                                             # vitest, fal mocked, real template
```
`FAL_KEY` from the environment only. Template: B3's `packages/compositions/templates/ugc` (20 s: four 4 s presenter
beats, product insert in beat 4, end card, disclosure on every frame); `--template <dir>` overrides.

## Stages
- **analyze**: LLM (`openrouter/router`, model in `src/models.json`) writes one beat per template slot (4) from problem / benefit /
  audience / format. zod-validated (`src/storyboard.ts`): skit beats alternate 2015/2026, approved claims only, numbers must appear
  in approved copy, no testimonial framing, no unapproved superlatives, lines 5-9 words (last beat <= 6 words, caption <= 3 words:
  it plays over the product insert); up to 3 attempts with the issues fed back. A script written for another beat count is re-planned.
  Scenes `s1..s4` carry `params {presenter, side, line, caption, shot, claim_ids}`.
- **generate**: presenter image `a` (text-to-image, fixed seed); skit presenter `b` is an *edit of a* (same face, other outfit, same
  seed) for continuity. Per beat: TTS (one voice per presenter, fixed seed) -> speech-to-text (word timestamps) and talking-head clip
  (presenter image + audio). Assets carry a private `_slot` input key so slots survive `regenerateAsset`. Reuse-in-place compares
  `inputHash(lineageInput(...))` (core), so regenerated assets stay regenerated. Durations come from core's probe, costs from the
  core pricing hook (`ugcPricing`; speech-to-text priced on its input audio).
- **compose**: binds `scene_<n>_media`. Clips shorter than the 4 s slot hold their last frame; clips longer are sped up to end
  0.1 s before the cut (video + pitch-kept `atempo`, at most x1.35) and held (`presenter_clip_fit`, `local:ffmpeg`, `mode`
  `pad_hold_v1` / `speed_pad_v1`). Variables: `format`, `headline`, `year_then/now` (skit), `caption_<n>`, `caption_<n>_words`
  (word timings, scaled by the speed-up), `disclosure` (always contains "AI"), `payroll_*` / `end_line` / `end_tagline` from
  `approved_copy.extra` when present, CTA. Only variables declared in `template.json` are written.
- **render**: `buildBundle` + core `render()` per aspect.

## Word-highlighted captions
The template reads `caption_<n>_words` (JSON `[{w,s,e}]`, seconds from the beat start). Each 3-word group appears when its first
word is spoken and the word being spoken turns lilac (`rp-hl`); without timings it falls back to `caption_<n>` spread evenly.

## Invalidation
| asset | depends_on |
|---|---|
| script | `brief.product/audience/goal/claims`, `brief.approved_copy.headline/subhead/body/cta_text` (what the prompt reads), `params.format/presenter/script` |
| presenter_image a | `params.presenter`, `params.format` |
| presenter_image b | `asset:<image a>`, `params.presenter` |
| voiceover s<n> | `scene:s<n>` |
| transcript s<n> | `asset:<voiceover>` |
| presenter_clip s<n> | `asset:<image>`, `asset:<voiceover>`, `scene:s<n>` |

A spoken-line edit (studio "Spoken lines" field, PATCH `scenes[{id, params}]`, or `--edit`) regenerates exactly that beat's voice,
transcript and clip; a caption-only edit costs nothing. Disclosure, offer, CTA URL and `approved_copy.extra` edits never re-script (an
invalidated script whose LLM request is unchanged is kept by analyze, which also migrates older projects' broad `brief.approved_copy` dependency).

## Endpoints
See `src/models.json` (IDs copied from the fal MCP). Talking head winner: `heygen/avatar-6/image-to-video`.

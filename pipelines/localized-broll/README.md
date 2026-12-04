# pipelines/localized-broll

Demo 2: market-localized B-roll (Singapore / London / Tokyo). Owned by B5, integrated by C1. Default export of
`src/index.ts` is the `Pipeline` of contracts section 7 (the studio uses `createLocalizedBrollPipeline({dataDir})`).

```
npm run demo -w pipelines/localized-broll -- --market tokyo --aspect 1:1
npm run demo -w pipelines/localized-broll -- --market london --aspect 1:1,9:16 --quality draft
npm run demo -w pipelines/localized-broll -- --regen s5 --aspect 1:1      # regenerate one shot (image + its clip), then compose + render
npm run demo -w pipelines/localized-broll -- --reset-brand                # older projects: adopt packages/compositions/brand/brand.json
```

`FAL_KEY` comes from the environment. One project (`localized-broll-demo`, under `data/` or `RIPPLE_DATA_DIR`) is
reused: a new `--market` is applied like a studio PATCH (`changedDependencyKeys` -> `invalidateAssets`), so only
location-dependent assets regenerate. Flags: `--project`, `--stage`, `--quality draft|standard|high`, `--template <dir>`.
Template: B3's `packages/compositions/templates/localized-broll` (30 s, 5 media slots + end card).

## Reference-driven cut (`params.reference_id`, `src/reference.ts`, `src/structure.ts`, `src/structured.ts`)
A B-roll project made from an uploaded reference video follows THAT video. The studio's B-roll input is a driving input
(`reference`, role `reference_video`): a new reference starts a new project; paid assets are never mutated.
- **analyze**: `detectReference` probes the video and finds cuts (ffmpeg `scdet` + a frame-difference spike detector on 64x36
  grey frames at 10 fps; shots < 0.8 s merged, max 24 shots), samples 1-3 keyframes per shot (1024 px), all cached under
  `data/cache/reference-structure/<sha256>-v2/` (`npx tsx scripts/detect-reference.ts <video>` prints the shots). The keyframes
  go to `openrouter/router/vision` (`vision_model`, google/gemini-3.8-flash) → `ReferenceStructure` (asset role
  `reference_structure`): per shot type, subject/action, camera move, lighting, setting, `locale_role`
  (location | neutral | card), crop focus, transition, on-screen text (content, role, position, timing); plus concept, subject,
  pacing, music/sfx mood, title style. Shot timings come from the detector, never from the LLM. `copy_from_source` (set for
  uploads) fills `brief.product` / headline / subhead from the reference's titles once. Then `shot_plan_structured`
  (text LLM) localizes it; `buildStructuredShots` rejects any plan that drops, adds or reorders shots or skips a text beat.
  Retries tell the model what was wrong.
- **generate**: location shots = the reference's mid-shot frame edited to the market (`google/nano-banana-2.1/edit`, same
  framing + hero subject, text removed, project's first aspect) → H3 clip requested at the shot's length (0.92-15 s);
  neutral shots (UI, studio product, macro) = the reference footage trimmed locally (`local:ffmpeg`, burned-in labels kept);
  card shots = nothing (rendered by the template); one music bed the reference's length from the plan's music brief.
- **compose**: `packages/compositions/scripts/broll-structure.mjs` generates a per-project template
  (`data/projects/<id>/template/`, base `templates/broll-structure/`) with one `shot-<n>` scene per reference shot at the
  reference's frame-aligned timing; `composition.template` = `broll-structure`. Variables: `scene_<n>_media`, `_kicker`, `_text`,
  `_sub`, `_pos`, `_text_in`, `_text_out`, `_focus`; `music_src`. Shots > 15 s are slowed (max 2x, then held).
- Projects without `reference_id` (e.g. `localized-broll-demo`) keep the fixed 5-slot template below.

## Stages (fixed 5-slot template)
- **analyze**: two LLM calls through fal (`openrouter/router`, model in `models.json`), zod-validated, one retry on invalid JSON.
  Plan A is market-independent (close-ups + checklist card copy); plan B is market-specific (city shots + captions). Both plans
  cover all 8 skeleton shots (`src/shots.ts`); the cut is chosen by the template: 5 slots ->
  `s1` city aerial, `s5` face by screen glow (prompt bar), `s4` typing close-up (checklist), `s2` street (chart), `s8` skyline (headline).
  6..8-slot templates use `params.scene_count`.
- **generate**: per shot reference image (text-to-image) then 5 s clip (image-to-video); one music bed; local text assets for
  captions and checklist strings. Only invalidated or missing assets are generated (`Runner.ensure`, using core's `lineageInput`
  so regenerated shots stay regenerated); core's cache serves repeats (including superseded assets, so switching back is free).
  Shots dropped from the cut are superseded. Costs come from the core pricing hook (`estimateCost`, `models.json` rates).
- **compose**: binds `scene_1..5_media` (clips shorter than their slot are held to length: `broll_clip_fit`, `local:ffmpeg`),
  `caption_2/3` (plan captions for slots 2 and 3), `checklist_*` (generic plan), `music_src`; variables from
  `params.localized_copy` keys named after template variables (`lower_third_title/subtitle`, `prompt_text`, `checklist_title/subtitle`;
  these win over bindings) and `end_line`/`end_tagline` from `approved_copy.extra`. Only declared variables are written.
- **render**: core `buildBundle` + `render()` per aspect (local Hyperframes unless `RIPPLE_RENDER=agent|endpoint`).

## Market presets (`src/config.ts` `MARKETS`)
Each market carries approved localized copy: `subhead` (read by the footage/caption plan) and overlay-only keys (lower third,
prompt bar, checklist header). Overlay keys are excluded from the plan prompt and from `depends_on`, so editing them re-composes
only. The studio's PATCH applies the preset when only `params.market` changes.

## depends_on map
| asset | depends_on |
|---|---|
| `shot_plan_generic` | `brief.product`, `brief.audience`, `brief.approved_copy.headline` |
| `shot_plan_local` | `params.market`, `params.localized_copy.subhead`, brief keys |
| `reference_image` (locale shots s1, s2, s8) | `params.market`, `scene:<id>`, `asset:<shot_plan_local>` |
| `reference_image` (generic s4, s5) | `scene:<id>`, `asset:<shot_plan_generic>` |
| `broll_clip` | `asset:<reference_image>` |
| `music` | none |
| `ui_text` | `asset:<shot_plan_generic>` |
| `caption` | `params.market`, `params.localized_copy.subhead`, `brief.approved_copy.headline`, `asset:<shot_plan_local>` |

Costs in the manifest are rate x quantity estimates (fal responses carry no cost field); see `models.json`.
Tests: `npm test -w pipelines/localized-broll` (fal mocked, real template).

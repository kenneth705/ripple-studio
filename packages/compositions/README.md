# packages/compositions

Hyperframes 0.9.13 templates and the Rippling brand kit for Ripple Studio. Owned by B3.
Contract: `docs/contracts.md` §4 (conventions) and `TemplateSpec` in `packages/core/src/schema.ts`.

```
brand/                 source of truth for the brand kit (copied into every template's assets/brand/)
  brand.json           a valid `Brand` (colors, fonts, logo paths, tone)
  brand.css            tokens (colour, type scale per aspect, radii, shadows, motion) + shared classes
  motion.js            RP helpers: eases, RP.publish/RP.get (root variables in scenes), splitWords, typeOn, chunks
  fonts/               Inter variable woff2 (Latin + Latin Ext, SIL OFL) — stand-in for Rippling's proprietary face
  logo/                approved Rippling logo (PNG 1438x205, ~7:1): rippling-logo.png (plum, light grounds),
                       rippling-logo-inverse.png (white, same alpha; plum/dark grounds and footage)
  blocks/              reusable sub-compositions: end-card, cta (class), lower-third, ui-form, ui-checklist,
                       payroll-card, chart-card, prompt-bar, disclosure-badge
  vendor/gsap.min.js   GSAP 3.15.0, vendored (renderer has no network)
brand-preview/         a 27 s root that plays every block: review/lint target, not a pipeline template
templates/<workflow>/  template.json, index.html (9:16, authored), index-4x5.html + index-1x1.html (generated),
                       compositions/ (scenes), assets/placeholder/ (default media), assets/brand/ (synced copy)
scripts/build.mjs      sync brand → templates, write root variables from template.json, derive 4:5 + 1:1 roots, validate
scripts/check-all.sh   hyperframes lint + check for every template × aspect (each root staged alone)
scripts/render-local.sh  render one template/aspect/quality to renders/ (gitignored)
```

## Workflow

```
node packages/compositions/scripts/build.mjs          # after ANY edit to brand/, template.json or index.html
bash packages/compositions/scripts/check-all.sh        # lint + check, all templates, all aspects
bash packages/compositions/scripts/render-local.sh static-to-motion 4x5 draft '{"treatment":"product"}'
```
`build.mjs --check` exits 1 if anything is stale (use in CI). `hyperframes lint` on a template folder always
reports `multiple_root_compositions` (three roots by contract); `check-all.sh` stages each root alone, which
is how pipelines render them (one root per render, `--composition index-4x5.html` etc.).

## Per-project brand

Rippling is only the default preset. Templates and blocks take every brand value from root variables
(`brand_primary/secondary/accent/background/text`, `brand_primary_deep` (gradient floor, dark scrims),
`brand_primary_light` (gradient highlight), `logo_src`, `logo_inverse_src`, `brand_show_logo`, `brand_end_card`,
`end_tagline`, `cta_url`): never hard-code a brand colour; derive tints with `color-mix(in srgb, var(--brand_x, …) N%,
transparent)` inline (a `:root` alias resolves before the runtime sets the variable). The brand font comes from
`--brand_font_stack`, set by `brand/project.css` (default Inter) which the compose stage rewrites per project and
inlines into the bundle's brand.css (plus a root `<style>` naming the family so the renderer fetches bundled families).
`html[data-v-brand-show-logo="false"] .rp-brand-logo` hides brand logo slots; `brand_end_card: "cta"` hides the end
line / logo / tagline. For light grounds pick text and logo with `RP.contrast` / `RP.pickReadable` (the end card does:
white < 3:1 → brand text colour, `logo_src`, dark CTA). `logo/none.png` (transparent) is what logo variables point at
for a brand without a logo.

## How the pieces fit (gotchas learned the hard way)

- **Root variables reach scenes** through `data-var-text`, `data-var-src` and `var(--id)` even inside
  sub-compositions — but only if the scene/block does **not** declare the same id (a sub-composition's own
  declaration wins over the root value). So brand blocks bind root ids and declare nothing.
- **Script logic in scenes** cannot use `window.__hyperframes.getVariables()` (it returns the scene's own
  set). The root calls `RP.publish()`; scenes read `RP.get("id", fallback)`.
- **Scene CSS is scoped** under its host: `html[data-aspect=…]` selectors do nothing in a scene/block. Put
  aspect switches in root CSS (`brand.css` or the root `<style>`) as custom properties and read them in the
  scene (`--ad-prod-w`, `--ug-pip-clip`, `--rp-fs-*`, …). Root-level classes (`.br-*`, `.ug-*`) do apply inside scenes.
- **No `data-width/height` on scene/block roots**: they would pin a 9:16 box inside the 4:5/1:1 canvases.
- Every root has `<html data-aspect="9x16|4x5|1x1">`; `brand.css` switches the type scale/safe insets on it.
- Blocks with `--blk-y`, `--blk-pad-l/-r`, `--rp-card-w` on their host move/resize their card.
- Media variables are bundle-relative paths (`assets/gen/<asset_id>.<ext>`), never URLs. Every media
  variable keeps a real placeholder default so each template renders standalone.
- Text floor is 28 px (phone readability, enforced by `check`), including the legal fine print.

## Adding a template

1. `mkdir templates/<name>`; write `template.json` (`TemplateSpec`; each variable also carries `label`,
   `default`, enum `options`, optional `description`; `source` says where pipelines fill it from).
2. Write `index.html` (copy one from another template): `<!-- AUTHORED ROOT (9:16). -->`, `<html lang="en"
   data-aspect="9x16" data-composition-variables='[]'>`, the gsap/motion.js/brand.css includes, scene hosts
   whose `id` == `data-composition-id` == the scene's timeline key, and `RP.publish()` at the end of `<body>`.
   Use `data-height="1920"` / `height: 1920px` literally: build.mjs rewrites them per aspect.
3. Scenes in `compositions/<scene>.html` (`<template>`, `#root` with `data-composition-id`, `inset: 0`,
   no declared variables, timeline registered as `window.__timelines["<id>"]`). Prefer brand blocks for
   cards, end cards, lower thirds, disclosures; search the registry (`npx hyperframes@0.9.13 catalog`) before
   hand-building an effect.
4. `node scripts/build.mjs && bash scripts/check-all.sh <name>`; render drafts of all three aspects and look.

## What pipelines must fill

All variables have defaults; "must" = the default is placeholder content that must not ship.
Compose stage: copy the template folder, write bound media to `assets/gen/`, pass variables (string,
number, boolean) with `--strict-variables`. Colour variables come from `brand.colors.*`. Copy must come from
`brief.approved_copy` / approved claims only (see contracts).

### static-to-motion (10 s: `ad` 0–7.15, `rp-end-card` 6.6–10)

| variable | type | must | filled from | notes |
|---|---|---|---|---|
| `treatment` | enum subtle / product / reinterpretation | yes | `params.treatment` | all end on the same resting layout (the source ad) |
| `headline` | string | yes | approved_copy.headline | emoji OK |
| `subhead` | string | yes | approved_copy.subhead | `*word*` = bold |
| `body` | string | no | approved_copy.body | dropped in 1:1 |
| `signoff` | string | no | layer analysis | |
| `offer`, `offer_detail` | string | yes / no | approved_copy.offer, extra.offer_detail | incentive badge |
| `disclosure` | string | yes | approved_copy.disclosure | legal fine print, 28 px |
| `kinetic_line_1`, `kinetic_line_2` | string | no | analysis | reinterpretation; empty = headline / offer |
| `cta_text`, `cta_url`, `end_line`, `end_tagline` | string | yes, no, yes, no | approved_copy | end card |
| `background_src` | image | yes | asset_role `layer_background` | cover, anchored bottom |
| `product_src` | image (transparent PNG) | yes | asset_role `layer_cutout` | also masks the light sweep |
| `logo_src`, `logo_inverse_src` | image | yes | brand.logo_asset(_inverse) | approved logo PNG (plum / white); ~7:1, size by width only |
| `use_bg_video`, `bg_video_src` | boolean, video | no | asset_role `background_video` | reinterpretation image-to-video; muted, >= 7.2 s |
| `music_src` | audio | no | asset_role `music` | placeholder pad by default |
| `brand_primary/secondary/accent/background/text` | color | yes | brand.colors | |

### broll-structure (generated per project)

`scripts/broll-structure.mjs` writes N `compositions/shot-<n>.html` scenes + the three roots + `template.json` for a reference
video's shot list (frame-aligned timing; footage `cover`/`contain` or a title `card`; optional fade in). The checked-in
`templates/broll-structure/` is its 3-shot skeleton (`node scripts/broll-structure.mjs` rewrites it, then `build.mjs`); the
localized-broll pipeline generates the real one into `data/projects/<id>/template/`. Per shot: `scene_<n>_media`, `_kicker`,
`_text`, `_sub`, `_pos` (top / upper_left / center / lower_left / bottom), `_text_in`, `_text_out`, `_focus` (crop 0-100); `music_src`.

### localized-broll (30 s: s1 0–4.5, s2 4.5–9.5, s3 9.5–14.5, s4 14.5–19.5, s5 19.5–24.5, end card 24.3–30)

| variable | type | must | notes |
|---|---|---|---|
| `scene_1_media` … `scene_5_media` | video (muted) | yes | establishing aerial / desk / detail / team-street / skyline reprise; each >= its slot (4.5 or 5 s) |
| `lower_third_title`, `lower_third_subtitle` | string | yes, no | location chip in s1 (e.g. "Singapore") |
| `caption_2`, `caption_3` | string | yes | short white captions (`*word*` = lilac) |
| `prompt_text` | string | yes | typed into the AI prompt bar over s2 |
| `checklist_title`, `checklist_subtitle`, `checklist_item_1..4`, `checklist_done` | string | yes | onboarding card over s3 |
| `chart_intro`, `chart_title`, `chart_label_a/b`, `chart_series_a/b` | string | yes (series: no) | actual-vs-forecast card over s4; series = 7 comma-separated numbers (illustrative) |
| `headline` | string | yes | campaign line over s5 ("Your world on command.") |
| `end_line`, `end_tagline`, `cta_text`, `cta_url` | string | yes, no, yes, no | tagline also used in the s1 lockup |
| `logo_inverse_src` | image | yes | |
| `music_src` | audio | no | |
| `brand_primary/secondary/accent/text` | color | yes | |

### ugc (20 s: u1–u4 at 0/4/8/12 s, 4 s each; hud 0–16; payroll insert 13.2–16; end card 15.6–20; disclosure 0–20)

| variable | type | must | notes |
|---|---|---|---|
| `format` | enum 2015-vs-2026 / direct-to-camera | yes | `params.format` |
| `scene_1_media` … `scene_4_media` | video WITH audio | yes | fictional presenter clips (lip-synced voice), >= 4 s; beats 1+3 = "2015", 2+4 = "2026" in the skit |
| `headline` | string | yes | text box at the top (whole skit / 3.5 s hook in direct-to-camera) |
| `year_then`, `year_now` | string | no | chips, skit only |
| `caption_1` … `caption_4` | string | yes | split into 3-word groups over the beat; caption_4 only 0.15–1.0 s (then product insert) |
| `caption_1_words` … `caption_4_words` | string (JSON `[{w,s,e}]`) | no | speech-to-text word timings: groups appear as spoken, current word highlighted; empty = even spread of `caption_n` |
| `disclosure` | string | yes | always on screen, top-right, every frame |
| `payroll_title`, `payroll_amount`, `payroll_meta`, `payroll_status` | string | yes | product insert card (amount counts up) |
| `end_line`, `end_tagline`, `cta_text`, `cta_url`, `logo_inverse_src` | | yes | end card |
| `music_src` | audio | no | ducked to 0.25 under the presenter |
| `brand_primary/secondary/accent/text` | color | yes | |

## Brand kit summary

Plum `#7a005d` (primary), lilac `#e7afef` (secondary), offer orange `#f0a030` (accent), white / cream
`#f3f0eb` grounds, ink `#1b1b1f`. Inter 700–800 with −0.035em tracking for headlines. White UI cards with a
plum header strip, cream rows, green ticks. End card: plum ground floods up, line lands word by word, wordmark
wipes on, white CTA pill. Sampled from Rippling's own ads (style only).

The logo in `brand/logo/` is the approved Rippling logo (supplied by Rippling). The inverse is the
same alpha filled white. Never stretch it: set width only (`height: auto`). Rerun `build.mjs` after any change.

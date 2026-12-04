# Design skills (vendored reference text)

Raw text from four open-source skill packs, kept here with their licences so the reasoning behind the
competitor-recreate design step (V4) can be traced back to its sources. **The app does not load these files.**
The design-plan prompt uses one distilled document written in our own words: [`ad-design.md`](./ad-design.md)
(read at run time by `apps/studio/lib/reference-design.ts`).

| Folder | Source | Files | Licence | Fetched |
|---|---|---|---|---|
| `hyperframes/` | https://github.com/heygen-com/hyperframes `skills/hyperframes/references/` | `look.md`, `spec.md`, `types/vertical.md` (as `vertical.md`) | Apache-2.0 (`LICENSE`) | commit `d9140658f49838e5f694fc7adc1c9f496257dca3`, 2026-12-03 |
| `marketingskills-ad-creative/` | https://github.com/coreyhaines31/marketingskills `skills/ad-creative/` | `SKILL.md`, `references/static-ad-templates.md`, `references/hook-system.md` | MIT (`LICENSE`) | commit `68882ca594fc09dccb6385118df4b06ded66a26e`, 2026-12-03 |
| `impeccable/` | https://github.com/pbakaus/impeccable `skill/reference/` | `typeset.md`, `layout.md` (+ `NOTICE.md`) | Apache-2.0 (`LICENSE`, `NOTICE.md`) | commit `1b869a1e565a7e7961b5b1f7698a85e11700f84e`, 2026-12-03 |
| `anthropic-frontend-design/` | https://github.com/anthropics/skills `skills/frontend-design/` | `SKILL.md` | Apache-2.0 (`LICENSE.txt`) | commit `6e83444ffacecd38b93d1be8381967de84a427f6`, 2026-12-03 |

Files are unmodified copies. `impeccable detect` (npm `impeccable@4.13.1`, Apache-2.0) is run as an advisory
check on the compiled master HTML by `apps/studio/lib/design-quality.ts` when it is available offline
(`RIPPLE_IMPECCABLE=off` disables it).

What we took from each:
- **hyperframes**: take a reference's grammar, never its content; the LOOK line in numbers; the BANNED defaults;
  hero ≥ 40 % of the frame; 9:16 safe band and the 5-words-per-line limit.
- **ad-creative**: the static layout archetypes (`static-ad-templates.md`) our archetype library adapts, and the
  hook / angle / offer vocabulary.
- **impeccable**: type roles and scale, measure, rhythm through tight vs generous spacing, the detector.
- **frontend-design**: token plan first; revise any choice that would fit any similar brief; spend boldness in one
  place; remove one element before shipping.

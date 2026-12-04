# /render I/O (excerpt of docs/contracts.md §5–6, for the pydantic models)

Billing values are a PROPOSAL pending pricing sign-off.

## Input `RenderInput`
| field | type | default | rule |
|---|---|---|---|
| `project_url` | `str` (https URL) | required | zip bundle; downloaded by the app, never by the renderer |
| `composition` | `str` | `"index.html"` | bundle-relative path to a root `.html`; same path rules as zip entries; must exist |
| `width` | `int \| None` | `None` | with `height`; aspect must equal the composition's; must be 1x or 2x authored size |
| `height` | `int \| None` | `None` | see `width` |
| `fps` | `Literal[24, 30, 60]` | `30` | |
| `quality` | `Literal["draft","standard","high"]` | `"standard"` | → `hyperframes render --quality` |
| `format` | `Literal["mp4","webm","mov"]` | `"mp4"` | → `--format` |
| `variables` | `dict[str, str \| int \| float \| bool]` | `{}` | → `--variables-file`; media values must be bundle-relative paths (no URLs, no `..`) |
| `strict_variables` | `bool` | `True` | → `--strict-variables` |

## Output `RenderOutput`
| field | type |
|---|---|
| `video.url` | `str` (fal storage) |
| `video.width`, `video.height` | `int` (ffprobe) |
| `video.duration` | `float` seconds (ffprobe) |
| `video.fps` | `float` (ffprobe) |
| `video.content_type` | `"video/mp4" \| "video/webm" \| "video/quicktime"` |
| `thumbnail.url` | `str`, JPEG of frame at `min(1.0, duration/2)` s |
| `render_time_seconds` | `float`, wall clock of the hyperframes render only |
| `billed_output_seconds` | `float`, ffprobe duration rounded **up** to 0.1 s |

## Billing (proposal)
`units = billed_output_seconds * tier`, tier by output short side: `<=720` → 1.0, `<=1080` → 1.5, `>1080` → 3.0.
Any error → 0 units (raise before calling the billing hook).

## Errors
Response body `{"detail": [{"type": T, "msg": str, "ctx": {...}}]}`, nothing billed.

| `T` | HTTP | when |
|---|---|---|
| `invalid_input` | 422 | field validation (width/height rules, enums) |
| `invalid_archive` | 422 | download failure, bundle rule broken, composition missing |
| `invalid_variables` | 422 | strict mode: undeclared key / type mismatch; media value not a safe relative path |
| `render_failed` | 500 | CLI non-zero exit, empty/unplayable output, ffprobe failure |
| `timeout` | 504 | > 600 s wall clock, or root `data-duration` > 180 s |

## Bundle rules
- Zip root = project root (no wrapping folder).
- zip ≤ 200 MB, uncompressed total ≤ 1 GB, ≤ 2,000 entries, single file ≤ 500 MB, per-entry ratio ≤ 100:1, depth ≤ 16, path ≤ 255 chars.
- Reject: symlinks/non-regular entries, absolute paths, drive letters, backslashes, `..` segments, NUL/control chars, case-insensitive duplicates, encrypted entries.
- Allowed extensions (case-insensitive): html htm css js mjs json txt md svg png jpg jpeg webp gif avif mp4 webm mov m4v mp3 wav m4a aac ogg woff woff2 ttf otf glb gltf bin lottie. Ignore `.DS_Store` and `__MACOSX/`.
- Renderer runs with no network egress and no credentials in its environment; temp dirs removed after each job.

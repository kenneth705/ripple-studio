# endpoint: fal Hyperframes render app (optional)

fal serverless app that renders a Hyperframes project bundle (zip) to MP4/WebM/MOV.
I/O and errors follow `docs/contracts.md` section 5–6 and `endpoint/SCHEMA.md`.

| | |
|---|---|
| App class | `endpoint/app.py::HyperframesRender` |
| App name | `hyperframes-render` (auth `private`) |
| Endpoint id | `<owner>/hyperframes-render` with routes `/` and `/render` (owner = the deploying account) |
| Machine | CPU `XL` (8 vCPU / 30 GB), `keep_alive=300`, `max_concurrency=4`, `request_timeout=900` |
| Renderer | hyperframes 0.9.13, Node 22.23.4, chrome-headless-shell 152.0.7977.30, static ffmpeg n8.0.1 |

## Status

Optional; the studio renders locally by default. Deploying needs a fal key (or `fal auth login` session) with
serverless app permissions; a model-API-only key cannot deploy. The container build has not been verified on fal.

Verified locally (macOS, no fal): unit tests pass (1 Linux-only skipped); `smoke_test.py --local` renders `sample-bundle/`
(9:16 defaults: 1080x1920, h264, 30 fps, 120 frames, 4.000 s; 1:1 with changed variables:
1080x1080, new headline/CTA/colour visible at t=3.2 s), and rejects a bad-variable request, a
malicious zip, an 8000x8000 composition and a file/dir name clash with 422 and 0 units. Local mode
runs with `Sandbox.for_local_dev()` (no render user / namespaces on macOS); production fails closed. Local render time ~14–16 s (with `--no-browser-gpu`).

## Deploy

```bash
cd endpoint     # hf_render must be importable next to app.py
../.venv/bin/fal deploy app.py::HyperframesRender --app-name hyperframes-render --auth private --yes
```
FAL_KEY comes from the environment, never from files.

**Deploy with `fal==1.85.0`** (the CLI in `.venv`; the container image pins the same `fal==1.85.0`).
Keep the two in sync when upgrading.

Opt-out of the network-sandbox requirement (only if the post-deploy log shows netns unavailable and you
accept the risk). Per fal docs, secrets are injected into the app as environment variables:
```bash
fal secrets set HF_ALLOW_UNSANDBOXED_NETWORK=1     # add --env <name> for a non-main environment
fal apps rollout hyperframes-render                # restart so runners pick it up
fal secrets delete HF_ALLOW_UNSANDBOXED_NETWORK    # remove to restore fail-closed behaviour
```
Verify with the `/info` route (`sandbox` field). Not yet verified on a live deploy; if secrets are not
injected as expected, the safe outcome is the app refusing to start.

## Call it

JS (`@fal-ai/client`, server-side, `FAL_KEY` in env):
```ts
import { fal } from "@fal-ai/client";
const url = await fal.storage.upload(new Blob([zipBytes], { type: "application/zip" }));
const { data, requestId } = await fal.subscribe("<owner>/hyperframes-render/render", {
  input: {
    project_url: url,
    composition: "index-4x5.html",
    quality: "standard",
    variables: { headline: "Payroll that runs itself", brand_primary: "#0b6b3a" },
  },
  logs: true,
});
// data.video.url, data.thumbnail.url, data.billed_output_seconds
```

Python (`fal_client`):
```python
import fal_client
url = fal_client.upload_file("bundle.zip")
result = fal_client.subscribe("<owner>/hyperframes-render/render",
                              arguments={"project_url": url, "variables": {"headline": "Hi"}})
```

Smoke test (uploads the sample bundle, runs defaults, changed vars + 1:1, a warm repeat, a bad-variable
request and a malicious zip; downloads outputs, ffprobes them and extracts frames):
```bash
.venv/bin/python endpoint/smoke_test.py --app <owner>/hyperframes-render --out /tmp/hf-smoke
.venv/bin/python endpoint/smoke_test.py --local       # same pipeline on this Mac, no fal
```
Unit tests: `.venv/bin/python -m pytest endpoint/tests -q`.

## Measured timings

| | value |
|---|---|
| Cold start (fal) | not measured |
| Warm render (fal) | not measured |
| Local pipeline, 4 s 1080x1920 sample bundle | 15.7 s render, 16.4 s total (download stub + extract + ffprobe + thumb) |
| Local, 4 s 1080x1080 draft | 13.7 s render, 14.3 s total |

## Behaviour

- Quality: `draft`→`draft`, `standard`→`looks` (CRF 16), `high`→`delivery`.
- `width/height`: optional, both or neither, same aspect, 1x or 2x the root's `data-width/height`.
  2x maps to `--resolution portrait-4k|landscape-4k|square-4k`; hyperframes 0.9.13 has no 2x preset
  for 4:5, so 2x on a 4:5 root is `invalid_input`.
- Variables are written to a `--variables-file`; `--strict-variables` is passed by default. The app
  pre-validates against the root's `data-composition-variables` so `invalid_variables` lists each bad
  key (the CLI's JSON envelope does not); the CLI check is the backstop. Media variables (declared type
  image/video/audio/media, ids ending `_src`/`_media`, or bound via `data-var-src`) must be safe
  bundle-relative paths that exist in the bundle — enforced even when `strict_variables=false`.
- Root `data-duration` > 180 s → `timeout` before rendering. Whole request capped at 600 s.
- Thumbnail: JPEG of the frame at `min(1.0, duration/2)` s.
- Billing: `x-fal-billable-units = ceil_0.1(duration) × tier` (short side ≤720 → 1.0, ≤1080 → 1.5,
  else 3.0). Unit price still has to be configured by fal for the endpoint; for a private app fal bills
  runner time regardless (docs: billable units only change price once a unit price is set).

## Errors

Contract errors are raised as `HTTPException(status, detail=[{type, msg, ctx}])` with headers
`x-fal-billable-units: 0` and `X-Fal-Needs-Retry: 0` (so the queue does not retry deterministic
failures 10×). `invalid_input` / `invalid_archive` / `invalid_variables` → 422, `render_failed` → 500,
`timeout` → 504. Unexpected exceptions become `render_failed` ("internal error") with no internals.
Gap: enum/type errors caught by pydantic itself (e.g. `fps: 25`) return fal's standard 422 with
pydantic `type`s like `literal_error` (also billed 0 by fal's handler), not `invalid_input`.
Needs confirming once deployed: that fal's queue passes the `detail` list through unchanged.

## Security

Untrusted input: the bundle zip and everything in it (HTML/JS run by Chrome), plus request fields.
Hardened after a security review (2026-11-30); each item has a regression test in
`tests/test_security.py`.

- **Download** (`archive.download`): https only, port 443, no URL credentials. **Host allowlist**:
  fal storage only by default (`fal.media` and subdomains, e.g. `v3b.fal.media`, which serves uploads
  directly without redirects); override with `HF_DOWNLOAD_HOSTS=fal.media,other.host` (comma list,
  subdomains included). Every address the host resolves to must be public (`is_public_ip`: rejects
  private/loopback/link-local/CGNAT/multicast/reserved and IPv6 prefixes that embed IPv4 —
  NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, IPv4-mapped/compatible/translated, 6to4, Teredo).
  **IP pinning**: the connection goes to the address that was checked (SNI, Host header and cert
  verification still use the hostname), so DNS rebinding between check and connect does not work.
  Redirects (max 5) are re-checked the same way. **Deadline**: `min(180 s, job deadline)` overall —
  the download counts toward the 600 s request limit — enforced by a watchdog that shuts the socket
  down (covers a stalled TLS handshake, slow headers and a slow-drip body); body read with `read1()`,
  60 s per-read timeout, 200 MB cap on Content-Length and streamed bytes.
- **Archive**: all section 6 rules (entries ≤ 2000, file ≤ 500 MB, total ≤ 1 GB, ratio ≤ 100:1, depth ≤ 16,
  path ≤ 255; rejects symlinks/non-regular, absolute, drive letters, backslashes, `..`, NUL/control,
  case-insensitive dups, encrypted; extension allowlist). Hidden paths (`.DS_Store`, `.hyperframes/`,
  `.gitignore`) and `__MACOSX/` are skipped. Extraction counts real bytes (lying headers fail), uses
  `O_EXCL|O_NOFOLLOW`, and re-checks every target stays inside the project dir. Any `OSError` while
  extracting (a file and a dir with the same name, `ENAMETOOLONG`, `ENOSPC`, …) is `invalid_archive`
  with only the errno name. Deviation: the ratio check skips entries ≤ 64 KiB uncompressed.
- **Composition**: authored `data-width`/`data-height` capped at 4096 per side and 4096×4096 total
  pixels (`invalid_input`). Output duration: `data-duration` > 180 s is rejected before rendering, and
  after ffprobe any output longer than 180 s (+0.05 s container tolerance) is rejected as `timeout`
  with 0 billable units (covers compositions without `data-duration`).
- **Render user (fails closed)**: `setup()` requires the app to run as root, the `hfrender` user to exist
  with a non-root uid/gid different from the app's, and a probe process started as that user to report
  that uid (`resolve_render_user`). Otherwise it raises `SandboxUnavailable` and the app does not serve.
  There is no opt-out. `Sandbox.check()` repeats this before every job (render as root or as the app's
  uid is refused); only `Sandbox.for_local_dev()` (used by `smoke_test.py --local`) skips it.
- **Job dir** (`/tmp/hfjob-*`): root-owned `0711`; the renderer owns only `project/`, `home/`, `tmp/`,
  `out/`. `variables.json` is root-owned `0644`. `private/` (root `0700`) holds the zip, the final output
  copy and the thumbnail. After the render, the output is opened with `O_NOFOLLOW|O_NONBLOCK`, must be a
  regular file with one link owned by the render user, and is copied from that descriptor into
  `private/`; ffprobe, the thumbnail and the upload only touch that copy. Removed in `finally`.
- **Renderer process**: env built from an allowlist (PATH, locale, browser/ffmpeg paths) plus the
  no-telemetry/no-update/no-auto-install flags, so `FAL_KEY`/`FAL_KEY_ID`/`FAL_KEY_SECRET` and any other
  secret never reach it; `HOME`, `TMPDIR`, caches point into the job dir; rlimits: no core dumps, 16 GB max
  file, 8192 fds/procs. **Logs**: stdout+stderr go to a pipe drained by a thread that keeps only the
  last 64 KB in memory (4 KB returned); nothing is written to disk, and the renderer never blocks, so
  console spam can neither fill disk/RAM nor fail a render.
- **Every process dies**: the renderer runs under `unshare --user --map-root-user --net --pid --fork
  --kill-child` (PID namespace when the setup probe shows it works): killing the group kills unshare,
  which SIGKILLs the namespace's PID 1, which takes every process in it down, including Chromes that
  puppeteer launched detached. Independently, after every job (success, failure or timeout) the app runs
  `pkill -KILL -u hfrender` and checks with `pgrep` that nothing remains; leftovers are also checked
  before each job and fail it (`render_failed`) rather than render next to them. Jobs are serialized
  per runner process (fal's default is one request per runner).
- **Network (fails closed)**: at setup the app probes `unshare --user --map-root-user --net` (+ loopback up)
  and checks egress is blocked. If it works, every render runs in an empty network namespace
  (`sandbox: netns`). If it does not, `setup()` raises `SandboxUnavailable` and the app does NOT serve
  (the deploy crashloops visibly), because untrusted bundle HTML/JS could otherwise fetch from the network.
  Explicit opt-out: set `HF_ALLOW_UNSANDBOXED_NETWORK=1` (exactly `1`) on the app. Then it serves
  without isolation, prints a loud WARNING three times at every startup, logs `sandbox=network-unsandboxed`
  in the `[hf_render] setup:` line, and the `/info` route returns `{"sandbox": "network-unsandboxed", ...}`
  (`"netns"` when isolated). Only use the opt-out knowingly.
- **Errors**: every string in an error's `msg`/`ctx` (including the hyperframes log tail and ffprobe
  errors) has `/…/hfjob-*` paths replaced by `<work>` before it reaches a caller or the app log.

### Residual risks

- None of the Linux isolation (render user, netns, PID namespace, pkill reaping) has run on a real fal
  runner yet — only unit-tested with mocks, because deploy is blocked and macOS has no namespaces.
  If fal runs the container as non-root, the app will refuse to start (by design); that would need a
  different isolation plan (e.g. rootless userns uid mapping).
- PID namespace is best effort (no `--mount-proc`, so `/proc` still shows host PIDs to the renderer);
  without it, cleanup relies on `pkill -u`, which is reliable only because the render uid is dedicated.
  Orphaned processes in the namespace are reparented to node as PID 1 and may linger as zombies until
  the job ends.
- `max_multiplexing` must stay 1: the per-uid reaping is serialized by a lock, so concurrent requests on
  one runner would queue behind each other.
- ffprobe and ffmpeg (thumbnail) parse renderer-produced media as root (on the private copy). A
  malicious composition controls that media; a demuxer bug would run as root in the container.
- Chrome runs with `--no-sandbox` (hyperframes default); containment is the render user + namespaces.
- No memory rlimit (Chrome reserves huge virtual memory; RLIMIT_AS breaks it); relies on the cgroup.
  CPU time is bounded only by the 600 s wall clock.
- Bundle contents are readable by the renderer by design; the composition HTML is read fully into
  memory for parsing (bounded by the 500 MB per-file limit).
- The download allowlist assumes fal storage URLs stay on `*.fal.media`; if fal changes CDN hosts,
  set `HF_DOWNLOAD_HOSTS`.

## Known gaps / TODO after deploy

- Deploy + container build unverified (key permissions). Expect possible iteration on apt libs for
  chrome-headless-shell and on `local_python_modules` packaging.
- Isolation depends on running as root with user-namespace support on fal runners; without the render
  user the app refuses to start, without netns it refuses unless opted out (see Security).
- No memory rlimit (Chrome reserves huge virtual memory; RLIMIT_AS breaks it) — relies on the
  machine's cgroup.
- `/dev/shm`: hyperframes always passes `--disable-dev-shm-usage` on Linux; the app logs shm size and
  drops to ≤ 2 workers if it is under 64 MB.
- amd64 only (fal CPU machines).

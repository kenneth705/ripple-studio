"""fal serverless app: render a Hyperframes project bundle to video.

Deploy (from the repo root, FAL_KEY in the environment):
    .venv/bin/fal deploy endpoint/app.py::HyperframesRender --app-name hyperframes-render --auth private
"""

from __future__ import annotations

import logging
import subprocess
import time

import fal
from fal.container import ContainerImage
from fastapi import HTTPException, Request, Response

from hf_render.errors import RenderError, render_failed
from hf_render.models import RenderInput, RenderOutput

NODE_VERSION = "22.23.4"
NODE_SHA256 = "1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce"
CHROME_VERSION = "152.0.7977.30"  # hyperframes 0.9.13 managed chrome-headless-shell
HYPERFRAMES_VERSION = "0.9.13"
RENDER_USER = "hfrender"

# Adapted from hyperframes@0.9.13 dist/docker/Dockerfile.render (amd64 only), on a Python 3.12
# base so the fal runtime matches the local .venv.
DOCKERFILE = rf"""
FROM python:3.12-slim-bookworm

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip xz-utils util-linux iproute2 procps \
    libgbm1 libnss3 libatk-bridge2.0-0 libatk1.0-0 libdrm2 libxcomposite1 libxdamage1 \
    libxrandr2 libxfixes3 libxkbcommon0 libcups2 libasound2 libpangocairo-1.0-0 \
    libxshmfence1 libgtk-3-0 libdbus-1-3 libexpat1 libx11-xcb1 \
    fonts-liberation fonts-noto-color-emoji fonts-noto-cjk fonts-noto-core \
    fonts-noto-extra fonts-noto-ui-core fonts-freefont-ttf fonts-dejavu-core fontconfig \
    && rm -rf /var/lib/apt/lists/* && apt-get clean && fc-cache -f

# Node {NODE_VERSION} (sha256-checked official tarball)
RUN curl -fsSL -o /tmp/node.tar.xz https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-linux-x64.tar.xz \
    && echo "{NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --exclude='*/share/doc' --exclude='*/include' \
    && rm /tmp/node.tar.xz && node --version

# Pinned static FFmpeg (BtbN n8.0.1), same block as the package's Dockerfile.render
ARG FFMPEG_RELEASE=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-02-28-12-59
ARG FFMPEG_BUILD=ffmpeg-n8.0.1-66-g27b8d1a017
ARG FFMPEG_SHA256=26d2ecd0cefba99f9d1ea92252a3a4f743a58df4c1c3cf9f8bbaaa40b1fca5b0
RUN curl -fsSL -o /tmp/ffmpeg.tar.xz "$FFMPEG_RELEASE/$FFMPEG_BUILD-linux64-gpl-8.0.tar.xz" \
    && echo "$FFMPEG_SHA256  /tmp/ffmpeg.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/ffmpeg.tar.xz -C /usr/local/bin --strip-components=2 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe' \
    && rm /tmp/ffmpeg.tar.xz && ffmpeg -version | head -1 && ffprobe -version | head -1

# chrome-headless-shell {CHROME_VERSION} (BeginFrame capture), pre-installed so nothing downloads at render
RUN curl -fsSL -o /tmp/chs.zip https://storage.googleapis.com/chrome-for-testing-public/{CHROME_VERSION}/linux64/chrome-headless-shell-linux64.zip \
    && mkdir -p /opt/chrome && unzip -q /tmp/chs.zip -d /opt/chrome && rm /tmp/chs.zip \
    && chmod -R a+rX /opt/chrome \
    && /opt/chrome/chrome-headless-shell-linux64/chrome-headless-shell --no-sandbox --headless --dump-dom about:blank >/dev/null

ENV PRODUCER_HEADLESS_SHELL_PATH=/opt/chrome/chrome-headless-shell-linux64/chrome-headless-shell \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true PUPPETEER_SKIP_DOWNLOAD=true CONTAINER=true \
    HYPERFRAMES_NO_TELEMETRY=1 DO_NOT_TRACK=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_NO_AUTO_INSTALL=1

RUN npm install -g --no-fund --no-audit hyperframes@{HYPERFRAMES_VERSION} && hyperframes --version

# Unprivileged render user + loopback helper for the network-less namespace
RUN useradd --system --create-home --uid 10001 --shell /usr/sbin/nologin {RENDER_USER} \
    && printf '#!/bin/sh\nip link set lo up || exit 97\nexec "$@"\n' > /usr/local/bin/hf-lo-up \
    && chmod 755 /usr/local/bin/hf-lo-up

RUN pip install --no-cache-dir fal==1.85.0
"""

log = logging.getLogger("hf_render")


class HyperframesRender(
    fal.App,
    keep_alive=300,
    min_concurrency=0,
    max_concurrency=4,
):
    app_name = "hyperframes-render"
    app_auth = "private"
    machine_type = "XL"  # 8 vCPU / 30 GB: one Chrome per worker (~256 MB each) + ffmpeg
    image = ContainerImage.from_dockerfile_str(DOCKERFILE)
    local_python_modules = ["hf_render"]
    request_timeout = 900  # the app enforces 600 s itself; this is the platform backstop
    startup_timeout = 300
    skip_retry_conditions = ["timeout"]

    def setup(self) -> None:
        from hf_render.runner import (
            ALLOW_UNSANDBOXED_ENV,
            Sandbox,
            machine_resources,
            network_sandbox_mode,
            pick_workers,
            resolve_render_user,
        )

        logging.basicConfig(level=logging.INFO)
        res = machine_resources()
        self.workers = pick_workers(res)
        shm = res.get("shm_bytes")
        # hyperframes always launches Chrome with --disable-dev-shm-usage on Linux, so a small
        # /dev/shm only costs speed; still, drop to fewer workers when it is tiny.
        if shm is not None and shm < 64 * 1024**2:
            self.workers = max(1, min(self.workers, 2))
        self.sandbox = Sandbox()
        # Fail closed: raises SandboxUnavailable (app does not serve) unless the app is root and the
        # renderer really runs as the dedicated, unprivileged render user. No opt-out.
        self.sandbox.uid, self.sandbox.gid = resolve_render_user(RENDER_USER)
        self.sandbox.netns = self._probe_netns()
        # Fail closed: raises (app does not serve) unless netns works or the opt-out is set.
        self.sandbox_mode = network_sandbox_mode(self.sandbox.netns)
        if self.sandbox_mode == "network-unsandboxed":
            for _ in range(3):
                print(
                    f"[hf_render] !!! WARNING: {ALLOW_UNSANDBOXED_ENV}=1 — renders run WITHOUT network "
                    "isolation; untrusted HTML/JS in bundles can reach the network !!!",
                    flush=True,
                )
            log.warning("renders are NOT network-sandboxed (%s=1)", ALLOW_UNSANDBOXED_ENV)
        # PID namespace is best effort: every render-user process is SIGKILLed after each job
        # (pkill -u) either way; the namespace additionally kills detached Chromes with PID 1.
        self.sandbox.pidns = self._probe_pidns()
        version = subprocess.run(["hyperframes", "--version"], capture_output=True, text=True, timeout=60)
        print(
            f"[hf_render] setup: hyperframes={version.stdout.strip()} cpus={res['cpus']} "
            f"mem={res['mem_bytes']} shm={shm} workers={self.workers} "
            f"render_uid={self.sandbox.uid} netns={self.sandbox.netns} pidns={self.sandbox.pidns} "
            f"sandbox={self.sandbox_mode}",
            flush=True,
        )

    def _probe_netns(self) -> bool:
        from hf_render.runner import probe_netns

        return probe_netns(self.sandbox)

    def _probe_pidns(self) -> bool:
        from hf_render.runner import probe_pidns

        return probe_pidns(self.sandbox, netns=self.sandbox.netns)

    def _upload(self, request: Request):
        from fal.toolkit import File

        def upload(path, content_type: str) -> str:
            return File.from_path(path, content_type=content_type, request=request).url

        return upload

    def _run(self, input: RenderInput, request: Request, response: Response) -> RenderOutput:
        from hf_render.pipeline import run_job

        started = time.monotonic()
        try:
            job = run_job(
                input,
                upload=self._upload(request),
                sandbox=self.sandbox,
                workers=self.workers,
                started=started,
            )
        except RenderError as err:
            print(f"[hf_render] {err.type}: {err.detail()[0]['msg']} {err.detail()[0]['ctx']}"[:2000], flush=True)
            raise HTTPException(err.status_code, detail=err.detail(), headers=err.headers()) from None
        except Exception as exc:  # never bill, never leak internals
            log.exception("unexpected render error")
            err = render_failed("internal error", error=type(exc).__name__)
            raise HTTPException(err.status_code, detail=err.detail(), headers=err.headers()) from None
        response.headers["x-fal-billable-units"] = f"{job.units:g}"
        print(
            f"[hf_render] ok duration={job.output.video.duration} render={job.output.render_time_seconds}s "
            f"total={time.monotonic() - started:.2f}s units={job.units:g}",
            flush=True,
        )
        return job.output

    @fal.endpoint("/info")
    def info(self) -> dict:
        return {"sandbox": self.sandbox_mode, "workers": self.workers}

    @fal.endpoint("/")
    def root(self, input: RenderInput, request: Request, response: Response) -> RenderOutput:
        return self._run(input, request, response)

    @fal.endpoint("/render")
    def render(self, input: RenderInput, request: Request, response: Response) -> RenderOutput:
        return self._run(input, request, response)

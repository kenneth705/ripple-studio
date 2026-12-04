"""One render job end to end, independent of fal (upload is injected)."""

from __future__ import annotations

import json
import logging
import os
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import archive
from .billing import billable_units, billed_output_seconds
from .composition import (
    CONTENT_TYPES,
    check_duration,
    check_output_duration,
    parse_composition,
    resolve_size,
    validate_variables,
)
from .errors import invalid_archive, scrub_paths, timeout
from .models import RenderInput, RenderOutput, ThumbnailOutput, VideoOutput
from .runner import (
    RenderOptions,
    Sandbox,
    build_command,
    classify_failure,
    extract_thumbnail,
    ffprobe,
    renderer_env,
    run_process,
    secure_copy_output,
)

log = logging.getLogger("hf_render")

WALL_CLOCK_LIMIT_S = 600
POST_RENDER_RESERVE_S = 45  # ffprobe + thumbnail + uploads

# (path, content_type) -> url
Uploader = Callable[[Path, str], str]


@dataclass
class JobResult:
    output: RenderOutput
    units: float


def run_job(
    inp: RenderInput,
    *,
    upload: Uploader,
    sandbox: Sandbox,
    workers: int,
    work_root: Path | None = None,
    download: Callable[..., int] = archive.download,
    started: float | None = None,
) -> JobResult:
    """Job dir layout (production, renderer = dedicated uid):

        hfjob-XXXX/        root-owned 0711 (renderer can traverse, not list or write)
          private/         root-owned 0700: bundle.zip, final output copy, thumbnail
          variables.json   root-owned 0644 (renderer reads it)
          project/ home/ tmp/ out/   owned by the render user: the only places it can write
    """
    sandbox.check()
    started = time.monotonic() if started is None else started
    deadline = started + WALL_CLOCK_LIMIT_S
    root = Path(tempfile.mkdtemp(prefix="hfjob-", dir=str(work_root) if work_root else None))
    try:
        private = root / "private"
        private.mkdir(mode=0o700)
        zip_path = private / "bundle.zip"
        project = root / "project"
        out_dir = root / "out"
        home = root / "home"
        tmp = root / "tmp"
        renderer_dirs = (project, out_dir, home, tmp)
        for d in renderer_dirs:
            d.mkdir(mode=0o700)

        size = download(inp.project_url, zip_path, deadline=deadline)
        log.info("downloaded bundle: %d bytes", size)
        plan = archive.open_and_extract(zip_path, project)
        zip_path.unlink()
        comp_rel = archive.check_composition(inp.composition, plan)
        try:
            html = (project / comp_rel).read_text("utf-8")
        except UnicodeDecodeError:
            raise invalid_archive("composition is not UTF-8", composition=inp.composition) from None
        info = parse_composition(html)
        check_duration(info)
        out_w, out_h, resolution = resolve_size(info, inp.width, inp.height)
        validate_variables(inp.variables, info, plan.files, inp.strict_variables)

        variables_file = root / "variables.json"
        variables_file.write_text(json.dumps(inp.variables))
        os.chmod(variables_file, 0o644)
        output = out_dir / f"render.{inp.format}"
        opts = RenderOptions(
            project_dir=project,
            composition=comp_rel.as_posix(),
            output=output,
            variables_file=variables_file,
            fps=inp.fps,
            quality=inp.quality,
            format=inp.format,
            strict_variables=inp.strict_variables,
            workers=workers,
            resolution=resolution,
        )
        cmd = build_command(opts, netns=sandbox.netns, pidns=sandbox.pidns)
        env = renderer_env(home, tmp)
        if sandbox.uid is not None:
            os.chmod(root, 0o711)
            for d in renderer_dirs:
                _chown_tree(d, sandbox.uid, sandbox.gid)
        remaining = deadline - time.monotonic() - POST_RENDER_RESERVE_S
        if remaining <= 5:
            raise timeout("no time left to render", limit_s=WALL_CLOCK_LIMIT_S)
        log.info("render: %s", scrub_paths(" ".join(cmd[cmd.index("render") - 1 :])))
        rc, render_seconds, tail = run_process(cmd, env=env, cwd=project, timeout_s=remaining, sandbox=sandbox)
        if rc != 0:
            log.warning("render failed rc=%s\n%s", rc, scrub_paths(tail))
            raise classify_failure(rc, tail, scrub=[str(root), str(root.resolve())])
        log.info("render ok in %.2fs", render_seconds)

        # Every renderer process is dead now (run_process reaps them). Take the output out of the
        # renderer-writable dir and only ever touch that copy.
        final = private / f"render.{inp.format}"
        secure_copy_output(output, final, owner_uid=sandbox.uid)
        probe = ffprobe(final)
        check_output_duration(probe.duration)
        thumb = private / "thumbnail.jpg"
        extract_thumbnail(final, thumb, probe.duration)
        if time.monotonic() > deadline:
            raise timeout("request exceeded the wall-clock limit", limit_s=WALL_CLOCK_LIMIT_S)

        content_type = CONTENT_TYPES[inp.format]
        video_url = upload(final, content_type)
        thumb_url = upload(thumb, "image/jpeg")
        billed = billed_output_seconds(probe.duration)
        result = RenderOutput(
            video=VideoOutput(
                url=video_url,
                width=probe.width,
                height=probe.height,
                duration=probe.duration,
                fps=probe.fps,
                content_type=content_type,
            ),
            thumbnail=ThumbnailOutput(url=thumb_url),
            render_time_seconds=round(render_seconds, 3),
            billed_output_seconds=billed,
        )
        if (probe.width, probe.height) != (out_w, out_h):
            log.warning("output %sx%s differs from requested %sx%s", probe.width, probe.height, out_w, out_h)
        return JobResult(result, billable_units(probe.duration, probe.width, probe.height))
    finally:
        archive.cleanup(root)


def _chown_tree(root: Path, uid: int, gid: int | None) -> None:
    g = -1 if gid is None else gid
    for dirpath, dirnames, filenames in os.walk(root):
        os.chown(dirpath, uid, g)
        for name in filenames:
            os.chown(os.path.join(dirpath, name), uid, g, follow_symlinks=False)

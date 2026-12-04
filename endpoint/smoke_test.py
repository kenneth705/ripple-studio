"""Smoke test for the hyperframes-render fal app.

Builds bundles from endpoint/sample-bundle (adds a 1:1 root, index-1x1.html), uploads them to fal
storage and calls the deployed app through the queue. FAL_KEY must be in the environment.

    .venv/bin/python endpoint/smoke_test.py --app <owner>/hyperframes-render
    .venv/bin/python endpoint/smoke_test.py --local   # run the pipeline on this machine, no fal

Outputs (mp4, thumbnails, frames, results.json) go to --out (default: a temp dir).
"""

from __future__ import annotations

import argparse
import io
import json
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
SPIKE = HERE / "sample-bundle"

CHANGED_VARS = {"headline": "Payroll that runs itself", "cta": "Book a demo", "brandColor": "#0b6b3a"}


def build_bundle(dest: Path) -> Path:
    """Zip the sample bundle (zip root = project root) plus a 1:1 root composition."""
    html = (SPIKE / "index.html").read_text()
    square = (
        html.replace('data-resolution="portrait"', 'data-resolution="square"')
        .replace("width=1080, height=1920", "width=1080, height=1080")
        .replace("height: 1920px", "height: 1080px")
        .replace('data-height="1920"', 'data-height="1080"')
        .replace("top: 620px; width: 800px; height: 1000px", "top: 380px; width: 520px; height: 520px; left: 280px")
        .replace("top: 1660px", "top: 920px")
    )
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(SPIKE.rglob("*")):
            rel = p.relative_to(SPIKE).as_posix()
            if p.is_dir() or rel.startswith((".", "renders/")) or "/." in rel:
                continue
            zf.write(p, rel)
        zf.writestr("index-1x1.html", square)
    return dest


def build_malicious(dest: Path) -> Path:
    with zipfile.ZipFile(dest, "w") as zf:
        zf.writestr("index.html", (SPIKE / "index.html").read_text())
        zf.writestr("../../etc/evil.html", "<html></html>")
        link = zipfile.ZipInfo("assets/creds.txt")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(link, "/proc/self/environ")
    return dest


def build_oversize(dest: Path) -> Path:
    """Root composition authored at 8000x8000 (above the 4096 per-side cap)."""
    html = (SPIKE / "index.html").read_text().replace('data-width="1080"', 'data-width="8000"').replace(
        'data-height="1920"', 'data-height="8000"'
    )
    with zipfile.ZipFile(dest, "w") as zf:
        zf.writestr("index.html", html)
    return dest


def build_conflict(dest: Path) -> Path:
    """A file and a directory with the same name (extraction OSError -> invalid_archive)."""
    with zipfile.ZipFile(dest, "w") as zf:
        zf.writestr("index.html", (SPIKE / "index.html").read_text())
        zf.writestr("a.js", "x")
        zf.writestr("a.js/b.js", "y")
    return dest


def ffprobe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=codec_name,width,height,avg_frame_rate,nb_frames:format=duration", "-of", "json", str(path)],
        capture_output=True, check=True, text=True,
    ).stdout
    return json.loads(out)


def grab_frames(video: Path, out_dir: Path, tag: str, times=(0.6, 3.2)) -> list[str]:
    paths = []
    for t in times:
        p = out_dir / f"{tag}-t{t}.png"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(t), "-i", str(video), "-frames:v", "1", str(p)], check=True)
        paths.append(str(p))
    return paths


def download(url: str, dest: Path) -> None:
    import urllib.request

    with urllib.request.urlopen(url, timeout=120) as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f)


# --------------------------------------------------------------------------- remote


def run_remote(app: str, out: Path) -> list[dict]:
    import fal_client

    bundle = build_bundle(out / "bundle.zip")
    bad = build_malicious(out / "malicious.zip")
    t = time.monotonic()
    bundle_url = fal_client.upload_file(str(bundle))
    bad_url = fal_client.upload_file(str(bad))
    print(f"uploaded bundles in {time.monotonic() - t:.1f}s")

    cases = [
        ("default", {"project_url": bundle_url}),
        ("vars-1x1", {"project_url": bundle_url, "composition": "index-1x1.html", "variables": CHANGED_VARS,
                      "quality": "draft"}),
        ("warm-default", {"project_url": bundle_url}),
        ("bad-vars", {"project_url": bundle_url, "variables": {"bogus": 1}}),
        ("malicious", {"project_url": bad_url}),
    ]
    results = []
    for name, args in cases:
        t0 = time.monotonic()
        handle = fal_client.submit(f"{app}/render", arguments=args)
        queued_at = None
        status = None
        for status in handle.iter_events(with_logs=False, interval=0.5):
            if queued_at is None and type(status).__name__ == "InProgress":
                queued_at = time.monotonic()
        rec = {"case": name, "request_id": handle.request_id}
        try:
            res = handle.get()
            rec["ok"] = True
            rec["result"] = res
        except Exception as exc:  # fal_client raises on non-2xx
            rec["ok"] = False
            rec["error"] = getattr(exc, "response", None) and exc.response.text or str(exc)
            rec["status_code"] = getattr(getattr(exc, "response", None), "status_code", None)
        rec["total_latency_s"] = round(time.monotonic() - t0, 2)
        rec["queue_wait_s"] = round(queued_at - t0, 2) if queued_at else None
        results.append(rec)
        print(json.dumps(rec)[:600])
        if rec["ok"]:
            v = out / f"{name}.mp4"
            download(res["video"]["url"], v)
            download(res["thumbnail"]["url"], out / f"{name}-thumb.jpg")
            rec["ffprobe"] = ffprobe(v)
            rec["frames"] = grab_frames(v, out, name)
    return results


# --------------------------------------------------------------------------- local


def run_local(out: Path) -> list[dict]:
    sys.path.insert(0, str(HERE))
    from hf_render.models import RenderInput
    from hf_render.pipeline import run_job
    from hf_render.errors import RenderError
    from hf_render.runner import Sandbox

    print("LOCAL DEV MODE: no render user / network / PID namespace isolation (production fails closed)")
    bundle = build_bundle(out / "bundle.zip")
    bad = build_malicious(out / "malicious.zip")
    big = build_oversize(out / "oversize.zip")
    conflict = build_conflict(out / "conflict.zip")
    store = out / "store"
    store.mkdir(exist_ok=True)

    def fake_download(url: str, dest: Path, **_kw) -> int:
        src = {"bundle": bundle, "bad": bad, "big": big, "conflict": conflict}[url.rsplit("/", 1)[1]]
        shutil.copy(src, dest)
        return dest.stat().st_size

    def fake_upload(path: Path, ct: str) -> str:
        target = store / f"{time.time_ns()}-{path.name}"
        shutil.copy(path, target)
        return target.as_uri()

    cases = [
        ("default", {"project_url": "https://local/bundle"}),
        ("vars-1x1", {"project_url": "https://local/bundle", "composition": "index-1x1.html",
                      "variables": CHANGED_VARS, "quality": "draft"}),
        ("bad-vars", {"project_url": "https://local/bundle", "variables": {"bogus": 1}}),
        ("malicious", {"project_url": "https://local/bad"}),
        ("oversize", {"project_url": "https://local/big"}),
        ("conflict", {"project_url": "https://local/conflict"}),
    ]
    results = []
    for name, args in cases:
        t0 = time.monotonic()
        rec = {"case": name}
        try:
            job = run_job(RenderInput(**args), upload=fake_upload, sandbox=Sandbox.for_local_dev(), workers=4, download=fake_download)
            rec.update(ok=True, result=job.output.model_dump(), units=job.units)
            v = Path(job.output.video.url.removeprefix("file://"))
            rec["ffprobe"] = ffprobe(v)
            rec["frames"] = grab_frames(v, out, name)
        except RenderError as e:
            rec.update(ok=False, units=0, error={"status": e.status_code, "detail": e.detail()})
        rec["total_latency_s"] = round(time.monotonic() - t0, 2)
        results.append(rec)
        print(json.dumps(rec)[:700])
    return results


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", help="deployed app id, e.g. myuser/hyperframes-render")
    ap.add_argument("--local", action="store_true")
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    out = a.out or Path(tempfile.mkdtemp(prefix="hf-smoke-"))
    out.mkdir(parents=True, exist_ok=True)
    if a.local:
        results = run_local(out)
    elif a.app:
        results = run_remote(a.app, out)
    else:
        ap.error("pass --app or --local")
    (out / "results.json").write_text(json.dumps(results, indent=2))
    print(f"results: {out / 'results.json'}")


if __name__ == "__main__":
    main()

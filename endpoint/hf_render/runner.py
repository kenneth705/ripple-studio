"""Run the hyperframes CLI as a locked-down subprocess and inspect its output."""

from __future__ import annotations

import errno
import json
import os
import re
import signal
import stat
import subprocess
import threading
import time
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any, Sequence

from .composition import QUALITY_FLAGS
from .errors import invalid_variables, render_failed, timeout

HYPERFRAMES_BIN = os.environ.get("HF_RENDER_BIN", "hyperframes")
FFPROBE_BIN = os.environ.get("HF_FFPROBE_BIN", "ffprobe")
FFMPEG_BIN = os.environ.get("HF_FFMPEG_BIN", "ffmpeg")
LO_UP_WRAPPER = "/usr/local/bin/hf-lo-up"

# Only these variables are copied from the app's environment into the renderer.
# Everything else (FAL_KEY, FAL_KEY_ID/SECRET, cloud creds, ...) is dropped.
ENV_PASSTHROUGH = (
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "PRODUCER_HEADLESS_SHELL_PATH",
    "HYPERFRAMES_BROWSER_PATH",
    "HYPERFRAMES_FFMPEG_PATH",
    "HYPERFRAMES_FFPROBE_PATH",
    "FONTCONFIG_PATH",
    "FONTCONFIG_FILE",
    "NODE_PATH",
)
ENV_FIXED = {
    "HYPERFRAMES_NO_TELEMETRY": "1",
    "DO_NOT_TRACK": "1",
    "HYPERFRAMES_NO_UPDATE_CHECK": "1",
    "HYPERFRAMES_NO_AUTO_INSTALL": "1",
    "PUPPETEER_SKIP_CHROMIUM_DOWNLOAD": "true",
    "PUPPETEER_SKIP_DOWNLOAD": "true",
    "CONTAINER": "true",
    "CI": "1",
    "NO_COLOR": "1",
}
_SECRETISH = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH", re.I)


def renderer_env(home: Path, tmp: Path, base: dict[str, str] | None = None) -> dict[str, str]:
    base = dict(os.environ if base is None else base)
    env = {k: base[k] for k in ENV_PASSTHROUGH if k in base}
    env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
    env.update(ENV_FIXED)
    env["HOME"] = str(home)
    env["TMPDIR"] = str(tmp)
    env["XDG_CACHE_HOME"] = str(home / ".cache")
    env["XDG_CONFIG_HOME"] = str(home / ".config")
    env["HYPERFRAMES_CACHE_DIR"] = str(home / ".cache" / "hyperframes")
    env["HYPERFRAMES_FONT_CACHE_DIR"] = str(home / ".cache" / "hyperframes" / "fonts")
    env["HYPERFRAMES_EXTRACT_CACHE_DIR"] = str(tmp / "extract-cache")
    leaked = [k for k in env if _SECRETISH.search(k)]
    if leaked:  # defensive: the allowlist above never includes these
        raise RuntimeError(f"secret-like env var in renderer env: {leaked}")
    return env


@dataclass
class RenderOptions:
    project_dir: Path
    composition: str
    output: Path
    variables_file: Path
    fps: int
    quality: str
    format: str
    strict_variables: bool
    workers: int
    resolution: str | None = None


def isolation_prefix(*, netns: bool, pidns: bool) -> list[str]:
    """``unshare`` wrapper. The user namespace is what lets an unprivileged user create the others.
    netns: empty network namespace (loopback brought up by hf-lo-up).
    pidns: the renderer is PID 1 of a fresh PID namespace; ``--kill-child`` SIGKILLs it when unshare
    dies, and when PID 1 dies the kernel kills every process in the namespace, including Chromes
    that puppeteer launched detached in their own process group."""
    if not (netns or pidns):
        return []
    cmd = ["unshare", "--user", "--map-root-user"]
    if netns:
        cmd.append("--net")
    if pidns:
        cmd += ["--pid", "--fork", "--kill-child"]
    cmd.append("--")
    if netns:
        cmd.append(LO_UP_WRAPPER)
    return cmd


def build_command(opts: RenderOptions, *, netns: bool = False, pidns: bool = False) -> list[str]:
    cmd = [
        HYPERFRAMES_BIN,
        "render",
        str(opts.project_dir),
        "--composition",
        opts.composition,
        "--output",
        str(opts.output),
        "--fps",
        str(opts.fps),
        "--quality",
        QUALITY_FLAGS[opts.quality],
        "--format",
        opts.format,
        "--variables-file",
        str(opts.variables_file),
        "--workers",
        str(max(1, opts.workers)),
        "--no-browser-gpu",
    ]
    if opts.strict_variables:
        cmd.append("--strict-variables")
    if opts.resolution:
        cmd += ["--resolution", opts.resolution]
    return isolation_prefix(netns=netns, pidns=pidns) + cmd


# --------------------------------------------------------------------------- process


@dataclass
class Sandbox:
    """How the renderer is isolated on this runner (decided once in setup()).

    Production (``local_dev=False``) requires a dedicated render uid that is neither root nor the
    app's own uid; ``run_process`` refuses to start otherwise. ``local_dev`` is only for running
    the pipeline on a developer machine (smoke_test.py --local, macOS has no namespaces)."""

    uid: int | None = None
    gid: int | None = None
    netns: bool = False
    pidns: bool = False
    local_dev: bool = False

    @classmethod
    def for_local_dev(cls) -> "Sandbox":
        return cls(local_dev=True)

    def check(self) -> None:
        if self.local_dev:
            return
        if self.uid is None or self.uid == 0 or self.uid in (os.getuid(), os.geteuid()):
            raise SandboxUnavailable(
                "renderer would not run as the dedicated render user; refusing to render untrusted HTML/JS"
            )


def _limits() -> None:  # runs in the child, after setuid
    import resource

    def cap(which: int, value: int) -> None:
        try:
            soft, hard = resource.getrlimit(which)
            if hard != resource.RLIM_INFINITY:
                value = min(value, hard)
            resource.setrlimit(which, (value, value))
        except (ValueError, OSError):
            pass

    cap(resource.RLIMIT_CORE, 0)
    cap(resource.RLIMIT_FSIZE, 16 * 1024**3)
    cap(resource.RLIMIT_NOFILE, 8192)
    cap(resource.RLIMIT_NPROC, 8192)


LOG_TAIL_KEEP = 64 * 1024  # bytes of renderer output kept in memory; the rest is dropped
LOG_TAIL_LIMIT = 4000  # bytes of that returned to callers / logs


class LogTail:
    """Drains the renderer's stdout+stderr pipe in a thread, keeping only the last
    ``LOG_TAIL_KEEP`` bytes. Nothing touches disk, so a composition that spams console.* cannot fill
    disk or RAM, and the child never blocks on a full pipe (capping never fails a render)."""

    def __init__(self, stream, keep: int = LOG_TAIL_KEEP) -> None:
        self._stream = stream
        self._keep = keep
        self._buf = bytearray()
        self.total = 0
        self._thread = threading.Thread(target=self._drain, name="hf-render-log", daemon=True)
        self._thread.start()

    def _drain(self) -> None:
        fd = self._stream.fileno()
        try:
            while True:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                self.total += len(chunk)
                self._buf += chunk
                if len(self._buf) > 2 * self._keep:
                    del self._buf[: -self._keep]
        except (OSError, ValueError):
            pass

    def finish(self, timeout_s: float = 5.0) -> None:
        """Wait for EOF (every writer is dead once the job's processes are killed); give up after
        ``timeout_s`` and close our end."""
        self._thread.join(timeout_s)
        try:
            self._stream.close()
        except OSError:
            pass

    @property
    def truncated(self) -> bool:
        return self.total > len(self._buf)

    def text(self, limit: int = LOG_TAIL_LIMIT) -> str:
        data = bytes(self._buf[-limit:])
        text = data.decode("utf-8", "replace")
        return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)


# One render at a time per runner process: the "no render-user process survives a job" invariant
# below (pkill -u) is per uid, so concurrent jobs would kill each other. fal runs one request per
# runner by default (max_multiplexing=1), so this costs nothing.
_JOB_LOCK = threading.Lock()


def run_process(
    cmd: Sequence[str],
    *,
    env: dict[str, str],
    cwd: Path,
    timeout_s: float,
    sandbox: Sandbox,
) -> tuple[int, float, str]:
    """Run the renderer; kill every process of the job afterwards (timeout or not).
    Returns (returncode, seconds, log tail)."""
    sandbox.check()
    kwargs: dict[str, Any] = {}
    if sandbox.uid is not None:
        kwargs.update(user=sandbox.uid, group=sandbox.gid, extra_groups=[])
    with _JOB_LOCK:
        if sandbox.uid is not None:
            ensure_no_user_processes(sandbox.uid, when="before render")
        started = time.monotonic()
        proc = subprocess.Popen(
            list(cmd),
            env=env,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            preexec_fn=_limits,
            close_fds=True,
            **kwargs,
        )
        tail = LogTail(proc.stdout)
        timed_out = False
        try:
            rc = proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            timed_out = True
            rc = -9
        finally:
            _kill_group(proc)  # unshare/node group; with pidns this also takes down the namespace
            try:
                if sandbox.uid is not None:
                    ensure_no_user_processes(sandbox.uid, when="after render")
            finally:
                tail.finish()
        seconds = time.monotonic() - started
    if timed_out:
        raise timeout("render exceeded the wall-clock limit", limit_s=round(timeout_s))
    return rc, seconds, tail.text()


def _kill_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def user_processes(uid: int) -> list[int]:
    """PIDs of every process owned by ``uid`` (procps ``pgrep``)."""
    out = subprocess.run(["pgrep", "-u", str(uid)], capture_output=True, text=True, timeout=10)
    if out.returncode == 1:  # nothing matched
        return []
    if out.returncode != 0:
        raise render_failed("could not list renderer processes", rc=out.returncode)
    return [int(p) for p in out.stdout.split() if p.isdigit()]


def ensure_no_user_processes(uid: int, *, when: str, wait_s: float = 5.0) -> None:
    """SIGKILL every process of the render user (Chromes that escaped the process group included)
    and verify none remain. Raises render_failed if any survive, so no job starts next to leftovers
    of a previous one."""
    deadline = time.monotonic() + wait_s
    while True:
        try:
            subprocess.run(["pkill", "-KILL", "-u", str(uid)], capture_output=True, timeout=10)
            left = user_processes(uid)
        except (OSError, subprocess.SubprocessError) as exc:
            raise render_failed("could not reap renderer processes", error=type(exc).__name__) from None
        if not left:
            return
        if time.monotonic() > deadline:
            raise render_failed(f"renderer processes survived ({when})", count=len(left))
        time.sleep(0.1)


# --------------------------------------------------------------------------- output handling


def secure_copy_output(src: Path, dest: Path, *, owner_uid: int | None) -> int:
    """Copy the renderer's output into a dir the renderer cannot write (``dest``'s parent).

    The renderer owns ``src``'s directory, so it may have left a symlink, FIFO, device or hard link
    there. Open without following symlinks (and without blocking on a FIFO), require a regular file
    with one link owned by the render user, and copy from that same descriptor. Everything after
    this (ffprobe, thumbnail, upload) only touches the copy."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(src, flags)
    except FileNotFoundError:
        raise render_failed("render produced no output file") from None
    except OSError as exc:
        raise render_failed("render output is not a regular file", error=errno.errorcode.get(exc.errno or 0, "OSError")) from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise render_failed("render output is not a regular file")
        if st.st_nlink != 1:
            raise render_failed("render output has extra hard links")
        if owner_uid is not None and st.st_uid != owner_uid:
            raise render_failed("render output has an unexpected owner")
        if st.st_size == 0:
            raise render_failed("render produced no output file")
        os.set_blocking(fd, True)
        out_fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(out_fd, "wb") as out, os.fdopen(fd, "rb", closefd=False) as inp:
            copied = 0
            while True:
                chunk = inp.read(1024 * 1024)
                if not chunk:
                    break
                copied += len(chunk)
                out.write(chunk)
        return copied
    finally:
        os.close(fd)


def classify_failure(rc: int, log_tail: str, scrub: Sequence[str] = ()) -> Exception:
    for s in scrub:
        log_tail = log_tail.replace(s, "<work>")
    lines = [ln for ln in log_tail.splitlines() if ln.strip() and "[Render:trace]" not in ln]
    if "Variable validation failed" in log_tail or "Variable issues" in log_tail:
        issues = [ln.strip() for ln in lines if "Variable" in ln and "validation failed" not in ln]
        return invalid_variables("hyperframes rejected the variables", issues=issues[-20:])
    return render_failed("hyperframes render failed", exit_code=rc, log_tail="\n".join(lines[-25:]))


# --------------------------------------------------------------------------- inspection


@dataclass
class ProbeResult:
    width: int
    height: int
    duration: float
    fps: float


def ffprobe(path: Path) -> ProbeResult:
    if not path.is_file() or path.stat().st_size == 0:
        raise render_failed("render produced no output file")
    # path is the root-owned copy made by secure_copy_output, never the renderer's file.
    try:
        out = subprocess.run(
            [
                FFPROBE_BIN,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height,avg_frame_rate,r_frame_rate,duration:format=duration",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            timeout=60,
            check=True,
        ).stdout
        data = json.loads(out)
        stream = data["streams"][0]
        duration = _float(data.get("format", {}).get("duration")) or _float(stream.get("duration"))
        fps = _rate(stream.get("avg_frame_rate")) or _rate(stream.get("r_frame_rate"))
        result = ProbeResult(int(stream["width"]), int(stream["height"]), duration or 0.0, fps or 0.0)
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, IndexError) as exc:
        raise render_failed("ffprobe could not read the output", error=str(exc)[:300]) from None
    if result.duration <= 0:
        raise render_failed("output has zero duration")
    return result


def _float(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f > 0 else None


def _rate(v: Any) -> float | None:
    if not v or v in ("0/0", "N/A"):
        return None
    try:
        r = Fraction(v)
    except (ValueError, ZeroDivisionError):
        return None
    return round(float(r), 3) if r > 0 else None


def thumbnail_time(duration: float) -> float:
    return min(1.0, duration / 2)


def extract_thumbnail(video: Path, dest: Path, duration: float) -> None:
    t = thumbnail_time(duration)
    try:
        subprocess.run(
            [FFMPEG_BIN, "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", str(video), "-frames:v", "1", "-q:v", "3", str(dest)],
            capture_output=True,
            timeout=60,
            check=True,
        )
    except (subprocess.SubprocessError, OSError) as exc:
        raise render_failed("thumbnail extraction failed", error=str(exc)[:300]) from None
    if not dest.is_file() or dest.stat().st_size == 0:
        raise render_failed("thumbnail extraction produced no file")


# --------------------------------------------------------------------------- machine sizing


def machine_resources() -> dict[str, Any]:
    cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
    try:
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()
        if quota != "max":
            cpus = min(cpus, max(1, int(int(quota) / int(period))))
    except (OSError, ValueError):
        pass
    mem = None
    try:
        raw = Path("/sys/fs/cgroup/memory.max").read_text().strip()
        if raw != "max":
            mem = int(raw)
    except (OSError, ValueError):
        pass
    if mem is None:
        try:
            for line in Path("/proc/meminfo").read_text().splitlines():
                if line.startswith("MemTotal:"):
                    mem = int(line.split()[1]) * 1024
        except (OSError, ValueError):
            pass
    shm = None
    try:
        st = os.statvfs("/dev/shm")
        shm = st.f_frsize * st.f_blocks
    except OSError:
        pass
    return {"cpus": cpus, "mem_bytes": mem, "shm_bytes": shm}


def pick_workers(res: dict[str, Any], cap: int = 6) -> int:
    cpus = int(res.get("cpus") or 1)
    mem = res.get("mem_bytes")
    by_mem = cap if mem is None else max(1, int((mem / 1024**3 - 3) // 1.5))
    return max(1, min(cpus, by_mem, cap))


ALLOW_UNSANDBOXED_ENV = "HF_ALLOW_UNSANDBOXED_NETWORK"


class SandboxUnavailable(RuntimeError):
    """Network-namespace isolation is unavailable and no explicit opt-out was given."""


def network_sandbox_mode(netns_ok: bool, env=None) -> str:
    """Fail-closed policy: "netns" when isolated, "network-unsandboxed" only with the explicit
    opt-out env var (exactly "1"); otherwise raise SandboxUnavailable so the app never serves."""
    import os

    env = os.environ if env is None else env
    if netns_ok:
        return "netns"
    if env.get(ALLOW_UNSANDBOXED_ENV) == "1":
        return "network-unsandboxed"
    raise SandboxUnavailable(
        "network-namespace isolation is unavailable on this runner; refusing to render untrusted "
        f"HTML/JS with network access. Set {ALLOW_UNSANDBOXED_ENV}=1 to explicitly opt out."
    )


# --------------------------------------------------------------------------- setup probes (Linux)


def resolve_render_user(name: str, *, euid: int | None = None, getpwnam=None, run=None) -> tuple[int, int]:
    """Fail closed unless the renderer will really run as the dedicated user ``name``.

    The app must be root (only root can drop to another uid), the user must exist with a uid/gid
    that is neither root's nor the app's, and a probe process started with that uid must report it.
    Raises SandboxUnavailable otherwise: never render untrusted HTML/JS as root or as the app."""
    import pwd

    euid = os.geteuid() if euid is None else euid
    getpwnam = getpwnam or pwd.getpwnam
    run = run or subprocess.run
    if euid != 0:
        raise SandboxUnavailable(
            f"app runs as uid {euid}, not root: cannot drop the renderer to {name!r}; refusing to serve"
        )
    try:
        pw = getpwnam(name)
    except KeyError:
        raise SandboxUnavailable(f"render user {name!r} does not exist; refusing to serve") from None
    uid, gid = pw.pw_uid, pw.pw_gid
    if uid == 0 or gid == 0 or uid == euid:
        raise SandboxUnavailable(f"render user {name!r} has uid {uid}/gid {gid}; it must not be root or the app user")
    try:
        out = run(
            ["id", "-u"],
            user=uid,
            group=gid,
            extra_groups=[],
            capture_output=True,
            text=True,
            timeout=20,
            env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise SandboxUnavailable(f"cannot start a process as {name!r}: {exc}") from None
    if out.returncode != 0 or out.stdout.strip() != str(uid):
        raise SandboxUnavailable(f"privilege drop to {name!r} did not take effect (id -u={out.stdout.strip()!r})")
    return uid, gid


def _probe_kwargs(sandbox: Sandbox) -> dict[str, Any]:
    kwargs: dict[str, Any] = dict(capture_output=True, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")})
    if sandbox.uid is not None:
        kwargs.update(user=sandbox.uid, group=sandbox.gid, extra_groups=[])
    return kwargs


def probe_netns(sandbox: Sandbox, run=None) -> bool:
    """True if the renderer can run in a fresh network namespace (loopback only, egress blocked)."""
    run = run or subprocess.run
    base = isolation_prefix(netns=True, pidns=False)
    try:
        ok = run(base + ["true"], timeout=20, **_probe_kwargs(sandbox))
        if ok.returncode != 0:
            print(f"[hf_render] netns unavailable: rc={ok.returncode} {ok.stderr.decode()[-300:]}", flush=True)
            return False
        egress = run(
            base + ["curl", "-sS", "-m", "5", "-o", "/dev/null", "https://registry.npmjs.org/"],
            timeout=30,
            **_probe_kwargs(sandbox),
        )
        return egress.returncode != 0
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[hf_render] netns probe failed: {exc}", flush=True)
        return False


def probe_pidns(sandbox: Sandbox, *, netns: bool, run=None) -> bool:
    """True if the renderer can run as PID 1 of a fresh PID namespace (with the same netns flags the
    render will use)."""
    run = run or subprocess.run
    cmd = isolation_prefix(netns=netns, pidns=True) + ["sh", "-c", "echo $$"]
    try:
        out = run(cmd, timeout=20, **_probe_kwargs(sandbox))
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[hf_render] pidns probe failed: {exc}", flush=True)
        return False
    ok = out.returncode == 0 and out.stdout.strip() in (b"1", "1")
    if not ok:
        err = out.stderr.decode(errors="replace") if isinstance(out.stderr, bytes) else str(out.stderr)
        print(f"[hf_render] pidns unavailable: rc={out.returncode} {err[-300:]}", flush=True)
    return ok

"""Regression tests for the security review findings (see endpoint/README.md, Security)."""

from __future__ import annotations

import errno
import io
import os
import socket
import stat
import subprocess
import sys
import threading
import time
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from hf_render import archive, pipeline, runner
from hf_render.composition import (
    MAX_OUTPUT_SECONDS,
    CompositionInfo,
    check_output_duration,
    parse_composition,
    resolve_size,
)
from hf_render.errors import RenderError, invalid_archive, scrub_paths
from hf_render.models import RenderInput
from hf_render.runner import (
    LogTail,
    ProbeResult,
    Sandbox,
    SandboxUnavailable,
    build_command,
    ensure_no_user_processes,
    isolation_prefix,
    probe_pidns,
    resolve_render_user,
    run_process,
    secure_copy_output,
)


def expect(err_type, fn, *a, **kw):
    with pytest.raises(RenderError) as exc:
        fn(*a, **kw)
    assert exc.value.type == err_type
    return exc.value


LOCAL = Sandbox.for_local_dev()


# --------------------------------------------------------------------------- 1. bounded log


def test_log_spam_is_bounded_and_render_still_succeeds(tmp_path):
    # ~40 MB of console spam, then a marker: rc stays 0, only the tail is kept, nothing on disk.
    code = (
        "import sys\n"
        "line = b'x' * 1023 + b'\\n'\n"
        "for _ in range(40_000): sys.stdout.buffer.write(line)\n"
        "sys.stdout.buffer.write(b'LAST-LINE\\n')\n"
    )
    rc, _, tail = run_process([sys.executable, "-c", code], env=dict(os.environ), cwd=tmp_path, timeout_s=60, sandbox=LOCAL)
    assert rc == 0
    assert tail.rstrip().endswith("LAST-LINE")
    assert len(tail.encode()) <= runner.LOG_TAIL_LIMIT
    assert list(tmp_path.iterdir()) == []  # no log file written


def test_log_tail_memory_cap():
    r, w = os.pipe()
    tail = LogTail(os.fdopen(r, "rb"), keep=1000)
    with os.fdopen(w, "wb") as out:
        for i in range(2000):
            out.write(b"%06d\n" % i)
    tail.finish()
    assert tail.total == 2000 * 7
    assert len(tail._buf) <= 2000 and tail.truncated
    assert tail.text(limit=7) == "001999\n"


def test_log_tail_strips_ansi():
    r, w = os.pipe()
    tail = LogTail(os.fdopen(r, "rb"))
    with os.fdopen(w, "wb") as out:
        out.write(b"\x1b[31mred\x1b[0m")
    tail.finish()
    assert tail.text() == "red"


def test_timeout_kills_and_raises(tmp_path):
    t = time.monotonic()
    e = expect("timeout", run_process, [sys.executable, "-c", "import time; time.sleep(30)"],
               env=dict(os.environ), cwd=tmp_path, timeout_s=0.5, sandbox=LOCAL)
    assert time.monotonic() - t < 10 and e.ctx["limit_s"] == 0


# --------------------------------------------------------------------------- 2. every process dies


def test_isolation_prefix_pid_namespace():
    assert isolation_prefix(netns=False, pidns=False) == []
    assert isolation_prefix(netns=True, pidns=True) == [
        "unshare", "--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--", runner.LO_UP_WRAPPER,
    ]
    assert isolation_prefix(netns=False, pidns=True)[-4:] == ["--pid", "--fork", "--kill-child", "--"]


def test_build_command_with_pidns(tmp_path):
    opts = runner.RenderOptions(project_dir=tmp_path, composition="index.html", output=tmp_path / "o.mp4",
                                variables_file=tmp_path / "v.json", fps=30, quality="draft", format="mp4",
                                strict_variables=True, workers=2)
    cmd = build_command(opts, netns=True, pidns=True)
    assert cmd[:8] == ["unshare", "--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"]
    assert cmd[8] == runner.LO_UP_WRAPPER and cmd[9] == runner.HYPERFRAMES_BIN


def _fake_procs(monkeypatch, pgrep_outputs):
    calls = []
    outputs = iter(pgrep_outputs)

    def fake_run(cmd, **kw):
        calls.append(cmd)
        if cmd[0] == "pgrep":
            pids = next(outputs, "")
            return SimpleNamespace(returncode=0 if pids else 1, stdout=pids, stderr="")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    return calls


def test_reap_kills_render_user(monkeypatch):
    calls = _fake_procs(monkeypatch, ["123 456", ""])
    monkeypatch.setattr(runner.time, "sleep", lambda s: None)
    ensure_no_user_processes(10001, when="after render")
    assert ["pkill", "-KILL", "-u", "10001"] in calls
    assert calls.count(["pgrep", "-u", "10001"]) == 2


def test_reap_fails_if_processes_survive(monkeypatch):
    _fake_procs(monkeypatch, ["777"] * 1000)
    monkeypatch.setattr(runner.time, "sleep", lambda s: None)
    e = expect("render_failed", ensure_no_user_processes, 10001, when="after render", wait_s=0)
    assert e.ctx["count"] == 1


def _no_user_popen(monkeypatch):
    real = subprocess.Popen

    def popen(cmd, **kw):
        for k in ("user", "group", "extra_groups"):
            kw.pop(k, None)
        return real(cmd, **kw)

    monkeypatch.setattr(runner.subprocess, "Popen", popen)


@pytest.mark.parametrize("timeout_s,cmd", [(30, "pass"), (0.5, "import time; time.sleep(30)")])
def test_reap_runs_before_and_after_every_job(monkeypatch, tmp_path, timeout_s, cmd):
    _no_user_popen(monkeypatch)
    seen = []
    monkeypatch.setattr(runner, "ensure_no_user_processes", lambda uid, when: seen.append((uid, when)))
    sb = Sandbox(uid=os.getuid() + 12345, gid=os.getgid())
    try:
        run_process([sys.executable, "-c", cmd], env=dict(os.environ), cwd=tmp_path, timeout_s=timeout_s, sandbox=sb)
    except RenderError as e:
        assert e.type == "timeout"
    assert seen == [(sb.uid, "before render"), (sb.uid, "after render")]


def test_leftover_processes_block_next_job(monkeypatch, tmp_path):
    _no_user_popen(monkeypatch)
    started = []
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *a, **k: started.append(1))

    def busy(uid, when):
        raise runner.render_failed(f"renderer processes survived ({when})")

    monkeypatch.setattr(runner, "ensure_no_user_processes", busy)
    expect("render_failed", run_process, ["true"], env={}, cwd=tmp_path, timeout_s=5,
           sandbox=Sandbox(uid=os.getuid() + 12345, gid=os.getgid()))
    assert started == []


def test_probe_pidns():
    ok = probe_pidns(Sandbox(), netns=True, run=lambda cmd, **kw: SimpleNamespace(returncode=0, stdout=b"1\n", stderr=b""))
    assert ok
    calls = []

    def run(cmd, **kw):
        calls.append(cmd)
        return SimpleNamespace(returncode=0, stdout=b"4242\n", stderr=b"")

    assert not probe_pidns(Sandbox(), netns=False, run=run)
    assert "--pid" in calls[0] and "--kill-child" in calls[0]


# --------------------------------------------------------------------------- 3. output duration cap


def test_output_duration_cap():
    check_output_duration(MAX_OUTPUT_SECONDS)
    check_output_duration(MAX_OUTPUT_SECONDS + 0.04)
    e = expect("timeout", check_output_duration, 181.0)
    assert e.ctx["limit_s"] == MAX_OUTPUT_SECONDS
    assert e.headers()["x-fal-billable-units"] == "0"


# --------------------------------------------------------------------------- 4. render user


def _pw(uid, gid):
    return lambda name: SimpleNamespace(pw_uid=uid, pw_gid=gid)


def _id_run(out):
    return lambda cmd, **kw: SimpleNamespace(returncode=0, stdout=out, stderr="")


def test_render_user_requires_root():
    with pytest.raises(SandboxUnavailable, match="not root"):
        resolve_render_user("hfrender", euid=1000, getpwnam=_pw(10001, 10001), run=_id_run("10001\n"))


def test_render_user_missing():
    def missing(name):
        raise KeyError(name)

    with pytest.raises(SandboxUnavailable, match="does not exist"):
        resolve_render_user("hfrender", euid=0, getpwnam=missing, run=_id_run(""))


@pytest.mark.parametrize("uid,gid", [(0, 10001), (10001, 0)])
def test_render_user_must_not_be_root(uid, gid):
    with pytest.raises(SandboxUnavailable):
        resolve_render_user("hfrender", euid=0, getpwnam=_pw(uid, gid), run=_id_run(f"{uid}\n"))


def test_render_user_drop_must_take_effect():
    with pytest.raises(SandboxUnavailable, match="did not take effect"):
        resolve_render_user("hfrender", euid=0, getpwnam=_pw(10001, 10001), run=_id_run("0\n"))


def test_render_user_ok():
    seen = {}

    def run(cmd, **kw):
        seen.update(kw)
        return SimpleNamespace(returncode=0, stdout="10001\n", stderr="")

    assert resolve_render_user("hfrender", euid=0, getpwnam=_pw(10001, 10002), run=run) == (10001, 10002)
    assert seen["user"] == 10001 and seen["group"] == 10002 and seen["extra_groups"] == []


@pytest.mark.parametrize("sb", [Sandbox(), Sandbox(uid=0, gid=0), Sandbox(uid=os.getuid(), gid=os.getgid())])
def test_production_sandbox_refuses_without_render_user(sb, tmp_path):
    with pytest.raises(SandboxUnavailable):
        sb.check()
    with pytest.raises(SandboxUnavailable):
        run_process(["true"], env={}, cwd=tmp_path, timeout_s=5, sandbox=sb)


def test_run_job_refuses_before_download(tmp_path):
    called = []
    with pytest.raises(SandboxUnavailable):
        pipeline.run_job(RenderInput(project_url="https://v3b.fal.media/x.zip"), upload=lambda p, c: "",
                         sandbox=Sandbox(), workers=1, work_root=tmp_path,
                         download=lambda *a, **k: called.append(1))
    assert called == [] and list(tmp_path.iterdir()) == []


# --------------------------------------------------------------------------- 5. job dir + output copy


def test_secure_copy_regular_file(tmp_path):
    src = tmp_path / "render.mp4"
    src.write_bytes(b"video" * 1000)
    dest = tmp_path / "copy.mp4"
    assert secure_copy_output(src, dest, owner_uid=os.getuid()) == 5000
    assert dest.read_bytes() == src.read_bytes()
    assert stat.S_IMODE(dest.stat().st_mode) == 0o600


def test_secure_copy_rejects_symlink(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("FAL_KEY=...")
    (tmp_path / "render.mp4").symlink_to(secret)
    expect("render_failed", secure_copy_output, tmp_path / "render.mp4", tmp_path / "c.mp4", owner_uid=None)
    assert not (tmp_path / "c.mp4").exists()


def test_secure_copy_rejects_fifo_without_blocking(tmp_path):
    os.mkfifo(tmp_path / "render.mp4")
    expect("render_failed", secure_copy_output, tmp_path / "render.mp4", tmp_path / "c.mp4", owner_uid=None)


def test_secure_copy_rejects_hardlink(tmp_path):
    (tmp_path / "other").write_bytes(b"x")
    os.link(tmp_path / "other", tmp_path / "render.mp4")
    e = expect("render_failed", secure_copy_output, tmp_path / "render.mp4", tmp_path / "c.mp4", owner_uid=None)
    assert "hard link" in e.msg


def test_secure_copy_rejects_foreign_owner_and_missing(tmp_path):
    (tmp_path / "render.mp4").write_bytes(b"x")
    expect("render_failed", secure_copy_output, tmp_path / "render.mp4", tmp_path / "c.mp4", owner_uid=os.getuid() + 1)
    expect("render_failed", secure_copy_output, tmp_path / "nope.mp4", tmp_path / "d.mp4", owner_uid=None)


SPIKE_HTML = (
    '<html><body><div data-composition-id="r" data-width="1080" data-height="1920" data-duration="{d}">'
    "</div></body></html>"
)


def _bundle(tmp_path, html):
    z = tmp_path / "src.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("index.html", html)
    return z


def _job(monkeypatch, tmp_path, *, duration=4.0, html=None, sandbox=LOCAL, inspect=None):
    work = tmp_path / "work"
    work.mkdir()
    z = _bundle(tmp_path, html or SPIKE_HTML.format(d=4))
    uploads = []

    def fake_run_process(cmd, *, env, cwd, timeout_s, sandbox):
        out = Path(cmd[cmd.index("--output") + 1])
        out.write_bytes(b"fake video")
        if inspect:
            inspect(cmd, out)
        return 0, 1.0, "ok"

    monkeypatch.setattr(pipeline, "run_process", fake_run_process)
    monkeypatch.setattr(pipeline, "ffprobe", lambda p: ProbeResult(1080, 1920, duration, 30.0))
    monkeypatch.setattr(pipeline, "extract_thumbnail", lambda v, d, t: d.write_bytes(b"jpg"))

    def fake_download(url, dest, *, deadline):
        assert deadline > time.monotonic()
        dest.write_bytes(z.read_bytes())
        return dest.stat().st_size

    def upload(path, ct):
        uploads.append((path, path.read_bytes()))
        return f"https://cdn/{path.name}"

    res = pipeline.run_job(RenderInput(project_url="https://v3b.fal.media/b.zip"), upload=upload, sandbox=sandbox,
                           workers=1, work_root=work, download=fake_download)
    return res, uploads, work


def test_pipeline_rejects_long_output(monkeypatch, tmp_path):
    with pytest.raises(RenderError) as exc:
        _job(monkeypatch, tmp_path, duration=MAX_OUTPUT_SECONDS + 30, html=SPIKE_HTML.replace(' data-duration="{d}"', ""))
    assert exc.value.type == "timeout"


def test_pipeline_uploads_only_private_copies(monkeypatch, tmp_path):
    res, uploads, work = _job(monkeypatch, tmp_path)
    assert [p.parent.name for p, _ in uploads] == ["private", "private"]
    assert uploads[0][1] == b"fake video" and uploads[1][1] == b"jpg"
    assert list(work.iterdir()) == []  # job dir removed


def test_pipeline_job_dir_layout_for_render_user(monkeypatch, tmp_path):
    chowned = []
    monkeypatch.setattr(pipeline, "_chown_tree", lambda d, uid, gid: chowned.append(d.name))
    real_copy = runner.secure_copy_output
    monkeypatch.setattr(pipeline, "secure_copy_output", lambda s, d, owner_uid: real_copy(s, d, owner_uid=None))
    seen = {}

    def inspect(cmd, out):
        root = out.parent.parent
        seen["root_mode"] = stat.S_IMODE(root.stat().st_mode)
        seen["private_mode"] = stat.S_IMODE((root / "private").stat().st_mode)
        seen["vars_mode"] = stat.S_IMODE((root / "variables.json").stat().st_mode)
        seen["private"] = sorted(p.name for p in (root / "private").iterdir())

    sb = Sandbox(uid=os.getuid() + 12345, gid=os.getgid())
    _job(monkeypatch, tmp_path, sandbox=sb, inspect=inspect)
    assert sorted(chowned) == ["home", "out", "project", "tmp"]
    assert seen == {"root_mode": 0o711, "private_mode": 0o700, "vars_mode": 0o644, "private": []}


def test_pipeline_symlinked_output_rejected(monkeypatch, tmp_path):
    secret = tmp_path / "secret"
    secret.write_text("s")

    def inspect(cmd, out):
        out.unlink()
        out.symlink_to(secret)

    with pytest.raises(RenderError) as exc:
        _job(monkeypatch, tmp_path, inspect=inspect)
    assert exc.value.type == "render_failed"


# --------------------------------------------------------------------------- 6/7. download


class _FakeResp:
    def __init__(self, status=200, body=b"PK", headers=None, drip=None):
        self.status = status
        self._body = io.BytesIO(body)
        self._headers = headers or {}
        self._drip = drip

    def getheader(self, k, default=None):
        return self._headers.get(k, default)

    def read1(self, n):
        if self._drip:
            time.sleep(self._drip)
            return b"x"
        return self._body.read(n)


class _FakeConn:
    def __init__(self, resp):
        self.resp = resp
        self.requests = []

    def request(self, method, path, headers=None):
        self.requests.append((method, path))

    def getresponse(self):
        return self.resp

    def close(self):
        pass


def test_download_connects_to_checked_ip(monkeypatch, tmp_path):
    answers = iter([[("93.184.216.34", 443)], [("169.254.169.254", 443)]])
    lookups = []

    def gai(host, port, proto=0):
        lookups.append(host)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", a) for a in next(answers)]

    monkeypatch.setattr(archive.socket, "getaddrinfo", gai)
    connected = []

    def connect(parts, ip, t):
        connected.append((parts.hostname, ip))
        return _FakeConn(_FakeResp(body=b"PK\x03\x04"))

    n = archive.download("https://v3b.fal.media/files/b/x.zip?a=1", tmp_path / "b.zip", connect=connect)
    assert n == 4 and lookups == ["v3b.fal.media"]
    assert connected == [("v3b.fal.media", "93.184.216.34")]


def test_pinned_connection_uses_ip_and_hostname(monkeypatch):
    seen = {}

    def create_connection(addr, timeout):
        seen["addr"] = addr
        raise OSError("stop")

    monkeypatch.setattr(archive.socket, "create_connection", create_connection)
    conn = archive.PinnedHTTPSConnection("v3b.fal.media", "93.184.216.34", timeout=5)
    with pytest.raises(OSError):
        conn.connect()
    assert seen["addr"] == ("93.184.216.34", 443) and conn.host == "v3b.fal.media"


@pytest.mark.parametrize("url", ["https://example.com/a.zip", "https://evilfal.media/a.zip", "https://fal.media.evil.com/a.zip"])
def test_download_host_allowlist(tmp_path, url):
    e = expect("invalid_archive", archive.download, url, tmp_path / "a.zip", resolve=lambda h: "93.184.216.34")
    assert "not allowed" in e.msg


def test_allowlist_env_and_subdomains():
    assert archive.allowed_hosts({}) == ("fal.media",)
    assert archive.allowed_hosts({"HF_DOWNLOAD_HOSTS": " Fal.Media , cdn.example.com "}) == ("fal.media", "cdn.example.com")
    assert archive.host_allowed("v3b.fal.media", ("fal.media",))
    assert archive.host_allowed("FAL.MEDIA.", ("fal.media",))
    assert not archive.host_allowed("xfal.media", ("fal.media",))


def test_redirect_to_disallowed_host_rejected(tmp_path):
    conn = _FakeConn(_FakeResp(status=302, headers={"Location": "https://evil.example/x.zip"}))
    e = expect("invalid_archive", archive.download, "https://v3b.fal.media/a.zip", tmp_path / "a.zip",
               resolve=lambda h: "93.184.216.34", connect=lambda p, ip, t: conn)
    assert "not allowed" in e.msg


def test_redirect_to_private_ip_rejected(monkeypatch, tmp_path):
    answers = {"v3b.fal.media": "93.184.216.34", "v3.fal.media": "10.0.0.5"}
    monkeypatch.setattr(archive.socket, "getaddrinfo",
                        lambda h, p, proto=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (answers[h], 443))])
    conn = _FakeConn(_FakeResp(status=301, headers={"Location": "https://v3.fal.media/b.zip"}))
    e = expect("invalid_archive", archive.download, "https://v3b.fal.media/a.zip", tmp_path / "a.zip",
               connect=lambda p, ip, t: conn)
    assert "non-public" in e.msg


def test_slow_drip_body_hits_deadline(tmp_path):
    conn = _FakeConn(_FakeResp(drip=0.2))
    t = time.monotonic()
    e = expect("invalid_archive", archive.download, "https://v3b.fal.media/a.zip", tmp_path / "a.zip",
               resolve=lambda h: "93.184.216.34", connect=lambda p, ip, t_: conn, deadline=time.monotonic() + 1.0)
    assert "too long" in e.msg and time.monotonic() - t < 2.5


def test_stalled_tls_handshake_hits_job_deadline(tmp_path):
    # A server that accepts and never speaks: the per-socket timeout is 60 s, but the overall
    # (job) deadline of 1 s closes the socket from the watchdog.
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    held = []
    threading.Thread(target=lambda: held.append(srv.accept()), daemon=True).start()

    def connect(parts, ip, timeout_s):
        c = archive.PinnedHTTPSConnection(parts.hostname, ip, timeout=60)
        c.port = port
        return c

    t = time.monotonic()
    try:
        e = expect("invalid_archive", archive.download, "https://v3b.fal.media/a.zip", tmp_path / "a.zip",
                   resolve=lambda h: "127.0.0.1", connect=connect, deadline=time.monotonic() + 1.0)
    finally:
        srv.close()
    assert "too long" in e.msg and time.monotonic() - t < 5


@pytest.mark.parametrize(
    "addr,public",
    [
        ("8.8.8.8", True),
        ("2606:4700:4700::1111", True),
        ("64:ff9b::a9fe:a9fe", False),  # NAT64 -> 169.254.169.254
        ("64:ff9b:1::1", False),
        ("::127.0.0.1", False),  # IPv4-compatible
        ("::ffff:127.0.0.1", False),
        ("2002:7f00:1::", False),  # 6to4
        ("2001::1", False),  # Teredo
        ("224.0.0.1", False),
        ("ff02::1", False),
        ("100.64.0.1", False),
        ("169.254.169.254", False),
        ("fe80::1%eth0", False),
        ("not-an-ip", False),
    ],
)
def test_is_public_ip(addr, public):
    assert archive.is_public_ip(addr) is public


def test_resolve_rejects_nat64(monkeypatch):
    monkeypatch.setattr(archive.socket, "getaddrinfo",
                        lambda h, p, proto=0: [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("64:ff9b::a9fe:a9fe", 443, 0, 0))])
    expect("invalid_archive", archive.resolve_public, "v3b.fal.media")


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "169.254.169.254", "10.0.0.1", "[::1]"])
def test_private_hosts_rejected_even_if_allowlisted(tmp_path, host):
    allow = (host.strip("[]"),)
    e = expect("invalid_archive", archive.download, f"https://{host}/a.zip", tmp_path / "a.zip", hosts=allow)
    assert "non-public" in e.msg or "resolve" in e.msg


def test_non_443_port_rejected():
    expect("invalid_archive", archive.check_url, "https://v3b.fal.media:8443/a.zip")


# --------------------------------------------------------------------------- 8. authored size cap


def _info(w, h):
    return CompositionInfo(w, h, 4.0)


@pytest.mark.parametrize("w,h", [(4097, 100), (100, 4097), (100000, 100000), (0, 10)])
def test_authored_size_capped(w, h):
    expect("invalid_input", resolve_size, _info(w, h), None, None)


def test_authored_size_limits_ok():
    assert resolve_size(_info(4096, 4096), None, None) == (4096, 4096, None)


def test_parse_then_size_cap_from_html():
    info = parse_composition('<div data-composition-id="r" data-width="1e9" data-height="1e9"></div>')
    expect("invalid_input", resolve_size, info, None, None)


# --------------------------------------------------------------------------- 9. extraction OSError


def _zip(tmp_path, entries):
    z = tmp_path / "b.zip"
    with zipfile.ZipFile(z, "w") as zf:
        for n, d in entries:
            zf.writestr(n, d)
    out = tmp_path / "hfjob-abc123" / "project"
    out.mkdir(parents=True)
    return z, out


def test_extraction_file_then_dir_is_invalid_archive(tmp_path):
    z, out = _zip(tmp_path, [("a.js", "x"), ("a.js/b.js", "y")])
    e = expect("invalid_archive", archive.open_and_extract, z, out)
    assert "hfjob" not in str(e.detail()) and str(tmp_path) not in str(e.detail())


@pytest.mark.parametrize("err", [errno.ENAMETOOLONG, errno.ENOSPC, errno.EACCES])
def test_extraction_oserror_is_invalid_archive(tmp_path, monkeypatch, err):
    # e.g. a 300-byte UTF-8 component is ENAMETOOLONG on ext4 (APFS accepts it, so simulate).
    z, out = _zip(tmp_path, [("漢" * 100 + ".js", "x")])

    def fail(path, *a, **k):
        raise OSError(err, os.strerror(err), str(path))

    monkeypatch.setattr(archive.os, "open", fail)
    e = expect("invalid_archive", archive.open_and_extract, z, out)
    assert e.ctx["error"] == errno.errorcode[err]
    assert "hfjob" not in str(e.detail()) and str(tmp_path) not in str(e.detail())


@pytest.mark.skipif(sys.platform != "linux", reason="APFS allows 255 UTF-8 chars per component")
def test_extraction_long_utf8_component_linux(tmp_path):
    z, out = _zip(tmp_path, [("漢" * 100 + ".js", "x")])
    expect("invalid_archive", archive.open_and_extract, z, out)


# --------------------------------------------------------------------------- 10. path scrubbing


def test_scrub_paths_in_error_detail():
    err = invalid_archive(
        "failed at /tmp/hfjob-k2_x9/project/index.html",
        error="[Errno 2] No such file: '/private/var/folders/ab/T/hfjob-77zz/out/render.mp4'",
        issues=["see /tmp/hfjob-a/tmp", {"p": "/tmp/hfjob-b"}],
        n=3,
    )
    d = err.detail()[0]
    assert d["msg"] == "failed at <work>/project/index.html"
    assert d["ctx"]["error"] == "[Errno 2] No such file: '<work>/out/render.mp4'"
    assert d["ctx"]["issues"] == ["see <work>/tmp", {"p": "<work>"}]
    assert d["ctx"]["n"] == 3
    assert scrub_paths("no paths here /usr/bin/node") == "no paths here /usr/bin/node"


def test_log_tail_paths_scrubbed_in_render_failed():
    err = runner.classify_failure(1, "Error: ENOENT /tmp/hfjob-x1/project/assets/a.png\nboom", scrub=[])
    assert "hfjob" not in str(err.detail())
    assert "<work>/project/assets/a.png" in err.detail()[0]["ctx"]["log_tail"]

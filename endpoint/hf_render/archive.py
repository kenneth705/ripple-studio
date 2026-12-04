"""Download, validate and extract untrusted project bundles (docs/contracts.md section 6).

Pure stdlib so it runs (and is unit-tested) without fal.
"""

from __future__ import annotations

import errno
import http.client
import ipaddress
import os
import re
import shutil
import socket
import ssl
import stat
import threading
import time
import urllib.parse
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from .errors import invalid_archive

# Limits (section 6)
MAX_ZIP_BYTES = 200 * 1024 * 1024
MAX_TOTAL_UNCOMPRESSED = 1024 * 1024 * 1024
MAX_ENTRIES = 2000
MAX_FILE_BYTES = 500 * 1024 * 1024
MAX_RATIO = 100
# Entries this small cannot be a meaningful bomb; a tiny whitespace-heavy JSON can legitimately
# exceed 100:1. Documented in endpoint/README.md.
RATIO_EXEMPT_BYTES = 64 * 1024
MAX_DEPTH = 16
MAX_PATH_LEN = 255
DOWNLOAD_TIMEOUT_S = 60
DOWNLOAD_TOTAL_TIMEOUT_S = 180
MAX_REDIRECTS = 5
READ_CHUNK = 256 * 1024

# Only these hosts (and their subdomains) may serve project bundles. fal storage (fal CDN) serves
# uploads from https://v3b.fal.media/files/b/... (docs: also v3.fal.media); a real upload answered
# 200 without redirects when checked (2026-11-30). Override with a comma-separated list in
# HF_DOWNLOAD_HOSTS, e.g. "fal.media,storage.example.com".
DOWNLOAD_HOSTS_ENV = "HF_DOWNLOAD_HOSTS"
DEFAULT_DOWNLOAD_HOSTS = ("fal.media",)

ALLOWED_EXTENSIONS = frozenset(
    "html htm css js mjs json txt md svg png jpg jpeg webp gif avif mp4 webm mov m4v mp3 wav "
    "m4a aac ogg woff woff2 ttf otf glb gltf bin lottie".split()
)

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_DRIVE = re.compile(r"^[A-Za-z]:")


# --------------------------------------------------------------------------- paths


def check_relative_path(name: str, *, what: str = "entry") -> PurePosixPath:
    """Validate a bundle-relative path; raise invalid_archive on any rule break."""
    if not name:
        raise invalid_archive(f"empty {what} path")
    if _CONTROL.search(name):
        raise invalid_archive(f"{what} path contains NUL/control characters", path=repr(name))
    if "\\" in name:
        raise invalid_archive(f"{what} path contains a backslash", path=name)
    if name.startswith("/"):
        raise invalid_archive(f"{what} path is absolute", path=name)
    if _DRIVE.match(name):
        raise invalid_archive(f"{what} path has a drive letter", path=name)
    if len(name) > MAX_PATH_LEN:
        raise invalid_archive(f"{what} path longer than {MAX_PATH_LEN} chars", path=name[:80])
    parts = [p for p in name.rstrip("/").split("/")]
    if any(p == ".." for p in parts):
        raise invalid_archive(f"{what} path contains '..'", path=name)
    if any(p in ("", ".") for p in parts):
        raise invalid_archive(f"{what} path has empty or '.' segments", path=name)
    if len(parts) > MAX_DEPTH:
        raise invalid_archive(f"{what} path deeper than {MAX_DEPTH}", path=name)
    return PurePosixPath(*parts)


def is_ignored(path: PurePosixPath) -> bool:
    """Hidden files/dirs (.DS_Store, .hyperframes/, .gitignore) and __MACOSX/ are skipped."""
    return any(p.startswith(".") for p in path.parts) or path.parts[0] == "__MACOSX"


def extension_allowed(path: PurePosixPath) -> bool:
    suffix = path.suffix.lower().lstrip(".")
    return suffix in ALLOWED_EXTENSIONS


# --------------------------------------------------------------------------- validation


@dataclass
class ArchivePlan:
    """Entries that will be extracted (ignored ones dropped)."""

    entries: list[tuple[zipfile.ZipInfo, PurePosixPath]]
    files: set[str]
    total_uncompressed: int


def _entry_mode(info: zipfile.ZipInfo) -> int:
    return (info.external_attr >> 16) & 0xFFFF


def validate_zip(zf: zipfile.ZipFile) -> ArchivePlan:
    infos = zf.infolist()
    if len(infos) > MAX_ENTRIES:
        raise invalid_archive(f"archive has more than {MAX_ENTRIES} entries", entries=len(infos))
    if not infos:
        raise invalid_archive("archive is empty")

    seen: dict[str, str] = {}
    plan: list[tuple[zipfile.ZipInfo, PurePosixPath]] = []
    files: set[str] = set()
    total = 0
    for info in infos:
        name = info.filename
        path = check_relative_path(name)
        key = path.as_posix().lower()
        if key in seen:
            raise invalid_archive("duplicate path (case-insensitive)", path=name, other=seen[key])
        seen[key] = name

        if info.flag_bits & 0x1:
            raise invalid_archive("encrypted entries are not allowed", path=name)

        mode = _entry_mode(info)
        ftype = stat.S_IFMT(mode)
        is_dir = info.is_dir()
        if ftype and not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
            kind = "symlink" if stat.S_ISLNK(mode) else "non-regular entry"
            raise invalid_archive(f"{kind} not allowed", path=name)
        if stat.S_ISDIR(mode) and not is_dir:
            raise invalid_archive("directory entry without trailing slash", path=name)

        if is_dir:
            continue
        if is_ignored(path):
            continue
        if not extension_allowed(path):
            raise invalid_archive(
                "file extension not allowed", path=name, extension=path.suffix.lower() or "(none)"
            )
        if info.file_size > MAX_FILE_BYTES:
            raise invalid_archive("file larger than 500 MB", path=name, size=info.file_size)
        if info.file_size > RATIO_EXEMPT_BYTES:
            ratio = info.file_size / max(info.compress_size, 1)
            if ratio > MAX_RATIO:
                raise invalid_archive(
                    f"compression ratio above {MAX_RATIO}:1 (zip bomb guard)",
                    path=name,
                    ratio=round(ratio, 1),
                )
        total += info.file_size
        if total > MAX_TOTAL_UNCOMPRESSED:
            raise invalid_archive("total uncompressed size above 1 GB")
        plan.append((info, path))
        files.add(path.as_posix())
    return ArchivePlan(plan, files, total)


def extract(zf: zipfile.ZipFile, plan: ArchivePlan, dest: Path) -> None:
    """Extract planned entries, counting real bytes (headers can lie)."""
    dest = dest.resolve()
    written_total = 0
    for info, rel in plan.entries:
        target = (dest / Path(*rel.parts)).resolve()
        if dest not in target.parents:
            raise invalid_archive("entry escapes the project dir", path=info.filename)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.parent.is_symlink():
                raise invalid_archive("symlinked parent", path=info.filename)
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o644)
        except OSError as exc:
            # e.g. "a.js" then "a.js/b.js" (FileExistsError/NotADirectoryError), ENAMETOOLONG for a
            # long UTF-8 component. Report the errno only: the OSError text carries host paths.
            raise invalid_archive(
                "entry cannot be extracted", path=info.filename, error=_errno_name(exc)
            ) from None
        written = 0
        try:
            with zf.open(info) as src, os.fdopen(fd, "wb") as out:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    written_total += len(chunk)
                    if written > info.file_size or written > MAX_FILE_BYTES:
                        raise invalid_archive("entry larger than its header claims", path=info.filename)
                    if written_total > MAX_TOTAL_UNCOMPRESSED:
                        raise invalid_archive("total uncompressed size above 1 GB")
                    out.write(chunk)
        except zipfile.BadZipFile as exc:
            raise invalid_archive("corrupt zip entry", path=info.filename, error=str(exc)) from None
        except RuntimeError as exc:  # e.g. encrypted entry
            raise invalid_archive("unreadable zip entry", path=info.filename, error=str(exc)) from None
        except OSError as exc:  # ENOSPC, EFBIG, ...
            raise invalid_archive("entry cannot be extracted", path=info.filename, error=_errno_name(exc)) from None


def _errno_name(exc: OSError) -> str:
    return errno.errorcode.get(exc.errno or 0, type(exc).__name__)


def open_and_extract(zip_path: Path, dest: Path) -> ArchivePlan:
    try:
        zf = zipfile.ZipFile(zip_path)
    except (zipfile.BadZipFile, OSError) as exc:
        raise invalid_archive("not a valid zip file", error=str(exc)) from None
    with zf:
        plan = validate_zip(zf)
        extract(zf, plan, dest)
    return plan


def check_composition(composition: str, plan: ArchivePlan) -> PurePosixPath:
    path = check_relative_path(composition, what="composition")
    if path.suffix.lower() not in (".html", ".htm"):
        raise invalid_archive("composition must be an .html file", composition=composition)
    if is_ignored(path):
        raise invalid_archive("composition path is hidden", composition=composition)
    if path.as_posix() not in plan.files:
        raise invalid_archive("composition file not found in bundle", composition=composition)
    return path


# --------------------------------------------------------------------------- download

# Ranges that ipaddress may call "global" (or that embed another address) but must never be
# reachable from the runner: NAT64 / IPv4-compatible / mapped / translated prefixes embed an IPv4
# address (64:ff9b::a9fe:a9fe is 169.254.169.254 behind a NAT64 gateway), 6to4 and Teredo tunnel
# to arbitrary IPv4, multicast/reserved are never a file server.
_BLOCKED_NETS = tuple(
    ipaddress.ip_network(n)
    for n in (
        "64:ff9b::/96",  # NAT64 well-known prefix
        "64:ff9b:1::/48",  # local-use NAT64
        "::/96",  # IPv4-compatible (deprecated)
        "::ffff:0:0/96",  # IPv4-mapped
        "::ffff:0:0:0/96",  # IPv4-translated (SIIT)
        "2002::/16",  # 6to4
        "2001::/32",  # Teredo
        "100::/64",  # discard-only
        "fc00::/7",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
        "0.0.0.0/8",
        "100.64.0.0/10",
        "224.0.0.0/4",
        "240.0.0.0/4",
    )
)


def is_public_ip(value: str) -> bool:
    try:
        ip = ipaddress.ip_address(value.split("%", 1)[0])
    except ValueError:
        return False
    if not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
        return False
    return not any(ip.version == net.version and ip in net for net in _BLOCKED_NETS)


def allowed_hosts(env=None) -> tuple[str, ...]:
    raw = (os.environ if env is None else env).get(DOWNLOAD_HOSTS_ENV, "")
    hosts = tuple(h.strip().lower().strip(".") for h in raw.split(",") if h.strip())
    return hosts or DEFAULT_DOWNLOAD_HOSTS


def host_allowed(host: str, allow: tuple[str, ...]) -> bool:
    host = host.lower().rstrip(".")
    return bool(host) and any(host == a or host.endswith("." + a) for a in allow)


def resolve_public(host: str | None) -> str:
    """Resolve ``host`` once; every address must be public. Returns the address to connect to, so
    the connection goes to the IP that was checked (no DNS-rebinding window)."""
    if not host:
        raise invalid_archive("project_url has no host")
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, UnicodeError) as exc:
        raise invalid_archive("project_url host does not resolve", host=host, error=str(exc)) from None
    addrs = [info[4][0] for info in infos]
    if not addrs:
        raise invalid_archive("project_url host does not resolve", host=host)
    for addr in addrs:
        if not is_public_ip(addr):
            raise invalid_archive("project_url resolves to a non-public address", host=host)
    return addrs[0]


def check_url(url: str) -> urllib.parse.SplitResult:
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        raise invalid_archive("project_url is not a valid URL") from None
    if parts.scheme != "https":
        raise invalid_archive("project_url must be https", scheme=parts.scheme)
    if parts.username or parts.password:
        raise invalid_archive("project_url must not carry credentials")
    if port not in (None, 443):
        raise invalid_archive("project_url must use port 443", port=port)
    if not parts.hostname:
        raise invalid_archive("project_url has no host")
    return parts


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPS to a pre-resolved IP; SNI, the Host header and certificate checks use the hostname."""

    def __init__(self, host: str, ip: str, *, timeout: float, context: ssl.SSLContext | None = None):
        super().__init__(host, 443, timeout=timeout, context=context or ssl.create_default_context())
        self.pinned_ip = ip

    aborted = False

    def connect(self) -> None:
        sock = socket.create_connection((self.pinned_ip, self.port), self.timeout)
        try:
            # Handshake after self.sock is set, so the deadline watchdog can shut a stalled
            # handshake down (wrap_socket detaches the raw socket's fd).
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host, do_handshake_on_connect=False)
            if self.aborted:
                raise _Expired()
            self.sock.do_handshake()
        except BaseException:
            sock.close()
            if self.sock is not None:
                self.sock.close()
            raise


class _Expired(Exception):
    pass


class Deadline:
    """Overall download deadline. A watchdog timer shuts the active socket down when it passes, so
    a slow-drip server cannot hold the job in the TLS handshake, the headers or the body."""

    def __init__(self, at: float) -> None:
        self.at = at
        self.expired = False
        self._conn = None
        self._lock = threading.Lock()
        self._timer = threading.Timer(max(0.0, at - time.monotonic()), self._fire)
        self._timer.daemon = True

    def __enter__(self) -> "Deadline":
        self._timer.start()
        return self

    def __exit__(self, *exc) -> None:
        self._timer.cancel()

    def remaining(self) -> float:
        left = self.at - time.monotonic()
        if self.expired or left <= 0:
            raise _Expired()
        return left

    def attach(self, conn) -> None:
        with self._lock:
            self._conn = conn
            if self.expired and conn is not None:
                _abort(conn)

    def _fire(self) -> None:
        with self._lock:
            self.expired = True
            if self._conn is not None:
                _abort(self._conn)


def _abort(conn) -> None:
    try:
        conn.aborted = True
    except AttributeError:
        pass
    sock = getattr(conn, "sock", None)
    try:
        if sock is not None:
            # Plain socket shutdown (not SSLSocket's, which would tear down SSL state under a
            # thread that is mid-read): wakes any blocked recv/handshake with EOF.
            socket.socket.shutdown(sock, socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        conn.close()
    except Exception:
        pass


def _connect(parts: urllib.parse.SplitResult, ip: str, timeout_s: float):
    return PinnedHTTPSConnection(parts.hostname or "", ip, timeout=timeout_s)


def stream_body(resp, out, dl: Deadline) -> int:
    """Copy ``resp`` to ``out`` with read1() (returns as soon as any bytes arrive, so a drip of a
    byte per minute is noticed), the 200 MB cap and the overall deadline checked on every read."""
    total = 0
    while True:
        dl.remaining()
        chunk = resp.read1(READ_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_ZIP_BYTES:
            raise invalid_archive("zip larger than 200 MB")
        out.write(chunk)
    dl.remaining()
    return total


def download(
    url: str,
    dest: Path,
    *,
    check_host: bool = True,
    deadline: float | None = None,
    hosts: tuple[str, ...] | None = None,
    resolve=None,
    connect=None,
) -> int:
    """Stream ``url`` to ``dest``: https only, host allowlist (``HF_DOWNLOAD_HOSTS``), connect to the
    IP that passed the public-address check, max 5 redirects (each re-checked), 200 MB cap, and an
    overall deadline of ``min(now + 180 s, deadline)`` (``deadline`` = the job's monotonic
    deadline, so download time counts toward the 600 s job limit). Returns bytes written."""
    now = time.monotonic()
    at = now + DOWNLOAD_TOTAL_TIMEOUT_S
    if deadline is not None:
        at = min(at, deadline)
    allow = allowed_hosts() if hosts is None else hosts
    resolve = resolve or (resolve_public if check_host else (lambda h: h))
    connect = connect or _connect
    total = 0
    try:
        with Deadline(at) as dl, open(dest, "wb") as out:
            for _ in range(MAX_REDIRECTS + 1):
                parts = check_url(url)
                if check_host and not host_allowed(parts.hostname or "", allow):
                    raise invalid_archive(
                        "project_url host is not allowed", host=parts.hostname, allowed=list(allow)
                    )
                ip = resolve(parts.hostname)
                conn = connect(parts, ip, min(DOWNLOAD_TIMEOUT_S, dl.remaining()))
                dl.attach(conn)
                try:
                    path = urllib.parse.urlunsplit(("", "", parts.path or "/", parts.query, ""))
                    conn.request("GET", path, headers={"User-Agent": "hyperframes-render/1", "Accept-Encoding": "identity"})
                    resp = conn.getresponse()
                    if resp.status in (301, 302, 303, 307, 308):
                        location = resp.getheader("Location")
                        if not location:
                            raise invalid_archive("download failed", status=resp.status)
                        url = urllib.parse.urljoin(url, location)
                        continue
                    if resp.status != 200:
                        raise invalid_archive("download failed", status=resp.status)
                    length = resp.getheader("Content-Length")
                    if length and length.isdigit() and int(length) > MAX_ZIP_BYTES:
                        raise invalid_archive("zip larger than 200 MB", size=int(length))
                    total = stream_body(resp, out, dl)
                    break
                finally:
                    dl.attach(None)
                    conn.close()
            else:
                raise invalid_archive("too many redirects", limit=MAX_REDIRECTS)
    except _Expired:
        raise invalid_archive("download took too long", limit_s=round(at - now)) from None
    except (http.client.HTTPException, OSError, ValueError) as exc:
        if time.monotonic() >= at:
            raise invalid_archive("download took too long", limit_s=round(at - now)) from None
        raise invalid_archive("download failed", error=type(exc).__name__) from None
    if total == 0:
        raise invalid_archive("downloaded zip is empty")
    return total


def cleanup(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)

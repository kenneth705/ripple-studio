import io
import stat
import zipfile
from pathlib import Path

import pytest

from hf_render import archive
from hf_render.errors import RenderError


def make_zip(path: Path, entries, *, compression=zipfile.ZIP_DEFLATED) -> Path:
    with zipfile.ZipFile(path, "w", compression=compression) as zf:
        for item in entries:
            if isinstance(item, zipfile.ZipInfo):
                zf.writestr(item, b"x")
            else:
                name, data = item
                zf.writestr(name, data)
    return path


def expect(err_type, fn, *a, **kw):
    with pytest.raises(RenderError) as exc:
        fn(*a, **kw)
    assert exc.value.type == err_type
    return exc.value


GOOD = [("index.html", "<html></html>"), ("assets/a.png", b"\x89PNG"), ("assets/vendor/gsap.min.js", "x")]


def test_good_bundle_extracts(tmp_path):
    z = make_zip(tmp_path / "b.zip", GOOD + [(".DS_Store", "x"), ("__MACOSX/._index.html", "x"), (".hyperframes/r.bin", "x")])
    dest = tmp_path / "out"
    dest.mkdir()
    plan = archive.open_and_extract(z, dest)
    assert plan.files == {"index.html", "assets/a.png", "assets/vendor/gsap.min.js"}
    assert (dest / "assets/vendor/gsap.min.js").read_text() == "x"
    assert not (dest / ".DS_Store").exists()


@pytest.mark.parametrize(
    "name",
    [
        "../evil.html",
        "assets/../../evil.html",
        "/etc/passwd.txt",
        "C:/win.html",
        "assets\\x.png",
        "a\x00b.html",
        "a\nb.html",
        "./index.html",
        "a//b.html",
        "/".join(["d"] * 17) + "/x.html",
        "a" * 252 + ".html",
    ],
)
def test_bad_paths_rejected(tmp_path, name):
    info = zipfile.ZipInfo(name)
    # zipfile normalises some names on write; build the zip, then check validate()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(info, b"x")
    buf.seek(0)
    with zipfile.ZipFile(buf) as zf:
        # restore the raw name in case zipfile normalised it (e.g. backslashes, leading /)
        zf.infolist()[0].filename = name
        expect("invalid_archive", archive.validate_zip, zf)


def test_symlink_rejected(tmp_path):
    info = zipfile.ZipInfo("assets/link.png")
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    z = make_zip(tmp_path / "s.zip", GOOD + [info])
    e = expect("invalid_archive", archive.open_and_extract, z, tmp_path)
    assert "symlink" in e.msg


def test_fifo_rejected(tmp_path):
    info = zipfile.ZipInfo("assets/pipe.png")
    info.external_attr = (stat.S_IFIFO | 0o644) << 16
    z = make_zip(tmp_path / "f.zip", GOOD + [info])
    expect("invalid_archive", archive.open_and_extract, z, tmp_path)


def test_zip_bomb_ratio_rejected(tmp_path):
    z = make_zip(tmp_path / "bomb.zip", GOOD + [("assets/zeros.json", b"\0" * (5 * 1024 * 1024))])
    e = expect("invalid_archive", archive.open_and_extract, z, tmp_path / "x")
    assert "ratio" in e.msg


def test_small_compressible_file_allowed(tmp_path):
    z = make_zip(tmp_path / "ok.zip", GOOD + [("data.json", " " * 60_000)])
    (tmp_path / "x").mkdir()
    archive.open_and_extract(z, tmp_path / "x")


def test_header_lies_about_size(tmp_path, monkeypatch):
    z = make_zip(tmp_path / "lie.zip", [("index.html", "y" * 5000)], compression=zipfile.ZIP_STORED)
    dest = tmp_path / "x"
    dest.mkdir()
    with zipfile.ZipFile(z) as zf:
        plan = archive.validate_zip(zf)
        plan.entries[0][0].file_size = 10  # pretend header says 10 bytes
        expect("invalid_archive", archive.extract, zf, plan, dest)


def test_total_size_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(archive, "MAX_TOTAL_UNCOMPRESSED", 1000)
    z = make_zip(tmp_path / "t.zip", [("a.txt", "x" * 600), ("b.txt", "x" * 600)], compression=zipfile.ZIP_STORED)
    expect("invalid_archive", archive.open_and_extract, z, tmp_path)


def test_too_many_files(tmp_path):
    entries = [(f"assets/f{i}.txt", "x") for i in range(archive.MAX_ENTRIES + 1)]
    z = make_zip(tmp_path / "many.zip", entries)
    e = expect("invalid_archive", archive.open_and_extract, z, tmp_path)
    assert "entries" in e.msg


def test_disallowed_extension(tmp_path):
    z = make_zip(tmp_path / "e.zip", GOOD + [("run.sh", "#!/bin/sh")])
    expect("invalid_archive", archive.open_and_extract, z, tmp_path)
    z = make_zip(tmp_path / "e2.zip", GOOD + [("Makefile", "x")])
    expect("invalid_archive", archive.open_and_extract, z, tmp_path)


def test_extension_case_insensitive(tmp_path):
    z = make_zip(tmp_path / "c.zip", [("index.HTML", "x"), ("A.PNG", "x")])
    (tmp_path / "x").mkdir()
    archive.open_and_extract(z, tmp_path / "x")


def test_case_insensitive_duplicates(tmp_path):
    z = make_zip(tmp_path / "d.zip", [("index.html", "a"), ("INDEX.html", "b")])
    expect("invalid_archive", archive.open_and_extract, z, tmp_path)


def test_encrypted_rejected(tmp_path):
    z = make_zip(tmp_path / "enc.zip", GOOD)
    with zipfile.ZipFile(z) as zf:
        zf.infolist()[0].flag_bits |= 0x1
        expect("invalid_archive", archive.validate_zip, zf)


def test_not_a_zip(tmp_path):
    p = tmp_path / "x.zip"
    p.write_bytes(b"not a zip")
    expect("invalid_archive", archive.open_and_extract, p, tmp_path)


def test_composition_checks(tmp_path):
    z = make_zip(tmp_path / "b.zip", GOOD)
    (tmp_path / "x").mkdir()
    plan = archive.open_and_extract(z, tmp_path / "x")
    assert archive.check_composition("index.html", plan).as_posix() == "index.html"
    expect("invalid_archive", archive.check_composition, "missing.html", plan)
    expect("invalid_archive", archive.check_composition, "../index.html", plan)
    expect("invalid_archive", archive.check_composition, "assets/a.png", plan)


@pytest.mark.parametrize(
    "url",
    ["http://example.com/a.zip", "file:///etc/passwd", "ftp://x/a.zip", "https://user:pw@example.com/a.zip"],
)
def test_url_rules(url):
    expect("invalid_archive", archive.check_url, url)


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "169.254.169.254", "10.0.0.1", "[::1]"])
def test_private_hosts_rejected(tmp_path, host):
    expect("invalid_archive", archive.download, f"https://{host}/a.zip", tmp_path / "a.zip")

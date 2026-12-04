from pathlib import Path

import pytest
from pydantic import ValidationError

from hf_render.billing import billable_units, billed_output_seconds, resolution_tier
from hf_render.composition import (
    QUALITY_FLAGS,
    check_duration,
    parse_composition,
    resolve_size,
    validate_variables,
)
from hf_render.errors import RenderError
from hf_render.models import RenderInput
from hf_render.runner import (
    RenderOptions,
    build_command,
    classify_failure,
    pick_workers,
    renderer_env,
    thumbnail_time,
)

SPIKE = Path(__file__).resolve().parents[1] / "sample-bundle" / "index.html"


def expect(err_type, fn, *a, **kw):
    with pytest.raises(RenderError) as exc:
        fn(*a, **kw)
    assert exc.value.type == err_type
    return exc.value


@pytest.fixture
def info():
    return parse_composition(SPIKE.read_text())


# ---------------------------------------------------------------- composition


def test_parse_spike(info):
    assert (info.width, info.height, info.duration) == (1080, 1920, 4.0)
    assert set(info.variables) == {"headline", "cta", "brandColor"}
    assert info.variables["brandColor"]["type"] == "color"


def test_parse_no_root():
    expect("invalid_archive", parse_composition, "<html><body><div>hi</div></body></html>")


def test_duration_cap():
    i = parse_composition('<div data-composition-id="m" data-width="10" data-height="10" data-duration="181"></div>')
    expect("timeout", check_duration, i)
    i = parse_composition('<div data-composition-id="m" data-width="10" data-height="10" data-duration="180"></div>')
    check_duration(i)


# ---------------------------------------------------------------- input


def test_input_defaults():
    i = RenderInput(project_url="https://x/a.zip")
    assert (i.composition, i.fps, i.quality, i.format, i.strict_variables) == ("index.html", 30, "standard", "mp4", True)
    assert i.variables == {}


@pytest.mark.parametrize("field,value", [("fps", 25), ("quality", "looks"), ("format", "gif")])
def test_input_enums(field, value):
    with pytest.raises(ValidationError):
        RenderInput(project_url="https://x/a.zip", **{field: value})


def test_variables_types_preserved():
    i = RenderInput(project_url="https://x", variables={"a": True, "b": 2, "c": 1.5, "d": "s"})
    assert i.variables == {"a": True, "b": 2, "c": 1.5, "d": "s"}
    assert isinstance(i.variables["a"], bool) and isinstance(i.variables["b"], int)


def test_size_rules(info):
    assert resolve_size(info, None, None) == (1080, 1920, None)
    assert resolve_size(info, 1080, 1920) == (1080, 1920, None)
    assert resolve_size(info, 2160, 3840) == (2160, 3840, "portrait-4k")
    expect("invalid_input", resolve_size, info, 1080, None)
    expect("invalid_input", resolve_size, info, 1080, 1080)  # aspect
    expect("invalid_input", resolve_size, info, 540, 960)  # 0.5x
    expect("invalid_input", resolve_size, info, 3240, 5760)  # 3x


def test_2x_unsupported_aspect():
    i = parse_composition('<div data-composition-id="m" data-width="1080" data-height="1350"></div>')
    expect("invalid_input", resolve_size, i, 2160, 2700)
    assert resolve_size(i, 1080, 1350)[2] is None


def test_strict_variables(info):
    files = {"index.html", "assets/product.jpg"}
    validate_variables({"headline": "Hi", "brandColor": "#0b6b3a"}, info, files, True)
    e = expect("invalid_variables", validate_variables, {"bogus": "x"}, info, files, True)
    assert e.ctx["issues"][0]["variable"] == "bogus"
    expect("invalid_variables", validate_variables, {"brandColor": 3}, info, files, True)
    # non-strict lets undeclared keys through
    validate_variables({"bogus": "x"}, info, files, False)


def test_number_boolean_enum_types():
    html = """<html data-composition-variables='[{"id":"n","type":"number"},{"id":"b","type":"boolean"},
      {"id":"e","type":"enum","options":["a","b"]}]'><div data-composition-id="m" data-width="10" data-height="10"></div></html>"""
    i = parse_composition(html)
    validate_variables({"n": 2.5, "b": False, "e": "a"}, i, set(), True)
    expect("invalid_variables", validate_variables, {"n": True}, i, set(), True)
    expect("invalid_variables", validate_variables, {"b": "true"}, i, set(), True)
    expect("invalid_variables", validate_variables, {"e": "z"}, i, set(), True)


def test_media_variables():
    html = """<html data-composition-variables='[{"id":"logo_src","type":"string"},{"id":"hero","type":"image"}]'>
      <div data-composition-id="m" data-width="10" data-height="10"><img data-var-src="hero" src="a.png"></div></html>"""
    i = parse_composition(html)
    files = {"assets/gen/a.png"}
    validate_variables({"logo_src": "assets/gen/a.png", "hero": "assets/gen/a.png"}, i, files, True)
    for bad in ["https://evil.example/x.png", "//evil/x.png", "file:///etc/passwd", "data:image/png;base64,AA",
                "../x.png", "/etc/passwd", "assets/gen/missing.png"]:
        expect("invalid_variables", validate_variables, {"hero": bad}, i, files, True)
        expect("invalid_variables", validate_variables, {"logo_src": bad}, i, files, False)


def test_url_text_variable_allowed(info):
    html = """<html data-composition-variables='[{"id":"cta_url","type":"string"}]'>
      <div data-composition-id="m" data-width="10" data-height="10"></div></html>"""
    validate_variables({"cta_url": "https://rippling.com"}, parse_composition(html), set(), True)


# ---------------------------------------------------------------- flags


def opts(tmp_path, **kw):
    base = dict(project_dir=tmp_path / "p", composition="index.html", output=tmp_path / "o.mp4",
                variables_file=tmp_path / "v.json", fps=30, quality="standard", format="mp4",
                strict_variables=True, workers=4)
    base.update(kw)
    return RenderOptions(**base)


def test_quality_mapping():
    assert QUALITY_FLAGS == {"draft": "draft", "standard": "looks", "high": "delivery"}


def test_build_command(tmp_path):
    cmd = build_command(opts(tmp_path))
    assert cmd[:3] == ["hyperframes", "render", str(tmp_path / "p")]
    s = " ".join(cmd)
    for frag in ["--quality looks", "--format mp4", "--fps 30", "--workers 4", "--strict-variables",
                 "--composition index.html", f"--variables-file {tmp_path / 'v.json'}"]:
        assert frag in s
    assert "--resolution" not in cmd
    cmd = build_command(opts(tmp_path, quality="high", strict_variables=False, resolution="portrait-4k", format="mov"))
    s = " ".join(cmd)
    assert "--quality delivery" in s and "--resolution portrait-4k" in s and "--format mov" in s
    assert "--strict-variables" not in cmd
    ns = build_command(opts(tmp_path), netns=True)
    assert ns[:5] == ["unshare", "--user", "--map-root-user", "--net", "--"]


def test_env_scrubbed(tmp_path):
    env = renderer_env(tmp_path / "h", tmp_path / "t", base={
        "PATH": "/bin", "FAL_KEY": "secret", "FAL_KEY_ID": "x", "FAL_KEY_SECRET": "y",
        "AWS_SECRET_ACCESS_KEY": "z", "HF_TOKEN": "t", "PRODUCER_HEADLESS_SHELL_PATH": "/opt/c",
    })
    assert not any(k.startswith(("FAL_", "AWS_", "HF_")) for k in env)
    assert "secret" not in env.values()
    assert env["HYPERFRAMES_NO_TELEMETRY"] == "1" and env["HYPERFRAMES_NO_UPDATE_CHECK"] == "1"
    assert env["HYPERFRAMES_NO_AUTO_INSTALL"] == "1"
    assert env["PRODUCER_HEADLESS_SHELL_PATH"] == "/opt/c"
    assert env["HOME"] == str(tmp_path / "h")


def test_classify_failure():
    log = 'Variable issues (1): Variable "bogus" is not declared\n✗ Variable validation failed'
    assert classify_failure(1, log).type == "invalid_variables"
    e = classify_failure(1, "boom /tmp/hfjob-1/x\n[Render:trace] {}", scrub=["/tmp/hfjob-1"])
    assert e.type == "render_failed" and "/tmp/hfjob-1" not in e.ctx["log_tail"]


def test_workers():
    assert pick_workers({"cpus": 8, "mem_bytes": 30 * 1024**3}) == 6
    assert pick_workers({"cpus": 4, "mem_bytes": 15 * 1024**3}) == 4
    assert pick_workers({"cpus": 8, "mem_bytes": 4 * 1024**3}) == 1


def test_thumbnail_time():
    assert thumbnail_time(4.0) == 1.0
    assert thumbnail_time(1.0) == 0.5


# ---------------------------------------------------------------- billing


@pytest.mark.parametrize("d,expected", [(4.0, 4.0), (4.000000, 4.0), (4.0001, 4.1), (4.05, 4.1), (0.01, 0.1), (12.34, 12.4)])
def test_billed_seconds(d, expected):
    assert billed_output_seconds(d) == expected


def test_tiers():
    assert resolution_tier(1280, 720) == 1.0
    assert resolution_tier(1080, 1920) == 1.5
    assert resolution_tier(1080, 1350) == 1.5
    assert resolution_tier(2160, 3840) == 3.0


def test_units():
    assert billable_units(4.0, 1080, 1920) == 6.0
    assert billable_units(4.0001, 720, 1280) == 4.1
    assert billable_units(10.0, 2160, 2160) == 30.0
    with pytest.raises(ValueError):
        billed_output_seconds(0)


def test_error_envelope():
    e = RenderError("invalid_archive", "bad", path="x")
    assert e.status_code == 422
    assert e.detail() == [{"type": "invalid_archive", "msg": "bad", "ctx": {"path": "x"}}]
    assert e.headers()["x-fal-billable-units"] == "0"
    assert RenderError("timeout", "t").status_code == 504
    assert RenderError("render_failed", "t").status_code == 500

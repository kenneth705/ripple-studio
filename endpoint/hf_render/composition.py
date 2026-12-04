"""Read the root composition (size, duration, declared variables) and validate request
fields against it. Pure stdlib."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any

from .errors import RenderError, invalid_archive, invalid_input, invalid_variables, timeout
from .archive import check_relative_path

MAX_OUTPUT_SECONDS = 180
# The probed output may run a frame or a container rounding step over an exact 180 s composition.
OUTPUT_DURATION_TOLERANCE_S = 0.05
# Authored root size caps (each side, and total pixels).
MAX_SIDE = 4096
MAX_PIXELS = 4096 * 4096

# Contract quality names -> hyperframes 0.9.13 CLI names.
QUALITY_FLAGS = {"draft": "draft", "standard": "looks", "high": "delivery"}
CONTENT_TYPES = {"mp4": "video/mp4", "webm": "video/webm", "mov": "video/quicktime"}

# hyperframes 0.9.13 supersampling presets; 2x only exists for these authored sizes.
RESOLUTION_2X = {
    (1080, 1920): "portrait-4k",
    (1920, 1080): "landscape-4k",
    (1080, 1080): "square-4k",
}

MEDIA_TYPES = {"image", "video", "audio", "media", "file", "asset", "src", "url"}
MEDIA_ID_SUFFIXES = ("_src", "_media")
_URLISH = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)")


@dataclass
class CompositionInfo:
    width: int
    height: int
    duration: float | None
    variables: dict[str, dict[str, Any]] = field(default_factory=dict)
    src_bound: set[str] = field(default_factory=set)


class _Parser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.html_vars: str | None = None
        self.root: dict[str, str | None] | None = None
        self.src_bound: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        if tag == "html" and self.html_vars is None and "data-composition-variables" in a:
            self.html_vars = a.get("data-composition-variables")
        if (
            self.root is None
            and "data-composition-id" in a
            and a.get("data-width")
            and a.get("data-height")
        ):
            self.root = a
        if a.get("data-var-src"):
            self.src_bound.add(a["data-var-src"] or "")


def _num(value: str | None, name: str) -> float:
    try:
        v = float(value or "")
    except ValueError:
        raise invalid_archive(f"composition root has a non-numeric {name}", value=value) from None
    if not math.isfinite(v) or v <= 0:
        raise invalid_archive(f"composition root has an invalid {name}", value=value)
    return v


def parse_composition(html: str) -> CompositionInfo:
    p = _Parser()
    try:
        p.feed(html)
        p.close()
    except Exception as exc:  # pragma: no cover - HTMLParser is very lenient
        raise invalid_archive("composition HTML could not be parsed", error=str(exc)) from None
    if p.root is None:
        raise invalid_archive(
            "composition has no root element with data-composition-id, data-width, data-height"
        )
    width = int(_num(p.root.get("data-width"), "data-width"))
    height = int(_num(p.root.get("data-height"), "data-height"))
    duration = _num(p.root.get("data-duration"), "data-duration") if p.root.get("data-duration") else None
    declared: dict[str, dict[str, Any]] = {}
    if p.html_vars:
        try:
            items = json.loads(p.html_vars)
        except json.JSONDecodeError as exc:
            raise invalid_archive("data-composition-variables is not valid JSON", error=str(exc)) from None
        if not isinstance(items, list):
            raise invalid_archive("data-composition-variables must be a JSON array")
        for item in items:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                declared[item["id"]] = item
    return CompositionInfo(width, height, duration, declared, p.src_bound)


# --------------------------------------------------------------------------- request checks


def check_duration(info: CompositionInfo) -> None:
    if info.duration is not None and info.duration > MAX_OUTPUT_SECONDS:
        raise timeout(
            f"composition data-duration exceeds {MAX_OUTPUT_SECONDS} s",
            duration=info.duration,
            limit_s=MAX_OUTPUT_SECONDS,
        )


def check_output_duration(duration: float) -> None:
    """Backstop for compositions without data-duration: the probed output must not exceed 180 s."""
    if duration > MAX_OUTPUT_SECONDS + OUTPUT_DURATION_TOLERANCE_S:
        raise timeout(
            f"rendered output exceeds {MAX_OUTPUT_SECONDS} s",
            duration=round(duration, 3),
            limit_s=MAX_OUTPUT_SECONDS,
        )


def check_authored_size(info: CompositionInfo) -> None:
    if info.width > MAX_SIDE or info.height > MAX_SIDE or info.width * info.height > MAX_PIXELS:
        raise invalid_input(
            f"composition data-width/data-height exceed {MAX_SIDE} px per side or {MAX_PIXELS} px total",
            authored=[info.width, info.height],
        )
    if info.width < 1 or info.height < 1:
        raise invalid_input("composition data-width/data-height must be at least 1 px", authored=[info.width, info.height])


def resolve_size(info: CompositionInfo, width: int | None, height: int | None) -> tuple[int, int, str | None]:
    """Return (out_w, out_h, --resolution preset or None)."""
    check_authored_size(info)
    if width is None and height is None:
        return info.width, info.height, None
    if width is None or height is None:
        raise invalid_input("width and height must be given together", width=width, height=height)
    if width <= 0 or height <= 0:
        raise invalid_input("width and height must be positive", width=width, height=height)
    if width * info.height != height * info.width:
        raise invalid_input(
            "width/height must keep the composition's aspect ratio",
            requested=[width, height],
            authored=[info.width, info.height],
        )
    if (width, height) == (info.width, info.height):
        return width, height, None
    if (width, height) == (info.width * 2, info.height * 2):
        preset = RESOLUTION_2X.get((info.width, info.height))
        if preset is None:
            raise invalid_input(
                "2x output is only supported for 1080x1920, 1920x1080 and 1080x1080 compositions "
                "(hyperframes 0.9.13 presets)",
                authored=[info.width, info.height],
            )
        return width, height, preset
    raise invalid_input(
        "width/height must be 1x or 2x the authored size",
        requested=[width, height],
        authored=[info.width, info.height],
    )


def _is_media_var(var_id: str, decl: dict[str, Any] | None, info: CompositionInfo) -> bool:
    if var_id in info.src_bound or var_id.endswith(MEDIA_ID_SUFFIXES):
        return True
    return bool(decl and str(decl.get("type", "")).lower() in MEDIA_TYPES)


def _type_ok(decl_type: str, value: Any, decl: dict[str, Any]) -> bool:
    t = decl_type.lower()
    if t == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    if t == "boolean":
        return isinstance(value, bool)
    if t == "enum":
        options = decl.get("options") or decl.get("values") or decl.get("choices")
        if not isinstance(value, str):
            return False
        if isinstance(options, list) and options:
            allowed = [o.get("value") if isinstance(o, dict) else o for o in options]
            return value in allowed
        return True
    # string, color, media-ish and unknown types are strings.
    return isinstance(value, str)


def validate_variables(
    variables: dict[str, Any], info: CompositionInfo, bundle_files: set[str], strict: bool
) -> None:
    issues: list[dict[str, Any]] = []
    for key, value in variables.items():
        decl = info.variables.get(key)
        if isinstance(value, float) and not math.isfinite(value):
            issues.append({"variable": key, "issue": "non-finite number"})
            continue
        if strict:
            if decl is None:
                issues.append({"variable": key, "issue": "not declared in data-composition-variables"})
                continue
            dtype = str(decl.get("type", "string"))
            if not _type_ok(dtype, value, decl):
                issues.append(
                    {"variable": key, "issue": f"expected {dtype}, got {type(value).__name__}"}
                )
                continue
        if _is_media_var(key, decl, info) and isinstance(value, str) and value:
            if _URLISH.match(value):
                issues.append({"variable": key, "issue": "media values must be bundle-relative paths, not URLs"})
                continue
            try:
                rel = check_relative_path(value, what="media variable")
            except RenderError as exc:
                issues.append({"variable": key, "issue": exc.msg})
                continue
            if rel.as_posix() not in bundle_files:
                issues.append({"variable": key, "issue": "media file not found in bundle", "path": value})
    if issues:
        raise invalid_variables(f"{len(issues)} variable issue(s)", issues=issues)


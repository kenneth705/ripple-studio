"""Structured render errors (docs/contracts.md section 5).

Every error maps to the response body
``{"detail": [{"type": T, "msg": str, "ctx": {...}}]}`` with zero billable units.
"""

from __future__ import annotations

import re
from typing import Any

# Any absolute path that goes through a per-job work dir (``.../hfjob-XXXX``) is replaced by
# ``<work>`` before it reaches a caller: the runner's temp layout is not the caller's business.
_WORK_PATH = re.compile(r"(?:/[^/\s'\"<>:]+)*/hfjob-[^/\s'\"<>:]+")


def scrub_paths(value: Any) -> Any:
    """Recursively replace job work-dir paths in strings (and lists/dicts of them)."""
    if isinstance(value, str):
        return _WORK_PATH.sub("<work>", value)
    if isinstance(value, dict):
        return {k: scrub_paths(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [scrub_paths(v) for v in value]
    return value

ERROR_STATUS: dict[str, int] = {
    "invalid_input": 422,
    "invalid_archive": 422,
    "invalid_variables": 422,
    "render_failed": 500,
    "timeout": 504,
}


class RenderError(Exception):
    """A contract error. ``type`` is one of ERROR_STATUS's keys."""

    def __init__(self, type: str, msg: str, **ctx: Any) -> None:
        if type not in ERROR_STATUS:
            raise ValueError(f"unknown render error type {type!r}")
        super().__init__(msg)
        self.type = type
        self.msg = msg
        self.ctx = ctx

    @property
    def status_code(self) -> int:
        return ERROR_STATUS[self.type]

    def detail(self) -> list[dict[str, Any]]:
        return [{"type": self.type, "msg": scrub_paths(self.msg), "ctx": scrub_paths(self.ctx)}]

    def headers(self) -> dict[str, str]:
        # Bill nothing, and stop fal's queue from retrying deterministic failures
        # (it retries 5xx/504 up to 10 times by default).
        return {"x-fal-billable-units": "0", "X-Fal-Needs-Retry": "0"}


def invalid_input(msg: str, **ctx: Any) -> RenderError:
    return RenderError("invalid_input", msg, **ctx)


def invalid_archive(msg: str, **ctx: Any) -> RenderError:
    return RenderError("invalid_archive", msg, **ctx)


def invalid_variables(msg: str, **ctx: Any) -> RenderError:
    return RenderError("invalid_variables", msg, **ctx)


def render_failed(msg: str, **ctx: Any) -> RenderError:
    return RenderError("render_failed", msg, **ctx)


def timeout(msg: str, **ctx: Any) -> RenderError:
    return RenderError("timeout", msg, **ctx)

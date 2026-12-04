"""Pydantic I/O for /render, exactly per endpoint/SCHEMA.md."""

from __future__ import annotations

from typing import Literal, Optional, Union

from pydantic import BaseModel, Field

VariableValue = Union[bool, int, float, str]


class RenderInput(BaseModel):
    project_url: str = Field(
        description="https URL of the project zip bundle (zip root = project root).",
        examples=["https://v3.fal.media/files/.../bundle.zip"],
    )
    composition: str = Field(
        "index.html",
        description="Bundle-relative path of the root .html composition to render.",
    )
    width: Optional[int] = Field(
        None, description="Output width; with height. 1x or 2x the authored size, same aspect."
    )
    height: Optional[int] = Field(None, description="Output height; see width.")
    fps: Literal[24, 30, 60] = Field(30, description="Frames per second.")
    quality: Literal["draft", "standard", "high"] = Field(
        "standard", description="draft | standard (CLI 'looks') | high (CLI 'delivery')."
    )
    format: Literal["mp4", "webm", "mov"] = Field("mp4", description="Container format.")
    variables: dict[str, VariableValue] = Field(
        default_factory=dict,
        description="Composition variable values. Media values must be bundle-relative paths.",
    )
    strict_variables: bool = Field(
        True, description="Fail on undeclared variables or type mismatches."
    )


class VideoOutput(BaseModel):
    url: str
    width: int
    height: int
    duration: float
    fps: float
    content_type: Literal["video/mp4", "video/webm", "video/quicktime"]


class ThumbnailOutput(BaseModel):
    url: str


class RenderOutput(BaseModel):
    video: VideoOutput
    thumbnail: ThumbnailOutput
    render_time_seconds: float = Field(description="Wall clock of the hyperframes render only.")
    billed_output_seconds: float = Field(description="ffprobe duration rounded up to 0.1 s.")

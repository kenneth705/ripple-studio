"""Billing math (PROPOSAL, pending pricing sign-off; docs/contracts.md section 5)."""

from __future__ import annotations

from decimal import ROUND_CEILING, Decimal


def billed_output_seconds(duration: float) -> float:
    """ffprobe duration rounded UP to 0.1 s. 4.000000 -> 4.0, 4.0001 -> 4.1."""
    if duration <= 0:
        raise ValueError("duration must be > 0")
    # Decimal(str()) avoids float artefacts such as 4.0 -> 4.1 from 40.00000000001.
    d = Decimal(repr(float(duration))).quantize(Decimal("0.000001"))
    return float((d * 10).to_integral_value(rounding=ROUND_CEILING) / 10)


def resolution_tier(width: int, height: int) -> float:
    short = min(width, height)
    if short <= 720:
        return 1.0
    if short <= 1080:
        return 1.5
    return 3.0


def billable_units(duration: float, width: int, height: int) -> float:
    units = Decimal(str(billed_output_seconds(duration))) * Decimal(str(resolution_tier(width, height)))
    return float(units)

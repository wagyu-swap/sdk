"""Exact money: decimal strings, atomic strings and basis points, with no floating-point arithmetic. A number from the
API is first converted to the decimal string it prints as, then handled as a string. A decimal string is what the
TypeScript SDK accepts: an optional `-`, ASCII digits, and an optional fraction (`"12.5"`, never `"1e5"` or `"١٢"`)."""

from __future__ import annotations

import re
from decimal import ROUND_HALF_UP, Decimal

_DECIMAL = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")


def _decimal(text: str) -> Decimal:
    """A decimal string as a Decimal. Raises ValueError for anything else (an exponent, another script's digits…)."""
    stripped = text.strip()
    if not _DECIMAL.fullmatch(stripped):
        raise ValueError(f'not a decimal: "{text}"')
    return Decimal(stripped)


def number_to_decimal(value: float | int | str) -> str:
    """A number, or a decimal string, as a plain decimal string: 1e-07 becomes "0.0000001"."""
    if isinstance(value, bool):
        raise ValueError(f"not a number: {value!r}")
    exact = _decimal(value) if isinstance(value, str) else Decimal(repr(value) if isinstance(value, float) else value)
    if not exact.is_finite():
        raise ValueError(f"not a finite number: {value!r}")
    text = format(exact, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    # -0 prints as "0", as in the TypeScript SDK.
    return "0" if text in ("", "-0") else text


def shift_decimal(value: float | int | str, places: int) -> str:
    """A decimal moved `places` digits to the left (positive) or right (negative), exactly."""
    shifted = Decimal(number_to_decimal(value)).scaleb(-places)
    return number_to_decimal(format(shifted, "f"))


def decimal_to_atomic(value: float | int | str, decimals: int) -> str:
    """A decimal amount in atomic units of `decimals`, exactly; finer digits are dropped (toward zero)."""
    whole = shift_decimal(value, -decimals).split(".")[0]
    return "0" if whole in ("-0", "") else whole


def round_decimal(value: str, places: int) -> str:
    """A decimal string rounded to `places` decimal places, half away from zero, exactly: `round_decimal("2.345", 2)` is
    `"2.35"`. Trailing zeros are dropped, as in every decimal string of the SDK."""
    rounded = _decimal(value).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
    return number_to_decimal(format(rounded, "f"))


def add_decimals(values: list[str]) -> str:
    """The sum of decimal strings, exactly."""
    return number_to_decimal(format(sum((_decimal(value) for value in values), Decimal(0)), "f"))


def compare_decimals(a: str, b: str) -> int:
    """Compares two decimal strings exactly: negative when `a < b`, zero when equal, positive when `a > b`."""
    x, y = _decimal(a), _decimal(b)
    return 0 if x == y else -1 if x < y else 1


def _number(text: str) -> float:
    value = Decimal(text)
    return int(value) if value == value.to_integral_value() else float(value)


def fraction_to_bps(fraction: float) -> float:
    """A rate given as a fraction (0.02) in basis points (200)."""
    return _number(shift_decimal(fraction, -4))


def percent_to_bps(percent: float) -> float:
    """A rate given as a percent (2) in basis points (200)."""
    return _number(shift_decimal(percent, -2))


def bps_to_percent(bps: int) -> float:
    """Basis points (200) as the percent the API expects (2). Raises on a fractional or negative rate."""
    if isinstance(bps, bool) or not isinstance(bps, int) or bps < 0:
        raise ValueError(f"basis points must be a whole number >= 0, got {bps!r}")
    return _number(shift_decimal(bps, 2))

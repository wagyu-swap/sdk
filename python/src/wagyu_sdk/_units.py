"""Amounts. The API counts every amount in the token's atomic unit, as a base-10 integer string (piconero for XMR,
satoshi for BTC). These functions convert between atomic and human-readable amounts exactly, with no floating point.
Only ASCII digits are amounts: another script's digits (`"١٢"`) are refused, as in the TypeScript SDK."""

from __future__ import annotations

import re
from decimal import Decimal

_DECIMAL = re.compile(r"([0-9]+)(?:\.([0-9]+))?")
_ATOMIC = re.compile(r"-?[0-9]+")


def check_decimals(decimals: object) -> int:
    """`decimals` as an int, or ValueError unless it is a whole number of decimal places a token can have: 0 to 255."""
    if isinstance(decimals, bool) or not isinstance(decimals, int) or not 0 <= decimals <= 255:
        raise ValueError(f"decimals must be an integer from 0 to 255, got {decimals!r}")
    return decimals


def parse_units(amount: str | Decimal, decimals: int) -> int:
    """Converts a decimal amount to the token's atomic unit: `parse_units("0.01", 8)` is `1000000`.

    Takes a `str` or a `Decimal`. Raises TypeError for an int or a float, like the request methods: a float is not
    exact, and an int is ambiguous (whole tokens or atomic units?). Raises ValueError when `amount` is not a plain
    non-negative decimal in ASCII digits, has more than `decimals` decimal places, or `decimals` is not an integer from
    0 to 255.
    """
    if not isinstance(amount, (str, Decimal)):
        raise TypeError(
            f"pass the amount as a str or a Decimal, not {type(amount).__name__}: a float is not exact, and an int "
            "could mean whole tokens or atomic units"
        )
    check_decimals(decimals)
    text = format(amount, "f") if isinstance(amount, Decimal) else str(amount).strip()
    match = _DECIMAL.fullmatch(text)
    if not match:
        raise ValueError(f'not a non-negative decimal amount: "{amount}"')
    # Trailing zeros change nothing: "1.5000000" (or Decimal arithmetic's 1.5000000) is 1.5.
    whole, fraction = match.group(1), (match.group(2) or "").rstrip("0")
    if len(fraction) > decimals:
        raise ValueError(f'"{amount}" has more than {decimals} decimal places')
    return int(whole + fraction.ljust(decimals, "0"))


def to_atomic(amount: object, decimals: int, field: str = "amount") -> str:
    """A request amount in atomic units, from a decimal string or a Decimal."""
    if not isinstance(amount, (str, Decimal)):
        raise TypeError(
            f'{field} must be a decimal string ("0.01") or a Decimal, not {type(amount).__name__}: '
            "for an amount in atomic units, pass format_units(value, decimals)"
        )
    return str(parse_units(amount, decimals))


def format_units(atomic: str | int, decimals: int) -> str:
    """Converts an atomic amount to a decimal string: `format_units(1000000, 8)` is `"0.01"`.

    Raises ValueError when `atomic` is not a base-10 integer in ASCII digits, or `decimals` is not an integer from 0 to
    255."""
    check_decimals(decimals)
    text = str(atomic).strip()
    if not _ATOMIC.fullmatch(text):
        raise ValueError(f'not an atomic integer: "{text}"')
    value = int(text)
    sign = "-" if value < 0 else ""
    digits = str(abs(value)).rjust(decimals + 1, "0")
    whole, fraction = digits[: len(digits) - decimals], digits[len(digits) - decimals :].rstrip("0")
    return f"{sign}{whole}.{fraction}" if fraction else f"{sign}{whole}"

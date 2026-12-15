"""Writes src/wagyu_sdk/_sync_client.py from src/wagyu_sdk/_async_client.py, so both clients share one source.

uv run python scripts/unasync.py           write it
uv run python scripts/unasync.py --check   fail when the file on disk is out of date (CI)
"""

from __future__ import annotations

import pathlib
import re
import subprocess
import sys
import tempfile

PACKAGE = pathlib.Path(__file__).resolve().parents[1] / "src" / "wagyu_sdk"
SOURCE = PACKAGE / "_async_client.py"
TARGET = PACKAGE / "_sync_client.py"

HEADER = '"""The sync client. Generated from _async_client.py by scripts/unasync.py. Do not edit."""'

# Regular expressions and their replacements, applied in order.
RULES: list[tuple[str, str]] = [
    (r'^""".*?"""', HEADER),
    (r"from \._base import agather as _gather", "from ._base import gather as _gather"),
    # Cancellation is asyncio's: the sync client is interrupted instead.
    (
        r"Cancelling the call\s+raises `CancelledError` as usual\.",
        "An interrupt (`KeyboardInterrupt`) passes through as usual.",
    ),
    (r"Cancellation \(`CancelledError`, a BaseException\)", "An interrupt (`KeyboardInterrupt`, a BaseException)"),
    (r"from asyncio import sleep as _sleep", "from time import sleep as _sleep"),
    (r"\bAsyncIterator\b", "Iterator"),
    (r"\bhttpx\.AsyncClient\b", "httpx.Client"),
    (r"\basync def\b", "def"),
    (r"\basync for\b", "for"),
    (r"\basync with\b", "with"),
    (r"\bawait ", ""),
    (r"\bAwait `\.page\(\)`", "Call `.page()`"),
    (r"\baclose\b", "close"),
    (r"__aenter__", "__enter__"),
    (r"__aexit__", "__exit__"),
    (r"\bAsync([A-Z]\w*)", r"\1"),
    (r"\bAn async client\b", "A client"),
]


def render() -> str:
    code = SOURCE.read_text()
    for pattern, replacement in RULES:
        code = re.sub(pattern, replacement, code, count=1 if pattern.startswith("^") else 0, flags=re.S | re.M)
    # Formatted in a temporary directory, removed afterwards.
    with tempfile.TemporaryDirectory() as directory:
        path = pathlib.Path(directory) / "_sync_client.py"
        path.write_text(code)
        subprocess.run(["ruff", "check", "--quiet", "--select", "I", "--fix", str(path)], check=True)
        subprocess.run(["ruff", "format", "--quiet", str(path)], check=True)
        return path.read_text()


def main() -> None:
    code = render()
    if "--check" in sys.argv:
        if TARGET.read_text() != code:
            sys.exit("_sync_client.py is out of date: run `uv run python scripts/unasync.py`")
        return
    TARGET.write_text(code)
    print("generated src/wagyu_sdk/_sync_client.py")


if __name__ == "__main__":
    main()

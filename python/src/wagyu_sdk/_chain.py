"""What the SDK knows about a chain. The table of chains is _tables.py, generated from sdk-tables.json."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

AddressFamily = Literal["evm", "solana", "bitcoin", "monero", "tron", "sui", "zcash"]
"""A chain's address format. Chains of the same family share address formats (every EVM chain, for example)."""


@dataclass(frozen=True)
class Chain:
    """What the SDK knows about a chain."""

    id: int
    """The id every asset carries (`Asset.chain_id`)."""
    key: str
    """The chain's `key` in `wagyu.swaps.assets()`."""
    name: str
    """The chain's display name, as the API spells it."""
    native_symbol: str
    """The symbol of the chain's native (gas) asset."""
    address_family: AddressFamily
    """The chain's address format."""
    explorer: str | None = None
    """The block explorer's transaction URL prefix: the page for hash `h` is `explorer + h`."""
    native_token: str | None = None
    """The native asset's token id (`Asset.token`), when the SDK knows it."""
    native_decimals: int | None = None
    """The native asset's decimals, when the SDK knows them."""

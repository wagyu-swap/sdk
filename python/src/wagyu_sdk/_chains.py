"""The chains an order can reference, so callers can write `CHAINS.bitcoin.id` instead of 20000000000001.

The swap chains, Hyperliquid (for the bridge), and chains that only older orders use (Zcash, Sui). The API remains the
source of truth: `wagyu.swaps.assets()` returns the chains swaps support today, and every method also accepts a plain
chain id, so a newly added chain works before this table lists it. The data is sdk-tables.json, which both SDKs
generate from (_tables.py here).
"""

from __future__ import annotations

from urllib.parse import quote

from ._chain import AddressFamily, Chain
from ._tables import CHAINS, EVM_NATIVE_TOKENS, ROUTE_EXPLORERS, WORD_COIN_FAMILIES

__all__ = ["CHAINS", "AddressFamily", "Chain", "chain_by_id", "is_native_token", "transaction_url"]


_BY_ID: dict[int, Chain] = {chain.id: chain for chain in CHAINS}


def chain_by_id(chain_id: int) -> Chain | None:
    """The chain with this id, or None when the SDK does not know it."""
    return _BY_ID.get(chain_id)


_EVM_NATIVE_TOKENS = frozenset(EVM_NATIVE_TOKENS)
"""The ids the API accepts for an EVM chain's own coin (ETH, BNB…), lower-case: `native` and the two sentinels."""

_WORD_COIN_FAMILIES = frozenset(WORD_COIN_FAMILIES)
"""Chains whose coin id is a word (`XMR`, `ZEC`, `bitcoin`), which the API reads in any case."""


def is_native_token(chain_id: int, token: str) -> bool:
    """Whether `token` names the chain's own coin rather than a token contract.

    On an EVM chain the API accepts three ids for it, and `wagyu.swaps.assets()` may list either address: `native`,
    `0x0000…0000` and `0xEeee…EEeE`, in any case. On another chain, `native` or the id the SDK knows
    (`Chain.native_token`). A chain whose coin the SDK does not know (Hyperliquid, Arc) answers False; a chain the SDK
    does not know at all is read as EVM.

    Example:
        is_native_token(CHAINS.arbitrum.id, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE")  # True
    """
    token_id = token.strip()
    lower = token_id.lower()
    chain = _BY_ID.get(chain_id)
    if chain is None:
        return lower in _EVM_NATIVE_TOKENS
    if chain.native_token is None:
        return False
    if chain.address_family == "evm":
        return lower in _EVM_NATIVE_TOKENS
    if lower == "native":
        return True
    if chain.address_family in _WORD_COIN_FAMILIES:
        return lower == chain.native_token.lower()
    return token_id == chain.native_token


def transaction_url(chain_id: int, tx_hash: str) -> str | None:
    """The block explorer URL of a transaction, or None when the SDK knows no explorer for the chain."""
    chain = _BY_ID.get(chain_id)
    explorer = chain.explorer if chain else ROUTE_EXPLORERS.get(chain_id)
    return None if explorer is None else explorer + quote(tx_hash, safe="")

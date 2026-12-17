"""The only module that knows the API's wire format: it converts each JSON response into the SDK's model (_model.py).
Mirrors the TypeScript SDK's adapt.ts; the shared fixture packages/sdk/test/v2-orders.json keeps them identical.

Rules every conversion follows, as in adapt.ts:
- `customerState` is authoritative: an order's status, stage, action and notice come from it, never from the wire
  `status`. A state, notice or action this version does not know reads as documented in _model.py, never as a guess.
- A descriptive value this version does not know (a route leg's status, a fill's side...) reads as None. The model's
  `Literal`s stay strict: no value they don't list ever reaches them.
- A missing value reads as None where TypeScript's `??` gives null: `is None` checks, so an empty string is not a
  missing value.
- An amount is formatted only with decimals that are an integer from 0 to 255, and an amount in an order's output asset
  (expected, quoted, received or paid out, without a `deliveredToken`) only with output decimals from 0 to 36, as the
  contract's `TokenDecimals`; a 1.1 field whose decimals or amount cannot be read is None on its own and never fails
  the read.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import fields
from datetime import datetime, timezone
from typing import Any, TypeGuard, TypeVar

from ._chains import CHAINS, Chain, chain_by_id, transaction_url
from ._model import (
    AddressForm,
    Amount,
    Asset,
    AssetRef,
    BridgeAsset,
    BridgeDepositRules,
    BridgeDetails,
    BridgeOrder,
    BridgeTerms,
    BridgeWithdrawalRules,
    ChainConfirmations,
    CoinflipDetails,
    CoinflipOrder,
    Confirmations,
    CreatedBridgeOrder,
    CreatedSwapOrder,
    DailyStats,
    Deposit,
    Execution,
    Fee,
    Fill,
    FrozenMap,
    LeaderboardEntry,
    Notice,
    OrderDelivery,
    OrderReview,
    OrderSummary,
    Page,
    Payee,
    PointsBalance,
    Quote,
    QuoteDelivery,
    QuoteFeeParts,
    QuotePayees,
    RecentAmount,
    RecentOrder,
    RecentSide,
    Recipient,
    RefundAddressSetBridgeOrder,
    RefundAddressSetCoinflipOrder,
    RefundAddressSetOrder,
    RefundAddressSetSwapOrder,
    RefundDestination,
    RefundRecovery,
    RewardPoints,
    Rewards,
    RouteLeg,
    RouteStat,
    RouteStats,
    SiteNotice,
    StatsDay,
    StatsPeriod,
    SwapAssets,
    SwapChain,
    SwapDetails,
    SwapOrder,
    SwapPayoutDelivery,
    SwapPayoutOption,
    SwapPayoutPayees,
    SwapPayoutTokens,
    SwapTerms,
    SwapTermsChain,
    Token,
    Transaction,
    Twap,
)
from ._money import (
    add_decimals,
    compare_decimals,
    decimal_to_atomic,
    fraction_to_bps,
    number_to_decimal,
    percent_to_bps,
    round_decimal,
)
from ._operations import FINAL_ORDER_STATUSES
from ._tables import BRIDGE_ASSETS
from ._units import format_units

Wire = Mapping[str, Any]
V = TypeVar("V")
MAX_SAFE_INTEGER = 2**53 - 1
# The most decimals the contract's `TokenDecimals` allows: an `AssetRef` states no others.
MAX_TOKEN_DECIMALS = 36
"""The largest integer a JSON number carries exactly, as JavaScript's `Number.MAX_SAFE_INTEGER`."""

STATUSES = {"awaiting_deposit", "processing", "completed", "refunded", "failed", "expired"}
STAGES = frozenset({"processing", "confirming", "routing", "trading", "sending", "refunding"})
FINAL = frozenset(FINAL_ORDER_STATUSES)
PRODUCTS = frozenset({"swap", "bridge", "coinflip"})
DIRECTIONS = frozenset({"deposit", "withdraw"})
NEXT_ACTIONS = {"coinflip": "coinflip_decision", "refund_address": "refund_address", "payout_address": "payout_address"}
BRIDGE_NATIVE = {key: chain.id for key, chain, _ in BRIDGE_ASSETS}
"""The chain of the coin behind each bridge asset key."""
BRIDGE_WRAPPED_SYMBOL = {key: symbol for key, _, symbol in BRIDGE_ASSETS if symbol is not None}
"""The wrapped token's symbol on Hyperliquid, when it is not the key in uppercase."""
RECOVERY_TYPES = frozenset({"wrong_chain", "source", "table_deposit"})
RECOVERY_PHASES = frozenset({"address_required", "requested", "in_progress"})
REFUND_SOURCES = frozenset({"customer", "sender"})
REWARD_STATUSES = frozenset({"pending", "earned", "not_eligible"})
ROUTE_STATUSES = frozenset({"pending", "done", "refunded", "failed", "partial", "unavailable"})
EXECUTION_STATUSES = frozenset({"pending", "complete", "incomplete"})
TWAP_STATUSES = frozenset({"running", "completed", "failed"})
SIDES = frozenset({"buy", "sell"})
FILL_SIDES = {"Buy": "buy", "Sell": "sell"}
"""The venue's spellings of a fill's side: the API documents these two only."""
SITE_NOTICE_LEVELS = frozenset({"info", "warning", "outage"})

DEFAULT_ORDER_LIST_LIMIT = 200
# The whole of an order's output, in basis points: the share of the one address an order pays when it is not split.
WHOLE_BPS = 10_000
"""The page size of `listSessionOrders` when the request sets no `limit`: the contract's default. A page this long (or
as long as the `limit` asked) may have a next page; a shorter one is the last."""


def native_asset(chain_id: Any) -> Asset | None:
    """A chain's native asset, when the SDK knows its token id and decimals."""
    chain = chain_by_id(chain_id) if isinstance(chain_id, int) and not isinstance(chain_id, bool) else None
    if chain is None or chain.native_token is None or chain.native_decimals is None:
        return None
    return Asset(
        chain_id=chain_id, token=chain.native_token, symbol=chain.native_symbol, decimals=chain.native_decimals
    )


def _normal_name(name: str) -> str:
    """A chain name without case, `_` or `-`: `hyper_evm`, `hyperEvm` and `HyperEVM` are the same name."""
    return name.strip().lower().replace("_", "").replace("-", "")


# Every chain by its name in CHAINS and by its API key ("arb", as returned by `wagyu.swaps.assets()`).
_BY_NAME: dict[str, Chain] = {}
for _field in fields(CHAINS):
    _chain = getattr(CHAINS, _field.name)
    _BY_NAME[_normal_name(_chain.key)] = _chain
    _BY_NAME[_normal_name(_field.name)] = _chain


def chain_id_of(chain: str | int) -> int:
    """A chain's id from its name in `CHAINS` (`"arbitrum"`, `"hyper_evm"` or `"hyperEvm"`), its API key (`"arb"`) or
    its id."""
    if isinstance(chain, int) and not isinstance(chain, bool):
        return chain
    known = _BY_NAME.get(_normal_name(chain)) if isinstance(chain, str) else None
    if not isinstance(known, Chain):
        names = ", ".join(field.name for field in fields(CHAINS))
        raise TypeError(f'unknown chain "{chain}": use one of {names}, or a chain id')
    return int(known.id)


def coin_by_symbol(symbol: str) -> Asset | None:
    """A coin by its symbol, on the first chain in `CHAINS` whose native coin it is (`ETH` is Ether on Ethereum)."""
    wanted = symbol.strip().upper()
    for chain in CHAINS:
        if chain.native_symbol.upper() == wanted:
            coin = native_asset(chain.id)
            if coin is not None:
                return coin
    return None


def same_token(a: str, b: str) -> bool:
    """Whether two token identifiers are the same token: EVM addresses compare case-insensitively, others exactly."""
    return a.lower() == b.lower() if a.startswith("0x") else a == b


def bridge_asset_key(asset: str) -> str:
    """A bridge asset key from a request, lowercased. Raises TypeError for a key this SDK version does not know."""
    key = asset.strip().lower()
    if key not in BRIDGE_NATIVE:
        raise TypeError(f'unknown bridge asset "{asset}": wagyu.bridges.assets() lists the assets the bridge offers')
    return key


def known_bridge_key(asset: Any) -> str | None:
    """A bridge asset key the API states, as this SDK version knows it (lower-case: `XMR` is `xmr`), or None for a key
    it does not know, or a value that is not a string."""
    if not isinstance(asset, str):
        return None
    key = asset.strip().lower()
    return key if key in BRIDGE_NATIVE else None


def _bridge_key(asset: Any) -> str:
    """A bridge order's asset key: lower-case when this SDK version knows it (`XMR` reads as `xmr`, as `bridges.terms`
    and `bridges.assets` state it), otherwise as the API sent it. An order that states no key as a string fails the
    read: its `bridge.asset` is a string."""
    if not isinstance(asset, str):
        raise TypeError(f"the bridge order states no asset key: {json.dumps(asset)}")
    return known_bridge_key(asset) or asset


def bridge_assets(asset: Any, wrapped_symbol: str | None = None) -> tuple[Asset, Asset] | None:
    """A bridge asset's coin and its wrapped token on Hyperliquid (in the coin's units), or None for a key this SDK
    version does not know (or a value that is not a string): its decimals are never guessed. Keys match in any case
    (`XMR` is `xmr`). `wrapped_symbol` overrides the wrapped token's symbol when the API states it."""
    key = known_bridge_key(asset)
    if key is None:
        return None
    native_chain = BRIDGE_NATIVE.get(key)
    native = native_asset(native_chain) if native_chain is not None else None
    if native is None:
        return None
    symbol = wrapped_symbol if wrapped_symbol is not None else BRIDGE_WRAPPED_SYMBOL.get(key, key.upper())
    wrapped = Asset(chain_id=CHAINS.hyperliquid.id, token=symbol, symbol=symbol, decimals=native.decimals)
    return native, wrapped


def _bridge_direction(value: Any) -> str:
    """A bridge direction. A direction this SDK version does not know fails the read: it cannot describe that order."""
    if _is_one_of(DIRECTIONS, value):
        return str(value)
    raise TypeError(f"unknown bridge direction {value!r}")


def _bridge_sides(key: Any, direction: str, wrapped_symbol: str | None = None) -> tuple[Asset | None, Asset | None]:
    """The asset sent and the asset paid out by a bridge order, or Nones for a bridge asset the SDK does not know."""
    assets = bridge_assets(key, wrapped_symbol)
    if assets is None:
        return None, None
    native, wrapped = assets
    return (wrapped, native) if direction == "withdraw" else (native, wrapped)


def _token_key(token: str) -> str:
    """A token id for lookups: EVM addresses are case-insensitive, other ids (Solana, Tron) are not."""
    return token.lower() if token.startswith("0x") else token


class TokenCache:
    """Tokens the API has described, by chain and token, so a request can use their decimals."""

    def __init__(self) -> None:
        self._tokens: dict[tuple[int, str], Asset] = {}

    def remember(self, assets: Iterable[Asset]) -> None:
        for asset in assets:
            self._tokens[(asset.chain_id, _token_key(asset.token))] = Asset(
                chain_id=asset.chain_id, token=asset.token, symbol=asset.symbol, decimals=asset.decimals
            )

    def known(self, chain_id: int, token: str) -> Asset | None:
        native = native_asset(chain_id)
        if native is not None and native.token.lower() == token.lower():
            return native
        return self._tokens.get((chain_id, _token_key(token)))


def _first(*values: V | None) -> V | None:
    """The first value that is not None, as TypeScript's `??`: an empty string or a zero counts as a value."""
    return next((value for value in values if value is not None), None)


def _usd(value: Any) -> str | None:
    if value is None or value == "":
        return None
    return number_to_decimal(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else str(value)


def _amount(asset: Asset, atomic: str, dollars: Any = None) -> Amount:
    return Amount(asset=asset, atomic=atomic, formatted=format_units(atomic, asset.decimals), usd=_usd(dollars))


def _with_decimals(asset: Asset, decimals: Any) -> Asset:
    """`asset` with the decimals the wire states. Raises ValueError unless they are an integer from 0 to 255, as the
    TypeScript SDK fails the read: a JSON `12.0` is 12, as in JavaScript."""
    readable = _decimals(decimals)
    if readable is None:
        raise ValueError(f"decimals must be an integer from 0 to 255, got {decimals!r}")
    return Asset(chain_id=asset.chain_id, token=asset.token, symbol=asset.symbol, decimals=readable)


def _readable_amount(asset: Asset | None, atomic: Any) -> Amount | None:
    """An amount of `asset`, or None when there is no asset, its decimals are not an integer from 0 to 255, or `atomic`
    is not an atomic integer. The fields added in 1.1 are formatted through this: they never fail a read."""
    if asset is None or _decimals(asset.decimals) is None or not _is_atomic(atomic):
        return None
    return _amount(asset, atomic)


def _asset(chain_id: Any, token: Any, symbol: Any, decimals: Any) -> Asset | None:
    if chain_id is None or token is None or decimals is None:
        return None
    return Asset(chain_id=chain_id, token=token, symbol=symbol if symbol is not None else token, decimals=decimals)


def _asset_ref(chain_id: Any, token: Any, symbol: Any, decimals: Any) -> AssetRef | None:
    """The asset a response names by its chain and token, with its symbol and decimals when it states them, or None
    without a readable chain (a non-negative integer, as the contract's `ChainId`) and token. Decimals outside the
    contract's `TokenDecimals` (an integer from 0 to 36) read as None. Unlike `_asset`, it needs no decimals: it
    describes no amount."""
    chain, address, places = _integer(chain_id), _text(token), _integer(decimals)
    if chain is None or chain < 0 or address is None:
        return None
    readable = places if places is not None and 0 <= places <= MAX_TOKEN_DECIMALS else None
    return AssetRef(chain_id=chain, token=address, symbol=_text(symbol), decimals=readable)


def _output_asset(order: Wire) -> tuple[AssetRef | None, Asset | None]:
    """The asset an order, a created order or a list row pays out, read once for both of its uses: the reference names
    it (see `_asset_ref`), and the asset is the one its amounts are in, only when the reference states its decimals. An
    output amount is never formatted with decimals the reference does not state (outside the contract's 0 to 36, or
    not an integer): it reads as None."""
    ref = _asset_ref(
        order.get("toChainId"), order.get("toToken"), order.get("toTokenSymbol"), order.get("toTokenDecimals")
    )
    if ref is None or ref.decimals is None:
        return ref, None
    symbol = ref.symbol if ref.symbol is not None else ref.token
    return ref, Asset(chain_id=ref.chain_id, token=ref.token, symbol=symbol, decimals=ref.decimals)


def _status(status: str) -> str:
    """The model's status for a wire status, in a list (lists state no customer state). A newer status reads as
    `processing`."""
    if status.startswith("awaiting_"):
        return "awaiting_deposit"
    return status if status in STATUSES else "processing"


def _is_one_of(values: frozenset[str], value: Any) -> TypeGuard[str]:
    """Whether a wire value is one of `values`. Any other value, of any type, is not: never an error."""
    return isinstance(value, str) and value in values


def _one_of(values: frozenset[str], value: Any) -> str | None:
    """A wire value as one of `values`, or None for a value this SDK version does not know."""
    return value if _is_one_of(values, value) else None


def _notice(value: Any, known: frozenset[str], minimum: Callable[[Any], Amount | None]) -> Notice | None:
    """A notice, from its wire kind: one this version knows, `unknown` for any other (a kind it does not know, a notice
    without a kind, or one that is not an object), or None when there is none. A kind is never guessed."""
    if value is None:
        return None
    kind = value.get("kind") if _is_record(value) else None
    if not _is_one_of(known, kind):
        return Notice(type="unknown", minimum=None)
    return Notice(type=kind, minimum=minimum(value.get("minimumDepositAmount")) if kind == "below_minimum" else None)


def _lifecycle(state: Any, deposit_asset: Asset | None) -> dict[str, Any]:
    """Status, stage, next action, notice and `final`, from the customer state alone, which the API makes
    authoritative: never from the wire `status`. A state this SDK version does not know reads as `processing`, not
    final, with no stage, action or notice."""
    if not _is_record(state):
        raise TypeError("the order states no customer state")

    def minimum(atomic: Any) -> Amount | None:
        return _readable_amount(deposit_asset, atomic)

    def at(status: str, **rest: Any) -> dict[str, Any]:
        return {
            "status": status,
            "stage": None,
            "next_action": None,
            "notice": None,
            "final": status in FINAL,
            "payout_address_position": None,
            **rest,
        }

    kind = state.get("kind")
    if kind == "awaiting_deposit":
        return at(kind, notice=_notice(state.get("notice"), frozenset({"below_expected", "below_minimum"}), minimum))
    if kind == "processing":
        stage = state.get("stage")
        return at(
            "processing",
            stage=stage if _is_one_of(STAGES, stage) else "processing",
            notice=_notice(state.get("notice"), frozenset({"checking"}), minimum),
        )
    if kind == "action_required":
        # An action added by a newer API still says that the customer must act. On an order split between addresses, a
        # new payout address is asked for one of them, named by its position.
        action = state.get("action")
        return at(
            "processing",
            next_action=NEXT_ACTIONS.get(action, "unknown") if isinstance(action, str) else "unknown",
            payout_address_position=_position(state.get("payeePosition")) if action == "payout_address" else None,
        )
    if kind == "paused":
        # A paused order always has a notice: the reason is its kind.
        paused = {"kind": state.get("reason"), "minimumDepositAmount": state.get("minimumDepositAmount")}
        return at(
            "processing",
            stage="paused",
            notice=_notice(paused, frozenset({"below_minimum", "preparing_refund"}), minimum),
        )
    if kind in ("completed", "refunded", "expired", "failed"):
        return at(kind)
    # A state this SDK version does not know. Not final: `max_wait` bounds a watch.
    return at("processing")


def _is_record(value: Any) -> TypeGuard[Wire]:
    """Whether a wire value is a JSON object. Fields added in 1.1 are read through these checks: a malformed one never
    fails a read."""
    return isinstance(value, Mapping)


def _text(value: Any) -> str | None:
    """A wire string, or None when it is missing, empty or not a string."""
    return value if isinstance(value, str) and value != "" else None


def _integer(value: Any) -> int | None:
    """A wire integer (as JSON numbers go: `12.0` is 12), or None. Never a bool."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not (math.isfinite(value) and value.is_integer()):
        return None
    return int(value) if abs(value) <= MAX_SAFE_INTEGER else None


def _decimals(value: Any) -> int | None:
    """Wire decimals an amount can be formatted with (an integer from 0 to 255), or None."""
    decimals = _integer(value)
    return decimals if decimals is not None and 0 <= decimals <= 255 else None


def _is_atomic(value: Any) -> TypeGuard[str]:
    """Whether a wire value is an amount in atomic units: an integer string."""
    return isinstance(value, str) and re.fullmatch(r"[0-9]+", value) is not None


def _is_finite(value: Any) -> TypeGuard[float]:
    """Whether a wire value is a finite number. Never a bool."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _refund_recovery(value: Any) -> RefundRecovery | None:
    """The refund the order needs or is making. A recovery whose type or phase this SDK version does not know, or
    without a readable asset, reads as None; a malformed amount, decimals or destination reads as None on its own."""
    if not _is_record(value):
        return None
    wire_asset = value.get("asset")
    kind, phase = value.get("kind"), value.get("phase")
    if not _is_record(wire_asset) or not _is_one_of(RECOVERY_TYPES, kind) or not _is_one_of(RECOVERY_PHASES, phase):
        return None
    chain_id = _integer(value.get("chainId"))
    symbol = wire_asset.get("symbol")
    if chain_id is None or not isinstance(symbol, str):
        return None
    # Only a native asset may omit its token: it is the chain's native coin. Without the token or readable decimals
    # (an integer from 0 to 255), or with an amount that is not an atomic integer, the amount is not described.
    token = _text(wire_asset.get("token"))
    if token is None and wire_asset.get("type") == "native" and "token" in wire_asset and wire_asset["token"] is None:
        native = native_asset(chain_id)
        token = native.token if native is not None else None
    decimals = _decimals(wire_asset.get("decimals"))
    asset = (
        Asset(chain_id=chain_id, token=token, symbol=symbol, decimals=decimals)
        if token is not None and decimals is not None
        else None
    )
    return RefundRecovery(
        type=kind,
        phase=phase,
        chain_id=chain_id,
        symbol=symbol,
        amount=_readable_amount(asset, value.get("amountAtomic")),
        requested_at=_text(value.get("requestedAt")),
        suggested_address=_text(value.get("suggestedAddress")),
        destination=_refund_destination(value.get("destination")),
    )


def _refund_destination(value: Any) -> RefundDestination | None:
    """Where a refund goes, or None when the API does not state it in a form this SDK version can read."""
    if not _is_record(value):
        return None
    address, source = _text(value.get("address")), value.get("source")
    return (
        RefundDestination(address=address, source=source)
        if address is not None and _is_one_of(REFUND_SOURCES, source)
        else None
    )


def _rewards(value: Any) -> Rewards | None:
    """The points an order earns, as decimal strings. Rewards with a status this SDK version does not know, or with a
    count that is not a finite number, read as None. An absent compensation is "0"."""
    if not _is_record(value) or not _is_one_of(REWARD_STATUSES, value.get("status")):
        return None
    counts: list[Any] = [value.get("wagyuEarned"), value.get("wagyuBonusEarned"), value.get("wagyuTotalEarned")]
    compensation: Any = value.get("wagyuCompensation", 0)
    if not all(_is_finite(count) for count in (*counts, compensation)):
        return None
    base, bonus, total = counts
    return Rewards(
        status=value["status"],
        points=RewardPoints(
            base=number_to_decimal(base),
            bonus=number_to_decimal(bonus),
            compensation=number_to_decimal(compensation),
            total=number_to_decimal(total),
        ),
    )


def _transaction(kind: str, chain_id: int | None, hash_: Any, amount: Amount | None = None) -> list[Transaction]:
    readable = _text(hash_)
    if readable is None:
        return []
    url = transaction_url(chain_id, readable) if chain_id is not None else None
    return [Transaction(type=kind, chain_id=chain_id, hash=readable, explorer_url=url, amount=amount)]


def _position(value: Any) -> int | None:
    """A wire position (an index in a list): a non-negative integer, or None."""
    position = _integer(value)
    return position if position is not None and position >= 0 else None


def _transaction_or_none(
    kind: str, chain_id: int | None, hash_: Any, amount: Amount | None = None
) -> Transaction | None:
    """A transaction, or None without a readable hash."""
    found = _transaction(kind, chain_id, hash_, amount)
    return found[0] if found else None


def _payees(
    wire: Any,
    address: str | None,
    chain_id: int | None,
    asset: Asset | None,
    received: Amount | None,
    payout: Transaction | None,
) -> list[Payee]:
    """The addresses an order pays. An order split between addresses states each one (`payees`, more than one; or one,
    at a payee's own read), with its share, what it was paid and the transaction that paid it; any other order pays its
    one recipient at the whole, as its payout states. An entry without an address fails the read: positions would
    shift, and a new address is asked for by position. A share, amount or hash that cannot be read is None on its
    own."""
    if isinstance(wire, list) and wire:
        payees = []
        for position, entry in enumerate(wire):
            stated = entry if _is_record(entry) else {}
            payee = _text(stated.get("address"))
            if payee is None:
                raise TypeError(f"payee {position} states no address")
            share = _integer(stated.get("shareBps"))
            delivered = _readable_amount(asset, stated.get("deliveredAtomic"))
            payees.append(
                Payee(
                    chain_id=chain_id,
                    address=payee,
                    share_bps=share if share is not None and 1 <= share <= WHOLE_BPS else None,
                    received=delivered,
                    payout=_transaction_or_none("payout", chain_id, stated.get("txHash"), delivered),
                )
            )
        return payees
    if address is None:
        return []
    return [Payee(chain_id=chain_id, address=address, share_bps=WHOLE_BPS, received=received, payout=payout)]


def _payout_transactions(payees: list[Payee], own: Transaction | None) -> list[Transaction]:
    """The payout transactions of an order, each hash once: the order's own payout first, then each payee's that is
    not it, in payee order. A transaction that paid one payee alone carries that payee's amount; one that paid several
    (a split paid at once) carries the order's received amount when it is the order's own payout, no amount
    otherwise."""
    by_hash: dict[str, list[Payee]] = {}
    for payee in payees:
        if payee.payout is not None:
            by_hash.setdefault(payee.payout.hash, []).append(payee)
    hashes = list(dict.fromkeys([*([own.hash] if own is not None else []), *by_hash]))
    transactions: list[Transaction] = []
    for hash_ in hashes:
        paid = by_hash.get(hash_, [])
        first = paid[0].payout if paid else None
        if len(paid) == 1 and first is not None:
            transactions.append(first)
        elif own is not None and hash_ == own.hash:
            transactions.append(own)
        elif first is not None:
            transactions.append(first.model_copy(update={"amount": None}))
    return transactions


def _order_delivery(value: Any) -> OrderDelivery | None:
    """The delivery window an order was created with, or None without a window that is a positive integer. Its start
    is None unless it is an integer from 0 to below the window's end."""
    if not _is_record(value):
        return None
    window = _integer(value.get("windowSeconds"))
    if window is None or window <= 0:
        return None
    start = _integer(value.get("startSeconds"))
    return OrderDelivery(
        window_seconds=window,
        start_seconds=start if start is not None and 0 <= start < window else None,
        send_by=_text(value.get("sendBy")),
    )


def _auto_delete(value: Any) -> bool | None:
    """Whether an order was created with `autoDelete`, or None when the read does not state it as a boolean."""
    return value if isinstance(value, bool) else None


def _fee_total(fees: list[Fee]) -> str | None:
    dollars = [fee.usd for fee in fees]
    if not dollars or any(value is None for value in dollars):
        return None
    return add_decimals([value for value in dollars if value is not None])


def _address_forms(value: Any) -> list[AddressForm]:
    """The deposit address's forms. A form without a readable kind and address is left out."""
    forms = value if isinstance(value, list) else []
    readable = [(_text(form.get("kind")), _text(form.get("address"))) for form in forms if _is_record(form)]
    return [AddressForm(kind=kind, address=address) for kind, address in readable if kind and address]


def _deposit(order: Wire, address: Any, amount: Amount | None, arrived: Amount | None = None) -> Deposit:
    """Where and what to send. Confirmations are stated only when both counts are integers."""
    received, required = _integer(order.get("confirmations")), _integer(order.get("requiredConfirmations"))
    return Deposit(
        address=_text(address),
        address_forms=_address_forms(order.get("depositAddressForms")),
        amount=amount,
        expires_at=_text(order.get("expiresAt")),
        observed=order.get("depositObserved") is True,
        arrived=arrived,
        confirmations=(
            Confirmations(received=received, required=required)
            if received is not None and required is not None
            else None
        ),
    )


def _leg(route: Wire) -> RouteLeg:
    return RouteLeg(
        provider=route["provider"],
        tool=route["tool"],
        from_chain_id=_integer(route.get("fromChainId")),
        to_chain_id=_integer(route.get("toChainId")),
        hash=_text(route.get("txHash")),
        status=_one_of(ROUTE_STATUSES, route.get("status")),
        message=_text(route.get("statusMessage")),
        tracker_url=_text(route.get("trackerUrl")),
    )


def _twap(value: Wire | None) -> Twap | None:
    if not value:
        return None
    return Twap(
        status=_one_of(TWAP_STATUSES, value.get("status")),
        side=_one_of(SIDES, value.get("side")),
        filled_percent=value["filledPercent"],
        slices_completed=value["chunksCompleted"],
        slices_total=value["chunksTotal"],
        started_at=value["startedAt"],
        expected_complete_at=value.get("expectedCompleteAt"),
        completed_at=value.get("completedAt"),
    )


def to_fill(fill: Wire) -> Fill:
    """One trade, with its numbers as decimal strings."""
    time = datetime.fromtimestamp(fill["time"] / 1000, tz=timezone.utc)
    side = fill.get("side")
    return Fill(
        id=fill.get("tradeId"),
        hash=fill.get("txHash"),
        time=time.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        side=FILL_SIDES.get(side) if isinstance(side, str) else None,
        price=number_to_decimal(fill["price"]),
        size=number_to_decimal(fill["size"]),
        value=number_to_decimal(fill["value"]),
        fee=number_to_decimal(fill["fee"]),
        fee_symbol=fill["feeToken"],
    )


def to_fill_page(page: Wire) -> Page[Fill]:
    """A page of an order's trades."""
    return Page[Fill](data=[to_fill(fill) for fill in page["fills"]], next_cursor=page.get("nextCursor"))


def _common(order: Wire, deposit_asset: Asset | None) -> dict[str, Any]:
    life = _lifecycle(order.get("customerState"), deposit_asset)
    return {
        "id": order["orderId"],
        **life,
        # The API's message is stated only for a failed order: on other states it may be stale.
        "failure_reason": _text(order.get("errorMessage")) if life["status"] == "failed" else None,
        "refund_address": _text(order.get("refundAddress")),
        "refund_recovery": _refund_recovery(order.get("refundRecovery")),
        "rewards": _rewards(order.get("rewards")),
        "created_at": order.get("createdAt"),
        "updated_at": order.get("updatedAt"),
    }


def _delivered_asset(value: Any) -> Asset | None:
    """The asset a swap paid out in, when it differs from the quoted one: None when its chain, token or decimals are
    unclear."""
    if not _is_record(value):
        return None
    return _asset(
        _integer(value.get("chainId")),
        _text(value.get("token")),
        _text(value.get("symbol")),
        _decimals(value.get("decimals")),
    )


def _swap(order: Wire) -> SwapOrder:
    deposit_asset = _asset(
        order.get("depositChainId"),
        order.get("depositToken"),
        order.get("depositTokenSymbol"),
        order.get("depositTokenDecimals"),
    )
    # Without a stated asset, the deposit asset or the chain's native asset; when neither is known, no amount.
    from_asset = _first(
        _asset(
            order.get("fromChainId"),
            order.get("fromToken"),
            order.get("fromTokenSymbol"),
            order.get("fromTokenDecimals"),
        ),
        deposit_asset,
        native_asset(order.get("fromChainId")),
    )
    to_ref, to_asset = _output_asset(order)
    delivered = order.get("deliveredToken")
    # A delivered token that does not state its chain, token and decimals describes no amount: never the quoted asset's.
    delivered_asset = to_asset if delivered is None else _delivered_asset(delivered)
    received = (
        _amount(delivered_asset, order["actualOutput"])
        if order.get("actualOutput") and delivered_asset is not None
        else None
    )
    fees = (
        []
        if order.get("integratorFeeUsd") is None
        else [Fee(type="integrator", amount=None, usd=_usd(order["integratorFeeUsd"]))]
    )
    fills = order.get("hlFills")
    execution = (
        Execution(
            venue="hyperliquid",
            status=_one_of(EXECUTION_STATUSES, order.get("hlFillsStatus")),
            fills=[to_fill(fill) for fill in fills or []],
            next_cursor=order.get("hlFillsNextCursor"),
            twap=_twap(order.get("twap")),
        )
        if fills is not None or order.get("hlFillsStatus") is not None or order.get("twap") is not None
        else None
    )
    routing = order.get("routing")
    legs = (
        [_leg(route) for route in routing["routes"]]
        if routing and routing.get("routes")
        else [_leg(order["route"])]
        if order.get("route")
        else []
    )
    refund = order.get("refund") or {}
    deposit_hash = _first(order.get("depositTxHash"), order.get("observedDepositTxHash"))
    quoted = _amount(to_asset, order["expectedOutput"]) if to_asset and order.get("expectedOutput") else None
    to_chain_id = order.get("toChainId")
    payee = _text(order.get("toAddress"))
    own_payout = _transaction_or_none("payout", to_chain_id, order.get("receivingTxHash"), received)
    payees = _payees(order.get("payees"), payee, to_chain_id, delivered_asset, received, own_payout)
    # A payee's own read of a split order states no amount asked or sent: those would give away the order's total.
    deposit_amount = (
        _amount(deposit_asset, order["depositAmount"], order.get("amountUsd"))
        if deposit_asset and isinstance(order.get("depositAmount"), str)
        else None
    )
    from_amount = (
        _amount(from_asset, order["fromAmount"], order.get("amountUsd"))
        if from_asset and isinstance(order.get("fromAmount"), str)
        else None
    )
    return SwapOrder(
        **_common(order, deposit_asset),
        recipient=Recipient(chain_id=to_chain_id, address=payee) if payee is not None else None,
        payees=payees,
        delivery=_order_delivery(order.get("delivery")),
        auto_delete=_auto_delete(order.get("autoDelete")),
        deposit=_deposit(
            order,
            order.get("depositAddress"),
            deposit_amount,
            _readable_amount(deposit_asset, order.get("observedDepositAmount")),
        ),
        transactions=[
            *_transaction("deposit", order.get("depositChainId"), deposit_hash),
            *_payout_transactions(payees, own_payout),
            *_transaction("refund", refund.get("chainId"), refund.get("txHash")),
        ],
        fees=fees,
        fee_total_usd=_fee_total(fees),
        swap=SwapDetails(
            from_=from_amount,
            # Once a deposit of another amount than asked arrives, the API revises the estimate to what arrived.
            to=_first(_readable_amount(to_asset, order.get("fundedExpectedOutput")), quoted),
            to_asset=to_ref,
            quoted_to=quoted,
            received=received,
            route=legs,
            execution=execution,
        ),
    )


def _bridge(order: Wire) -> BridgeOrder:
    direction = _bridge_direction(order.get("direction"))
    withdraw = direction == "withdraw"
    settlement = order.get("bridgeSettlement") or {}
    wire_in, wire_out, wire_fee = settlement.get("input"), settlement.get("output"), settlement.get("fee")
    wrapped_side = (wire_in if withdraw else wire_out) or {}
    # A bridge asset this SDK version does not know has no amounts: its decimals are never guessed.
    sent, paid = _bridge_sides(order["asset"], direction, _text(wrapped_side.get("asset")))
    if sent is None:
        from_ = None
    elif wire_in:
        from_ = _amount(_with_decimals(sent, wire_in["decimals"]), wire_in["amountAtomic"])
    elif order.get("amount") is not None:
        from_ = _amount(sent, decimal_to_atomic(order["amount"], sent.decimals))
    else:
        from_ = None
    to = (
        _amount(_with_decimals(paid, wire_out["decimals"]), wire_out["amountAtomic"])
        if paid is not None and wire_out
        else None
    )
    fees = []
    if wire_fee:
        fee_asset = sent if sent is not None and wire_fee["asset"] == sent.symbol else paid
        fee_amount = (
            _amount(
                _with_decimals(fee_asset, wire_fee["decimals"]), wire_fee["amountAtomic"], wire_fee.get("amountUsd")
            )
            if fee_asset is not None
            else None
        )
        fees.append(Fee(type="wagyu", amount=fee_amount, usd=_usd(wire_fee.get("amountUsd"))))
    address = order.get("xmr1DepositAddress") if withdraw else order.get("depositAddress")
    payee = _text(order.get("toAddress")) or _text(order.get("destination"))
    paid_chain = paid.chain_id if paid else None
    own_payout = _transaction_or_none(
        "payout", paid_chain, _first(order.get("txOut"), order.get("receivingTxHash")), to
    )
    payees = _payees(order.get("payees"), payee, paid_chain, paid, to, own_payout)
    return BridgeOrder(
        **_common(order, sent),
        recipient=Recipient(chain_id=paid_chain, address=payee) if payee else None,
        payees=payees,
        delivery=None,
        auto_delete=None,
        deposit=_deposit(order, address, None),
        transactions=[
            *_transaction(
                "deposit", sent.chain_id if sent else None, _first(order.get("txIn"), order.get("depositTxHash")), from_
            ),
            *_payout_transactions(payees, own_payout),
        ],
        fees=fees,
        fee_total_usd=_fee_total(fees),
        bridge=BridgeDetails(asset=_bridge_key(order["asset"]), direction=direction, from_=from_, to=to),
    )


def _coinflip(order: Wire) -> CoinflipOrder:
    chain_id = _first(order.get("depositChainId"), order.get("chainId"))
    address = _text(_first(order.get("toAddress"), order.get("destination")))
    own_payout = _transaction_or_none("payout", chain_id, order.get("receivingTxHash"))
    payees = _payees(order.get("payees"), address, chain_id, None, None, own_payout)
    return CoinflipOrder(
        **_common(order, None),
        recipient=Recipient(chain_id=chain_id, address=address) if address is not None else None,
        payees=payees,
        delivery=None,
        auto_delete=None,
        deposit=_deposit(order, order.get("depositAddress"), None),
        transactions=[
            *_transaction("deposit", chain_id, order.get("depositTxHash")),
            *_payout_transactions(payees, own_payout),
        ],
        fees=[],
        fee_total_usd=None,
        coinflip=CoinflipDetails(asset=order["asset"], max_payout_usd=_usd(order.get("maxPayoutUsd"))),
    )


def to_order(order: Wire) -> SwapOrder | BridgeOrder | CoinflipOrder:
    """An order of any product. A product this SDK version does not know fails the read."""
    product = order.get("product")
    if product == "swap":
        return _swap(order)
    if product == "bridge":
        return _bridge(order)
    if product == "coinflip":
        return _coinflip(order)
    raise TypeError(f"unknown order type {product!r}")


_EMPTY: dict[str, Any] = {
    "failure_reason": None,
    "refund_recovery": None,
    "rewards": None,
    "transactions": [],
    "fees": [],
    "fee_total_usd": None,
    "created_at": None,
    "updated_at": None,
}


def to_created_swap(
    order: Wire, refund_address: str | None = None, delivery_window: int | None = None, auto_delete: bool = False
) -> CreatedSwapOrder:
    """A new swap order, as returned by its creation. The response does not echo the delivery window:
    `delivery_window` is the one the create asked for, which the API accepted (it refuses a create with a window it
    does not offer); where the window starts is not stated. Nor does it echo `autoDelete`: `auto_delete` is what the
    create asked for (the API's default is False)."""
    # A create that answers another product made an order this method cannot describe: never type it as a swap.
    product = order.get("product")
    if product != "swap":
        raise TypeError(f"the create answered a {json.dumps(product)} order, not a swap")
    deposit_asset = Asset(
        chain_id=order["depositChainId"],
        token=order["depositToken"],
        symbol=order["depositTokenSymbol"],
        decimals=order["depositTokenDecimals"],
    )
    # The output asset describes amounts only with readable decimals; without them, `swap.to_asset` still names it. A
    # created order is about to be paid: an expected output it cannot format fails the read rather than reading as none.
    to_ref, to_asset = _output_asset(order)
    deposit_amount = _amount(deposit_asset, order["depositAmount"], order.get("amountUsd"))
    if order.get("expectedOutput") and to_asset is None:
        raise TypeError("the created swap states an expected output without readable decimals for its asset")
    quoted = _amount(to_asset, order["expectedOutput"]) if to_asset and order.get("expectedOutput") else None
    return CreatedSwapOrder(
        id=order["orderId"],
        session_id=order["sessionId"],
        **_lifecycle(order.get("customerState"), deposit_asset),
        recipient=Recipient(chain_id=order["toChainId"], address=order["toAddress"]),
        payees=_payees(order.get("payees"), order["toAddress"], order["toChainId"], to_asset, None, None),
        delivery=None
        if delivery_window is None
        else OrderDelivery(window_seconds=delivery_window, start_seconds=None, send_by=None),
        auto_delete=auto_delete,
        refund_address=refund_address,
        deposit=_deposit(order, order.get("depositAddress"), deposit_amount),
        **_EMPTY,
        swap=SwapDetails(
            from_=deposit_amount,
            to=quoted,
            to_asset=to_ref,
            quoted_to=quoted,
            received=None,
            route=[],
            execution=None,
        ),
    )


def to_created_bridge(order: Wire, refund_address: str | None = None) -> CreatedBridgeOrder:
    """A new bridge order, as returned by its creation."""
    # A create that answers another product (or none) made an order this method cannot describe: never type it as a
    # bridge order, whose deposit address the caller would pay.
    product = order.get("product")
    if product != "bridge":
        raise TypeError(f"the create answered a {json.dumps(product)} order, not a bridge order")
    direction = _bridge_direction(order.get("direction"))
    sent, paid = _bridge_sides(order["asset"], direction)
    withdraw = direction == "withdraw"
    return CreatedBridgeOrder(
        id=order["orderId"],
        session_id=order["sessionId"],
        **_lifecycle(order.get("customerState"), sent),
        recipient=Recipient(chain_id=paid.chain_id if paid else None, address=order["destination"]),
        payees=_payees(None, order["destination"], paid.chain_id if paid else None, paid, None, None),
        delivery=None,
        auto_delete=None,
        refund_address=refund_address,
        deposit=_deposit(order, order.get("xmr1DepositAddress") if withdraw else order.get("depositAddress"), None),
        **_EMPTY,
        bridge=BridgeDetails(asset=_bridge_key(order["asset"]), direction=direction, from_=None, to=None),
    )


def to_created_ref(body: Any) -> tuple[str, str] | None:
    """The id and owner session of a created order, from a create response the model cannot read, or None when the
    response does not state both as strings."""
    fields = body if _is_record(body) else {}
    order_id, session = _text(fields.get("orderId")), _text(fields.get("sessionId"))
    return (order_id, session) if order_id is not None and session is not None else None


def _summary_sides(order: Wire) -> tuple[Asset | None, int | None, int | None]:
    """The asset and chain a listed order is paid into, and the chain it pays out on, as an order read states them. A
    bridge direction this SDK version does not know states no chain."""
    product = order.get("product")
    if product == "swap":
        deposit_asset = _asset(
            order.get("depositChainId"),
            order.get("depositToken"),
            order.get("depositTokenSymbol"),
            order.get("depositTokenDecimals"),
        )
        return deposit_asset, order.get("depositChainId"), order.get("toChainId")
    if product == "bridge":
        sent, paid = (
            _bridge_sides(order["asset"], order["direction"])
            if order.get("asset") is not None and _is_one_of(DIRECTIONS, order.get("direction"))
            else (None, None)
        )
        return sent, (sent.chain_id if sent else None), (paid.chain_id if paid else None)
    chain_id = _first(order.get("depositChainId"), order.get("chainId"))
    return None, chain_id, chain_id


def to_summary(order: Wire) -> OrderSummary | None:
    """An order in a session's list, or None for an order of a product this SDK version does not know: the list leaves
    it out. A row with a customer state reads its lifecycle from it, as an order read does; a row without one (or with
    one that is not an object) reads its status from the wire status, with no stage, action or notice."""
    product = order.get("product")
    if not _is_one_of(PRODUCTS, product):
        return None
    deposit_asset, deposit_chain, payout_chain = _summary_sides(order)
    state = order.get("customerState")
    status = _status(order["status"])
    life = (
        _lifecycle(state, deposit_asset)
        if _is_record(state)
        else {
            "status": status,
            "stage": None,
            "next_action": None,
            "notice": None,
            "final": status in FINAL,
            "payout_address_position": None,
        }
    )
    observed = order.get("depositObserved")
    from_asset = _asset(
        order.get("fromChainId"), order.get("fromToken"), order.get("fromTokenSymbol"), order.get("fromTokenDecimals")
    )
    to_ref, to_asset = _output_asset(order)
    payee = _text(order.get("toAddress"))
    recipient_chain = _first(order.get("toChainId"), order.get("chainId"))
    own_payout = _transaction_or_none("payout", payout_chain, order.get("receivingTxHash"))
    # A list states no payout amount: a payee's delivered amount is read in the quoted output asset.
    payees = _payees(order.get("payees"), payee, recipient_chain, to_asset, None, own_payout)
    return OrderSummary(
        id=order["orderId"],
        type=product,
        **life,
        deposit_observed=observed if isinstance(observed, bool) else None,
        recipient=Recipient(chain_id=recipient_chain, address=payee) if payee is not None else None,
        payees=payees,
        from_=_amount(from_asset, order["fromAmount"], order.get("amountUsd"))
        if from_asset and order.get("fromAmount")
        else None,
        # The quote's output: lists don't state the revision an order read makes once another amount arrives.
        to=_amount(to_asset, order["expectedOutput"]) if to_asset and order.get("expectedOutput") else None,
        to_asset=to_ref,
        transactions=[
            *_transaction("deposit", deposit_chain, order.get("depositTxHash")),
            *_payout_transactions(payees, own_payout),
        ],
        expires_at=_text(order.get("expiresAt")),
        created_at=order.get("createdAt"),
        updated_at=order.get("updatedAt"),
    )


def to_order_page(page: Wire, offset: int, limit: int | None) -> Page[OrderSummary]:
    """A page of a session's orders, read from `offset` with the page size asked (`limit`, or the contract's default).
    A page as long as that size may have a next one; a shorter page is the last. Orders of a product this SDK version
    does not know are left out, but still counted to find the next page."""
    orders = page["orders"]
    data = [summary for summary in (to_summary(order) for order in orders) if summary is not None]
    more = len(orders) > 0 and len(orders) >= (DEFAULT_ORDER_LIST_LIMIT if limit is None else limit)
    return Page[OrderSummary](data=data, next_cursor=str(offset + len(orders)) if more else None)


# What a quote of a route that pays one address states about payees: the API leaves the field out there.
ONE_PAYEE = QuotePayees(max_count=1, expected=None)


def _quote_payees(value: Any, to: Asset) -> QuotePayees:
    """How many addresses a quoted route can pay, and its output split by the shares asked. Left out, or a count that
    is not a positive integer, reads as a route that pays one address: a split is never offered on a guess. The split
    amounts read as None unless every one is an atomic amount of the output asset."""
    if not _is_record(value):
        return ONE_PAYEE
    max_count = _integer(value.get("maxCount"))
    if max_count is None or max_count < 1:
        return ONE_PAYEE
    expected = value.get("expected")
    amounts = [_readable_amount(to, atomic) for atomic in expected] if isinstance(expected, list) else []
    readable = [amount for amount in amounts if amount is not None]
    return QuotePayees(max_count=max_count, expected=readable if amounts and len(readable) == len(amounts) else None)


def _quote_delivery(value: Any) -> QuoteDelivery | None:
    """The delivery windows a quoted route offers, shortest first, or None when it offers none a create could
    choose."""
    if not _is_record(value):
        return None
    readable = _delivery_windows(value.get("windowsSeconds"))
    return QuoteDelivery(windows_seconds=readable) if readable else None


def _delivery_windows(value: Any) -> list[int]:
    """Delivery windows in seconds, shortest first: the positive integers of a list, none when it is not one."""
    if not isinstance(value, list):
        return []
    return sorted(window for window in (_integer(each) for each in value) if window is not None and window > 0)


def to_swap_quote(quote: Wire, from_: Asset, to: Asset, from_amount: str | None) -> Quote:
    """A swap quote, with the assets from the request."""
    monero = native_asset(CHAINS.monero.id)
    breakdown = quote.get("feeBreakdown") or {}

    def in_monero(kind: str, value: Any, dollars: Any) -> list[Fee]:
        atomic = None if value is None else decimal_to_atomic(value, 12)
        # Fee lines of zero are left out.
        if (atomic is None or atomic == "0") and (not dollars or compare_decimals(str(dollars), "0") == 0):
            return []
        amount = _amount(monero, atomic, dollars) if atomic is not None and monero is not None else None
        return [Fee(type=kind, amount=amount, usd=_usd(dollars))]

    fees = (
        [
            *in_monero("wagyu", breakdown.get("platformFeeXmr"), breakdown.get("platformFeeUsd")),
            *in_monero("wagyu", breakdown.get("bridgeFlatFeeXmr"), breakdown.get("bridgeFlatFeeUsd")),
            *in_monero("venue", breakdown.get("hlTakerFeeXmr"), breakdown.get("hlTakerFeeUsd")),
            *in_monero("venue", breakdown.get("hlSizeRoundingXmr"), breakdown.get("hlSizeRoundingUsd")),
        ]
        if quote.get("feeBreakdown") is not None
        else []
    )
    if quote.get("integratorFee"):
        fees.append(Fee(type="integrator", amount=None, usd=_usd(quote["integratorFee"]["feeAmountUsd"])))
    from_atomic = _first(quote.get("fromAmount"), from_amount)
    if from_atomic is None:
        raise ValueError("the quote states no amount to send")
    minimum_usd = _usd(quote.get("minDepositUsd"))
    from_usd = _usd(quote.get("fromAmountUsd"))
    below = minimum_usd is not None and from_usd is not None and compare_decimals(from_usd, minimum_usd) < 0
    to_amount = quote.get("toAmount")
    fraction = quote.get("feeFraction")
    return Quote(
        from_=_amount(from_, from_atomic, from_usd),
        to=_amount(to, to_amount, quote.get("toAmountUsd")) if to_amount and to_amount != "0" else None,
        fees=fees,
        # The sum of the lines above, including venue fees (the API's own total leaves them out).
        fee_total_usd=_fee_total(fees),
        # A fee fraction of 0 without a breakdown means the fee is priced into the rate: no rate is stated.
        fee_bps=None
        if fraction is None or (fraction == 0 and quote.get("feeBreakdown") is None)
        else fraction_to_bps(fraction),
        minimum=None,
        minimum_usd=minimum_usd,
        below_minimum=below,
        available=True,
        payees=_quote_payees(quote.get("payees"), to),
        delivery=_quote_delivery(quote.get("delivery")),
        fee_parts=None,
    )


def to_bridge_quote(quote: Wire) -> Quote:
    """A bridge quote. An asset or direction this SDK version does not know fails the read."""
    sent, paid = _bridge_sides(quote["asset"], _bridge_direction(quote.get("direction")))
    if sent is None or paid is None:
        raise TypeError(f'unknown bridge asset "{quote["asset"]}"')
    fees = [Fee(type="wagyu", amount=_amount(sent, quote["feeAtomic"]), usd=None)] if quote.get("feeAtomic") else []
    available = quote.get("available")
    return Quote(
        from_=_amount(sent, quote["grossAtomic"]),
        to=_amount(paid, quote["netAtomic"]) if quote.get("netAtomic") else None,
        fees=fees,
        fee_total_usd=None,
        fee_bps=None if quote.get("feePercent") is None else percent_to_bps(quote["feePercent"]),
        minimum=_amount(sent, quote["minimumAtomic"]),
        minimum_usd=None,
        below_minimum=quote["belowMinimum"],
        available=True if available is None else available,
        payees=ONE_PAYEE,
        delivery=None,
        fee_parts=QuoteFeeParts(
            flat=_readable_amount(sent, quote.get("flatFeeAtomic")),
            percent=_readable_amount(sent, quote.get("percentFeeAtomic")),
        ),
    )


def to_swap_terms(terms: Wire) -> SwapTerms:
    """The swap rules."""
    return SwapTerms(
        deposit_window_minutes=terms["depositWindowMinutes"],
        chains=[
            SwapTermsChain(
                chain_id=chain["chainId"],
                deposit_enabled=chain["depositEnabled"],
                minimum_usd=number_to_decimal(chain["minDepositUsd"]),
                confirmations=ChainConfirmations(min=chain["confirmations"]["min"], max=chain["confirmations"]["max"]),
            )
            for chain in terms["chains"]
        ],
        max_integrator_fee_bps=percent_to_bps(terms["integratorFee"]["maxPercent"]),
        payout_options=_payout_options(terms.get("payoutOptions")),
    )


def _payout_options(value: Any) -> list[SwapPayoutOption] | None:
    """The pairs whose payout may be split or delayed, or None when the terms leave them out. An entry whose chains
    cannot be read is dropped; a count that is not a positive integer reads as one address, as in a quote
    (`_quote_payees`)."""
    if not isinstance(value, list):
        return None
    options: list[SwapPayoutOption] = []
    for option in value:
        if not _is_record(option):
            continue
        from_chain_id = _integer(option.get("fromChainId"))
        to_chain_id = _integer(option.get("toChainId"))
        if from_chain_id is None or to_chain_id is None:
            continue
        payees = option.get("payees")
        max_count = _integer(payees.get("maxCount")) if _is_record(payees) else None
        options.append(
            SwapPayoutOption(
                from_chain_id=from_chain_id,
                to_chain_id=to_chain_id,
                payees=SwapPayoutPayees(max_count=max_count if max_count is not None and max_count >= 1 else 1),
                delivery=_payout_delivery(option.get("delivery")),
                to_tokens=_payout_tokens(option.get("toTokens")),
            )
        )
    return options


def _payout_delivery(value: Any) -> SwapPayoutDelivery | None:
    """The delivery windows of a pair, or None when neither one address nor a split may choose one. Split windows left
    out read as None (a split chooses from `windowsSeconds`); stated but not a list, as none."""
    if not _is_record(value):
        return None
    windows = _delivery_windows(value.get("windowsSeconds"))
    split = value.get("splitWindowsSeconds")
    split_windows = None if split is None else _delivery_windows(split)
    if not windows and not split_windows:
        return None
    return SwapPayoutDelivery(windows_seconds=windows, split_windows_seconds=split_windows)


def _payout_tokens(value: Any) -> SwapPayoutTokens | None:
    """The output tokens a pair's split may pay, or None when the terms leave them out (any token splits). Stated but
    unreadable, a field reads as splitting nothing: a split is never offered on a guess. Listed tokens are
    lower-cased."""
    if value is None:
        return None
    fields = value if _is_record(value) else {}
    listed = fields.get("listed")
    return SwapPayoutTokens(
        native=fields.get("native") is True,
        standard_erc20=fields.get("standardErc20") is True,
        listed=[token.lower() for token in listed if isinstance(token, str) and token]
        if isinstance(listed, list)
        else [],
    )


def _per_asset(value: Any) -> FrozenMap:
    """A per-asset table of the bridge terms, keyed by lower-case asset key, each value a decimal string. A value that
    is neither a non-negative finite number nor a decimal string is left out; so is a key that repeats another in
    another case (the first one stands)."""
    table: dict[str, str] = {}
    for key, amount in (value if _is_record(value) else {}).items():
        if not isinstance(key, str):
            continue
        lower = key.strip().lower()
        if _is_finite(amount) and amount >= 0:
            decimal: str | None = number_to_decimal(amount)
        elif isinstance(amount, str) and re.fullmatch(r"[0-9]+(\.[0-9]+)?", amount):
            decimal = amount
        else:
            decimal = None
        if decimal is not None and lower not in table:
            table[lower] = decimal
    return FrozenMap(table)


def to_bridge_terms(terms: Wire) -> BridgeTerms:
    """The bridge's terms: the fee rates, the per-asset tables, and each asset row whose key this SDK version knows, in
    the API's order, open or closed. A row whose key is not a string is left out; a flag that is not `true` reads as
    closed. A key the API lists twice is listed twice, each row as stated: never one picked over the other."""
    minimums = _per_asset(terms.get("minimums"))
    flat = _per_asset(terms["fees"].get("withdrawalFlat"))
    deposit_fee_bps = fraction_to_bps(terms["fees"]["depositFeeRate"])
    withdrawal_fee_bps = fraction_to_bps(terms["fees"]["withdrawalFeeRate"])

    def decimal_amount(asset: Asset, value: str | None) -> Amount | None:
        return None if value is None else _amount(asset, decimal_to_atomic(value, asset.decimals))

    rows = terms.get("assets")
    if rows is not None and not isinstance(rows, list):
        raise TypeError(f"the bridge terms state assets that are not a list: {json.dumps(rows)}")
    out = []
    for entry in rows or []:
        wire_key = entry.get("key") if _is_record(entry) else None
        if not isinstance(wire_key, str):
            continue
        # Keys match in any case: `XMR` is `xmr`.
        key = wire_key.strip().lower()
        assets = bridge_assets(key)
        if assets is None:
            continue
        native, wrapped = assets
        out.append(
            BridgeAsset(
                key=key,
                native=native,
                wrapped=wrapped,
                deposit=BridgeDepositRules(
                    enabled=entry.get("deposit") is True,
                    fee_bps=deposit_fee_bps,
                    minimum=decimal_amount(native, minimums.get(key)),
                ),
                withdrawal=BridgeWithdrawalRules(
                    enabled=entry.get("withdraw") is True,
                    fee_bps=withdrawal_fee_bps,
                    flat_fee=decimal_amount(native, flat.get(key)),
                    minimum=decimal_amount(wrapped, minimums.get(key)),
                ),
            )
        )
    return BridgeTerms(
        deposit_fee_bps=deposit_fee_bps,
        withdrawal_fee_bps=withdrawal_fee_bps,
        withdrawal_flat_fees=flat,
        minimums=minimums,
        assets=out,
    )


def to_bridge_assets(terms: Wire) -> list[BridgeAsset]:
    """The bridge's assets and their rules, for the assets this SDK version knows that are open in one direction at
    least. A bridge closed in both directions is not an option: `to_bridge_terms` keeps it."""
    return [asset for asset in to_bridge_terms(terms).assets if asset.deposit.enabled or asset.withdrawal.enabled]


def to_token(token: Wire) -> Token:
    """A token the API can swap."""
    return Token(
        chain_id=token["chainId"],
        token=token["address"],
        symbol=token["symbol"],
        decimals=token["decimals"],
        name=token["name"],
        logo_url=token.get("logoURI") or None,
        price_usd=token.get("priceUSD") or None,
    )


def to_token_page(page: Wire) -> Page[Token]:
    """A page of tokens; the cursor is the offset of the next page."""
    next_offset = page.get("nextOffset")
    tokens = page["tokens"]
    return Page[Token](
        data=[to_token(token) for token in tokens],
        next_cursor=number_to_decimal(next_offset) if _is_finite(next_offset) and tokens else None,
    )


def to_swap_assets(assets: Wire) -> SwapAssets:
    """The chains available for swaps, and the featured tokens."""
    sources, destinations = set(assets["sourceChainIds"]), set(assets["destinationChainIds"])
    return SwapAssets(
        chains=[
            SwapChain(
                chain_id=chain["id"],
                key=chain["key"],
                name=chain["name"],
                logo_url=chain.get("logoURI") or None,
                source=chain["id"] in sources,
                destination=chain["id"] in destinations,
            )
            for chain in assets["chains"]
        ],
        featured=[to_token(token) for token in assets["featuredTokens"]],
    )


def _cents(value: Any) -> str:
    """A dollar amount rounded to the cent, as a decimal string."""
    return round_decimal(number_to_decimal(value), 2)


def _count(value: Any, name: str) -> int:
    """A count the model types as an integer: a wire value that is not one fails the read."""
    count = _integer(value)
    if count is None:
        raise TypeError(f"the {name} is not an integer")
    return count


def to_points_balance(points: Wire) -> PointsBalance:
    """An address's points: points as exact decimal strings, dollar volumes rounded to the cent. A rank that is not an
    integer reads as None; an order count that is not one fails the read."""
    return PointsBalance(
        address=points["address"],
        total=number_to_decimal(points["wagyu"]),
        rank=_integer(points.get("rank")),
        order_count=_count(points["tradeCount"], "order count"),
        volume_usd=_cents(points["volumeUsd"]),
        eligible_volume_usd=_cents(points["eligibleOrderVolumeUsd"]),
        bonus_volume_usd=_cents(points["bonusVolumeUsd"]),
        points_per_usd=number_to_decimal(points["formula"]["pointsPerUsd"]),
        formula_label=_text(points["formula"].get("label")),
        last_order_at=points.get("lastOrderAt"),
    )


def to_leaderboard(leaderboard: Wire) -> list[LeaderboardEntry]:
    """The points leaderboard, read like `to_points_balance`. A rank or order count that is not an integer fails it."""
    return [
        LeaderboardEntry(
            rank=_count(entry["rank"], "rank"),
            address=entry["address"],
            total=number_to_decimal(entry["wagyu"]),
            order_count=_count(entry["tradeCount"], "order count"),
            volume_usd=_cents(entry["volumeUsd"]),
            eligible_volume_usd=_cents(entry["eligibleOrderVolumeUsd"]),
            bonus_volume_usd=_cents(entry["bonusVolumeUsd"]),
            # Kept to its decimal precision, not rounded to the cent: the API does not document its unit.
            total_volume=number_to_decimal(entry["totalVolume"]) if _is_finite(entry.get("totalVolume")) else None,
            last_order_at=entry.get("lastOrderAt"),
        )
        for entry in leaderboard["data"]
    ]


def _recent_side(symbol: str, chain_id: Any, atomic: Any, decimals: Any) -> RecentSide:
    """One side of a recent order. An amount without readable decimals, or not an atomic integer, reads as None."""
    places = _decimals(decimals)
    return RecentSide(
        symbol=symbol,
        chain_id=_integer(chain_id),
        amount=RecentAmount(atomic=atomic, formatted=format_units(atomic, places))
        if places is not None and _is_atomic(atomic)
        else None,
    )


def _recent_status(value: Any) -> str | None:
    """A recent row's status, or None for a status this SDK version does not know (or one that is not a string)."""
    return value if isinstance(value, str) and value in STATUSES else None


def to_recent_orders(rows: Iterable[Wire]) -> list[RecentOrder]:
    """Recently completed orders of a public feed. The wire `orderId` is a row key, not an order id: it becomes
    `key`."""
    return [
        RecentOrder(
            key=row["orderId"],
            status=_recent_status(row.get("status")),
            from_=_recent_side(
                row["from"], row.get("fromChainId"), row.get("fromAmount"), row.get("fromTokenDecimals")
            ),
            to=_recent_side(row["to"], row.get("toChainId"), row.get("toAmount"), row.get("toTokenDecimals")),
            created_at=row.get("createdAt"),
            completed_at=row.get("completedAt"),
        )
        for row in rows
    ]


def to_nodes(response: Wire) -> list[str]:
    """The Monero nodes the API recommends, in its order of priority. A response without a list fails the read; an
    entry that is not a non-empty string is left out."""
    nodes = response.get("nodes") if _is_record(response) else None
    if not isinstance(nodes, list):
        raise TypeError("the response states no list of nodes")
    return [node for node in nodes if _text(node) is not None]


def to_saved_refund_address(response: Any) -> str | None:
    """The refund address the API's answer to `submitRefundAddress` echoes, or None when it states none as a string."""
    return _text(response.get("refundAddress")) if _is_record(response) else None


def with_saved_refund_address(
    order: SwapOrder | BridgeOrder | CoinflipOrder, saved: str | None
) -> RefundAddressSetOrder:
    """An order read back after `submitRefundAddress`, with the refund address the answer to the write echoed."""
    values = {name: getattr(order, name) for name in type(order).model_fields}
    if isinstance(order, SwapOrder):
        return RefundAddressSetSwapOrder(**values, saved_refund_address=saved)
    if isinstance(order, BridgeOrder):
        return RefundAddressSetBridgeOrder(**values, saved_refund_address=saved)
    return RefundAddressSetCoinflipOrder(**values, saved_refund_address=saved)


def to_route_stats(stats: Wire) -> RouteStats:
    """The measured execution times of swap routes, each side as an asset `swaps.quote` takes."""
    return RouteStats(
        as_of=stats["asOf"],
        window_start=stats["windowStart"],
        window_days=stats["windowDays"],
        minimum_samples=stats["minimumSamples"],
        routes=[
            RouteStat(
                from_=(route["fromChainId"], route["fromToken"]),
                to=(route["toChainId"], route["toToken"]),
                samples=route["sampleCount"],
                median_seconds=route.get("medianSeconds"),
            )
            for route in stats["routes"]
        ],
    )


def _stats_period(period: Wire) -> dict[str, Any]:
    return {
        "orders": period["orders"],
        "completed": period["completed"],
        "failed": period["failed"],
        "swaps": period["swaps"],
        "bridges": period["bridge"],
        "volume_usd": _cents(period["volumeUsd"]),
    }


def to_daily_stats(stats: Wire) -> DailyStats:
    """The protocol's daily statistics, dollar volumes rounded to the cent. Only the freshness of the metadata is
    read."""
    return DailyStats(
        as_of=(stats.get("metadata") or {}).get("asOf"),
        last_24h=StatsPeriod(**_stats_period(stats["stats24h"])),
        total=StatsPeriod(**_stats_period(stats["totals"])),
        days=[StatsDay(date=day["date"], **_stats_period(day)) for day in stats["daily"]],
    )


def to_order_review(response: Wire) -> OrderReview | None:
    """An order's review, or None when the order has none."""
    review = response.get("review")
    if not review:
        return None
    return OrderReview(
        speed=review["ratingSpeed"],
        rate=review["ratingRate"],
        experience=review["ratingExperience"],
        comment=review.get("comment"),
        created_at=review["createdAt"],
    )


def to_site_notice(response: Wire) -> SiteNotice | None:
    """The site-wide notice, or None. A level this SDK version does not know reads as None."""
    notice = response.get("notice")
    if not notice:
        return None
    return SiteNotice(
        message=notice["message"],
        level=_one_of(SITE_NOTICE_LEVELS, notice.get("level")),
        updated_at=notice.get("updatedAt"),
    )

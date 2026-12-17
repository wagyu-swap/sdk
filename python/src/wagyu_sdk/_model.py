"""The SDK's public model: one shape for every product, money as exact atomic strings with their asset, rates in basis
points. _adapt.py converts the API's wire format into these types.

Fields are snake_case; `model_dump(by_alias=True)` gives the same camelCase JSON as the TypeScript SDK. Every model is
immutable and hashable: fields can't be set, and sequences are tuples.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Annotated, Any, Generic, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, GetCoreSchemaHandler
from pydantic.alias_generators import to_camel
from pydantic_core import core_schema

T = TypeVar("T")


class FrozenMap(Mapping[str, str]):
    """A read-only mapping of strings, as the model's per-key tables hold them: it can't be changed, it hashes by its
    contents (whatever their order), equals any mapping with the same items, and dumps as a JSON object."""

    __slots__ = ("_items",)

    def __init__(self, items: Mapping[str, str] | None = None) -> None:
        self._items: dict[str, str] = dict(items or {})

    def __getitem__(self, key: str) -> str:
        return self._items[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._items)

    def __len__(self) -> int:
        return len(self._items)

    def __hash__(self) -> int:
        return hash(frozenset(self._items.items()))

    def __repr__(self) -> str:
        return f"FrozenMap({self._items!r})"

    def __reduce__(self) -> tuple[type[FrozenMap], tuple[dict[str, str]]]:
        # Pickled by its items, with every protocol: `__slots__` alone pickles only from protocol 2.
        return (FrozenMap, (self._items,))

    @classmethod
    def __get_pydantic_core_schema__(cls, source: Any, handler: GetCoreSchemaHandler) -> core_schema.CoreSchema:
        table = core_schema.dict_schema(core_schema.str_schema(), core_schema.str_schema())
        # Dumped as a dict, through the dict's own serializer: a nested `include` or `exclude` reaches its entries.
        return core_schema.no_info_after_validator_function(
            cls,
            table,
            serialization=core_schema.wrap_serializer_function_ser_schema(_dump_frozen_map, schema=table),
        )


def _dump_frozen_map(value: FrozenMap, handler: core_schema.SerializerFunctionWrapHandler) -> Any:
    """A `FrozenMap` as the dict it holds, through the dict schema's serializer."""
    return handler(dict(value))


class Model(BaseModel):
    """Base of every public model: immutable and hashable, snake_case in Python, camelCase in JSON."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)


class Asset(Model):
    """A token on a chain. `token` identifies it in requests: a contract address, or the chain's native token id."""

    chain_id: int
    """The chain's id (see `CHAINS`)."""
    token: str
    """The token's contract address, or the chain's native token id."""
    symbol: str
    """The token's symbol, such as `"USDC"`."""
    decimals: int
    """How many decimal places the token has: an integer from 0 to 255."""


class AssetRef(Model):
    """An asset as a response names it: its chain and token always, its symbol and decimals when the response states
    them (None otherwise). It names the asset without an amount, so it is there even when no amount is: pass
    `(asset_ref.chain_id, asset_ref.token)` as `from_` or `to` to `wagyu.swaps.quote`."""

    chain_id: int
    """The chain's id (see `CHAINS`)."""
    token: str
    """The token's contract address, or the chain's native token id."""
    symbol: str | None
    """The token's symbol, such as `"USDC"`, or None when the response does not state it."""
    decimals: int | None
    """How many decimal places the token has (an integer from 0 to 36), or None when not stated or not one."""


class Amount(Model):
    """An exact amount of an asset."""

    asset: Asset
    """The asset the amount is in."""
    atomic: str
    """In the asset's smallest unit, as an integer string: `"1000000"` for 0.01 BTC."""
    formatted: str
    """Human-readable, as a decimal string: `"0.01"`."""
    usd: str | None
    """The value in US dollars, as a decimal string, when known."""


OrderType = Literal["swap", "bridge", "coinflip"]
"""The product an order belongs to."""
OrderStatus = Literal["awaiting_deposit", "processing", "completed", "refunded", "failed", "expired"]
"""The order's status. Only `completed` and `refunded` are final: a `failed` or `expired` order can still change when a
recovery or a late deposit completes or refunds it."""
OrderStage = Literal["processing", "confirming", "routing", "trading", "sending", "refunding", "paused"]
"""The step a `processing` order is at: confirming the deposit, routing, trading, sending, refunding, or `paused`."""
NextAction = Literal["refund_address", "payout_address", "coinflip_decision", "unknown"]
"""What the customer must do for the order to continue: `refund_address` (`wagyu.orders.set_refund_address`, see
`refund_recovery`), `payout_address` (`wagyu.orders.set_payout_address`), `coinflip_decision`, or `unknown`: an action
this SDK version does not know yet. The customer still has to act: show them the order on wagyu.xyz, or have them
contact Wagyu support. No SDK method answers `coinflip_decision` (not `set_refund_address`, not `set_payout_address`),
and orders created through the SDK never ask for it: send the customer to the order's page on wagyu.xyz. A minor
release may add actions."""


class Notice(Model):
    """Something the customer should know about their deposit."""

    type: Literal["below_expected", "below_minimum", "checking", "preparing_refund", "unknown"]
    """`below_expected`: less than the quoted amount arrived; `wagyu.orders.continue_with_deposit` continues the order
    with the amount that arrived (only for this type). `below_minimum`: the amount that arrived is under `minimum`, top
    it up or it is refunded. `checking`: the deposit is being checked. `preparing_refund`: a refund is being prepared.
    `unknown`: a notice this SDK version does not know; show the customer the order's page on wagyu.xyz or point them
    to Wagyu support, and don't act on it. A minor release may add types."""
    minimum: Amount | None
    """With `below_minimum`: the smallest deposit accepted, when stated; None otherwise."""


class AddressForm(Model):
    """A form of a deposit address (for example a shielded and a transparent form of the same account)."""

    kind: str
    """The form, such as `shielded` or `transparent`."""
    address: str
    """The address in this form."""


class Confirmations(Model):
    """The confirmations a deposit has and needs."""

    received: int
    """Confirmations the deposit has."""
    required: int
    """Confirmations it needs."""


class Deposit(Model):
    """Where and what to send to start the order."""

    address: str | None
    """The address to send to, or None until it is ready (see `wagyu.orders.deposit`). Always None on a payee's own
    read of an order split between several addresses (read with `recipient=`): the deposit is the payer's."""
    address_forms: tuple[AddressForm, ...]
    """The deposit address in each of its forms, when it has several (for example shielded and transparent)."""
    amount: Amount | None
    """What to send, or None when any amount is accepted (bridge orders) or the read does not show it (a payee's
    own)."""
    expires_at: str | None
    """When the deposit window closes."""
    observed: bool
    """Whether a deposit has been seen."""
    arrived: Amount | None
    """What has arrived so far, in the deposit asset: None until a deposit is seen, or when the asset's decimals are
    unknown. Less than `amount` means a short deposit: see `notice.type == "below_expected"`. Always None for bridge
    and coinflip orders, whose reads do not state it."""
    confirmations: Confirmations | None
    """Confirmations received and required, once the deposit is seen."""


class ReadyDeposit(Deposit):
    """A deposit whose address is ready, as `wagyu.orders.deposit` returns it."""

    address: str
    """The address to send to."""


class Recipient(Model):
    """The payout recipient."""

    chain_id: int | None
    """The chain the payout is made on, or None when this SDK version cannot tell."""
    address: str
    """The payout address."""


class Transaction(Model):
    """A transaction of an order."""

    type: Literal["deposit", "payout", "refund"]
    """What the transaction did: the customer's deposit, the payout, or a refund."""
    chain_id: int | None
    """The chain it is on, or None when this SDK version cannot tell."""
    hash: str
    """The transaction hash."""
    explorer_url: str | None
    """The transaction on a block explorer, when the SDK knows one for the chain."""
    amount: Amount | None
    """What it moved, when the order states it."""


class Payee(Recipient):
    """An address an order pays, and what it is paid. Every order pays a list of them: one at the whole of the output
    (`share_bps` 10,000), or several, each with its share, for an order split between addresses."""

    share_bps: int | None
    """Its share of the output, in basis points (10,000 is all of it), or None when the read does not state it: a
    payee's own read of a split order shows its own payment, never the order's total, which its share would give
    away."""
    received: Amount | None
    """What the payout paid this address, once it settled; None before, or when the asset's decimals are unknown."""
    payout: Transaction | None
    """The transaction that paid this address, once it did: its own when the order pays each address at its own time
    (a delivery window), otherwise the one that paid them all. None until then."""


class OrderDelivery(Model):
    """An order created with a delivery window: its output is paid at a random time between `start_seconds` and
    `window_seconds` once the swap has run."""

    window_seconds: int
    """The window the order was created with, in seconds: when it ends."""
    start_seconds: int | None
    """Where the window starts, in seconds after the swap has run. The windows a route offers do not overlap: each
    starts where the next-shorter one offered ends, the shortest at 0, so on a route offering `[900, 1800]` the 1800
    window starts at 900. None when the read does not state it, and on a created order (the create response does not
    echo it): read the order to see it."""
    send_by: str | None
    """While the payout waits for its time: when it will have been sent by (the end of its window, ISO 8601). None
    before the swap has run and after the payout is sent."""


class PayeeShare(Model):
    """An address a split swap pays, and its share of the output in basis points (10,000 is all of it; at least
    100)."""

    address: str
    """The payout address, on the chain of `to`."""
    share_bps: int
    """Its share of the output, in basis points: an integer of at least 100 (1%). The shares sum to 10,000."""


class Fee(Model):
    """A fee charged by Wagyu, an integrator, a network or a trading venue."""

    type: Literal["wagyu", "integrator", "network", "venue"]
    """Who charges it: Wagyu, the integrator, a network or a trading venue."""
    amount: Amount | None
    """The fee in its asset, when known."""
    usd: str | None
    """The fee in US dollars, as a decimal string, when known."""


class Fill(Model):
    """One trade executed for an order on a trading venue. Prices and sizes are decimal strings. A value of a
    descriptive field (`side`) that this SDK version does not know reads as None."""

    id: str | None
    """The venue's trade id, when stated."""
    hash: str | None
    """The trade's transaction hash, when stated."""
    time: str
    """When the trade happened (ISO 8601)."""
    side: Literal["buy", "sell"] | None
    """Whether the order bought or sold, or None for a side this SDK version does not know."""
    price: str
    """The price, as a decimal string."""
    size: str
    """The size traded, as a decimal string."""
    value: str
    """The trade's value (price times size), as a decimal string."""
    fee: str
    """The venue's fee, as a decimal string, in `fee_symbol`."""
    fee_symbol: str
    """The asset the fee is paid in."""


class Twap(Model):
    """A large trade split into timed slices. A `status` or `side` this SDK version does not know reads as None."""

    status: Literal["running", "completed", "failed"] | None
    """`running`, `completed` or `failed`, or None for a status this SDK version does not know."""
    side: Literal["buy", "sell"] | None
    """Whether the slices buy or sell, or None when not stated or unknown to this SDK version."""
    filled_percent: float
    """How much of the trade is filled, in percent."""
    slices_completed: int
    """How many slices have run."""
    slices_total: int
    """How many slices the trade is split into."""
    started_at: str
    """When the first slice started (ISO 8601)."""
    expected_complete_at: str | None
    """When the last slice is expected to complete, when stated."""
    completed_at: str | None
    """When the last slice completed, once it has."""


class Execution(Model):
    """How an order was executed on a trading venue."""

    venue: str
    """The trading venue."""
    status: Literal["pending", "complete", "incomplete"] | None
    """Whether the fills are all in: `pending`, `complete`, `incomplete`, or None when not stated or unknown."""
    fills: tuple[Fill, ...]
    """The trades executed so far, newest first: the first page; `wagyu.orders.fills` pages through the rest."""
    next_cursor: str | None
    """Pass to `wagyu.orders.fills` for the next page of fills."""
    twap: Twap | None
    """The trade's timed slices, when it is split."""


class RouteLeg(Model):
    """One leg of a route through a swap provider."""

    provider: str
    """The swap provider."""
    tool: str
    """The provider's tool or bridge for this leg."""
    from_chain_id: int | None
    """The chain the leg starts on, when stated."""
    to_chain_id: int | None
    """The chain the leg ends on, when stated."""
    hash: str | None
    """The leg's transaction hash, once sent."""
    status: Literal["pending", "done", "refunded", "failed", "partial", "unavailable"] | None
    """`pending`, `done`, `refunded`, `failed`, `partial` or `unavailable`, or None for a status this SDK version does
    not know."""
    message: str | None
    """The provider's message about the leg, when stated."""
    tracker_url: str | None
    """The provider's page for the leg, when stated."""


class RefundDestination(Model):
    """Where a refund goes."""

    address: str
    """The refund address."""
    source: Literal["customer", "sender"]
    """`customer` when someone submitted the address, `sender` when the refund returns to the wallet the deposit came
    from without anyone having to submit one."""


class RefundRecovery(Model):
    """A refund the order needs or is making: the funds the customer sent go back on `chain_id`.

    While `phase` is `address_required`, the order's `next_action` is `refund_address`: ask the customer for an address
    on that chain (`suggested_address` can prefill the form) and submit it with `wagyu.orders.set_refund_address`. A
    minor release may add values to `type` and `phase`; a recovery whose `type` or `phase` this SDK version does not
    know, or whose asset it cannot read, reads as None.
    """

    type: Literal["wrong_chain", "source", "table_deposit"]
    """`wrong_chain`: the deposit arrived on a chain the order does not take and is returned on that chain; `source`:
    the deposit is returned on the chain it came from; `table_deposit`: a coinflip table's balance is returned."""
    phase: Literal["address_required", "requested", "in_progress"]
    """`address_required`: the refund waits for an address (`next_action == "refund_address"`); `requested`: the refund
    is decided (see `destination`) and waits to be sent; `in_progress`: the refund is being sent."""
    chain_id: int
    """The chain the refund is paid on. A refund address must be an address on this chain."""
    symbol: str
    """The symbol of the asset refunded."""
    amount: Amount | None
    """The amount refunded, or None when the asset's token or decimals are unknown or the amount is malformed."""
    requested_at: str | None
    """When the refund was requested, or None before."""
    suggested_address: str | None
    """An address the order already has on this chain, offered as the prefill while `phase` is `address_required` (for
    `table_deposit`, the table's payout address), or None. An offer only: nothing is sent to it until it is submitted.
    Never submit it without the customer confirming it."""
    destination: RefundDestination | None
    """Where the refund goes once that is decided (`requested` or `in_progress`), or None before (and when the API
    states it in a form this version cannot read)."""


class RewardPoints(Model):
    """The points of an order's rewards, as decimal strings."""

    base: str
    """Points for the order's volume."""
    bonus: str
    """Points from a bonus."""
    compensation: str
    """Points granted as compensation, `"0"` when none."""
    total: str
    """All the points the order earns."""


class Rewards(Model):
    """The Wagyu points an order earns. A minor release may add statuses; rewards whose status this SDK version does not
    know, or with a count that is not a number, read as None."""

    status: Literal["pending", "earned", "not_eligible"]
    """`pending` until the order settles, then `earned`, or `not_eligible` when the order earns no points."""
    points: RewardPoints
    """The points, by where they come from."""


class OrderBase(Model):
    """Fields shared by orders of every type."""

    id: str
    """The order's id. Not a credential: reading it also needs `session_id` or `recipient`."""
    status: OrderStatus
    """The order's status, from the state the API shows the customer. A state this SDK version does not know reads as
    `processing` (with `final` False and no stage, action or notice): pass `max_wait` to bound a watch."""
    stage: OrderStage | None
    """The step a `processing` order is at, or None for other statuses and for a state this version does not know."""
    next_action: NextAction | None
    """What the customer must do for the order to continue, or None when nothing."""
    notice: Notice | None
    """Something the customer should know about their deposit, or None."""
    failure_reason: str | None
    """Why the order failed, as the API states it, when `status` is `failed`; None otherwise. Show it as a detail, not
    as the headline: `status`, `stage` and `next_action` say what the customer sees."""
    final: bool
    """True only for `completed` and `refunded`: the order will not change again."""
    recipient: Recipient | None
    """Who gets paid: the first of `payees`, or None when the order does not state it."""
    payees: tuple[Payee, ...]
    """Every address the order pays, in order (a position is an index in this tuple): one for most orders, several for
    an order split between addresses, none while a coinflip table names no payout address. A payee's own read of a
    split order lists that payee alone, with `share_bps` None."""
    payout_address_position: int | None
    """With `next_action == "payout_address"` on an order split between addresses: the position in `payees` of the
    address that cannot be paid and needs a new one (pass it to `wagyu.orders.set_payout_address`). None otherwise."""
    delivery: OrderDelivery | None
    """The delivery window the order was created with, or None for an order paid as soon as it can be."""
    auto_delete: bool | None
    """Whether the swap order was created with `auto_delete`: if True, it is deleted about 10 minutes after it
    is finished, as `wagyu.orders.delete` would, and reads of it are then refused. Stated only on a read with the
    order's owner session: None on a read with `recipient` (a payee's included), on an archived order, on bridge and
    coinflip orders, and when the read does not state it."""
    refund_address: str | None
    """Where a refund goes, when an address was given."""
    refund_recovery: RefundRecovery | None
    """The refund the order needs or is making, or None when none."""
    rewards: Rewards | None
    """The Wagyu points the order earns, or None when the order does not state them."""
    deposit: Deposit
    """Where and what to send to start the order."""
    transactions: tuple[Transaction, ...]
    """The order's deposit, payout and refund transactions."""
    fees: tuple[Fee, ...]
    """The fees the order states."""
    fee_total_usd: str | None
    """The total of `fees` in US dollars, when every fee's dollar value is known."""
    created_at: str | None
    """When the order was created (ISO 8601), when stated."""
    updated_at: str | None
    """When the order last changed (ISO 8601), when stated."""


class SwapDetails(Model):
    """A swap's details."""

    from_: Amount | None = Field(alias="from")
    """What the customer sends, or None when the order does not state the asset sent, or the read does not show the
    amount (a payee's own read of a split order)."""
    to: Amount | None
    """What the customer is expected to receive (on a payee's own read of a split order: what that payee is expected to
    receive; `quoted_to` and `received` are its own too). Until a deposit arrives, the quote's output for the amount
    asked; once a deposit of another amount arrives (more or less than asked), the API's estimate for what actually
    arrived. An estimate until the order completes: then `received` is what was paid."""
    to_asset: AssetRef | None = None
    """The asset the order pays out, as it names it: there even when `to` is None because the order states no expected
    output yet, so check it before paying. None only when the order does not name the asset's chain and token. On a
    payout in another token than quoted, `received` names the token actually paid."""
    quoted_to: Amount | None
    """What the original quote promised for the amount asked. Differs from `to` only once a deposit of another amount
    has arrived: compare `deposit.amount` (asked) with `deposit.arrived`."""
    received: Amount | None
    """What the customer received, once completed."""
    route: tuple[RouteLeg, ...]
    """The legs of the route through swap providers, when the order took one."""
    execution: Execution | None
    """How the order was executed on a trading venue, when it was."""


class BridgeDetails(Model):
    """A bridge order's details."""

    asset: str
    """The bridge asset's key, as listed by `wagyu.bridges.assets()`: lower-case when this SDK version knows it,
    whatever case the API answers in, so it indexes `BridgeTerms.minimums`; otherwise as the API sent it."""
    direction: Literal["deposit", "withdraw"]
    """`deposit`: the coin to its wrapped token; `withdraw`: back. A read with a direction this SDK version does not
    know fails with `WagyuResponseValidationError`."""
    from_: Amount | None = Field(alias="from")
    """What was sent, once known (None for a bridge asset this SDK version does not know)."""
    to: Amount | None
    """What was paid out, once known (None for a bridge asset this SDK version does not know)."""


class CoinflipDetails(Model):
    """A coinflip table's details."""

    asset: str
    """The table's asset key."""
    max_payout_usd: str | None
    """The largest payout the table allows, in US dollars, when stated."""


class SwapOrder(OrderBase):
    """A swap of one asset for another, across chains."""

    type: Literal["swap"] = "swap"
    """Always `swap`."""
    swap: SwapDetails
    """The swap's details."""


class BridgeOrder(OrderBase):
    """A native bridge order: a coin to its wrapped token (`deposit`) or back (`withdraw`)."""

    type: Literal["bridge"] = "bridge"
    """Always `bridge`."""
    bridge: BridgeDetails
    """The bridge order's details."""


class CoinflipOrder(OrderBase):
    """A coinflip table."""

    type: Literal["coinflip"] = "coinflip"
    """Always `coinflip`."""
    coinflip: CoinflipDetails
    """The table's details."""


Order = Annotated[SwapOrder | BridgeOrder | CoinflipOrder, Field(discriminator="type")]
"""An order of any product. Narrow it with `isinstance` or on `order.type`."""


class CreatedSwapOrder(SwapOrder):
    """A swap order as `wagyu.swaps.create` returns it, with its `session_id`."""

    session_id: str
    """The only credential that can act on the order. Keep it private."""


class CreatedBridgeOrder(BridgeOrder):
    """A bridge order as `wagyu.bridges.create` returns it, with its `session_id`."""

    session_id: str
    """The only credential that can act on the order. Keep it private."""


CreatedOrder = CreatedSwapOrder | CreatedBridgeOrder
"""An order as returned by `create`, with `session_id`."""


class RefundAddressSetSwapOrder(SwapOrder):
    """A swap order as `wagyu.orders.set_refund_address` returns it: read back after the write, with the address the
    API's answer to the write echoed."""

    saved_refund_address: str | None
    """The refund address as the API's answer to the write echoed it: what it saved. None when the answer does not
    state it as a string. `refund_address` is the order's own, as read back after the write."""


class RefundAddressSetBridgeOrder(BridgeOrder):
    """A bridge order as `wagyu.orders.set_refund_address` returns it, with `saved_refund_address`."""

    saved_refund_address: str | None
    """As `RefundAddressSetSwapOrder.saved_refund_address`."""


class RefundAddressSetCoinflipOrder(CoinflipOrder):
    """A coinflip table as `wagyu.orders.set_refund_address` returns it, with `saved_refund_address`."""

    saved_refund_address: str | None
    """As `RefundAddressSetSwapOrder.saved_refund_address`."""


RefundAddressSetOrder = RefundAddressSetSwapOrder | RefundAddressSetBridgeOrder | RefundAddressSetCoinflipOrder
"""An order as `wagyu.orders.set_refund_address` returns it: the order read back, with `saved_refund_address`."""


class OrderSummary(Model):
    """An order in a list, with the fields lists include. Read the order with `wagyu.orders.get` for the rest. A list
    leaves out an order of a product this SDK version does not know."""

    id: str
    """The order's id."""
    type: OrderType
    """The product."""
    status: OrderStatus
    """The order's status: from the row's customer state when the list states it (it can lag `wagyu.orders.get` by
    about two minutes), otherwise from the list's own status. Act only on an order read with `wagyu.orders.get`."""
    stage: OrderStage | None
    """The step a `processing` order is at, or None for other statuses and when the list states no customer state."""
    next_action: NextAction | None
    """What the customer must do, or None when nothing or not stated. Read the order before acting."""
    notice: Notice | None
    """Something the customer should know about their deposit, or None when nothing or not stated."""
    deposit_observed: bool | None
    """Whether money was seen at the deposit address (the list's counterpart of `Order.deposit.observed`), or None when
    the list does not state it. It can turn False again if the chain takes an unconfirmed deposit back."""
    final: bool
    """True only for `completed` and `refunded`."""
    recipient: Recipient | None
    """Who gets paid, when the list states it: the first of `payees`."""
    payees: tuple[Payee, ...]
    """Every address the order pays, as in `OrderBase.payees`. A list states no payout amount for an order paying one
    address: its payee's `received` is None there; `wagyu.orders.get` has it."""
    payout_address_position: int | None
    """As `OrderBase.payout_address_position`, when the list states the customer state."""
    from_: Amount | None = Field(alias="from")
    """What the customer sends, when the list states its asset."""
    to: Amount | None
    """The quote's output for the amount asked, when the list states its asset. Lists don't state revisions: once a
    deposit of another amount arrives, `wagyu.orders.get` has the revised `swap.to`."""
    to_asset: AssetRef | None = None
    """The asset the order pays out, when the list names its chain and token: there even when `to` is None because the
    row states no expected output."""
    transactions: tuple[Transaction, ...]
    """The deposit and payout transactions the list states, with their explorer links."""
    expires_at: str | None
    """When the deposit window closes, when stated."""
    created_at: str | None
    """When the order was created (ISO 8601), when stated."""
    updated_at: str | None
    """When the order last changed (ISO 8601), when stated."""


class QuotePayees(Model):
    """How many addresses an order on a quoted route can split its output between, and the quoted output split."""

    max_count: int
    """The most addresses an order on this route may pay now: 1 where it pays one. Offer a split only when it is more
    than 1, and read it from each quote: it can change."""
    expected: tuple[Amount, ...] | None
    """`to` split by the shares asked (`payee_shares_bps`), in their order: what each address is expected to receive
    (an estimate, like `to`). None when no shares were asked or the output is too small to split."""


class QuoteDelivery(Model):
    """The payout delays a create on a quoted route may choose."""

    windows_seconds: tuple[int, ...]
    """The delivery windows, in seconds, shortest first: pass one as `delivery_window_seconds` to
    `wagyu.swaps.create`. They do not overlap: each pays between the one before it and itself, the first from 0, so
    `[900, 1800]` means 0-15 min and 15-30 min."""


class QuoteFeeParts(Model):
    """A bridge quote's fee in its two parts, each in the asset sent."""

    flat: Amount | None
    """The flat fee (a withdrawal's), or None when the quote does not state it as an atomic amount."""
    percent: Amount | None
    """The fee at the percentage rate (`fee_bps`), or None when the quote does not state it as an atomic amount."""


class Quote(Model):
    """A price for a swap or a bridge amount, before any funds move."""

    from_: Amount = Field(alias="from")
    """What is sent."""
    to: Amount | None
    """What arrives, when the quote prices it. Check `below_minimum` before creating an order: a swap quote under the
    minimum still prices `to`, but an order for that amount is refunded."""
    fees: tuple[Fee, ...]
    """The fees the quote states."""
    fee_total_usd: str | None
    """The total of `fees` in US dollars, when every fee has a dollar value."""
    fee_bps: int | float | None
    """The fee rate in basis points (200 is 2%), or None when the fee is priced into the rate."""
    minimum: Amount | None
    """The minimum amount, in the asset sent, when the quote includes it."""
    minimum_usd: str | None
    """The minimum amount in US dollars, when the quote includes it."""
    below_minimum: bool
    """Whether the amount is under the minimum. An order for it would be refunded, so raise the amount first. A quote
    with shares (`payee_shares_bps`) under the split's minimum is refused instead (`amount_below_minimum`,
    `min_amount_usd`)."""
    available: bool
    """Whether the bridge can take an order of this size right now (its inventory allows it). Always True on a swap
    quote."""
    payees: QuotePayees
    """How many addresses an order on this route can pay, and `to` split by the shares asked. `max_count` 1 and
    `expected` None on a route that pays one address (and on every bridge quote). With shares asked, `minimum_usd` is
    the split's minimum: the source chain's minimum divided by the smallest share. A split the route refuses raises (see
    `WagyuApiError.max_payees`): no quote without shares is needed first."""
    delivery: QuoteDelivery | None
    """The payout delays a create on this route may choose, or None when it pays as soon as it can. Toward a token, only
    on a quote with shares (see `SwapPayoutDelivery.split_windows_seconds`)."""
    fee_parts: QuoteFeeParts | None = None
    """A bridge quote's fee in its two parts, as the API states them: the flat fee and the part at the percentage rate
    (`fee_bps`), next to the whole fee in `fees`. None on a swap quote, whose fees are in `fees`."""


class Token(Asset):
    """A token the API can swap."""

    name: str
    """The token's name."""
    logo_url: str | None
    """The token's logo, when the API has one."""
    price_usd: str | None
    """The token's price in US dollars, as a decimal string, when known."""


class Page(Model, Generic[T]):
    """A page of a list. Pass `next_cursor` back to get the next page; None means this is the last page."""

    data: tuple[T, ...]
    """The page's items."""
    next_cursor: str | None
    """Where the next page starts, or None on the last page."""


class SwapChain(Model):
    """A chain available for swaps."""

    chain_id: int
    """The chain's id."""
    key: str
    """The API's key for the chain, such as `"arb"`."""
    name: str
    """The chain's name."""
    logo_url: str | None
    """The chain's logo, when the API has one."""
    source: bool
    """Whether swaps can send from this chain."""
    destination: bool
    """Whether swaps can pay out on this chain."""


class SwapAssets(Model):
    """The chains swaps run on, and the featured tokens."""

    chains: tuple[SwapChain, ...]
    """The chains available for swaps."""
    featured: tuple[Token, ...]
    """The tokens Wagyu features."""


class ChainConfirmations(Model):
    """How many confirmations a deposit on a chain needs, depending on its size."""

    min: int
    """For the smallest deposits."""
    max: int
    """For the largest deposits."""


class SwapTermsChain(Model):
    """The swap rules of one chain."""

    chain_id: int
    """The chain's id."""
    deposit_enabled: bool
    """Whether the chain takes deposits now."""
    minimum_usd: str
    """The smallest deposit, in US dollars."""
    confirmations: ChainConfirmations
    """How many confirmations a deposit needs, depending on its size."""


class SwapPayoutPayees(Model):
    """How many addresses an order on a pair may pay now."""

    max_count: int
    """What a quote on the pair answers in `payees.max_count`. With `to_tokens`, only for the output tokens it
    names."""


class SwapPayoutDelivery(Model):
    """The payout delays a create on a swap pair may choose, as `SwapPayoutOption.delivery` states them."""

    windows_seconds: tuple[int, ...]
    """The delivery windows, in seconds, a create paying one address may choose, shortest first: what a quote on the
    pair answers in `delivery.windows_seconds`. They do not overlap: each pays between the one before it and itself, the
    first from 0. Empty when only a split may choose one (see `split_windows_seconds`)."""
    split_windows_seconds: tuple[int, ...] | None = None
    """The delivery windows, in seconds, a create may choose only when it splits its output between two addresses or
    more (each paid at its own time within the window), shortest first, each starting where the one before it ends
    (the first at 0). Toward a token, a delay exists only with a
    split: `windows_seconds` is empty there, and a quote offers `delivery` only with two `payee_shares_bps` or more in a
    token the route splits. None when the API states none: a split then chooses from `windows_seconds`. Empty: a split
    may choose none."""


class SwapPayoutTokens(Model):
    """The output tokens a split on a swap pair may pay, as `SwapPayoutOption.to_tokens` states them. A token none of
    these fields names is paid to one address."""

    native: bool
    """Whether the output chain's own coin may be split."""
    standard_erc20: bool
    """Whether any token of the output chain that answers as a plain ERC-20 may be split, the `listed` ones included.
    A token that keeps part of each transfer pays its payees short."""
    listed: tuple[str, ...]
    """Tokens of the output chain known to split, as lower-case contract addresses, whatever `standard_erc20` says."""


class SwapPayoutOption(Model):
    """What a swap pair may ask of its payout now, as `SwapTerms.payout_options` states it."""

    from_chain_id: int
    """The source chain's id (`CHAINS.<name>.id`)."""
    to_chain_id: int
    """The output chain's id."""
    payees: SwapPayoutPayees
    """How many addresses an order on this pair may pay now."""
    delivery: SwapPayoutDelivery | None
    """The delivery windows a create on this pair may choose, or None when it pays as soon as it can."""
    to_tokens: SwapPayoutTokens | None = None
    """The output tokens a split on this pair may pay, on a pair whose split depends on its output token (today XMR to
    a token): `payees.max_count` and `delivery.split_windows_seconds` hold for them alone, and any other token of the
    output chain is paid to one address (a split in it is refused with `reason == "split_token_unsupported"`). None:
    they hold whatever the output token.

    Example:
        t = option.to_tokens  # `to` is the output Asset, on option.to_chain_id
        native = is_native_token(to.chain_id, to.token)
        splits = t is None or (t.native if native else t.standard_erc20 or to.token.lower() in t.listed)
    """


class SwapTerms(Model):
    """The swap rules that apply before an order is created."""

    deposit_window_minutes: float
    """How long a deposit address takes deposits, in minutes."""
    chains: tuple[SwapTermsChain, ...]
    """The rules of each chain."""
    max_integrator_fee_bps: int | float
    """The maximum integrator fee, in basis points."""
    payout_options: tuple[SwapPayoutOption, ...] | None = None
    """Each pair (source chain to output chain) whose payout may be split between several addresses or delayed now,
    whatever the source token: read it to show those options before any amount is quoted. A pair not listed pays one
    address as soon as it can. None when the API does not state it. On a pair with `to_tokens` (XMR to a token), the
    split and its delay hold only for the tokens named there. The quote on a pair is the one an order is held to: when
    it says otherwise (the options changed since this read), it wins.

    Example:
        terms = wagyu.swaps.terms()
        pair = (CHAINS.bitcoin.id, CHAINS.monero.id)
        option = next((o for o in terms.payout_options or () if (o.from_chain_id, o.to_chain_id) == pair), None)
        max_payees = option.payees.max_count if option else 1
    """


class BridgeDepositRules(Model):
    """The coin to its wrapped token."""

    enabled: bool
    """Whether this direction is open."""
    fee_bps: int | float
    """The fee rate, in basis points."""
    minimum: Amount | None
    """The smallest amount, when stated."""


class BridgeWithdrawalRules(Model):
    """The wrapped token back to the coin."""

    enabled: bool
    """Whether this direction is open."""
    fee_bps: int | float
    """The fee rate, in basis points."""
    flat_fee: Amount | None
    """A flat fee on top of the rate, when stated."""
    minimum: Amount | None
    """The smallest amount, when stated."""


class BridgeAsset(Model):
    """A bridge asset: its coin, its wrapped token, and the rules in each direction."""

    key: str
    """The bridge asset's key, as `wagyu.bridges.quote` and `create` take it."""
    native: Asset
    """The coin."""
    wrapped: Asset
    """Its wrapped token on Hyperliquid."""
    deposit: BridgeDepositRules
    """The coin to its wrapped token."""
    withdrawal: BridgeWithdrawalRules
    """The wrapped token back to the coin."""


class BridgeTerms(Model):
    """The bridge's terms, as `wagyu.bridges.terms` returns them: the fee rates and minimums the API states, and each
    asset row it lists whose key this SDK version knows, open or closed. Asset keys are lower-case, as
    `wagyu.bridges.quote` and `create` take them."""

    deposit_fee_bps: int | float
    """The deposit fee rate, in basis points: the coin to its wrapped token."""
    withdrawal_fee_bps: int | float
    """The withdrawal fee rate, in basis points: the wrapped token back to the coin."""
    withdrawal_flat_fees: FrozenMap
    """The flat fee on a withdrawal, per asset key, as a decimal string in the coin's units. Lists every key the API
    states, including assets this SDK version does not know. A key it does not state is absent: read it with `.get`."""
    minimums: FrozenMap
    """The smallest amount sent, per asset key, as a decimal string in the coin's units: a floor on the gross amount,
    from which the fees are taken. Lists every key the API states, including assets this SDK version does not know.
    Empty when the API states no minimums; a key it does not state is absent: read it with `.get`."""
    assets: tuple[BridgeAsset, ...]
    """Every bridge asset row the API lists whose key this SDK version knows, in its order, including those closed in
    both directions: read `deposit.enabled` and `withdrawal.enabled` before offering one. Empty when the API lists none.
    A key the API lists twice is listed twice, as stated. `wagyu.bridges.assets()` lists the open ones only."""


class PointsBalance(Model):
    """An address's Wagyu points balance, as `wagyu.points.get` returns it. Points are decimal strings, exact; dollar
    amounts are decimal strings rounded to the cent."""

    address: str
    """The address, as the API stores it."""
    total: str
    """The points the address has earned."""
    rank: int | None
    """The address's place on the leaderboard (1 is first), or None when it is not ranked."""
    order_count: int
    """How many orders the address made."""
    volume_usd: str
    """The volume of those orders, in US dollars, rounded to the cent."""
    eligible_volume_usd: str
    """The part of `volume_usd` that earns points, rounded to the cent."""
    bonus_volume_usd: str
    """Volume credited by a bonus, in US dollars, rounded to the cent."""
    points_per_usd: str
    """Points earned per US dollar of eligible volume."""
    formula_label: str | None = None
    """The points formula's label, as the API words it, or None when the response does not state it."""
    last_order_at: str | None
    """When the address's last order was made, or None."""


class LeaderboardEntry(Model):
    """A row of the points leaderboard, as `wagyu.points.leaderboard` returns it. Its fields read as in
    `PointsBalance`: points are exact decimal strings, dollar amounts are decimal strings rounded to the cent."""

    rank: int
    """The address's place on the leaderboard (1 is first)."""
    address: str
    """The address, as the API stores it."""
    total: str
    """The points the address has earned."""
    order_count: int
    """How many orders the address made."""
    volume_usd: str
    """The volume of those orders, in US dollars, rounded to the cent."""
    eligible_volume_usd: str
    """The part of `volume_usd` that earns points, rounded to the cent."""
    bonus_volume_usd: str
    """Volume credited by a bonus, in US dollars, rounded to the cent."""
    total_volume: str | None = None
    """The row's `totalVolume` as a decimal string, not rounded to the cent, or None when the row does not state a
    number. The TypeScript SDK reads it as a JavaScript number, so past 2^53 or about 15 significant digits the two
    SDKs may differ. The API does not document its unit: do not take it for `volume_usd`."""
    last_order_at: str | None
    """When the address's last order was made, or None."""


class RecentAmount(Model):
    """The amount of one side of a `RecentOrder`."""

    atomic: str
    """In the asset's smallest unit, as an integer string."""
    formatted: str
    """Human-readable, as a decimal string."""


class RecentSide(Model):
    """One side of a `RecentOrder`: the asset by its symbol, with its chain and amount when the row states them."""

    symbol: str
    """The asset's symbol, such as `"BTC"`. Rows state no token address, so this is not an `Asset`."""
    chain_id: int | None
    """The chain, or None when the row does not state it."""
    amount: RecentAmount | None
    """The amount, or None when the row states no amount or no decimals."""


class RecentOrder(Model):
    """A recently completed swap or bridge order, as the public feeds list it. It names no customer and opens no
    order."""

    key: str
    """Opaque row key, stable across polls: use it to tell rows apart. Not an order id: it opens no order."""
    status: OrderStatus | None = None
    """The row's status, as the feed states it: `completed` today, the only status the feeds list. None for a status
    this SDK version does not know."""
    from_: RecentSide = Field(alias="from")
    """What was sent."""
    to: RecentSide
    """What was paid out."""
    created_at: str | None
    """When the order was created (ISO 8601), when stated."""
    completed_at: str | None
    """When the order completed (ISO 8601), when stated."""


class RouteStat(Model):
    """How long one swap route took over the window of `RouteStats`."""

    from_: tuple[int, str] = Field(alias="from")
    """The asset sent, as `(chain_id, token)`. Pass it as `from_` to `wagyu.swaps.quote`."""
    to: tuple[int, str]
    """The asset paid out, as `(chain_id, token)`. Pass it as `to` to `wagyu.swaps.quote`."""
    samples: int
    """How many completed orders the median is taken over."""
    median_seconds: float | None
    """The median seconds from the detected deposit to the order's last processing step, or None with fewer than
    `minimum_samples` orders. It leaves out the time before the deposit is detected and the time until the payout is
    spendable in a wallet."""


class RouteStats(Model):
    """Measured execution times of swap routes, as `wagyu.swaps.route_stats` returns them."""

    as_of: str
    """When the statistics were computed (ISO 8601)."""
    window_start: str
    """The start of the window (ISO 8601): orders completed since then count."""
    window_days: int
    """How many days the window spans."""
    minimum_samples: int
    """The fewest orders a route needs for a median."""
    routes: tuple[RouteStat, ...]
    """Each route with orders in the window."""


class StatsPeriod(Model):
    """Order counts and volume over a period. Orders count on the UTC day they were created."""

    orders: int
    """Orders created."""
    completed: int
    """Of those, the orders that completed."""
    failed: int
    """Of those, the orders that failed."""
    swaps: int
    """Swap orders."""
    bridges: int
    """Bridge orders."""
    volume_usd: str
    """The volume in US dollars, as a decimal string rounded to the cent."""


class StatsDay(StatsPeriod):
    """One UTC day of `DailyStats`."""

    date: str
    """The UTC date (`YYYY-MM-DD`)."""


class DailyStats(Model):
    """The protocol's daily statistics, as `wagyu.stats.daily` returns them."""

    as_of: str | None
    """When the statistics were computed (ISO 8601), when stated."""
    last_24h: StatsPeriod = Field(alias="last24h")
    """The last 24 hours."""
    total: StatsPeriod
    """Every order since the start."""
    days: tuple[StatsDay, ...]
    """One entry per day of the window asked for."""


class OrderReview(Model):
    """The customer's review of an order, as `wagyu.orders.review` returns it. Ratings run from 1 (worst) to 5
    (best)."""

    speed: int
    """How fast the order settled."""
    rate: int
    """How good the rate felt."""
    experience: int
    """The overall experience."""
    comment: str | None
    """The customer's own words, or None."""
    created_at: str
    """When the review was submitted (ISO 8601)."""


class SiteNotice(Model):
    """A site-wide notice to display in an interface."""

    message: str
    """One line to show, as written by Wagyu."""
    level: Literal["info", "warning", "outage"] | None
    """`info`, `warning` (degraded) or `outage`, or None for a level this SDK version does not know."""
    updated_at: str | None
    """When the message last changed (ISO 8601), when stated."""

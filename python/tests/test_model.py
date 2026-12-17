"""The adapter over every order shape the OpenAPI spec allows, against the fixture the TypeScript SDK also reads."""

from __future__ import annotations

import copy
import json
import pathlib
import pickle
import re
from collections.abc import Callable
from typing import Any

import pytest
from pydantic import TypeAdapter, ValidationError

from wagyu_sdk import WagyuResponseValidationError, _base
from wagyu_sdk import _adapt as adapt
from wagyu_sdk.types import BridgeOrder, OrderSummary, Page, RecentOrder, SwapOrder

from . import wire_models

ROOT = pathlib.Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT.parent / "packages" / "sdk" / "test" / "v2-orders.json").read_text())
STATUSES = {"awaiting_deposit", "processing", "completed", "refunded", "failed", "expired"}
FORBIDDEN_KEY = re.compile(r"xmr|^hl|[a-z]Hl|hyperliquid|monero", re.IGNORECASE)

WIRE_ORDER = TypeAdapter(wire_models.SwapOrder | wire_models.BridgeOrder | wire_models.CoinflipOrder)
WIRE_CREATED: dict[str, TypeAdapter[Any]] = {
    "swap": TypeAdapter(wire_models.CreatedSwapOrder),
    "bridge": TypeAdapter(wire_models.CreatedBridgeOrder),
}
CREATE: dict[str, Callable[[Any], Any]] = {"swap": adapt.to_created_swap, "bridge": adapt.to_created_bridge}
# No method creates a coinflip table, so Python has no reader for its creation; TypeScript keeps one for the fixture.
CREATED = [case for case in FIXTURE["created"] if case["type"] in CREATE]


def plain(model: Any) -> Any:
    return None if model is None else json.loads(model.model_dump_json(by_alias=True))


def keys(value: Any) -> list[str]:
    if isinstance(value, list):
        return [key for item in value for key in keys(item)]
    if isinstance(value, dict):
        return [key for name, item in value.items() for key in (name, *keys(item))]
    return []


@pytest.mark.parametrize("case", FIXTURE["orders"], ids=lambda case: case["name"])
def test_every_order_shape_reads_as_the_typescript_sdk_reads_it(case: dict[str, Any]) -> None:
    WIRE_ORDER.validate_python(case["wire"])  # the fixture is a shape the spec allows (enums are open)
    order = plain(adapt.to_order(case["wire"]))
    assert order == case["expected"]
    assert order["status"] in STATUSES
    assert order["final"] == (order["status"] in ("completed", "refunded"))
    assert [key for key in keys(order) if FORBIDDEN_KEY.search(key)] == []


@pytest.mark.parametrize("case", CREATED, ids=lambda case: case["name"])
def test_every_created_order_reads_as_the_typescript_sdk_reads_it(case: dict[str, Any]) -> None:
    WIRE_CREATED[case["type"]].validate_python(case["wire"])
    if case["type"] == "swap":
        created = adapt.to_created_swap(case["wire"], None, case.get("deliveryWindow"), case.get("autoDelete", False))
    else:
        created = CREATE[case["type"]](case["wire"])
    assert plain(created) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["summaries"], ids=lambda case: case["name"])
def test_every_summary_reads_as_the_typescript_sdk_reads_it(case: dict[str, Any]) -> None:
    assert plain(adapt.to_summary(case["wire"])) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["malformed"], ids=lambda case: case["name"])
def test_a_malformed_field_never_fails_the_read_and_reads_as_typescript_reads_it(case: dict[str, Any]) -> None:
    # These break the spec on purpose: no wire validation, only the same model as the TypeScript SDK.
    assert plain(adapt.to_order(case["wire"])) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["newer"], ids=lambda case: case["name"])
def test_a_value_a_newer_api_sends_reads_as_typescript_reads_it(case: dict[str, Any]) -> None:
    assert plain(adapt.to_order(case["wire"])) == case["expected"]


def order(name: str) -> Any:
    return adapt.to_order(next(case["wire"] for case in FIXTURE["orders"] if case["name"] == name))


def test_older_wire_statuses_never_reach_the_caller() -> None:
    for legacy in ("awaiting-hxmr", "awaiting-xmr1", "awaiting-trx1", "awaiting-zec1"):
        assert order(f"bridge-withdraw-{legacy}").status == "awaiting_deposit"
    assert order("swap-needs-review").status == "processing"


def test_an_action_a_newer_api_adds_reads_as_unknown_so_the_customer_still_acts() -> None:
    for product in ("swap", "bridge-deposit", "bridge-withdraw"):
        current = order(f"{product}-action-unknown")
        assert (current.status, current.next_action) == ("processing", "unknown")
    assert order("swap-processing-confirming").next_action is None


def test_states_why_a_failed_order_failed_and_nothing_on_other_states() -> None:
    failed = order("swap-failed-with-message")
    assert (failed.status, failed.failure_reason) == ("failed", "The route is no longer available.")
    assert order("swap-failed").failure_reason is None
    # Only for a failed order: a message on another state may be stale. An empty message is no reason.
    assert order("swap-processing-with-message").failure_reason is None
    assert order("swap-failed-empty-message").failure_reason is None


def test_describes_a_refund_recovery_in_each_phase_with_an_amount_only_when_the_asset_is_known() -> None:
    required = order("swap-refund-address-required")
    recovery = required.refund_recovery
    assert required.next_action == "refund_address"
    assert recovery is not None
    assert (recovery.type, recovery.phase, recovery.chain_id, recovery.symbol) == (
        "source",
        "address_required",
        20000000000001,
        "BTC",
    )
    # No token on the wire is the chain's native coin.
    assert recovery.amount is not None
    assert (recovery.amount.asset.token, recovery.amount.atomic, recovery.amount.formatted) == (
        "bitcoin",
        "1000000",
        "0.01",
    )
    assert (recovery.suggested_address, recovery.requested_at, recovery.destination) == (
        "bc1qexamplerefund000000000000000000000000000",
        None,
        None,
    )

    requested = order("swap-refund-requested-token").refund_recovery
    assert requested is not None
    assert (requested.type, requested.phase, requested.suggested_address) == ("wrong_chain", "requested", None)
    assert requested.amount is not None
    assert (requested.amount.asset.decimals, requested.amount.formatted) == (6, "598")
    assert requested.destination is not None
    assert requested.destination.source == "customer"

    # Unknown decimals, or a native coin on a chain this SDK version does not know: no amount, never guessed.
    in_progress = order("swap-refund-in-progress-unknown-decimals").refund_recovery
    assert in_progress is not None
    assert (in_progress.phase, in_progress.amount) == ("in_progress", None)
    assert in_progress.destination is not None
    assert in_progress.destination.source == "sender"
    unknown_chain = order("swap-refund-native-unknown-chain").refund_recovery
    assert unknown_chain is not None
    assert (unknown_chain.amount, unknown_chain.suggested_address) == (None, None)

    table = order("coinflip-refund-table-deposit").refund_recovery
    assert table is not None
    assert table.type == "table_deposit"
    assert table.amount is not None
    assert table.amount.formatted == "0.25"
    assert order("swap-awaiting").refund_recovery is None


def test_a_refund_recovery_with_a_kind_a_newer_api_adds_reads_as_none() -> None:
    current = order("swap-refund-unknown-kind")
    assert (current.status, current.refund_recovery) == ("processing", None)


def test_keeps_a_refund_recovery_whose_destination_source_a_newer_api_adds_without_the_destination() -> None:
    recovery = order("swap-refund-unknown-destination-source").refund_recovery
    assert recovery is not None
    assert recovery.amount is not None
    assert (recovery.phase, recovery.amount.atomic, recovery.destination) == ("requested", "1000000", None)


def test_falls_back_to_the_chains_native_coin_only_for_a_native_asset() -> None:
    recovery = order("swap-refund-token-without-address").refund_recovery
    assert recovery is not None
    assert (recovery.symbol, recovery.chain_id, recovery.amount) == ("USDT", 1, None)


def bad(name: str) -> Any:
    return adapt.to_order(next(case["wire"] for case in FIXTURE["malformed"] if case["name"] == f"malformed-{name}"))


def test_a_recovery_amount_that_is_not_an_atomic_integer_reads_as_none_and_the_recovery_stays() -> None:
    for name in ("recovery-amount-empty", "recovery-amount-decimal", "recovery-amount-number"):
        recovery = bad(name).refund_recovery
        assert (recovery.type, recovery.phase, recovery.amount) == ("source", "address_required", None)
    assert bad("recovery-asset-decimals-text").refund_recovery.amount is None


def test_a_recovery_asset_that_is_missing_or_not_an_object_drops_the_recovery() -> None:
    for name in ("recovery-no-asset", "recovery-asset-not-object", "recovery-not-object"):
        current = bad(name)
        assert (current.refund_recovery, current.next_action) == (None, "refund_address")


def test_a_destination_without_its_address_or_source_reads_as_none() -> None:
    for name in ("recovery-destination-no-address", "recovery-destination-no-source"):
        recovery = bad(name).refund_recovery
        assert (recovery.phase, recovery.destination) == ("requested", None)


def test_a_missing_requested_at_or_suggested_address_reads_as_none() -> None:
    recovery = bad("recovery-no-requested-at").refund_recovery
    assert recovery is not None
    assert (recovery.requested_at, recovery.suggested_address) == (None, None)


def test_a_reward_count_that_is_not_a_finite_number_drops_the_rewards() -> None:
    for name in ("rewards-count-text", "rewards-count-null", "rewards-compensation-null", "rewards-count-bool"):
        assert bad(name).rewards is None
    wire = next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-completed-rewards")
    for count in (float("nan"), float("inf")):
        assert adapt.to_order({**wire, "rewards": {**wire["rewards"], "wagyuEarned": count}}).rewards is None


def test_a_reward_count_of_minus_zero_prints_as_zero_as_in_typescript() -> None:
    wire = next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-completed-rewards")
    rewards = adapt.to_order({**wire, "rewards": {**wire["rewards"], "wagyuBonusEarned": -0.0}}).rewards
    assert rewards is not None
    assert rewards.points.bonus == "0"


def test_a_deposit_amount_or_revised_output_that_is_not_atomic_leaves_the_quote() -> None:
    short = bad("short-deposit-amounts")
    assert (short.deposit.arrived, short.notice.type) == (None, "below_expected")
    assert short.swap.to == short.swap.quoted_to
    current = bad("failure-reason-not-text")
    assert (current.status, current.failure_reason) == ("failed", None)


def test_revises_the_expected_output_up_as_well_as_down() -> None:
    wire = next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-short-deposit")
    current = adapt.to_order({**wire, "observedDepositAmount": "1500000", "fundedExpectedOutput": "1935000000000"})
    assert isinstance(current, SwapOrder)
    assert current.swap.to is not None
    assert current.swap.quoted_to is not None
    assert (current.swap.to.formatted, current.swap.quoted_to.formatted) == ("1.935", "1.29")


def test_a_refund_recovery_with_a_phase_a_newer_api_adds_reads_as_none() -> None:
    current = order("swap-refund-unknown-phase")
    assert (current.status, current.refund_recovery) == ("processing", None)


def test_states_the_points_an_order_earns_as_decimal_strings() -> None:
    earned = order("swap-completed-rewards").rewards
    assert earned is not None
    assert earned.status == "earned"
    assert earned.points.model_dump() == {"base": "600.5", "bonus": "60.05", "compensation": "25", "total": "685.55"}
    pending = order("bridge-deposit-rewards-pending").rewards
    assert pending is not None
    assert (pending.status, pending.points.compensation) == ("pending", "0")
    assert order("swap-rewards-unknown-status").rewards is None
    assert order("swap-completed").rewards is None


def test_expects_what_arrived_buys_and_keeps_the_original_quote() -> None:
    short = order("swap-short-deposit")
    assert short.notice is not None
    assert short.notice.type == "below_expected"
    assert short.deposit.arrived is not None
    assert (short.deposit.arrived.atomic, short.deposit.arrived.formatted) == ("600000", "0.006")
    assert short.swap.to is not None
    assert short.swap.quoted_to is not None
    assert (short.swap.to.formatted, short.swap.to.asset.decimals) == ("0.774", 12)
    assert short.swap.quoted_to.atomic == "1290000000000"
    as_quoted = order("swap-funded-as-quoted")
    assert as_quoted.deposit.arrived is not None
    assert as_quoted.swap.to == as_quoted.swap.quoted_to
    awaiting = order("swap-awaiting")
    assert awaiting.deposit.arrived is None
    assert awaiting.swap.to == awaiting.swap.quoted_to


@pytest.mark.parametrize("case", CREATED, ids=lambda case: case["name"])
def test_a_created_order_has_every_field_of_a_read_none_until_stated(case: dict[str, Any]) -> None:
    created = CREATE[case["type"]](case["wire"])
    assert (created.failure_reason, created.refund_recovery, created.rewards, created.deposit.arrived) == (
        None,
        None,
        None,
        None,
    )


def test_lists_a_listed_orders_transactions_and_when_its_deposit_window_closes() -> None:
    read = {case["name"]: adapt.to_summary(case["wire"]) for case in FIXTURE["summaries"] if case["expected"]}
    summaries = {name: summary for name, summary in read.items() if summary is not None}
    assert summaries.keys() == read.keys()
    assert (summaries["summary-swap"].transactions, summaries["summary-swap"].expires_at) == ((), None)
    swap = summaries["summary-swap-with-transactions"]
    assert swap.expires_at == "2026-11-27T13:00:00.000Z"
    assert [(each.type, each.chain_id) for each in swap.transactions] == [("deposit", 20000000000001), ("payout", 0)]
    bridge = summaries["summary-bridge-completed"]
    assert [(each.type, each.chain_id) for each in bridge.transactions] == [("deposit", 0), ("payout", 1337)]
    assert (summaries["summary-review"].transactions, summaries["summary-review"].expires_at) == ((), None)
    # A row without a customer state: the status comes from the wire status, as in 1.0, and nothing else is stated.
    assert summaries["summary-review"].status == "processing"
    assert summaries["summary-bridge-legacy"].status == "awaiting_deposit"
    plain = summaries["summary-swap"]
    assert (plain.stage, plain.next_action, plain.notice, plain.deposit_observed) == (None, None, None, None)


def test_reads_a_listed_orders_lifecycle_from_its_customer_state_never_from_its_wire_status() -> None:
    summaries = {case["name"]: adapt.to_summary(case["wire"]) for case in FIXTURE["summaries"]}

    def lifecycle(name: str) -> tuple[Any, ...]:
        found = summaries[name]
        assert found is not None
        notice = found.notice.type if found.notice is not None else None
        return (found.status, found.stage, found.next_action, notice, found.deposit_observed, found.final)

    assert lifecycle("summary-swap-customer-state") == ("processing", "trading", None, None, True, False)
    # A late deposit at an expired order: whatever the wire status, the customer state says it is being checked.
    assert lifecycle("summary-swap-expired-late-deposit") == ("processing", "confirming", None, "checking", True, False)
    assert lifecycle("summary-swap-expired-refund-address") == ("processing", None, "refund_address", None, True, False)
    # The wire status says it still waits for its deposit; the customer state says it expired.
    assert lifecycle("summary-bridge-customer-state") == ("expired", None, None, None, False, False)
    below = summaries["summary-swap-awaiting-below-minimum"]
    assert below is not None
    assert below.notice is not None
    assert below.notice.minimum is not None
    assert (below.notice.type, below.notice.minimum.formatted, below.notice.minimum.asset.symbol) == (
        "below_minimum",
        "0.005",
        "BTC",
    )
    assert lifecycle("summary-customer-state-unknown") == ("processing", None, None, None, None, False)
    assert lifecycle("summary-customer-state-malformed") == ("awaiting_deposit", None, None, None, None, False)


def test_never_formats_an_amount_with_guessed_decimals() -> None:
    unknown = order("bridge-deposit-unknown-asset")
    assert (unknown.bridge.asset, unknown.bridge.from_, unknown.bridge.to) == ("btc", None, None)
    assert [(fee.amount, fee.usd) for fee in unknown.fees] == [(None, "600")]
    assert unknown.recipient.chain_id is None

    wire = next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-completed")
    unstated = {key: value for key, value in wire.items() if key not in ("fromToken", "depositToken")}
    swap = adapt.to_order({**unstated, "fromChainId": 424_242})
    assert isinstance(swap, SwapOrder)
    assert swap.swap.from_ is None


def test_names_the_asset_paid_out_without_an_expected_output_never_as_a_zero_amount() -> None:
    wire = next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-no-expected-output")
    order = adapt.to_order(wire)
    assert isinstance(order, SwapOrder)
    assert (order.swap.to, order.swap.quoted_to) == (None, None)
    assert order.swap.to_asset is not None
    assert order.swap.to_asset.model_dump(by_alias=True) == {
        "chainId": 42161,
        "token": "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
        "symbol": "USDC",
        "decimals": 6,
    }
    row = next(case["wire"] for case in FIXTURE["summaries"] if case["name"] == "summary-swap-no-expected-output")
    summary = adapt.to_summary(row)
    assert summary is not None
    assert summary.to is None
    # The row states neither the symbol nor the decimals: the asset is named without them.
    assert summary.to_asset is not None
    assert (summary.to_asset.chain_id, summary.to_asset.symbol, summary.to_asset.decimals) == (42161, None, None)
    empty = next(case["wire"] for case in FIXTURE["malformed"] if case["name"] == "malformed-to-token-empty")
    read = adapt.to_order(empty)
    assert isinstance(read, SwapOrder)
    assert read.swap.to_asset is None


def test_a_created_swap_whose_response_is_not_a_swap_fails_the_read() -> None:
    wire = next(case["wire"] for case in FIXTURE["created"] if case["name"] == "created-swap")
    with pytest.raises(TypeError, match=r'the create answered a "bridge" order, not a swap'):
        adapt.to_created_swap({**wire, "product": "bridge"})


def test_states_a_bridge_quotes_flat_and_percentage_fees_apart_in_the_asset_sent() -> None:
    quote = {
        "asset": "xmr",
        "direction": "withdraw",
        "grossAtomic": "10000000000000",
        "netAtomic": "9974500000000",
        "feeAtomic": "25500000000",
        "flatFeeAtomic": "500000000",
        "percentFeeAtomic": "25000000000",
        "feePercent": 0.25,
        "minimumAtomic": "10000000000",
        "belowMinimum": False,
        "available": True,
    }
    read = adapt.to_bridge_quote(quote)
    assert read.fee_parts is not None
    assert read.fee_parts.flat is not None
    assert read.fee_parts.percent is not None
    assert (read.fee_parts.flat.atomic, read.fee_parts.flat.formatted) == ("500000000", "0.0005")
    assert (read.fee_parts.percent.atomic, read.fee_parts.percent.formatted) == ("25000000000", "0.025")
    assert read.fee_parts.flat.asset == read.from_.asset
    # A part that is not an atomic amount is not stated.
    unstated = adapt.to_bridge_quote({**quote, "flatFeeAtomic": None, "percentFeeAtomic": "0.5"})
    assert unstated.fee_parts is not None
    assert (unstated.fee_parts.flat, unstated.fee_parts.percent) == (None, None)


def test_reads_the_bridge_terms_with_closed_assets_and_keys_in_any_case() -> None:
    terms = {
        "fees": {
            "depositFeeRate": 0.001,
            "withdrawalFeeRate": 0.0025,
            "withdrawalFlat": {"XMR": 0.0005, "Btc": 0.0001},
            "withdrawalFlatXmr": 0.0005,
            "withdrawalFlatTrx": 0,
        },
        "minimums": {"Xmr": 0.01, "BTC": 0.001, "trx": -1, "zec": "ten"},
        "assets": [
            {"key": "XMR", "deposit": True, "withdraw": False},
            {"key": "trx", "deposit": False, "withdraw": False},
            {"key": "btc", "deposit": True, "withdraw": True},
        ],
    }
    read = adapt.to_bridge_terms(terms)
    assert (read.deposit_fee_bps, read.withdrawal_fee_bps) == (10, 25)
    assert read.withdrawal_flat_fees == {"xmr": "0.0005", "btc": "0.0001"}
    assert read.minimums == {"xmr": "0.01", "btc": "0.001"}
    assert [asset.key for asset in read.assets] == ["xmr", "trx"]
    xmr, trx = read.assets
    assert xmr.deposit.minimum is not None
    assert xmr.deposit.minimum.formatted == "0.01"
    assert xmr.withdrawal.flat_fee is not None
    assert xmr.withdrawal.flat_fee.formatted == "0.0005"
    assert (trx.deposit.enabled, trx.withdrawal.enabled, trx.deposit.minimum) == (False, False, None)
    # `to_bridge_assets` still lists the open ones only, and the terms hash like every model.
    assert [asset.key for asset in adapt.to_bridge_assets(terms)] == ["xmr"]
    assert hash(read) == hash(adapt.to_bridge_terms(terms))


def test_the_bridge_terms_tables_are_read_only_and_hash_by_their_contents_whatever_their_order() -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {}}
    first = adapt.to_bridge_terms({"fees": fees, "minimums": {"xmr": 0.01, "trx": 10}})
    second = adapt.to_bridge_terms({"fees": fees, "minimums": {"trx": 10, "xmr": 0.01}})
    assert first == second
    assert hash(first) == hash(second)
    assert len({first, second}) == 1
    with pytest.raises(TypeError):
        first.minimums["xmr"] = "100"  # type: ignore[index]
    assert first.model_dump(by_alias=True)["minimums"] == {"xmr": "0.01", "trx": "10"}
    assert json.loads(first.model_dump_json(by_alias=True))["withdrawalFlatFees"] == {}


@pytest.mark.parametrize("protocol", range(pickle.HIGHEST_PROTOCOL + 1))
def test_the_bridge_terms_survive_a_pickle_round_trip_with_every_protocol(protocol: int) -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {"xmr": 0.0005}}
    terms = adapt.to_bridge_terms({"fees": fees, "minimums": {"xmr": 0.01}})
    restored = pickle.loads(pickle.dumps(terms, protocol=protocol))
    assert restored == terms
    assert hash(restored) == hash(terms)
    assert type(restored.minimums) is type(terms.minimums)


def test_the_bridge_terms_skip_a_row_without_a_string_key_and_read_a_missing_flag_as_closed() -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {}}
    rows = [
        {"key": ["xmr"], "deposit": True, "withdraw": False},
        {"deposit": True, "withdraw": False},
        "xmr",
        {"key": "xmr", "withdraw": True},
    ]
    terms = adapt.to_bridge_terms({"fees": fees, "assets": rows})
    assert [(asset.key, asset.deposit.enabled, asset.withdrawal.enabled) for asset in terms.assets] == [
        ("xmr", False, True)
    ]


def test_the_bridge_terms_list_a_key_listed_twice_as_stated_and_assets_keeps_the_open_row() -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {}}
    rows = [{"key": "xmr", "deposit": False, "withdraw": False}, {"key": "XMR", "deposit": True, "withdraw": False}]
    terms = adapt.to_bridge_terms({"fees": fees, "assets": rows})
    assert [(asset.key, asset.deposit.enabled) for asset in terms.assets] == [("xmr", False), ("xmr", True)]
    assert [(asset.key, asset.deposit.enabled) for asset in adapt.to_bridge_assets({"fees": fees, "assets": rows})] == [
        ("xmr", True)
    ]


def test_an_output_asset_reference_states_only_what_the_contract_allows() -> None:
    wire = next(case["wire"] for case in FIXTURE["summaries"] if case["name"] == "summary-swap-no-expected-output")
    negative = adapt.to_summary({**wire, "toChainId": -1})
    assert negative is not None
    assert negative.to_asset is None
    too_many = adapt.to_summary({**wire, "toTokenSymbol": "USDC", "toTokenDecimals": 37})
    assert too_many is not None
    assert too_many.to_asset is not None
    assert (too_many.to_asset.symbol, too_many.to_asset.decimals) == ("USDC", None)


def test_a_created_swap_without_its_output_symbol_and_decimals_still_names_its_output_asset() -> None:
    wire = next(case["wire"] for case in FIXTURE["created"] if case["name"] == "created-swap-no-expected-output")
    bare = {key: value for key, value in wire.items() if key not in ("toTokenSymbol", "toTokenDecimals")}
    created = adapt.to_created_swap(bare)
    assert created.swap.to is None
    assert created.swap.to_asset is not None
    assert (created.swap.to_asset.chain_id, created.swap.to_asset.symbol, created.swap.to_asset.decimals) == (
        42161,
        None,
        None,
    )
    # An expected output it cannot format fails the read: its decimals are never guessed.
    with pytest.raises(TypeError, match="without readable decimals"):
        adapt.to_created_swap({**bare, "expectedOutput": "1000000"})


def _case(group: str, name: str) -> dict[str, Any]:
    wire: dict[str, Any] = next(case["wire"] for case in FIXTURE[group] if case["name"] == name)
    return wire


@pytest.mark.parametrize("asset", [7, None, ["xmr"]])
def test_a_listed_bridge_order_with_an_asset_key_that_is_not_a_string_reads_as_an_unknown_asset(asset: Any) -> None:
    row = {**_case("summaries", "summary-bridge-completed"), "asset": asset}
    summary = adapt.to_summary(row)
    assert summary is not None
    assert summary.transactions[0].chain_id is None
    page = adapt.to_order_page({"orders": [row, _case("summaries", "summary-bridge-awaiting")]}, 0, None)
    assert len(page.data) == 2


def test_a_bridge_order_names_a_known_key_in_lower_case_as_the_terms_do() -> None:
    terms = adapt.to_bridge_terms(
        {
            "fees": {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {"xmr": 0.0005}},
            "minimums": {"xmr": 0.01},
        }
    )
    order = adapt.to_order({**_case("orders", "bridge-deposit-completed"), "asset": "XMR"})
    assert isinstance(order, BridgeOrder)
    assert order.bridge.asset == "xmr"
    assert order == adapt.to_order(_case("orders", "bridge-deposit-completed"))
    assert terms.minimums[order.bridge.asset] == "0.01"
    created = adapt.to_created_bridge({**_case("created", "created-bridge-deposit"), "asset": "Xmr"})
    assert created.bridge.asset == "xmr"
    # A key this version does not know stays as the API sent it.
    unknown = adapt.to_order({**_case("orders", "bridge-deposit-completed"), "asset": "BTC"})
    assert isinstance(unknown, BridgeOrder)
    assert unknown.bridge.asset == "BTC"


@pytest.mark.parametrize("asset", [7, None, ["xmr"]])
def test_an_order_read_or_a_created_order_whose_bridge_key_is_not_a_string_fails(asset: Any) -> None:
    with pytest.raises(TypeError, match="the bridge order states no asset key"):
        adapt.to_order({**_case("orders", "bridge-deposit-completed"), "asset": asset})
    with pytest.raises(TypeError, match="the bridge order states no asset key"):
        adapt.to_created_bridge({**_case("created", "created-bridge-deposit"), "asset": asset})


@pytest.mark.parametrize(
    ("decimals", "readable"), [(0, 0), (36, 36), (37, None), (-1, None), (6.5, None), (True, None)]
)
def test_output_decimals_are_read_once_for_the_reference_and_the_amounts(decimals: Any, readable: int | None) -> None:
    order = adapt.to_order({**_case("orders", "swap-awaiting"), "toTokenDecimals": decimals})
    assert isinstance(order, SwapOrder)
    assert order.swap.to_asset is not None
    assert order.swap.to_asset.decimals == readable
    assert (order.swap.to is None) == (readable is None)
    if order.swap.to is not None:
        assert order.swap.to.asset.decimals == readable
    summary = adapt.to_summary({**_case("summaries", "summary-swap"), "toTokenDecimals": decimals})
    assert summary is not None
    assert summary.to_asset is not None
    assert summary.to_asset.decimals == readable
    assert (summary.to is None) == (readable is None)
    created_wire = {**_case("created", "created-swap"), "toTokenDecimals": decimals}
    if readable is None:
        # A created swap is about to be paid: an expected output it cannot format fails the read.
        with pytest.raises(TypeError, match="without readable decimals"):
            adapt.to_created_swap(created_wire)
    else:
        created = adapt.to_created_swap(created_wire)
        assert created.swap.to is not None
        assert created.swap.to.asset.decimals == readable


@pytest.mark.parametrize(("decimals", "formatted"), [(12, "1.288"), (36, "0.000000000000000000000001288"), (37, None)])
def test_what_a_swap_received_in_its_output_asset_is_formatted_only_with_output_decimals_it_reads(
    decimals: int, formatted: str | None
) -> None:
    current = adapt.to_order({**_case("orders", "swap-completed-full"), "toTokenDecimals": decimals})
    assert isinstance(current, SwapOrder)
    assert (current.swap.received.formatted if current.swap.received else None) == formatted
    payout = next(each for each in current.transactions if each.type == "payout")
    assert (payout.amount.formatted if payout.amount else None) == formatted
    assert [payee.received.formatted if payee.received else None for payee in current.payees] == [formatted]
    # A delivered token states its own decimals: they are read as any other asset's.
    delivered_token = {"chainId": 0, "token": "XMR", "symbol": "XMR", "decimals": 12}
    wire = {**_case("orders", "swap-completed-full"), "toTokenDecimals": decimals, "deliveredToken": delivered_token}
    delivered = adapt.to_order(wire)
    assert isinstance(delivered, SwapOrder)
    assert delivered.swap.received is not None
    assert delivered.swap.received.formatted == "1.288"


def test_a_nested_include_or_exclude_reaches_the_bridge_terms_tables() -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {"xmr": 0.0005, "trx": 1.5}}
    terms = adapt.to_bridge_terms({"fees": fees, "minimums": {"xmr": 0.01, "trx": 10}})
    assert terms.model_dump(include={"minimums": {"xmr"}}) == {"minimums": {"xmr": "0.01"}}
    dumped = terms.model_dump(by_alias=True, exclude={"minimums": {"trx"}, "withdrawal_flat_fees": {"xmr"}})
    assert (dumped["minimums"], dumped["withdrawalFlatFees"]) == ({"xmr": "0.01"}, {"trx": "1.5"})
    assert json.loads(terms.model_dump_json(include={"minimums": {"trx"}})) == {"minimums": {"trx": "10"}}


def test_a_model_dumped_by_1_8_still_validates_with_each_new_field_none() -> None:
    order = adapt.to_order(next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "swap-awaiting"))
    assert isinstance(order, SwapOrder)
    dumped = order.model_dump(by_alias=True)
    del dumped["swap"]["toAsset"]
    assert SwapOrder.model_validate(dumped).swap.to_asset is None
    summary = adapt.to_summary(next(case["wire"] for case in FIXTURE["summaries"] if case["name"] == "summary-swap"))
    assert summary is not None
    old_summary = {key: value for key, value in summary.model_dump(by_alias=True).items() if key != "toAsset"}
    assert OrderSummary.model_validate(old_summary).to_asset is None
    old_row = {"key": "row-1", "from": {"symbol": "BTC", "chainId": None, "amount": None}, "createdAt": None}
    old_row |= {"to": {"symbol": "XMR", "chainId": None, "amount": None}, "completedAt": None}
    assert RecentOrder.model_validate(old_row).status is None


def test_lists_only_the_bridge_assets_this_version_knows() -> None:
    terms = {
        "assets": [
            {"key": "xmr", "deposit": True, "withdraw": True},
            {"key": "btc", "deposit": True, "withdraw": True},
        ],
        "fees": {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {}},
    }
    assert [asset.key for asset in adapt.to_bridge_assets(terms)] == ["xmr"]


def test_reads_an_addresss_points_as_decimal_strings() -> None:
    wire = {
        "address": "0x8a1c00000000000000000000000000000000b1d9",
        "volumeUsd": 12500.75,
        "eligibleOrderVolumeUsd": 12000.5,
        "bonusVolumeUsd": 1e-7,
        "wagyu": 13200.55,
        "rank": None,
        "tradeCount": 7,
        "lastOrderAt": None,
        "formula": {"pointsPerUsd": 1.1, "label": "example"},
    }
    assert adapt.to_points_balance(wire).model_dump(by_alias=True) == {
        "address": "0x8a1c00000000000000000000000000000000b1d9",
        "total": "13200.55",
        "rank": None,
        "orderCount": 7,
        "volumeUsd": "12500.75",
        "eligibleVolumeUsd": "12000.5",
        "bonusVolumeUsd": "0",
        "pointsPerUsd": "1.1",
        "formulaLabel": "example",
        "lastOrderAt": None,
    }
    # A label that is not a non-empty string is not stated.
    assert adapt.to_points_balance({**wire, "formula": {"pointsPerUsd": 1.1, "label": ""}}).formula_label is None
    assert adapt.to_points_balance({**wire, "formula": {"pointsPerUsd": 1.1}}).formula_label is None
    # Dollar volumes are rounded to the cent, half away from zero; points stay exact.
    rounded = adapt.to_points_balance(
        {**wire, "volumeUsd": 12500.755, "eligibleOrderVolumeUsd": 0.004, "bonusVolumeUsd": 2.005, "wagyu": 1e-7}
    )
    assert (rounded.volume_usd, rounded.eligible_volume_usd, rounded.bonus_volume_usd, rounded.total) == (
        "12500.76",
        "0",
        "2.01",
        "0.0000001",
    )
    # A rank that is not an integer is not a rank; an order count that is not one fails the read.
    assert adapt.to_points_balance({**wire, "rank": 3}).rank == 3
    assert adapt.to_points_balance({**wire, "rank": 3.0, "tradeCount": 7.0}).order_count == 7
    assert adapt.to_points_balance({**wire, "rank": 2.5}).rank is None
    assert adapt.to_points_balance({**wire, "rank": True}).rank is None
    with pytest.raises(TypeError):
        adapt.to_points_balance({**wire, "tradeCount": 7.5})


def test_a_withdrawal_deposit_address_may_not_be_ready_yet() -> None:
    assert order("bridge-withdraw-awaiting").deposit.address == "0x5f0000000000000000000000000000000000c0de"
    assert order("bridge-withdraw-empty-address").deposit.address is None
    assert order("bridge-withdraw-no-address-yet").deposit.address is None


def test_amounts_are_exact() -> None:
    settled = order("bridge-withdraw-settled")
    assert settled.bridge.to.atomic == "1225000000000"
    assert settled.fees[0].usd == "5.12"
    assert order("bridge-deposit-amount-only").bridge.from_.atomic == "1250000000000"
    assert [fill.price for fill in order("swap-completed-full").swap.execution.fills] == ["465.12", "0.0000001"]


def test_the_public_surface_names_no_asset_chain_or_venue() -> None:
    package = ROOT / "src" / "wagyu_sdk"
    for name in ("_model.py", "_async_client.py", "types.py", "__init__.py", "_base.py"):
        hits = re.findall(r"xmr1|Xmr|\bhl[A-Z_]|hl_fills|awaiting_hxmr", (package / name).read_text())
        assert (name, hits) == (name, [])


# --- values this SDK version does not know ---------------------------------------------------------------------------


def newer(name: str) -> Any:
    return adapt.to_order(next(case["wire"] for case in FIXTURE["newer"] if case["name"] == name))


def test_reads_a_customer_state_it_does_not_know_as_processing_never_from_the_wire_status() -> None:
    for name in ("swap-state-unknown", "bridge-withdraw-state-unknown"):
        current = newer(name)
        assert (current.status, current.final, current.stage, current.next_action, current.notice) == (
            "processing",
            False,
            None,
            None,
            None,
        )
    # The wire status says completed: the customer state, which is authoritative, wins.
    assert next(case["wire"] for case in FIXTURE["newer"] if case["name"] == "swap-state-unknown")["status"] == (
        "completed"
    )


def test_reads_a_notice_it_does_not_know_as_unknown_never_as_a_guess() -> None:
    for name in ("swap-awaiting-notice-unknown", "swap-processing-notice-unknown", "swap-paused-reason-unknown"):
        notice = newer(name).notice
        assert notice is not None
        assert (notice.type, notice.minimum) == ("unknown", None)
    assert (newer("swap-processing-stage-unknown").stage, newer("swap-processing-stage-unknown").notice) == (
        "processing",
        None,
    )


def test_reads_a_descriptive_value_it_does_not_know_as_none() -> None:
    order = newer("swap-descriptive-values-unknown")
    assert isinstance(order, SwapOrder)
    execution = order.swap.execution
    assert execution is not None
    assert [leg.status for leg in order.swap.route] == [None]
    assert execution.status is None
    # Only the API's documented spellings of a side: `Buy` and `Sell`.
    assert [fill.side for fill in execution.fills] == [None, None, "sell"]
    assert execution.twap is not None
    assert (execution.twap.status, execution.twap.side, execution.twap.slices_completed) == (None, None, 2)
    notice = adapt.to_site_notice({"notice": {"message": "Hi", "level": "maintenance", "updatedAt": None}})
    assert notice is not None
    assert notice.level is None


def test_fails_the_read_of_a_bridge_order_whose_direction_it_does_not_know() -> None:
    wire = {**next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "bridge-deposit-completed")}
    with pytest.raises(TypeError, match="unknown bridge direction 'loop'"):
        adapt.to_order({**wire, "direction": "loop"})
    created = next(case["wire"] for case in FIXTURE["created"] if case["name"] == "created-bridge-deposit")
    with pytest.raises(TypeError):
        adapt.to_created_bridge({**created, "direction": "loop"})
    quote = {"asset": "xmr", "direction": "loop", "grossAtomic": "10", "netAtomic": "9", "feeAtomic": None}
    with pytest.raises(TypeError):
        adapt.to_bridge_quote({**quote, "feePercent": None, "minimumAtomic": "1", "belowMinimum": False})
    # Through a client, the read fails cleanly.
    with pytest.raises(WagyuResponseValidationError, match="unknown bridge direction") as caught:
        _base.adapt("getBridgeOrder", adapt.to_order, _base.Reply({**wire, "direction": "loop"}, "req_EXAMPLE"))
    assert caught.value.request_id == "req_EXAMPLE"


def test_leaves_an_order_of_a_product_it_does_not_know_out_of_a_list_and_guesses_no_chain() -> None:
    summaries = {case["name"]: adapt.to_summary(case["wire"]) for case in FIXTURE["summaries"]}
    assert summaries["summary-unknown-product"] is None
    direction = summaries["summary-bridge-direction-unknown"]
    assert direction is not None
    assert [(each.type, each.chain_id, each.explorer_url) for each in direction.transactions] == [
        ("deposit", None, None)
    ]


def summary(order_id: str, product: str = "swap") -> dict[str, Any]:
    return {"orderId": order_id, "product": product, "status": "completed", "chainId": 0, "toAddress": None,
            "depositAddress": None, "createdAt": None, "updatedAt": None}  # fmt: skip


def test_a_page_of_orders_uses_the_contracts_default_page_size_when_no_limit_is_set() -> None:
    contract = json.loads((ROOT.parent / "openapi.json").read_text())
    parameters = contract["paths"]["/v2/orders"]["get"]["parameters"]
    assert next(each for each in parameters if each["name"] == "limit")["schema"]["default"] == (
        adapt.DEFAULT_ORDER_LIST_LIMIT
    )
    full = [summary(f"O{index}") for index in range(adapt.DEFAULT_ORDER_LIST_LIMIT)]
    assert adapt.to_order_page({"orders": full}, 0, None).next_cursor == "200"
    assert adapt.to_order_page({"orders": full[1:]}, 0, None).next_cursor is None
    assert adapt.to_order_page({"orders": []}, 400, None).next_cursor is None


def test_a_page_of_orders_uses_the_limit_asked_and_counts_the_orders_it_leaves_out() -> None:
    assert adapt.to_order_page({"orders": [summary("A"), summary("B")]}, 4, 2).next_cursor == "6"
    assert adapt.to_order_page({"orders": [summary("A")]}, 4, 2).next_cursor is None
    mixed = adapt.to_order_page({"orders": [summary("A"), summary("B", "liquidity")]}, 0, 2)
    assert ([each.id for each in mixed.data], mixed.next_cursor) == (["A"], "2")


# --- malformed values: the same model as TypeScript -------------------------------------------------------------------


def test_formats_a_refund_amount_only_with_decimals_from_0_to_255() -> None:
    for name in ("too-large", "negative", "fraction"):
        recovery = bad(f"recovery-asset-decimals-{name}").refund_recovery
        assert recovery is not None
        assert (recovery.phase, recovery.symbol, recovery.amount) == ("address_required", "BTC", None)


def test_reads_a_malformed_notice_as_unknown_and_a_minimum_it_cannot_read_as_none() -> None:
    for name in ("notice-minimum-null", "paused-minimum-null"):
        notice = bad(name).notice
        assert (notice.type, notice.minimum) == ("below_minimum", None)
    for name in ("notice-empty", "notice-text", "processing-notice-empty", "paused-no-reason"):
        assert bad(name).notice.type == "unknown"
    assert bad("confirmations-null").deposit.confirmations is None
    assert [form.kind for form in bad("address-form-without-kind").deposit.address_forms] == ["transparent"]
    assert bad("delivered-token-partial").swap.received is None


def test_an_empty_string_is_a_value_not_a_missing_one_as_with_typescripts_nullish_operator() -> None:
    # `txIn: ""` is stated: the deposit hash is not taken from `depositTxHash` instead.
    assert bad("bridge-missing-fields").transactions == ()
    # `toAddress: ""` is stated: the destination is not used instead.
    assert bad("coinflip-empty-address").recipient is None


def test_reads_settlement_decimals_written_as_a_float_as_javascript_does() -> None:
    wire = copy.deepcopy(next(case["wire"] for case in FIXTURE["orders"] if case["name"] == "bridge-withdraw-settled"))
    for part in ("input", "output", "fee"):
        wire["bridgeSettlement"][part]["decimals"] = 12.0
    settled = adapt.to_order(wire)
    assert isinstance(settled, BridgeOrder)
    assert settled.bridge.to is not None
    assert (settled.bridge.to.asset.decimals, settled.bridge.to.formatted) == (12, "1.225")
    assert isinstance(settled.bridge.to.asset.decimals, int)
    # Decimals that are not an integer from 0 to 255 fail the read, as in TypeScript.
    for decimals in (12.5, 256, "12", True):
        wire["bridgeSettlement"]["output"]["decimals"] = decimals
        with pytest.raises(ValueError, match="decimals must be an integer from 0 to 255"):
            adapt.to_order(wire)


def test_models_are_immutable_and_hashable_with_tuples_for_sequences() -> None:
    current = order("swap-completed-full")
    assert isinstance(current, SwapOrder)
    assert isinstance(current.transactions, tuple)
    assert isinstance(current.swap.route, tuple)
    assert current.swap.execution is not None
    assert isinstance(current.swap.execution.fills, tuple)
    assert hash(current) == hash(order("swap-completed-full"))
    assert len({current, order("swap-completed-full")}) == 1
    with pytest.raises(ValidationError):
        current.id = "other"  # type: ignore[misc]
    page = Page[int](data=[1, 2], next_cursor=None)
    assert page.data == (1, 2)
    assert hash(page) == hash(Page[int](data=(1, 2), next_cursor=None))

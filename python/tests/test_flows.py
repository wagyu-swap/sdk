from __future__ import annotations

import asyncio
import json
import pathlib
from collections.abc import Callable
from decimal import Decimal
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from wagyu_sdk import (
    CHAINS,
    MIN_POLL_INTERVAL,
    AsyncWagyu,
    Wagyu,
    WagyuApiError,
    WagyuConnectionError,
    WagyuDepositAddressError,
    WagyuError,
    WagyuReadBackError,
    WagyuResponseValidationError,
    chain_by_id,
    format_units,
    is_native_token,
    parse_units,
    transaction_url,
)
from wagyu_sdk.types import SwapOrder

from .conftest import FakeApi, respond

FIXTURE = json.loads(
    (pathlib.Path(__file__).resolve().parents[2] / "packages" / "sdk" / "test" / "v2-orders.json").read_text()
)
CHAIN_VECTORS = json.loads(
    (pathlib.Path(__file__).resolve().parents[2] / "packages" / "sdk" / "test" / "vectors" / "chains.json").read_text()
)
"""The cases the TypeScript SDK tests too."""


def wire(name: str) -> dict[str, Any]:
    return next(case["wire"] for case in FIXTURE["orders"] if case["name"] == name)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """A fake clock for the sync client: sleeping moves it forward. Holds the waits after the current time."""
    now = [0.0]

    def fake_sleep(seconds: float) -> None:
        now[0] += seconds
        now.append(seconds)

    monkeypatch.setattr("wagyu_sdk._sync_client._sleep", fake_sleep)
    monkeypatch.setattr("wagyu_sdk._sync_client.time", SimpleNamespace(monotonic=lambda: now[0]))
    return now


# --- orders ---------------------------------------------------------------------------------------------------------


def test_reads_each_product_from_its_own_route_by_prefix(api: FakeApi) -> None:
    api.queue(
        respond(wire("swap-awaiting")), respond(wire("bridge-withdraw-awaiting")), respond(wire("coinflip-awaiting"))
    )
    wagyu = Wagyu(http_client=api.client())
    assert wagyu.orders.get("SWAWAITING", session_id="s").type == "swap"
    assert wagyu.orders.get("wd_EXAMPLE1", recipient="4A").type == "bridge"
    assert wagyu.orders.get("cf_EXAMPLE1", session_id="s").type == "coinflip"
    assert [r.url.path for r in api.requests] == [
        "/v2/swaps/SWAWAITING",
        "/v2/bridges/wd_EXAMPLE1",
        "/v2/coinflips/cf_EXAMPLE1",
    ]
    assert api.requests[1].url.params["verify"] == "4A"


def test_reads_an_id_without_prefix_as_a_bridge_when_not_a_swap_then_remembers(api: FakeApi) -> None:
    api.queue(
        respond({"code": "not_found", "error": "Not found."}, 404),
        respond(wire("bridge-deposit-completed")),
        respond(wire("bridge-deposit-completed")),
    )
    wagyu = Wagyu(http_client=api.client())
    assert wagyu.orders.get("OLDBRIDGE", session_id="s").type == "bridge"
    wagyu.orders.get("OLDBRIDGE", session_id="s")
    assert [r.url.path for r in api.requests] == [
        "/v2/swaps/OLDBRIDGE",
        "/v2/bridges/OLDBRIDGE",
        "/v2/bridges/OLDBRIDGE",
    ]


def test_watch_yields_each_change_once_every_30_seconds_until_final(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(
        respond(wire("swap-awaiting")),
        respond(wire("swap-awaiting")),
        respond(wire("swap-processing-confirming")),
        respond(wire("swap-failed")),
        respond(wire("swap-completed")),
    )
    seen = [order.status for order in Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s")]
    assert seen == ["awaiting_deposit", "processing", "failed", "completed"]
    assert no_sleep == [MIN_POLL_INTERVAL] * 4


async def test_wait_returns_the_final_order_and_reports_every_update(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond(wire("bridge-deposit-processing-confirming")), respond(wire("bridge-deposit-refunded")))
    updates: list[str] = []
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        done = await wagyu.orders.wait("dep_EXAMPLE1", session_id="s", on_update=lambda o: updates.append(o.status))
    assert (done.status, done.final) == ("refunded", True)
    assert updates == ["processing", "refunded"]


def test_wait_stops_after_max_wait_with_the_last_read_even_when_not_final(
    api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [0.0]

    def fake_sleep(seconds: float) -> None:
        clock[0] += seconds

    monkeypatch.setattr("wagyu_sdk._sync_client._sleep", fake_sleep)
    monkeypatch.setattr("wagyu_sdk._sync_client.time", SimpleNamespace(monotonic=lambda: clock[0]))
    api.queue(respond(wire("swap-awaiting")), respond(wire("swap-awaiting")), respond(wire("swap-awaiting")))
    done = Wagyu(http_client=api.client()).orders.wait("SW1", session_id="s", max_wait=2 * MIN_POLL_INTERVAL)
    assert (done.status, done.final, len(api.requests)) == ("awaiting_deposit", False, 3)


def test_wait_keeps_polling_through_transient_failures_honoring_a_longer_retry_after(
    api: FakeApi, no_sleep: list[float]
) -> None:
    api.queue(
        respond(wire("swap-awaiting")),
        httpx.ConnectError("refused"),
        respond({"code": "unavailable", "error": "down"}, 503),
        respond({"code": "rate_limited", "error": "slow down"}, 429, {"retry-after": "90"}),
        respond(wire("swap-completed")),
    )
    done = Wagyu(http_client=api.client(), max_retries=0).orders.wait("SW1", session_id="s")
    assert (done.status, done.final) == ("completed", True)
    assert no_sleep == [MIN_POLL_INTERVAL, MIN_POLL_INTERVAL, MIN_POLL_INTERVAL, 90.0]


async def test_the_async_watch_keeps_polling_through_an_outage(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503), respond(wire("swap-completed")))
    async with AsyncWagyu(http_client=api.async_client(), max_retries=0) as wagyu:
        seen = [each.status async for each in wagyu.orders.watch("SW1", session_id="s")]
    assert seen == ["completed"]


def test_wait_still_raises_an_error_that_is_not_transient(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond(wire("swap-awaiting")), respond({"code": "not_found", "error": "gone"}, 404))
    with pytest.raises(WagyuApiError, match="gone"):
        Wagyu(http_client=api.client()).orders.wait("SW1", session_id="s")


def test_wait_raises_the_transient_error_when_no_read_succeeds_before_the_deadline(
    api: FakeApi, clock: list[float]
) -> None:
    api.queue(httpx.ConnectError("refused"), httpx.ConnectError("refused"))
    with pytest.raises(WagyuConnectionError):
        Wagyu(http_client=api.client(), max_retries=0).orders.wait("SW1", session_id="s", max_wait=MIN_POLL_INTERVAL)
    assert len(api.requests) == 2


def test_refuses_to_poll_faster_than_the_api_allows(api: FakeApi) -> None:
    with pytest.raises(ValueError, match="at least 30"):
        list(Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s", interval=5))


def test_deposit_returns_at_once_when_the_address_is_there(api: FakeApi) -> None:
    api.queue(respond(wire("bridge-withdraw-awaiting")))
    deposit = Wagyu(http_client=api.client()).orders.deposit("wd_EXAMPLE1", session_id="s")
    assert deposit.address == "0x5f0000000000000000000000000000000000c0de"


async def test_deposit_reads_again_every_30_seconds_until_ready(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(
        respond(wire("bridge-withdraw-no-address-yet")),
        respond(wire("bridge-withdraw-empty-address")),
        respond(wire("bridge-withdraw-awaiting")),
    )
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        deposit = await wagyu.orders.deposit("wd_EXAMPLE1", session_id="s")
    assert deposit.address == "0x5f0000000000000000000000000000000000c0de"
    assert no_sleep == [MIN_POLL_INTERVAL, MIN_POLL_INTERVAL]


def test_deposit_raises_when_the_address_is_not_ready_within_max_wait(api: FakeApi, clock: list[float]) -> None:
    api.queue(respond(wire("bridge-withdraw-no-address-yet")), respond(wire("bridge-withdraw-no-address-yet")))
    with pytest.raises(
        WagyuDepositAddressError, match=r"deposit address of wd_EXAMPLE1 was not ready within 30\.0 s"
    ) as caught:
        Wagyu(http_client=api.client()).orders.deposit("wd_EXAMPLE1", session_id="s", max_wait=MIN_POLL_INTERVAL)
    assert isinstance(caught.value, WagyuError)
    assert (caught.value.reason, caught.value.operation) == ("max_wait", None)
    assert caught.value.order is not None
    assert (caught.value.order.id, caught.value.order.deposit.address) == ("wd_EXAMPLE1", None)
    assert len(api.requests) == 2


async def test_deposit_keeps_polling_through_an_outage(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(
        respond(wire("bridge-withdraw-no-address-yet")),
        respond({"code": "unavailable", "error": "down"}, 503),
        respond(wire("bridge-withdraw-awaiting")),
    )
    async with AsyncWagyu(http_client=api.async_client(), max_retries=0) as wagyu:
        deposit = await wagyu.orders.deposit("wd_EXAMPLE1", session_id="s", max_wait=10 * MIN_POLL_INTERVAL)
    assert deposit.address == "0x5f0000000000000000000000000000000000c0de"


@pytest.mark.parametrize("state", ["expired", "failed", "refunded", "completed"])
def test_deposit_stops_on_an_order_that_ended(api: FakeApi, state: str) -> None:
    api.queue(respond({**wire(f"bridge-withdraw-{state}"), "xmr1DepositAddress": None}))
    with pytest.raises(WagyuDepositAddressError, match="do not send") as caught:
        Wagyu(http_client=api.client()).orders.deposit("wd_EXAMPLE1", session_id="s")
    assert caught.value.reason == "order_ended"
    assert caught.value.order is not None
    assert caught.value.order.status == state


@pytest.mark.parametrize(
    ("name", "order_id"), [("bridge-withdraw-expired", "wd_EXAMPLE1"), ("swap-expired", "SWEXPIRED")]
)
def test_deposit_never_hands_out_the_old_address_of_an_order_that_ended(api: FakeApi, name: str, order_id: str) -> None:
    api.queue(respond(wire(name)))
    with pytest.raises(WagyuDepositAddressError, match="do not send") as caught:
        Wagyu(http_client=api.client()).orders.deposit(order_id, session_id="s")
    assert caught.value.reason == "order_ended"
    assert caught.value.order is not None
    assert caught.value.order.id == order_id


def test_takes_the_order_returned_by_create(api: FakeApi) -> None:
    created = {**wire("swap-awaiting"), "sessionId": "owner-session"}
    api.queue(respond(created), respond(wire("swap-awaiting")), respond({"ok": True}), respond(wire("swap-awaiting")))
    wagyu = Wagyu(http_client=api.client())
    order = wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    wagyu.orders.get(order)
    wagyu.orders.set_refund_address(order, "bc1qrefund")
    assert [r.headers.get("x-session-id") for r in api.requests] == [
        None,
        "owner-session",
        "owner-session",
        "owner-session",
    ]


def test_a_write_returns_the_order(api: FakeApi) -> None:
    api.queue(respond({"ok": True}), respond(wire("swap-processing-confirming")))
    order = Wagyu(http_client=api.client()).orders.set_refund_address("SW1", "bc1qrefund", session_id="s")
    assert order.status == "processing"
    assert api.body(0) == {"refundAddress": "bc1qrefund"}
    assert [r.method for r in api.requests] == ["PUT", "GET"]


def test_set_refund_address_exposes_the_address_the_answer_echoes_next_to_the_order_read_back(api: FakeApi) -> None:
    api.queue(
        respond({"ok": True, "refundAddress": "bc1qrefund"}),
        respond(wire("swap-processing-confirming")),
        respond({"ok": True}),
        respond(wire("swap-processing-confirming")),
    )
    wagyu = Wagyu(http_client=api.client())
    order = wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s")
    assert isinstance(order, SwapOrder)
    assert (order.saved_refund_address, order.id, order.status) == ("bc1qrefund", "SWPROCESSI", "processing")
    # An answer that does not echo it states none.
    assert wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s").saved_refund_address is None


def test_a_create_whose_response_is_not_a_swap_fails_and_still_names_the_order_it_created(api: FakeApi) -> None:
    created = {**wire("swap-awaiting"), "sessionId": "owner-session", "product": "bridge"}
    api.queue(respond(created))
    with pytest.raises(WagyuResponseValidationError) as caught:
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    assert caught.value.operation == "createSwapOrder"
    assert (caught.value.created_order_id, caught.value.created_session_id) == (created["orderId"], "owner-session")


def test_a_created_swap_whose_expected_output_cannot_be_formatted_fails_and_still_names_the_order(api: FakeApi) -> None:
    created = {**wire("swap-awaiting"), "sessionId": "owner-session", "product": "swap", "toTokenDecimals": 37}
    api.queue(respond(created))
    with pytest.raises(WagyuResponseValidationError, match="without readable decimals") as caught:
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    assert caught.value.operation == "createSwapOrder"
    assert (caught.value.created_order_id, caught.value.created_session_id) == (created["orderId"], "owner-session")


Write = Callable[..., Any]

WRITES: list[tuple[str, Write, str, str]] = [
    (
        "set_refund_address",
        lambda wagyu, **kw: wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s", **kw),
        "PUT /v2/orders/SW1/refund-address",
        "the refund address of SW1 was saved, but the order could not be read back: ",
    ),
    (
        "set_payout_address",
        lambda wagyu, **kw: wagyu.orders.set_payout_address("SW1", "4Anewpayout", session_id="s", **kw),
        "PUT /v2/orders/SW1/payout-address",
        "the payout address of SW1 was saved, but the order could not be read back: ",
    ),
    (
        "continue_with_deposit",
        lambda wagyu, **kw: wagyu.orders.continue_with_deposit("SW1", session_id="s", **kw),
        "POST /v2/orders/SW1/deposit-wait/close",
        "SW1 continues with the amount that arrived, but the order could not be read back: ",
    ),
]
WRITE_IDS = [name for name, *_ in WRITES]
WRITE_OPERATIONS = {
    "set_refund_address": "submitRefundAddress",
    "set_payout_address": "submitPayoutAddress",
    "continue_with_deposit": "continueOnArrivedDeposit",
}


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_sends_once_then_reads_the_order_back(
    api: FakeApi, name: str, write: Write, route: str, saved: str
) -> None:
    api.queue(respond({"ok": True}), respond(wire("swap-processing-confirming")))
    order = write(Wagyu(http_client=api.client()))
    assert order.status == "processing"
    assert [f"{r.method} {r.url.path}" for r in api.requests] == [route, "GET /v2/swaps/SW1"]


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_retries_its_read_back_like_any_read(
    api: FakeApi, no_sleep: list[float], name: str, write: Write, route: str, saved: str
) -> None:
    outage = {"code": "unavailable", "error": "down"}
    api.queue(respond({"ok": True}), respond(outage, 503), respond(outage, 503))
    api.queue(respond(wire("swap-processing-confirming")))
    assert write(Wagyu(http_client=api.client())).status == "processing"
    assert [r.method for r in api.requests][1:] == ["GET", "GET", "GET"]


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_says_it_was_applied_when_only_the_read_back_fails(
    api: FakeApi, name: str, write: Write, route: str, saved: str
) -> None:
    api.queue(respond({"ok": True}), httpx.ConnectError("refused"))
    with pytest.raises(WagyuError) as caught:
        write(Wagyu(http_client=api.client()), options={"max_retries": 0})
    # A WagyuReadBackError: code that retries connection or API errors does not send the write again.
    assert type(caught.value) is WagyuReadBackError
    assert str(caught.value).startswith(saved)
    assert str(caught.value).endswith("refused")
    assert isinstance(caught.value.__cause__, WagyuConnectionError)
    assert (caught.value.operation, caught.value.outcome_unknown) == (WRITE_OPERATIONS[name], False)
    assert caught.value.request_id is None
    assert len(api.requests) == 2


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_sends_the_calls_headers_and_key_with_the_write_only_not_the_read_back(
    api: FakeApi, name: str, write: Write, route: str, saved: str
) -> None:
    api.queue(respond({"ok": True}), respond(wire("swap-processing-confirming")))
    write(
        Wagyu(http_client=api.client(), integrator_key="ik_client"),
        options={"headers": {"x-trace": "t1"}, "integrator_key": "ik_call"},
    )
    assert [(r.headers.get("x-trace"), r.headers.get("x-integrator-key")) for r in api.requests] == [
        ("t1", "ik_call"),
        (None, "ik_client"),
    ]


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_names_the_api_error_of_a_failed_read_back(
    api: FakeApi, name: str, write: Write, route: str, saved: str
) -> None:
    forbidden = {"code": "forbidden", "error": "Not your order."}
    api.queue(respond({"ok": True}), respond(forbidden, 403, {"x-request-id": "req_00000000000000000000000002"}))
    with pytest.raises(WagyuError) as caught:
        write(Wagyu(http_client=api.client()))
    assert type(caught.value) is WagyuReadBackError
    assert str(caught.value) == f"{saved}Not your order. (forbidden)"
    assert isinstance(caught.value.__cause__, WagyuApiError)
    # The read's request id: the read is the request that failed.
    assert caught.value.request_id == "req_00000000000000000000000002"


@pytest.mark.parametrize(("name", "write", "route", "saved"), WRITES, ids=WRITE_IDS)
def test_each_write_raises_its_own_error_when_the_write_fails(
    api: FakeApi, name: str, write: Write, route: str, saved: str
) -> None:
    api.queue(respond({"code": "conflict", "error": "Not now."}, 409))
    with pytest.raises(WagyuApiError, match="Not now"):
        write(Wagyu(http_client=api.client()))
    assert len(api.requests) == 1


async def test_a_cancelled_read_back_is_cancelled_not_turned_into_a_wagyu_error(api: FakeApi) -> None:
    def cancel(request: httpx.Request) -> httpx.Response:
        raise asyncio.CancelledError

    api.queue(respond({"ok": True}), cancel)
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        with pytest.raises(asyncio.CancelledError):
            await wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s")
    assert len(api.requests) == 2


async def test_the_async_write_says_it_was_applied_when_only_the_read_back_fails(api: FakeApi) -> None:
    api.queue(respond({"ok": True}), httpx.ConnectError("refused"))
    async with AsyncWagyu(http_client=api.async_client(), max_retries=0) as wagyu:
        with pytest.raises(WagyuError, match=r"^the refund address of SW1 was saved") as caught:
            await wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s")
    assert isinstance(caught.value, WagyuReadBackError)
    assert not isinstance(caught.value, WagyuConnectionError)


def test_watch_yields_a_change_of_what_arrived_the_payout_the_refund_the_reason_or_the_rewards(
    api: FakeApi, no_sleep: list[float]
) -> None:
    base = wire("swap-refund-requested-token")
    recovery = base["refundRecovery"]
    moved = {**recovery, "phase": "in_progress"}
    elsewhere = {**moved, "destination": {"address": "0xother", "source": "customer"}}
    nothing = {"wagyuEarned": 0, "wagyuBonusEarned": 0, "wagyuTotalEarned": 0}
    reads: list[dict[str, Any]] = [
        base,
        base,
        {**base, "refundRecovery": moved},
        {**base, "refundRecovery": elsewhere},
        {**base, "refundRecovery": {**elsewhere, "amountAtomic": "597000000"}},
        {**base, "refundRecovery": None, "observedDepositAmount": "600000"},
        {**base, "refundRecovery": None, "observedDepositAmount": "600000", "fundedExpectedOutput": "774000000000"},
        {**base, "refundRecovery": None, "rewards": {**nothing, "status": "pending"}},
        {**base, "refundRecovery": None, "rewards": {**nothing, "status": "earned"}},
        {**base, "refundRecovery": None, "customerState": {"kind": "failed"}, "errorMessage": "First reason."},
        {**base, "refundRecovery": None, "customerState": {"kind": "failed"}, "errorMessage": "Second reason."},
        wire("swap-completed"),
    ]
    api.queue(*(respond(each) for each in reads))
    seen = list(Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s"))
    assert len(api.requests) == len(reads)
    # Every read but the repeated first one is a change the customer can see.
    assert len(seen) == len(reads) - 1
    assert [each.failure_reason for each in seen][-3:] == ["First reason.", "Second reason.", None]


def test_watch_yields_a_new_confirmation_count_and_a_new_transaction(api: FakeApi, no_sleep: list[float]) -> None:
    confirming = {
        **wire("swap-refund-requested-token"),
        "refundRecovery": None,
        "customerState": {"kind": "processing", "stage": "confirming"},
        "requiredConfirmations": 2,
    }
    reads: list[dict[str, Any]] = [
        {**confirming, "confirmations": 0},
        {**confirming, "confirmations": 0},
        {**confirming, "confirmations": 1},
        {**confirming, "confirmations": 1, "depositTxHash": "0x" + "ab" * 32},
        wire("swap-completed"),
    ]
    api.queue(*(respond(each) for each in reads))
    seen = list(Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s"))
    assert len(seen) == len(reads) - 1
    confirmations = [each.deposit.confirmations.received if each.deposit.confirmations else None for each in seen]
    assert confirmations[:3] == [0, 1, 1]
    assert [len(each.transactions) for each in seen][:3] == [0, 0, 1]


def test_a_watch_never_ends_on_a_state_this_version_does_not_know_max_wait_bounds_it(
    api: FakeApi, clock: list[float]
) -> None:
    unknown = {**wire("swap-completed"), "customerState": {"kind": "on_hold"}}
    api.queue(respond(unknown), respond(unknown), respond(unknown))
    done = Wagyu(http_client=api.client()).orders.wait("SW1", session_id="s", max_wait=2 * MIN_POLL_INTERVAL)
    assert (done.status, done.final, len(api.requests)) == ("processing", False, 3)


def test_delete_sends_the_owner_session_once_and_forgets_the_order(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond(wire("bridge-deposit-completed")), respond({"ok": True}))
    api.queue(
        respond({"code": "not_found", "error": "gone"}, 404), respond({"code": "not_found", "error": "gone"}, 404)
    )
    wagyu = Wagyu(http_client=api.client())
    wagyu.orders.get("OLDBRIDGE", session_id="s")  # remembered as a bridge order
    wagyu.orders.delete("OLDBRIDGE", session_id="s")
    with pytest.raises(WagyuApiError):
        wagyu.orders.get("OLDBRIDGE", session_id="s")
    # Forgotten: the next read tries the swap route first again, then the bridge route.
    assert [f"{r.method} {r.url.path}" for r in api.requests] == [
        "GET /v2/swaps/OLDBRIDGE",
        "DELETE /v2/orders/OLDBRIDGE",
        "GET /v2/swaps/OLDBRIDGE",
        "GET /v2/bridges/OLDBRIDGE",
    ]
    assert api.requests[1].headers["x-session-id"] == "s"
    assert api.body(1) == {}


def test_delete_is_never_resent(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503))
    with pytest.raises(WagyuApiError):
        Wagyu(http_client=api.client()).orders.delete("SW1", session_id="s")
    assert (len(api.requests), no_sleep) == (1, [])


def test_per_call_options_override_the_clients_settings(api: FakeApi, no_sleep: list[float]) -> None:
    outage = {"code": "unavailable", "error": "down"}
    api.queue(respond(outage, 503), respond(outage, 503), respond(outage, 503), respond(outage, 503))
    wagyu = Wagyu(http_client=api.client(), max_retries=0)
    with pytest.raises(WagyuApiError):
        wagyu.swaps.terms(options={"max_retries": 2})
    assert len(api.requests) == 3
    with pytest.raises(WagyuApiError):
        wagyu.swaps.terms()
    assert len(api.requests) == 4
    seen: list[object] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request.extensions["timeout"])
        return respond({})

    api.queue(record, record)
    wagyu.raw.request("getSwapTerms", options={"timeout": 1.5})
    Wagyu(http_client=api.client(), timeout=7).raw.request("getSwapTerms")
    assert seen == [
        {"connect": 1.5, "read": 1.5, "write": 1.5, "pool": 1.5},
        {"connect": 7, "read": 7, "write": 7, "pool": 7},
    ]


def test_reads_a_twap_and_its_slices(api: FakeApi) -> None:
    api.queue(respond(wire("swap-completed-full")))
    order = Wagyu(http_client=api.client()).orders.get("SWFULL", session_id="s")
    assert isinstance(order, SwapOrder)
    execution = order.swap.execution
    assert execution is not None
    assert execution.twap is not None
    twap = execution.twap
    assert (twap.status, twap.side, twap.filled_percent, twap.slices_completed, twap.slices_total) == (
        "completed",
        "buy",
        100,
        4,
        4,
    )
    assert (twap.started_at, twap.completed_at, twap.expected_complete_at) == (
        "2026-11-27T12:00:00.000Z",
        "2026-11-27T13:00:00.000Z",
        None,
    )


# --- points ---------------------------------------------------------------------------------------------------------

POINTS = {
    "address": "0x8a1c00000000000000000000000000000000b1d9",
    "volumeUsd": 2500,
    "eligibleOrderVolumeUsd": 2400.5,
    "bonusVolumeUsd": 100,
    "wagyu": 2750.25,
    "rank": 12,
    "tradeCount": 3,
    "lastOrderAt": "2026-11-27T12:00:00.000Z",
    "formula": {"pointsPerUsd": 1, "label": "example"},
}


def test_reads_an_addresss_points_from_the_public_route_without_a_session(api: FakeApi) -> None:
    api.queue(respond(POINTS))
    points = Wagyu(http_client=api.client()).points.get("0x8a1c00000000000000000000000000000000b1d9")
    assert (points.total, points.rank, points.order_count, points.eligible_volume_usd) == ("2750.25", 12, 3, "2400.5")
    assert (points.volume_usd, points.bonus_volume_usd, points.points_per_usd) == ("2500", "100", "1")
    assert points.formula_label == "example"
    assert points.last_order_at == "2026-11-27T12:00:00.000Z"
    assert api.requests[0].method == "GET"
    assert api.requests[0].url.path == "/v2/points/0x8a1c00000000000000000000000000000000b1d9"
    assert "x-session-id" not in api.requests[0].headers


def test_points_fail_the_read_cleanly_when_the_order_count_is_not_an_integer(api: FakeApi) -> None:
    api.queue(respond({**POINTS, "rank": 1.5, "tradeCount": 2.5}))
    with pytest.raises(WagyuResponseValidationError) as caught:
        Wagyu(http_client=api.client()).points.get("a1")
    assert caught.value.operation == "getPoints"


async def test_the_async_client_reads_points_and_encodes_the_address(api: FakeApi) -> None:
    api.queue(respond({**POINTS, "address": "a/b"}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        points = await wagyu.points.get("a/b")
    assert points.address == "a/b"
    assert api.requests[0].url.raw_path == b"/v2/points/a%2Fb"


def test_bridge_quote_sends_the_sender_so_it_shows_that_senders_fee(api: FakeApi) -> None:
    api.queue(
        respond(
            {
                "asset": "xmr",
                "direction": "withdraw",
                "grossAtomic": "10",
                "netAtomic": "10",
                "feeAtomic": None,
                "flatFeeAtomic": None,
                "percentFeeAtomic": None,
                "feePercent": 0,
                "minimumAtomic": "1",
                "belowMinimum": False,
            }
        )
    )
    quote = Wagyu(http_client=api.client()).bridges.quote(
        asset="xmr", direction="withdraw", amount="10", sender_address="0xmarketmaker"
    )
    assert quote.fee_bps == 0
    assert quote.from_.asset.symbol == "HXMR"
    assert quote.to is not None
    assert quote.to.asset.symbol == "XMR"
    assert api.requests[0].url.params["senderAddress"] == "0xmarketmaker"


# --- paging ---------------------------------------------------------------------------------------------------------


def token(symbol: str) -> dict[str, Any]:
    return {"address": symbol, "symbol": symbol, "decimals": 6, "chainId": 1, "name": symbol, "logoURI": ""}


def test_a_list_returns_one_page_or_every_item(api: FakeApi) -> None:
    first = respond({"tokens": [token("A"), token("B")], "total": 3, "nextOffset": 2})
    api.queue(first, respond({"tokens": [token("A"), token("B")], "total": 3, "nextOffset": 2}))
    api.queue(respond({"tokens": [token("C")], "total": 3}))
    wagyu = Wagyu(http_client=api.client())
    page = wagyu.swaps.tokens(q="x").page()
    symbols = [t.symbol for t in wagyu.swaps.tokens(q="x")]
    assert ([t.symbol for t in page.data], page.next_cursor) == (["A", "B"], "2")
    assert symbols == ["A", "B", "C"]
    assert [r.url.params.get("offset") for r in api.requests] == [None, None, "2"]
    assert api.requests[0].url.params["direction"] == "from"


async def test_an_async_list_is_awaited_for_a_page_or_looped_over(api: FakeApi) -> None:
    api.queue(respond({"tokens": [token("A")], "total": 2, "nextOffset": 1}))
    api.queue(respond({"tokens": [token("A")], "total": 2, "nextOffset": 1}), respond({"tokens": [token("B")]}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        page = await wagyu.swaps.tokens(q="x")
        symbols = [t.symbol async for t in wagyu.swaps.tokens(q="x")]
    assert (len(page.data), symbols) == (1, ["A", "B"])


async def test_orders_all_pages_until_a_short_page(api: FakeApi) -> None:
    def summary(order_id: str) -> dict[str, Any]:
        return {"orderId": order_id, "product": "swap", "status": "completed", "chainId": 0, "toAddress": None,
                "depositAddress": None, "createdAt": None, "updatedAt": None}  # fmt: skip

    api.queue(respond({"orders": [summary("1"), summary("2")]}), respond({"orders": [summary("3")]}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        ids = [o.id async for o in wagyu.orders.list(session_id="s", limit=2)]
    assert ids == ["1", "2", "3"]
    assert [r.url.params["offset"] for r in api.requests] == ["0", "2"]


def test_orders_page_with_the_contracts_default_size_when_no_limit_is_set(api: FakeApi) -> None:
    def summary(order_id: str, product: str = "swap") -> dict[str, Any]:
        return {"orderId": order_id, "product": product, "status": "completed", "chainId": 0, "toAddress": None,
                "depositAddress": None, "createdAt": None, "updatedAt": None}  # fmt: skip

    full = [summary(f"A{index}") for index in range(200)]
    api.queue(respond({"orders": full}), respond({"orders": [summary("B"), summary("C", "liquidity")]}))
    ids = [each.id for each in Wagyu(http_client=api.client()).orders.list(session_id="s")]
    # The last page is short: no third request. An order of a product this version does not know is left out.
    assert (len(ids), ids[-1]) == (201, "B")
    assert [r.url.params["offset"] for r in api.requests] == ["0", "200"]
    assert "limit" not in api.requests[0].url.params
    api.queue(respond({"orders": [summary("D")]}))
    assert Wagyu(http_client=api.client()).orders.list(session_id="s").page().next_cursor is None


def test_fills_page_with_the_venues_cursor(api: FakeApi) -> None:
    fill = {"time": 0, "side": "Buy", "price": 1, "size": 2, "value": 2, "fee": 0, "feeToken": "USDC"}
    api.queue(respond({"fills": [fill], "status": "complete", "nextCursor": "c1"}))
    page = Wagyu(http_client=api.client()).orders.fills("SW1", session_id="s", cursor="c0").page()
    assert (page.data[0].side, page.data[0].price, page.next_cursor) == ("buy", "1", "c1")
    assert api.requests[0].url.params["before"] == "c0"


# --- amounts and chains ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("decimal", "decimals", "atomic"),
    [("0.01", 8, "1000000"), ("1", 12, "1000000000000"), ("0.5", 12, "500000000000"), ("123.456", 6, "123456000")],
)
def test_amounts_convert_exactly_both_ways(decimal: str, decimals: int, atomic: str) -> None:
    assert parse_units(decimal, decimals) == int(atomic)
    assert format_units(atomic, decimals) == decimal


def test_amounts_refuse_ints_floats_and_extra_precision() -> None:
    assert parse_units(Decimal("0.1"), 18) == 100000000000000000
    with pytest.raises(TypeError, match="float"):
        parse_units(0.1, 18)  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="int"):
        parse_units(1, 18)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="more than 8"):
        parse_units("0.000000001", 8)


def test_chains_by_name_and_id() -> None:
    assert CHAINS.bitcoin.id == 20_000_000_000_001
    assert chain_by_id(0) == CHAINS.monero


@pytest.mark.parametrize("case", CHAIN_VECTORS["transactionUrl"])
def test_transaction_url(case: dict[str, Any]) -> None:
    assert transaction_url(case["chainId"], case["txHash"]) == case["expected"]


@pytest.mark.parametrize("case", CHAIN_VECTORS["isNativeToken"])
def test_native_token_by_any_id_the_api_accepts(case: dict[str, Any]) -> None:
    assert is_native_token(case["chainId"], case["id"]) is case["expected"]


def test_parse_units_accepts_trailing_zeros_past_the_tokens_decimals() -> None:
    assert parse_units("1.5000000", 6) == 1_500_000
    assert parse_units(Decimal("1.000000") * Decimal("1.5"), 6) == 1_500_000
    assert parse_units("0.10", 1) == 1


SPLIT = [("<Monero address A>", 5000), ("<Monero address B>", 3000), ("<Monero subaddress C>", 2000)]


def created_wire(name: str) -> dict[str, Any]:
    return next(case["wire"] for case in FIXTURE["created"] if case["name"] == name)


def test_creates_a_split_delayed_swap_and_reads_its_payees_back(api: FakeApi) -> None:
    from wagyu_sdk.types import PayeeShare

    api.queue(respond(created_wire("created-swap-split-delayed")))
    order = Wagyu(http_client=api.client()).swaps.create(
        "BTC",
        "XMR",
        amount="0.01",
        payees=[PayeeShare(address=address, share_bps=share) for address, share in SPLIT],
        delivery_window_seconds=1800,
    )
    body = api.body()
    assert body["payees"] == [{"address": address, "shareBps": share} for address, share in SPLIT]
    assert body["delivery"] == {"windowSeconds": 1800}
    assert "toAddress" not in body
    assert [(payee.address, payee.share_bps) for payee in order.payees] == SPLIT
    assert order.recipient is not None
    assert order.recipient.address == "<Monero address A>"
    assert order.delivery is not None
    assert (order.delivery.window_seconds, order.delivery.start_seconds, order.delivery.send_by) == (1800, None, None)
    assert "autoDelete" not in body
    assert order.auto_delete is False


def test_creates_a_swap_with_auto_delete_and_the_created_order_states_it(api: FakeApi) -> None:
    api.queue(respond(created_wire("created-swap-auto-delete")))
    order = Wagyu(http_client=api.client()).swaps.create(
        "BTC", "XMR", amount="0.01", recipient="4Arecipient", delivery_window_seconds=1800, auto_delete=True
    )
    body = api.body()
    assert body["autoDelete"] is True
    assert body["delivery"] == {"windowSeconds": 1800}
    assert order.auto_delete is True
    # The create response does not echo where the window starts: a read states it.
    assert order.delivery is not None
    assert (order.delivery.window_seconds, order.delivery.start_seconds) == (1800, None)


def test_sends_auto_delete_false_when_asked_and_reads_it_back_as_the_owner_session_sees_it(api: FakeApi) -> None:
    api.queue(respond(created_wire("created-swap")), respond(wire("swap-auto-delete")))
    wagyu = Wagyu(http_client=api.client())
    created = wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient="4Arecipient", auto_delete=False)
    assert api.body()["autoDelete"] is False
    assert created.auto_delete is False
    assert wagyu.orders.get("SWAUTODELE", session_id="s").auto_delete is True


def test_reads_auto_delete_as_none_where_the_read_does_not_state_it(api: FakeApi) -> None:
    api.queue(
        respond(wire("swap-completed")), respond(wire("bridge-withdraw-awaiting")), respond(wire("coinflip-awaiting"))
    )
    wagyu = Wagyu(http_client=api.client())
    assert wagyu.orders.get("SWCOMPLETE", recipient="4A").auto_delete is None
    assert wagyu.orders.get("wd_EXAMPLE1", recipient="4A").auto_delete is None
    assert wagyu.orders.get("cf_EXAMPLE1", session_id="s").auto_delete is None


def test_reads_where_a_delivery_window_starts(api: FakeApi) -> None:
    api.queue(respond(wire("swap-delivery-start")), respond(wire("swap-delivery-start-zero")))
    wagyu = Wagyu(http_client=api.client())
    banded = wagyu.orders.get("SWDELIVERY", session_id="s").delivery
    assert banded is not None
    assert (banded.window_seconds, banded.start_seconds, banded.send_by) == (1800, 900, "2026-11-27T13:00:00.000Z")
    shortest = wagyu.orders.get("SWDELIVERY", session_id="s").delivery
    assert shortest is not None
    assert shortest.start_seconds == 0


def test_a_create_that_pays_one_address_sends_what_1_2_sent(api: FakeApi) -> None:
    api.queue(respond(created_wire("created-swap")))
    order = Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4Arecipient")
    body = api.body()
    assert body["toAddress"] == "4Arecipient"
    assert "payees" not in body
    assert "delivery" not in body
    assert [(payee.address, payee.share_bps, payee.received, payee.payout) for payee in order.payees] == [
        ("<Monero address>", 10_000, None, None)
    ]
    assert order.delivery is None


def test_refuses_a_create_with_both_or_neither_recipient_and_payees_before_any_request(api: FakeApi) -> None:
    from wagyu_sdk.types import PayeeShare

    swaps = Wagyu(http_client=api.client()).swaps
    payees = [PayeeShare(address="<A>", share_bps=10_000)]
    with pytest.raises(TypeError):
        swaps.create("BTC", "XMR", amount="0.01", recipient="4A", payees=payees)  # type: ignore[call-overload]
    with pytest.raises(TypeError):
        swaps.create("BTC", "XMR", amount="0.01")  # type: ignore[call-overload]
    assert api.requests == []


def test_quotes_a_split_with_its_limit_each_address_amount_and_the_delivery_windows(api: FakeApi) -> None:
    api.queue(
        respond(
            {
                "fromAmount": "1000000",
                "toAmount": "1290000000000",
                "fromAmountUsd": "600.50",
                "minDepositUsd": 100,
                "payees": {"maxCount": 10, "expected": ["645000000000", "387000000000", "258000000000"]},
                "delivery": {"windowsSeconds": [3600, 900, 1800]},
            }
        )
    )
    quote = Wagyu(http_client=api.client()).swaps.quote(
        "BTC", "XMR", amount="0.01", payee_shares_bps=(5000, 3000, 2000)
    )
    assert api.body()["payeeSharesBps"] == [5000, 3000, 2000]
    assert quote.payees.max_count == 10
    assert quote.payees.expected is not None
    assert [amount.formatted for amount in quote.payees.expected] == ["0.645", "0.387", "0.258"]
    assert quote.delivery is not None
    assert quote.delivery.windows_seconds == (900, 1800, 3600)


def test_a_quote_without_payees_or_delivery_pays_one_address_as_soon_as_it_can(api: FakeApi) -> None:
    api.queue(respond({"fromAmount": "1000000", "toAmount": "1290000000000"}))
    quote = Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="0.01")
    assert "payeeSharesBps" not in api.body()
    assert (quote.payees.max_count, quote.payees.expected, quote.delivery) == (1, None, None)


def test_sends_a_split_toward_a_token_as_any_split_and_reads_a_token_not_split_as_a_refusal(api: FakeApi) -> None:
    from wagyu_sdk.types import Asset, PayeeShare

    token = Asset(chain_id=42161, token="0x0000000000000000000000000000000000000001", symbol="TKN", decimals=18)
    listed = {"address": token.token, "symbol": "TKN", "decimals": 18, "chainId": 42161, "name": "Token", "logoURI": ""}
    api.queue(
        respond({"tokens": [{**listed, "priceUSD": "1"}], "total": 1}),
        respond(
            {
                "code": "invalid_request",
                "error": "This token cannot be split between payees on this route.",
                "reason": "split_token_unsupported",
                "param": "toToken",
                "maxPayees": 1,
            },
            status=400,
        ),
    )
    payees = [
        ("0x000000000000000000000000000000000000000a", 5000),
        ("0x000000000000000000000000000000000000000b", 5000),
    ]
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).swaps.create(
            "XMR",
            token,
            amount="1",
            refund_address="<Monero address>",
            payees=[PayeeShare(address=address, share_bps=share) for address, share in payees],
        )
    body = api.body(1)
    assert (body["toChainId"], body["toToken"]) == (42161, token.token)
    assert body["payees"] == [{"address": address, "shareBps": share} for address, share in payees]
    error = caught.value
    assert (error.operation, error.reason, error.param, error.max_payees) == (
        "createSwapOrder",
        "split_token_unsupported",
        "toToken",
        1,
    )


def test_passes_on_the_minimum_of_a_split_the_api_refuses_as_below_it(api: FakeApi) -> None:
    api.queue(respond({"code": "amount_below_minimum", "error": "Below the minimum", "minAmountUsd": 250}, status=400))
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="0.001", payee_shares_bps=[9600, 400])
    assert (caught.value.code, caught.value.min_amount_usd) == ("amount_below_minimum", 250)


def test_replaces_the_address_the_order_asks_for_by_its_position(api: FakeApi) -> None:
    api.queue(
        respond({"ok": True, "payoutAddress": "<new>"}),
        respond(wire("swap-split-action-payout-address")),
        respond({"ok": True, "payoutAddress": "<new>"}),
        respond(wire("swap-processing-confirming")),
    )
    orders = Wagyu(http_client=api.client()).orders
    asked = orders.set_payout_address("SW1", "<new>", position=2, session_id="s")
    assert api.body(0) == {"payoutAddress": "<new>", "position": 2}
    assert asked.payout_address_position == 2
    orders.set_payout_address("SW1", "<new>", session_id="s")
    assert api.body(2) == {"payoutAddress": "<new>"}


def test_tells_a_payee_reading_its_own_payment_that_the_deposit_is_the_payers(api: FakeApi) -> None:
    api.queue(respond(wire("swap-split-payee-read")))
    with pytest.raises(WagyuError) as caught:
        Wagyu(http_client=api.client()).orders.deposit("SW1", recipient="<Monero address B>")
    assert not isinstance(caught.value, WagyuDepositAddressError)
    assert len(api.requests) == 1


def test_watch_yields_when_a_payee_is_paid_or_the_delivery_time_changes(api: FakeApi, no_sleep: list[float]) -> None:
    owner = wire("swap-split-delayed-owner")
    sent_c = {**owner["payees"][2], "deliveredAtomic": None, "txHash": "d4" * 32}
    paid_c = {**sent_c, "deliveredAtomic": "258000000000"}
    api.queue(
        respond(owner),
        respond({**owner, "payees": [owner["payees"][0], owner["payees"][1], sent_c]}),
        respond({**owner, "payees": [owner["payees"][0], owner["payees"][1], paid_c]}),
        respond(
            {
                **owner,
                "payees": [owner["payees"][0], owner["payees"][1], paid_c],
                "delivery": {"windowSeconds": 1800, "sendBy": None},
            }
        ),
        respond(wire("swap-split-completed-owner")),
    )
    seen = [
        (
            order.payees[2].received.formatted if order.payees[2].received is not None else None,
            order.delivery.send_by if order.delivery is not None else None,
            order.status,
        )
        for order in Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s")
    ]
    assert seen == [
        (None, "2026-11-27T13:00:00.000Z", "processing"),
        (None, "2026-11-27T13:00:00.000Z", "processing"),
        ("0.258", "2026-11-27T13:00:00.000Z", "processing"),
        ("0.258", None, "processing"),
        ("0.258", None, "completed"),
    ]


def test_watch_yields_when_a_new_address_is_asked_for_another_payee_or_replaced(
    api: FakeApi, no_sleep: list[float]
) -> None:
    asked = wire("swap-split-action-payout-address")
    first, second, third = asked["payees"]

    def at_position(position: int) -> dict[str, Any]:
        return {
            **asked,
            "customerState": {"kind": "action_required", "action": "payout_address", "payeePosition": position},
        }

    api.queue(
        respond(at_position(2)),
        respond(at_position(1)),
        respond({**at_position(1), "payees": [first, {**second, "address": "<new Monero address B>"}, third]}),
        respond(wire("swap-completed")),
    )
    seen = [
        (order.payout_address_position, order.payees[1].address if len(order.payees) > 1 else None)
        for order in Wagyu(http_client=api.client()).orders.watch("SW1", session_id="s")
    ]
    assert seen == [
        (2, "<Monero address B>"),
        (1, "<Monero address B>"),
        (1, "<new Monero address B>"),
        (None, None),
    ]


def test_fails_the_read_of_a_split_order_whose_payee_states_no_address(api: FakeApi) -> None:
    order = wire("swap-split-delayed-owner")
    api.queue(respond({**order, "payees": [{"shareBps": 5000, "deliveredAtomic": None}, *order["payees"][1:]]}))
    with pytest.raises(WagyuResponseValidationError):
        Wagyu(http_client=api.client()).orders.get("SW1", session_id="s")

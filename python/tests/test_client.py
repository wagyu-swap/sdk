from __future__ import annotations

import asyncio
import io
import json
import logging
import pathlib
import pickle
import subprocess
import sys
import time
from decimal import Decimal
from email.utils import formatdate
from importlib import metadata
from typing import Any

import httpx
import pytest

from wagyu_sdk import (
    DEFAULT_BASE_URL,
    AsyncWagyu,
    Wagyu,
    WagyuApiError,
    WagyuConnectionError,
    WagyuDepositAddressError,
    WagyuError,
    WagyuReadBackError,
    WagyuResponseValidationError,
    WagyuTimeoutError,
    WagyuTokenError,
    __version__,
    _base,
    format_units,
    parse_units,
)
from wagyu_sdk import _adapt as adapt
from wagyu_sdk._adapt import chain_id_of
from wagyu_sdk._base import OrderTypes, is_retry_safe, logger
from wagyu_sdk._money import add_decimals, compare_decimals, number_to_decimal, round_decimal
from wagyu_sdk._operations import OPERATIONS
from wagyu_sdk.types import AssetRef, Token

from .conftest import FakeApi, Reply, respond

ROOT = pathlib.Path(__file__).resolve().parents[1]
BTC_CHAIN = 20000000000001
USDT = {
    "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    "symbol": "USDT",
    "decimals": 6,
    "chainId": 1,
    "name": "Tether",
    "logoURI": "",
}
WIRE_QUOTE = {"toAmount": "512000000000", "fromAmount": "1000000", "fromSymbol": "BTC", "toSymbol": "XMR"}


def test_quotes_against_the_public_api_translating_request_and_response(api: FakeApi) -> None:
    api.queue(respond({**WIRE_QUOTE, "feeFraction": 0.02, "minDepositUsd": 25, "fromAmountUsd": "600.5"}))
    wagyu = Wagyu(http_client=api.client(), integrator_key="ik_test")
    quote = wagyu.swaps.quote("BTC", "XMR", amount="0.01", integrator_fee_bps=50)

    assert (quote.from_.asset.symbol, quote.from_.atomic, quote.from_.formatted) == ("BTC", "1000000", "0.01")
    assert quote.from_.asset.decimals == 8
    assert quote.to is not None
    assert (quote.to.atomic, quote.to.formatted) == ("512000000000", "0.512")
    assert quote.to.asset.decimals == 12
    assert (quote.fee_bps, quote.minimum_usd, quote.below_minimum) == (200, "25", False)
    request = api.requests[0]
    assert str(request.url) == f"{DEFAULT_BASE_URL}/v2/swaps/quote" == "https://api.wagyu.xyz/v2/swaps/quote"
    assert request.headers["x-integrator-key"] == "ik_test"
    assert request.headers["user-agent"] == f"wagyu-sdk-python/{__version__}"
    assert api.body() == {
        "fromChainId": BTC_CHAIN,
        "fromToken": "bitcoin",
        "toChainId": 0,
        "toToken": "XMR",
        "fromAmount": "1000000",
        "integratorFeePercent": 0.5,
    }


def test_totals_every_fee_line_and_states_no_rate_when_the_fee_is_in_the_price(api: FakeApi) -> None:
    breakdown = {
        "platformFeeRate": 0.02,
        "platformFeeXmr": "0.01",
        "platformFeeUsd": "4.00",
        "bridgeFlatFeeXmr": "0",
        "bridgeFlatFeeUsd": "0.00",
        "hlSizeRoundingXmr": "0",
        "hlSizeRoundingUsd": "0.00",
        "hlTakerFeeXmr": "0.001",
        "hlTakerFeeUsd": "0.40",
        "totalFeeUsd": "4.00",
        "totalCostUsd": "4.40",
    }
    api.queue(
        respond({**WIRE_QUOTE, "feeFraction": 0.02, "feeBreakdown": breakdown}),
        respond({**WIRE_QUOTE, "feeFraction": 0, "feeBreakdown": None}),
    )
    wagyu = Wagyu(http_client=api.client())
    priced = wagyu.swaps.quote("BTC", "XMR", amount="0.01")
    assert (priced.fee_total_usd, priced.fee_bps) == ("4.4", 200)
    assert [(fee.type, fee.usd) for fee in priced.fees] == [("wagyu", "4.00"), ("venue", "0.40")]
    in_rate = wagyu.swaps.quote("XMR", "BTC", amount="1")
    assert (in_rate.fee_bps, in_rate.fees, in_rate.fee_total_usd) == (None, (), None)


def test_reads_a_chain_by_its_name_in_either_spelling_or_by_the_api_key() -> None:
    assert {chain_id_of(name) for name in ("hyper_evm", "hyperEvm", "HyperEVM", "hyp")} == {999}
    assert (chain_id_of("arb"), chain_id_of("bitcoin")) == (42161, BTC_CHAIN)
    with pytest.raises(TypeError, match='unknown chain "atlantis"'):
        chain_id_of("atlantis")


def test_refuses_a_fractional_rate_and_a_quote_with_no_amount_or_two(api: FakeApi) -> None:
    wagyu = Wagyu(http_client=api.client())
    with pytest.raises(ValueError, match="basis points"):
        wagyu.swaps.quote("BTC", "XMR", amount="1", integrator_fee_bps=12.5)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        wagyu.swaps.quote("BTC", "XMR")
    with pytest.raises(TypeError):
        wagyu.swaps.quote("BTC", "XMR", amount="1", to_amount="1")


def test_takes_amounts_as_decimal_strings_never_as_an_int_or_a_float(api: FakeApi) -> None:
    api.queue(respond(WIRE_QUOTE), respond(WIRE_QUOTE))
    wagyu = Wagyu(http_client=api.client())
    wagyu.swaps.quote("BTC", "XMR", amount=Decimal("0.01"))
    wagyu.swaps.quote("btc", "XMR", to_amount="1.5")
    for wrong in (1, 0.01):
        with pytest.raises(TypeError, match="decimal string"):
            wagyu.swaps.quote("BTC", "XMR", amount=wrong)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="more than 8"):
        wagyu.swaps.quote("BTC", "XMR", amount="0.000000001")
    assert api.body(0)["fromAmount"] == "1000000"
    assert api.body(1)["toAmount"] == "1500000000000"


def test_names_a_chains_own_coin_by_symbol_or_by_chain_and_symbol(api: FakeApi) -> None:
    api.queue(respond(WIRE_QUOTE), respond(WIRE_QUOTE))
    wagyu = Wagyu(http_client=api.client())
    wagyu.swaps.quote("ETH", (0, "XMR"), amount="1")
    wagyu.swaps.quote(("arbitrum", "eth"), "XMR", amount="1")
    zero = "0x0000000000000000000000000000000000000000"
    assert {k: api.body(0)[k] for k in ("fromChainId", "fromToken", "toChainId")} == {
        "fromChainId": 1,
        "fromToken": zero,
        "toChainId": 0,
    }
    assert (api.body(1)["fromChainId"], api.body(1)["fromAmount"]) == (42161, "1000000000000000000")


def test_refuses_a_symbol_that_is_not_a_coin_and_an_unknown_chain(api: FakeApi) -> None:
    wagyu = Wagyu(http_client=api.client())
    with pytest.raises(TypeError, match=r'\("ethereum", "USDT"\)'):
        wagyu.swaps.quote("USDT", "XMR", amount="1")
    with pytest.raises(TypeError, match='unknown chain "atlantis"'):
        wagyu.swaps.quote(("atlantis", "X"), "XMR", amount="1")


def test_finds_a_token_by_symbol_or_address_once_then_remembers_it(api: FakeApi) -> None:
    api.queue(respond({"tokens": [USDT], "total": 1}), respond(WIRE_QUOTE), respond(WIRE_QUOTE))
    wagyu = Wagyu(http_client=api.client())

    first = wagyu.swaps.quote(("ethereum", "USDT"), "XMR", amount="500")
    wagyu.swaps.quote(("ethereum", str(USDT["address"]).lower()), "XMR", amount="500")

    assert first.from_.asset.model_dump() == {"chain_id": 1, "token": USDT["address"], "symbol": "USDT", "decimals": 6}
    assert [request.url.path for request in api.requests] == [
        "/v2/swaps/assets/tokens",
        "/v2/swaps/quote",
        "/v2/swaps/quote",
    ]
    assert api.requests[0].url.params["q"] == "USDT"
    assert (api.body(1)["fromToken"], api.body(1)["fromAmount"]) == (USDT["address"], "500000000")


def test_prefers_the_exact_spelling_of_a_symbol(api: FakeApi) -> None:
    impostor = {**USDT, "address": "0x2222222222222222222222222222222222222222", "symbol": "Usdt", "decimals": 18}
    api.queue(respond({"tokens": [impostor, USDT], "total": 2}), respond(WIRE_QUOTE))
    quote = Wagyu(http_client=api.client()).swaps.quote(("ethereum", "USDT"), "XMR", amount="1")
    assert quote.from_.asset.token == USDT["address"]


def test_refuses_a_symbol_two_tokens_share_and_one_the_api_does_not_list(api: FakeApi) -> None:
    fake = {**USDT, "address": "0x1111111111111111111111111111111111111111"}
    api.queue(respond({"tokens": [USDT, fake], "total": 2}), respond({"tokens": [], "total": 0}))
    wagyu = Wagyu(http_client=api.client())
    with pytest.raises(WagyuError, match='"USDT" names 2 tokens on chain 1'):
        wagyu.swaps.quote(("ethereum", "USDT"), "XMR", amount="1")
    with pytest.raises(WagyuError, match='no token "NOPE" on chain 1 that a swap can pay out'):
        wagyu.swaps.quote("XMR", ("ethereum", "NOPE"), amount="1")


def test_says_which_token_a_request_names_ambiguously_or_not_at_all_with_the_candidates(api: FakeApi) -> None:
    fake = {**USDT, "address": "0x1111111111111111111111111111111111111111"}
    api.queue(respond({"tokens": [USDT, fake], "total": 2}), respond({"tokens": [], "total": 0}))
    wagyu = Wagyu(http_client=api.client())

    with pytest.raises(WagyuTokenError) as ambiguous:
        wagyu.swaps.quote(("ethereum", "USDT"), "XMR", amount="1")
    error = ambiguous.value
    assert (error.reason, error.chain_id, error.query, error.direction) == ("ambiguous", 1, "USDT", "from")
    assert (error.operation, error.outcome_unknown) == (None, False)
    assert [token.token for token in error.candidates] == [USDT["address"], fake["address"]]

    with pytest.raises(WagyuTokenError) as missing:
        wagyu.swaps.create("XMR", ("ethereum", "NOPE"), amount="1", recipient="0x1")
    assert (missing.value.reason, missing.value.query, missing.value.direction) == ("not_found", "NOPE", "to")
    assert missing.value.candidates == ()
    assert [request.url.path for request in api.requests] == ["/v2/swaps/assets/tokens", "/v2/swaps/assets/tokens"]


def test_refuses_a_sender_address_on_a_bridge_deposit(api: FakeApi) -> None:
    with pytest.raises(TypeError, match="withdrawal only"):
        Wagyu(http_client=api.client()).bridges.create(
            asset="xmr", direction="deposit", recipient="0x1", sender_address="0x2"
        )


TOKEN_REF = AssetRef(chain_id=42161, token="0x0000000000000000000000000000000000000001", symbol=None, decimals=None)
TOKEN_LISTED = {"address": TOKEN_REF.token, "symbol": "TKN", "decimals": 18, "chainId": 42161, "name": "Token"}


def test_quotes_toward_an_asset_ref_the_sdk_returned_as_toward_any_asset(api: FakeApi) -> None:
    # An order's `swap.to_asset` names the asset it pays out: it is an asset input, as in TypeScript.
    api.queue(respond({"tokens": [{**TOKEN_LISTED, "logoURI": ""}], "total": 1}), respond(WIRE_QUOTE))
    Wagyu(http_client=api.client()).swaps.quote("BTC", TOKEN_REF, amount="0.01")
    assert (api.body(1)["toChainId"], api.body(1)["toToken"]) == (42161, TOKEN_REF.token)


async def test_the_async_quote_takes_an_asset_ref_the_sdk_returned() -> None:
    replies = iter([respond({"tokens": [{**TOKEN_LISTED, "logoURI": ""}], "total": 1}), respond(WIRE_QUOTE)])
    sent: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return next(replies)

    async with AsyncWagyu(http_client=httpx.AsyncClient(transport=httpx.MockTransport(handle))) as wagyu:
        await wagyu.swaps.quote("BTC", TOKEN_REF, amount="0.01")
    body = json.loads(sent[-1].content)
    assert (body["toChainId"], body["toToken"]) == (42161, TOKEN_REF.token)


@pytest.mark.parametrize("product", ["swap", None])
def test_a_bridge_create_whose_response_is_not_a_bridge_order_fails_and_still_names_the_order(
    api: FakeApi, product: str | None
) -> None:
    created = {**adapt_fixture("created", "created-bridge-deposit"), "product": product}
    if product is None:
        del created["product"]
    api.queue(respond(created))
    with pytest.raises(WagyuResponseValidationError, match="not a bridge order") as caught:
        Wagyu(http_client=api.client()).bridges.create(asset="xmr", direction="deposit", recipient="0x1")
    assert caught.value.operation == "createBridgeOrder"
    assert (caught.value.created_order_id, caught.value.created_session_id) == (
        created["orderId"],
        created["sessionId"],
    )


@pytest.mark.parametrize("assets", [{"key": "xmr"}, "xmr", 7])
def test_bridge_terms_whose_assets_are_not_a_list_fail_as_a_validation_error(api: FakeApi, assets: Any) -> None:
    fees = {"depositFeeRate": 0, "withdrawalFeeRate": 0.02, "withdrawalFlat": {}}
    api.queue(respond({"fees": fees, "assets": assets}))
    with pytest.raises(WagyuResponseValidationError, match="assets that are not a list"):
        Wagyu(http_client=api.client()).bridges.terms()


def adapt_fixture(group: str, name: str) -> dict[str, Any]:
    fixture = json.loads((ROOT.parent / "packages" / "sdk" / "test" / "v2-orders.json").read_text())
    return dict(next(case["wire"] for case in fixture[group] if case["name"] == name))


def test_refuses_a_bridge_asset_it_does_not_know_instead_of_guessing_its_decimals(api: FakeApi) -> None:
    wagyu = Wagyu(http_client=api.client())
    with pytest.raises(TypeError, match='unknown bridge asset "btc"'):
        wagyu.bridges.quote(asset="btc", direction="deposit", amount="1")
    with pytest.raises(TypeError, match="unknown bridge asset"):
        wagyu.bridges.create(asset="btc", direction="deposit", recipient="0x1")
    assert api.requests == []


def test_flags_a_quote_below_the_minimum_by_exact_decimal_comparison(api: FakeApi) -> None:
    api.queue(
        respond({**WIRE_QUOTE, "minDepositUsd": 25, "fromAmountUsd": "24.999999999999999999"}),
        respond({**WIRE_QUOTE, "minDepositUsd": 25, "fromAmountUsd": "25.000000000000000000"}),
    )
    wagyu = Wagyu(http_client=api.client())
    assert wagyu.swaps.quote("BTC", "XMR", amount="0.01").below_minimum is True
    assert wagyu.swaps.quote("BTC", "XMR", amount="0.01").below_minimum is False


async def test_the_async_client_resolves_both_assets_of_a_swap(api: FakeApi) -> None:
    usdc = {**USDT, "address": "0xaf88d065e77c8cc2239327c5edb3a432268e5831", "symbol": "USDC", "chainId": 42161}

    def tokens(request: httpx.Request) -> httpx.Response:
        token = USDT if request.url.params["chainId"] == "1" else usdc
        return respond({"tokens": [token], "total": 1})

    api.queue(tokens, tokens, respond(WIRE_QUOTE))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        await wagyu.swaps.quote(("ethereum", "USDT"), ("arbitrum", "USDC"), amount="1")
    assert api.body(2)["fromToken"] == USDT["address"]
    assert api.body(2)["toToken"] == usdc["address"]


def test_the_order_type_cache_keeps_the_most_recently_used_ids_only() -> None:
    types = OrderTypes()
    for index in range(OrderTypes.MAX + 1):
        types.set(f"id{index}", "swap")
    assert len(types) == OrderTypes.MAX
    assert types.get("id0") is None
    assert types.get(f"id{OrderTypes.MAX}") == "swap"


def test_reads_the_site_notice_or_none(api: FakeApi) -> None:
    notice = {"message": "Deposits are delayed.", "level": "warning", "updatedAt": "2026-11-23T10:00:00.000Z"}
    api.queue(respond({"notice": notice}), respond({"notice": None}))
    wagyu = Wagyu(http_client=api.client())
    got = wagyu.notice()
    assert got is not None
    assert got.level == "warning"
    assert wagyu.notice() is None


def test_reads_the_key_and_the_origin_from_the_environment(api: FakeApi, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WAGYU_INTEGRATOR_KEY", "ik_env")
    monkeypatch.setenv("WAGYU_BASE_URL", "https://env.example.test")
    api.queue(respond({}))
    Wagyu(http_client=api.client()).raw.request("getSwapTerms")
    assert str(api.requests[0].url) == "https://env.example.test/v2/swaps/terms"
    assert api.requests[0].headers["x-integrator-key"] == "ik_env"


def test_proves_order_access_with_the_session_or_the_recipient(api: FakeApi) -> None:
    api.queue(respond({}), respond({}))
    wagyu = Wagyu(http_client=api.client())
    wagyu.raw.request("getSwapOrder", path={"id": "sw_ABC/123"}, session_id="session-1")
    wagyu.raw.request("getSwapOrder", path={"id": "sw_ABC/123"}, query={"verify": "4Arecipient"})

    by_session, by_address = api.requests
    assert by_session.url.raw_path == b"/v2/swaps/sw_ABC%2F123"
    assert by_session.headers["x-session-id"] == "session-1"
    assert by_address.url.params["verify"] == "4Arecipient"
    with pytest.raises(TypeError, match="the order returned by create"):
        wagyu.orders.get("x")


def test_retries_a_read_after_an_outage_honouring_retry_after(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503, {"retry-after": "2"}), respond({"ok": True}))
    assert Wagyu(http_client=api.client()).raw.request("getSwapTerms") == {"ok": True}
    assert no_sleep == [2.0]


def test_never_retries_an_order_creation(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503))
    with pytest.raises(WagyuApiError):
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    api.queue(httpx.ConnectError("refused"))
    with pytest.raises(WagyuConnectionError):
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    assert len(api.requests) == 2
    assert no_sleep == []


def test_resends_reads_and_the_writes_that_are_safe_twice_and_nothing_else() -> None:
    writes = [operation for operation, (method, _) in OPERATIONS.items() if method != "GET"]
    # A new write in the API is sent once until it is reviewed and listed here. The same table as the TypeScript SDK's.
    assert {operation: is_retry_safe(operation) for operation in writes} == {
        "cashOutCoinflip": False,
        "coinflipPresence": True,
        "continueOnArrivedDeposit": False,
        "createBridgeOrder": False,
        "createCoinflipOrder": False,
        "createSwapOrder": False,
        "deleteOrder": False,
        "placeCoinflipBet": False,
        "quoteSwap": True,
        "reopenCoinflip": False,
        "resolveCoinflip": False,
        "submitOrderReview": True,
        "submitPayoutAddress": True,
        "submitRefundAddress": True,
    }
    assert all(is_retry_safe(operation) for operation, (method, _) in OPERATIONS.items() if method == "GET")


def test_never_resends_a_coinflip_decision_which_can_stake_a_bet(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503))
    with pytest.raises(WagyuApiError):
        Wagyu(http_client=api.client()).raw.request("resolveCoinflip", path={"id": "x"}, body={})
    assert (len(api.requests), no_sleep) == (1, [])


def test_a_timeout_is_its_own_error(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(httpx.ReadTimeout("slow"))
    with pytest.raises(WagyuTimeoutError):
        Wagyu(http_client=api.client(), max_retries=0).swaps.terms()


def test_errors_carry_the_documented_code_and_the_reference_page(api: FakeApi) -> None:
    api.queue(respond({"code": "amount_below_minimum", "error": "too small", "minAmountUsd": 25}, 400))
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="0.00000001")
    error = caught.value
    assert (error.code, error.status, error.short_message, error.min_amount_usd) == (
        "amount_below_minimum",
        400,
        "too small",
        25,
    )
    assert error.docs_url == "https://docs.wagyu.xyz/api-reference/quote-swap"
    assert str(error) == (
        "too small\n\nCode: amount_below_minimum (HTTP 400)\nDocs: https://docs.wagyu.xyz/api-reference/quote-swap"
    )


def test_an_unreadable_response_keeps_its_body_and_request_id(api: FakeApi) -> None:
    api.queue(respond({"unexpected": True}, 200, {"x-request-id": "req_00000000000000000000000001"}))
    api.queue(respond({"unexpected": True}))
    wagyu = Wagyu(http_client=api.client())
    with pytest.raises(WagyuResponseValidationError) as caught:
        wagyu.swaps.terms()
    assert (caught.value.body, caught.value.request_id) == ({"unexpected": True}, "req_00000000000000000000000001")
    with pytest.raises(WagyuResponseValidationError) as caught:
        wagyu.swaps.terms()
    assert caught.value.request_id is None


def test_a_malformed_decimal_in_a_response_is_a_validation_error(api: FakeApi) -> None:
    api.queue(respond({**WIRE_QUOTE, "fromAmountUsd": "10", "minDepositUsd": "not a number"}))
    with pytest.raises(WagyuResponseValidationError):
        Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="0.01")


def test_an_unreadable_create_response_says_the_order_exists(api: FakeApi) -> None:
    api.queue(respond({"unexpected": True}))
    with pytest.raises(WagyuResponseValidationError, match="The order was created: do not create it again") as caught:
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="<Monero address>")
    assert (caught.value.operation, caught.value.created_order_id, caught.value.outcome_unknown) == (
        "createSwapOrder",
        None,
        False,
    )


def test_silent_by_default_and_a_chosen_level_prints_without_touching_the_logger(
    api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    stream = io.StringIO()
    monkeypatch.setattr(_base, "_logging_configured", lambda: False)
    monkeypatch.setattr(_base._FALLBACK, "stream", stream)
    handlers = list(logger.handlers)
    api.queue(respond({}), respond({}))
    Wagyu(http_client=api.client()).raw.request("getSwapTerms")
    assert stream.getvalue() == ""
    Wagyu(http_client=api.client(), log_level="debug").raw.request("getSwapTerms")
    assert "[wagyu] DEBUG GET /v2/swaps/terms" in stream.getvalue()
    assert logger.handlers == handlers
    assert all(isinstance(handler, logging.NullHandler) for handler in logger.handlers)


def test_logs_routes_never_keys_sessions_ids_or_addresses(api: FakeApi, caplog: pytest.LogCaptureFixture) -> None:
    api.queue(respond({}), respond({}))
    wagyu = Wagyu(http_client=api.client(), integrator_key="ik_secret_key", log_level="debug")
    with caplog.at_level(logging.DEBUG, logger="wagyu_sdk"):
        wagyu.raw.request("getSwapOrder", path={"id": "O1"}, session_id="session-secret")
        wagyu.raw.request("getSwapOrder", path={"id": "O1"}, query={"verify": "4AdestinationAddress"})
    logs = "\n".join(record.getMessage() for record in caplog.records)
    assert "GET /v2/swaps/{id}" in logs
    for secret in ("ik_secret_key", "session-secret", "4AdestinationAddress", "O1"):
        assert secret not in logs


def test_each_client_logs_at_its_own_level_without_changing_the_shared_logger(
    api: FakeApi, caplog: pytest.LogCaptureFixture
) -> None:
    api.queue(respond({}), respond({}))
    chatty = Wagyu(http_client=api.client(), log_level="debug")
    quiet = Wagyu(http_client=api.client(), log_level="off")
    assert logger.level == logging.NOTSET
    quiet.raw.request("getSwapTerms")
    assert caplog.records == []
    chatty.raw.request("getSwapTerms")
    assert any(record.levelno == logging.DEBUG for record in caplog.records)


def test_wagyu_log_works_like_log_level(
    api: FakeApi, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("WAGYU_LOG", "debug")
    api.queue(respond({}))
    Wagyu(http_client=api.client()).raw.request("getSwapTerms")
    assert any(record.levelno == logging.DEBUG for record in caplog.records)
    assert logger.level == logging.NOTSET


async def test_the_async_client_sends_the_same_request(api: FakeApi) -> None:
    api.queue(respond(WIRE_QUOTE))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        quote = await wagyu.swaps.quote("BTC", "XMR", amount="0.01")
    assert quote.to is not None
    assert quote.to.atomic == "512000000000"
    assert api.body()["fromAmount"] == "1000000"


# Operations the SDK deliberately leaves to `wagyu.raw.request`: the coinflip tables (a first-party product whose schema
# still changes). Identical to RAW_ONLY in the TypeScript suite.
RAW_ONLY = {
    "cashOutCoinflip",
    "coinflipPresence",
    "createCoinflipOrder",
    "getCoinflipTerms",
    "getRecentCoinflipRounds",
    "placeCoinflipBet",
    "reopenCoinflip",
    "resolveCoinflip",
}


def test_every_operation_has_a_typed_method_or_is_raw_only_on_purpose() -> None:
    source = (ROOT / "src" / "wagyu_sdk" / "_async_client.py").read_text()
    untyped = {operation for operation in OPERATIONS if f'"{operation}"' not in source}
    assert untyped == RAW_ONLY


def test_the_sync_client_is_generated_from_the_async_one() -> None:
    result = subprocess.run(
        [sys.executable, "scripts/unasync.py", "--check"], cwd=ROOT, capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr


def test_the_request_body_is_json_with_the_api_names(api: FakeApi) -> None:
    api.queue(respond({"orderId": "b"}))
    Wagyu(http_client=api.client()).raw.request("createBridgeOrder", body={"asset": "xmr", "toAddress": "4A"})
    assert json.loads(api.requests[0].content) == {"asset": "xmr", "toAddress": "4A"}


CREATED = {
    case["name"]: case["wire"]
    for case in json.loads((ROOT.parent / "packages/sdk/test/v2-orders.json").read_text())["created"]
}


def test_keeps_the_refund_address_a_create_sent(api: FakeApi) -> None:
    api.queue(respond(CREATED["created-swap"]))
    order = Wagyu(http_client=api.client()).swaps.create(
        "BTC", "XMR", amount="0.01", recipient="4Arecipient", refund_address="bc1qrefund"
    )
    assert order.refund_address == "bc1qrefund"


def test_refuses_an_exact_output_quote_that_states_no_amount_to_send(api: FakeApi) -> None:
    api.queue(respond({"toAmount": "1500000000000", "fromSymbol": "BTC", "toSymbol": "XMR"}))
    with pytest.raises(WagyuResponseValidationError):
        Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", to_amount="1.5")


def test_states_a_fee_rate_of_0_for_an_empty_fee_breakdown_as_typescript_does(api: FakeApi) -> None:
    api.queue(respond({"toAmount": "1", "fromAmount": "1", "feeFraction": 0, "feeBreakdown": {}}))
    quote = Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="0.01")
    assert quote.fee_bps == 0
    assert quote.fees == ()


def test_ignores_an_unknown_wagyu_log_as_typescript_does(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WAGYU_LOG", "verbose")
    Wagyu()  # no error
    with pytest.raises(ValueError, match="log_level must be one of"):
        Wagyu(log_level="verbose")  # type: ignore[arg-type]


def test_an_empty_integrator_key_switches_off_the_environment_s(api: FakeApi, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WAGYU_INTEGRATOR_KEY", "ik_env")
    api.queue(respond({}))
    Wagyu(http_client=api.client(), integrator_key="").raw.request("getSwapTerms")
    assert "x-integrator-key" not in api.requests[0].headers


@pytest.mark.parametrize("value", ["inf", "Infinity", "nan", "-1", "1.5", "1e3", "soon 5", "", "٣"])
def test_ignores_a_retry_after_that_is_not_whole_seconds_or_a_date(value: str) -> None:
    assert _base.retry_after_seconds(value, None) is None


def test_reads_a_retry_after_as_whole_seconds_an_http_date_still_to_come_or_the_body_field() -> None:
    assert _base.retry_after_seconds(" 2 ", None) == 2
    soon = formatdate(time.time() + 3, usegmt=True)
    assert _base.retry_after_seconds(soon, None) in (3, 4)
    # A date in the past, in another format, or that names no real day falls back to the body, then to backoff.
    for date in ("Wed, 21 Oct 2015 07:28:00 GMT", "Wednesday, 21-Oct-26 07:28:00 GMT", "Wed, 31 Feb 2099 07:28:00 GMT"):
        assert _base.retry_after_seconds(date, None) is None
        assert _base.retry_after_seconds(date, {"retryAfter": 4}) == 4
    assert _base.retry_after_seconds(None, {"retryAfter": True}) is None


def test_waits_a_retry_after_given_as_an_http_date(api: FakeApi, no_sleep: list[float]) -> None:
    soon = formatdate(time.time() + 5, usegmt=True)
    api.queue(respond({"code": "unavailable", "error": "down"}, 503, {"retry-after": soon}), respond({"ok": True}))
    assert Wagyu(http_client=api.client()).raw.request("getSwapTerms") == {"ok": True}
    assert no_sleep in ([5.0], [6.0])


def test_backs_off_on_a_retry_after_date_in_the_past_or_one_it_cannot_read(api: FakeApi, no_sleep: list[float]) -> None:
    for header in ("Wed, 21 Oct 2015 07:28:00 GMT", "-1", "soon 5"):
        api.queue(respond({"code": "unavailable", "error": "down"}, 503, {"retry-after": header}), respond({}))
        Wagyu(http_client=api.client()).raw.request("getSwapTerms")
    assert len(no_sleep) == 3
    assert all(0.25 <= wait <= 0.5 for wait in no_sleep)


def test_does_not_retry_when_retry_after_asks_for_more_than_a_minute(api: FakeApi, no_sleep: list[float]) -> None:
    later = formatdate(time.time() + 120, usegmt=True)
    for header in ("61", later):
        api.queue(respond({"code": "rate_limited", "error": "slow down"}, 429, {"retry-after": header}))
        with pytest.raises(WagyuApiError) as caught:
            Wagyu(http_client=api.client()).raw.request("getSwapTerms")
        assert caught.value.retry_after is not None
        assert caught.value.retry_after > 60
    assert (len(api.requests), no_sleep) == (2, [])


def test_retries_the_codes_of_a_rate_limit_or_an_outage_whatever_the_status(
    api: FakeApi, no_sleep: list[float]
) -> None:
    api.queue(respond({"code": "rate_limited", "error": "slow down"}, 400, {"retry-after": "1"}), respond({}))
    Wagyu(http_client=api.client()).raw.request("getSwapTerms")
    assert no_sleep == [1.0]


# --- httpx failures ---------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ConnectError("refused"),
        httpx.RemoteProtocolError("peer closed connection"),
        httpx.DecodingError("bad gzip"),
        httpx.TooManyRedirects("too many"),
    ],
    ids=lambda failure: type(failure).__name__,
)
def test_wraps_every_httpx_failure_in_a_connection_error(api: FakeApi, failure: httpx.HTTPError) -> None:
    api.queue(failure)
    with pytest.raises(WagyuConnectionError) as caught:
        Wagyu(http_client=api.client(), max_retries=0).swaps.terms()
    assert caught.value.__cause__ is failure
    assert not isinstance(caught.value, WagyuTimeoutError)


@pytest.mark.parametrize(
    "failure", [httpx.ConnectError("refused"), httpx.DecodingError("bad gzip"), httpx.ReadTimeout("slow")]
)
def test_says_the_order_may_exist_when_a_create_gets_no_answer(
    api: FakeApi, no_sleep: list[float], failure: httpx.HTTPError
) -> None:
    api.queue(failure)
    with pytest.raises(WagyuConnectionError, match="The order may have been created: do not create it again"):
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="4A")
    assert (len(api.requests), no_sleep) == (1, [])
    api.queue(failure)
    with pytest.raises(WagyuConnectionError) as caught:
        Wagyu(http_client=api.client(), max_retries=0).swaps.terms()
    assert "order may have been created" not in str(caught.value)


def test_keeps_urls_which_can_carry_an_address_out_of_errors_and_logs(
    api: FakeApi, caplog: pytest.LogCaptureFixture
) -> None:
    failure = httpx.ConnectError("request to https://api.wagyu.xyz/v2/swaps/SW1?verify=4Asecret failed")
    api.queue(failure, failure)
    wagyu = Wagyu(http_client=api.client(), max_retries=1, log_level="debug")
    with caplog.at_level(logging.DEBUG, logger="wagyu_sdk"), pytest.raises(WagyuConnectionError) as caught:
        wagyu.raw.request("getSwapOrder", path={"id": "SW1"}, query={"verify": "4Asecret"})
    logs = "\n".join(record.getMessage() for record in caplog.records)
    assert "<url>" in str(caught.value)
    for text in (str(caught.value), logs):
        assert "4Asecret" not in text
        assert "https:" not in text


# --- what a failure says about the call ------------------------------------------------------------------------------


def test_reads_the_reason_and_the_rate_limits_resource_as_the_api_sends_them_never_against_a_list(api: FakeApi) -> None:
    api.queue(
        respond({"code": "conflict", "error": "Start a new session.", "reason": "session_retired"}, 409),
        respond(
            {"code": "rate_limited", "error": "Too many open orders.", "reason": "a_reason_added_later"},
            429,
            {"x-ratelimit-resource": "a_limit_added_later"},
        ),
        respond({"code": "conflict", "error": "Not now.", "reason": 7}, 409),
    )
    wagyu = Wagyu(http_client=api.client())
    read: list[tuple[str, str | None, str | None, str]] = []
    for _ in range(3):
        with pytest.raises(WagyuApiError) as caught:
            wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient="<Monero address>")
        error = caught.value
        read.append((error.code, error.reason, error.rate_limit_resource, error.short_message))
    assert read == [
        ("conflict", "session_retired", None, "Start a new session."),
        ("rate_limited", "a_reason_added_later", "a_limit_added_later", "Too many open orders."),
        ("conflict", None, None, "Not now."),
    ]


def test_reads_the_field_at_fault_and_the_request_id_and_quotes_the_request_id_in_the_message(api: FakeApi) -> None:
    api.queue(
        respond(
            {"code": "invalid_request", "error": "Expected a number.", "param": "payeeSharesBps[1]"},
            400,
            {"x-request-id": "req_00000000000000000000000001"},
        ),
        respond({"code": "invalid_request", "error": "Invalid.", "param": ""}, 400),
        respond({"code": "invalid_request", "error": "Invalid.", "param": 7}, 400),
    )
    wagyu = Wagyu(http_client=api.client())
    read: list[tuple[str | None, str | None, bool]] = []
    for _ in range(3):
        with pytest.raises(WagyuApiError) as caught:
            wagyu.swaps.terms()
        read.append((caught.value.param, caught.value.request_id, "Request id: " in str(caught.value)))
    assert read == [
        ("payeeSharesBps[1]", "req_00000000000000000000000001", True),
        (None, None, False),
        (None, None, False),
    ]


def test_has_no_request_id_when_there_was_no_response(api: FakeApi) -> None:
    api.queue(httpx.ConnectError("refused"))
    with pytest.raises(WagyuConnectionError) as caught:
        Wagyu(http_client=api.client(), max_retries=0).swaps.terms()
    assert caught.value.request_id is None


async def test_the_async_client_keeps_the_request_id_too(api: FakeApi) -> None:
    api.queue(respond({"unexpected": True}, 200, {"x-request-id": "req_00000000000000000000000005"}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        with pytest.raises(WagyuResponseValidationError) as caught:
            await wagyu.swaps.terms()
    assert caught.value.request_id == "req_00000000000000000000000005"


def test_hands_over_the_created_order_when_a_create_response_it_cannot_read_states_its_id_and_session(
    api: FakeApi,
) -> None:
    session = "3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c61"
    api.queue(
        respond({"orderId": "dep_EXAMPLE1", "sessionId": session, "direction": "sideways"}),
        respond({"orderId": "dep_EXAMPLE1", "sessionId": 42}),
    )
    wagyu = Wagyu(http_client=api.client())
    created: list[tuple[str, str | None, str | None]] = []
    for _ in range(2):
        with pytest.raises(WagyuResponseValidationError) as caught:
            wagyu.bridges.create(asset="xmr", direction="deposit", recipient="0x1")
        created.append((caught.value.operation, caught.value.created_order_id, caught.value.created_session_id))
    assert created == [("createBridgeOrder", "dep_EXAMPLE1", session), ("createBridgeOrder", None, None)]


def test_names_no_created_order_for_a_read_it_cannot_read_whatever_the_body_says(api: FakeApi) -> None:
    api.queue(respond({"orderId": "SW1", "sessionId": "session-1"}))
    with pytest.raises(WagyuResponseValidationError) as caught:
        Wagyu(http_client=api.client()).swaps.terms()
    assert (caught.value.operation, caught.value.created_order_id, caught.value.created_session_id) == (
        "getSwapTerms",
        None,
        None,
    )


def create_error(api: FakeApi, reply: Reply) -> WagyuError:
    """The error of a swap creation answered with `reply`."""
    api.queue(reply)
    with pytest.raises(WagyuError) as caught:
        Wagyu(http_client=api.client()).swaps.create("BTC", "XMR", amount="0.01", recipient="<Monero address>")
    return caught.value


@pytest.mark.parametrize("status", [500, 502, 503, 504])
def test_a_create_that_gets_an_http_5xx_has_an_unknown_outcome_even_with_the_apis_envelope(
    api: FakeApi, status: int
) -> None:
    error = create_error(api, respond({"code": "unavailable", "error": "Something went wrong."}, status))
    assert isinstance(error, WagyuApiError)
    assert (error.status, error.operation, error.outcome_unknown) == (status, "createSwapOrder", True)


def test_a_create_that_gets_an_error_response_that_is_not_the_apis_envelope_has_an_unknown_outcome(
    api: FakeApi,
) -> None:
    error = create_error(api, httpx.Response(408, text="<html>Request Timeout</html>"))
    assert isinstance(error, WagyuApiError)
    assert (error.status, error.code, error.outcome_unknown) == (408, "request_failed", True)


@pytest.mark.parametrize("failure", [httpx.ConnectError("refused"), httpx.ReadTimeout("slow")])
def test_a_create_that_gets_no_response_has_an_unknown_outcome(api: FakeApi, failure: httpx.HTTPError) -> None:
    error = create_error(api, failure)
    assert isinstance(error, WagyuConnectionError)
    assert (error.operation, error.outcome_unknown) == ("createSwapOrder", True)


def test_a_create_the_api_answers_with_a_refusal_or_a_pause_has_a_known_outcome(api: FakeApi) -> None:
    paused = create_error(api, respond({"code": "paused", "error": "Swaps are paused."}, 409))
    limited = create_error(api, respond({"code": "rate_limited", "error": "Too many."}, 429))
    assert (paused.outcome_unknown, limited.outcome_unknown) == (False, False)


def test_a_call_that_is_resent_never_has_an_unknown_outcome(api: FakeApi) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503), httpx.ConnectError("refused"))
    wagyu = Wagyu(http_client=api.client(), max_retries=0)
    with pytest.raises(WagyuApiError) as write:
        wagyu.orders.set_refund_address("SW1", "bc1qrefund", session_id="s")
    with pytest.raises(WagyuConnectionError) as read:
        wagyu.swaps.terms()
    assert (write.value.status, write.value.operation, write.value.outcome_unknown) == (
        503,
        "submitRefundAddress",
        False,
    )
    assert (read.value.operation, read.value.outcome_unknown) == ("getSwapTerms", False)


def test_a_raw_write_the_sdk_does_not_know_to_be_safe_has_an_unknown_outcome(api: FakeApi) -> None:
    api.queue(respond({"code": "unavailable", "error": "Busy."}, 503))
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).raw.request("placeCoinflipBet", path={"id": "x"}, body={})
    assert (caught.value.operation, caught.value.outcome_unknown) == ("placeCoinflipBet", True)


# --- per-call headers and integrator key ------------------------------------------------------------------------------


def test_sends_a_calls_headers_and_key_with_the_request_it_is_named_for_never_with_its_token_lookup(
    api: FakeApi,
) -> None:
    api.queue(respond({"tokens": [USDT], "total": 1}), respond(CREATED["created-swap"]))
    wagyu = Wagyu(http_client=api.client(), integrator_key="ik_client")
    wagyu.swaps.create(
        ("ethereum", "USDT"),
        "XMR",
        amount="1",
        recipient="<Monero address>",
        options={"headers": {"X-Check-Token": "single-use"}, "integrator_key": "ik_call"},
    )
    lookup, create = api.requests
    assert lookup.url.path == "/v2/swaps/assets/tokens"
    assert "x-check-token" not in lookup.headers
    assert lookup.headers["x-integrator-key"] == "ik_client"
    assert create.url.path == "/v2/swaps"
    assert (create.headers["x-check-token"], create.headers["x-integrator-key"]) == ("single-use", "ik_call")


def test_sends_no_integrator_key_when_the_call_passes_none_and_the_clients_when_it_passes_no_key(api: FakeApi) -> None:
    api.queue(respond({}), respond({}))
    wagyu = Wagyu(http_client=api.client(), integrator_key="ik_client")
    wagyu.raw.request("getSwapTerms", options={"integrator_key": None})
    wagyu.raw.request("getSwapTerms", options={})
    assert [request.headers.get("x-integrator-key") for request in api.requests] == [None, "ik_client"]


def test_resends_a_calls_headers_with_each_retry(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503), respond({}))
    Wagyu(http_client=api.client()).raw.request("getSwapTerms", options={"headers": {"x-trace": "t1"}})
    assert [request.headers.get("x-trace") for request in api.requests] == ["t1", "t1"]


@pytest.mark.parametrize(
    ("name", "message"),
    [
        ("X-Session-Id", r"cannot set x-session-id: pass the order \(an OrderRef\) or the session_id"),
        ("x-integrator-key", "cannot set x-integrator-key: use the integrator_key option"),
        ("X-API-Key", "cannot set x-api-key: use the integrator_key option"),
        ("Authorization", "cannot set authorization: the SDK sends credentials only as the integrator_key option"),
        ("Cookie", "cannot set cookie"),
        ("Content-Type", "cannot set content-type: the SDK sets it"),
        ("accept", "cannot set accept"),
        ("Content-Length", "cannot set content-length"),
        ("Host", "cannot set host"),
    ],
)
def test_refuses_to_set_a_header_the_sdk_sets_naming_the_option_to_use_before_sending_anything(
    api: FakeApi, name: str, message: str
) -> None:
    with pytest.raises(TypeError, match=message) as caught:
        Wagyu(http_client=api.client()).swaps.terms(options={"headers": {name: "secret-value"}})
    assert "secret-value" not in str(caught.value)
    assert api.requests == []


@pytest.mark.parametrize(("name", "value"), [("x-check", "secret\nvalue"), ("x check", "secret"), ("x-check", "naïve")])
def test_refuses_a_header_httpx_cannot_send_without_quoting_its_name_or_value(
    api: FakeApi, name: str, value: str
) -> None:
    with pytest.raises(TypeError) as caught:
        Wagyu(http_client=api.client()).swaps.terms(options={"headers": {name: value}})
    assert str(caught.value) == "getSwapTerms: the headers option holds a name or value that is not a valid header"
    assert api.requests == []


# --- timeouts, options and closing ------------------------------------------------------------------------------------


def timeouts(api: FakeApi, count: int) -> list[Any]:
    seen: list[Any] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request.extensions["timeout"]["read"])
        return respond({})

    api.queue(*([record] * count))
    return seen


def test_an_injected_client_keeps_its_own_timeout_unless_one_is_passed(api: FakeApi) -> None:
    seen = timeouts(api, 3)
    injected = httpx.Client(transport=httpx.MockTransport(api._handle), timeout=12)
    Wagyu(http_client=injected).raw.request("getSwapTerms")
    Wagyu(http_client=injected, timeout=3).raw.request("getSwapTerms")
    Wagyu(http_client=injected).raw.request("getSwapTerms", options={"timeout": 4})
    assert seen == [12, 3, 4]


def test_the_sdks_own_client_waits_30_seconds_per_phase() -> None:
    wagyu = Wagyu()
    assert wagyu._transport.http.timeout == httpx.Timeout(30.0)
    wagyu.close()


def test_a_timeout_names_the_timeout_it_ran_with(api: FakeApi) -> None:
    api.queue(httpx.ReadTimeout("slow"), httpx.ReadTimeout("slow"))
    injected = httpx.Client(transport=httpx.MockTransport(api._handle), timeout=12)
    with pytest.raises(WagyuTimeoutError, match="no response within 12 s"):
        Wagyu(http_client=injected, max_retries=0).swaps.terms()
    with pytest.raises(WagyuTimeoutError, match="no response within 2 s"):
        Wagyu(http_client=injected, max_retries=0, timeout=2).swaps.terms()


def test_with_options_takes_every_option_and_keeps_the_others(api: FakeApi, caplog: pytest.LogCaptureFixture) -> None:
    other = FakeApi()
    api.queue(respond({}))
    other.queue(respond({}))
    wagyu = Wagyu(http_client=api.client(), integrator_key="ik_test", base_url="https://api.example.test")
    changed = wagyu.with_options(base_url="https://other.example.test", max_retries=0, timeout=5, log_level="debug")
    with caplog.at_level(logging.DEBUG, logger="wagyu_sdk"):
        changed.raw.request("getSwapTerms")
    assert str(api.requests[0].url) == "https://other.example.test/v2/swaps/terms"
    assert api.requests[0].headers["x-integrator-key"] == "ik_test"
    assert api.requests[0].extensions["timeout"]["read"] == 5
    assert changed._transport.settings.max_retries == 0
    assert any(record.levelno == logging.DEBUG for record in caplog.records)
    # Another httpx client: the new client uses it, the original keeps its own.
    wagyu.with_options(http_client=other.client()).raw.request("getSwapTerms")
    assert (len(api.requests), len(other.requests)) == (1, 1)
    assert str(other.requests[0].url) == "https://api.example.test/v2/swaps/terms"


def test_closing_closes_the_sdks_own_connections_never_an_injected_or_shared_client() -> None:
    owned = Wagyu()
    shared = owned.with_options(timeout=5)
    shared.close()
    assert not owned._transport.http.is_closed
    owned.close()
    assert owned._transport.http.is_closed
    injected = httpx.Client()
    with Wagyu(http_client=injected):
        pass
    assert not injected.is_closed
    injected.close()


async def test_the_async_client_closes_only_its_own_connections() -> None:
    injected = httpx.AsyncClient()
    async with AsyncWagyu(http_client=injected):
        pass
    assert not injected.is_closed
    await injected.aclose()
    async with AsyncWagyu() as wagyu:
        own = wagyu._transport.http
    assert own.is_closed


# --- errors survive pickling ----------------------------------------------------------------------------------------


def test_every_error_survives_a_pickle_round_trip() -> None:
    api = WagyuApiError(
        "too small",
        status=400,
        code="amount_below_minimum",
        operation="quoteSwap",
        retry_after=None,
        min_amount_usd=25.0,
        reason="a_reason",
        rate_limit_resource="quotes",
        max_payees=10,
        param="fromAmount",
        request_id="req_00000000000000000000000001",
        outcome_unknown=True,
        body={"code": "amount_below_minimum"},
    )
    token = Token(
        chain_id=1, token=str(USDT["address"]), symbol="USDT", decimals=6, name="Tether", logo_url=None, price_usd=None
    )
    errors: list[WagyuError] = [
        api,
        WagyuError("plain"),
        WagyuReadBackError(
            "the refund address of SW1 was saved, but the order could not be read back: down",
            operation="submitRefundAddress",
            request_id="req_00000000000000000000000002",
        ),
        WagyuConnectionError("createSwapOrder: refused", operation="createSwapOrder", outcome_unknown=True),
        WagyuTimeoutError("getSwapTerms: no response within 30 s", operation="getSwapTerms"),
        WagyuResponseValidationError(
            "getSwapTerms: cannot read",
            operation="getSwapTerms",
            body={"x": 1},
            request_id="req_00000000000000000000000003",
        ),
        WagyuResponseValidationError(
            "createSwapOrder: cannot read",
            operation="createSwapOrder",
            body={"orderId": "SW1"},
            created_order_id="SW1",
            created_session_id="session-1",
        ),
        WagyuTokenError(
            '"USDT" names 2 tokens', reason="ambiguous", chain_id=1, query="USDT", direction="from", candidates=(token,)
        ),
        WagyuDepositAddressError(
            "SW1 is expired: do not send to its deposit address",
            reason="order_ended",
            order=adapt.to_created_swap(CREATED["created-swap"]),
        ),
    ]
    for error in errors:
        restored = pickle.loads(pickle.dumps(error))
        assert (type(restored), str(restored), restored.__dict__) == (type(error), str(error), error.__dict__)
    restored_api = pickle.loads(pickle.dumps(api))
    assert (restored_api.code, restored_api.short_message, restored_api.min_amount_usd, restored_api.max_payees) == (
        "amount_below_minimum",
        "too small",
        25.0,
        10,
    )
    assert (restored_api.param, restored_api.request_id) == ("fromAmount", "req_00000000000000000000000001")


# --- the version, amounts and decimals ------------------------------------------------------------------------------


def test_the_version_falls_back_when_the_package_is_not_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    def missing(name: str) -> str:
        raise metadata.PackageNotFoundError(name)

    monkeypatch.setattr(metadata, "version", missing)
    assert _base._installed_version() == "0+unknown"


# Arabic-Indic and fullwidth digits, written as escapes: digits Python's own int() and Decimal() accept.
@pytest.mark.parametrize("amount", ["\u0661\u0662", "1.\u0665", "\uff11", "1e3", "+1", ".5", "1.", "-1", "", "1_000"])
def test_refuses_an_amount_that_is_not_plain_ascii_digits(amount: str) -> None:
    with pytest.raises(ValueError, match="not a non-negative decimal"):
        parse_units(amount, 8)


@pytest.mark.parametrize("decimals", [-1, 256, 1.5, True])
def test_refuses_decimals_outside_0_to_255(decimals: Any) -> None:
    with pytest.raises(ValueError, match="decimals must be an integer from 0 to 255"):
        parse_units("1", decimals)
    with pytest.raises(ValueError, match="decimals must be an integer from 0 to 255"):
        format_units("1", decimals)
    assert format_units("1", 255).endswith("1")


def test_money_reads_decimal_strings_as_typescript_does() -> None:
    for text in ("\u0661\u0662", "1e5", "+1", ".5", "NaN", "Infinity"):
        with pytest.raises(ValueError, match="not a decimal"):
            number_to_decimal(text)
        with pytest.raises(ValueError, match="not a decimal"):
            compare_decimals(text, "0")
    with pytest.raises(ValueError, match="not a decimal"):
        add_decimals(["1", "\u0662"])
    assert (number_to_decimal(" 1.50 "), compare_decimals("25", "24.999"), round_decimal("2.345", 2)) == (
        "1.5",
        1,
        "2.35",
    )
    with pytest.raises(ValueError, match="not a non-negative decimal"):
        Wagyu().swaps.quote("BTC", "XMR", amount="\u0660.\u0660\u0661")


# --- the async client cancels the other lookup when one fails ------------------------------------------------------


async def test_the_async_client_cancels_the_other_asset_lookup_when_one_fails() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def handle(request: httpx.Request) -> httpx.Response:
        started.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return respond({"tokens": []})

    async def fail_later(value: str) -> None:
        await started.wait()
        raise TypeError(f"unknown chain {value!r}")

    async with AsyncWagyu(http_client=httpx.AsyncClient(transport=httpx.MockTransport(handle))) as wagyu:
        lookup = wagyu.swaps._resolve(("ethereum", "USDT"), "from", None)
        with pytest.raises(TypeError, match="unknown chain"):
            await _base.agather(lookup, fail_later("atlantis"))
    assert cancelled.is_set()


async def test_the_async_quote_fails_at_once_on_an_unknown_asset_and_leaves_no_lookup_running() -> None:
    async def handle(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(60)
        return respond({"tokens": []})

    async with AsyncWagyu(http_client=httpx.AsyncClient(transport=httpx.MockTransport(handle))) as wagyu:
        with pytest.raises(TypeError, match='unknown chain "atlantis"'):
            await asyncio.wait_for(wagyu.swaps.quote(("ethereum", "USDT"), ("atlantis", "X"), amount="1"), timeout=5)
    # The lookup of the other asset, stuck on a slow response, never outlives the failed call.
    assert all(task.done() for task in asyncio.all_tasks() if task is not asyncio.current_task())


async def test_agather_returns_the_results_in_order() -> None:
    async def value(item: int, delay: float) -> int:
        await asyncio.sleep(delay)
        return item

    assert await _base.agather(value(1, 0.02), value(2, 0)) == (1, 2)

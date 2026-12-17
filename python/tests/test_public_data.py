"""The public data methods, against the same responses as the TypeScript SDK's public-data tests."""

from __future__ import annotations

from typing import Any

import pytest

from wagyu_sdk import AsyncWagyu, Wagyu, WagyuApiError, WagyuResponseValidationError

from .conftest import FakeApi, respond

NOW = "2026-11-27T12:00:00.000Z"

# --- points.leaderboard -----------------------------------------------------------------------------------------------

LEADER = {
    "address": "0x8a1c00000000000000000000000000000000b1d9",
    "volumeUsd": 1234.567,
    "eligibleOrderVolumeUsd": 1200,
    "bonusVolumeUsd": 34.5,
    "wagyu": 1300.25,
    "tradeCount": 4,
    "lastOrderAt": NOW,
    "rank": 1,
    "totalVolume": 1234.567,
}


def test_reads_the_ranked_rows_like_a_points_balance_with_the_limit_asked(api: FakeApi) -> None:
    api.queue(respond({"data": [LEADER]}))
    entries = Wagyu(http_client=api.client()).points.leaderboard(limit=10)

    assert [entry.model_dump(mode="json", by_alias=True) for entry in entries] == [
        {
            "rank": 1,
            "address": LEADER["address"],
            "total": "1300.25",
            "orderCount": 4,
            "volumeUsd": "1234.57",
            "eligibleVolumeUsd": "1200",
            "bonusVolumeUsd": "34.5",
            "totalVolume": "1234.567",
            "lastOrderAt": NOW,
        }
    ]
    request = api.requests[0]
    assert (request.url.path, request.url.params["limit"]) == ("/v2/points/leaderboard", "10")
    assert "x-session-id" not in request.headers


def test_sends_no_limit_when_none_is_asked_and_fails_the_read_of_a_rank_that_is_not_an_integer(api: FakeApi) -> None:
    api.queue(respond({"data": []}), respond({"data": [{**LEADER, "rank": 1.5}]}))
    wagyu = Wagyu(http_client=api.client())

    assert wagyu.points.leaderboard() == []
    assert api.requests[0].url.query == b""
    with pytest.raises(WagyuResponseValidationError) as caught:
        wagyu.points.leaderboard()
    assert caught.value.operation == "getPointsLeaderboard"


def test_keeps_total_volume_to_its_decimal_precision_and_reads_one_that_is_not_a_number_as_none(api: FakeApi) -> None:
    api.queue(
        respond({"data": [{**LEADER, "totalVolume": 98765.4321}]}),
        respond({"data": [{**LEADER, "totalVolume": "98765"}]}),
    )
    wagyu = Wagyu(http_client=api.client())

    [kept] = wagyu.points.leaderboard()
    assert (kept.total_volume, kept.volume_usd) == ("98765.4321", "1234.57")
    [unreadable] = wagyu.points.leaderboard()
    assert unreadable.total_volume is None


# --- recent orders ----------------------------------------------------------------------------------------------------

RECENT = {
    "orderId": "row-1",
    "status": "completed",
    "from": "BTC",
    "fromChainId": 20000000000001,
    "fromAmount": "1000000",
    "fromTokenDecimals": 8,
    "to": "XMR",
    "toChainId": 0,
    "toAmount": "1290000000000",
    "toTokenDecimals": 12,
    "createdAt": NOW,
    "completedAt": NOW,
}


def test_reads_each_recent_row_with_a_key_that_is_not_an_order_id_and_its_amounts_with_their_decimals(
    api: FakeApi,
) -> None:
    api.queue(respond([RECENT]))
    [recent] = Wagyu(http_client=api.client()).swaps.recent()

    assert recent.model_dump(mode="json", by_alias=True) == {
        "key": "row-1",
        "status": "completed",
        "from": {"symbol": "BTC", "chainId": 20000000000001, "amount": {"atomic": "1000000", "formatted": "0.01"}},
        "to": {"symbol": "XMR", "chainId": 0, "amount": {"atomic": "1290000000000", "formatted": "1.29"}},
        "createdAt": NOW,
        "completedAt": NOW,
    }
    assert not hasattr(recent, "id")
    assert api.requests[0].url.path == "/v2/recent-swaps"


def test_reads_an_amount_without_decimals_or_that_is_not_atomic_as_none_and_a_missing_chain_as_none(
    api: FakeApi,
) -> None:
    sparse = {
        "orderId": "row-2",
        "status": "completed",
        "from": "XMR",
        "to": "HXMR",
        "createdAt": None,
        "completedAt": None,
    }
    api.queue(respond([sparse, {**RECENT, "fromAmount": "0.01", "toTokenDecimals": 300}]))
    bare, malformed = Wagyu(http_client=api.client()).bridges.recent()

    assert bare.model_dump(mode="json", by_alias=True) == {
        "key": "row-2",
        "status": "completed",
        "from": {"symbol": "XMR", "chainId": None, "amount": None},
        "to": {"symbol": "HXMR", "chainId": None, "amount": None},
        "createdAt": None,
        "completedAt": None,
    }
    assert (malformed.from_.amount, malformed.to.amount) == (None, None)
    assert api.requests[0].url.path == "/v2/bridges/recent"


def test_keeps_each_recent_rows_status_and_reads_one_this_version_does_not_know_as_none(api: FakeApi) -> None:
    api.queue(respond([RECENT, {**RECENT, "orderId": "row-3", "status": "settled"}, {**RECENT, "status": 7}]))
    rows = Wagyu(http_client=api.client()).swaps.recent()
    assert [row.status for row in rows] == ["completed", None, None]


# --- nodes.list -------------------------------------------------------------------------------------------------------

NODES = ["node-1.example.test:18089", "https://node-2.example.test:18089"]


def test_lists_the_nodes_in_the_order_of_priority_the_api_gives_from_the_public_route(api: FakeApi) -> None:
    api.queue(respond({"nodes": NODES}))
    assert Wagyu(http_client=api.client()).nodes.list() == NODES
    request = api.requests[0]
    assert (request.method, request.url.path) == ("GET", "/v2/nodes")
    assert "x-session-id" not in request.headers


def test_leaves_out_an_entry_that_is_not_a_node_and_fails_a_response_without_a_list(api: FakeApi) -> None:
    api.queue(respond({"nodes": [NODES[0], "", 42]}), respond({}))
    wagyu = Wagyu(http_client=api.client())
    assert wagyu.nodes.list() == [NODES[0]]
    with pytest.raises(WagyuResponseValidationError) as caught:
        wagyu.nodes.list()
    assert caught.value.operation == "listNodes"


async def test_the_async_client_lists_the_nodes(api: FakeApi) -> None:
    api.queue(respond({"nodes": NODES}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        assert await wagyu.nodes.list() == NODES


# --- bridges.terms ----------------------------------------------------------------------------------------------------

BRIDGE_TERMS = {
    "fees": {
        "depositFeeRate": 0.001,
        "withdrawalFeeRate": 0.0025,
        "withdrawalFlat": {"xmr": 0.0005, "trx": 1.5, "zec": 0.0001},
        "withdrawalFlatXmr": 0.0005,
        "withdrawalFlatTrx": 1.5,
    },
    "minimums": {"xmr": 0.01, "trx": 10, "zec": 0.001},
    "assets": [
        {"key": "xmr", "deposit": True, "withdraw": False},
        {"key": "trx", "deposit": False, "withdraw": False},
        {"key": "zec", "deposit": True, "withdraw": True},
    ],
}


def test_states_the_bridge_fee_rates_the_per_asset_tables_and_every_asset_closed_ones_included(api: FakeApi) -> None:
    api.queue(respond(BRIDGE_TERMS), respond(BRIDGE_TERMS))
    wagyu = Wagyu(http_client=api.client())
    terms = wagyu.bridges.terms()

    assert (terms.deposit_fee_bps, terms.withdrawal_fee_bps) == (10, 25)
    assert terms.withdrawal_flat_fees == {"xmr": "0.0005", "trx": "1.5", "zec": "0.0001"}
    assert terms.minimums == {"xmr": "0.01", "trx": "10", "zec": "0.001"}
    closed = next(asset for asset in terms.assets if asset.key == "trx")
    assert (closed.deposit.enabled, closed.withdrawal.enabled) == (False, False)
    assert api.requests[0].url.path == "/v2/bridges/terms"
    # `assets` still lists the open ones only.
    assert "trx" not in [asset.key for asset in wagyu.bridges.assets()]


# --- swaps.route_stats ------------------------------------------------------------------------------------------------

ROUTE_STATS = {
    "asOf": NOW,
    "basis": "projection_system_seconds",
    "cohort": "completed_at",
    "minimumSamples": 5,
    "windowDays": 30,
    "windowStart": "2026-10-28T12:00:00.000Z",
    "routes": [
        {
            "fromChainId": 20000000000001,
            "fromToken": "bitcoin",
            "toChainId": 0,
            "toToken": "XMR",
            "sampleCount": 12,
            "medianSeconds": 1260,
        },
        {
            "fromChainId": 1,
            "fromToken": "0x0000000000000000000000000000000000000000",
            "toChainId": 0,
            "toToken": "XMR",
            "sampleCount": 2,
            "medianSeconds": None,
        },
    ],
}


def test_reads_each_route_with_sides_a_quote_takes_as_they_are(api: FakeApi) -> None:
    api.queue(respond(ROUTE_STATS), respond({"toAmount": "1", "fromAmount": "100000000"}))
    wagyu = Wagyu(http_client=api.client())
    stats = wagyu.swaps.route_stats()

    assert (stats.as_of, stats.window_start, stats.window_days, stats.minimum_samples) == (
        NOW,
        "2026-10-28T12:00:00.000Z",
        30,
        5,
    )
    assert [(route.from_, route.to, route.samples, route.median_seconds) for route in stats.routes] == [
        ((20000000000001, "bitcoin"), (0, "XMR"), 12, 1260),
        ((1, "0x0000000000000000000000000000000000000000"), (0, "XMR"), 2, None),
    ]
    assert api.requests[0].url.path == "/v2/swaps/route-stats"
    route = stats.routes[0]
    wagyu.swaps.quote(route.from_, route.to, amount="1")
    assert {key: api.body(1)[key] for key in ("fromChainId", "fromToken", "toToken")} == {
        "fromChainId": 20000000000001,
        "fromToken": "bitcoin",
        "toToken": "XMR",
    }


# --- stats.daily ------------------------------------------------------------------------------------------------------

PERIOD = {"orders": 10, "completed": 8, "failed": 1, "swaps": 7, "bridge": 3, "volumeUsd": 12345.678}


def test_asks_for_the_freshness_metadata_and_reads_volumes_to_the_cent(api: FakeApi) -> None:
    metadata = {
        "asOf": NOW,
        "dayBasis": "created_at_utc",
        "currentProducts": ["swap", "bridge"],
        "volumeIncludesLegacy": True,
        "orderCountsIncludeLegacy": True,
        "legacyAsOf": None,
        "unvaluedLegacyCompletedOrders": None,
    }
    api.queue(
        respond(
            {
                "stats24h": PERIOD,
                "totals": {**PERIOD, "orders": 100},
                "daily": [{**PERIOD, "date": "2026-11-27"}],
                "metadata": metadata,
            }
        )
    )
    stats = Wagyu(http_client=api.client()).stats.daily(days=7)

    read = {"orders": 10, "completed": 8, "failed": 1, "swaps": 7, "bridges": 3, "volumeUsd": "12345.68"}
    assert stats.model_dump(mode="json", by_alias=True) == {
        "asOf": NOW,
        "last24h": read,
        "total": {**read, "orders": 100},
        "days": [{**read, "date": "2026-11-27"}],
    }
    request = api.requests[0]
    assert request.url.path == "/v2/stats/daily"
    assert dict(request.url.params) == {"days": "7", "includeMetadata": "true"}


async def test_states_no_freshness_when_the_response_has_no_metadata(api: FakeApi) -> None:
    api.queue(respond({"stats24h": PERIOD, "totals": PERIOD, "daily": []}))
    async with AsyncWagyu(http_client=api.async_client()) as wagyu:
        stats = await wagyu.stats.daily()
    assert stats.as_of is None
    assert "days" not in api.requests[0].url.params


# --- order reviews ----------------------------------------------------------------------------------------------------


def test_reads_a_review_with_either_proof_of_access_or_none_when_there_is_none(api: FakeApi) -> None:
    review = {
        "orderId": "SW1",
        "ratingSpeed": 5,
        "ratingRate": 4,
        "ratingExperience": 3,
        "comment": None,
        "createdAt": NOW,
    }
    api.queue(respond({"review": review}), respond({"review": None}))
    wagyu = Wagyu(http_client=api.client())

    read = wagyu.orders.review("SW1", session_id="s")
    assert read is not None
    assert read.model_dump(mode="json", by_alias=True) == {
        "speed": 5,
        "rate": 4,
        "experience": 3,
        "comment": None,
        "createdAt": NOW,
    }
    assert wagyu.orders.review("SW1", recipient="<Monero address>") is None
    by_session, by_recipient = api.requests
    assert (by_session.url.path, by_session.headers["x-session-id"]) == ("/v2/orders/SW1/review", "s")
    assert by_recipient.url.params["verify"] == "<Monero address>"


def test_submits_a_review_with_the_owner_session_leaving_out_a_comment_not_given(api: FakeApi) -> None:
    api.queue(respond({"success": True}), respond({"success": True}))
    wagyu = Wagyu(http_client=api.client())

    wagyu.orders.set_review("SW1", speed=5, rate=4, experience=5, session_id="s")
    wagyu.orders.set_review("SW1", speed=1, rate=1, experience=1, comment="Slow.", session_id="s")

    assert [(request.method, request.url.path) for request in api.requests] == [
        ("PUT", "/v2/orders/SW1/review"),
        ("PUT", "/v2/orders/SW1/review"),
    ]
    assert api.body(0) == {"ratingSpeed": 5, "ratingRate": 4, "ratingExperience": 5}
    assert api.body(1) == {"ratingSpeed": 1, "ratingRate": 1, "ratingExperience": 1, "comment": "Slow."}
    assert api.requests[0].headers["x-session-id"] == "s"


def test_resends_a_review_after_an_outage(api: FakeApi, no_sleep: list[float]) -> None:
    api.queue(respond({"code": "unavailable", "error": "down"}, 503), respond({"success": True}))
    Wagyu(http_client=api.client()).orders.set_review("SW1", speed=5, rate=5, experience=5, session_id="s")
    assert len(api.requests) == 2


CONFLICT = {"code": "conflict", "error": "Review already submitted for this order"}


def stored_review(comment: str | None) -> dict[str, object]:
    return {
        "review": {
            "orderId": "SW1",
            "ratingSpeed": 5,
            "ratingRate": 4,
            "ratingExperience": 5,
            "comment": comment,
            "createdAt": NOW,
        }
    }


def test_succeeds_when_a_resend_finds_its_own_review_saved_by_the_attempt_whose_answer_was_lost(
    api: FakeApi, no_sleep: list[float]
) -> None:
    api.queue(
        respond({"code": "unavailable", "error": "down"}, 503),
        respond(CONFLICT, 409),
        respond(stored_review("Fast.")),
    )
    Wagyu(http_client=api.client()).orders.set_review(
        "SW1",
        speed=5,
        rate=4,
        experience=5,
        comment="Fast.",
        session_id="s",
        options={"headers": {"x-trace": "1"}},
    )

    read = api.requests[2]
    assert (read.method, read.url.path, read.headers["x-session-id"]) == ("GET", "/v2/orders/SW1/review", "s")
    assert "x-trace" not in read.headers


def test_refuses_with_the_conflict_when_the_order_already_has_a_different_review(api: FakeApi) -> None:
    api.queue(respond(CONFLICT, 409), respond(stored_review(None)))
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).orders.set_review(
            "SW1", speed=5, rate=4, experience=5, comment="Fast.", session_id="s"
        )
    assert (caught.value.code, caught.value.status) == ("conflict", 409)


# --- swaps.terms payout_options ---------------------------------------------------------------------------------------

TERMS = {
    "depositWindowMinutes": 60,
    "chains": [{"chainId": 1, "depositEnabled": True, "minDepositUsd": 20, "confirmations": {"min": 2, "max": 2}}],
    "partialDeposit": {"executesFromPercent": 99, "noticeFromPercent": 0.5, "continueFromUsd": 10},
    "recoveryCheckMinutes": 15,
    "integratorFee": {"maxPercent": 5},
    "defaultLimits": {
        "requestLimitPerMin": 600,
        "quoteLimitPerMin": 60,
        "createLimitPerMin": 6,
        "maxOpenOrders": 5,
        "openOrderWindowMinutes": 30,
    },
}


def test_reads_each_pair_that_may_split_or_delay_its_payout_and_none_when_the_terms_leave_them_out(
    api: FakeApi,
) -> None:
    api.queue(
        respond(
            {
                **TERMS,
                "payoutOptions": [
                    {
                        "fromChainId": 1,
                        "toChainId": 0,
                        "payees": {"maxCount": 10},
                        "delivery": {"windowsSeconds": [3600, 900]},
                    },
                    {
                        "fromChainId": 20000000000001,
                        "toChainId": 0,
                        "payees": {"maxCount": 1},
                        "delivery": {"windowsSeconds": []},
                    },
                    {
                        "fromChainId": "one",
                        "toChainId": 0,
                        "payees": {"maxCount": 10},
                        "delivery": {"windowsSeconds": []},
                    },
                    {
                        "fromChainId": 56,
                        "toChainId": 0,
                        "payees": {"maxCount": 0},
                        "delivery": {"windowsSeconds": [900]},
                    },
                ],
            }
        ),
        respond({**TERMS, "payoutOptions": []}),
        respond(TERMS),
    )
    wagyu = Wagyu(http_client=api.client())

    options = wagyu.swaps.terms().payout_options
    assert options is not None

    def windows(windows_seconds: list[int]) -> dict[str, Any]:
        return {"windowsSeconds": windows_seconds, "splitWindowsSeconds": None}

    assert [option.model_dump(mode="json", by_alias=True) for option in options] == [
        {
            "fromChainId": 1,
            "toChainId": 0,
            "payees": {"maxCount": 10},
            "delivery": windows([900, 3600]),
            "toTokens": None,
        },
        {"fromChainId": 20000000000001, "toChainId": 0, "payees": {"maxCount": 1}, "delivery": None, "toTokens": None},
        # A count the SDK cannot read is one address: a split is never offered on a guess.
        {"fromChainId": 56, "toChainId": 0, "payees": {"maxCount": 1}, "delivery": windows([900]), "toTokens": None},
    ]
    # An empty list says no pair splits or delays now; a missing one says nothing.
    assert wagyu.swaps.terms().payout_options == ()
    assert wagyu.swaps.terms().payout_options is None


def test_reads_the_tokens_a_split_may_pay_and_the_windows_only_a_split_may_choose(api: FakeApi) -> None:
    usdc = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
    to_token = {"fromChainId": 0, "toChainId": 42161, "payees": {"maxCount": 5}}
    api.queue(
        respond(
            {
                **TERMS,
                "payoutOptions": [
                    {
                        **to_token,
                        "delivery": {"windowsSeconds": [], "splitWindowsSeconds": [7200, 1800, 0, -60, 2.5, "900"]},
                        "toTokens": {
                            "native": True,
                            "standardErc20": False,
                            "listed": [usdc.upper().replace("0X", "0x"), 7, ""],
                        },
                    },
                    # Toward a token with no split window: no delay at all.
                    {
                        **to_token,
                        "delivery": {"windowsSeconds": [], "splitWindowsSeconds": []},
                        "toTokens": {"native": False},
                    },
                    # Split windows stated but unreadable: a split may choose none, one address still may.
                    {
                        **to_token,
                        "delivery": {"windowsSeconds": [600], "splitWindowsSeconds": "soon"},
                        "toTokens": "all",
                    },
                    {**to_token, "delivery": {"windowsSeconds": [600], "splitWindowsSeconds": None}, "toTokens": None},
                ],
            }
        )
    )
    options = Wagyu(http_client=api.client()).swaps.terms().payout_options
    assert options is not None
    nothing = {"native": False, "standardErc20": False, "listed": []}
    assert [option.model_dump(mode="json", by_alias=True) for option in options] == [
        {
            **to_token,
            "delivery": {"windowsSeconds": [], "splitWindowsSeconds": [1800, 7200]},
            "toTokens": {"native": True, "standardErc20": False, "listed": [usdc]},
        },
        # Stated but unreadable, a token field splits nothing: a split is never offered on a guess.
        {**to_token, "delivery": None, "toTokens": nothing},
        {**to_token, "delivery": {"windowsSeconds": [600], "splitWindowsSeconds": []}, "toTokens": nothing},
        {**to_token, "delivery": {"windowsSeconds": [600], "splitWindowsSeconds": None}, "toTokens": None},
    ]


def test_reads_how_many_addresses_a_route_pays_from_a_too_many_payees_refusal(api: FakeApi) -> None:
    too_many = {
        "code": "invalid_request",
        "error": "This route pays at most 10 addresses.",
        "reason": "too_many_payees",
        "maxPayees": 10,
    }
    api.queue(
        respond(too_many, 400),
        respond({**too_many, "maxPayees": True}, 400),
        respond({"code": "invalid_request", "error": "payees[1].address repeats payees[0].address."}, 400),
    )
    wagyu = Wagyu(http_client=api.client())
    read: list[tuple[str, str | None, int | None]] = []
    for _ in range(3):
        with pytest.raises(WagyuApiError) as caught:
            wagyu.swaps.quote("BTC", "XMR", amount="0.05", payee_shares_bps=[909] * 10 + [910])
        read.append((caught.value.code, caught.value.reason, caught.value.max_payees))
    assert read == [
        ("invalid_request", "too_many_payees", 10),
        ("invalid_request", "too_many_payees", None),
        ("invalid_request", None, None),
    ]


def test_reads_a_split_token_unsupported_refusal_the_output_token_is_paid_to_one_address(api: FakeApi) -> None:
    from wagyu_sdk.types import Asset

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
            400,
        ),
    )
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).swaps.quote("XMR", token, amount="1", payee_shares_bps=[5000, 5000])
    body = api.body(1)
    assert (body["toToken"], body["payeeSharesBps"]) == (token.token, [5000, 5000])
    error = caught.value
    assert (error.operation, error.code, error.reason, error.param, error.max_payees) == (
        "quoteSwap",
        "invalid_request",
        "split_token_unsupported",
        "toToken",
        1,
    )


def test_reads_an_amount_above_maximum_refusal_the_amount_field_sent_and_the_limit_in_the_message(
    api: FakeApi,
) -> None:
    api.queue(
        respond(
            {
                "code": "invalid_request",
                "error": "Amount is above the maximum (1000000000 USD).",
                "param": "fromAmount",
                "reason": "amount_above_maximum",
            },
            400,
        ),
    )
    with pytest.raises(WagyuApiError) as caught:
        Wagyu(http_client=api.client()).swaps.quote("BTC", "XMR", amount="100000")
    error = caught.value
    assert (error.operation, error.code, error.reason, error.param, error.short_message) == (
        "quoteSwap",
        "invalid_request",
        "amount_above_maximum",
        "fromAmount",
        "Amount is above the maximum (1000000000 USD).",
    )

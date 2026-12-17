"""The async client. `_sync_client.py` is generated from this file by scripts/unasync.py: edit here only."""

from __future__ import annotations

import builtins
import time
from asyncio import sleep as _sleep
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from decimal import Decimal
from types import TracebackType
from typing import Any, Literal, overload

import httpx

from . import _adapt as adapt
from ._base import (
    DEFAULT_TIMEOUT,
    AsyncPaginator,
    Call,
    ClientLogger,
    LogLevel,
    OrderTypes,
    Reply,
    RequestOptions,
    Settings,
    api_error,
    backoff,
    build_call,
    connection_error,
    for_other_requests,
    is_transient,
    loggable,
    order_access,
    owner_session,
    poll_interval,
    read_json,
    request_id_of,
    retry_wait,
    settings,
    transient_wait,
    visible_state,
)
from ._base import adapt as translate
from ._base import agather as _gather
from ._errors import WagyuApiError, WagyuDepositAddressError, WagyuError, WagyuReadBackError, WagyuTokenError
from ._model import (
    Asset,
    AssetRef,
    BridgeAsset,
    BridgeTerms,
    CreatedBridgeOrder,
    CreatedSwapOrder,
    DailyStats,
    Fill,
    LeaderboardEntry,
    OrderReview,
    OrderSummary,
    Page,
    PayeeShare,
    PointsBalance,
    Quote,
    ReadyDeposit,
    RecentOrder,
    RefundAddressSetOrder,
    RouteStats,
    SiteNotice,
    SwapAssets,
    SwapTerms,
    Token,
)
from ._model import BridgeOrder as BridgeOrderModel
from ._model import CoinflipOrder as CoinflipOrderModel
from ._model import SwapOrder as SwapOrderModel
from ._money import bps_to_percent
from ._operations import OperationId
from ._units import to_atomic

AnyOrder = SwapOrderModel | BridgeOrderModel | CoinflipOrderModel
AssetInput = str | tuple[str | int, str] | Asset | AssetRef
"""An asset in a request: a coin by symbol (`"BTC"`), `(chain, token)` with a chain name or id and a token symbol
or address (`("arbitrum", "USDC")`), or any `Asset`, `Token` or `AssetRef` the SDK returned (such as an order's
`swap.to_asset`)."""
OrderRef = str | AnyOrder
"""An order in a call: the order returned by `create` (it carries `session_id`), any order the SDK read, or an id
(with `session_id=...` or `recipient=...` beside it)."""


class AsyncTransport:
    """Sends API calls: URLs, credentials, timeouts, retries and errors."""

    def __init__(self, settings: Settings, http_client: httpx.AsyncClient | None) -> None:
        self.settings = settings
        self.log = ClientLogger(settings.log_level)
        self._owns_client = http_client is None
        # An injected client keeps its own timeout unless `timeout=` is passed; the SDK's own has the default.
        self.http = http_client if http_client is not None else httpx.AsyncClient(timeout=DEFAULT_TIMEOUT)

    def _timeout(self, call: Call) -> str:
        """The timeout `call` ran with, for an error message."""
        seconds = call.timeout if call.timeout is not None else self.http.timeout.read
        return "its timeout" if seconds is None else f"{seconds} s"

    async def send(
        self,
        operation: str,
        *,
        path: Mapping[str, str] | None = None,
        query: Mapping[str, object] | None = None,
        body: object = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> Any:
        """Sends an operation and returns its JSON body, or raises a WagyuError."""
        reply = await self.exchange(
            operation, path=path, query=query, body=body, session_id=session_id, options=options
        )
        return reply.data

    async def exchange(
        self,
        operation: str,
        *,
        path: Mapping[str, str] | None = None,
        query: Mapping[str, object] | None = None,
        body: object = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> Reply:
        """Sends an operation and returns its JSON body with the API's id for the request, or raises a WagyuError."""
        call = build_call(
            self.settings, operation, path=path, query=query, body=body, session_id=session_id, options=options
        )
        attempt = 0
        while True:
            self.log.debug("%s (attempt %d)", loggable(call), attempt)
            started = time.monotonic()
            try:
                response = await self.http.request(
                    call.method,
                    call.url,
                    headers=call.headers,
                    content=call.content,
                    timeout=httpx.USE_CLIENT_DEFAULT if call.timeout is None else call.timeout,
                )
            except httpx.HTTPError as cause:
                # Every httpx failure, not only a transport one: a broken encoding or too many redirects too.
                error = connection_error(call, cause, self._timeout(call))
            else:
                data = read_json(response)
                self.log.debug(
                    "%s %s (%d ms)", response.status_code, loggable(call), (time.monotonic() - started) * 1000
                )
                if response.is_success:
                    return Reply(data, request_id_of(response))
                api = api_error(call, response, data)
                wait = retry_wait(api, attempt, call)
                if wait is None:
                    if response.status_code >= 500:
                        self.log.error("%s: %s %s", operation, api.status, api.code)
                    raise api
                self.log.warning("%s: %s %s; retrying in %d ms", operation, api.status, api.code, wait * 1000)
                await _sleep(wait)
                attempt += 1
                continue
            if attempt >= call.max_retries:
                self.log.error("%s", error)
                raise error
            wait = backoff(attempt)
            self.log.warning("%s; retrying in %d ms", error, wait * 1000)
            await _sleep(wait)
            attempt += 1

    async def aclose(self) -> None:
        if self._owns_client:
            await self.http.aclose()


class AsyncSwaps:
    """Cross-chain swaps: list assets, quote, create. Follow the order with `wagyu.orders`."""

    def __init__(self, transport: AsyncTransport, tokens: adapt.TokenCache, types: OrderTypes) -> None:
        self._transport = transport
        self._tokens = tokens
        self._types = types

    async def quote(
        self,
        from_: AssetInput,
        to: AssetInput,
        *,
        amount: str | Decimal | None = None,
        to_amount: str | Decimal | None = None,
        recipient: str | None = None,
        integrator_fee_bps: int | None = None,
        payee_shares_bps: Sequence[int] | None = None,
        options: RequestOptions | None = None,
    ) -> Quote:
        """Quotes a swap. Pass `amount` (what is sent) or `to_amount` (what must arrive) as a decimal string such as
        `"0.01"`.

        Assets are `"BTC"`, `("arbitrum", "USDC")`, `("ethereum", "0x…")`, or any `Asset` or `AssetRef` the SDK
        returned. Free, moves no funds, and retried on rate limits and outages.

        Orders are created for the amount sent: after a `to_amount` quote, pass `amount=quote.from_.formatted` to
        `swaps.create`. The API may reject a `to_amount` quote with `invalid_request` when it cannot compute it in time
        (mostly with Bitcoin as the source); quote by `amount` instead.

        `payee_shares_bps` are the shares, in basis points, a split create will give its addresses (summing to 10,000,
        each at least 100): the quote then states `payees.expected`, `to` split by them, and `minimum_usd` the split's
        minimum. `quote.payees.max_count` says how many addresses the route may pay, and `quote.delivery` the payout
        delays it offers. A split the route refuses raises WagyuApiError (see its `max_payees`).

        Raises WagyuTokenError when `from_` or `to` names no token on its chain, or several.

        Example:
            quote = await wagyu.swaps.quote("BTC", "XMR", amount="0.01")
            if quote.below_minimum:
                print(f"the minimum is ${quote.minimum_usd}")
            elif quote.to is not None:
                print(quote.to.formatted, "XMR")
        """
        if (amount is None) == (to_amount is None):
            raise TypeError("pass exactly one of amount (what is sent) or to_amount (what must arrive)")
        lookup = for_other_requests(options)
        source, target = await _gather(self._resolve(from_, "from", lookup), self._resolve(to, "to", lookup))
        amounts = (
            {"fromAmount": to_atomic(amount, source.decimals)}
            if amount is not None
            else {"toAmount": to_atomic(to_amount, target.decimals, "to_amount")}
        )
        body: dict[str, Any] = {
            "fromChainId": source.chain_id,
            "fromToken": source.token,
            "toChainId": target.chain_id,
            "toToken": target.token,
            **amounts,
        }
        if recipient is not None:
            body["toAddress"] = recipient
        if integrator_fee_bps is not None:
            body["integratorFeePercent"] = bps_to_percent(integrator_fee_bps)
        if payee_shares_bps is not None:
            body["payeeSharesBps"] = list(payee_shares_bps)
        reply = await self._transport.exchange("quoteSwap", body=body, options=options)
        sent = amounts.get("fromAmount")
        return translate("quoteSwap", lambda quote: adapt.to_swap_quote(quote, source, target, sent), reply)

    @overload
    async def create(
        self,
        from_: AssetInput,
        to: AssetInput,
        *,
        amount: str | Decimal,
        recipient: str,
        payees: None = None,
        refund_address: str | None = None,
        integrator_fee_bps: int | None = None,
        session_id: str | None = None,
        delivery_window_seconds: int | None = None,
        auto_delete: bool | None = None,
        options: RequestOptions | None = None,
    ) -> CreatedSwapOrder: ...

    @overload
    async def create(
        self,
        from_: AssetInput,
        to: AssetInput,
        *,
        amount: str | Decimal,
        payees: Sequence[PayeeShare],
        recipient: None = None,
        refund_address: str | None = None,
        integrator_fee_bps: int | None = None,
        session_id: str | None = None,
        delivery_window_seconds: int | None = None,
        auto_delete: bool | None = None,
        options: RequestOptions | None = None,
    ) -> CreatedSwapOrder: ...

    async def create(
        self,
        from_: AssetInput,
        to: AssetInput,
        *,
        amount: str | Decimal,
        recipient: str | None = None,
        payees: Sequence[PayeeShare] | None = None,
        refund_address: str | None = None,
        integrator_fee_bps: int | None = None,
        session_id: str | None = None,
        delivery_window_seconds: int | None = None,
        auto_delete: bool | None = None,
        options: RequestOptions | None = None,
    ) -> CreatedSwapOrder:
        """Creates a swap order. `order.deposit` says where to send the funds.

        Keep `order.session_id` private: it is the only credential that can act on the order. Sent once: never
        retried, since the API has no idempotency key and retrying after a timeout could open a second order. When it
        fails with `outcome_unknown`, or is interrupted after it was sent, the order may exist: look for it with
        `wagyu.orders.list(session_id=...)` before creating again.

        `refund_address` is only for a source with no on-chain sender to refund: today Monero, as an address on that
        chain. Leave it out for every other source: a refund goes back to the wallet that paid, and the API refuses
        the field with a WagyuApiError (`invalid_request`). A Monero order created without one asks for it
        (`next_action` is `refund_address`) before refunding.

        Pass `recipient` to pay one address, or `payees` to split the output between several, each a `PayeeShare` with
        its share in basis points (the shares sum to 10,000, each at least 100). A split is only where the quote's
        `payees.max_count` is more than 1 (a swap paying out XMR from any source but XMR, and XMR to a token where
        `wagyu.swaps.terms()` lists the pair and the token in `payout_options`), with at most that many distinct
        addresses: on Monero, standard addresses or subaddresses (an integrated address can only be paid alone). A split
        the route refuses raises (see `WagyuApiError.max_payees`). Its minimum is the source chain's divided by the
        smallest share: quote with the same `payee_shares_bps` to see it. A split order has no coinflip bonus.
        `delivery_window_seconds` pays the output at a random time within that window once the swap has run (one of
        `quote.delivery.windows_seconds`; toward a token, only with a split: see
        `SwapPayoutDelivery.split_windows_seconds`); a split order pays each address at its own time within it. The
        windows offered do not overlap: a window pays between the next-shorter one offered and itself (the shortest
        from 0), so choosing 1800 where `[900, 1800]` is offered pays between 15 and 30 minutes.

        `auto_delete=True` deletes the order automatically about 10 minutes after it is finished, as
        `wagyu.orders.delete` would: it leaves its session's order list, every read of it (with its session or its
        recipient) is refused, and nothing more can be asked of it. An order still held for a check is deleted once
        the check ends. Default False. A read with the owner session states it as `order.auto_delete`.

        Raises TypeError when both or neither of `recipient` and `payees` are given; nothing was sent. Raises
        WagyuTokenError when `from_` or `to` names no token on its chain, or several; nothing was created.

        Example:
            order = await wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address)
            deposit = order.deposit
            print(f"Send {deposit.amount.formatted if deposit.amount else ''} BTC to {deposit.address}")
            done = await wagyu.orders.wait(order, max_wait=3600)
        """
        if (recipient is None) == (payees is None):
            raise TypeError("pass exactly one of recipient (one address) or payees (a split between several)")
        payout: dict[str, Any] = (
            {"toAddress": recipient}
            if recipient is not None
            else {"payees": [{"address": payee.address, "shareBps": payee.share_bps} for payee in payees or ()]}
        )
        lookup = for_other_requests(options)
        source, target = await _gather(self._resolve(from_, "from", lookup), self._resolve(to, "to", lookup))
        body: dict[str, Any] = {
            "fromChainId": source.chain_id,
            "fromToken": source.token,
            "toChainId": target.chain_id,
            "toToken": target.token,
            "fromAmount": to_atomic(amount, source.decimals),
            **payout,
        }
        if refund_address is not None:
            body["refundAddress"] = refund_address
        if delivery_window_seconds is not None:
            body["delivery"] = {"windowSeconds": delivery_window_seconds}
        if auto_delete is not None:
            body["autoDelete"] = auto_delete
        if session_id is not None:
            body["sessionId"] = session_id
        if integrator_fee_bps is not None:
            body["integratorFeePercent"] = bps_to_percent(integrator_fee_bps)
        reply = await self._transport.exchange("createSwapOrder", body=body, options=options)
        order = translate(
            "createSwapOrder",
            lambda created: adapt.to_created_swap(
                created, refund_address, delivery_window_seconds, auto_delete is True
            ),
            reply,
        )
        self._types.set(order.id, order.type)
        return order

    async def assets(self, *, options: RequestOptions | None = None) -> SwapAssets:
        """The chains available for swaps, and the featured tokens."""
        reply = await self._transport.exchange("getSwapAssets", options=options)
        assets = translate("getSwapAssets", adapt.to_swap_assets, reply)
        self._tokens.remember(assets.featured)
        return assets

    def tokens(
        self,
        *,
        direction: Literal["from", "to"] = "from",
        chain: str | int | None = None,
        q: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        options: RequestOptions | None = None,
    ) -> AsyncPaginator[Token]:
        """The tokens a swap can send (or, with `direction="to"`, pay out). Await `.page()` for one page, or iterate it
        to get every match.

        Example:
            async for token in wagyu.swaps.tokens(q="usdt"):
                print(token.chain_id, token.symbol, token.token)
        """
        chain_id = None if chain is None else adapt.chain_id_of(chain)

        async def read(page: str | None) -> Page[Token]:
            query = {"direction": direction, "chainId": chain_id, "q": q, "limit": limit, "offset": page}
            reply = await self._transport.exchange("getSwapAssetTokens", query=query, options=options)
            tokens = translate("getSwapAssetTokens", adapt.to_token_page, reply)
            self._tokens.remember(tokens.data)
            return tokens

        return AsyncPaginator(read, cursor)

    async def terms(self, *, options: RequestOptions | None = None) -> SwapTerms:
        """The swap rules: deposit window, per-chain minimum and confirmations, the maximum integrator fee, and the
        payout options of each pair (`payout_options`: how many addresses a split may pay, the output tokens it may
        pay, its delays)."""
        return translate(
            "getSwapTerms", adapt.to_swap_terms, await self._transport.exchange("getSwapTerms", options=options)
        )

    async def recent(self, *, options: RequestOptions | None = None) -> list[RecentOrder]:
        """Recently completed swaps, as a public feed shows them: no customer, and no order to open (`key` is a row
        key, not an order id). Retried on rate limits and outages.

        Raises WagyuApiError when the API refuses the read, WagyuConnectionError when no response arrives.

        Example:
            for row in await wagyu.swaps.recent():
                print(row.key, row.from_.symbol, row.to.symbol)
        """
        reply = await self._transport.exchange("getRecentSwaps", options=options)
        return translate("getRecentSwaps", adapt.to_recent_orders, reply)

    async def route_stats(self, *, options: RequestOptions | None = None) -> RouteStats:
        """How long each swap route took over the last `window_days` days: the median seconds from the detected deposit
        to the order's last processing step, per pair of assets. Retried on rate limits and outages.

        Raises WagyuApiError when the API refuses the read, WagyuConnectionError when no response arrives.

        Example:
            stats = await wagyu.swaps.route_stats()
            route = next(each for each in stats.routes if each.median_seconds is not None)
            quote = await wagyu.swaps.quote(route.from_, route.to, amount="1")
        """
        reply = await self._transport.exchange("getSwapRouteStats", options=options)
        return translate("getSwapRouteStats", adapt.to_route_stats, reply)

    async def _resolve(
        self, value: AssetInput, direction: Literal["from", "to"], options: RequestOptions | None
    ) -> Asset:
        """The asset a request names, with its decimals."""
        if isinstance(value, str):
            coin = adapt.coin_by_symbol(value)
            if coin is None:
                raise TypeError(
                    f'"{value}" is not a coin the SDK knows by symbol: name its chain, as in ("ethereum", "{value}")'
                )
            return coin
        if isinstance(value, Asset | AssetRef):
            return await self._lookup(value.chain_id, value.token, direction, options)
        if isinstance(value, tuple) and len(value) == 2:
            chain, token = value
            chain_id = adapt.chain_id_of(chain)
            coin = adapt.native_asset(chain_id)
            if coin is not None and (coin.symbol.upper() == token.upper() or adapt.same_token(coin.token, token)):
                return coin
            return await self._lookup(chain_id, token, direction, options)
        raise TypeError(f'{direction} must be a coin symbol ("BTC"), (chain, token), or an asset the SDK returned')

    async def _lookup(
        self, chain_id: int, token: str, direction: Literal["from", "to"], options: RequestOptions | None
    ) -> Asset:
        """A token by address or symbol, from the cache or looked up through the API."""
        known = self._tokens.known(chain_id, token)
        if known is not None:
            return known
        page = await self.tokens(direction=direction, chain=chain_id, q=token, limit=50, options=options).page()
        on_chain = [each for each in page.data if each.chain_id == chain_id]
        for each in on_chain:
            if adapt.same_token(each.token, token):
                return Asset(chain_id=chain_id, token=each.token, symbol=each.symbol, decimals=each.decimals)
        # Prefer the exact spelling of a symbol: impostor tokens often copy it in another case ("Usdt").
        exact = [each for each in on_chain if each.symbol == token]
        matches = exact or [each for each in on_chain if each.symbol.upper() == token.upper()]
        unique = list({each.token: each for each in matches}.values())
        if len(unique) == 1:
            found = unique[0]
            return Asset(chain_id=chain_id, token=found.token, symbol=found.symbol, decimals=found.decimals)
        if unique:
            addresses = ", ".join(each.token for each in unique)
            raise WagyuTokenError(
                f'"{token}" names {len(unique)} tokens on chain {chain_id} ({addresses}): pass the address',
                reason="ambiguous",
                chain_id=chain_id,
                query=token,
                direction=direction,
                candidates=tuple(unique),
            )
        verb = "send" if direction == "from" else "pay out"
        raise WagyuTokenError(
            f'no token "{token}" on chain {chain_id} that a swap can {verb}: search with wagyu.swaps.tokens(q=...)',
            reason="not_found",
            chain_id=chain_id,
            query=token,
            direction=direction,
            candidates=(),
        )


class AsyncBridges:
    """The native bridge: a coin to its wrapped token and back."""

    def __init__(self, transport: AsyncTransport, types: OrderTypes) -> None:
        self._transport = transport
        self._types = types

    async def quote(
        self,
        *,
        asset: str,
        direction: Literal["deposit", "withdraw"],
        amount: str | Decimal,
        sender_address: str | None = None,
        options: RequestOptions | None = None,
    ) -> Quote:
        """Quotes a bridge amount, given as a decimal string such as `"10"`.

        For a withdrawal, pass `sender_address`, the address that will send the wrapped token: the quote then applies
        that address's fee, including a market maker's waiver, which holds only when this one address sends all of the
        withdrawal's tokens. Raises TypeError for an asset key this SDK version does not know.

        Example:
            quote = await wagyu.bridges.quote(asset="xmr", direction="withdraw", amount="10", sender_address=sender)
            if quote.below_minimum or quote.to is None:
                print("below the minimum of", quote.minimum.formatted if quote.minimum else "?")
            else:
                print(quote.to.formatted, quote.to.asset.symbol, "after", quote.fee_bps, "bps")
        """
        key = adapt.bridge_asset_key(asset)
        assets = adapt.bridge_assets(key)
        if assets is None:
            raise TypeError(f'the SDK does not know the decimals of bridge asset "{key}"')
        query = {
            "asset": key,
            "direction": direction,
            "amount": to_atomic(amount, assets[0].decimals),
            "senderAddress": sender_address,
        }
        reply = await self._transport.exchange("quoteBridge", query=query, options=options)
        return translate("quoteBridge", adapt.to_bridge_quote, reply)

    async def create(
        self,
        *,
        asset: str,
        direction: Literal["deposit", "withdraw"],
        recipient: str,
        refund_address: str | None = None,
        sender_address: str | None = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> CreatedBridgeOrder:
        """Creates a bridge order. Sent once: never retried, like `swaps.create`; when it fails with `outcome_unknown`,
        or is interrupted after it was sent, the order may exist: look for it with `wagyu.orders.list(session_id=...)`
        before creating again.

        Send funds to `order.deposit.address`; for a withdrawal it can be empty right after creation, so use
        `wagyu.orders.deposit(order)` to wait for it.

        `refund_address` is for deposits only: an address on the coin's chain, so a refund does not wait for one. A
        withdrawal is refunded to the Hyperliquid address that sent the wrapped token, and the API refuses the field
        there.

        Fees follow the address the wrapped tokens actually come from, verified on-chain; `sender_address` is only a
        hint. A market maker's fee waiver applies only when a single address sends all of a withdrawal's tokens; tokens
        from several senders pay the standard fee. Check the fee first with `quote` and the same `sender_address`.
        """
        if direction == "deposit" and sender_address is not None:
            raise TypeError("sender_address applies to a withdrawal only")
        body: dict[str, Any] = {"asset": adapt.bridge_asset_key(asset), "direction": direction, "toAddress": recipient}
        if refund_address is not None:
            body["refundAddress"] = refund_address
        if session_id is not None:
            body["sessionId"] = session_id
        if sender_address is not None:
            body["senderAddress"] = sender_address
        reply = await self._transport.exchange("createBridgeOrder", body=body, options=options)
        order = translate("createBridgeOrder", lambda created: adapt.to_created_bridge(created, refund_address), reply)
        self._types.set(order.id, order.type)
        return order

    async def assets(self, *, options: RequestOptions | None = None) -> list[BridgeAsset]:
        """The bridge's assets that are open in one direction at least: each coin, its wrapped token, and the fees and
        minimums in each direction.

        Lists only the assets this SDK version knows. `terms` lists the closed ones too."""
        reply = await self._transport.exchange("getBridgeTerms", options=options)
        return translate("getBridgeTerms", adapt.to_bridge_assets, reply)

    async def terms(self, *, options: RequestOptions | None = None) -> BridgeTerms:
        """The bridge's terms: the deposit and withdrawal fee rates, the flat withdrawal fee and the minimum of each
        asset key the API states, and each asset row the API lists whose key this SDK version knows, in its order, open
        or closed (`deposit.enabled`, `withdrawal.enabled`). `assets` is empty when the API lists none, and a key the
        API lists twice appears twice, as stated: check every row of a key, not the first. Asset keys are lower-case,
        whatever case the API answers in. Retried on rate limits and outages.

        Example:
            terms = await wagyu.bridges.terms()
            xmr = [asset for asset in terms.assets if asset.key == "xmr"]
            if not any(asset.withdrawal.enabled for asset in xmr):
                print("XMR withdrawals are not open now")
        """
        reply = await self._transport.exchange("getBridgeTerms", options=options)
        return translate("getBridgeTerms", adapt.to_bridge_terms, reply)

    async def recent(self, *, options: RequestOptions | None = None) -> list[RecentOrder]:
        """Recently completed bridge orders, as a public feed shows them: no customer, and no order to open (`key` is a
        row key, not an order id). Retried on rate limits and outages.

        Raises WagyuApiError when the API refuses the read, WagyuConnectionError when no response arrives.

        Example:
            for row in await wagyu.bridges.recent():
                print(row.key, row.from_.symbol, "→", row.to.symbol)
        """
        reply = await self._transport.exchange("getRecentBridgeOrders", options=options)
        return translate("getRecentBridgeOrders", adapt.to_recent_orders, reply)


_READS = {"swap": "getSwapOrder", "bridge": "getBridgeOrder", "coinflip": "getCoinflipOrder"}


def _is_payee_read(order: AnyOrder) -> bool:
    """Whether an order was read as one of the payees of an order split between addresses: its one payee states no
    share, which a payee's own read never shows."""
    return len(order.payees) == 1 and order.payees[0].share_bps is None


def _type_from_id(order_id: str) -> str:
    """The product of an order id, from its prefix."""
    if order_id.startswith("cf_"):
        return "coinflip"
    if order_id.startswith(("dep_", "wd_")):
        return "bridge"
    return "swap"


class AsyncOrders:
    """Orders of every product: read, follow and act on them.

    Pass the order returned by `create` (it carries its `session_id`), or an order id with `session_id=...` (the
    owner) or `recipient=...` (read-only).
    """

    def __init__(self, transport: AsyncTransport, types: OrderTypes) -> None:
        self._transport = transport
        self._types = types

    async def get(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        options: RequestOptions | None = None,
    ) -> AnyOrder:
        """Reads an order of any product."""
        order_id, session, query = order_access(order, session_id, recipient)
        learned = self._types.get(order_id)

        async def read(kind: str) -> AnyOrder:
            operation = _READS[kind]
            reply = await self._transport.exchange(
                operation, path={"id": order_id}, query=dict(query), session_id=session, options=options
            )
            return translate(operation, adapt.to_order, reply)

        try:
            result = await read(learned or _type_from_id(order_id))
        except WagyuApiError as error:
            # An id without a prefix is a swap or an older bridge order.
            if learned is not None or _type_from_id(order_id) != "swap" or error.code != "not_found":
                raise
            result = await read("bridge")
        self._types.set(order_id, result.type)
        return result

    async def watch(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        interval: float | None = None,
        max_wait: float | None = None,
        options: RequestOptions | None = None,
    ) -> AsyncIterator[AnyOrder]:
        """Follows an order, yielding it whenever what the customer sees changes (its status, stage, next action,
        notice, deposit address or the amount that arrived, the expected payout, the refund, the failure reason, the
        rewards' status, a payee's payment or new address, or the delivery time), until it is final or `max_wait`
        seconds have passed.

        Polls every `interval` seconds: at least 30 (the API's polling rule), which is also the default. A network
        failure, rate limit or outage does not end the watch: it tries again on the next tick (or after `Retry-After`,
        when longer) until the deadline. Without `max_wait`, an unpaid order is followed indefinitely: `expired` and
        `failed` are not final, and an order in a state this SDK version does not know reads as `processing`.

        Example:
            async for each in wagyu.orders.watch(order):
                print(each.status, each.stage, each.next_action)
        """
        every = poll_interval(interval)
        deadline = None if max_wait is None else time.monotonic() + max_wait
        previous: str | None = None
        while True:
            wait = every
            try:
                current = await self.get(order, session_id=session_id, recipient=recipient, options=options)
            except WagyuError as error:
                if not is_transient(error):
                    raise
                wait = transient_wait(error, every)
                # At the deadline, a watch that never read the order has nothing to show but the error.
                if deadline is not None and time.monotonic() + wait > deadline and previous is None:
                    raise
            else:
                state = visible_state(current)
                if state != previous:
                    previous = state
                    yield current
                if current.final:
                    return
            if deadline is not None and time.monotonic() + wait > deadline:
                return
            await _sleep(wait)

    async def wait(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        interval: float | None = None,
        max_wait: float | None = None,
        on_update: Callable[[AnyOrder], object] | None = None,
        options: RequestOptions | None = None,
    ) -> AnyOrder:
        """Follows an order until it is final (`completed` or `refunded`) and returns it. `on_update` gets each change.

        With `max_wait` (seconds), returns the latest read once that time has passed, so check `final`. Without it, an
        unpaid order is followed indefinitely, since `expired` and `failed` are not final.

        Example:
            done = await wagyu.orders.wait(order, max_wait=3600, on_update=lambda each: print(each.stage))
            if not done.final:
                print(f"still {done.status} after an hour")
        """
        last: AnyOrder | None = None
        async for each in self.watch(
            order, session_id=session_id, recipient=recipient, interval=interval, max_wait=max_wait, options=options
        ):
            last = each
            if on_update is not None:
                on_update(each)
        if last is None:
            raise WagyuError("unreachable: the watch ended without reading the order")
        return last

    async def deposit(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        interval: float | None = None,
        max_wait: float | None = None,
        options: RequestOptions | None = None,
    ) -> ReadyDeposit:
        """The order's deposit instructions, once the deposit address is ready (right after a bridge withdrawal is
        created, it can still be empty). Polls every 30 s.

        Raises WagyuDepositAddressError with `order_ended` when the order ends or expires first (never send to it), or
        `max_wait` when `max_wait` seconds pass before the address is ready. Raises WagyuError (the base class, with
        `operation` None) on a payee's own read of an order split between addresses (`recipient=` one of its payees): it
        never shows the deposit, which is the payer's.

        Example:
            order = await wagyu.bridges.create(asset="xmr", direction="withdraw", recipient=monero_address)
            deposit = await wagyu.orders.deposit(order)
            # send the wrapped token to deposit.address, from one address
        """
        last: AnyOrder | None = None
        _, owner, _ = order_access(order, session_id, recipient)
        # A watch yields every change of the deposit address and the status, which is all this needs to see.
        async for current in self.watch(
            order, session_id=session_id, recipient=recipient, interval=interval, max_wait=max_wait, options=options
        ):
            last = current
            # The status first: an order that ended can still show its old address, and nothing sent to it is credited.
            if current.final or current.status in ("failed", "expired"):
                raise WagyuDepositAddressError(
                    f"{current.id} is {current.status}: do not send to its deposit address",
                    reason="order_ended",
                    order=current,
                )
            if current.deposit.address is not None:
                return ReadyDeposit(**dict(current.deposit))
            if owner is None and _is_payee_read(current):
                raise WagyuError(
                    f"{current.id} is read as one of its payees: only the payer's session shows its deposit"
                )
        order_id = order if isinstance(order, str) else order.id
        raise WagyuDepositAddressError(
            f"the deposit address of {order_id} was not ready within {max_wait} s", reason="max_wait", order=last
        )

    def list(
        self,
        *,
        session_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        options: RequestOptions | None = None,
    ) -> AsyncPaginator[OrderSummary]:
        """The orders a session owns, most recent first. Await `.page()` for one page, or iterate it for every order.
        Orders of a product this SDK version does not know are left out.

        Example:
            async for each in wagyu.orders.list(session_id=session_id):
                print(each.id, each.status)
        """

        async def read(page: str | None) -> Page[OrderSummary]:
            offset = int(page) if page else 0
            reply = await self._transport.exchange(
                "listSessionOrders", query={"limit": limit, "offset": offset}, session_id=session_id, options=options
            )
            return translate("listSessionOrders", lambda body: adapt.to_order_page(body, offset, limit), reply)

        return AsyncPaginator(read, cursor)

    def fills(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        options: RequestOptions | None = None,
    ) -> AsyncPaginator[Fill]:
        """A swap's trades on its venue, newest first. Await `.page()` for one page, or iterate it for every trade."""
        order_id, session, query = order_access(order, session_id, recipient)

        async def read(page: str | None) -> Page[Fill]:
            reply = await self._transport.exchange(
                "getSwapFills",
                path={"id": order_id},
                query={"before": page, "limit": limit, **query},
                session_id=session,
                options=options,
            )
            return translate("getSwapFills", adapt.to_fill_page, reply)

        return AsyncPaginator(read, cursor)

    async def set_refund_address(
        self, order: OrderRef, address: str, *, session_id: str | None = None, options: RequestOptions | None = None
    ) -> RefundAddressSetOrder:
        """Sets the refund address when the order asks for one (`next_action == "refund_address"`): an address on
        `order.refund_recovery.chain_id`, the chain the refund is paid on. Returns the updated order, with
        `saved_refund_address`: the address as the API's answer to the write echoed it, which is what it saved.

        The address is saved first, then the order is read back (retried like any read). If only that read fails, this
        raises a WagyuReadBackError (not a connection or API error, so code that retries those does not send the
        address again) whose message says the address was saved; read the order later with `get`.
        Cancelling the call raises `CancelledError` as usual.

        That error covers the read-back only. When the write itself gets no definitive answer (a timeout, a connection
        error, a 5xx), it may still have been applied: before sending it again, read the order with `get` and check
        `next_action` and `refund_recovery`.

        Example:
            if order.next_action == "refund_address" and order.refund_recovery:
                updated = await wagyu.orders.set_refund_address(order, refund_address)
                print(updated.saved_refund_address, updated.next_action)
        """
        order_id, session = owner_session(order, session_id)
        answer = await self._transport.send(
            "submitRefundAddress",
            path={"id": order_id},
            body={"refundAddress": address},
            session_id=session,
            options=options,
        )
        saved = adapt.to_saved_refund_address(answer)
        updated = await self._read_back(
            order_id, session, "submitRefundAddress", f"the refund address of {order_id} was saved", options
        )
        return adapt.with_saved_refund_address(updated, saved)

    async def set_payout_address(
        self,
        order: OrderRef,
        address: str,
        *,
        position: int | None = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> AnyOrder:
        """Sets a new payout address when the order asks for one (`next_action == "payout_address"`).

        On an order split between addresses, the new address replaces the one at `payout_address_position`: pass that
        position as `position` so a stale read is refused (`conflict`) rather than applied. Without it, the API replaces
        the address the order waits on. The new address must not repeat another payee's, nor be an integrated Monero
        address (`invalid_request`).

        Returns the updated order. Like `set_refund_address`, if only the read-back fails, raises a WagyuReadBackError
        that says the address was saved. When the write itself gets no answer, it may still have been applied: read the
        order with `get` and check `next_action` before sending it again.

        Example:
            current = await wagyu.orders.get(order)
            if current.next_action == "payout_address":
                await wagyu.orders.set_payout_address(order, new_address, position=current.payout_address_position)
        """
        order_id, session = owner_session(order, session_id)
        body: dict[str, Any] = {"payoutAddress": address}
        if position is not None:
            body["position"] = position
        await self._transport.send(
            "submitPayoutAddress",
            path={"id": order_id},
            body=body,
            session_id=session,
            options=options,
        )
        return await self._read_back(
            order_id, session, "submitPayoutAddress", f"the payout address of {order_id} was saved", options
        )

    async def continue_with_deposit(
        self, order: OrderRef, *, session_id: str | None = None, options: RequestOptions | None = None
    ) -> AnyOrder:
        """Continues the order with the amount that arrived, when it is less than expected: only for
        `notice.type == "below_expected"` (never for an `unknown` notice). `order.swap.to` shows what that amount buys.
        Returns the updated order.

        Like `set_refund_address`, if only the read-back fails, raises a WagyuReadBackError that says the order
        continues: do not call it again. Sent once: never retried. When it fails with `outcome_unknown`, or is
        interrupted after it was sent, it may still have been applied: read the order with `get` and check `notice`
        before calling it again.
        """
        order_id, session = owner_session(order, session_id)
        await self._transport.send(
            "continueOnArrivedDeposit", path={"id": order_id}, session_id=session, options=options
        )
        return await self._read_back(
            order_id,
            session,
            "continueOnArrivedDeposit",
            f"{order_id} continues with the amount that arrived",
            options,
        )

    async def _read_back(
        self, order_id: str, session: str, write: str, done: str, options: RequestOptions | None
    ) -> AnyOrder:
        """Reads an order back after `write` succeeded, without the call's own `headers` and `integrator_key`. A failure
        becomes a WagyuReadBackError that names the write and says it was applied (`done`), chained to the read's error:
        it is not transient, so nothing resends the write. Cancellation (`CancelledError`, a BaseException) passes
        through unchanged."""
        try:
            return await self.get(order_id, session_id=session, options=for_other_requests(options))
        except Exception as error:
            reason = f"{error.short_message} ({error.code})" if isinstance(error, WagyuApiError) else str(error)
            raise WagyuReadBackError(
                f"{done}, but the order could not be read back: {reason}",
                operation=write,
                request_id=error.request_id if isinstance(error, WagyuError) else None,
            ) from error

    async def review(
        self,
        order: OrderRef,
        *,
        session_id: str | None = None,
        recipient: str | None = None,
        options: RequestOptions | None = None,
    ) -> OrderReview | None:
        """The customer's review of the order, or None when it has none. Pass the order, or its id with `session_id` or
        `recipient`. Retried on rate limits and outages.

        Raises WagyuApiError when the API refuses the read, as for an order the proof does not open.

        Example:
            review = await wagyu.orders.review(order)
            if review is not None:
                print(review.speed, review.rate, review.experience, review.comment)
        """
        order_id, session, query = order_access(order, session_id, recipient)
        reply = await self._transport.exchange(
            "getOrderReview", path={"id": order_id}, query=query, session_id=session, options=options
        )
        return translate("getOrderReview", adapt.to_order_review, reply)

    async def set_review(
        self,
        order: OrderRef,
        *,
        speed: int,
        rate: int,
        experience: int,
        comment: str | None = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> None:
        """Submits the customer's review of a completed order: each rating an integer from 1 (worst) to 5 (best), and
        an optional comment of at most 500 characters. Needs the owner session. Retried on rate limits and outages.
        An order takes one review: when it already has this same review (a retry whose first attempt was saved), the
        call succeeds.

        Raises WagyuApiError when the API refuses the review: `invalid_request` for a rating that is not an integer from
        1 to 5, or a comment over 500 characters; `conflict` when the order already has a different review.

        Example:
            await wagyu.orders.set_review(order, speed=5, rate=4, experience=5, comment="Fast.")
        """
        order_id, session = owner_session(order, session_id)
        body: dict[str, Any] = {"ratingSpeed": speed, "ratingRate": rate, "ratingExperience": experience}
        if comment is not None:
            body["comment"] = comment
        try:
            await self._transport.send(
                "submitOrderReview", path={"id": order_id}, body=body, session_id=session, options=options
            )
        except WagyuApiError as error:
            if error.code != "conflict":
                raise
            stored = await self.review(order_id, session_id=session, options=for_other_requests(options))
            if stored is None or (stored.speed, stored.rate, stored.experience, stored.comment) != (
                speed,
                rate,
                experience,
                comment,
            ):
                raise

    async def delete(
        self, order: OrderRef, *, session_id: str | None = None, options: RequestOptions | None = None
    ) -> None:
        """Deletes a finished order: its customer can no longer list, read or act on it. It leaves its session's order
        list and later reads of it, with its session or its recipient, are refused (`auto_delete` on
        `wagyu.swaps.create` does the same on its own about 10 minutes after a swap is finished). Sent once: never
        retried; when it fails with `outcome_unknown`, or is interrupted after it was sent, read the
        order with `get` to see whether it is gone."""
        order_id, session = owner_session(order, session_id)
        await self._transport.send("deleteOrder", path={"id": order_id}, body={}, session_id=session, options=options)
        self._types.delete(order_id)


class AsyncPoints:
    """Wagyu points: what an address has earned, and the leaderboard."""

    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def get(self, address: str, *, options: RequestOptions | None = None) -> PointsBalance:
        """The points an address has earned, its rank, and the volume behind them. Public: no session needed. Retried
        on rate limits and outages.

        Example:
            balance = await wagyu.points.get(address)
            print(balance.total, "points, rank", balance.rank)
        """
        reply = await self._transport.exchange("getPoints", path={"address": address}, options=options)
        return translate("getPoints", adapt.to_points_balance, reply)

    async def leaderboard(
        self, *, limit: int | None = None, options: RequestOptions | None = None
    ) -> list[LeaderboardEntry]:
        """The addresses with the most points, first place first: `limit` rows, from 1 to 200 (the API's default is
        25). Public: no session needed. Retried on rate limits and outages.

        Raises WagyuApiError with `invalid_request` when `limit` is out of range.

        Example:
            for entry in await wagyu.points.leaderboard(limit=10):
                print(entry.rank, entry.total)
        """
        reply = await self._transport.exchange("getPointsLeaderboard", query={"limit": limit}, options=options)
        return translate("getPointsLeaderboard", adapt.to_leaderboard, reply)


class AsyncNodes:
    """Monero nodes for a self-custody wallet."""

    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def list(self, *, options: RequestOptions | None = None) -> builtins.list[str]:
        """The monerod endpoints the API recommends, in order of priority, each as `host:port` or a full URL. Nothing
        says they are up: try them in order and fail over to the next. Public: no session needed. Retried on rate
        limits and outages.

        Raises WagyuApiError when the API refuses the read, WagyuConnectionError when no response arrives.

        Example:
            for node in await wagyu.nodes.list():  # may be empty
                if try_connect(node):
                    break
        """
        reply = await self._transport.exchange("listNodes", options=options)
        return translate("listNodes", adapt.to_nodes, reply)


class AsyncStats:
    """Protocol statistics."""

    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def daily(self, *, days: int | None = None, options: RequestOptions | None = None) -> DailyStats:
        """Order counts and volume per UTC day over the last `days` days, from 1 to 365 (the API's default is 14), with
        the last 24 hours and the totals since the start. Public. Retried on rate limits and outages.

        Raises WagyuApiError with `invalid_request` when `days` is out of range.

        Example:
            stats = await wagyu.stats.daily(days=7)
            print(f"${stats.last_24h.volume_usd} in the last 24 h", [day.orders for day in stats.days])
        """
        query = {"days": days, "includeMetadata": True}
        reply = await self._transport.exchange("getProtocolStats", query=query, options=options)
        return translate("getProtocolStats", adapt.to_daily_stats, reply)


class AsyncRaw:
    """Direct access to the API's JSON, without the SDK's model: for an operation the model does not cover yet. Prefer
    the typed methods (`wagyu.swaps`, `wagyu.orders`...), which return the model and keep working when the wire format
    changes."""

    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def request(
        self,
        operation: OperationId,
        *,
        path: Mapping[str, str] | None = None,
        query: Mapping[str, object] | None = None,
        body: object = None,
        session_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> Any:
        """Sends any operation by its `operationId`, with the client's retries, timeouts and errors, and returns its
        JSON as sent.

        The result is `Any` on purpose: the wire format is not part of this SDK's versioned surface and can change in
        any release, so check the fields you read (or use the SDK's model, which is versioned). A write the SDK does not
        know to be safe to resend is sent once; when it fails with `outcome_unknown`, or is interrupted after it was
        sent, it may have taken effect.

        Example:
            terms = await wagyu.raw.request("getSwapTerms")
        """
        return await self._transport.send(
            operation, path=path, query=query, body=body, session_id=session_id, options=options
        )


class AsyncWagyu:
    """An async client of the Wagyu API.

    Example:
        async with AsyncWagyu() as wagyu:
            quote = await wagyu.swaps.quote("BTC", "XMR", amount="0.01")
            order = await wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address)
            done = await wagyu.orders.wait(order)
    """

    swaps: AsyncSwaps
    """Cross-chain swaps: list assets, quote, create."""
    bridges: AsyncBridges
    """The native bridge: a coin to its wrapped token and back."""
    orders: AsyncOrders
    """Orders of every product: read, follow and act on them."""
    points: AsyncPoints
    """Wagyu points: what an address has earned, and the leaderboard."""
    stats: AsyncStats
    """Protocol statistics."""
    nodes: AsyncNodes
    """Monero nodes for a self-custody wallet."""
    raw: AsyncRaw
    """The API's raw JSON responses, without the SDK's model."""

    def __init__(
        self,
        *,
        integrator_key: str | None = None,
        base_url: str | None = None,
        timeout: float | None = None,
        max_retries: int | None = None,
        log_level: LogLevel | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        """
        Args:
            integrator_key: Sent as `x-integrator-key`. Defaults to the `WAGYU_INTEGRATOR_KEY` environment variable.
                Optional: quoting, creating and tracking orders all work without it. The key attributes orders to your
                integration and collects your integrator fee. Keep a confidential key on a server.
            base_url: API origin. Defaults to `WAGYU_BASE_URL`, then the public API.
            timeout: httpx's timeout, in seconds: how long each phase of an attempt may take (connecting, writing the
                request, each read of the response, getting a pooled connection), not a deadline for the whole
                attempt. Defaults to 30 on the SDK's own httpx client; an `http_client` you pass keeps its own timeout
                unless you pass this.
            max_retries: How many times a safe call is retried (default 2): reads, quotes and address updates, never
                an order creation, a bet, `continue_with_deposit` or `delete`.
            log_level: How much this client logs to the `wagyu_sdk` logger. Defaults to `WAGYU_LOG`, which works the
                same way; without either, the logging configuration decides. It applies to this client only and
                never changes the logger's level. When logging is not configured at all, the client writes its records
                to stderr itself, so the level shows up; it adds no handler to the logger. Logs name the route, never
                the URL, a key, a session id or an address. (httpx's own `httpx` logger prints full URLs at INFO: keep
                it at WARNING if your logs are shared.)
            http_client: An httpx client of your own (proxies, transports, tests). You close it; otherwise the
                client closes its own with `close()` or `async with`.
        """
        self._init: dict[str, Any] = {
            "integrator_key": integrator_key,
            "base_url": base_url,
            "timeout": timeout,
            "max_retries": max_retries,
            "log_level": log_level,
        }
        resolved = settings(
            base_url=base_url,
            integrator_key=integrator_key,
            timeout=timeout,
            max_retries=max_retries,
            log_level=log_level,
        )
        self._transport = AsyncTransport(resolved, http_client)
        types = OrderTypes()
        self.swaps = AsyncSwaps(self._transport, adapt.TokenCache(), types)
        self.bridges = AsyncBridges(self._transport, types)
        self.orders = AsyncOrders(self._transport, types)
        self.points = AsyncPoints(self._transport)
        self.stats = AsyncStats(self._transport)
        self.nodes = AsyncNodes(self._transport)
        self.raw = AsyncRaw(self._transport)

    def with_options(
        self,
        *,
        integrator_key: str | None = None,
        base_url: str | None = None,
        timeout: float | None = None,
        max_retries: int | None = None,
        log_level: LogLevel | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> AsyncWagyu:
        """Returns a new client with the given settings changed and the others kept. It takes every option the
        constructor takes. Without `http_client`, it shares this client's connections: closing the new client leaves
        them open, and closing this one closes them for both.

        Example:
            quick = wagyu.with_options(timeout=5, max_retries=0)
        """
        changes = {
            "integrator_key": integrator_key,
            "base_url": base_url,
            "timeout": timeout,
            "max_retries": max_retries,
            "log_level": log_level,
        }
        merged = {**self._init, **{name: value for name, value in changes.items() if value is not None}}
        return AsyncWagyu(**merged, http_client=self._transport.http if http_client is None else http_client)

    async def notice(self, *, options: RequestOptions | None = None) -> SiteNotice | None:
        """The site-wide notice to display in an interface (`info`, `warning` or `outage`), or None."""
        reply = await self._transport.exchange("getSiteNotice", options=options)
        return translate("getSiteNotice", adapt.to_site_notice, reply)

    async def close(self) -> None:
        """Closes the client's connections (not those of an `http_client` you passed)."""
        await self._transport.aclose()

    async def __aenter__(self) -> AsyncWagyu:
        return self

    async def __aexit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        await self.close()

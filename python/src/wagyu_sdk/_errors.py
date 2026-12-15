"""The errors the SDK raises. Branch on `WagyuApiError.code`, never on the message. Every error survives a pickle
round-trip (for multiprocessing and task queues), with its fields; the chained `__cause__` is not pickled."""

from __future__ import annotations

import re
from typing import Any, Literal, TypeGuard

from ._model import BridgeOrder, CoinflipOrder, SwapOrder, Token
from ._operations import API_ERROR_CODES, ApiErrorCode


def _rebuild(kind: type[WagyuError], args: tuple[Any, ...], fields: dict[str, Any]) -> WagyuError:
    """An error from its class, positional arguments and keyword fields: how a pickled error is restored."""
    return kind(*args, **fields)


class WagyuError(Exception):
    """Base class of every error this SDK raises.

    Raised as is only for an operation the API does not have, passed to `wagyu.raw.request`, and by
    `wagyu.orders.deposit` on a payee's own read of an order split between addresses, which never shows the deposit.

    Example:
        try:
            wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address, session_id=session_id)
        except WagyuError as error:
            if not error.outcome_unknown:
                raise
            # The order may exist: look for it before creating another.
            for each in wagyu.orders.list(session_id=session_id):
                print(each.id, each.status)
    """

    operation: str | None
    """The operation that failed, by its OpenAPI `operationId`, or None for a failure the SDK finds itself, without
    the API saying so (a token lookup that finds no single token, an order that ended)."""
    outcome_unknown: bool
    """True when a call that is never resent (creating an order, continuing with a deposit, deleting an order, any raw
    write the SDK does not know to be safe) got no definitive answer: no response, a timeout, an HTTP 5xx, or an error
    response the SDK cannot read. It may have taken effect. Do not send it again: find the order first, with
    `wagyu.orders.list(session_id=...)` or `wagyu.orders.get`. Always False for a call the SDK retries."""
    request_id: str | None
    """The API's id for the request that failed (`X-Request-Id`, such as `req_…`), or None when there was no response
    or it named none (an edge-cached read has none). Quote it to Wagyu support (https://t.me/wagyu_support) to find this
    exact request. Opaque: never parse it. Not a secret."""

    def __init__(
        self,
        message: str,
        *,
        operation: str | None = None,
        outcome_unknown: bool = False,
        request_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.operation = operation
        self.outcome_unknown = outcome_unknown
        self.request_id = request_id

    def __reduce__(self) -> tuple[Any, ...]:
        fields = {"operation": self.operation, "outcome_unknown": self.outcome_unknown, "request_id": self.request_id}
        return (_rebuild, (type(self), self.args, fields))


class WagyuReadBackError(WagyuError):
    """An owner write (`set_refund_address`, `set_payout_address`, `continue_with_deposit`) was saved, but reading the
    order back failed.

    Its message says the change was saved, its `operation` names the write, and `__cause__` is the read's error;
    its `request_id` is the read's, when the read got a response. The
    write must not be sent again: read the order later with `wagyu.orders.get`. It is neither a connection nor an API
    error, so code that retries those does not resend the write."""


class WagyuApiError(WagyuError):
    """The API returned an error. Branch on `code`, the stable, documented reason, not on the message, then on
    `reason`; `param` names the request field at fault.

    `short_message` is the API's message, suitable for end users; `str(error)` adds the code, the request id and the
    docs link, for logs. Quote `request_id` to support. For a call that is never resent, `outcome_unknown` is True on an
    HTTP 5xx or an error response the SDK cannot read.

    Example:
        try:
            wagyu.swaps.quote("BTC", "XMR", amount="0.01")
        except WagyuApiError as error:
            if error.code == "amount_below_minimum":
                print(f"Send at least ${error.min_amount_usd}")
            else:
                raise
    """

    short_message: str
    """The API's message, suitable for end users."""
    status: int
    """The HTTP status code."""
    code: ApiErrorCode
    """The documented error code."""
    retry_after: float | None
    """With `rate_limited`: seconds to wait before trying again."""
    min_amount_usd: float | None
    """With `amount_below_minimum`: the smallest accepted amount, in US dollars."""
    reason: str | None
    """A finer reason within `code`, when the API states one (`session_retired` with `conflict`), or None. An open set:
    the API adds reasons without notice, so always handle a reason you do not know."""
    rate_limit_resource: str | None
    """With a rate limit: the limit that was reached, when the API names it (`open_orders`, `creation`, `quotes`…), or
    None. An open set, like `reason`."""
    max_payees: int | None
    """With `reason == "too_many_payees"`: how many addresses the route pays now (the quote's `payees.max_count`), or
    None. Split between at most that many, or pay one address when it is 1. With `reason == "split_token_unsupported"`
    (`param` `"toToken"`): 1, since the output token cannot be split on this route: pay it to one address, or choose a
    token the route splits (`SwapPayoutOption.to_tokens`)."""
    param: str | None
    """The request field at fault, when one field caused the error, or None: a dotted path in the API's request, as the
    API reference names its fields (`payeeSharesBps[1]`), for pointing at the input to fix. An open set, like `reason`:
    read it as a hint, never against a list."""
    operation: str
    """The operation that failed, by its OpenAPI `operationId`."""
    docs_url: str
    """The API reference page of the operation that failed."""
    body: Any
    """The error response body as the API sent it."""

    def __init__(
        self,
        message: str,
        *,
        status: int,
        code: ApiErrorCode,
        operation: str,
        retry_after: float | None = None,
        min_amount_usd: float | None = None,
        reason: str | None = None,
        rate_limit_resource: str | None = None,
        max_payees: int | None = None,
        param: str | None = None,
        request_id: str | None = None,
        outcome_unknown: bool = False,
        body: Any = None,
    ) -> None:
        docs = docs_url(operation)
        request = f"\nRequest id: {request_id}" if request_id else ""
        super().__init__(
            f"{message}\n\nCode: {code} (HTTP {status}){request}\nDocs: {docs}",
            operation=operation,
            outcome_unknown=outcome_unknown,
            request_id=request_id,
        )
        self.short_message = message
        self.status = status
        self.code = code
        self.retry_after = retry_after
        self.min_amount_usd = min_amount_usd
        self.reason = reason
        self.rate_limit_resource = rate_limit_resource
        self.max_payees = max_payees
        self.param = param
        self.docs_url = docs
        self.body = body

    def __reduce__(self) -> tuple[Any, ...]:
        fields = {
            "status": self.status,
            "code": self.code,
            "operation": self.operation,
            "retry_after": self.retry_after,
            "min_amount_usd": self.min_amount_usd,
            "reason": self.reason,
            "rate_limit_resource": self.rate_limit_resource,
            "max_payees": self.max_payees,
            "param": self.param,
            "request_id": self.request_id,
            "outcome_unknown": self.outcome_unknown,
            "body": self.body,
        }
        return (_rebuild, (type(self), (self.short_message,), fields))

    def __repr__(self) -> str:
        fields = (
            f"status={self.status}, code={self.code!r}, operation={self.operation!r}, message={self.short_message!r}"
        )
        return f"WagyuApiError({fields})"


class WagyuConnectionError(WagyuError):
    """The request got no response: the network failed, the connection was refused or dropped, or the response could
    not be received (a broken encoding, too many redirects). Its message never includes a URL. `operation` names the
    call; for a call that is never resent, `outcome_unknown` is True."""


class WagyuTimeoutError(WagyuConnectionError):
    """The request got no response within its `timeout`."""


class WagyuResponseValidationError(WagyuError):
    """The API returned a success response this version of the SDK cannot read into its model.

    `body` holds the response as sent. `wagyu.raw.request(...)` returns any operation's JSON without the model. For an
    order creation, the order exists: `created_order_id` and `created_session_id` hold its id and session when the
    response states them.

    Example:
        try:
            return wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address)
        except WagyuResponseValidationError as error:
            if error.created_order_id is None:
                raise
            return wagyu.orders.get(error.created_order_id, session_id=error.created_session_id)
    """

    operation: str
    """The operation whose response could not be read, by its OpenAPI `operationId`."""
    body: Any
    """The response body as the API sent it."""
    created_order_id: str | None
    """For an order creation, the id of the order that was created, when the response states it with its session:
    track it with `wagyu.orders.get` and do not create it again. None for any other operation, or when the response
    states neither."""
    created_session_id: str | None
    """The owner session of `created_order_id`, or None when that is None."""

    def __init__(
        self,
        message: str,
        *,
        operation: str,
        body: Any,
        created_order_id: str | None = None,
        created_session_id: str | None = None,
        request_id: str | None = None,
    ) -> None:
        super().__init__(message, operation=operation, request_id=request_id)
        self.body = body
        self.created_order_id = created_order_id
        self.created_session_id = created_session_id

    def __reduce__(self) -> tuple[Any, ...]:
        fields = {
            "operation": self.operation,
            "body": self.body,
            "created_order_id": self.created_order_id,
            "created_session_id": self.created_session_id,
            "request_id": self.request_id,
        }
        return (_rebuild, (type(self), self.args, fields))


class WagyuTokenError(WagyuError):
    """A token a request names by symbol or address could not be resolved to one token: no token on that chain matches
    (`not_found`), or several do (`ambiguous`). Raised by `wagyu.swaps.quote` and `wagyu.swaps.create` before anything
    is sent. `direction` says which side of the swap names it.

    Example:
        try:
            wagyu.swaps.quote(("ethereum", "USDT"), "XMR", amount="100")
        except WagyuTokenError as error:
            if error.reason != "ambiguous":
                raise
            for token in error.candidates:
                print(token.symbol, token.name, token.token)
    """

    reason: Literal["not_found", "ambiguous"]
    """`not_found`: search with `wagyu.swaps.tokens(q=...)`. `ambiguous`: pass one of `candidates` by its address."""
    chain_id: int
    """The chain searched."""
    query: str
    """The symbol or address as the request gave it."""
    direction: Literal["from", "to"]
    """The side of the swap that names the token: `from` (sent) or `to` (paid out)."""
    candidates: tuple[Token, ...]
    """With `ambiguous`, the tokens that match; empty with `not_found`."""

    def __init__(
        self,
        message: str,
        *,
        reason: Literal["not_found", "ambiguous"],
        chain_id: int,
        query: str,
        direction: Literal["from", "to"],
        candidates: tuple[Token, ...],
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.chain_id = chain_id
        self.query = query
        self.direction = direction
        self.candidates = candidates

    def __reduce__(self) -> tuple[Any, ...]:
        fields = {
            "reason": self.reason,
            "chain_id": self.chain_id,
            "query": self.query,
            "direction": self.direction,
            "candidates": self.candidates,
        }
        return (_rebuild, (type(self), self.args, fields))


class WagyuDepositAddressError(WagyuError):
    """`wagyu.orders.deposit` has no deposit address to give: the order ended or expired first (`order_ended`: never
    send to it), or `max_wait` passed before the address was ready (`max_wait`). `order` is the last read of the order.

    Example:
        try:
            deposit = wagyu.orders.deposit(order, max_wait=600)
        except WagyuDepositAddressError as error:
            if error.reason != "order_ended":
                raise
            print(f"never send to {order.id}: it is {error.order.status if error.order else 'gone'}")
    """

    reason: Literal["order_ended", "max_wait"]
    """`order_ended`: the order is final, failed or expired; nothing sent to it is credited. `max_wait`: try later."""
    order: SwapOrder | BridgeOrder | CoinflipOrder | None
    """The last read of the order, or None when it was never read."""

    def __init__(
        self,
        message: str,
        *,
        reason: Literal["order_ended", "max_wait"],
        order: SwapOrder | BridgeOrder | CoinflipOrder | None,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.order = order

    def __reduce__(self) -> tuple[Any, ...]:
        return (_rebuild, (type(self), self.args, {"reason": self.reason, "order": self.order}))


def docs_url(operation: str) -> str:
    """The API reference page of an operation, from its `operationId` (`quoteSwap` → `/api-reference/quote-swap`)."""
    return "https://docs.wagyu.xyz/api-reference/" + re.sub(r"[A-Z]", lambda m: "-" + m.group(0).lower(), operation)


def is_api_error_code(value: object) -> TypeGuard[ApiErrorCode]:
    """Whether a value is one of the documented error codes."""
    return isinstance(value, str) and value in API_ERROR_CODES

"""What the sync and async clients share: settings, request building, the retry policy, errors, logging, parsing."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import random
import re
import time
from collections import OrderedDict
from collections.abc import AsyncIterator, Awaitable, Callable, Generator, Iterator, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from importlib import metadata
from typing import Any, Final, Generic, Literal, TypedDict, TypeVar
from urllib.parse import quote

import httpx

from . import _tables
from ._adapt import to_created_ref
from ._errors import (
    WagyuApiError,
    WagyuConnectionError,
    WagyuError,
    WagyuResponseValidationError,
    WagyuTimeoutError,
    is_api_error_code,
)
from ._model import Page
from ._operations import DEFAULT_BASE_URL, OPERATIONS

T = TypeVar("T")

LogLevel = Literal["off", "error", "warn", "info", "debug"]
"""How much the client logs, from nothing (`off`) to every request and response (`debug`)."""


class RequestOptions(TypedDict, total=False):
    """Per-call settings. Each overrides the client's setting for that call."""

    timeout: float
    """httpx's timeout for this call, in seconds: how long each phase of an attempt may take (connecting, writing the
    request, each read of the response, getting a pooled connection), not a deadline for the whole attempt."""
    max_retries: int
    """How many times a safe call is retried after a rate limit, an outage or a network failure."""
    headers: Mapping[str, str]
    """Extra headers for the request of the operation the method is named for, such as a header your integration
    requires on order creation. Never sent with the other requests a method makes (the token lookups of `swaps.quote`
    and `swaps.create`, the read-back after an owner write); resent with each retry. Never logged. The names the SDK
    sets itself raise TypeError (`accept`, `content-type`, `content-length`, `host`, `cookie`, `authorization`,
    `x-session-id`, `x-integrator-key`, `x-api-key`), case-insensitively."""
    integrator_key: str | None
    """The integrator key for the request of the operation the method is named for, in place of the client's; None
    sends none. Like `headers`, never sent with a method's other requests, which use the client's key."""


def for_other_requests(options: RequestOptions | None) -> RequestOptions | None:
    """The options for the requests a method makes besides the one it is named for (token lookups, a read-back):
    without the call's `headers` and `integrator_key`, which belong to that one request."""
    if options is None:
        return None
    rest = options.copy()
    rest.pop("headers", None)
    rest.pop("integrator_key", None)
    return rest


_SET_BY_SDK: Final = "the SDK sets it"
_CREDENTIALS: Final = "the SDK sends credentials only as the integrator_key option and the order the method takes"
_RESERVED_HEADERS: Final[dict[str, str]] = {
    "accept": _SET_BY_SDK,
    "content-type": _SET_BY_SDK,
    "content-length": _SET_BY_SDK,
    "host": _SET_BY_SDK,
    "cookie": _CREDENTIALS,
    "authorization": _CREDENTIALS,
    "x-session-id": "pass the order (an OrderRef) or the session_id the method takes",
    "x-integrator-key": "use the integrator_key option",
    "x-api-key": "use the integrator_key option",
}
"""The headers a call's `headers` option cannot set, each with what to do instead. The same list as the TypeScript
SDK's."""
_HEADER_NAME: Final = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_HEADER_VALUE: Final = re.compile(r"[\t\x20-\x7e]*")


def _extra_headers(operation: str, headers: Mapping[str, str]) -> dict[str, str]:
    """A call's `headers` option, with lowercase names. Raises TypeError for a name the SDK sets itself, or a name or
    value httpx cannot send; the message never quotes a value, which can be a credential."""
    extra: dict[str, str] = {}
    for name, value in headers.items():
        lower = name.lower()
        instead = _RESERVED_HEADERS.get(lower)
        if instead is not None:
            raise TypeError(f"{operation}: the headers option cannot set {lower}: {instead}")
        if not _HEADER_NAME.fullmatch(name) or not _HEADER_VALUE.fullmatch(value):
            raise TypeError(f"{operation}: the headers option holds a name or value that is not a valid header")
        extra[lower] = value
    return extra


DEFAULT_TIMEOUT: Final = 30.0
DEFAULT_MAX_RETRIES: Final = 2
MAX_BACKOFF: Final = 8.0
MAX_RETRY_AFTER: Final = 60.0
"""A `Retry-After` longer than this stops retrying: the caller decides whether to wait that long."""
RETRYABLE_STATUSES: Final = frozenset({429, 502, 503, 504})

MIN_POLL_INTERVAL: Final = 30.0
"""The minimum interval between two reads of an order, in seconds, set by the API."""


def _installed_version() -> str:
    """The installed version of wagyu-sdk, or `0+unknown` when the package's metadata is not installed (the source run
    from a checkout without installing it)."""
    try:
        return metadata.version("wagyu-sdk")
    except metadata.PackageNotFoundError:
        return "0+unknown"


__version__: Final = _installed_version()
"""The installed version of wagyu-sdk (`0+unknown` when run from source without installing it)."""

USER_AGENT: Final = f"wagyu-sdk-python/{__version__}"

logger = logging.getLogger("wagyu_sdk")
_LEVELS: Final[dict[str, int]] = {
    "off": logging.CRITICAL + 10,
    "error": logging.ERROR,
    "warn": logging.WARNING,
    "info": logging.INFO,
    "debug": logging.DEBUG,
}


class ClientLogger:
    """Logs to the shared `wagyu_sdk` logger, filtered by one client's level, so clients never affect each other.

    Without a level (no `log_level=` and no `WAGYU_LOG`), records follow the application's logging configuration. With
    one, the client's level alone decides what is emitted; the logger's own level is never changed. While the
    application has configured no logging at all, the client writes its records to stderr itself: it adds no handler
    to the logger.
    """

    def __init__(self, level: int | None) -> None:
        self.level = level

    def _log(self, level: int, message: str, *args: object) -> None:
        if self.level is None:
            logger.log(level, message, *args, stacklevel=3)
        elif level >= self.level and not logger.disabled:
            path, line, function, _ = logger.findCaller(stacklevel=3)
            record = logger.makeRecord(logger.name, level, path, line, message, args, None, function)
            # `handle` skips the logger's level check: the client's level decides instead. While the application has
            # configured no logging, the record goes to a fallback stderr handler that is never added to the logger.
            if _logging_configured():
                logger.handle(record)
            else:
                _FALLBACK.handle(record)

    def debug(self, message: str, *args: object) -> None:
        self._log(logging.DEBUG, message, *args)

    def warning(self, message: str, *args: object) -> None:
        self._log(logging.WARNING, message, *args)

    def error(self, message: str, *args: object) -> None:
        self._log(logging.ERROR, message, *args)


# A library logs nothing unless the application asks: without this, Python's last-resort handler prints warnings.
logger.addHandler(logging.NullHandler())

_FALLBACK = logging.StreamHandler()
_FALLBACK.setFormatter(logging.Formatter("[wagyu] %(levelname)s %(message)s"))


def _logging_configured() -> bool:
    """Whether a handler other than a NullHandler would receive the `wagyu_sdk` logger's records."""
    current: logging.Logger | None = logger
    while current is not None:
        if any(not isinstance(handler, logging.NullHandler) for handler in current.handlers):
            return True
        current = current.parent if current.propagate else None
    return False


@dataclass(frozen=True)
class Settings:
    """A client's settings, after applying defaults and the environment."""

    base_url: str
    integrator_key: str | None
    timeout: float | None
    """httpx's per-phase timeout in seconds, when `timeout=` was passed; None to keep the httpx client's own (the SDK's
    own client has `DEFAULT_TIMEOUT`)."""
    max_retries: int
    log_level: int | None
    """The client's own log level, from `log_level=` or `WAGYU_LOG`; None to follow the logging configuration."""


def read_env(name: str) -> str | None:
    value = os.environ.get(name)
    return value or None


def settings(
    *,
    base_url: str | None,
    integrator_key: str | None,
    timeout: float | None,
    max_retries: int | None,
    log_level: LogLevel | None,
) -> Settings:
    if log_level is not None and log_level not in _LEVELS:
        raise ValueError(f"log_level must be one of {', '.join(_LEVELS)}, got {log_level!r}")
    # An unknown WAGYU_LOG is ignored, as in the TypeScript SDK; an unknown log_level argument is a mistake in code.
    from_env = read_env("WAGYU_LOG")
    level = log_level if log_level is not None else (from_env if from_env in _LEVELS else None)
    return Settings(
        base_url=(base_url or read_env("WAGYU_BASE_URL") or DEFAULT_BASE_URL).rstrip("/"),
        integrator_key=read_env("WAGYU_INTEGRATOR_KEY") if integrator_key is None else integrator_key or None,
        timeout=timeout,
        max_retries=DEFAULT_MAX_RETRIES if max_retries is None else max_retries,
        log_level=None if level is None else _LEVELS[level],
    )


RETRY_SAFE_WRITES: Final = _tables.RETRY_SAFE_WRITES
"""The calls other than reads that are safe to resend: they change nothing, or set a value to the same thing twice.
Anything not listed here (creating an order, staking a bet, an operation added to the API later) is sent once: the API
has no idempotency key, so a resent call could do it twice."""


def is_retry_safe(operation: str) -> bool:
    """Whether the call is safe to resend: every read, and the writes in `RETRY_SAFE_WRITES`."""
    return OPERATIONS[operation][0] == "GET" or operation in RETRY_SAFE_WRITES


def _outcome_unknown(operation: str, answered: bool) -> bool:
    """Whether a call that failed may still have taken effect (`outcome_unknown`): it is never resent, and it got no
    definitive answer. `answered` is False for no response at all, an HTTP 5xx, or an error response that is not the
    API's envelope (a proxy's page). A retry-safe call is resent instead, so its outcome is never unknown."""
    return not answered and not is_retry_safe(operation)


def backoff(attempt: int) -> float:
    """Seconds before attempt `attempt + 1`: exponential backoff with jitter, capped."""
    return float(min(MAX_BACKOFF, 0.5 * 2.0**attempt) * (0.5 + random.random() / 2))


@dataclass(frozen=True)
class Call:
    """A call, ready to send."""

    operation: str
    method: str
    url: httpx.URL
    headers: dict[str, str]
    content: bytes | None
    max_retries: int
    timeout: float | None
    """httpx's per-phase timeout for the call, or None to keep the httpx client's own."""


def build_call(
    settings: Settings,
    operation: str,
    *,
    path: Mapping[str, str] | None = None,
    query: Mapping[str, object] | None = None,
    body: object = None,
    session_id: str | None = None,
    options: RequestOptions | None = None,
) -> Call:
    if operation not in OPERATIONS:
        raise WagyuError(f"unknown operation {operation!r}")
    method, template = OPERATIONS[operation]
    url_path = template
    for name in [part[1:-1] for part in template.split("/") if part.startswith("{")]:
        value = (path or {}).get(name)
        if value is None:
            raise TypeError(f'{operation}: missing path parameter "{name}"')
        url_path = url_path.replace("{" + name + "}", quote(str(value), safe=""))
    params = {name: _query_value(value) for name, value in (query or {}).items() if value is not None}
    options = options or {}
    headers = {
        "accept": "application/json",
        "user-agent": USER_AGENT,
        **_extra_headers(operation, options.get("headers", {})),
    }
    if body is not None:
        headers["content-type"] = "application/json"
    integrator_key = options.get("integrator_key", settings.integrator_key)
    if integrator_key:
        headers["x-integrator-key"] = integrator_key
    if session_id:
        headers["x-session-id"] = session_id
    return Call(
        operation=operation,
        method=method,
        url=httpx.URL(settings.base_url + url_path, params=params),
        headers=headers,
        content=None if body is None else json.dumps(body, separators=(",", ":")).encode(),
        max_retries=options.get("max_retries", settings.max_retries) if is_retry_safe(operation) else 0,
        timeout=options.get("timeout", settings.timeout),
    )


def _query_value(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def loggable(call: Call) -> str:
    """The call as it can be logged: the route template, never the URL, so ids, addresses and the proof of access stay
    out of the logs. Headers are never logged."""
    return f"{call.method} {OPERATIONS[call.operation][1]}"


def read_json(response: httpx.Response) -> Any:
    """The response body as JSON, as text when it is not JSON, or None when empty."""
    if not response.content:
        return None
    try:
        return response.json()
    except ValueError:
        return response.text


_HTTP_DATE = re.compile(
    r"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{4}) "
    r"([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT"
)
"""An HTTP date in RFC 9110's IMF-fixdate form, such as `Wed, 21 Oct 2026 07:28:00 GMT`: the only form accepted."""
_MONTHS: Final = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _http_date(value: str) -> float | None:
    """An IMF-fixdate as a Unix time, or None when `value` is not one (or names no real date)."""
    match = _HTTP_DATE.fullmatch(value)
    if match is None:
        return None
    day, month, year, hour, minute, second = match.groups()
    try:
        moment = datetime(
            int(year), _MONTHS.index(month) + 1, int(day), int(hour), int(minute), int(second), tzinfo=timezone.utc
        )
    except ValueError:
        return None
    return moment.timestamp()


def retry_after_seconds(header: str | None, body: object) -> float | None:
    """Seconds from a `Retry-After` header (whole seconds, or an IMF-fixdate still to come) or a `retryAfter` body
    field. None when neither states a wait (a date in the past, or a value it cannot read), so the caller backs off
    instead. Reads the header exactly as the TypeScript SDK does."""
    value = (header or "").strip()
    if re.fullmatch(r"[0-9]+", value):
        return float(int(value))
    until = _http_date(value)
    if until is not None:
        seconds = math.ceil(until - time.time())
        if seconds > 0:
            return float(seconds)
    field = body.get("retryAfter") if isinstance(body, dict) else None
    if isinstance(field, (int, float)) and not isinstance(field, bool) and math.isfinite(field) and field >= 0:
        return float(field)
    return None


def request_id_of(response: httpx.Response) -> str | None:
    """The API's id for the request (`X-Request-Id`), or None when the response names none."""
    return (response.headers.get("x-request-id") or "").strip() or None


def _open_string(value: object) -> str | None:
    """A non-empty string field of an error body, kept as sent (an open set), or None."""
    return value if isinstance(value, str) and value != "" else None


def api_error(call: Call, response: httpx.Response, body: object) -> WagyuApiError:
    """The API error of a response that is not OK. `reason`, `param` and the rate limit's resource are open sets: any
    non-empty string is kept as sent."""
    fields = body if isinstance(body, dict) else {}
    raw = fields.get("code")
    code = raw if is_api_error_code(raw) else "request_failed"
    stated = fields.get("error")
    minimum = fields.get("minAmountUsd")
    max_payees = fields.get("maxPayees")
    return WagyuApiError(
        stated if isinstance(stated, str) else f"{response.status_code} {response.reason_phrase}",
        status=response.status_code,
        code=code,
        operation=call.operation,
        retry_after=retry_after_seconds(response.headers.get("retry-after"), body),
        min_amount_usd=float(minimum) if isinstance(minimum, (int, float)) else None,
        reason=_open_string(fields.get("reason")),
        param=_open_string(fields.get("param")),
        request_id=request_id_of(response),
        rate_limit_resource=(response.headers.get("x-ratelimit-resource") or "").strip() or None,
        max_payees=(
            max_payees if isinstance(max_payees, int) and not isinstance(max_payees, bool) and max_payees >= 1 else None
        ),
        outcome_unknown=_outcome_unknown(call.operation, response.status_code < 500 and isinstance(stated, str)),
        body=body,
    )


def _is_retryable(error: WagyuApiError) -> bool:
    """A rate limit or an outage: HTTP 429, 502, 503 or 504, or the codes `rate_limited` and `unavailable`."""
    return error.status in RETRYABLE_STATUSES or error.code in ("rate_limited", "unavailable")


def retry_wait(error: WagyuApiError, attempt: int, call: Call) -> float | None:
    """Seconds to wait before resending after `error`, or None when the call must not be resent: the retries are spent,
    the error is not a rate limit or an outage, or `Retry-After` asks for more than `MAX_RETRY_AFTER` (the caller
    decides whether to wait that long)."""
    wait = backoff(attempt) if error.retry_after is None else error.retry_after
    if attempt >= call.max_retries or not _is_retryable(error) or wait > MAX_RETRY_AFTER:
        return None
    return wait


def is_transient(error: Exception) -> bool:
    """Whether a failure is worth another try later: a network failure, a timeout, or a rate limit or outage (HTTP 429,
    502, 503, 504, or the codes `rate_limited` and `unavailable`)."""
    if isinstance(error, WagyuConnectionError):
        return True
    return isinstance(error, WagyuApiError) and _is_retryable(error)


_CREATES: Final = _tables.CREATES
"""Operations that create an order: a response the SDK cannot read, or none at all, may still mean the order exists."""


def without_urls(message: str) -> str:
    """An error message without URLs: httpx names the full URL, which may carry an address."""
    return re.sub(r"[a-z][a-z0-9+.-]*://\S+", "<url>", message, flags=re.IGNORECASE)


def connection_error(call: Call, cause: httpx.HTTPError, timeout: str) -> WagyuConnectionError:
    """The SDK's error for any httpx failure, with no URL in its message: WagyuTimeoutError for a timeout (described as
    `timeout`), WagyuConnectionError for the rest (a network failure, a broken response encoding, too many redirects).
    For an order creation, the message says the order may exist, so it is not created twice."""
    created = (
        ". The order may have been created: do not create it again without checking"
        if call.operation in _CREATES
        else ""
    )
    unknown = _outcome_unknown(call.operation, False)
    error: WagyuConnectionError
    if isinstance(cause, httpx.TimeoutException):
        error = WagyuTimeoutError(
            f"{call.operation}: no response within {timeout}{created}",
            operation=call.operation,
            outcome_unknown=unknown,
        )
    else:
        error = WagyuConnectionError(
            f"{call.operation}: {without_urls(str(cause)) or type(cause).__name__}{created}",
            operation=call.operation,
            outcome_unknown=unknown,
        )
    error.__cause__ = cause
    return error


def transient_wait(error: Exception, interval: float) -> float:
    """Seconds to wait before polling again after a transient error: the interval, or a longer `Retry-After`."""
    retry_after = error.retry_after if isinstance(error, WagyuApiError) else None
    return interval if retry_after is None else max(interval, retry_after)


@dataclass(frozen=True)
class Reply:
    """A success response: its JSON body, and the API's id for the request (`X-Request-Id`) or None."""

    data: Any
    request_id: str | None


def adapt(operation: str, translate: Callable[[Any], T], reply: Reply) -> T:
    """Converts a response into the SDK's model. A response this version cannot read raises
    WagyuResponseValidationError, with the body and the request id kept."""
    data = reply.data
    try:
        return translate(data)
    except (KeyError, TypeError, ValueError, AttributeError, ArithmeticError) as error:
        created = (
            " The order was created: do not create it again; its id and session_id are in .body."
            if operation in _CREATES
            else ""
        )
        ref = to_created_ref(data) if operation in _CREATES else None
        raise WagyuResponseValidationError(
            f"{operation}: this version of the SDK cannot read the response ({error!r}). "
            f"Upgrade wagyu-sdk; the raw response is in .body.{created}",
            operation=operation,
            body=data,
            created_order_id=ref[0] if ref else None,
            created_session_id=ref[1] if ref else None,
            request_id=reply.request_id,
        ) from error


def access(session_id: str | None, recipient: str | None) -> tuple[str | None, dict[str, str]]:
    """The proof that the caller may read an order: its owner session, or its exact recipient address (read-only)."""
    if (session_id is None) == (recipient is None):
        raise TypeError(
            "pass the order returned by create (it carries session_id), or its id with exactly one of session_id "
            "(the owner) or recipient (read-only)"
        )
    return session_id, ({} if recipient is None else {"verify": recipient})


def order_access(order: Any, session_id: str | None, recipient: str | None) -> tuple[str, str | None, dict[str, str]]:
    """An order's id and the proof to read it: from the order returned by `create`, or from the arguments."""
    if isinstance(order, str):
        order_id = order
    else:
        order_id = order.id
        if session_id is None and recipient is None:
            session_id = getattr(order, "session_id", None)
    session, query = access(session_id, recipient)
    return order_id, session, query


def owner_session(order: Any, session_id: str | None) -> tuple[str, str]:
    """An order's id and its owner session, the only credential that can act on it."""
    order_id, session, _ = order_access(order, session_id, None)
    if session is None:
        raise TypeError("pass the order returned by create (it carries session_id), or session_id")
    return order_id, session


class AsyncPaginator(Generic[T]):
    """A paginated list: `await` it for one page (`data`, `next_cursor`), or iterate it with `async for` to get every
    item, fetching pages as needed.

    Example:
        page = await wagyu.swaps.tokens(q="usdt")
        async for token in wagyu.swaps.tokens(q="usdt"):
            print(token.chain_id, token.symbol)
    """

    def __init__(self, read: Callable[[str | None], Awaitable[Any]], cursor: str | None) -> None:
        self._read = read
        self._cursor = cursor

    async def page(self) -> Page[T]:
        """The first page."""
        page: Page[T] = await self._read(self._cursor)
        return page

    def __await__(self) -> Generator[Any, None, Page[T]]:
        return self.page().__await__()

    async def __aiter__(self) -> AsyncIterator[T]:
        page = await self.page()
        while True:
            for item in page.data:
                yield item
            if page.next_cursor is None:
                return
            page = await self._read(page.next_cursor)


class Paginator(Generic[T]):
    """A paginated list: `.page()` for one page (`data`, `next_cursor`), or iterate it with `for` to get every item,
    fetching pages as needed.

    Example:
        page = wagyu.swaps.tokens(q="usdt").page()
        for token in wagyu.swaps.tokens(q="usdt"):
            print(token.chain_id, token.symbol)
    """

    def __init__(self, read: Callable[[str | None], Any], cursor: str | None) -> None:
        self._read = read
        self._cursor = cursor

    def page(self) -> Page[T]:
        """The first page."""
        page: Page[T] = self._read(self._cursor)
        return page

    def __iter__(self) -> Iterator[T]:
        page = self.page()
        while True:
            yield from page.data
            if page.next_cursor is None:
                return
            page = self._read(page.next_cursor)


class OrderTypes:
    """The product of each order id seen in a create or a read, so the next read uses the right route. Keeps the most
    recently used `MAX` ids."""

    MAX: Final = 1000

    def __init__(self) -> None:
        self._types: OrderedDict[str, str] = OrderedDict()

    def get(self, order_id: str) -> str | None:
        kind = self._types.get(order_id)
        if kind is not None:
            self._types.move_to_end(order_id)
        return kind

    def set(self, order_id: str, kind: str) -> None:
        self._types[order_id] = kind
        self._types.move_to_end(order_id)
        if len(self._types) > self.MAX:
            self._types.popitem(last=False)

    def delete(self, order_id: str) -> None:
        self._types.pop(order_id, None)

    def __len__(self) -> int:
        return len(self._types)


def gather(*values: T) -> tuple[T, ...]:
    """The sync client's stand-in for `agather`: its arguments are already computed, in order."""
    return values


async def agather(*awaitables: Awaitable[T]) -> tuple[T, ...]:
    """Runs `awaitables` concurrently and returns their results in order. When one fails, the others are cancelled
    (and awaited) before its error is raised; when the caller is cancelled, so are they all. `asyncio.TaskGroup` without
    Python 3.11."""
    tasks = [asyncio.ensure_future(each) for each in awaitables]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
    finally:
        pending = [task for task in tasks if not task.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
    for task in tasks:
        error = None if task.cancelled() else task.exception()
        if error is not None:
            raise error
    return tuple(task.result() for task in tasks)


def poll_interval(requested: float | None) -> float:
    """The polling interval: `requested`, or the API's minimum by default. Raises when `requested` is below it."""
    interval = MIN_POLL_INTERVAL if requested is None else requested
    if interval < MIN_POLL_INTERVAL:
        raise ValueError(f"interval must be at least {MIN_POLL_INTERVAL} s (the API's polling rule), got {interval}")
    return interval


def visible_state(order: Any) -> str:
    """The part of an order a watch compares between two reads: everything the customer can see change, as in the
    TypeScript SDK: the lifecycle, the deposit address, what arrived and its confirmations, the transactions, the
    expected payout, the failure reason, the rewards' status, the refund's phase, destination and amount, the payee
    whose new address is asked, the delivery time, and each payee's address, payment and transaction."""
    notice = order.notice.model_dump(mode="json") if order.notice is not None else None
    recovery = order.refund_recovery
    swap = getattr(order, "swap", None)
    return json.dumps(
        [
            order.status,
            order.stage,
            order.next_action,
            notice,
            order.deposit.address,
            order.deposit.arrived.atomic if order.deposit.arrived is not None else None,
            order.deposit.confirmations.received if order.deposit.confirmations is not None else None,
            [[transaction.type, transaction.hash] for transaction in order.transactions],
            swap.to.atomic if swap is not None and swap.to is not None else None,
            order.failure_reason,
            order.rewards.status if order.rewards is not None else None,
            None
            if recovery is None
            else [
                recovery.phase,
                recovery.destination.model_dump(mode="json") if recovery.destination is not None else None,
                recovery.amount.atomic if recovery.amount is not None else None,
            ],
            order.payout_address_position,
            order.delivery.send_by if order.delivery is not None else None,
            [
                [
                    payee.address,
                    payee.received.atomic if payee.received is not None else None,
                    payee.payout.hash if payee.payout is not None else None,
                ]
                for payee in order.payees
            ],
        ],
        sort_keys=True,
    )

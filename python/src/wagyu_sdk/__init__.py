"""The Python SDK of the Wagyu API: cross-chain swaps to and from Monero (XMR) and the native bridge, with one order
model for every product. Sync (`Wagyu`) and async (`AsyncWagyu`) clients with the same methods.

Example:
    from wagyu_sdk import Wagyu

    with Wagyu() as wagyu:
        quote = wagyu.swaps.quote("BTC", "XMR", amount="0.01")
        if quote.below_minimum:
            print(f"the minimum is ${quote.minimum_usd}")
        elif quote.to is not None:
            print(quote.to.formatted, "XMR")

The model (`Order`, `Asset`, `Amount`, `Quote`...) is in `wagyu_sdk.types`. Address validation and realtime watches
are in the TypeScript SDK only: `orders.watch`, `wait` and `deposit` poll.
"""

from ._async_client import (
    AssetInput,
    AsyncBridges,
    AsyncNodes,
    AsyncOrders,
    AsyncPoints,
    AsyncRaw,
    AsyncStats,
    AsyncSwaps,
    AsyncWagyu,
    OrderRef,
)
from ._base import MIN_POLL_INTERVAL, LogLevel, RequestOptions, __version__
from ._chains import CHAINS, AddressFamily, Chain, chain_by_id, is_native_token, transaction_url
from ._errors import (
    WagyuApiError,
    WagyuConnectionError,
    WagyuDepositAddressError,
    WagyuError,
    WagyuReadBackError,
    WagyuResponseValidationError,
    WagyuTimeoutError,
    WagyuTokenError,
    docs_url,
    is_api_error_code,
)
from ._model import PayeeShare
from ._operations import API_ERROR_CODES, DEFAULT_BASE_URL, ApiErrorCode, OperationId
from ._payees import equal_shares
from ._sync_client import Bridges, Nodes, Orders, Points, Raw, Stats, Swaps, Wagyu
from ._units import format_units, parse_units

__all__ = [
    "API_ERROR_CODES",
    "CHAINS",
    "DEFAULT_BASE_URL",
    "MIN_POLL_INTERVAL",
    "AddressFamily",
    "ApiErrorCode",
    "AssetInput",
    "AsyncBridges",
    "AsyncNodes",
    "AsyncOrders",
    "AsyncPoints",
    "AsyncRaw",
    "AsyncStats",
    "AsyncSwaps",
    "AsyncWagyu",
    "Bridges",
    "Chain",
    "LogLevel",
    "Nodes",
    "OperationId",
    "OrderRef",
    "Orders",
    "PayeeShare",
    "Points",
    "Raw",
    "RequestOptions",
    "Stats",
    "Swaps",
    "Wagyu",
    "WagyuApiError",
    "WagyuConnectionError",
    "WagyuDepositAddressError",
    "WagyuError",
    "WagyuReadBackError",
    "WagyuResponseValidationError",
    "WagyuTimeoutError",
    "WagyuTokenError",
    "__version__",
    "chain_by_id",
    "docs_url",
    "equal_shares",
    "format_units",
    "is_api_error_code",
    "is_native_token",
    "parse_units",
    "transaction_url",
]

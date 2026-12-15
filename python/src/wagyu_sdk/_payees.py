"""Helpers for orders that split their output between several addresses."""

from __future__ import annotations

WHOLE_BPS = 10_000
"""The whole of an order's output, in basis points."""


def equal_shares(count: int) -> list[int]:
    """`count` shares of an order's output in basis points, as equal as integers allow, summing to 10,000: the remainder
    goes to the first ones (3 gives `[3334, 3333, 3333]`). Pass them as `payee_shares_bps` to `wagyu.swaps.quote` and
    with each address as `payees` to `wagyu.swaps.create`. The API refuses a share under 100 (1%), and a split the route
    does not take (see `WagyuApiError.max_payees`).

    Raises ValueError when `count` is not an integer from 1 to 10,000.

    Example:
        # One quote with the shares: under the split's minimum it raises `amount_below_minimum` (`min_amount_usd`).
        shares = equal_shares(len(addresses))
        await wagyu.swaps.quote("BTC", "XMR", amount="0.05", payee_shares_bps=shares)
        payees = [PayeeShare(address=address, share_bps=share) for address, share in zip(addresses, shares)]
        await wagyu.swaps.create("BTC", "XMR", amount="0.05", payees=payees)
    """
    if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= WHOLE_BPS:
        raise ValueError(f"count must be an integer from 1 to {WHOLE_BPS}, got {count!r}")
    base, remainder = divmod(WHOLE_BPS, count)
    return [base + (1 if index < remainder else 0) for index in range(count)]

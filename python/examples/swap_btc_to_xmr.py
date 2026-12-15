"""Swap Bitcoin for Monero, end to end: quote, create, follow.

python examples/swap_btc_to_xmr.py                          quote only (free, moves no funds)
python examples/swap_btc_to_xmr.py <your Monero address>    also creates a real order and follows it
"""

import sys

from wagyu_sdk import Wagyu, WagyuApiError

with Wagyu() as wagyu:
    try:
        quote = wagyu.swaps.quote("BTC", "XMR", amount="0.01")
    except WagyuApiError as error:
        if error.code == "no_route":
            sys.exit("No route for this pair right now.")
        raise
    if quote.below_minimum:
        sys.exit(f"0.01 BTC is below the minimum of ${quote.minimum_usd}.")
    if quote.to is None:
        sys.exit("No price for 0.01 BTC right now.")
    print(f"0.01 BTC → {quote.to.formatted} XMR (fee {quote.fee_bps} bps)")

    if len(sys.argv) < 2:
        sys.exit(0)

    # Sent once: the API has no idempotency key, so the SDK never retries this call.
    order = wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=sys.argv[1])
    print(f"Send {order.deposit.amount.formatted if order.deposit.amount else '?'} BTC to {order.deposit.address}")

    done = wagyu.orders.wait(order, max_wait=60 * 60, on_update=lambda each: print(each.status))
    print(f"Order {done.id} ended {done.status}." if done.final else f"Order {done.id} is still {done.status}.")

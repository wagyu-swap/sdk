"""Rebalance a market maker's inventory through the native bridge: the wrapped token on Hyperliquid back to the coin.

    python examples/bridge_rebalance.py <your Monero address> <your Hyperliquid address> <amount>

Creates a real withdrawal order. Sending the wrapped token is your own Hyperliquid transfer (for example with
Hyperliquid's Python SDK, in the same script), from the one address you quoted with: a market maker's fee waiver needs a
single sender for the whole withdrawal.
"""

import sys

from wagyu_sdk import Wagyu

if len(sys.argv) != 4:
    sys.exit("usage: python examples/bridge_rebalance.py <Monero address> <Hyperliquid address> <amount>")
recipient, sender_address, amount = sys.argv[1:]

with Wagyu() as wagyu:
    # 1. This sender's fee, before any funds move. It holds only if this one address sends all the tokens.
    quote = wagyu.bridges.quote(asset="xmr", direction="withdraw", amount=amount, sender_address=sender_address)
    if quote.below_minimum or quote.to is None:
        sys.exit(f"below the minimum of {quote.minimum.formatted if quote.minimum else '?'}")
    symbol = quote.from_.asset.symbol
    print(f"{amount} {symbol} → {quote.to.formatted} {quote.to.asset.symbol} (fee {quote.fee_bps} bps)")

    # 2. The order, and the address to send the wrapped token to (it can take a moment to be ready).
    order = wagyu.bridges.create(asset="xmr", direction="withdraw", recipient=recipient, sender_address=sender_address)
    deposit = wagyu.orders.deposit(order, max_wait=10 * 60)
    print(f"Send {amount} {symbol} to {deposit.address} from {sender_address}; waiting for the payout.")

    # 3. Follow it until it is paid (or refunded), for up to an hour.
    done = wagyu.orders.wait(order, max_wait=60 * 60, on_update=lambda each: print(each.status))
    print(f"Order {done.id} ended {done.status}." if done.final else f"Order {done.id} is still {done.status}.")

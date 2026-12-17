# wagyu-sdk: Monero (XMR) swap API for Python

The Python SDK for the [Wagyu API](https://docs.wagyu.xyz): swap Bitcoin, Ethereum, Solana, USDT, USDC and other tokens
to and from **Monero (XMR)**, across chains, and use the native bridge between a coin and its wrapped token on
Hyperliquid. No account, no API key.

```sh
pip install "git+https://github.com/wagyu-swap/sdk#subdirectory=python"
```

- **Readable requests.** `wagyu.swaps.quote("BTC", "XMR", amount="0.01")`; every amount in a response includes a
  `formatted` value.
- **One order model.** Every product returns the same `Order` (`status`, `stage`, `next_action`, `deposit`,
  `transactions`, `fees`), narrowed with `isinstance` (`SwapOrder`, `BridgeOrder`, `CoinflipOrder`). Pass it back as
  is: `wagyu.orders.wait(order)`.
- **Exact money.** Every `Amount` has `atomic`, `formatted` and `usd`, all strings; rates are in basis points. No
  floats.
- **Immutable models.** Every model is frozen and hashable: its sequences (`order.transactions`, `page.data`...) are
  tuples.
- **Sync and async.** `Wagyu` and `AsyncWagyu` have the same methods.
- **Safe defaults.** Reads, quotes and address updates are retried on rate limits and outages, honoring
  `Retry-After`. Creating an order or placing a bet is sent once: the API has no idempotency key.
- Python 3.10+, typed (pydantic v2), built on httpx. Address validation and realtime watches are in the TypeScript
  SDK only: here `orders.watch`, `wait` and `deposit` poll.

## Swap Bitcoin for Monero

```python
from wagyu_sdk import Wagyu

with Wagyu() as wagyu:
    # 1. Quote. Free; nothing moves.
    quote = wagyu.swaps.quote("BTC", "XMR", amount="0.01")
    if quote.below_minimum:
        raise SystemExit(f"the minimum is ${quote.minimum_usd}")
    if quote.to is None:
        raise SystemExit("no price for this amount right now")
    print(f"0.01 BTC → {quote.to.formatted} XMR, fee {quote.fee_bps} bps")

    # 2. Create the order. The response says where to send the deposit.
    order = wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient="<Monero address>")
    print(f"Send {order.deposit.amount.formatted if order.deposit.amount else ''} BTC to {order.deposit.address}")

    # 3. Wait until it is final, for at most an hour (an order nobody pays never becomes final).
    done = wagyu.orders.wait(order, max_wait=3600, on_update=lambda each: print(each.status, each.stage))
    if not done.final:
        print(f"still {done.status} after an hour")
```

The created order includes its `session_id`. Keep it private: it is the only credential that can act on the order.
Later, an order id with `session_id=...` works the same way; `recipient=...` gives read-only access.

`wagyu.orders.delete(order)` deletes a finished order: it leaves its session's order list, and its customer can no
longer read or act on it. Pass `auto_delete=True` to `wagyu.swaps.create` to have that done about 10 minutes after
the swap is finished. A read with the owner session states it as
`order.auto_delete` (None on a read with `recipient`).

## Assets and amounts

| In a request                                | Means                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| `"BTC"`, `"XMR"`, `"ETH"`, `"SOL"`         | A coin on its home chain (`"ETH"` is Ether on Ethereum).                         |
| `("arbitrum", "USDC")`                      | A token by symbol on a chain. An exact-case match wins; two matches are refused. |
| `("ethereum", "0x…")`                       | A token by address. A chain id also works in place of the name.                  |
| `quote.to.asset`, a `Token`                 | Any asset the SDK returned.                                                      |
| `amount="0.01"`, `Decimal("0.01")`          | A decimal string or `Decimal`, in the asset's units.                             |

An `int` or a `float` is refused: `1` could mean one coin or one atomic unit, and floats lose precision. This applies
to `parse_units` too. For an amount in atomic units, pass `format_units(value, decimals)`. Only ASCII digits are
amounts. The type of an asset in a request is `AssetInput`, and of an order in a call `OrderRef`.

## Async

```python
import asyncio
from wagyu_sdk import AsyncWagyu


async def main() -> None:
    async with AsyncWagyu() as wagyu:
        terms, assets = await asyncio.gather(wagyu.swaps.terms(), wagyu.swaps.assets())
        async for order in wagyu.orders.watch(order_id, session_id=session_id):
            print(order.status, order.next_action)
        page = await wagyu.swaps.tokens(q="usdt")  # one page
        async for token in wagyu.swaps.tokens(q="usdt"):  # every match
            print(token.chain_id, token.symbol)


asyncio.run(main())
```

## The order

`order.status` is `awaiting_deposit`, `processing`, `completed`, `refunded`, `failed` or `expired`. `order.final` is
true only for `completed` and `refunded` (`failed` and `expired` can still change). `order.stage` shows the progress of
a `processing` order, `order.next_action` what the customer must do (`refund_address`, `payout_address`,
`coinflip_decision` (see [Refunds](#refunds)), `unknown` for an action this version doesn't know yet, or None),
`order.notice` what they should
know about the deposit (`below_expected`, `below_minimum`, `checking`, `preparing_refund`, or `unknown` for one this
version doesn't know: show the order's page or point to support, and don't act on it), and `order.failure_reason` why a
`failed` order failed, as the API states it (None otherwise; show it as a detail, not as the headline). The status comes
from the state the API shows the customer: a state this version doesn't know reads as `processing` and is never `final`,
so `max_wait` bounds a watch of it. `order.deposit` has the `address`, the `amount` (None: any amount), what has
`arrived` so far (swaps only: always None for bridge and coinflip orders) and `expires_at`; `order.transactions` lists
the deposit, payout and refund transactions with explorer links; `order.fees` lists each fee as an `Amount` and in US
dollars; `order.rewards` the Wagyu points the order earns; `order.payees` every address it pays (see
[Split payouts](#split-payouts-and-a-payout-delay)), `order.delivery` its payout delay and `order.auto_delete` whether a
swap was created with `auto_delete` (owner session reads only, else None). `order.swap`, `order.bridge` and `order.coinflip` hold the
product details (`order.swap.to` is revised to what actually arrived; `order.swap.quoted_to` keeps the original quote).
`order.swap.to_asset` names the asset the order pays out (`chain_id`, `token`, and `symbol` and `decimals` when
stated), even when `order.swap.to` is None because the order states no expected output yet: check it against what was
asked before paying a created swap. A listed order has the same `to_asset`.

Amounts the order doesn't fully describe are None rather than guessed: `order.swap.from_` when the order doesn't state
the asset sent, bridge amounts for a bridge asset this SDK version doesn't know, and a refund's amount when its asset's
decimals are unknown.

`watch`, `wait` and `deposit` poll every 30 seconds (the API's polling rule) and keep going through connection errors
and retryable API errors (`429`, `502`, `503`, `504`, and the codes `rate_limited` and `unavailable`), honoring `Retry-After`, until the order is final or `max_wait`
passes. `deposit` refuses an order that ended.

### Refunds

When a deposit can't be used, `order.refund_recovery` says how the funds go back. While its `phase` is
`address_required`, `next_action` is `refund_address`: ask the customer for an address on `refund_recovery.chain_id`
and submit it.

```python
current = wagyu.orders.get(order)
recovery = current.refund_recovery
if current.next_action == "refund_address" and recovery and recovery.phase == "address_required":
    # The customer confirms the address: `suggested_address` only prefills the field.
    address = ask_customer(chain_id=recovery.chain_id, prefill=recovery.suggested_address)
    updated = wagyu.orders.set_refund_address(order, address)
    print(updated.next_action, updated.refund_recovery.phase if updated.refund_recovery else None)
```

`suggested_address` is only an offer: an address the order already has on that chain (for `table_deposit`, the table's
payout address). Nothing is sent to it until the customer confirms it and you submit it; never submit it silently.
The order `set_refund_address` returns also has `saved_refund_address`: the address as the API's answer to the write
echoed it (None when the answer does not state it).

`set_refund_address`, `set_payout_address` and `continue_with_deposit` save the change, then read the order back. If
only the read fails, they raise a `WagyuReadBackError` whose message says the change was saved (`__cause__` is the
read's error): don't send it again, read the order later with `orders.get`. That error covers the read-back only. If the
write itself gets no definitive answer (a timeout, a connection error, any `5xx`, an error body that is not the
API's), it may still have been applied: before sending an address or `continue_with_deposit` again, call
`orders.get(order)` and check `next_action` and `notice`. `continue_with_deposit` is never resent, so those failures set
`outcome_unknown` on its error, and cancelling it after it was sent leaves its outcome unknown too.

`continue_with_deposit` is for `notice.type == "below_expected"` only. `next_action == "coinflip_decision"` is not
answered with `set_refund_address` or `set_payout_address`, and no SDK method answers it. Orders created through the
SDK never ask for it; for any other order, send the customer to the order's page on wagyu.xyz.
`next_action == "unknown"` is an action this SDK version doesn't know yet: the customer still has to act, so show them
the order on wagyu.xyz or point them to [support](https://t.me/wagyu_support).

## Split payouts and a payout delay

A swap can split its output between several addresses, each a `PayeeShare` with its share in basis points (the shares
sum to 10,000, each at least 100), and can pay at a random time within a delivery window. Which routes, output tokens
and windows allow either, and the split's minimum, are the API's rules:
[Split and delayed payouts](https://docs.wagyu.xyz/split-and-delayed-payouts). In the SDK:

- Quote with the shares you will create with (`payee_shares_bps`): `quote.payees.max_count` is how many addresses the
  route pays now, `quote.payees.expected` what each address should receive, and `quote.minimum_usd` the split's
  minimum.
- A split the API refuses raises a `WagyuApiError`: `amount_below_minimum` with the split's minimum in
  `min_amount_usd` (a split quote under it is refused, not flagged with `below_minimum`), or `invalid_request` with
  `reason` `too_many_payees` or `split_token_unsupported` and the limit in `max_payees`. The create refuses them the
  same way.
- Before any amount is typed, `wagyu.swaps.terms()` lists in `payout_options` the pairs that can split or delay their
  payout now. Where the split depends on the output token, `to_tokens` names the tokens it may pay (None: any). The
  quote is the one an order is held to: when it differs, it wins.

```python
from wagyu_sdk import CHAINS, is_native_token
from wagyu_sdk.types import Asset, SwapTerms


def splits_from_monero(terms: SwapTerms, to: Asset) -> bool:
    """Whether a swap from XMR to `to` may split its output between several addresses now."""
    pair = (CHAINS.monero.id, to.chain_id)
    option = next((o for o in terms.payout_options or () if (o.from_chain_id, o.to_chain_id) == pair), None)
    if option is None or option.payees.max_count < 2:
        return False
    tokens = option.to_tokens
    if tokens is None:
        return True
    if is_native_token(to.chain_id, to.token):
        return tokens.native
    return tokens.standard_erc20 or to.token.lower() in tokens.listed
```

The delivery windows a create may choose are the quote's `delivery.windows_seconds` (`delivery` is None when the
route offers none): pass one as `delivery_window_seconds`. The windows a route offers do not overlap: each pays between
the next-shorter window and itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30 min. Toward a
token, only a quote with shares offers them, and the terms list them in `delivery.split_windows_seconds`. With a split,
each address is paid in its own transaction.

```python
from wagyu_sdk import PayeeShare, WagyuApiError, equal_shares

addresses = ["<Monero address A>", "<Monero address B>", "<Monero subaddress C>"]
shares = equal_shares(len(addresses))  # [3334, 3333, 3333]
try:
    quote = wagyu.swaps.quote("BTC", "XMR", amount="0.05", payee_shares_bps=shares)
except WagyuApiError as error:
    if error.code == "amount_below_minimum":
        raise SystemExit(f"this split needs ${error.min_amount_usd}") from error
    if error.code == "invalid_request" and error.reason == "too_many_payees":
        raise SystemExit(f"this route pays at most {error.max_payees} addresses") from error
    raise

window = quote.delivery.windows_seconds[0] if quote.delivery else None  # the shortest, when the route offers one
order = wagyu.swaps.create(
    "BTC",
    "XMR",
    amount="0.05",
    payees=[PayeeShare(address=address, share_bps=share) for address, share in zip(addresses, shares)],
    delivery_window_seconds=window,
)
for payee in order.payees:
    print(payee.address, payee.share_bps, payee.received.formatted if payee.received else "pending")
```

`order.payees` lists every address an order pays, in order: one at `share_bps` 10,000 for an order that pays one
address, several for a split, each with `received` and `payout` once it is paid. `order.delivery` has `window_seconds`,
`start_seconds` (the payout is sent between it and `window_seconds` after the swap has run; None on the created order
and when a read does not state it) and `send_by` (when the payout will have been sent by, while it waits). Each address can follow its own payment,
read-only, with `wagyu.orders.get(order_id, recipient=its_address)`: that payee alone (`share_bps` None), its own
amounts and transaction, never the deposit or the other payees; `orders.deposit` raises there and `orders.fills`
answers `not_found`. When one address can't be paid, `next_action` is `payout_address` and `payout_address_position`
names it: `wagyu.orders.set_payout_address(order, new_address, position=current.payout_address_position)`.

## Market makers: bridge inventory alongside Hyperliquid's SDK

```python
from wagyu_sdk import Wagyu

with Wagyu() as wagyu:
    # The fee your Hyperliquid address pays (including a market maker's waiver) when it alone sends all the tokens.
    quote = wagyu.bridges.quote(asset="xmr", direction="withdraw", amount="10", sender_address=MY_HL_ADDRESS)
    order = wagyu.bridges.create(
        asset="xmr", direction="withdraw", recipient=MY_MONERO_ADDRESS, sender_address=MY_HL_ADDRESS
    )
    deposit = wagyu.orders.deposit(order, max_wait=600)  # waits until the address is ready
    # ... send the wrapped tokens to deposit.address with Hyperliquid's SDK, from MY_HL_ADDRESS ...
    done = wagyu.orders.wait(order)
```

- A fee waiver applies only when **one** address sends all the wrapped tokens of a withdrawal; tokens from several
  senders pay the standard fee. `sender_address` on `create` is a hint: the fee follows the sender verified on-chain.
- `direction="deposit"` goes the other way: send the coin to `order.deposit.address`.
- `wagyu.bridges.assets()` lists each coin this SDK version knows that is open in one direction at least, its wrapped
  token, and the fees (`fee_bps`) and minimums in each direction. `wagyu.bridges.terms()` lists the closed ones too
  (`deposit.enabled`, `withdrawal.enabled`), with the fee rates (`deposit_fee_bps`, `withdrawal_fee_bps`) and the flat
  withdrawal fee and minimum of each asset key the API states (`withdrawal_flat_fees`, `minimums`): a key it doesn't
  state is absent, so read them with `.get`. Its `assets` are the API's rows, in its order: a key listed twice appears
  twice, so check every row of a key, not the first.
- `asset` is a bridge asset key such as `"xmr"`, in any case; `wagyu.bridges.assets()` lists the ones the bridge
  offers. An unknown key raises `TypeError`: the SDK never guesses an asset's decimals.
- A bridge quote's `fee_parts` states its flat fee and its fee at the percentage rate apart (`flat`, `percent`).
- `orders.deposit` raises `WagyuDepositAddressError` with `reason` `order_ended` if the order ends first, or `max_wait`
  if `max_wait` (seconds) passes before the address is ready.

More: [docs.wagyu.xyz/native-bridge](https://docs.wagyu.xyz/native-bridge).

## The client

```python
wagyu = Wagyu(
    integrator_key="ik_…",  # optional: attribution and your integrator fee; defaults to WAGYU_INTEGRATOR_KEY
    base_url="https://…",  # defaults to WAGYU_BASE_URL, then https://api.wagyu.xyz
    timeout=30,  # httpx's timeout in seconds, per phase (connect, each read...), not a total deadline
    max_retries=2,  # reads, quotes and address updates; never a create, a bet, continue_with_deposit or delete
    log_level="debug",  # or WAGYU_LOG=debug; logs show routes, never keys, sessions or addresses
)
quick = wagyu.with_options(timeout=5)  # shares connections, one setting changed
```

`timeout` is httpx's: how long each phase of an attempt may take (connecting, writing the request, each read of the
response, getting a pooled connection), not a deadline for the whole attempt. The SDK's own httpx client uses 30
seconds; an `http_client=` you pass keeps its own timeout unless you also pass `timeout=`. `with_options` takes every
option the constructor takes; without `http_client`, the new client shares this one's connections. `close()` (or
`with`) closes only connections the client opened itself.

`log_level=` and `WAGYU_LOG` behave the same and apply to that client only. The SDK logs to the `wagyu_sdk` logger and
never changes its level. If logging isn't configured at all, a client with a level writes its records to stderr itself,
so the output shows up; it adds no handler to `wagyu_sdk`.

| Resource         | Methods                                                                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wagyu.swaps`    | `quote`, `create`, `assets`, `tokens`, `terms`, `recent`, `route_stats`                                                                                        |
| `wagyu.bridges`  | `quote`, `create`, `assets`, `terms`, `recent`                                                                                                                 |
| `wagyu.orders`   | `get`, `watch`, `wait`, `deposit`, `list`, `fills`, `set_refund_address`, `set_payout_address`, `continue_with_deposit`, `delete`, `review`, `set_review`      |
| `wagyu.points`   | `get(address)`: an address's points balance (`total`, `rank`, volume), as decimal strings; `leaderboard`.                                                      |
| `wagyu.stats`    | `daily`: order counts and volume per day.                                                                                                                      |
| `wagyu.nodes`    | `list`: Monero nodes for a self-custody wallet, in order of priority (a plain list, not paginated).                                                            |
| `wagyu.notice()` | The site-wide notice, or None.                                                                                                                                 |
| `wagyu.raw`      | `request(operation_id, ...)`: the API's raw JSON, for the operations the model doesn't cover (see [Raw-only operations](#raw-only-operations)). Not versioned. |

The names match the [TypeScript SDK](https://github.com/wagyu-swap/sdk/tree/main/packages/sdk), in snake_case, except
for address validation and the `realtime` watch option, which are in the TypeScript SDK only. The resource classes are
exported (`Swaps`, `Bridges`, `Orders`, `Points`, `Stats`, `Nodes`, `Raw`, and `AsyncSwaps`... for `AsyncWagyu`), and
`OperationId` lists the operation ids `raw.request` takes. Every method takes
`options={"timeout": ..., "max_retries": ..., "headers": ..., "integrator_key": ...}` for a single call (see
[Per-call headers](#per-call-headers)). A paginated list (`swaps.tokens`, `orders.list`, `orders.fills`) yields every item in a
loop, or returns one page: `.page()` on `Wagyu`, `await` on `AsyncWagyu`.

A listed order (`OrderSummary`) has `stage`, `next_action`, `notice`, `deposit_observed`, its `transactions` and
`expires_at`. A summary is a hint: when the list states a row's customer state, `status`, `stage`, `next_action` and
`notice` come from it and can lag `orders.get` by about two minutes; otherwise `status` follows the list's own status
and the other three are None. Act only on an order read with `orders.get`. `deposit_observed` (None when the list
doesn't state it) can turn False again if the chain takes an unconfirmed deposit back. Its `to` is the quote's output
(lists don't state the revision an order read makes), and a list leaves out an order of a product this version doesn't
know.

### Per-call headers

`headers` and `integrator_key` in a call's `options` go only with the request of the operation the method is named
for, and with its retries. They never reach the token lookups of `swaps.quote` and `swaps.create`, nor the read-back
after an owner write.

```python
check_token = get_check_token()  # a header your integration requires: get it before the call
order = wagyu.swaps.create(
    "BTC",
    "XMR",
    amount="0.01",
    recipient=monero_address,
    options={"headers": {"x-example-check": check_token}, "integrator_key": None},
)
```

- `integrator_key` replaces the client's key for that call; None sends none.
- `timeout` covers the request only, so finish anything the header needs before the call.
- A name the SDK sets itself raises `TypeError`, in any case: `accept`, `content-type`, `content-length`, `host`,
  `cookie`, `authorization`, `x-session-id` (pass the order or `session_id=`), `x-integrator-key` and `x-api-key` (use
  `integrator_key`).
- Header names and values, keys and sessions never appear in logs, error messages or URLs.

## Public data and reviews

The numbers wagyu.xyz shows, read without an order or a session:

```python
leaders = wagyu.points.leaderboard(limit=10)  # first place first
swaps = wagyu.swaps.recent()  # recently completed swaps
bridges = wagyu.bridges.recent()  # recently completed bridge orders
routes = wagyu.swaps.route_stats().routes  # median seconds per route over the last `window_days` days
stats = wagyu.stats.daily(days=30)  # per UTC day, plus `last_24h` and `total`
nodes = wagyu.nodes.list()  # Monero nodes for a self-custody wallet, in order of priority
```

- `limit` and `days` take the bounds and defaults the [API reference](https://docs.wagyu.xyz/api-reference) states.
- `wagyu.nodes.list()` names each node as `host:port` or a full URL. Nothing says a node is up: try them in order.
- A `RecentOrder`'s `key` tells rows apart across polls. It is not an order id: it opens no order. Its sides have a
  `symbol`, and a `chain_id` and an `amount` (`atomic`, `formatted`) when the row states them, but no token address, so
  they are not `Amount`s.
- A `RouteStat`'s `from_` and `to` are `(chain_id, token)`: pass them to `swaps.quote` as they are. `median_seconds` is
  None for a route with fewer than `minimum_samples` orders.
- Leaderboard points are exact decimal strings and dollar volumes are decimal strings rounded to the cent, as in
  `PointsBalance`.

An order's review takes the order, as every order method does:

```python
review = wagyu.orders.review(order)  # None when it has none; recipient= works too
if review is None:
    wagyu.orders.set_review(order, speed=5, rate=4, experience=5, comment="Fast.")
```

Ratings are integers from 1 (worst) to 5 (best), and `set_review` needs the owner session. All of these are retried on
outages and rate limits; `set_review` too. An order takes one review: when it already has the same one (a resend whose
first attempt was saved), `set_review` succeeds, and a different one fails with `conflict`.

## Raw-only operations

`wagyu.raw.request(operation_id, ...)` reaches every operation of the API's OpenAPI spec. These have no model on
purpose:

<!-- generated:raw-only -->
| Operations                                                                                                                                                           | Why                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `getCoinflipTerms`, `getRecentCoinflipRounds`, `createCoinflipOrder`, `placeCoinflipBet`, `cashOutCoinflip`, `reopenCoinflip`, `resolveCoinflip`, `coinflipPresence` | Coinflip tables answer only approved integrations, and their schema still changes. A coinflip order reads through `orders.get`. |

A raw write the SDK doesn't know to be safe to resend (every coinflip write except `coinflipPresence`) is sent once: when
it fails with `outcome_unknown`, or is cancelled after it was sent, it may have taken effect.

<!-- /generated:raw-only -->
## Errors

```python
from wagyu_sdk import WagyuApiError

try:
    wagyu.swaps.quote("BTC", "XMR", amount="0.01")
except WagyuApiError as error:
    if error.code == "amount_below_minimum":
        print(f"Send at least ${error.min_amount_usd}")
    elif error.code == "paused":
        print(error.short_message)  # switched off: show it, don't retry in a loop
    else:
        raise
```

| Exception                      | When                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WagyuApiError`                | The API returned an error: `code`, `reason` (a finer reason within `code`, or None), `param` (the request field at fault, such as `payeeSharesBps[1]`, or None), `short_message` (for display), `status`, `retry_after`, `rate_limit_resource`, `min_amount_usd`, `docs_url`. `str(error)` adds the code, the request id and the docs link, for logs. |
| `WagyuTimeoutError`            | No response within `timeout`.                                                                                                                                                                                                                                                                                                                         |
| `WagyuConnectionError`         | The network failed before a response arrived.                                                                                                                                                                                                                                                                                                         |
| `WagyuResponseValidationError` | A successful response this SDK version can't read into its model. The raw `body` is attached; for an order creation, `created_order_id` and `created_session_id` name the order when the response states them.                                                                                                                                        |
| `WagyuReadBackError`           | An owner write was saved, but reading the order back failed. `__cause__` is the read's error. Don't resend the write.                                                                                                                                                                                                                                 |
| `WagyuTokenError`              | A token named by symbol or address matched none (`not_found`) or several (`ambiguous`, with `candidates`). Nothing was sent.                                                                                                                                                                                                                          |
| `WagyuDepositAddressError`     | `orders.deposit` has no address to give: the order ended (`order_ended`: never send to it) or `max_wait` passed.                                                                                                                                                                                                                                      |

All of them extend `WagyuError`. Its `operation` names the operation that failed, or is None for a failure the SDK
finds itself. Its `outcome_unknown` is True when a call that is never resent (a create, `continue_with_deposit`,
`delete`, a raw write the SDK doesn't know to be safe) got no definitive answer: no response, a timeout, any HTTP `5xx`,
or an error response the SDK can't read. A `WagyuReadBackError` is not a connection or API error, so a retry loop won't
resend the write. Every httpx failure (a network error, a timeout, a broken encoding, too many redirects) is a
`WagyuConnectionError` with no URL in its message. Errors survive pickling.

Every `WagyuError` also has `request_id`: the API's id for the request (its `X-Request-Id` header, such as `req_…`), on
any error that had a response, or None when none arrived or the response named none (an edge-cached read has none).
For a `WagyuReadBackError` it is the read's. Quote it to [support](https://t.me/wagyu_support) to find that exact
request; it is not a secret.

### When something fails

<!-- generated:failures -->
| Situation                                                                                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `error.outcome_unknown` is `True`                                                         | The call may have taken effect: never resend it unchecked. After a create, with your own `session_id`, run `orders.list(session_id=...)` to see whether the order exists; without one you cannot reconcile: do not retry, and contact [support](https://t.me/wagyu_support) with the time and the amount. After `continue_with_deposit` or `delete`, read the order with `orders.get` (its `notice`, or `not_found` once deleted) before sending it again.                                                |
| You cancelled a create, `continue_with_deposit` or `delete` after it was sent             | Its outcome is unknown: handle it as `outcome_unknown`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `WagyuResponseValidationError` with `created_order_id`                                    | The order exists: track it with `orders.get`. Do not create it again.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `WagyuTokenError`, reason `ambiguous`                                                     | Pass one of `error.candidates` by its address.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `WagyuTokenError`, reason `not_found`                                                     | Search with `swaps.tokens(q=...)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `WagyuDepositAddressError`, reason `order_ended`                                          | Never send funds to that order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `WagyuReadBackError`                                                                      | The write is saved: do not resend it. Read the order later with `orders.get`.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `WagyuApiError` with code `paused` or `rate_limited`                                      | Wait at least `error.retry_after` seconds when it is set, and never retry in a loop. `error.rate_limit_resource` names the limit reached, such as `open_orders`.                                                                                                                                                                                                                                                                                                                                          |
| `WagyuApiError`, reason `too_many_payees` or `split_token_unsupported`                    | The route cannot pay that many addresses, or does not split that output token: pay at most `error.max_payees` addresses (`1`: one address), or choose a token `to_tokens` names in the terms' payout options.                                                                                                                                                                                                                                                                                             |
| `WagyuApiError`, reason `amount_above_maximum`, or code `no_route` on a very large amount | The swap is worth more than one order may be. Only some pairs answer with this reason (`error.param` is the amount field sent, `fromAmount` or `toAmount`, and `error.short_message` names the limit in USD, to show, never to parse); on most, the route lookup answers first, with `no_route`. Either way, ask for a smaller amount and do not retry the same one. The maximum applies only when Wagyu can value the amount in USD: an order in a token it has no price for can be accepted without it. |
| A `reason` or `rate_limit_resource` you don't know                                        | Both are open sets: always write a default branch.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Reporting a failure to support                                                            | Quote `error.request_id` (the API's `X-Request-Id`, None when no response arrived or it named none) and the time. It is not a secret.                                                                                                                                                                                                                                                                                                                                                                     |
| Any error                                                                                 | Branch on the class, `code` and `reason`, never on the message text. `error.param` names the request field at fault (`payeeSharesBps[1]`), to point at the input.                                                                                                                                                                                                                                                                                                                                         |

<!-- /generated:failures -->
```python
from uuid import uuid4

from wagyu_sdk import WagyuError

session_id = str(uuid4())  # choosing your own session id needs an integrator key
try:
    wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address, session_id=session_id)
except WagyuError as error:
    if not error.outcome_unknown:
        raise
    found = wagyu.orders.list(session_id=session_id).page().data  # never resend: look for the order first
    print(f"created {found[0].id}" if found else "not created")
```

## Amounts and chains

```python
parse_units("0.5", 12)  # 500000000000
format_units("500000000000", 12)  # '0.5'
CHAINS.bitcoin.id  # 20000000000001
transaction_url(CHAINS.ethereum.id, tx_hash)
```

## Examples

[`swap_btc_to_xmr.py`](https://github.com/wagyu-swap/sdk/blob/main/python/examples/swap_btc_to_xmr.py) (quote, check
the minimum, create, wait) and
[`bridge_rebalance.py`](https://github.com/wagyu-swap/sdk/blob/main/python/examples/bridge_rebalance.py) (move
inventory between XMR and HXMR).

## For AI agents

- Agent skill:
  [`skills/wagyu-swap-api/SKILL.md`](https://github.com/wagyu-swap/sdk/blob/main/skills/wagyu-swap-api/SKILL.md). Copy
  its folder into your agent's skills folder (for Claude Code, `.claude/skills/`).
- MCP server: `https://mcp.wagyu.xyz` ([setup](https://docs.wagyu.xyz/mcp)).
- Reference for language models: [docs.wagyu.xyz/llms-full.txt](https://docs.wagyu.xyz/llms-full.txt).

## License

MIT

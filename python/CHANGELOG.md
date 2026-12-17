# Changelog

From 1.2.0, the Python SDK has the version number of the `@wagyu-swap/sdk` release whose model and methods it has.
1.0.0 has those of `@wagyu-swap/sdk` 1.1.0.

## 1.9.1 (unreleased)

The model and methods of `@wagyu-swap/sdk` 1.9.1. Documentation only: a new refusal, `amount_above_maximum`.

- A swap quote or create worth more than the most one order may be can raise a `WagyuApiError` with `code`
  `"invalid_request"`, `reason == "amount_above_maximum"` and `param` the amount field sent (`"fromAmount"` or
  `"toAmount"`); its `short_message` names the limit in USD. Only some pairs answer with this reason: on most, the route
  lookup answers first, and a very large amount gets `no_route`. Treat both the same way: ask for a smaller amount, and
  do not retry the same one. The maximum applies only when Wagyu can value the amount in USD: an order in a token it
  has no price for can be accepted without it. The failure table says so.
- No change to the package's API: `reason` is already an open set.

## 1.9.0

The model and methods of `@wagyu-swap/sdk` 1.9.0: what the API already returns, read into the model instead of dropped.
Every change adds a field or a method: nothing existing changes shape. Each new field of an existing model defaults to
None, so a dump or a construction from 1.8.0 still validates.

- `SwapOrder.swap.to_asset` and `OrderSummary.to_asset` (`AssetRef`: `chain_id`, `token`, `symbol`, `decimals`): the
  asset the order pays out, named even when it states no expected output yet (`swap.to` and `to` are then None, never a
  zero amount). `symbol` and `decimals` are None when the response does not state them (decimals that are not an
  integer within the contract's 0 to 36 included). Check it before paying a created swap. An `AssetRef` is an
  `AssetInput`: pass it to `swaps.quote` or `swaps.create` (`AssetInput` now includes it).
- The output decimals are read once, for `to_asset` and the output amounts alike: an order or a listed order whose
  output decimals are not an integer from 0 to 36 (`true` included) reads `swap.to`, `swap.quoted_to` and `to` as None,
  never an amount formatted with them (1.8.0 formatted 37 to 255, read `true` as 1, and failed the read past 255). So
  do the amounts received in that asset, when the order states no `deliveredToken`: `swap.received`, the payout
  transaction's `amount` and each payee's `received`. A created swap that states an expected output with such
  decimals raises `WagyuResponseValidationError`.
- `swaps.create` and `bridges.create` read the response's `product`: a response that is not a swap, or not a bridge
  order (`product` missing included), raises `WagyuResponseValidationError` (its `created_order_id` and
  `created_session_id` name the order), instead of being typed as one with a deposit address.
- `wagyu.nodes.list()`: the Monero nodes the API recommends for a self-custody wallet (`GET /v2/nodes`), in order of
  priority. `listNodes` is no longer raw-only.
- `bridges.terms()` (`BridgeTerms`): the deposit and withdrawal fee rates in basis points, the flat withdrawal fee and
  the minimum of each asset key the API states (`withdrawal_flat_fees`, `minimums`: read-only `FrozenMap`s of
  decimal strings, hashed by their contents, that dump as JSON objects and honour a nested `include` or `exclude`),
  and each asset row whose key this SDK version knows, in the API's order, closed ones included (`deposit.enabled`,
  `withdrawal.enabled`). `bridges.assets()` still lists the open ones only. A key the API does not state is absent
  from the tables: read them with `.get`. A response whose `assets` is not a list raises
  `WagyuResponseValidationError`.
- Bridge asset keys match in any case (`XMR` is `xmr`) wherever the API states one: terms, quotes and orders. A bridge
  order states a key this version knows in lower case (`bridge.asset` is `xmr` when the API answers `XMR`), so it
  indexes `terms.minimums` and `terms.withdrawal_flat_fees`; a key it does not know stays as the API sent it. A listed
  order whose key is not a string reads as an unknown asset, as in 1.8.0; an order read or a created order whose key
  is not a string raises `WagyuResponseValidationError`, as in 1.8.0.
- `Quote.fee_parts` (`flat`, `percent`): a bridge quote's flat fee and its fee at the percentage rate, as the API
  states them, in the asset sent. None on a swap quote.
- `PointsBalance.formula_label`: the points formula's label.
- `RecentOrder.status`: the row's status (`completed`; None for a status this version does not know).
- `LeaderboardEntry.total_volume`: the row's `totalVolume`, as a decimal string not rounded to the cent. The API does
  not document its unit: do not take it for `volume_usd`.
- `orders.set_refund_address` returns the order read back with `saved_refund_address`: the refund address the API's
  answer to the write echoed (`RefundAddressSetSwapOrder`, `RefundAddressSetBridgeOrder` or
  `RefundAddressSetCoinflipOrder`).

## 1.8.0

The model and methods of `@wagyu-swap/sdk` 1.8.0: auto-delete, and where a delivery window starts.

- `swaps.create(..., auto_delete=True)` deletes the order about 10 minutes after it is finished, as `orders.delete`
  would: it leaves its session's order list and every read of it is refused. The API's default is False.
- `order.auto_delete`: whether a swap was created with `auto_delete`, stated on a read with the owner session; None on
  a read with `recipient`, on an archived order, on bridge and coinflip orders, and when the read does not state it. A
  created order states what the create asked for (False when not asked).
- `OrderDelivery.start_seconds`: where the order's delivery window starts. The windows a route offers do not overlap:
  each pays between the next-shorter one and itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30
  min. None on a created order (the create response does not echo it) and when a read does not state it or states one
  that is not an integer from 0 to below the window's end.
- `orders.delete` is documented as the API now states it: it deletes a finished order, and its customer can no longer
  list, read or act on it.

## 1.7.1

The model and methods of `@wagyu-swap/sdk` 1.7.1. Documentation only: each split rule is stated once, on the field that
holds it (`SwapPayoutOption.to_tokens`, `SwapPayoutDelivery.split_windows_seconds`, `WagyuApiError.max_payees`), and the
README links the server-side rules on docs.wagyu.xyz instead of restating them. No change to the package's API.

## 1.7.0

The model and methods of `@wagyu-swap/sdk` 1.7.0: `is_native_token(chain_id, token)`, whether a token id names the
chain's own coin.

- On an EVM chain the API accepts three ids for its coin (`native`, `0x0000…0000` and `0xEeee…EEeE`, in any case), and
  `swaps.assets()` may list either address. On another chain it accepts `native` or the coin's id (`XMR`, `bitcoin`…;
  a word in any case). A chain whose coin the SDK does not know (Hyperliquid, Arc) answers False.
- Comparing a token with `CHAINS.<chain>.native_token` alone missed `0xEeee…EEeE`, so the documented check for whether
  a split may pay a token (`to_tokens.native`) answered from `standard_erc20` instead for that id. The README example
  and the `SwapPayoutOption.to_tokens` example now use `is_native_token`.
- The failure table names `too_many_payees` and `split_token_unsupported`, and `swaps.terms` and `swaps.quote` say what
  they state about splits.

## 1.6.0

The model and methods of `@wagyu-swap/sdk` 1.6.0: split payouts toward a token, and the delay that comes with them.

- XMR to a token can split its output between several addresses on the pairs and tokens the terms list (any other
  route still pays one address). `SwapPayoutOption.to_tokens` (`SwapPayoutTokens` with `native`, `standard_erc20`,
  `listed`) names the output tokens a split on a pair may pay: the chain's own coin, any plain ERC-20, and the `listed`
  contract addresses (lower-case). None: any token splits. Stated but unreadable, a field reads as splitting nothing.
- `SwapPayoutOption.delivery` is now a `SwapPayoutDelivery`: `windows_seconds` (one address; may be empty) and
  `split_windows_seconds`, the windows a create may choose only when it splits between two addresses or more (None
  when not stated: a split chooses from `windows_seconds`). Toward a token a delay exists only with a split, so
  `windows_seconds` is empty there and a quote answers `delivery` only with two `payee_shares_bps` or more in a token
  that splits. `delivery` is None when neither one address nor a split may choose a window.
- A new refusal: `invalid_request` with `reason == "split_token_unsupported"` (`param` `"toToken"`, `max_payees` 1)
  when the route does not split the output token. Pay it to one address, or choose a token the route splits.
- The wire models follow contract 2.17.0.

## 1.5.0

The model and methods of `@wagyu-swap/sdk` 1.5.0: the request id and the field at fault on errors.

- `WagyuError.request_id`: the API's id for the request (its `X-Request-Id` header, such as `req_…`) on every error
  that had a response: `WagyuApiError`, `WagyuResponseValidationError`, and `WagyuReadBackError` (the read's). None
  when no response arrived or it named none (an edge-cached read has none). Quote it to support to find that exact
  request; it is not a secret. `str(error)` of a `WagyuApiError` now includes it.
- `WagyuApiError.param`: the request field at fault, as a dotted path in the API's request (`payeeSharesBps[1]`), or
  None. An open set, read as a hint, never against a list.
- Both survive a pickle round trip. The wire models come from the API's complete documents (contract 2.16.0).

## 1.4.0

The model and methods of `@wagyu-swap/sdk` 1.4.0: one quote for a split payout.

- `WagyuApiError.max_payees`: with `reason == "too_many_payees"`, how many addresses the route pays now. A quote or
  create naming more addresses than that is refused `invalid_request` with that reason, so a split needs one quote with
  its shares (`payee_shares_bps`), not a quote without shares first. It survives a pickle round trip.
- `SwapTerms.payout_options`: each pair (`from_chain_id`, `to_chain_id`) whose payout may be split or delayed now, with
  `payees.max_count` and `delivery`, for a form before any amount is quoted; None when the API does not state it. The
  models `SwapPayoutOption` and `SwapPayoutPayees` in `wagyu_sdk.types`.
- Fixed: the docs said `below_minimum` applies to a quote with shares. Under the split's minimum that quote is refused
  instead (`amount_below_minimum`, `min_amount_usd`); the README and `equal_shares` now show it.

## 1.3.0

The model and methods of `@wagyu-swap/sdk` 1.3.0: split payouts and the payout delay.

- `swaps.create(..., payees=[PayeeShare(address=..., share_bps=...)])` instead of `recipient=` splits a swap's output
  between several addresses; `delivery_window_seconds=` pays at a random time within a window. Pass exactly one of
  `recipient` and `payees`: both or neither raises TypeError before any request (the overloads tell mypy too).
- `swaps.quote(..., payee_shares_bps=[...])`; a quote states `payees` (`max_count`, `expected`) and `delivery`
  (`windows_seconds`, or None when the route offers no delay). With shares asked, `minimum_usd` and `below_minimum` are
  the split's.
- An order states `payees` (each with `share_bps`, `received` and its `payout` transaction; one at 10,000 for an order
  that pays one address), `delivery` (`window_seconds`, `send_by`) and `payout_address_position`; an `OrderSummary`
  states `payees` and `payout_address_position`. `transactions` lists each payout once.
- A payee's own read (`orders.get(order_id, recipient=...)` with one of a split order's addresses) shows its own
  payment only, with `share_bps` None and no deposit; `orders.deposit` raises WagyuError on it instead of polling.
- `orders.set_payout_address(order, address, position=...)` replaces one address of a split order.
- `watch` and `wait` also yield when a payee is paid, a new address is asked for another, or the delivery time changes.
- `equal_shares(count)`; the models `Payee`, `PayeeShare`, `OrderDelivery`, `QuotePayees` and `QuoteDelivery` in
  `wagyu_sdk.types`.

An order that pays one address as soon as it can reads exactly as in 1.2. Code that builds an `Order`,
`OrderSummary` or `Quote` itself (a test double) must add the new fields.

## 1.2.2

The documentation of `refund_address` says which sources take it. `swaps.create`: only a source with no on-chain sender
to refund, today Monero; leave it out for every other source, whose refund goes back to the wallet that paid (the API
refuses the field there with a WagyuApiError, code `invalid_request`). `bridges.create`: deposits only.

## 1.2.1

`orders.watch` and `orders.wait` also yield when a deposit's confirmation count changes or a transaction appears.

## 1.2.0

The model and methods of `@wagyu-swap/sdk` 1.2.0, except realtime watches: `orders.watch`, `wait` and `deposit` poll
every 30 seconds, as before. Address validation and realtime are in the TypeScript SDK only.

- Public data: `wagyu.points.leaderboard(limit=)`, `wagyu.swaps.recent()`, `wagyu.bridges.recent()`,
  `wagyu.swaps.route_stats()`, `wagyu.stats.daily(days=)` (new `Stats` and `AsyncStats`), `wagyu.orders.review(order)`
  and `wagyu.orders.set_review(order, speed=, rate=, experience=, comment=)`. Dollar volumes are decimal strings rounded
  to the cent, as in `PointsBalance`. A `RecentOrder`'s `key` is a row key, not an order id: it opens no order. A
  `RouteStat`'s `from_` and `to` are `(chain_id, token)`, which `swaps.quote` takes as they are. All are reads, retried
  like any read; `set_review` is retried too, and succeeds when the order already has the same review (a resend whose
  first attempt was saved), while a different one fails with `conflict`.
- `WagyuError.operation` names the operation that failed (None for a failure the SDK finds itself), and
  `outcome_unknown` is True when a call that is never resent (an order creation, `continue_with_deposit`, `delete`, a
  raw write the SDK does not know to be safe) got no definitive answer: no response, a timeout, any HTTP 5xx, or an
  error response that is not the API's envelope. Do not send it again: look for the order with
  `orders.list(session_id=...)` or `orders.get` first. A call that is interrupted after it was sent (asyncio
  cancellation included) has an unknown outcome too.
- `WagyuApiError.reason` (a finer reason within `code`, such as `session_retired`) and `rate_limit_resource` (the limit
  a rate limit names, such as `open_orders`). Both are open sets: always handle a value you do not know.
- `WagyuResponseValidationError.created_order_id` and `created_session_id`: when the response of an order creation
  cannot be read, the order exists, and these name it when the response states both.
- `WagyuTokenError` (`reason` `not_found` or `ambiguous`, `chain_id`, `query`, `direction`, `candidates`) replaces the
  plain `WagyuError` a token lookup raised, and `WagyuDepositAddressError` (`reason` `order_ended` or `max_wait`,
  `order`) the one `orders.deposit` raised. Both subclass `WagyuError`, and their messages are unchanged; `type(error)`
  and `type(error).__name__` are now those of the subclass.
- `RequestOptions` takes `headers` and `integrator_key`: extra headers and the integrator key (None sends none) for the
  request of the operation the method is named for. They never reach the token lookups of `swaps.quote` and
  `swaps.create`, nor the read-back after an owner write, and are never logged. A header the SDK sets itself
  (`accept`, `content-type`, `content-length`, `host`, `cookie`, `authorization`, `x-session-id`, `x-integrator-key`,
  `x-api-key`) raises TypeError, as does a name or value httpx cannot send.
- `OrderSummary` has `stage`, `next_action`, `notice` and `deposit_observed`. When the list states a row's customer
  state, its status, `stage`, `next_action` and `notice` come from it, as in an order read; it can lag `orders.get` by
  about two minutes, so act only on `orders.get`. Otherwise the status comes from the list's status as in 1.0, and
  `stage`, `next_action` and `notice` are None. `deposit_observed` is None only when the list does not state it, and
  can turn False again if the chain takes an unconfirmed deposit back.
- Every error keeps its new fields through a pickle round-trip. Code that builds `OrderSummary` itself, in a test
  double for example, must pass the new fields.

## 1.0.0

First release: a Python client for the Wagyu API with the same model and methods as the TypeScript SDK, in snake_case.
Address validation is in the TypeScript SDK only. Install it from the repository:
`pip install "git+https://github.com/wagyu-swap/sdk#subdirectory=python"`.

- `Wagyu` (sync) and `AsyncWagyu` (async), with the same methods. The resource classes (`Swaps`, `Bridges`, `Orders`,
  `Points`, `Raw` and their `Async` versions) and the request types `AssetInput` and `OrderRef` are exported.
- Readable requests: `wagyu.swaps.quote("BTC", "XMR", amount="0.01")`. An asset is a coin symbol, `(chain, token)`
  with a symbol or an address (looked up through the API; a token found by address is cached), or any asset the SDK
  returned. An amount is a `str` or
  `Decimal` in ASCII digits, never an `int` or `float`; `parse_units` follows the same rule, and decimals are an integer
  from 0 to 255.
- Methods that act on an order take the order itself: `wagyu.orders.wait(order)`, or an id with `session_id=...` /
  `recipient=...`.
- One `Order` for every product (`SwapOrder`, `BridgeOrder`, `CoinflipOrder`), with six statuses, `final`, `stage`,
  `next_action` (`unknown` for an action this version doesn't know yet), `notice` (`unknown` for a notice this version
  doesn't know), `failure_reason` (why a failed order failed), `deposit` (with what has `arrived`), `recipient`,
  `refund_recovery`, `transactions`, `fees`, `fee_total_usd` and `rewards`; `order.swap.to` is revised to what actually
  arrived, and `order.swap.quoted_to` keeps the original quote. `orders.get` reads any order by its id.
- The status comes from the state the API shows the customer, never from anything else: a state this version doesn't
  know reads as `processing`, not final, so `max_wait` bounds a watch of it. A descriptive value this version doesn't
  know (a route leg's status, a twap's status or side, a fill's side, a site notice's level) reads as None; a bridge order with a
  direction it doesn't know fails the read with `WagyuResponseValidationError`; a list leaves out an order of a product
  it doesn't know.
- Exact money: `Asset` and `Amount` (`atomic`, `formatted`, `usd`, all strings), rates in basis points. Amounts the SDK
  can't describe exactly, such as an amount in an unknown asset or with decimals outside 0–255, are None rather than
  guessed.
- Immutable, hashable models: every sequence is a tuple.
- Lists (`swaps.tokens`, `orders.list`, `orders.fills`) yield every item in a loop, or return one page: `.page()` on
  `Wagyu`, `await` on `AsyncWagyu`. A listed order has `transactions` and `expires_at`.
- `wagyu.swaps` (`quote`, `create`, `assets`, `tokens`, `terms`), `wagyu.bridges` (`quote`, `create`, `assets`),
  `wagyu.orders` (`get`, `watch`, `wait`, `deposit`, `list`, `fills`, `set_refund_address`, `set_payout_address`,
  `continue_with_deposit`, `delete`), `wagyu.points.get(address)` (a `PointsBalance`: points as exact decimal strings,
  `order_count`, dollar volumes rounded to the cent), `wagyu.notice()` and `wagyu.raw.request(operation_id)`, typed by
  `OperationId`.
- `watch`, `wait` and `deposit` poll every 30 seconds, keep going through transient failures, and stop at `max_wait`.
  `deposit` refuses an order that ended. A watch yields each change the customer can see, including what arrived, the
  expected payout, the refund, the failure reason and the rewards' status.
- `set_refund_address`, `set_payout_address` and `continue_with_deposit` write, then read the order back (retried like
  any read). If only that read fails, they raise a `WagyuReadBackError` that says the change was saved, so a retry
  loop on connection or API errors does not resend it. A write that gets no answer at all may still have been applied:
  check the order with `orders.get` before sending it again.
- A field added with refunds, rewards and points that the API sends in a form this version can't read reads as None
  on its own; it never fails the order read.
- The default host is the OpenAPI spec's `servers` entry: `https://api.wagyu.xyz` (`DEFAULT_BASE_URL`; set `base_url`
  or `WAGYU_BASE_URL` to change it).
- Retries for reads, quotes and address updates (never for an order creation, a bet, `continue_with_deposit` or
  `delete`), `Retry-After` in seconds or as an HTTP date, httpx's per-phase `timeout` (an injected `http_client` keeps
  its own unless `timeout=` is passed), and typed errors with the API's codes, `short_message` and `docs_url`
  (`str(error)` includes both, for logs). Every httpx failure is a `WagyuConnectionError` (or `WagyuTimeoutError`) with
  no URL in its message; on a create, it says the order may have been created. Errors survive pickling.
- Per-client logging (`log_level=` or `WAGYU_LOG`) that never logs keys, sessions, addresses or URLs, exact
  `parse_units` / `format_units`, and the `CHAINS` table.

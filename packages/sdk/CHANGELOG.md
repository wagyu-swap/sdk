# @wagyu-swap/sdk

## 1.9.0

### Minor Changes

- What the API already returns, read into the model instead of dropped. Every change adds a field or a method: no
  existing field changes type or meaning.

  Migrating: six model types gain a required field, each nullable: `SwapOrder.swap.toAsset` (and so `CreatedOrder`),
  `OrderSummary.toAsset`, `Quote.feeParts`, `PointsBalance.formulaLabel`, `LeaderboardEntry.totalVolume` and
  `RecentOrder.status`. Code that only reads what the SDK returns needs no change. Code that builds these objects
  itself (hand-written models, test mocks, typed fixtures stored from 1.8.0) no longer type-checks until it adds them:
  `null` is a valid value for each.

  - `SwapOrder.swap.toAsset` and `OrderSummary.toAsset` (`AssetRef { chainId, token, symbol, decimals }`): the asset the
    order pays out, named even when it states no expected output yet (`swap.to` and `to` are then `null`, never a zero
    amount). `symbol` and `decimals` are `null` when the response does not state them (decimals that are not an
    integer within the contract's 0 to 36 included). Check it before paying a created swap. An `AssetRef` is an
    `AssetInput`: pass it to `swaps.quote`.
  - The output decimals are read once, for `toAsset` and the output amounts alike: an order or a listed order whose
    output decimals are not an integer from 0 to 36 reads `swap.to`, `swap.quotedTo` and `to` as `null`, never an amount
    formatted with them (1.8.0 formatted 37 to 255, and failed the read past 255). So do the amounts received in that
    asset, when the order states no `deliveredToken`: `swap.received`, the payout transaction's `amount` and each
    payee's `received`. A created swap that states an expected output with such decimals fails with
    `WagyuResponseValidationError`.
  - `swaps.create` and `bridges.create` read the response's `product`: a response that is not a swap, or not a
    bridge order (`product` missing included), fails with `WagyuResponseValidationError` (its `createdOrder` names the
    order), instead of being typed as one with a deposit address.
  - `wagyu.nodes.list()`: the Monero nodes the API recommends for a self-custody wallet (`GET /v2/nodes`), in order of
    priority. `listNodes` is no longer raw-only.
  - `bridges.terms()` (`BridgeTerms`): the deposit and withdrawal fee rates in basis points, the flat withdrawal fee and
    the minimum of each asset key the API states (`withdrawalFlatFees`, `minimums`, as decimal strings, typed
    `Partial`: a key the API does not state is absent), and each asset row whose key this SDK version knows, in the
    API's order, closed ones included (`deposit.enabled`, `withdrawal.enabled`). `bridges.assets()` still lists the
    open ones only. A response whose `assets` is not a list fails with `WagyuResponseValidationError`.
  - Bridge asset keys match in any case (`XMR` is `xmr`) wherever the API states one: terms, quotes and orders. A bridge
    order states a key this version knows in lower case (`bridge.asset` is `xmr` when the API answers `XMR`), so it
    indexes `terms.minimums` and `terms.withdrawalFlatFees`; a key it does not know stays as the API sent it. A listed
    order whose key is not a string reads as an unknown asset, as in 1.8.0. An order read or a created order whose key
    is not a string now fails with `WagyuResponseValidationError`, as in the Python SDK: 1.8.0 returned it in
    `bridge.asset`, typed as a string.
  - `Quote.feeParts` (`{ flat, percent }`): a bridge quote's flat fee and its fee at the percentage rate, as the API
    states them, in the asset sent. `null` on a swap quote.
  - `PointsBalance.formulaLabel`: the points formula's label.
  - Effect: `WagyuApiError.shortMessage`, the API's message for end users, as on the Promise client's error (the same
    value as its `message`).
  - `RecentOrder.status`: the row's status (`completed`; `null` for a status this version does not know).
  - `LeaderboardEntry.totalVolume`: the row's `totalVolume`, as a decimal string not rounded to the cent (read as a
    JavaScript number, so past 2^53 it may lose precision). The API does not document its unit: do not take it
    for `volumeUsd`.
  - `orders.setRefundAddress` returns the order read back with `savedRefundAddress`: the refund address the API's answer
    to the write echoed (`RefundAddressSetOrder`).

## 1.8.0

### Minor Changes

- Auto-delete, and where a delivery window starts.
  
  - `swaps.create({ ..., autoDelete: true })` deletes the order about 10 minutes after it is finished, as
    `orders.delete` would: it leaves its session's order list and every read of it is refused. The API's default is
    `false`.
  - `Order.autoDelete`: whether a swap was created with `autoDelete`, stated on a read with the owner session; `null` on
    a read with `recipient`, on an archived order, on bridge and coinflip orders, and when the read does not state it. A
    created order states what the create asked for (`false` when not asked).
  - `OrderDelivery.startSeconds`: where the order's delivery window starts. The windows a route offers do not overlap:
    each pays between the next-shorter one and itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30
    min. `null` on a created order (the create response does not echo it) and when a read does not state it or states
    one that is not an integer from 0 to below the window's end.
  - `orders.delete` is documented as the API now states it: it deletes a finished order, and its customer can no longer
    list, read or act on it.
  - `openapi.json` and `asyncapi.json` follow contract 2.17.0 (fields added without a version change).

## 1.7.1

### Patch Changes

- Documentation: each split rule is stated once, on the field that holds it (`SwapPayoutOption.toTokens`,
  `SwapPayoutDelivery.splitWindowsSeconds`, `WagyuApiError.maxPayees`), and the other docs point to it; the README links
  the server-side rules on docs.wagyu.xyz instead of restating them, and no longer types the API's query bounds. No change
  to the API of the package.

## 1.7.0

### Minor Changes

- `isNativeToken(chainId, token)`: whether a token id names the chain's own coin.
  
  - On an EVM chain the API accepts three ids for its coin (`native`, `0x0000…0000` and `0xEeee…EEeE`, in any case), and
    `swaps.assets()` may list either address. On another chain it accepts `native` or the coin's id (`XMR`, `bitcoin`…;
    a word in any case). A chain whose coin the SDK does not know (Hyperliquid, Arc) answers `false`.
  - Comparing a token with `CHAINS.<chain>.nativeToken` alone missed `0xEeee…EEeE`, so the documented check for whether a
    split may pay a token (`toTokens.native`) answered from `standardErc20` instead for that id. The README example and
    the `SwapPayoutOption.toTokens` example now use `isNativeToken`.
  - The failure table names `too_many_payees` and `split_token_unsupported`, and `swaps.terms` and `swaps.quote` say what
    they state about splits.

## 1.6.0

### Minor Changes

- Split payouts toward a token, and the delay that comes with them.
  
  - XMR to a token can split its output between several addresses on the pairs and tokens the terms list (any other
    route still pays one address). `SwapPayoutOption.toTokens` (`SwapPayoutTokens { native, standardErc20, listed }`)
    names the output tokens a split on a pair may pay: the chain's own coin, any plain ERC-20, and the `listed` contract
    addresses (lower-case). `null`: any token splits. Stated but unreadable, a field reads as splitting nothing.
  - `SwapPayoutOption.delivery` is now a `SwapPayoutDelivery`: `windowsSeconds` (one address; may be empty) and
    `splitWindowsSeconds`, the windows a create may choose only when it splits between two addresses or more (`null`
    when not stated: a split chooses from `windowsSeconds`). Toward a token a delay exists only with a split, so
    `windowsSeconds` is empty there and a quote answers `delivery` only with two `payeeSharesBps` or more in a token
    that splits. `delivery` is `null` when neither one address nor a split may choose a window.
  - A new refusal: `invalid_request` with `reason: 'split_token_unsupported'` (`param: 'toToken'`, `maxPayees: 1`) when
    the route does not split the output token. Pay it to one address, or choose a token the route splits.
  - `openapi.json` and `asyncapi.json` follow contract 2.17.0.

  Code that builds a `SwapPayoutOption` itself (a test double) must add `toTokens` and `delivery.splitWindowsSeconds`
  (`null` for either when the pair does not state it).

## 1.5.0

### Minor Changes

- The request id and the field at fault on errors.
  
  - `WagyuError.requestId`: the API's id for the request (its `X-Request-Id` header, such as `req_…`) on every error that
    had a response: `WagyuApiError`, `WagyuResponseValidationError`, and `WagyuReadBackError` (the read's). `null` when no
    response arrived or it named none (an edge-cached read has none). Quote it to support to find that exact request; it
    is not a secret. A `WagyuApiError`'s `message` now includes it. In a browser it is readable only where the API exposes
    the header to the page's origin.
  - `WagyuApiError.param`: the request field at fault, as a dotted path in the API's request (`payeeSharesBps[1]`), or
    `null`. An open set, read as a hint, never against a list.
  - The Effect entry point's tagged errors carry `requestId`, and `WagyuApiError` also `param`.
  - `openapi.json` and `asyncapi.json` now come from the API's complete documents (`/v2/site/openapi.json` and
    `/v2/site/asyncapi.json`, contract 2.16.0), which hold the site reads the SDK also models.

## 1.4.0

### Minor Changes

- One quote for a split payout.
  
  - `WagyuApiError.maxPayees` (and the Effect error's): with `reason === 'too_many_payees'`, how many addresses the route
    pays now. A quote or create naming more addresses than that is refused `invalid_request` with that reason, so a split
    needs one quote with its shares (`payeeSharesBps`), not a quote without shares first.
  - `SwapTerms.payoutOptions`: each pair (`fromChainId`, `toChainId`) whose payout may be split or delayed now, with
    `payees.maxCount` and `delivery`, for a form before any amount is quoted; `null` when the API does not state it.
    New type `SwapPayoutOption`.
  - Fixed: the docs said `belowMinimum` applies to a quote with shares. Under the split's minimum that quote is refused
    instead (`amount_below_minimum`, `minAmountUsd`); the README, `equalShares` and the agent skill now show it.

## 1.3.0

### Minor Changes

- Split payouts and the payout delay.
  
  - `swaps.create` takes `payees: [{ address, shareBps }]` instead of `recipient` (`SplitSwapCreateRequest`) to split a
    swap's output between several addresses, and `deliveryWindowSeconds` to pay at a random time within a window. Give
    exactly one of `recipient` and `payees`: both or neither throws a `TypeError` before any request.
  - `swaps.quote` takes `payeeSharesBps`; a quote states `payees` (`maxCount`: how many addresses the route may pay, 1
    where it pays one; `expected`: `to` split by the shares asked) and `delivery` (`windowsSeconds`, or `null` when the
    route offers no delay). With shares asked, `minimumUsd` and `belowMinimum` are the split's.
  - An order states `payees`: every address it pays, in order, each with `shareBps`, `received` and its `payout`
    transaction. An order that pays one address lists it at `shareBps` 10,000, so code reads one shape. `delivery` is
    `{ windowSeconds, sendBy }` for a delayed order; `payoutAddressPosition` names the payee whose new address is asked.
    Lists (`OrderSummary`) state `payees` and `payoutAddressPosition` too. `transactions` lists each payout once.
  - A payee's own read (`orders.get({ id, recipient })` with one of a split order's addresses) shows its own payment
    only: one payee with `shareBps: null`, its own amounts and transaction, no deposit address and no amounts asked or
    sent. `orders.deposit` throws a `WagyuError` on it instead of polling.
  - `orders.setPayoutAddress(order, address, { position })` replaces one address of a split order; a stale position is
    refused.
  - `watch` and `wait` also yield when a payee is paid, a new address is asked for another, or the delivery time changes.
  - New helpers: `equalShares(count)` and `moneroAddressKind(address)` (`'standard' | 'subaddress' | 'integrated'`).
  
  An order that pays one address as soon as it can reads exactly as in 1.2: every 1.2 field keeps its type and value.
  Code that builds an `Order`, `OrderSummary` or `Quote` itself (a test double) must add the new fields.

## 1.2.2

### Patch Changes

- The documentation of `refundAddress` says which sources take it. `swaps.create`: only a source with no on-chain sender
  to refund, today Monero; leave it out for every other source, whose refund goes back to the wallet that paid (the API
  refuses the field there with an `invalid_request` error). `bridges.create`: deposits only. The `isAddressForChain`
  example checks the refund address an order asks for, on `order.refundRecovery.chainId`.

## 1.2.1

### Patch Changes

- `orders.watch` and `orders.wait` also yield when a deposit's confirmation count changes or a transaction appears, so a
  screen that shows "1 of 2 confirmations" or links the deposit can follow the order with a watch.
- Calls that take a `signal` work in browsers without `AbortSignal.any` (it is used where the runtime has it).

## 1.2.0

### Minor Changes

- Errors say what happened without parsing a message:

  - `WagyuError.operation` names the operation that failed (`null` for a failure the SDK finds itself), and
    `outcomeUnknown` is `true` when a call that is never resent (a create, `continueWithDeposit`, `delete`, a raw write
    the SDK doesn't know to be safe) got no definitive answer: no response, a timeout, any HTTP `5xx`, or an error
    response the SDK can't read. Never resend it: look for the order first with `orders.list({ sessionId })` or
    `orders.get`. Aborting such a call after it was sent leaves its outcome unknown too; it still rejects with the
    signal's reason.
  - `WagyuApiError.reason` (a finer reason within `code`, such as `session_retired`) and `rateLimitResource` (the limit
    a `429` names, such as `open_orders`). Both are open sets: write a default branch.
  - `WagyuResponseValidationError.createdOrder` (`{ id, sessionId }`) when the response of a create can't be read: the
    order exists, track it with `orders.get`.
  - `WagyuTokenError` (`reason` `not_found` or `ambiguous`, `chainId`, `query`, `direction`, `candidates`) replaces the
    plain `WagyuError` of a token lookup, and `WagyuDepositAddressError` (`reason` `order_ended` or `max_wait`, `order`)
    the one `orders.deposit` threw. Both extend `WagyuError` and keep their messages, but `error.name` is now the
    subclass's.
  - The Effect errors carry the same fields: `operation` on all three, `outcomeUnknown` on `WagyuApiError` and
    `WagyuConnectionError`, `reason` and `rateLimitResource` on `WagyuApiError`.

  Code that builds these errors in a test double must pass the new fields.
- `OrderSummary` has `stage`, `nextAction`, `notice` and `depositObserved`. When the list states a row's customer state,
  its `status`, `stage`, `nextAction` and `notice` come from it, as in an order read; otherwise `status` follows the
  list's own status as in 1.1, and `stage`, `nextAction` and `notice` are `null`. `depositObserved` is `null` only when
  the list does not state it. A summary can lag `orders.get` by about two minutes: act only on `orders.get`.
  `depositObserved` can turn `false` again if the chain takes an unconfirmed deposit back. Since the API decides when it
  states the customer state, a row's `status` can change with no SDK upgrade. Code that builds an `OrderSummary` in a
  test double must add the new fields.
- Public data and reviews: `points.leaderboard({ limit })`, `swaps.recent()`, `bridges.recent()`, `swaps.routeStats()`,
  `stats.daily({ days })` (a new `wagyu.stats`), `orders.review(order)` and `orders.setReview(order, review)`, with the
  models `LeaderboardEntry`, `RecentOrder`, `RecentSide`, `RouteStats`, `RouteStat`, `DailyStats`, `StatsPeriod`,
  `OrderReview` and `OrderReviewInput`. Dollar volumes are decimal strings rounded to the cent, as in `PointsBalance`. A
  `RecentOrder`'s `key` is a row key, not an order id: it opens no order. A `RouteStat`'s `from` and `to` go into
  `swaps.quote` as they are. All are retried on outages and rate limits, `setReview` too: it succeeds when the order
  already has the same review (a resend whose first attempt was saved), and a different one fails with `conflict`. The
  coinflip operations and `listNodes` stay raw-only (`wagyu.raw.request`).
- `orders.watch`, `orders.wait` and `orders.deposit` take `realtime: true`: an owned order (the created order, or
  `{ id, sessionId }`) is also followed over the API's WebSocket, so a change arrives as it happens. Polling at `interval`
  continues underneath, so a dropped socket or subscription loses nothing. The watches of one client share one socket,
  opened by the first and closed when the last ends; the session goes only inside the subscribe message, never in a URL.
  A read-only `{ id, recipient }`, or a runtime without a `WebSocket`, polls as before. `new Wagyu({ WebSocket })` passes
  a constructor for runtimes without a global one. Off by default.
- `RequestOptions` takes `headers` and `integratorKey` (`null` sends none). Both go only with the request of the operation
  the method is named for, and with its retries: never with the token lookups of `swaps.quote` and `swaps.create`, nor
  the read-back after an owner write. A header the SDK sets itself (`accept`, `content-type`, `content-length`, `host`,
  `cookie`, `authorization`, `x-session-id`, `x-integrator-key`, `x-api-key`) throws a `TypeError`. Header names and
  values are never logged. In a browser, the API's CORS rules decide which headers and origins it answers: call it
  server-side or from an approved origin.

### Patch Changes

- The package ships the compiled code and its type declarations only, without the TypeScript sources and source maps
  (they stay in the repository). It installs about half the size of 1.1.0.

## 1.1.0

First release: a TypeScript client for the Wagyu API with one model for every product.

- Readable requests: `wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' })`. An asset is a coin symbol,
  `{ chain: 'arbitrum', token: 'USDC' }` (symbol or address, looked up once and cached), or any asset the SDK returned.
  An amount is a decimal string or a `bigint` in atomic units, never a `number`.
- Methods that act on an order take the order itself: `wagyu.orders.wait(order)`, or `{ id, sessionId }` /
  `{ id, recipient }`.
- `Order`, narrowed on `type` (`swap`, `bridge`, `coinflip`), with six statuses (`awaiting_deposit`, `processing`,
  `completed`, `refunded`, `failed`, `expired`), `final`, `stage`, `nextAction`, `notice`, `failureReason`, `deposit`
  (with what has `arrived`), `recipient`, `refundRecovery`, `transactions`, `fees`, `feeTotalUsd` and `rewards`.
  `swap.to` follows what arrived: once a deposit of another amount than asked arrives, it is the API's estimate for that
  amount, and `swap.quotedTo` keeps the original quote. `orders.get` reads any order by its id.
- The status comes from the state the API shows the customer, never from the wire status. An action or a notice this
  version doesn't know reads as `'unknown'`, a state it doesn't know as `processing` (not final, so `maxWait` bounds a
  watch of it), and a descriptive value it doesn't know (a route leg's or twap's status, a fill's side, a site notice's
  level) as `null`. A field the API sends in a form this version can't read reads as `null` on its own; it never fails
  the order read.
- Refunds: `order.refundRecovery` describes a refund the order needs or is making: its `type`, `phase`, chain, amount,
  a `suggestedAddress` the customer can confirm and, once decided, its `destination`. While the phase is
  `address_required`, `nextAction` is `refund_address`: submit an address with `orders.setRefundAddress`.
- Exact money: `Asset` `{ chainId, token, symbol, decimals }` and `Amount` `{ asset, atomic, formatted, usd }`; rates in
  basis points; enums in lower snake_case.
- Lists (`swaps.tokens`, `orders.list`, `orders.fills`) return one page (`{ data, nextCursor }`) when awaited and every
  item when iterated with `for await`. Each `OrderSummary` has its `transactions` and `expiresAt`.
- `wagyu.swaps` (`quote`, `create`, `assets`, `tokens`, `terms`), `wagyu.bridges` (`quote`, `create`, `assets`),
  `wagyu.orders` (`get`, `watch`, `wait`, `deposit`, `list`, `fills`, `setRefundAddress`, `setPayoutAddress`,
  `continueWithDeposit`, `delete`), `wagyu.points.get(address)`, `wagyu.notice()`, and `wagyu.raw.request(operationId)`
  for the API's raw JSON.
- `watch`, `wait` and `deposit` poll every 30 seconds, keep going through transient failures, and stop at `maxWait`.
  `orders.deposit` waits until an order's deposit address is ready and refuses an order that ended.
- Typed errors with the API's codes, `shortMessage` and `docsUrl` (the `message` includes both, for logs);
  `WagyuResponseValidationError` for a response the SDK can't read; `WagyuReadBackError` when an owner write was saved
  but reading the order back failed, so it is not sent again. Retries never resend an order creation or a bet, and a
  connection error on one says the order may have been created.
- `parseUnits` (returns a `bigint`, like viem's) and `formatUnits`; the `CHAINS` table, `chainById`,
  `transactionUrl`; leveled logging (`logLevel`, `logger`, `WAGYU_LOG`) that never logs keys, sessions or addresses.
- The default host is the OpenAPI spec's `servers` entry: `https://api.wagyu.xyz` (`DEFAULT_BASE_URL`; set `baseUrl`
  or `WAGYU_BASE_URL` to change it).
- Address validation with the API's own rules: `isAddressForChain(chain, address)` (a `CHAINS` key, the API's key or a
  chain id) and `isAddress(family, address)` for Monero, Zcash, Bitcoin, EVM, Solana, Tron and Sui, checksums
  included, refusing the burn and private-key-1 addresses the API won't pay; `detectAddressFamily`, `sameAddress`,
  `normalizeAddress` and `addressExposure` (Zcash shielded or transparent) for forms. Its only dependencies are the
  noble and scure libraries.
- `@wagyu-swap/sdk/effect`: the client as an Effect 4.1+ service (`WagyuClient`, `layer`). Methods return an `Effect`
  (a `Stream` of every item for a watch or a list), errors are tagged, and interrupting cancels the request. `effect`
  is an optional peer dependency.

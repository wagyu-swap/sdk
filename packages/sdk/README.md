# @wagyu-swap/sdk

The TypeScript SDK for the [Wagyu API](https://docs.wagyu.xyz): swap Bitcoin, Ethereum, Solana, Tron, USDT, USDC and
other tokens to and from **Monero (XMR)**, across chains, and use the native bridge between a coin and its wrapped
token on Hyperliquid. No account, no API key.

- **Readable requests.** `{ from: 'BTC', to: 'XMR', amount: '0.01' }`; every amount in a response includes a
  `formatted` value.
- **One order model.** Every product returns the same `Order` (`status`, `stage`, `nextAction`, `deposit`,
  `transactions`, `fees`), narrowed on `type` (`swap`, `bridge`, `coinflip`). Pass the order you created back as is:
  `orders.wait(order)`.
- **Exact money.** Every `Amount` is `{ asset, atomic, formatted, usd }`, all strings; rates are in basis points. No
  floats.
- **Safe defaults.** Reads, quotes and address updates are retried on rate limits and outages, honoring
  `Retry-After`. Creating an order or placing a bet is sent once: the API has no idempotency key.
- **Address validation built in.** `isAddressForChain('monero', input)` runs the API's own checks, checksums included,
  so a mistyped address fails in your form instead of as a `400`.
- **Runs anywhere.** Node 22.12+, Bun, Deno, Cloudflare Workers, Vercel and other edge runtimes: it uses `fetch` and
  `AbortSignal`, nothing specific to one runtime.
  Its only dependencies are the audited [noble](https://paulmillr.com/noble/) and scure libraries, for address
  checksums.

```sh
npm install @wagyu-swap/sdk     # or: pnpm add / yarn add / bun add
```

## Swap Bitcoin for Monero

```ts
import { Wagyu } from '@wagyu-swap/sdk';

const wagyu = new Wagyu();

// 1. Quote. Free; nothing moves.
const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
if (quote.belowMinimum) throw new Error(`the minimum is $${quote.minimumUsd}`);
console.log(`0.01 BTC → ${quote.to?.formatted} XMR, fee ${quote.feeBps} bps`);

// 2. Create the order. The response says where to send the deposit.
const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' });
console.log(`Send ${order.deposit.amount?.formatted} BTC to ${order.deposit.address}`);

// 3. Wait until it is final, for at most an hour (an order nobody pays never becomes final).
const done = await wagyu.orders.wait(order, {
  maxWait: 3_600_000,
  onUpdate: (each) => console.log(each.status, each.stage ?? ''),
});
if (!done.final) console.log(`still ${done.status} after an hour`);
```

The created order includes its `sessionId`. Keep it private: it is the only credential that can act on the order.
Later, `{ id, sessionId }` works the same way; `{ id, recipient }` gives read-only access.

`wagyu.orders.delete(order)` deletes a finished order: it leaves its session's order list, and its customer can no
longer read or act on it. Pass `autoDelete: true` to `wagyu.swaps.create` to have that done about 10 minutes after
the swap is finished. A read with the owner session states it as
`order.autoDelete` (`null` on a read with `recipient`).

## Assets and amounts

| In a request                                | Means                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| `'BTC'`, `'XMR'`, `'ETH'`, `'SOL'`         | A coin on its home chain (`'ETH'` is Ether on Ethereum).                         |
| `{ chain: 'arbitrum', token: 'USDC' }`      | A token by symbol on a chain. An exact-case match wins; two matches are refused. |
| `{ chain: 'ethereum', token: '0x…' }`       | A token by address.                                                              |
| `{ chain: 'base' }`                         | A chain's native coin.                                                           |
| `quote.from.asset`, a `Token`               | Any asset the SDK returned.                                                      |
| `amount: '0.01'`                            | A decimal string, in the asset's units.                                          |
| `amount: 1_000_000n`                        | A `bigint` in atomic units, as in viem (`parseUnits('0.01', 8)`).                |

A `number` is refused because floating point loses precision. A chain can be a key of `CHAINS` in either spelling
(`'hyperEvm'`, `'hyper_evm'`), the API's key (`'hyp'`, as returned by `swaps.assets()`) or a chain id.

## The order

| Field                        | Description                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                       | `swap`, `bridge` or `coinflip`. The matching block (`order.swap`, `order.bridge`…) has the details.                                                         |
| `status`                     | `awaiting_deposit`, `processing`, `completed`, `refunded`, `failed` or `expired`.                                                                           |
| `final`                      | `true` only for `completed` and `refunded`. `failed` and `expired` can still change (after a recovery or a late deposit).                                   |
| `stage`                      | Progress of a `processing` order: `confirming`, `routing`, `trading`, `sending`, `refunding`, `paused`, or `processing` when unspecified.                   |
| `nextAction`                 | What the customer must do: `refund_address`, `payout_address`, `coinflip_decision` (see below), `unknown` (an action this version doesn't know), or `null`. |
| `notice`                     | `below_expected`, `below_minimum` (with `minimum`), `checking`, `preparing_refund`, or `unknown` (one this version doesn't know).                           |
| `failureReason`              | Why the order failed, as the API states it, when `status` is `failed`; `null` otherwise. Show it as a detail.                                               |
| `deposit`                    | `address`, `addressForms`, `amount` (`null`: any amount), `arrived` (what arrived; swaps only), `expiresAt`, `observed`, `confirmations`.                   |
| `recipient`, `refundAddress` | Who gets paid, and where a refund goes.                                                                                                                     |
| `payees`                     | Every address the order pays, with its `shareBps`, `received` and `payout` (see [Split payouts](#split-payouts-and-a-payout-delay)).                        |
| `payoutAddressPosition`      | With `nextAction: 'payout_address'` on a split order: the position in `payees` of the address to replace, else `null`.                                      |
| `delivery`                   | `{ windowSeconds, startSeconds, sendBy }` for an order created with a payout delay, else `null`.                                                            |
| `autoDelete`                 | Whether a swap was created with `autoDelete`; owner session reads only, else `null`.                                                                        |
| `refundRecovery`             | A refund the order needs or is making: `type`, `phase`, `chainId`, `amount`, `suggestedAddress`, `destination` (see [Refunds](#refunds)).                   |
| `transactions`               | `deposit`, `payout` and `refund` transactions, each with `chainId`, `hash` and `explorerUrl`.                                                               |
| `fees`, `feeTotalUsd`        | Each fee (`wagyu`, `integrator`, `network`, `venue`) as an `Amount` and in US dollars.                                                                      |
| `rewards`                    | The Wagyu points the order earns: `status` (`pending`, `earned`, `not_eligible`) and `points` (`base`, `bonus`, `compensation`, `total`).                   |
| `swap`                       | `from`, `to` (expected, revised to what arrived), `quotedTo` (the original quote), `toAsset` (the asset paid out), `received`, `route`, `execution`.        |

Amounts the order doesn't fully describe are `null` rather than guessed: `order.swap.from` when the order doesn't state
the asset sent, bridge amounts for a bridge asset this SDK version doesn't know, and a refund's amount when its asset's
decimals are unknown. The status comes from the state the API shows the customer, never guessed from anything else: a
state this SDK version doesn't know reads as `processing` and is never `final`, so `maxWait` bounds a watch of it.

`wagyu.orders.get(order)` reads an order of any product. `watch` yields each change and `wait` returns the final order,
polling every 30 seconds (the API's polling rule). `deposit` waits until the deposit address is ready, and refuses an
order that ended. All three keep polling through connection errors and retryable API errors (`429`, `502`, `503`,
`504`, and the codes `rate_limited` and `unavailable`), honoring `Retry-After`, until the order is final or `maxWait`
passes.

### Realtime

`watch`, `wait` and `deposit` take `realtime: true` to also follow the order over the API's WebSocket, so a change
arrives as it happens instead of at the next poll.

```ts
for await (const each of wagyu.orders.watch(order, { realtime: true, signal })) console.log(each.status, each.stage);
```

- Owned orders only: the created order, or `{ id, sessionId }`. The session goes inside the socket's subscribe message,
  never in a URL. A read-only `{ id, recipient }` polls as before.
- Polling at `interval` continues underneath: a frame only makes a change arrive sooner. If the socket drops, or the
  server stops sending for an order, the watch still sees every change at the polling rate.
- The watches of one client share one socket, opened by the first and closed when the last ends. Past 50 orders on
  that socket, the others poll.
- It uses the runtime's global `WebSocket`; pass another as `new Wagyu({ WebSocket })`. Without one, the watch polls.
  An edge function that ends with its request should leave `realtime` off and poll.
- TypeScript only, and off by default in every 1.x release.

### Refunds

When a deposit can't be used (it arrived on the wrong chain, or the order can't complete), `order.refundRecovery` says
how the funds go back. While its `phase` is `address_required`, `nextAction` is `refund_address`: ask the customer for
an address on `refundRecovery.chainId` and submit it.

```ts
const current = await wagyu.orders.get(order);
const recovery = current.refundRecovery;
if (current.nextAction === 'refund_address' && recovery?.phase === 'address_required') {
  // The customer confirms the address: `suggestedAddress` only prefills the field.
  const address = await askCustomer({ chainId: recovery.chainId, prefill: recovery.suggestedAddress });
  if (!isAddressForChain(recovery.chainId, address)) throw new Error('not an address on the refund chain');
  const updated = await wagyu.orders.setRefundAddress(order, address);
  console.log(updated.nextAction, updated.refundRecovery?.phase);
}
```

`suggestedAddress` is only an offer: an address the order already has on that chain (for `table_deposit`, the table's
payout address). Nothing is sent to it until the customer confirms it and you submit it; never submit it silently.
The order `setRefundAddress` returns also has `savedRefundAddress`: the address as the API's answer to the write
echoed it (`null` when the answer does not state it).

`setRefundAddress`, `setPayoutAddress` and `continueWithDeposit` save the change, then read the order back. If only the
read fails, they reject with a `WagyuReadBackError` whose message says the change was saved (its `cause` is the read's
error): don't send it again, read the order later with `orders.get`. That error covers the read-back only. If the write
itself gets no definitive answer (a timeout, a connection error, any `5xx`, an error body that is not the API's), it
may still have been applied: before sending an address or `continueWithDeposit` again, call `orders.get(order)` and
check `nextAction` and `notice`. An abort through `signal` rejects with the signal's reason, as everywhere in the SDK.
`continueWithDeposit` is never resent, so those failures set `outcomeUnknown` on its error, and aborting it after it was
sent leaves its outcome unknown too.

When a deposit of another amount than asked arrives, `deposit.arrived` is what arrived and `swap.to` becomes the API's
estimate for that amount, more or less than the quote; `swap.quotedTo` keeps the original quote. Show `swap.to`. If less
arrived, `notice.type` is `below_expected` and `continueWithDeposit(order)` goes ahead with what arrived: only for
`below_expected`. Bridge and coinflip reads don't state what arrived: their `deposit.arrived` is always `null`.

`swap.toAsset` names the asset the order pays out (`chainId`, `token`, and `symbol` and `decimals` when stated), even
when `swap.to` is `null` because the order states no expected output yet. Check it against what was asked before
paying a created swap. A listed order has the same `toAsset`.

`failureReason` says why a `failed` order failed, as the API states it. Show it as a detail, not as the headline:
`status`, `stage` and `nextAction` say what the customer sees.

`nextAction: 'coinflip_decision'` is not answered with `setRefundAddress` or `setPayoutAddress`, and no SDK method
answers it. Orders created through the SDK never ask for it; for any other order, send the customer to the order's
page on wagyu.xyz.

`nextAction: 'unknown'` is an action this SDK version doesn't know yet: the customer still has to act, so show them the
order on wagyu.xyz or point them to [support](https://t.me/wagyu_support). `notice.type: 'unknown'` is a notice this
version doesn't know: show the order's page or point to support, and don't act on it.

## Split payouts and a payout delay

A swap can split its output between several addresses, each with its share in basis points (the shares sum to 10,000,
each at least 100), and can pay at a random time within a delivery window. Which routes, output tokens and windows allow
either, and the split's minimum, are the API's rules:
[Split and delayed payouts](https://docs.wagyu.xyz/split-and-delayed-payouts). In the SDK:

- Quote with the shares you will create with (`payeeSharesBps`): `quote.payees.maxCount` is how many addresses the
  route pays now, `quote.payees.expected` what each address should receive, and `quote.minimumUsd` the split's minimum.
- A split the API refuses throws a `WagyuApiError`: `amount_below_minimum` with the split's minimum in `minAmountUsd`
  (a split quote under it is refused, not flagged with `belowMinimum`), or `invalid_request` with `reason`
  `too_many_payees` or `split_token_unsupported` and the limit in `maxPayees`. The create refuses them the same way.
- Before any amount is typed, `wagyu.swaps.terms()` lists in `payoutOptions` the pairs that can split or delay their
  payout now. Where the split depends on the output token, `toTokens` names the tokens it may pay (`null`: any). The
  quote is the one an order is held to: when it differs, it wins.

```ts
import { CHAINS, isNativeToken, type Asset, type SwapTerms } from '@wagyu-swap/sdk';

/** Whether a swap from XMR to `to` may split its output between several addresses now. */
function splitsFromMonero(terms: SwapTerms, to: Asset): boolean {
  const option = terms.payoutOptions?.find((o) => o.fromChainId === CHAINS.monero.id && o.toChainId === to.chainId);
  if (!option || option.payees.maxCount < 2) return false;
  const tokens = option.toTokens;
  if (!tokens) return true;
  if (isNativeToken(to.chainId, to.token)) return tokens.native;
  return tokens.standardErc20 || tokens.listed.includes(to.token.toLowerCase());
}
```

The delivery windows a create may choose are the quote's `delivery.windowsSeconds` (`delivery` is `null` when the
route offers none): pass one as `deliveryWindowSeconds`. The windows a route offers do not overlap: each pays between
the next-shorter window and itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30 min. Toward a
token, only a quote with shares offers them, and the terms list them in `delivery.splitWindowsSeconds`. With a split,
each address is paid in its own transaction.

```ts
import { equalShares, isWagyuApiError } from '@wagyu-swap/sdk';

const addresses = ['<Monero address A>', '<Monero address B>', '<Monero subaddress C>'];
const shares = equalShares(addresses.length); // [3334, 3333, 3333]
const quote = await wagyu.swaps
  .quote({ from: 'BTC', to: 'XMR', amount: '0.05', payeeSharesBps: shares })
  .catch((error: unknown) => {
    if (isWagyuApiError(error, 'amount_below_minimum')) throw new Error(`this split needs $${error.minAmountUsd}`);
    if (isWagyuApiError(error, 'invalid_request') && error.reason === 'too_many_payees') {
      throw new Error(`this route pays at most ${error.maxPayees} addresses`);
    }
    throw error;
  });

const order = await wagyu.swaps.create({
  from: 'BTC',
  to: 'XMR',
  amount: '0.05',
  payees: addresses.map((address, index) => ({ address, shareBps: shares[index] ?? 0 })),
  deliveryWindowSeconds: quote.delivery?.windowsSeconds[0], // the shortest window, when the route offers one
});
for (const payee of order.payees) console.log(payee.address, payee.shareBps, payee.received?.formatted ?? 'pending');
```

- `order.payees` lists every address an order pays, in order: one at `shareBps` 10,000 for an order that pays one
  address, several for a split. Each has `received` and `payout` (its transaction) once it is paid. `order.recipient`
  stays the first one, and `order.transactions` lists each payout transaction once.
- `order.delivery` is `{ windowSeconds, startSeconds, sendBy }` for an order created with a window: the payout is sent
  between `startSeconds` and `windowSeconds` after the swap has run (`startSeconds` is `null` on the created order, and
  when a read does not state it), and `sendBy` is when it will have been sent by, while it waits for its time.
- Each address can follow its own payment, read-only: `wagyu.orders.get({ id, recipient: itsAddress })` returns that
  payee alone (`shareBps: null`), its own `swap.to` and `swap.received`, and its own transaction, never the deposit,
  the amounts asked and sent, or the other payees. `orders.deposit` throws on that read and `orders.fills` answers
  `not_found`.
- When one address can't be paid, `nextAction` is `payout_address` and `payoutAddressPosition` names it in `payees`:
  `wagyu.orders.setPayoutAddress(order, newAddress, { position: current.payoutAddressPosition })`. The API refuses a
  stale position (`conflict`), an address another payee has, and an integrated address.
- Addresses: distinct, on the output chain. On Monero, standard addresses or subaddresses: `moneroAddressKind(address)`
  tells an `integrated` address apart, which can only be paid alone, so it is refused in a split.

## The client

```ts
const wagyu = new Wagyu({
  integratorKey: 'ik_…', // optional: attribution and your integrator fee; defaults to WAGYU_INTEGRATOR_KEY
  baseUrl: 'https://…', // defaults to WAGYU_BASE_URL, then https://api.wagyu.xyz
  timeout: 30_000, // per attempt, in ms
  maxRetries: 2, // reads, quotes and address updates; never a create, a bet, continueWithDeposit or delete
  logLevel: 'debug', // or WAGYU_LOG=debug; logs show routes, never keys, sessions or addresses
});
const quick = wagyu.withOptions({ timeout: 5_000 }); // a copy with one setting changed
```

| Resource         | Methods                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wagyu.swaps`    | `quote`, `create`, `assets`, `tokens`, `terms`, `recent`, `routeStats`                                                                                   |
| `wagyu.bridges`  | `quote`, `create`, `assets`, `terms`, `recent`                                                                                                           |
| `wagyu.orders`   | `get`, `watch`, `wait`, `deposit`, `list`, `fills`, `setRefundAddress`, `setPayoutAddress`, `continueWithDeposit`, `delete`, `review`, `setReview`       |
| `wagyu.points`   | `get(address)`: an address's points balance (`total`, `rank`, volume); `leaderboard`.                                                                    |
| `wagyu.stats`    | `daily`: order counts and volume per day.                                                                                                                |
| `wagyu.nodes`    | `list`: Monero nodes for a self-custody wallet, in order of priority (an array, not paginated).                                                          |
| `wagyu.notice()` | The site-wide notice (`info`, `warning`, `outage`), or `null`.                                                                                           |
| `wagyu.raw`      | `request(operationId, …)`: the API's raw JSON (`unknown`), for the operations the model doesn't cover (see [Raw-only operations](#raw-only-operations)). |

Every method takes an optional last argument, `{ signal, timeout, maxRetries, headers, integratorKey }` (see
[Per-call headers](#per-call-headers)). A paginated list (`swaps.tokens`, `orders.list`, `orders.fills`) returns one page when
awaited and every item when iterated:

```ts
const page = await wagyu.swaps.tokens({ q: 'usdt' }); // { data, nextCursor }
for await (const token of wagyu.swaps.tokens({ q: 'usdt' })) console.log(token.chainId, token.symbol);
```

A listed order (`OrderSummary`) has `id`, `type`, `status`, `final`, `stage`, `nextAction`, `notice`, `depositObserved`,
`recipient`, `from`, `to`, `toAsset`, `transactions` and `expiresAt`; `orders.get` has the rest. A summary is a hint:
when the list states a row's customer state, `status`, `stage`, `nextAction` and `notice` come from it and can lag
`orders.get` by about two minutes; otherwise `status` follows the list's own status and the other three are `null`. Act
only on an order read with `orders.get`. `depositObserved` (`null` when the list doesn't state it) can turn `false`
again if the chain takes an unconfirmed deposit back. Its `to` is the quote's output: lists don't state the revision an
order read makes once another amount arrives. A list leaves out an order of a product this SDK version doesn't know.

### Per-call headers

`headers` and `integratorKey` in a call's options go only with the request of the operation the method is named for,
and with its retries. They never reach the token lookups of `swaps.quote` and `swaps.create`, nor the read-back after an
owner write.

```ts
const checkToken = await getCheckToken(); // a header your integration requires: get it before the call
const created = await wagyu.swaps.create(request, { headers: { 'x-example-check': checkToken }, integratorKey: null });
```

- `integratorKey` replaces the client's key for that call; `null` sends none.
- `timeout` covers the request only, so finish anything the header needs before the call.
- A name the SDK sets itself throws a `TypeError`, in any case: `accept`, `content-type`, `content-length`, `host`,
  `cookie`, `authorization`, `x-session-id` (pass the order or a `sessionId`), `x-integrator-key` and `x-api-key` (use
  `integratorKey`).
- Header names and values, keys and sessions never appear in logs, error messages or URLs.
- In a browser, the API's CORS rules decide which headers may be sent, and from which origins: call the API
  server-side or from an approved origin.

## Points

```ts
const balance = await wagyu.points.get(address);
console.log(`${balance.total} points (rank ${balance.rank ?? 'unranked'}) on $${balance.volumeUsd}`);
```

Points are exact decimal strings; dollar volumes are decimal strings rounded to the cent. `orderCount` is how many
orders the address made. `order.rewards` shows what a single order earns.

## Public data and reviews

The numbers wagyu.xyz shows, read without an order or a session:

```ts
const leaders = await wagyu.points.leaderboard({ limit: 10 }); // first place first
const swaps = await wagyu.swaps.recent(); // recently completed swaps
const bridges = await wagyu.bridges.recent(); // recently completed bridge orders
const { routes } = await wagyu.swaps.routeStats(); // median seconds per route over the last `windowDays` days
const stats = await wagyu.stats.daily({ days: 30 }); // per UTC day, plus `last24h` and `total`
const nodes = await wagyu.nodes.list(); // Monero nodes for a self-custody wallet, in order of priority
```

- `limit` and `days` take the bounds and defaults the [API reference](https://docs.wagyu.xyz/api-reference) states.
- `wagyu.nodes.list()` names each node as `host:port` or a full URL. Nothing says a node is up: try them in order.
- A `RecentOrder`'s `key` tells rows apart across polls. It is not an order id: it opens no order. Its sides have a
  `symbol`, and a `chainId` and an `amount` (`atomic`, `formatted`) when the row states them, but no token address, so
  they are not `Amount`s.
- A `RouteStat`'s `from` and `to` are `{ chainId, token }`: pass them to `swaps.quote` as they are. `medianSeconds` is
  `null` for a route with fewer than `minimumSamples` orders.
- Leaderboard points are exact decimal strings and dollar volumes are decimal strings rounded to the cent, as in
  `PointsBalance`.

An order's review takes the order, as every order method does:

```ts
const review = await wagyu.orders.review(order); // `null` when it has none; a read-only ref works too
if (!review) await wagyu.orders.setReview(order, { speed: 5, rate: 4, experience: 5, comment: 'Fast.' });
```

Ratings are integers from 1 (worst) to 5 (best), and `setReview` needs the owner session. All of these are retried on
outages and rate limits; `setReview` too. An order takes one review: when it already has the same one (a resend whose
first attempt was saved), `setReview` succeeds, and a different one fails with `conflict`.

## Bridge inventory for market makers

The native bridge moves inventory between a coin and its wrapped token on Hyperliquid:

```ts
// The fee your Hyperliquid address pays (including a market maker's waiver) when it alone sends all the tokens.
const quote = await wagyu.bridges.quote({ asset: 'xmr', direction: 'withdraw', amount: '10', senderAddress });

const order = await wagyu.bridges.create({
  asset: 'xmr',
  direction: 'withdraw',
  recipient: moneroAddress,
  senderAddress,
});
const { address } = await wagyu.orders.deposit(order, { maxWait: 600_000 }); // waits until the address is ready
// ... send the wrapped tokens to `address` from `senderAddress` ...
const done = await wagyu.orders.wait(order);
```

- A fee waiver applies only when **one** address sends all the wrapped tokens of a withdrawal; tokens from several
  senders pay the standard fee. `senderAddress` on `create` is a hint: the fee follows the sender verified on-chain.
- `direction: 'deposit'` goes the other way: send the coin to `order.deposit.address` and the wrapped token arrives at
  `recipient`.
- `wagyu.bridges.assets()` lists each coin this SDK version knows that is open in one direction at least, its wrapped
  token, and the fees (`feeBps`) and minimums in each direction. `wagyu.bridges.terms()` lists the closed ones too
  (`deposit.enabled`, `withdrawal.enabled`), with the fee rates (`depositFeeBps`, `withdrawalFeeBps`) and the flat
  withdrawal fee and minimum of each asset key the API states (`withdrawalFlatFees`, `minimums`): a key it doesn't
  state is absent, so check before use. Its `assets` are the API's rows, in its order: a key listed twice appears
  twice, so check every row of a key, not the first.
- `asset` is a bridge asset key such as `'xmr'`, in any case; `wagyu.bridges.assets()` lists the ones the bridge offers.
  An unknown key throws a `TypeError`: the SDK never guesses an asset's decimals.
- A bridge quote's `feeParts` states its flat fee and its fee at the percentage rate apart (`flat`, `percent`).
- `orders.deposit` throws a `WagyuDepositAddressError` with `reason` `order_ended` if the order ends first (never send
  to it), or `max_wait` if `maxWait` passes before the address is ready.

## Errors

```ts
import { isWagyuApiError } from '@wagyu-swap/sdk';

try {
  await wagyu.swaps.quote(request);
} catch (error) {
  if (isWagyuApiError(error, 'amount_below_minimum')) showMinimum(error.minAmountUsd);
  else if (isWagyuApiError(error, 'no_route')) showNoRoute();
  else if (isWagyuApiError(error, 'paused')) showPaused(error.shortMessage); // switched off: don't retry in a loop
  else throw error;
}
```

| Class                          | When                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WagyuApiError`                | The API returned an error: `code`, `reason` (a finer reason within `code`, or `null`), `param` (the request field at fault, such as `payeeSharesBps[1]`, or `null`), `shortMessage` (for display), `status`, `retryAfter`, `rateLimitResource`, `minAmountUsd`, `docsUrl`. Its `message` adds the code, the request id and the docs link, for logs. |
| `WagyuTimeoutError`            | No response within `timeout`.                                                                                                                                                                                                                                                                                                                       |
| `WagyuConnectionError`         | The network failed before a response arrived.                                                                                                                                                                                                                                                                                                       |
| `WagyuResponseValidationError` | A successful response this SDK version can't read into its model. The raw `body` is attached; for an order creation, `createdOrder` holds the order's `id` and `sessionId` when the response states them.                                                                                                                                           |
| `WagyuReadBackError`           | An owner write was saved, but reading the order back failed (see [Refunds](#refunds)). `cause` is the read's error. Don't resend the write.                                                                                                                                                                                                         |
| `WagyuTokenError`              | A token named by symbol or address matched none on its chain (`reason` `not_found`) or several (`ambiguous`, with `candidates`). `direction` says which side of the swap named it. Nothing was sent.                                                                                                                                                |
| `WagyuDepositAddressError`     | `orders.deposit` has no address to give: the order ended (`order_ended`: never send to it) or `maxWait` passed (`max_wait`). `order` is the last read.                                                                                                                                                                                              |

All of them extend `WagyuError`. Its `operation` names the operation that failed, or is `null` for a failure the SDK
finds itself. Its `outcomeUnknown` is `true` when a call that is never resent (a create, `continueWithDeposit`,
`delete`, a raw write the SDK doesn't know to be safe) got no definitive answer: no response, a timeout, any HTTP `5xx`,
or an error response the SDK can't read. A plain `WagyuError` comes only from `orders.wait`, when it ends before it
could read the order once, and from `orders.deposit` on a payee's own read of a split order, which never shows the
deposit. A `WagyuReadBackError` is not a connection or API error, so a retry loop won't resend the
write. An abort through `signal` rejects with the signal's reason, not a `WagyuError`.

Every `WagyuError` also has `requestId`: the API's id for the request (its `X-Request-Id` header, such as `req_…`), on
any error that had a response, or `null` when none arrived or the response named none (an edge-cached read has none).
For a `WagyuReadBackError` it is the read's. Quote it to [support](https://t.me/wagyu_support) to find that exact
request; it is not a secret.

### When something fails

<!-- generated:failures -->
| Situation                                                                                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `error.outcomeUnknown` is `true`                                                          | The call may have taken effect: never resend it unchecked. After a create, with your own `sessionId`, run `orders.list({ sessionId })` to see whether the order exists; without one you cannot reconcile: do not retry, and contact [support](https://t.me/wagyu_support) with the time and the amount. After `continueWithDeposit` or `delete`, read the order with `orders.get` (its `notice`, or `not_found` once deleted) before sending it again.                                                   |
| You aborted a create, `continueWithDeposit` or `delete` after it was sent                 | Its outcome is unknown: handle it as `outcomeUnknown`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `WagyuResponseValidationError` with `createdOrder`                                        | The order exists: track it with `orders.get`. Do not create it again.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `WagyuTokenError`, reason `ambiguous`                                                     | Pass one of `error.candidates` by its address.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `WagyuTokenError`, reason `not_found`                                                     | Search with `swaps.tokens({ q })`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `WagyuDepositAddressError`, reason `order_ended`                                          | Never send funds to that order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WagyuReadBackError`                                                                      | The write is saved: do not resend it. Read the order later with `orders.get`.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `WagyuApiError` with code `paused` or `rate_limited`                                      | Wait at least `error.retryAfter` seconds when it is set, and never retry in a loop. `error.rateLimitResource` names the limit reached, such as `open_orders`.                                                                                                                                                                                                                                                                                                                                            |
| `WagyuApiError`, reason `too_many_payees` or `split_token_unsupported`                    | The route cannot pay that many addresses, or does not split that output token: pay at most `error.maxPayees` addresses (`1`: one address), or choose a token `toTokens` names in the terms' payout options.                                                                                                                                                                                                                                                                                              |
| `WagyuApiError`, reason `amount_above_maximum`, or code `no_route` on a very large amount | The swap is worth more than one order may be. Only some pairs answer with this reason (`error.param` is the amount field sent, `fromAmount` or `toAmount`, and `error.shortMessage` names the limit in USD, to show, never to parse); on most, the route lookup answers first, with `no_route`. Either way, ask for a smaller amount and do not retry the same one. The maximum applies only when Wagyu can value the amount in USD: an order in a token it has no price for can be accepted without it. |
| A `reason` or `rateLimitResource` you don't know                                          | Both are open sets: always write a default branch.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Reporting a failure to support                                                            | Quote `error.requestId` (the API's `X-Request-Id`, `null` when no response arrived or it named none) and the time. It is not a secret.                                                                                                                                                                                                                                                                                                                                                                   |
| Any error                                                                                 | Branch on the class, `code` and `reason`, never on the message text. `error.param` names the request field at fault (`payeeSharesBps[1]`), to point at the input.                                                                                                                                                                                                                                                                                                                                        |

<!-- /generated:failures -->
```ts
import { WagyuError } from '@wagyu-swap/sdk';

const sessionId = crypto.randomUUID(); // choosing your own session id needs an integrator key
try {
  await wagyu.swaps.create({ ...request, sessionId });
} catch (error) {
  if (!(error instanceof WagyuError && error.outcomeUnknown)) throw error;
  const { data } = await wagyu.orders.list({ sessionId }); // never resend: look for the order first
  console.log(data[0] ? `created ${data[0].id}` : 'not created');
}
```

## Amounts and chains

```ts
parseUnits('0.5', 12); // 500000000000n
formatUnits('500000000000', 12); // '0.5'
CHAINS.bitcoin.id; // 20000000000001
transactionUrl(CHAINS.ethereum.id, hash); // 'https://etherscan.io/tx/0x…'
```

`parseUnits` and `formatUnits` are named after viem's, but `parseUnits` throws on a negative amount or on more decimals
than the token has, instead of rounding.

## Validate addresses

The same rules the API applies to a payout or refund address, on every chain it supports. Real checks, not regexes:
checksums (EIP-55, base58check, bech32/bech32m, Monero's keccak), Monero keys checked as valid ed25519 points, and every
structural rule of Zcash unified addresses (ZIP 316). Address validation is in this TypeScript SDK only.

```ts
import { isAddressForChain, isAddress, detectAddressFamily } from '@wagyu-swap/sdk';

isAddressForChain('monero', input); // the chain as in a request: a CHAINS key, the API's key or a chain id
if (order.refundRecovery) isAddressForChain(order.refundRecovery.chainId, address); // the refund address an order asks for
isAddress('bitcoin', 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'); // by family: true
detectAddressFamily(pasted); // 'bitcoin', 'evm', … or undefined: for a form that takes the address first
```

| Family    | Accepted                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------- |
| `monero`  | Standard, subaddress and integrated mainnet addresses (an integrated one can only be paid alone).  |
| `zcash`   | Unified (`u1…`), Sapling (`zs1…`) and transparent (`t1…`, `t3…`). Not TEX (`tex1…`).               |
| `bitcoin` | Legacy (`1…`, `3…`), SegWit (`bc1q…`) and Taproot (`bc1p…`).                                       |
| `evm`     | `0x` and 40 hex digits; a mixed-case address must carry its EIP-55 checksum. Not the zero address. |
| `solana`  | Any base58 32-byte public key.                                                                     |
| `tron`    | Base58check `T…` addresses.                                                                        |
| `sui`     | `0x` and 64 hex digits. Not the short forms (`0x2`), not the zero address.                         |

Mainnet only, and the address exactly as given: trim user input first. `isAddress` and `isAddressForChain` also refuse
the addresses the API won't pay because nobody can receive there (burn addresses, the addresses of private key 1). Each
family's format check is also exported on its own (`isMoneroAddress`, `isZcashAddress`, `isBitcoinAddress`,
`isEvmAddress`, `isSolanaAddress`, `isTronAddress`, `isSuiAddress`), and:

```ts
import { moneroAddressKind } from '@wagyu-swap/sdk';

moneroAddressKind(address); // 'standard', 'subaddress', 'integrated' or undefined: a split refuses 'integrated'
sameAddress('evm', a, b); // the same destination: case-insensitive here, receiver by receiver for Zcash
normalizeAddress('tron', '41…'); // 'T…': a canonical spelling for storing and comparing
addressExposure('zcash', address); // 'shielded' (u1…, zs1…) or 'transparent' (t1…, t3…)
```

## Raw-only operations

`wagyu.raw.request(operationId, …)` reaches every operation of the API's OpenAPI spec. These have no model on purpose:

<!-- generated:raw-only -->
| Operations                                                                                                                                                           | Why                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `getCoinflipTerms`, `getRecentCoinflipRounds`, `createCoinflipOrder`, `placeCoinflipBet`, `cashOutCoinflip`, `reopenCoinflip`, `resolveCoinflip`, `coinflipPresence` | Coinflip tables answer only approved integrations, and their schema still changes. A coinflip order reads through `orders.get`. |

A raw write the SDK doesn't know to be safe to resend (every coinflip write except `coinflipPresence`) is sent once: when
it fails with `outcomeUnknown`, or is aborted after it was sent, it may have taken effect.

<!-- /generated:raw-only -->
## Where to run it

ESM only, on Node 22.12 or later, Deno, Bun and edge runtimes. Call the API server-side (your server or an edge
function, which is also where an integrator key belongs) or from an origin the API approves. In a browser, the API's
CORS rules decide which origins and headers it answers, and `error.requestId` is readable only where the API exposes
`X-Request-Id` to your origin: otherwise it is `null`.

## Effect

`@wagyu-swap/sdk/effect` provides the same client as an [Effect](https://effect.website) 4.1+ service. Every method
returns an `Effect` (a `Stream` of every item for `watch` and the lists), errors are tagged (`WagyuApiError`,
`WagyuConnectionError`, `WagyuSdkError`), and interrupting a call cancels its request. A `WagyuSdkError` keeps the
Promise client's error as its `cause`: for an owner write whose read-back failed, a `WagyuReadBackError`; for a token
lookup, a `WagyuTokenError`; for `orders.deposit`, a `WagyuDepositAddressError`. Every tagged error has `operation`
and `requestId` (`null` without a response); `WagyuApiError` and `WagyuConnectionError` also have `outcomeUnknown`, and
`WagyuApiError` `reason`, `param` and `rateLimitResource`. `effect` is an optional peer dependency.

```ts
import { Effect } from 'effect';
import { WagyuClient, layer } from '@wagyu-swap/sdk/effect';

const program = Effect.gen(function* () {
  const wagyu = yield* WagyuClient;
  return yield* wagyu.swaps.quote(request);
}).pipe(Effect.provide(layer()));
```

## Versioning

Semantic versioning. The model may gain fields and values in a minor release, so write code that tolerates values it
doesn't know yet: give a `switch` over `stage`, `nextAction` or `notice.type` a `default` branch, and do the same for an error's
`reason` and `rateLimitResource`. A descriptive value this version doesn't know (a route leg's status, a twap's status
or side, a fill's side, a site notice's level) reads as `null`. `realtime` stays off by default in every 1.x release.
`wagyu.raw.request` returns `unknown` on purpose: the wire format isn't part of the versioned surface.

## Examples

[`swap-btc-to-xmr.ts`](https://github.com/wagyu-swap/sdk/blob/main/packages/sdk/examples/swap-btc-to-xmr.ts) (quote,
check the minimum, create, wait) and
[`bridge-rebalance.ts`](https://github.com/wagyu-swap/sdk/blob/main/packages/sdk/examples/bridge-rebalance.ts) (move
inventory between XMR and HXMR).

## For AI agents

- **Agent skill:**
  [`skills/wagyu-swap-api/SKILL.md`](https://github.com/wagyu-swap/sdk/blob/main/skills/wagyu-swap-api/SKILL.md). Copy
  its folder into your agent's skills folder (for Claude Code, `.claude/skills/`).
- **MCP server:** `https://mcp.wagyu.xyz` exposes swaps to an agent as tools, no code required
  ([setup](https://docs.wagyu.xyz/mcp)).
- **Reference for language models:** [docs.wagyu.xyz/llms-full.txt](https://docs.wagyu.xyz/llms-full.txt).

## License

MIT

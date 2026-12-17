---
name: wagyu-swap-api
description: Build Monero (XMR) and cross-chain crypto swaps with the Wagyu API's SDKs (@wagyu-swap/sdk for TypeScript on npm; the Python SDK, wagyu_sdk, installs from GitHub). Use when code needs to quote, create or track a swap to or from XMR, BTC, ETH, SOL, USDT, USDC and other tokens, or move inventory through the native bridge between a coin and its wrapped token on Hyperliquid.
---

# Wagyu swap API

Public API at `https://api.wagyu.xyz`; no account and no API key. TypeScript: `npm install @wagyu-swap/sdk`. Python,
from the repository: `pip install "git+https://github.com/wagyu-swap/sdk#subdirectory=python"` (`from wagyu_sdk import
Wagyu`; same methods in snake_case with keyword arguments; address validation and realtime are in the TypeScript SDK
only).

## The flow

1. **Quote** (free): `wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' })`.
2. **Create**: `wagyu.swaps.create({ from, to, amount, recipient })` returns an order with `sessionId` and
   `deposit: { address, amount, expiresAt }`. The user sends exactly `deposit.amount` to `deposit.address`. In
   TypeScript, check `recipient` first with `isAddressForChain(chain, address)`: the API's own rules. Send
   `refundAddress` only from Monero, which has no on-chain sender; every other source is refunded to the wallet that
   paid, and the API refuses the field there.
   To pay several addresses (a swap to XMR from any source but XMR, or XMR to a token where the terms list the pair
   and token), pass `payees: [{ address, shareBps }]` instead of `recipient` (shares in basis points summing to
   10,000, each at least 100; `equalShares(n)`), after one quote with the same `payeeSharesBps` (its minimum is the
   split's; under it the quote throws `amount_below_minimum`). More addresses than the route pays now throws
   `invalid_request` with `reason: 'too_many_payees'` and the limit in `maxPayees`; a token the route does not split
   throws `invalid_request` with `reason: 'split_token_unsupported'` (`param: 'toToken'`): pay one address or pick a
   token it splits. Before any amount, `wagyu.swaps.terms()`'s `payoutOptions` names the pairs that can split, and on
   XMR to a token `toTokens` (`native`, `standardErc20`, `listed`) the tokens a split may pay (`isNativeToken(chainId,
   token)` says whether a token id is the chain's coin, under any of its ids). `deliveryWindowSeconds`,
   one of `quote.delivery.windowsSeconds`, pays at a random time within it; toward a token only with a split
   (the terms' `delivery.splitWindowsSeconds`). The windows a route offers do not overlap: each pays between the
   next-shorter one and itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30 min. `autoDelete: true`
   deletes the order about 10 minutes after it is finished, as `orders.delete` would.
3. **Wait**: `await wagyu.orders.wait(order, { maxWait })`, then check `done.final`. `expired` and `failed` are not
   final, so without `maxWait` the SDK keeps polling an unpaid order for as long as it exists.

```ts
import { Wagyu } from '@wagyu-swap/sdk';

const wagyu = new Wagyu();
const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
if (quote.belowMinimum) throw new Error(`the minimum is $${quote.minimumUsd}`);
const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: userMoneroAddress });
console.log(`Send ${order.deposit.amount?.formatted} BTC to ${order.deposit.address}`);
const done = await wagyu.orders.wait(order, { maxWait: 3_600_000 });
if (!done.final) console.log(`still ${done.status}`);
```

```python
quote = wagyu.swaps.quote(("arbitrum", "USDC"), "XMR", amount="500")
if quote.below_minimum:
    raise SystemExit(f"the minimum is ${quote.minimum_usd}")
order = wagyu.swaps.create(("arbitrum", "USDC"), "XMR", amount="500", recipient=user_monero_address)
done = wagyu.orders.wait(order, max_wait=3600)
```

## The order (every product)

- `type`: `swap`, `bridge` or `coinflip`; `order.swap` / `order.bridge` / `order.coinflip` hold the rest.
- `status`: `awaiting_deposit`, `processing`, `completed`, `refunded`, `failed`, `expired`. `final` is true only for
  `completed` and `refunded`: `failed` and `expired` can still move (a recovery, a late deposit).
- `stage` (progress of a processing order), `nextAction` (`refund_address`: ask the user, then call
  `orders.setRefundAddress`; `payout_address`: ask the user, then call `orders.setPayoutAddress`; `coinflip_decision`:
  no SDK method answers it and neither of those does; orders created through the SDK never ask for it, so for any other
  order send the user to the order's page on wagyu.xyz; `unknown`: an action this SDK version doesn't know, so send the
  user to the order on wagyu.xyz or to support; `null` for none), `notice` (`below_expected`, `below_minimum` with `minimum`, `checking`,
  `preparing_refund`, or `unknown`: a notice this SDK version doesn't know, so show the order's page or support and
  don't act on it), `failureReason` (why a `failed` order failed, as the API states it; show it as a detail).
- `payees`: every address the order pays (`shareBps`, `received`, `payout`), one at 10,000 unless split;
  `payoutAddressPosition` names the one to replace when `nextAction` is `payout_address` (pass it as `position` to
  `orders.setPayoutAddress`); `delivery { windowSeconds, startSeconds, sendBy }` for a delayed payout (sent between
  `startSeconds` and `windowSeconds` after the swap); `autoDelete` on an owner session read of a swap, else `null`. A payee's own read
  (`{ id, recipient }`) shows its own payment only: no deposit, no amounts asked or sent, `shareBps` null.
- `deposit` (with `arrived`: what arrived so far), `recipient`, `transactions` (`deposit` / `payout` / `refund`, with
  `explorerUrl`), `fees` + `feeTotalUsd`, `rewards` (Wagyu points). `swap.to` is revised to what actually arrived
  (`swap.quotedTo` keeps the quote). `swap.toAsset` names the asset paid out even when `swap.to` is `null`: check it
  before paying a created swap.
- `refundRecovery`: a refund the order needs or is making (`type`, `phase`, `chainId`, `amount`, `suggestedAddress`,
  `destination`). While `phase` is `address_required`, `nextAction` is `refund_address`: ask for an address on
  `refundRecovery.chainId` and pass it to `orders.setRefundAddress(order, address)`. `suggestedAddress` is only a
  prefill the user must confirm; never submit it silently.
- Minor releases add values to `stage`, `nextAction` and `notice.type`: always handle an unknown value. A customer
  state this SDK version doesn't know reads as `processing` and is never final: pass `maxWait`.

## Rules that are easy to get wrong

- **Assets:** a coin symbol (`'BTC'`, `'XMR'`, `'ETH'` is Ether on Ethereum), `{ chain: 'arbitrum', token: 'USDC' }`
  (symbol or address), or an asset the SDK returned. If two tokens on a chain share a symbol, the SDK refuses it:
  pass the address.
- **Money is exact.** Write amounts as decimal strings (`'0.01'`); in TypeScript a `bigint` means atomic units. Never
  a `number` or `float`; Python refuses `int` too (including in `parse_units`). An `Amount` is
  `{ asset, atomic, formatted, usd }`, all strings.
  Rates are basis points (`feeBps: 200` is 2%); `integratorFeeBps` must be a whole number.
- **Never retry `create` blindly.** The API has no idempotency key; a resent create can open a second order. The SDK
  never retries it. With an integrator key you can choose the order's `sessionId` in `create`; when the create fails
  with `error.outcomeUnknown`, or you abort it after it was sent, `await wagyu.orders.list({ sessionId })` tells you
  whether it exists before you try again.
- **Lists are hints.** An `OrderSummary`'s `status`, `stage`, `nextAction` and `notice` can lag `orders.get` by about
  two minutes, and `depositObserved` can turn `false` again. Act only on `orders.get(order)`.
- **Poll every 30 s or slower.** `watch`, `wait` and `deposit` already do, and keep polling through transient
  failures until the order is final or `maxWait` passes.
- **`sessionId` is a secret.** Never log it or put it in a URL. The created order carries it, so pass the order itself
  to `orders.wait(order)`; `{ id, recipient }` gives read-only access.
- **Server-side or an approved origin.** Call the API from a server or edge function, or from an origin the API
  approves; in a browser, its CORS rules decide which origins and headers it answers. Keep an integrator key
  server-side.
- **Per-call `headers` and `integratorKey`** (`{ headers: { … }, integratorKey }` as a method's last argument) go only
  with the request the method is named for, never with its token lookups or read-backs. Get a header your integration
  requires before the call. Reserved names (`x-session-id`, `x-integrator-key`, `authorization`…) throw a `TypeError`.
- **A quote can be below the minimum**: check `quote.belowMinimum` before creating an order (a swap quote still
  prices `quote.to`, and an order for it is refunded); show `quote.minimumUsd`.
- **Find tokens** with `wagyu.swaps.tokens({ q: 'usdt' })`: `await` it for one page, `for await` over it for all.
- **Owner writes: check before resending.** `setRefundAddress`, `setPayoutAddress` and `continueWithDeposit` save, then
  read the order back. A `WagyuReadBackError` saying the change "was saved, but the order could not be read back"
  means it is done: read the order later with `orders.get`, don't resend the write. A write that got no definitive
  answer (a timeout, a connection error, any 5xx, an error body that is not the API's; on `continueWithDeposit`,
  `error.outcomeUnknown` says so) may also have been applied: call `orders.get(order)` and check `nextAction` /
  `notice` before sending it again.
- **Points:** `const balance = await wagyu.points.get(address)`: `balance.total`, `balance.rank`, `balance.orderCount`,
  volume (decimal strings, dollars rounded to the cent).
- **Public data:** `wagyu.points.leaderboard({ limit })`, `wagyu.swaps.recent()`, `wagyu.bridges.recent()`,
  `wagyu.swaps.routeStats()` (each route's `from` and `to` go straight into `swaps.quote`), `wagyu.stats.daily({ days })`,
  `wagyu.nodes.list()` (Monero nodes for a self-custody wallet, in order of priority; none is promised up).
  A `RecentOrder.key` is a row key, not an order id: never pass it to `orders.get`. Reviews:
  `wagyu.orders.review(order)` and `wagyu.orders.setReview(order, { speed, rate, experience, comment? })`.
- **Realtime (TypeScript only):** `wagyu.orders.watch(order, { realtime: true })` (also `wait` and `deposit`) follows an
  owned order over a WebSocket, with polling continuing underneath. A read-only `{ id, recipient }` or a runtime without
  a WebSocket polls; in an edge function that ends with its request, leave `realtime` off.
- **Raw-only:** coinflip tables (approved integrations only, schema still changing) have no model: `wagyu.raw.request(operationId)` returns `unknown`. A coinflip order still reads through `orders.get`.

## Bridge inventory (market makers)

- Coin → wrapped token: `wagyu.bridges.create({ asset: 'xmr', direction: 'deposit', recipient: hyperliquidAddress })`,
  send the coin to `order.deposit.address`.
- Wrapped token → coin: `direction: 'withdraw'`, `recipient: moneroAddress`; `await wagyu.orders.deposit(order,
  { maxWait })` returns the Hyperliquid address to send the tokens to. The address can take a moment to be ready; the
  helper throws if the order ended or expired, or if `maxWait` passes first.
- Bridge asset keys come from `wagyu.bridges.assets()` (today `'xmr'`), in any case. A key this SDK version doesn't
  know throws a `TypeError`. `wagyu.bridges.terms()` lists the API's asset rows in its order, closed ones included
  (none when it lists none; a key it lists twice appears twice, so check every row of a key), with the fee rates, flat
  withdrawal fees and minimums per key; a bridge quote's `feeParts` states its flat and percentage fees apart.
- Fees follow the address the tokens actually come from. A market maker's fee waiver applies only when one address
  sends all the tokens of a withdrawal. `wagyu.bridges.quote({ ..., senderAddress })` shows that address's fee first.

## Errors

Branch on `code`, never on the message: `isWagyuApiError(error, 'amount_below_minimum')` (then `error.minAmountUsd`),
`'no_route'`, `'paused'` (switched off: show `error.shortMessage`, don't loop), `'rate_limited'` (on a read or a quote the SDK
already waited and retried; a create is never retried). Then `reason` within the code; `error.param` names the request
field at fault (`payeeSharesBps[1]`, or null), to point the user at the input to fix. Every API error has `docsUrl`, and
its `message` includes the code, the request id and the docs page. Every error has `requestId` (the API's
`X-Request-Id`, null without a response): log it and quote it to support. It is not a secret.
`WagyuResponseValidationError` means this SDK version can't read a successful response; its `body` has the raw JSON.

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

In Python the fields are `outcome_unknown`, `created_order_id` and `created_session_id`, `retry_after`,
`rate_limit_resource`, `param`, `max_payees`, `to_tokens`, `short_message` and `request_id`; cancelling a call counts as
aborting it.

<!-- /generated:failures -->
## Without code

An MCP server exposes the same flow as tools: `https://mcp.wagyu.xyz` (setup: https://docs.wagyu.xyz/mcp). Full
reference for language models: https://docs.wagyu.xyz/llms-full.txt.

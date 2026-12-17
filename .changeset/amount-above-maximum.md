---
'@wagyu-swap/sdk': patch
---

Documentation: a new refusal, `amount_above_maximum`.

- A swap quote or create worth more than the most one order may be can throw a `WagyuApiError` with `code`
  `invalid_request`, `reason: 'amount_above_maximum'` and `param` the amount field sent (`fromAmount` or `toAmount`);
  its `shortMessage` names the limit in USD. Only some pairs answer with this reason: on most, the route lookup answers
  first, and a very large amount gets `no_route`. Treat both the same way: ask for a smaller amount, and do not retry
  the same one. The maximum applies only when Wagyu can value the amount in USD: an order in a token it has no price
  for can be accepted without it. The failure table says so.
- `openapi.json` follows contract 2.17.0 as served (the `400` descriptions of `quoteSwap` and `createSwapOrder` name
  the reason, without a version change). No change to the API of the package: `reason` is already an open set.

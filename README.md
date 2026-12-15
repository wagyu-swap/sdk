# Wagyu SDK: Monero (XMR) swap API

Official SDKs for the [Wagyu API](https://docs.wagyu.xyz), a public **Monero swap API**: swap Bitcoin, Ethereum,
Solana, Tron, USDT, USDC and other tokens to and from **XMR**, or across chains (Arbitrum, Base, BNB Chain, HyperEVM
and more), and run the native bridge between a coin and its wrapped token on Hyperliquid. Quote, create and track a
swap in a few lines. No account, no API key.

| Language                | Package                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| TypeScript / JavaScript | [`@wagyu-swap/sdk`](https://www.npmjs.com/package/@wagyu-swap/sdk) |
| Python (sync and async) | [`python/`](python), installed from this repository                |

```sh
npm install @wagyu-swap/sdk
```

```ts
import { Wagyu } from '@wagyu-swap/sdk';

const wagyu = new Wagyu();
const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
if (quote.belowMinimum) throw new Error(`the minimum is $${quote.minimumUsd}`);
console.log(`0.01 BTC → ${quote.to?.formatted} XMR, fee ${quote.feeBps} bps`);

const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: moneroAddress });
console.log(`Send ${order.deposit.amount?.formatted} BTC to ${order.deposit.address}`);
const done = await wagyu.orders.wait(order, { maxWait: 3_600_000 }); // polls every 30 s for up to an hour
```

```sh
pip install "git+https://github.com/wagyu-swap/sdk#subdirectory=python"
```

```python
from wagyu_sdk import Wagyu

with Wagyu() as wagyu:
    quote = wagyu.swaps.quote("BTC", "XMR", amount="0.01")
    if quote.below_minimum:
        raise SystemExit(f"the minimum is ${quote.minimum_usd}")
    if quote.to is None:
        raise SystemExit("no price for this amount right now")
    print(f"0.01 BTC → {quote.to.formatted} XMR, fee {quote.fee_bps} bps")

    order = wagyu.swaps.create("BTC", "XMR", amount="0.01", recipient=monero_address)
    print(f"Send {order.deposit.amount.formatted if order.deposit.amount else ''} BTC to {order.deposit.address}")
    done = wagyu.orders.wait(order, max_wait=3600)  # polls every 30 s for up to an hour
```

See the [TypeScript README](packages/sdk/README.md) and the [Python README](python/README.md) for orders, the bridge
for market makers, errors and amounts.

## One model for every product

Both SDKs return the same model and use the same method names (snake_case in Python). Address validation
(`isAddressForChain` and the rest) is in the TypeScript SDK only.

- **Readable requests:** `'BTC'`, `{ chain: 'arbitrum', token: 'USDC' }` (`("arbitrum", "USDC")` in Python), and
  amounts as decimal strings such as `'0.01'`. The SDK looks up the token and its decimals.
- **`Order`**, typed by `type` (`swap`, `bridge`, `coinflip`): `status`, `stage`, `nextAction`, `notice`, `final`,
  `failureReason`, `deposit`, `recipient`, `payees`, `delivery`, `autoDelete`, `refundRecovery`, `transactions`, `fees`,
  `rewards`, plus a block for its type. Pass the order you created back as is: `orders.wait(order)`.
- **Split payouts and a payout delay:** a swap to XMR, and XMR to a token where the terms list it, can pay several
  addresses, each with its share (`payees: [{ address, shareBps }]`), and pay at a random time within a window
  (`deliveryWindowSeconds`). The windows a route offers do not overlap: each pays between the next-shorter one and
  itself (the shortest from 0), so `[900, 1800]` means 0-15 min and 15-30 min.
- **Auto-delete:** `autoDelete: true` on a swap create deletes the order about 10 minutes after it is finished,
  as `orders.delete` would.
- **`Asset`** `{ chainId, token, symbol, decimals }` and **`Amount`** `{ asset, atomic, formatted, usd }`: exact.
- **Rates in basis points**, enums in lower snake_case, and lists you can await (one page) or loop over (every item).
- **Errors** carry a stable `code`, a `shortMessage` for display (`short_message` in Python), and a docs link.

The SDK translates every API response into this model, so changes to the API's wire format don't reach your code. The
REST API itself is documented at [docs.wagyu.xyz](https://docs.wagyu.xyz), and its OpenAPI 3.1 spec is
[`openapi.json`](openapi.json).

## For AI agents

- **MCP server**: `https://mcp.wagyu.xyz` lets an agent quote, create and track swaps as tools. No key required.
  [Setup for Claude, Cursor and others](https://docs.wagyu.xyz/mcp).
- **Agent skill**: [`skills/wagyu-swap-api/SKILL.md`](skills/wagyu-swap-api/SKILL.md) explains the flow and common
  pitfalls to coding agents (Claude Code, Cursor, Codex and others).
- **For language models**: [`llms.txt`](llms.txt) in this repository, and the full API reference at
  [docs.wagyu.xyz/llms-full.txt](https://docs.wagyu.xyz/llms-full.txt).

## Support

For a bug or a question, write to [Wagyu support](https://t.me/wagyu_support). Report a vulnerability privately as
described in [SECURITY.md](.github/SECURITY.md).

## License

[MIT](LICENSE)

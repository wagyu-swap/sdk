// Swap Bitcoin for Monero, end to end: quote, create, follow. Creates a real order when run with a real address:
//   node examples/swap-btc-to-xmr.ts <your Monero address>   (Node 22.18+)
import { isWagyuApiError, Wagyu } from '@wagyu-swap/sdk';

const recipient = process.argv[2];
const wagyu = new Wagyu();

try {
  const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
  if (quote.belowMinimum) throw new Error(`0.01 BTC is below the minimum of $${quote.minimumUsd}.`);
  if (!quote.to) throw new Error('No price for 0.01 BTC right now.');
  console.log(`0.01 BTC → ${quote.to.formatted} XMR (fee ${quote.feeBps} bps)`);
} catch (error) {
  if (isWagyuApiError(error, 'no_route')) throw new Error('No route for this pair right now.', { cause: error });
  throw error;
}
if (!recipient) process.exit(0);

// Sent once: the API has no idempotency key, so the SDK never retries this call.
const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient });
console.log(`Send ${order.deposit.amount?.formatted} BTC to ${order.deposit.address}`);

const done = await wagyu.orders.wait(order, {
  maxWait: 60 * 60 * 1000,
  onUpdate: (each) => console.log(each.status, each.stage ?? ''),
});
console.log(done.final ? `Order ${done.id} ended ${done.status}.` : `Order ${done.id} is still ${done.status}.`);

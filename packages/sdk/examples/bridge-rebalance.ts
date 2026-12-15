// Rebalance a market maker's inventory through the native bridge: the wrapped token on Hyperliquid back to the coin.
//   node examples/bridge-rebalance.ts <your Monero address> <your Hyperliquid address> <amount>   (Node 22.18+)
// Creates a real withdrawal order. Sending the wrapped token is your own Hyperliquid transfer (for example with
// Hyperliquid's SDK), from the one address you quoted with: a market maker's fee waiver needs a single sender.
import { Wagyu } from '@wagyu-swap/sdk';

const [recipient, senderAddress, amount] = process.argv.slice(2);
if (!recipient || !senderAddress || !amount) {
  throw new Error('usage: node examples/bridge-rebalance.ts <Monero address> <Hyperliquid address> <amount>');
}

const wagyu = new Wagyu();
const request = { asset: 'xmr', direction: 'withdraw', senderAddress } as const;

// 1. This sender's fee, before any funds move. It holds only if this one address sends all the tokens.
const quote = await wagyu.bridges.quote({ ...request, amount });
if (quote.belowMinimum) throw new Error(`below the minimum of ${quote.minimum?.formatted}`);
console.log(`${amount} ${quote.from.asset.symbol} → ${quote.to?.formatted} (fee ${quote.feeBps} bps)`);

// 2. The order, and the address to send the wrapped token to (it can take a moment to be ready).
const order = await wagyu.bridges.create({ ...request, recipient });
const { address } = await wagyu.orders.deposit(order, { maxWait: 10 * 60 * 1000 });
console.log(`Send ${amount} ${quote.from.asset.symbol} to ${address} from ${senderAddress}; waiting for the payout.`);

// 3. Follow it until it is paid (or refunded), for up to an hour.
const done = await wagyu.orders.wait(order, { maxWait: 60 * 60 * 1000, onUpdate: (each) => console.log(each.status) });
console.log(done.final ? `Order ${done.id} ended ${done.status}.` : `Order ${done.id} is still ${done.status}.`);

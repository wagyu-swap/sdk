// Helpers for orders that split their output between several addresses.

/** The whole of an order's output, in basis points. */
const WHOLE_BPS = 10_000;

/**
 * `count` shares of an order's output in basis points, as equal as integers allow, summing to 10,000: the remainder
 * goes to the first ones (3 gives `[3334, 3333, 3333]`). Pass them as `payeeSharesBps` to `wagyu.swaps.quote` and with
 * each address as `payees` to `wagyu.swaps.create`. The API refuses a share under 100 (1%), and a split the route does
 * not take (see `WagyuApiError.maxPayees`).
 *
 * @example
 * ```ts
 * // One quote with the shares: under the split's minimum it throws `amount_below_minimum` (`minAmountUsd`).
 * const shares = equalShares(addresses.length);
 * await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.05', payeeSharesBps: shares });
 * const payees = addresses.map((address, index) => ({ address, shareBps: shares[index] ?? 0 }));
 * await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.05', payees });
 * ```
 * @throws RangeError when `count` is not an integer from 1 to 10,000.
 */
export function equalShares(count: number): number[] {
  if (!Number.isInteger(count) || count < 1 || count > WHOLE_BPS) {
    throw new RangeError(`count must be an integer from 1 to ${WHOLE_BPS}, got ${count}`);
  }
  const base = Math.floor(WHOLE_BPS / count);
  const remainder = WHOLE_BPS - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

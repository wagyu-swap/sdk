// The API counts every amount in the token's atomic unit (piconero for XMR, 10^-6 for USDC). These functions convert
// between atomic and human-readable amounts exactly, with no floating point. Named after viem's, but stricter:
// `parseUnits` throws on a negative amount or extra decimal places instead of rounding.

import type { AmountInput } from './model.ts';
import { DECIMAL } from './money.ts';

/**
 * Converts a decimal amount to the token's atomic unit.
 *
 * @example
 * ```ts
 * parseUnits('0.5', 12); // 500000000000n (0.5 XMR in piconero)
 * parseUnits('100', 6); // 100000000n (100 USDC)
 * ```
 * @throws RangeError when the amount is not a plain non-negative decimal, has more decimal places than the token, or
 *   `decimals` is not an integer from 0 to 255.
 */
export function parseUnits(amount: string, decimals: number): bigint {
  checkDecimals(decimals);
  const match = DECIMAL.exec(amount.trim());
  const [, sign = '', whole = '', fraction = ''] = match ?? [];
  if (!match || sign) throw new RangeError(`not a non-negative decimal amount: "${amount}"`);
  // Trailing zeros change nothing: '1.5000000' is 1.5, whatever the token's decimals.
  const digits = fraction.replace(/0+$/, '');
  if (digits.length > decimals) {
    throw new RangeError(`"${amount}" has more than ${decimals} decimal places`);
  }
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(digits.padEnd(decimals, '0') || '0');
}

/** Throws unless `decimals` is a whole number of decimal places a token can have. */
function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`decimals must be an integer from 0 to 255, got ${decimals}`);
  }
}

/** A request amount in atomic units: a decimal string is parsed with `decimals`, a `bigint` is already atomic. */
export function toAtomic(amount: AmountInput, decimals: number, field = 'amount'): string {
  if (typeof amount === 'bigint') {
    if (amount < 0n) throw new RangeError(`${field} must not be negative, got ${amount}`);
    return amount.toString();
  }
  if (typeof amount !== 'string') {
    throw new TypeError(`${field} must be a decimal string ('0.01') or a bigint in atomic units, not ${typeof amount}`);
  }
  return parseUnits(amount, decimals).toString();
}

/**
 * Converts an atomic amount to a decimal string, without trailing zeros.
 *
 * @example
 * ```ts
 * formatUnits('500000000000', 12); // '0.5'
 * ```
 * @throws RangeError when the amount is not a base-10 integer, or `decimals` is not an integer from 0 to 255.
 */
export function formatUnits(atomic: string | bigint, decimals: number): string {
  checkDecimals(decimals);
  const text = typeof atomic === 'bigint' ? atomic.toString() : atomic.trim();
  if (!/^-?\d+$/.test(text)) throw new RangeError(`not an atomic integer: "${text}"`);
  const value = BigInt(text);
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

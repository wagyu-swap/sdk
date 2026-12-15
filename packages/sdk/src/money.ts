// Exact money: decimal strings, atomic strings and basis points, with no floating-point arithmetic. A number from the
// API is first converted to the decimal string it prints as, then handled as a string.

/** A plain decimal string: optional sign, digits, optional fraction. */
export const DECIMAL: RegExp = /^(-?)(\d+)(?:\.(\d+))?$/;

/** A finite number as a plain decimal string: `1e-7` becomes `"0.0000001"`. */
export function numberToDecimal(value: number): string {
  if (!Number.isFinite(value)) throw new RangeError(`not a finite number: ${value}`);
  const text = String(value);
  const exponent = /^(-?\d+(?:\.\d+)?)e([+-]\d+)$/.exec(text);
  return exponent ? shiftDecimal(exponent[1] ?? '0', -Number(exponent[2])) : text;
}

/** A decimal string without leading zeros in its whole part or trailing zeros in its fraction. */
function trimDecimal(text: string): string {
  const [whole = '0', fraction = ''] = text.split('.');
  const cleanWhole = whole.replace(/^0+(?=\d)/, '');
  const cleanFraction = fraction.replace(/0+$/, '');
  return cleanFraction ? `${cleanWhole}.${cleanFraction}` : cleanWhole;
}

/** A decimal (string or number) moved `places` digits to the left (positive) or right (negative), exactly. */
function shiftDecimal(value: string | number, places: number): string {
  const text = typeof value === 'number' ? numberToDecimal(value) : value.trim();
  const match = DECIMAL.exec(text);
  if (!match) throw new RangeError(`not a decimal: "${text}"`);
  const [, sign = '', whole = '', fraction = ''] = match;
  const digits = whole + fraction;
  const point = whole.length - places;
  const moved =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + '0'.repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const result = trimDecimal(moved);
  return result === '0' ? '0' : sign + result;
}

/**
 * A decimal amount (string or number) in atomic units of `decimals`, exactly. Digits finer than one atomic unit are
 * dropped (rounded toward zero).
 */
export function decimalToAtomic(value: string | number, decimals: number): string {
  const shifted = shiftDecimal(value, -decimals);
  const whole = shifted.split('.')[0] ?? '0';
  return whole === '-0' ? '0' : whole;
}

/**
 * A decimal string rounded to `places` decimal places, half away from zero, exactly: `roundDecimal('2.345', 2)` is
 * `'2.35'`. Trailing zeros are dropped, as in every decimal string of the SDK.
 */
export function roundDecimal(value: string, places: number): string {
  const match = DECIMAL.exec(shiftDecimal(value, -places));
  if (!match) throw new RangeError(`not a decimal: "${value}"`);
  const [, sign = '', whole = '0', fraction = ''] = match;
  const units = BigInt(whole) + ((fraction[0] ?? '0') >= '5' ? 1n : 0n);
  return shiftDecimal(`${units === 0n ? '' : sign}${units}`, places);
}

/** Decimal strings as integers at one common scale, and that scale. */
function scaled(values: readonly string[]): { integers: bigint[]; scale: number } {
  const scale = Math.max(0, ...values.map((value) => value.split('.')[1]?.length ?? 0));
  return { integers: values.map((value) => BigInt(shiftDecimal(value, -scale))), scale };
}

/** The sum of decimal strings, exactly. */
export function addDecimals(values: readonly string[]): string {
  const { integers, scale } = scaled(values);
  return shiftDecimal(integers.reduce((sum, value) => sum + value, 0n).toString(), scale);
}

/** Compares two decimal strings exactly: negative when `a < b`, zero when equal, positive when `a > b`. */
export function compareDecimals(a: string, b: string): number {
  const [x = 0n, y = 0n] = scaled([a, b]).integers;
  return x === y ? 0 : x < y ? -1 : 1;
}

/** A rate given as a fraction (`0.02`) in basis points (`200`). */
export function fractionToBps(fraction: number): number {
  return Number(shiftDecimal(fraction, -4));
}

/** A rate given as a percent (`2`) in basis points (`200`). */
export function percentToBps(percent: number): number {
  return Number(shiftDecimal(percent, -2));
}

/** Basis points (`200`) as the percent the API expects (`2`). Throws on a fractional or negative rate. */
export function bpsToPercent(bps: number): number {
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError(`basis points must be a whole number ≥ 0, got ${bps}`);
  return Number(shiftDecimal(String(bps), 2));
}

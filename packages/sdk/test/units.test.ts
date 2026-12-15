import { describe, expect, it } from 'vitest';
import { formatUnits, parseUnits } from '../src/index.ts';
import { compareDecimals, numberToDecimal } from '../src/money.ts';

describe('amounts', () => {
  it.each([
    ['0.5', 12, '500000000000'],
    ['100', 6, '100000000'],
    ['1.000001', 6, '1000001'],
    ['0', 18, '0'],
    ['123456789.123456789123456789', 18, '123456789123456789123456789'],
  ])('parses %s with %i decimals as %s', (amount, decimals, atomic) => {
    expect(parseUnits(amount, decimals)).toBe(BigInt(atomic));
    expect(formatUnits(atomic, decimals)).toBe(amount);
  });

  it('formats without trailing zeros, and bigint input', () => {
    expect(formatUnits('1500000', 6)).toBe('1.5');
    expect(formatUnits(10n ** 12n, 12)).toBe('1');
    expect(formatUnits('7', 0)).toBe('7');
  });

  it.each(['', '-1', '1e6', '0x10', '1.', '.5', '1,5', 'NaN'])('refuses "%s"', (amount) => {
    expect(() => parseUnits(amount, 6)).toThrow(RangeError);
  });

  it('refuses more decimal places than the token has', () => {
    expect(() => parseUnits('0.0000001', 6)).toThrow(/more than 6 decimal places/);
  });

  it('accepts trailing zeros past the token’s decimals: they do not change the amount', () => {
    expect(parseUnits('1.5000000', 6)).toBe(1_500_000n);
    expect(parseUnits('0.10', 1)).toBe(1n);
    expect(parseUnits('2.000', 0)).toBe(2n);
  });
});

describe('exact decimals', () => {
  it.each([
    [1e-7, '0.0000001'],
    [-1e-7, '-0.0000001'],
    [1.5e-10, '0.00000000015'],
    [1e21, '1000000000000000000000'],
    [465.12, '465.12'],
  ])('writes %s as %s', (value, decimal) => {
    expect(numberToDecimal(value)).toBe(decimal);
  });

  it('compares decimal strings exactly, beyond floating-point precision', () => {
    expect(compareDecimals('24.999999999999999999', '25')).toBeLessThan(0);
    expect(compareDecimals('25.000', '25')).toBe(0);
    expect(compareDecimals('0.00', '0')).toBe(0);
    expect(compareDecimals('-1', '0.5')).toBeLessThan(0);
    expect(compareDecimals('100.1', '99.99')).toBeGreaterThan(0);
  });
});

describe('decimals', () => {
  it('refuses decimals that are not a whole number of places', () => {
    for (const decimals of [-2, 1.5, 256, Number.NaN]) {
      expect(() => formatUnits(1n, decimals)).toThrow(RangeError);
      expect(() => parseUnits('1', decimals)).toThrow(RangeError);
    }
  });
});

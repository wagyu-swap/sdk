import { describe, expect, it } from 'vitest';
import { equalShares } from '../src/index.ts';

describe('equalShares', () => {
  it('splits the whole into integer shares summing to 10,000, the remainder to the first ones', () => {
    expect(equalShares(1)).toEqual([10_000]);
    expect(equalShares(2)).toEqual([5000, 5000]);
    expect(equalShares(3)).toEqual([3334, 3333, 3333]);
    expect(equalShares(7)).toEqual([1429, 1429, 1429, 1429, 1428, 1428, 1428]);
    for (let count = 1; count <= 100; count++) {
      const shares = equalShares(count);
      expect(shares).toHaveLength(count);
      expect(shares.reduce((sum, share) => sum + share, 0)).toBe(10_000);
      expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    }
  });

  it('leaves the route limit to the quote: any count the arithmetic allows, never a hard-coded maximum', () => {
    expect(equalShares(16)).toHaveLength(16);
    expect(equalShares(10_000)).toEqual(Array.from({ length: 10_000 }, () => 1));
  });

  it('refuses a count that is not an integer from 1 to 10,000', () => {
    for (const count of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_001]) {
      expect(() => equalShares(count)).toThrow(RangeError);
    }
  });
});

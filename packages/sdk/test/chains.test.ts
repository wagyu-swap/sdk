import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHAINS, chainById, isNativeToken, transactionUrl } from '../src/index.ts';

/** The cases the Python SDK tests too. */
const vectors: {
  isNativeToken: { chainId: number; id: string; expected: boolean }[];
  transactionUrl: { chainId: number; txHash: string; expected: string | null }[];
} = JSON.parse(readFileSync(new URL('./vectors/chains.json', import.meta.url), 'utf8'));

describe('chains', () => {
  const chains = Object.values(CHAINS);

  it('gives every chain a distinct id and key, each id a valid ChainId', () => {
    expect(new Set(chains.map((chain) => chain.id)).size).toBe(chains.length);
    expect(new Set(chains.map((chain) => chain.key)).size).toBe(chains.length);
    for (const chain of chains) expect(Number.isSafeInteger(chain.id) && chain.id >= 0).toBe(true);
  });

  it('finds a chain by id, and nothing for an id it does not know', () => {
    expect(chainById(0)?.name).toBe('Monero');
    expect(chainById(20_000_000_000_001)).toBe(CHAINS.bitcoin);
    expect(chainById(-1)).toBeUndefined();
  });

  it.each(vectors.transactionUrl)('links $txHash on chain $chainId to $expected', ({ chainId, txHash, expected }) => {
    expect(transactionUrl(chainId, txHash)).toBe(expected ?? undefined);
  });

  it.each(vectors.isNativeToken)(
    'reads "$id" on chain $chainId as the coin: $expected',
    ({ chainId, id, expected }) => {
      expect(isNativeToken(chainId, id)).toBe(expected);
    },
  );

  it('uses https explorers only', () => {
    for (const chain of chains) {
      if ('explorer' in chain) expect(new URL(chain.explorer).protocol).toBe('https:');
    }
  });
});

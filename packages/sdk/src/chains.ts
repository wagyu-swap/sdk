// The chains an order can reference, so callers can write `CHAINS.bitcoin.id` instead of 20000000000001: the swap
// chains, Hyperliquid (for the bridge), and chains that only older orders use (Zcash, Sui). The API remains the source
// of truth: `wagyu.swaps.assets()` returns the chains swaps support today, and every method also accepts a plain chain
// id, so a newly added chain works before this table lists it. The data is sdk-tables.json, which both SDKs generate
// from (src/generated/tables.ts here).

import * as tables from './generated/tables.ts';

/** A chain's address format. Chains of the same family share address formats (every EVM chain, for example). */
export type AddressFamily = 'evm' | 'solana' | 'bitcoin' | 'monero' | 'tron' | 'sui' | 'zcash';

/** What the SDK knows about a chain. */
export interface Chain {
  /** The id every asset carries (`Asset.chainId`). */
  readonly id: number;
  /** The chain's `key` in `wagyu.swaps.assets()`. */
  readonly key: string;
  /** The chain's display name, as the API spells it. */
  readonly name: string;
  /** The symbol of the chain's native (gas) asset. */
  readonly nativeSymbol: string;
  /** The chain's address format. */
  readonly addressFamily: AddressFamily;
  /** The block explorer's transaction URL prefix: the page for hash `h` is `explorer + h`. Absent when none is known. */
  readonly explorer?: string | undefined;
  /** The native asset's token id (`Asset.token`), when the SDK knows it. */
  readonly nativeToken?: string | undefined;
  /** The native asset's decimals, when the SDK knows them. */
  readonly nativeDecimals?: number | undefined;
}

export { CHAINS } from './generated/tables.ts';

/** The name of a chain in {@link CHAINS}. */
export type ChainName = keyof typeof tables.CHAINS;

// Typing `chain` as Chain also checks every row of CHAINS against the interface.
const BY_ID: ReadonlyMap<number, Chain> = new Map(
  Object.values(tables.CHAINS).map((chain: Chain) => [chain.id, chain]),
);

/**
 * The chain with this id, or `undefined` when the SDK does not know it (for example, a chain added after this release).
 *
 * @example
 * ```ts
 * const chainId = order.recipient?.chainId;
 * const name = chainId == null ? undefined : chainById(chainId)?.name; // 'Monero' for a payout in XMR
 * ```
 */
export function chainById(id: number): Chain | undefined {
  return BY_ID.get(id);
}

/** The ids the API accepts for an EVM chain's own coin (ETH, BNB…), lower-case: `native` and the two sentinels. */
const EVM_NATIVE_TOKENS: ReadonlySet<string> = new Set(tables.EVM_NATIVE_TOKENS);

/** Chains whose coin id is a word (`XMR`, `ZEC`, `bitcoin`), which the API reads in any case. */
const WORD_COIN_FAMILIES: ReadonlySet<AddressFamily> = new Set(tables.WORD_COIN_FAMILIES);

/**
 * Whether `token` names the chain's own coin rather than a token contract. On an EVM chain the API accepts three ids
 * for it, and `wagyu.swaps.assets()` may list either address: `native`, `0x0000…0000` and `0xEeee…EEeE`, in any case.
 * On another chain, `native` or the id the SDK knows ({@link Chain.nativeToken}). A chain whose coin the SDK does not
 * know (Hyperliquid, Arc) answers `false`; a chain the SDK does not know at all is read as EVM.
 *
 * @example
 * ```ts
 * isNativeToken(CHAINS.arbitrum.id, '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'); // true
 * isNativeToken(CHAINS.arbitrum.id, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'); // false: USDC
 * ```
 */
export function isNativeToken(chainId: number, token: string): boolean {
  const id = token.trim();
  const lower = id.toLowerCase();
  const chain = chainById(chainId);
  if (chain === undefined) return EVM_NATIVE_TOKENS.has(lower);
  if (chain.nativeToken === undefined) return false;
  if (chain.addressFamily === 'evm') return EVM_NATIVE_TOKENS.has(lower);
  if (lower === 'native') return true;
  return WORD_COIN_FAMILIES.has(chain.addressFamily)
    ? lower === chain.nativeToken.toLowerCase()
    : id === chain.nativeToken;
}

/**
 * Explorers for chains a route can pass through without being a swap source or destination: a `routing` step can
 * reference them.
 */
const ROUTE_EXPLORERS: ReadonlyMap<number, string> = new Map(tables.ROUTE_EXPLORERS);

/**
 * The block explorer URL of a transaction, or `undefined` when the SDK knows no explorer for the chain. Covers every
 * chain in {@link CHAINS} that has an explorer, plus chains a route can pass through (Optimism, Polygon, Avalanche).
 *
 * @example
 * ```ts
 * transactionUrl(CHAINS.monero.id, payoutTxHash); // 'https://xmrchain.net/tx/<payoutTxHash>'
 * transactionUrl(CHAINS.zcash.id, payoutTxHash); // undefined: no explorer known for Zcash
 * ```
 */
export function transactionUrl(chainId: number, txHash: string): string | undefined {
  const explorer = chainById(chainId)?.explorer ?? ROUTE_EXPLORERS.get(chainId);
  return explorer === undefined ? undefined : `${explorer}${encodeURIComponent(txHash)}`;
}

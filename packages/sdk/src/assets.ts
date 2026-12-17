// What the SDK knows about assets: each chain's native asset, the bridge's coins and wrapped tokens, and a per-client
// cache of tokens the API has described.

import { CHAINS, type Chain, type ChainName, chainById } from './chains.ts';
import type { BridgeAssetKey } from './generated/schemas.ts';
import { BRIDGE_ASSETS } from './generated/tables.ts';
import type { Asset } from './model.ts';

/** A chain's native asset, when the SDK knows its token id and decimals. */
export function nativeAsset(chainId: number): Asset | undefined {
  const chain: Chain | undefined = chainById(chainId);
  if (chain?.nativeToken === undefined || chain.nativeDecimals === undefined) return undefined;
  return { chainId, token: chain.nativeToken, symbol: chain.nativeSymbol, decimals: chain.nativeDecimals };
}

/** The chain a request names: its name in `CHAINS`, its API key, or its id. `undefined` when the SDK does not know it. */
export function findChain(chain: ChainName | (string & {}) | number): Chain | undefined {
  return typeof chain === 'number' ? chainById(chain) : BY_NAME.get(normalName(String(chain)));
}

/** A chain's id from its name in `CHAINS`, its API key, or its id. */
export function chainIdOf(chain: ChainName | (string & {}) | number): number {
  if (typeof chain === 'number') return chain;
  const known = BY_NAME.get(normalName(chain));
  if (known === undefined) {
    throw new TypeError(
      `unknown chain "${String(chain)}": use one of ${Object.keys(CHAINS).join(', ')}, or a chain id`,
    );
  }
  return known.id;
}

/** A chain name without case, `_` or `-`: `hyperEvm`, `hyper_evm` and `HyperEVM` are the same name. */
function normalName(name: string): string {
  return name.trim().toLowerCase().replaceAll(/[_-]/g, '');
}

/** Every chain by its name in `CHAINS` and by its API key (`'arb'`, as returned by `wagyu.swaps.assets()`). */
const BY_NAME: ReadonlyMap<string, Chain> = new Map(
  Object.entries<Chain>(CHAINS).flatMap(([name, chain]) => [
    [normalName(chain.key), chain],
    [normalName(name), chain],
  ]),
);

/** A coin by its symbol, on the first chain in `CHAINS` whose native coin it is (`ETH` is Ether on Ethereum). */
export function coinBySymbol(symbol: string): Asset | undefined {
  const wanted = symbol.trim().toUpperCase();
  for (const chain of Object.values<Chain>(CHAINS)) {
    if (chain.nativeSymbol.toUpperCase() !== wanted) continue;
    const coin = nativeAsset(chain.id);
    if (coin) return coin;
  }
  return undefined;
}

/** The chain of the coin behind each bridge asset key. */
const BRIDGE_NATIVE: ReadonlyMap<string, number> = new Map<BridgeAssetKey, number>(
  BRIDGE_ASSETS.map(({ key, chain }) => [key, CHAINS[chain].id]),
);

/** The wrapped token's symbol on Hyperliquid, when it is not the key in uppercase. */
const BRIDGE_WRAPPED_SYMBOL: ReadonlyMap<string, string> = new Map(
  BRIDGE_ASSETS.flatMap((asset) => ('wrappedSymbol' in asset ? [[asset.key, asset.wrappedSymbol]] : [])),
);

/** Whether this SDK version knows a bridge asset key. */
function isBridgeAssetKey(key: string): key is BridgeAssetKey {
  return BRIDGE_NATIVE.has(key);
}

/** A bridge asset key from a request, lowercased. Throws for a key this SDK version does not know. */
export function bridgeAssetKey(asset: string): BridgeAssetKey {
  const key = asset.trim().toLowerCase();
  if (!isBridgeAssetKey(key)) {
    throw new TypeError(`unknown bridge asset "${asset}": wagyu.bridges.assets() lists the assets the bridge offers`);
  }
  return key;
}

/**
 * A bridge asset key the API states, as this SDK version knows it (lower-case: `XMR` is `xmr`), or `undefined` for a
 * key it does not know, or a value that is not a string.
 */
export function knownBridgeKey(asset: unknown): BridgeAssetKey | undefined {
  if (typeof asset !== 'string') return undefined;
  const key = asset.trim().toLowerCase();
  return isBridgeAssetKey(key) ? key : undefined;
}

/**
 * A bridge asset's coin and its wrapped token on Hyperliquid (in the coin's units), or `undefined` for a key this SDK
 * version does not know (or a value that is not a string): its decimals are never guessed. Keys match in any case
 * (`XMR` is `xmr`). `wrappedSymbol` overrides the wrapped token's symbol when the API states it.
 */
export function bridgeAssets(
  asset: unknown,
  wrappedSymbol?: string | null,
): { native: Asset; wrapped: Asset } | undefined {
  const key = knownBridgeKey(asset);
  if (key === undefined) return undefined;
  const chainId = BRIDGE_NATIVE.get(key);
  const native = chainId === undefined ? undefined : nativeAsset(chainId);
  if (native === undefined) return undefined;
  const symbol = wrappedSymbol ?? BRIDGE_WRAPPED_SYMBOL.get(key) ?? key.toUpperCase();
  return { native, wrapped: { chainId: CHAINS.hyperliquid.id, token: symbol, symbol, decimals: native.decimals } };
}

/** Tokens the API has described, by chain and token, so a request can use their decimals. */
export class TokenCache {
  readonly #tokens = new Map<string, Asset>();
  readonly #names = new Map<string, Asset>();

  static #key(chainId: number, token: string): string {
    return `${chainId}:${token.startsWith('0x') ? token.toLowerCase() : token}`;
  }

  /** Stores tokens the API described. */
  remember(assets: Iterable<Asset>): void {
    for (const { chainId, token, symbol, decimals } of assets) {
      this.#tokens.set(TokenCache.#key(chainId, token), { chainId, token, symbol, decimals });
    }
  }

  /**
   * Remembers the token a symbol named on a chain, once a search found exactly one. Per side of a swap: the API lists
   * the tokens a swap can send and pay out separately, so a symbol can name a different token on each side.
   */
  name(chainId: number, direction: 'from' | 'to', symbol: string, asset: Asset): void {
    this.#names.set(`${direction}:${chainId}:${symbol}`, asset);
  }

  /** The token a symbol named earlier on this chain and side, if any. */
  named(chainId: number, direction: 'from' | 'to', symbol: string): Asset | undefined {
    return this.#names.get(`${direction}:${chainId}:${symbol}`);
  }

  /** A known asset: the chain's native asset, or a token the API described earlier. */
  known(chainId: number, token: string): Asset | undefined {
    const native = nativeAsset(chainId);
    if (native && native.token.toLowerCase() === token.toLowerCase()) return native;
    return this.#tokens.get(TokenCache.#key(chainId, token));
  }
}

import { accessCall, type OrderRef, type OwnedOrderRef, type OwnerAccess } from './access.ts';
import {
  toBridgeAssets,
  toBridgeQuote,
  toBridgeTerms,
  toCreatedBridge,
  toCreatedSwap,
  toDailyStats,
  toFillPage,
  toLeaderboard,
  toNodes,
  toOrder,
  toOrderPage,
  toOrderReview,
  toPointsBalance,
  toRecentOrders,
  toRouteStats,
  toSavedRefundAddress,
  toSwapAssets,
  toSwapQuote,
  toSwapTerms,
  toTokenPage,
} from './adapt.ts';
import { bridgeAssetKey, bridgeAssets, chainIdOf, coinBySymbol, nativeAsset, type TokenCache } from './assets.ts';
import type { ChainName } from './chains.ts';
import {
  isWagyuApiError,
  WagyuApiError,
  WagyuDepositAddressError,
  WagyuError,
  WagyuReadBackError,
  WagyuTokenError,
} from './errors.ts';
import type {
  CreateBridgeRequest as WireCreateBridgeRequest,
  CreateSwapRequest as WireCreateSwapRequest,
  OrderReviewRequest as WireOrderReviewRequest,
  SwapQuoteRequest as WireSwapQuoteRequest,
} from './generated/schemas.ts';
import type {
  AmountInput,
  Asset,
  AssetInput,
  BridgeAsset,
  BridgeTerms,
  CreatedOrder,
  DailyStats,
  Deposit,
  Fill,
  LeaderboardEntry,
  Order,
  OrderReview,
  OrderSummary,
  OrderType,
  Page,
  PointsBalance,
  Quote,
  RecentOrder,
  RefundAddressSetOrder,
  RouteStats,
  SwapChain,
  SwapTerms,
  Token,
} from './model.ts';
import { bpsToPercent } from './money.ts';
import type { Follower, Realtime } from './realtime.ts';
import type { OperationId, RequestOptions, Transport } from './transport.ts';
import { toAtomic } from './units.ts';
import { type WaitOptions, type WatchOptions, watchOrder } from './watch.ts';

/** A swap quote's request. Give `amount` (what is sent) or `toAmount` (what must arrive). */
export interface SwapQuoteRequest {
  /** The asset sent: `'BTC'`, `{ chain: 'arbitrum', token: 'USDC' }`, or any asset the SDK returned. */
  readonly from: AssetInput;
  /** The asset received, in any of the forms `from` accepts. */
  readonly to: AssetInput;
  /** The exact amount sent, in `from`: a decimal string such as `'0.01'`, or a `bigint` in atomic units. */
  readonly amount?: AmountInput | undefined;
  /**
   * The exact amount received, in `to`: a decimal string such as `'1.5'`, or a `bigint` in atomic units. Orders are
   * created for the amount sent, so pass `amount: BigInt(quote.from.atomic)` to `swaps.create`. The API may reject it
   * with `invalid_request` when it cannot compute the quote in time (mostly with Bitcoin as the source); quote by
   * `amount` instead.
   */
  readonly toAmount?: AmountInput | undefined;
  /** The payout address, when known: some routes price differently per recipient. */
  readonly recipient?: string | undefined;
  /** Your integrator fee in basis points (50 is 0.5%), on top of Wagyu's. Needs an integrator key. */
  readonly integratorFeeBps?: number | undefined;
  /**
   * The shares, in basis points, a split create will give its addresses (summing to 10,000, each at least 100): the
   * quote then states `payees.expected`, `to` split by them, and `minimumUsd` the split's minimum. See
   * {@link SplitSwapCreateRequest}.
   */
  readonly payeeSharesBps?: readonly number[] | undefined;
}

/** An address a split swap pays, and its share of the output in basis points (10,000 is all of it; at least 100). */
export interface PayeeShare {
  /** The payout address, on the chain of `to`. */
  readonly address: string;
  /** Its share of the output, in basis points: an integer of at least 100 (1%). The shares sum to 10,000. */
  readonly shareBps: number;
}

/** What every swap create states, whether it pays one address or splits the output. */
interface SwapCreateFields {
  /** The asset the customer sends: `'BTC'`, `{ chain: 'arbitrum', token: 'USDC' }`, or any asset the SDK returned. */
  readonly from: AssetInput;
  /** The asset the customer receives, in any of the forms `from` accepts. */
  readonly to: AssetInput;
  /** The amount the customer sends, in `from`: a decimal string such as `'0.01'`, or a `bigint` in atomic units. */
  readonly amount: AmountInput;
  /**
   * The refund address, on the chain of `from`. Only for a source with no on-chain sender to refund: today Monero.
   * Leave it out for every other source: a refund goes back to the wallet that paid, and the API refuses the field
   * with a `WagyuApiError` (`invalid_request`). A Monero order created without one asks for it
   * (`nextAction: 'refund_address'`) before refunding.
   */
  readonly refundAddress?: string | undefined;
  readonly integratorFeeBps?: number | undefined;
  /** Your own session id for the order. Needs an integrator key. */
  readonly sessionId?: string | undefined;
  /**
   * Pay the output at a random time within this many seconds once the swap has run, instead of as soon as it can be:
   * one of the quote's `delivery.windowsSeconds`, only where the quote offers `delivery` (toward a token, only with a
   * split: see `SwapPayoutDelivery.splitWindowsSeconds`). The windows offered do not overlap: a window pays between
   * the next-shorter one offered and itself (the shortest from 0), so choosing 1800 where `[900, 1800]` is offered pays
   * between 15 and 30 minutes. A split order pays each address at its own time within the window.
   */
  readonly deliveryWindowSeconds?: number | undefined;
  /**
   * Delete the order automatically about 10 minutes after it is finished, as `wagyu.orders.delete` would: it leaves
   * its session's order list, every read of it (with its session or its recipient) is refused, and nothing more can be
   * asked of it. An order still held for a check is deleted once the check ends. Default `false`. A read with the
   * owner session states it as `order.autoDelete`.
   */
  readonly autoDelete?: boolean | undefined;
}

/** A request to create a swap order that pays one address. */
export interface SwapCreateRequest extends SwapCreateFields {
  /** The payout address, on the chain of `to`. */
  readonly recipient: string;
  /** Not with `recipient`: see {@link SplitSwapCreateRequest}. */
  readonly payees?: undefined;
}

/**
 * A request to create a swap order that splits its output between several addresses, each with its share. Only where
 * the quote's `payees.maxCount` is more than 1 (a swap paying out XMR from any source but XMR, and XMR to a token where
 * `wagyu.swaps.terms()` lists the pair and the token in `payoutOptions`), with at most that many distinct addresses: on
 * Monero, standard addresses or subaddresses (an integrated address can only be paid alone). A split the route refuses
 * throws (see {@link WagyuApiError.maxPayees}). The minimum is the source chain's divided by the smallest share: quote with
 * the same `payeeSharesBps` to see it. A split order has no coinflip bonus.
 */
export interface SplitSwapCreateRequest extends SwapCreateFields {
  /** The addresses and their shares, in order: a position in the order's `payees` is an index here. */
  readonly payees: readonly PayeeShare[];
  /** Not with `payees`: see {@link SwapCreateRequest}. */
  readonly recipient?: undefined;
}

/** Options for `wagyu.orders.setPayoutAddress`. */
export interface PayoutAddressOptions extends RequestOptions {
  /**
   * On an order split between addresses: the position in `payees` of the address replaced, as the order names it
   * (`payoutAddressPosition`). The API refuses another position with a `conflict`, so a stale read never replaces the
   * wrong address. Without it, the API replaces the address the order waits on.
   */
  readonly position?: number | null | undefined;
}

/** A request to quote a bridge amount. */
export interface BridgeQuoteRequest {
  /** The bridge asset's key, as listed by `wagyu.bridges.assets()`: `'xmr'`. Unknown keys throw a `TypeError`. */
  readonly asset: string;
  /** `deposit`: the coin to its wrapped token. `withdraw`: the wrapped token back to the coin. */
  readonly direction: 'deposit' | 'withdraw';
  /** The amount sent: a decimal string such as `'10'`, or a `bigint` in atomic units. */
  readonly amount: AmountInput;
  /**
   * Withdrawals only: the address that will send the wrapped token. The quote then applies that address's fee,
   * including a market maker's waiver, which holds only when this one address sends all of the withdrawal's tokens.
   */
  readonly senderAddress?: string | undefined;
}

/** A request to create a bridge order. */
export interface BridgeCreateRequest {
  readonly asset: string;
  readonly direction: 'deposit' | 'withdraw';
  /** The payout address: on the wrapped token's chain for a deposit, on the coin's chain for a withdrawal. */
  readonly recipient: string;
  /**
   * Deposits only: the refund address on the coin's chain, so a refund does not wait for one. A withdrawal is refunded
   * to the Hyperliquid address that sent the wrapped token, and the API refuses the field there.
   */
  readonly refundAddress?: string | undefined;
  /** Withdrawals only: the address you will send the wrapped token from. A hint: the fee follows the verified sender. */
  readonly senderAddress?: string | undefined;
  readonly sessionId?: string | undefined;
}

/** Pagination options. */
export interface ListQuery {
  /** Where to start: the `nextCursor` of a previous page. */
  readonly cursor?: string | null | undefined;
  /** Items per page. */
  readonly limit?: number | undefined;
}

/** Token search filters. */
export interface TokenQuery extends ListQuery {
  /** `from` (default): tokens a swap can send. `to`: tokens a swap can pay out. */
  readonly direction?: 'from' | 'to' | undefined;
  readonly chain?: ChainName | (string & {}) | number | undefined;
  /** Free text: symbol, name or address. */
  readonly q?: string | undefined;
}

/** Options for listing a session's orders. */
export interface OrderListQuery extends ListQuery, OwnerAccess {}

/** A review of a completed order. Each rating is an integer from 1 (worst) to 5 (best). */
export interface OrderReviewInput {
  /** How fast the order settled. */
  readonly speed: number;
  /** How good the rate felt. */
  readonly rate: number;
  /** The overall experience. */
  readonly experience: number;
  /** Free-text feedback, at most 500 characters. */
  readonly comment?: string | undefined;
}

/**
 * A paginated list: `await` it for one page (`{ data, nextCursor }`), or iterate it with `for await` to get every item,
 * fetching pages as needed.
 *
 * @example
 * ```ts
 * const page = await wagyu.swaps.tokens({ q: 'usdt' });
 * for await (const token of wagyu.swaps.tokens({ q: 'usdt' })) console.log(token.symbol, token.chainId);
 * ```
 */
export type PagePromise<Item> = Promise<Page<Item>> & AsyncIterable<Item>;

/**
 * A paginated list over `read`, starting at `cursor`. The first page is requested immediately; a list that is not
 * awaited or iterated right away never raises an unhandled rejection: its error reaches whoever awaits it later.
 */
function pagePromise<Item>(
  read: (cursor: string | null) => Promise<Page<Item>>,
  cursor: string | null,
): PagePromise<Item> {
  const first = read(cursor);
  // Marks the rejection as handled. The caller still gets `first` itself, which rejects as usual when awaited.
  first.catch(() => undefined);
  async function* items(): AsyncGenerator<Item, void, undefined> {
    let page = await first;
    yield* page.data;
    while (page.nextCursor !== null) {
      page = await read(page.nextCursor);
      yield* page.data;
    }
  }
  return Object.assign(first, { [Symbol.asyncIterator]: items });
}

/**
 * The options for the requests a method makes besides the one it is named for (token lookups, a read-back): without
 * the call's `headers` and `integratorKey`, which belong to that one request.
 */
function forOtherRequests(options: RequestOptions | undefined): RequestOptions | undefined {
  if (options === undefined) return undefined;
  const { headers: _headers, integratorKey: _integratorKey, ...rest } = options;
  return rest;
}

/** Whether two token identifiers are the same token: EVM addresses compare case-insensitively, others exactly. */
function sameToken(a: string, b: string): boolean {
  return a.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * @internal The product of each order id seen in a create or a read, so the next read uses the right route. Keeps the
 * most recently used {@link OrderTypes.MAX} ids.
 */
export class OrderTypes {
  static readonly MAX = 1000;
  readonly #types = new Map<string, OrderType>();

  get(id: string): OrderType | undefined {
    const type = this.#types.get(id);
    if (type !== undefined) this.set(id, type);
    return type;
  }

  set(id: string, type: OrderType): void {
    this.#types.delete(id);
    this.#types.set(id, type);
    if (this.#types.size > OrderTypes.MAX) {
      const oldest = this.#types.keys().next();
      if (!oldest.done) this.#types.delete(oldest.value);
    }
  }

  delete(id: string): void {
    this.#types.delete(id);
  }

  get size(): number {
    return this.#types.size;
  }
}

/** Where a swap create pays: one address, or several with their shares. Exactly one, before any request is made. */
function payoutOf(
  request: SwapCreateRequest | SplitSwapCreateRequest,
): { toAddress: string } | { payees: { address: string; shareBps: number }[] } {
  if (request.payees === undefined && request.recipient !== undefined) return { toAddress: request.recipient };
  if (request.payees !== undefined && request.recipient === undefined) {
    return { payees: request.payees.map(({ address, shareBps }) => ({ address, shareBps })) };
  }
  throw new TypeError('give exactly one of recipient (one address) or payees (a split between several)');
}

/** Which amount of a swap quote is exact: the amount sent or the amount received. */
interface ExactAmount {
  readonly side: 'from' | 'to';
  readonly amount: AmountInput;
}

function exactAmount(request: SwapQuoteRequest): ExactAmount {
  if (request.amount !== undefined && request.toAmount === undefined) return { side: 'from', amount: request.amount };
  if (request.toAmount !== undefined && request.amount === undefined) return { side: 'to', amount: request.toAmount };
  throw new TypeError('give exactly one of amount (what is sent) or toAmount (what must arrive)');
}

/** Cross-chain swaps: list assets, quote, create. Follow the order with `wagyu.orders`. */
export class Swaps {
  readonly #transport: Transport;
  readonly #tokens: TokenCache;
  readonly #types: OrderTypes;

  /** @internal */
  constructor(transport: Transport, tokens: TokenCache, types: OrderTypes) {
    this.#transport = transport;
    this.#tokens = tokens;
    this.#types = types;
  }

  /**
   * Quotes a swap. Free, moves no funds, and retried on rate limits and outages.
   *
   * `payeeSharesBps` are the shares, in basis points, a split create will give its addresses (summing to 10,000, each at
   * least 100): the quote then states `payees.expected`, `to` split by them, and `minimumUsd` the split's minimum.
   * `quote.payees.maxCount` says how many addresses the route may pay, and `quote.delivery` the payout delays it offers.
   * A split the route refuses throws a {@link WagyuApiError} (see {@link WagyuApiError.maxPayees}).
   *
   * @example
   * ```ts
   * const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
   * console.log(quote.to?.formatted, 'XMR', quote.feeBps, 'bps');
   * ```
   * @throws WagyuTokenError when `from` or `to` names no token on its chain, or several.
   */
  async quote(request: SwapQuoteRequest, options?: RequestOptions): Promise<Quote> {
    const exact = exactAmount(request);
    const lookup = forOtherRequests(options);
    const [from, to] = await Promise.all([
      this.#resolve(request.from, 'from', lookup),
      this.#resolve(request.to, 'to', lookup),
    ]);
    const amounts =
      exact.side === 'from'
        ? { fromAmount: toAtomic(exact.amount, from.decimals) }
        : { toAmount: toAtomic(exact.amount, to.decimals, 'toAmount') };
    const body = {
      fromChainId: from.chainId,
      fromToken: from.token,
      toChainId: to.chainId,
      toToken: to.token,
      ...amounts,
      ...(request.recipient === undefined ? {} : { toAddress: request.recipient }),
      ...(request.integratorFeeBps === undefined
        ? {}
        : { integratorFeePercent: bpsToPercent(request.integratorFeeBps) }),
      ...(request.payeeSharesBps === undefined ? {} : { payeeSharesBps: [...request.payeeSharesBps] }),
    } satisfies WireSwapQuoteRequest;
    return this.#transport.read('quoteSwap', (quote) => toSwapQuote(quote, from, to, amounts), { body }, options);
  }

  /**
   * Creates a swap order. `order.deposit` says where to send the funds. Keep `order.sessionId` private: it is the only
   * credential that can act on the order. Sent once: never retried, since the API has no idempotency key and retrying
   * after a timeout could open a second order. When it fails with `outcomeUnknown`, or is aborted through `signal`
   * after it was sent, the order may exist: look for it with `wagyu.orders.list({ sessionId })` before creating again.
   *
   * Give `recipient` to pay one address, or `payees` to split the output between several (see
   * {@link SplitSwapCreateRequest}); `deliveryWindowSeconds` pays at a random time within a window the quote offers;
   * `autoDelete` deletes the order about 10 minutes after it is finished.
   *
   * @example
   * ```ts
   * const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: moneroAddress });
   * console.log(`Send ${order.deposit.amount?.formatted} BTC to ${order.deposit.address}`);
   * const done = await wagyu.orders.wait(order);
   * ```
   * @throws TypeError when the request gives both or neither of `recipient` and `payees`; nothing was sent.
   * @throws WagyuTokenError when `from` or `to` names no token on its chain, or several; nothing was created.
   */
  async create(request: SwapCreateRequest | SplitSwapCreateRequest, options?: RequestOptions): Promise<CreatedOrder> {
    const payout = payoutOf(request);
    const lookup = forOtherRequests(options);
    const [from, to] = await Promise.all([
      this.#resolve(request.from, 'from', lookup),
      this.#resolve(request.to, 'to', lookup),
    ]);
    const body = {
      fromChainId: from.chainId,
      fromToken: from.token,
      toChainId: to.chainId,
      toToken: to.token,
      fromAmount: toAtomic(request.amount, from.decimals),
      ...payout,
      ...(request.refundAddress === undefined ? {} : { refundAddress: request.refundAddress }),
      ...(request.deliveryWindowSeconds === undefined
        ? {}
        : { delivery: { windowSeconds: request.deliveryWindowSeconds } }),
      ...(request.autoDelete === undefined ? {} : { autoDelete: request.autoDelete }),
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.integratorFeeBps === undefined
        ? {}
        : { integratorFeePercent: bpsToPercent(request.integratorFeeBps) }),
    } satisfies WireCreateSwapRequest;
    const order = await this.#transport.read(
      'createSwapOrder',
      (created) =>
        toCreatedSwap(
          created,
          request.refundAddress ?? null,
          request.deliveryWindowSeconds ?? null,
          request.autoDelete ?? false,
        ),
      { body },
      options,
    );
    this.#types.set(order.id, order.type);
    return order;
  }

  /** The chains swaps run on, and the featured tokens. */
  async assets(options?: RequestOptions): Promise<{ chains: SwapChain[]; featured: Token[] }> {
    const assets = await this.#transport.read('getSwapAssets', toSwapAssets, {}, options);
    this.#tokens.remember(assets.featured);
    return assets;
  }

  /**
   * The tokens a swap can send (or, with `direction: 'to'`, pay out). `await` it for one page, or iterate it with
   * `for await` to get every match.
   *
   * @example
   * ```ts
   * for await (const token of wagyu.swaps.tokens({ q: 'usdt' })) console.log(token.chainId, token.symbol, token.token);
   * ```
   */
  tokens(query?: TokenQuery, options?: RequestOptions): PagePromise<Token> {
    const { chain, direction = 'from', q, limit, cursor = null } = query ?? {};
    return pagePromise(async (page) => {
      const chainId = chain === undefined ? undefined : chainIdOf(chain);
      const tokens = await this.#transport.read(
        'getSwapAssetTokens',
        toTokenPage,
        { query: { direction, chainId, q, limit, offset: page ? Number(page) : undefined } },
        options,
      );
      this.#tokens.remember(tokens.data);
      return tokens;
    }, cursor);
  }

  /**
   * The swap rules: deposit window, per-chain minimum and confirmations, the maximum integrator fee, and the payout
   * options of each pair (`payoutOptions`: how many addresses a split may pay, the output tokens it may pay, its delays).
   */
  async terms(options?: RequestOptions): Promise<SwapTerms> {
    return this.#transport.read('getSwapTerms', toSwapTerms, {}, options);
  }

  /**
   * Recently completed swaps, as a public feed shows them: no customer, and no order to open (`key` is a
   * row key, not an order id). Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * for (const row of await wagyu.swaps.recent()) console.log(row.key, row.from.symbol, row.to.symbol);
   * ```
   * @throws WagyuApiError when the API refuses the read; WagyuConnectionError when no response arrives.
   */
  async recent(options?: RequestOptions): Promise<RecentOrder[]> {
    return this.#transport.read('getRecentSwaps', toRecentOrders, {}, options);
  }

  /**
   * How long each swap route took over the last `windowDays` days: the median seconds from the detected deposit to
   * the order's last processing step, per pair of assets. Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * const { routes } = await wagyu.swaps.routeStats();
   * const route = routes.find((each) => each.medianSeconds !== null);
   * if (route) await wagyu.swaps.quote({ from: route.from, to: route.to, amount: '1' });
   * ```
   * @throws WagyuApiError when the API refuses the read; WagyuConnectionError when no response arrives.
   */
  async routeStats(options?: RequestOptions): Promise<RouteStats> {
    return this.#transport.read('getSwapRouteStats', toRouteStats, {}, options);
  }

  /** The asset a request names, with its decimals. */
  async #resolve(input: AssetInput, direction: 'from' | 'to', options?: RequestOptions): Promise<Asset> {
    if (typeof input === 'string') {
      const coin = coinBySymbol(input);
      if (coin) return coin;
      throw new TypeError(
        `"${input}" is not a coin the SDK knows by symbol: name its chain, as in { chain: 'ethereum', token: '${input}' }`,
      );
    }
    if (typeof input !== 'object' || input === null) {
      throw new TypeError(`${direction} must be a coin symbol ('BTC'), { chain, token }, or an asset the SDK returned`);
    }
    // Decimals always come from the API (or this client's cache of it), never from the caller's object.
    if ('chainId' in input) return this.#lookup(input.chainId, input.token, direction, options);
    const chainId = chainIdOf(input.chain);
    const coin = nativeAsset(chainId);
    if (input.token === undefined) {
      if (coin) return coin;
      throw new TypeError(`name the token on chain ${String(input.chain)}: the SDK does not know its native coin`);
    }
    const token = input.token;
    if (coin && (coin.symbol.toUpperCase() === token.toUpperCase() || sameToken(coin.token, token))) return coin;
    return this.#lookup(chainId, token, direction, options);
  }

  /** A token by address or symbol, from the cache or looked up through the API. */
  async #lookup(chainId: number, token: string, direction: 'from' | 'to', options?: RequestOptions): Promise<Asset> {
    const known = this.#tokens.known(chainId, token) ?? this.#tokens.named(chainId, direction, token);
    if (known) return known;
    const { data } = await this.tokens({ direction, chain: chainId, q: token, limit: 50 }, options);
    const asset = ({ chainId: id, token: address, symbol, decimals }: Token): Asset => ({
      chainId: id,
      token: address,
      symbol,
      decimals,
    });
    const byAddress = data.find((each) => each.chainId === chainId && sameToken(each.token, token));
    if (byAddress) return asset(byAddress);
    // Prefer the exact spelling of a symbol: impostor tokens often copy it in another case ("Usdt").
    const onChain = data.filter((each) => each.chainId === chainId);
    const exact = onChain.filter((each) => each.symbol === token);
    const matches =
      exact.length > 0 ? exact : onChain.filter((each) => each.symbol.toUpperCase() === token.toUpperCase());
    const bySymbol = [...new Map(matches.map((each) => [each.token, each])).values()];
    const [only, ...others] = bySymbol;
    if (only && others.length === 0) {
      // The next request naming the same symbol on this chain, on the same side of a swap, skips the search.
      this.#tokens.name(chainId, direction, token, asset(only));
      return asset(only);
    }
    const query = { chainId, query: token, direction };
    if (only) {
      const addresses = bySymbol.map((each) => each.token).join(', ');
      throw new WagyuTokenError(
        `"${token}" names ${bySymbol.length} tokens on chain ${chainId} (${addresses}): pass the address`,
        { reason: 'ambiguous', ...query, candidates: bySymbol },
      );
    }
    throw new WagyuTokenError(
      `no token "${token}" on chain ${chainId} that a swap can ${direction === 'from' ? 'send' : 'pay out'}: search with wagyu.swaps.tokens({ q })`,
      { reason: 'not_found', ...query, candidates: [] },
    );
  }
}

/** The native bridge: a coin to its wrapped token and back. */
export class Bridges {
  readonly #transport: Transport;
  readonly #types: OrderTypes;

  /** @internal */
  constructor(transport: Transport, types: OrderTypes) {
    this.#transport = transport;
    this.#types = types;
  }

  /**
   * Quotes a bridge amount. For a withdrawal, pass `senderAddress`: the quote then applies that address's fee,
   * including a market maker's waiver, which holds only when this one address sends all of the withdrawal's tokens.
   * Throws a `TypeError` for an asset key this SDK version does not know.
   *
   * @example
   * ```ts
   * const quote = await wagyu.bridges.quote({ asset: 'xmr', direction: 'withdraw', amount: '10', senderAddress });
   * console.log(quote.to?.formatted, quote.to?.asset.symbol, 'after', quote.feeBps, 'bps');
   * ```
   */
  async quote(request: BridgeQuoteRequest, options?: RequestOptions): Promise<Quote> {
    const asset = bridgeAssetKey(request.asset);
    const decimals = bridgeAssets(asset)?.native.decimals;
    if (decimals === undefined) throw new TypeError(`the SDK does not know the decimals of bridge asset "${asset}"`);
    const query = {
      asset,
      direction: request.direction,
      amount: toAtomic(request.amount, decimals),
      senderAddress: request.senderAddress,
    };
    return this.#transport.read('quoteBridge', toBridgeQuote, { query }, options);
  }

  /**
   * Creates a bridge order. Sent once: never retried, like `swaps.create`; when it fails with `outcomeUnknown`, or is
   * aborted through `signal` after it was sent, the order may exist: look for it with
   * `wagyu.orders.list({ sessionId })` before creating again. Send funds to `order.deposit.address`; for a withdrawal
   * it can be empty right after creation, so use `wagyu.orders.deposit(order)` to wait for it.
   *
   * Fees follow the address the wrapped tokens actually come from, verified on-chain; `senderAddress` is only a hint.
   * A market maker's fee waiver applies only when a single address sends all of a withdrawal's tokens; tokens from
   * several senders pay the standard fee. Check the fee first with `quote` and the same `senderAddress`.
   */
  async create(request: BridgeCreateRequest, options?: RequestOptions): Promise<CreatedOrder> {
    if (request.direction === 'deposit' && request.senderAddress !== undefined) {
      throw new TypeError('senderAddress applies to a withdrawal only');
    }
    const common = {
      asset: bridgeAssetKey(request.asset),
      toAddress: request.recipient,
      ...(request.refundAddress === undefined ? {} : { refundAddress: request.refundAddress }),
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    };
    const body: WireCreateBridgeRequest =
      request.direction === 'withdraw'
        ? {
            ...common,
            direction: 'withdraw',
            ...(request.senderAddress === undefined ? {} : { senderAddress: request.senderAddress }),
          }
        : { ...common, direction: 'deposit' };
    const order = await this.#transport.read(
      'createBridgeOrder',
      (created) => toCreatedBridge(created, request.refundAddress ?? null),
      { body },
      options,
    );
    this.#types.set(order.id, order.type);
    return order;
  }

  /**
   * The bridge's assets that are open in one direction at least: each coin, its wrapped token, and the fees and
   * minimums in each direction. Lists only the assets this SDK version knows. `terms` lists the closed ones too.
   */
  async assets(options?: RequestOptions): Promise<BridgeAsset[]> {
    return this.#transport.read('getBridgeTerms', toBridgeAssets, {}, options);
  }

  /**
   * The bridge's terms: the deposit and withdrawal fee rates, the flat withdrawal fee and the minimum of each asset key
   * the API states, and each asset row the API lists whose key this SDK version knows, in its order, open or closed
   * (`deposit.enabled`, `withdrawal.enabled`). `assets` is empty when the API lists none, and a key the API lists twice
   * appears twice, as stated: check every row of a key, not the first. Asset keys are lower-case, whatever case the
   * API answers in. Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * const terms = await wagyu.bridges.terms();
   * const xmr = terms.assets.filter((asset) => asset.key === 'xmr');
   * if (!xmr.some((asset) => asset.withdrawal.enabled)) console.log('XMR withdrawals are not open now');
   * ```
   */
  async terms(options?: RequestOptions): Promise<BridgeTerms> {
    return this.#transport.read('getBridgeTerms', toBridgeTerms, {}, options);
  }

  /**
   * Recently completed bridge orders, as a public feed shows them: no customer, and no order to open
   * (`key` is a row key, not an order id). Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * for (const row of await wagyu.bridges.recent()) console.log(row.key, row.from.symbol, '→', row.to.symbol);
   * ```
   * @throws WagyuApiError when the API refuses the read; WagyuConnectionError when no response arrives.
   */
  async recent(options?: RequestOptions): Promise<RecentOrder[]> {
    return this.#transport.read('getRecentBridgeOrders', toRecentOrders, {}, options);
  }
}

const READS = { swap: 'getSwapOrder', bridge: 'getBridgeOrder', coinflip: 'getCoinflipOrder' } as const;

/**
 * Whether an order was read as one of the payees of an order split between addresses: its one payee states no share,
 * which a payee's own read never shows.
 */
function isPayeeRead(order: Order): boolean {
  const [only, ...others] = order.payees;
  return only !== undefined && others.length === 0 && only.shareBps === null;
}

/** The product of an order id, from its prefix. */
function typeFromId(id: string): OrderType {
  if (id.startsWith('cf_')) return 'coinflip';
  if (id.startsWith('dep_') || id.startsWith('wd_')) return 'bridge';
  return 'swap';
}

/** Wagyu points: what an address has earned, and the leaderboard. */
export class Points {
  readonly #transport: Transport;

  /** @internal */
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /**
   * The points an address has earned, its rank, and the volume behind them. Public: no session needed. Retried on rate
   * limits and outages.
   *
   * @example
   * ```ts
   * const balance = await wagyu.points.get(address);
   * console.log(`${balance.total} points, rank ${balance.rank ?? 'unranked'}`);
   * ```
   */
  async get(address: string, options?: RequestOptions): Promise<PointsBalance> {
    return this.#transport.read('getPoints', toPointsBalance, { path: { address } }, options);
  }

  /**
   * The addresses with the most points, first place first: `limit` rows, from 1 to 200 (the API's default is 25).
   * Public: no session needed. Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * for (const entry of await wagyu.points.leaderboard({ limit: 10 })) console.log(entry.rank, entry.total);
   * ```
   * @throws WagyuApiError with `invalid_request` when `limit` is out of range.
   */
  async leaderboard(
    query?: { readonly limit?: number | undefined },
    options?: RequestOptions,
  ): Promise<LeaderboardEntry[]> {
    return this.#transport.read('getPointsLeaderboard', toLeaderboard, { query: { limit: query?.limit } }, options);
  }
}

/** Monero nodes for a self-custody wallet. */
export class Nodes {
  readonly #transport: Transport;

  /** @internal */
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /**
   * The monerod endpoints the API recommends, in order of priority, each as `host:port` or a full URL. Nothing says
   * they are up: try them in order and fail over to the next. Public: no session needed. Retried on outages and rate
   * limits.
   *
   * @example
   * ```ts
   * for (const node of await wagyu.nodes.list()) if (await tryConnect(node)) break; // may be empty
   * ```
   * @throws WagyuApiError when the API refuses the read; WagyuConnectionError when no response arrives.
   */
  async list(options?: RequestOptions): Promise<string[]> {
    return this.#transport.read('listNodes', toNodes, {}, options);
  }
}

/** Protocol statistics. */
export class Stats {
  readonly #transport: Transport;

  /** @internal */
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /**
   * Order counts and volume per UTC day over the last `days` days, from 1 to 365 (the API's default is 14), with the
   * last 24 hours and the totals since the start. Public. Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * const stats = await wagyu.stats.daily({ days: 7 });
   * console.log(`$${stats.last24h.volumeUsd} in the last 24 h`, stats.days.map((day) => day.orders));
   * ```
   * @throws WagyuApiError with `invalid_request` when `days` is out of range.
   */
  async daily(query?: { readonly days?: number | undefined }, options?: RequestOptions): Promise<DailyStats> {
    return this.#transport.read(
      'getProtocolStats',
      toDailyStats,
      { query: { days: query?.days, includeMetadata: 'true' } },
      options,
    );
  }
}

/** Orders of every product: read, follow and act on them. Pass the order returned by `create`, or `{ id, sessionId }`. */
export class Orders {
  readonly #transport: Transport;
  readonly #types: OrderTypes;
  readonly #realtime: Realtime;

  /** @internal */
  constructor(transport: Transport, types: OrderTypes, realtime: Realtime) {
    this.#transport = transport;
    this.#types = types;
    this.#realtime = realtime;
  }

  /**
   * Reads an order of any product. Pass the order returned by `create`, `{ id, sessionId }`, or `{ id, recipient }`
   * for read-only access.
   */
  async get(order: OrderRef, options?: RequestOptions): Promise<Order> {
    const { id } = order;
    const learned = this.#types.get(id);
    const read = (type: OrderType): Promise<Order> =>
      this.#transport.read(READS[type], toOrder, { path: { id }, ...accessCall(order) }, options);
    let result: Order;
    try {
      result = await read(learned ?? typeFromId(id));
    } catch (error) {
      // An id without a prefix is a swap or an older bridge order.
      if (learned !== undefined || typeFromId(id) !== 'swap' || !isWagyuApiError(error, 'not_found')) throw error;
      result = await read('bridge');
    }
    this.#types.set(id, result.type);
    return result;
  }

  /**
   * Follows an order, yielding it whenever what the customer sees changes (its status, stage, next action, notice,
   * deposit address or the amount that arrived, the expected payout, the refund, the failure reason, the rewards'
   * status, a payee's payment or new address, or the delivery time), until it is final or `maxWait` has passed. Polls
   * every 30 s (the API's minimum) and keeps going through
   * network failures, rate limits and outages. An order in a state this SDK version does not know reads as
   * `processing` and is never final: pass `maxWait` to bound the watch.
   *
   * With `realtime: true` and an owned order (the order returned by `create`, or `{ id, sessionId }`), changes also
   * arrive over the API's WebSocket as they happen, while polling continues underneath. Watches of one client share one
   * socket, closed when the last of them ends.
   *
   * @example
   * ```ts
   * for await (const each of wagyu.orders.watch(order)) console.log(each.status, each.stage, each.nextAction);
   * for await (const each of wagyu.orders.watch(order, { realtime: true, signal })) render(each);
   * ```
   */
  watch(order: OrderRef, options?: WatchOptions): AsyncGenerator<Order, void, undefined> {
    const follow = options?.realtime ? (follower: Follower) => this.#realtime.follow(order, follower) : undefined;
    return watchOrder((each) => this.get(order, each), options, follow);
  }

  /**
   * Follows an order until it is final (`completed` or `refunded`) and returns it. With `maxWait`, returns the latest
   * read once that time has passed, so check `final`. Without it, an unpaid order is followed indefinitely: `expired`
   * and `failed` are not final, since a late deposit or a recovery can still settle them.
   *
   * @example
   * ```ts
   * const done = await wagyu.orders.wait(order, { maxWait: 3_600_000, onUpdate: (each) => console.log(each.stage) });
   * if (!done.final) console.log(`still ${done.status} after an hour`);
   * ```
   * @throws WagyuError (the base class, with `operation` null) when the watch ends before the order was read once.
   */
  async wait(order: OrderRef, options?: WaitOptions): Promise<Order> {
    let last: Order | undefined;
    for await (const each of this.watch(order, options)) {
      last = each;
      options?.onUpdate?.(each);
    }
    if (last === undefined) throw new WagyuError(`${order.id} could not be read`);
    return last;
  }

  /**
   * The order's deposit instructions, once the deposit address is ready (right after a bridge withdrawal is created,
   * it can still be empty). Polls every 30 s.
   *
   * @example
   * ```ts
   * const order = await wagyu.bridges.create({ asset: 'xmr', direction: 'withdraw', recipient: moneroAddress });
   * const { address } = await wagyu.orders.deposit(order);
   * ```
   * @throws WagyuDepositAddressError with `order_ended` when the order ends or expires first (never send to it), or
   *   `max_wait` when `maxWait` passes before the address is ready.
   * @throws WagyuError (the base class, with `operation` null) on a payee's own read of an order split between
   *   addresses (`{ id, recipient }` with one of its payees): it never shows the deposit, which is the payer's.
   */
  async deposit(order: OrderRef, options?: WatchOptions): Promise<Deposit & { address: string }> {
    let last: Order | null = null;
    const owned = accessCall(order).sessionId !== undefined;
    // A watch yields every change of the deposit address and the status, which is all this needs to see.
    for await (const current of this.watch(order, options)) {
      last = current;
      // The status first: an order that ended can still show its old address, and nothing sent to it is credited.
      if (current.final || current.status === 'failed' || current.status === 'expired') {
        throw new WagyuDepositAddressError(`${order.id} is ${current.status}: do not send to its deposit address`, {
          reason: 'order_ended',
          order: current,
        });
      }
      const { address } = current.deposit;
      if (address !== null) return { ...current.deposit, address };
      if (!owned && isPayeeRead(current)) {
        throw new WagyuError(`${order.id} is read as one of its payees: only the payer's session shows its deposit`);
      }
    }
    throw new WagyuDepositAddressError(
      `the deposit address of ${order.id} was not ready within ${options?.maxWait} ms`,
      { reason: 'max_wait', order: last },
    );
  }

  /**
   * The orders a session owns, most recent first. `await` it for one page, or iterate it with `for await` for all.
   * Orders of a product this SDK version does not know are left out.
   *
   * @example
   * ```ts
   * for await (const each of wagyu.orders.list({ sessionId })) console.log(each.id, each.status);
   * ```
   */
  list(query: OrderListQuery, options?: RequestOptions): PagePromise<OrderSummary> {
    const { sessionId, limit } = query;
    return pagePromise(async (cursor) => {
      const offset = cursor ? Number(cursor) : 0;
      return this.#transport.read(
        'listSessionOrders',
        (page) => toOrderPage(page, offset, limit),
        { sessionId, query: { limit, offset } },
        options,
      );
    }, query.cursor ?? null);
  }

  /**
   * A swap's trades on its venue, newest first. `await` it for one page, or iterate it with `for await` for all. A
   * payee's own read of an order split between addresses has none: the API answers `not_found`.
   */
  fills(order: OrderRef, query?: ListQuery, options?: RequestOptions): PagePromise<Fill> {
    return pagePromise(async (cursor) => {
      const proof = accessCall(order);
      return this.#transport.read(
        'getSwapFills',
        toFillPage,
        {
          path: { id: order.id },
          sessionId: proof.sessionId,
          query: { before: cursor ?? undefined, limit: query?.limit, ...proof.query },
        },
        options,
      );
    }, query?.cursor ?? null);
  }

  /**
   * Sets the refund address when the order asks for one (`nextAction: 'refund_address'`): an address on
   * `order.refundRecovery.chainId`, the chain the refund is paid on. Returns the updated order.
   *
   * The address is saved first, then the order is read back (retried like any read). If only that read fails, this
   * rejects with a {@link WagyuReadBackError} (not a connection or API error, so code that retries those does not send
   * the address again) whose message says the address was saved; read the order later with `get`. An abort through
   * `signal` rejects with the signal's reason, as everywhere in the SDK.
   *
   * The order also carries `savedRefundAddress`: the address as the API's answer to the write echoed it, which is
   * what it saved.
   *
   * That error covers the read-back only. When the write itself gets no definitive answer (a timeout, a connection
   * error, a 5xx), it may still have been applied: before sending it again, read the order with `get` and check
   * `nextAction` and `refundRecovery`.
   *
   * @example
   * ```ts
   * if (order.nextAction === 'refund_address' && order.refundRecovery) {
   *   const updated = await wagyu.orders.setRefundAddress(order, refundAddress);
   *   console.log(updated.savedRefundAddress, updated.nextAction, updated.refundRecovery?.phase);
   * }
   * ```
   */
  async setRefundAddress(
    order: OwnedOrderRef,
    address: string,
    options?: RequestOptions,
  ): Promise<RefundAddressSetOrder> {
    const answer = await this.#transport.send(
      'submitRefundAddress',
      { path: { id: order.id }, body: { refundAddress: address }, sessionId: order.sessionId },
      options,
    );
    const savedRefundAddress = toSavedRefundAddress(answer);
    const updated = await this.#readBack(
      order,
      'submitRefundAddress',
      `the refund address of ${order.id} was saved`,
      options,
    );
    return { ...updated, savedRefundAddress };
  }

  /**
   * Sets a new payout address when the order asks for one (`nextAction: 'payout_address'`). Returns the updated order.
   * On an order split between addresses, the new address replaces the one at `payoutAddressPosition`: pass that
   * position as `position` so a stale read is refused (`conflict`) rather than applied. The new address must not repeat
   * another payee's, nor be an integrated Monero address (`invalid_request`).
   *
   * Like `setRefundAddress`, if only the read-back fails, rejects with a {@link WagyuReadBackError} that says the
   * address was saved. When the write itself gets no answer, it may still have been applied: read the order with `get` and
   * check `nextAction` before sending it again.
   *
   * @example
   * ```ts
   * const current = await wagyu.orders.get(order);
   * if (current.nextAction === 'payout_address') {
   *   await wagyu.orders.setPayoutAddress(order, newAddress, { position: current.payoutAddressPosition });
   * }
   * ```
   */
  async setPayoutAddress(order: OwnedOrderRef, address: string, options?: PayoutAddressOptions): Promise<Order> {
    const { position, ...request } = options ?? {};
    await this.#transport.send(
      'submitPayoutAddress',
      {
        path: { id: order.id },
        body: { payoutAddress: address, ...(position === null || position === undefined ? {} : { position }) },
        sessionId: order.sessionId,
      },
      request,
    );
    return this.#readBack(order, 'submitPayoutAddress', `the payout address of ${order.id} was saved`, request);
  }

  /**
   * Continues the order with the amount that arrived, when it is less than expected: only for
   * `notice.type === 'below_expected'` (never for an `unknown` notice). `order.swap.to` shows what that amount buys.
   * Returns the updated order. Like `setRefundAddress`, if only the read-back fails, rejects with a
   * {@link WagyuReadBackError} that says the order continues: do not call it again.
   * Sent once: never retried. When it fails with `outcomeUnknown`, or is aborted through `signal` after it was sent, it
   * may still have been applied: read the order with `get` and check `notice` before calling it again.
   */
  async continueWithDeposit(order: OwnedOrderRef, options?: RequestOptions): Promise<Order> {
    await this.#transport.send(
      'continueOnArrivedDeposit',
      { path: { id: order.id }, sessionId: order.sessionId },
      options,
    );
    return this.#readBack(
      order,
      'continueOnArrivedDeposit',
      `${order.id} continues with the amount that arrived`,
      options,
    );
  }

  /**
   * Reads an order back after `write` succeeded, without the call's own `headers` and `integratorKey`. A failure
   * becomes a {@link WagyuReadBackError} that names the write and says it was applied (`done`), with the read's error
   * as its `cause`: it is not transient, so nothing resends the write. An abort rejects with the signal's reason, as
   * everywhere in the SDK.
   */
  async #readBack(order: OwnedOrderRef, write: OperationId, done: string, options?: RequestOptions): Promise<Order> {
    try {
      return await this.get(order, forOtherRequests(options));
    } catch (cause) {
      if (options?.signal?.aborted) throw options.signal.reason;
      const reason =
        cause instanceof WagyuApiError
          ? `${cause.shortMessage} (${cause.code})`
          : cause instanceof Error
            ? cause.message
            : String(cause);
      throw new WagyuReadBackError(`${done}, but the order could not be read back: ${reason}`, {
        cause,
        operation: write,
        requestId: cause instanceof WagyuError ? cause.requestId : null,
      });
    }
  }

  /**
   * The customer's review of the order, or `null` when it has none. Pass the order, `{ id, sessionId }` or
   * `{ id, recipient }`. Retried on outages and rate limits.
   *
   * @example
   * ```ts
   * const review = await wagyu.orders.review(order);
   * if (review) console.log(review.speed, review.rate, review.experience, review.comment);
   * ```
   * @throws WagyuApiError when the API refuses the read, as for an order the proof does not open.
   */
  async review(order: OrderRef, options?: RequestOptions): Promise<OrderReview | null> {
    return this.#transport.read(
      'getOrderReview',
      toOrderReview,
      { path: { id: order.id }, ...accessCall(order) },
      options,
    );
  }

  /**
   * Submits the customer's review of a completed order. Needs the owner session. Retried on outages and rate limits.
   * An order takes one review: when it already has this same review (a retry whose first attempt was saved), the call
   * succeeds.
   *
   * @example
   * ```ts
   * await wagyu.orders.setReview(order, { speed: 5, rate: 4, experience: 5, comment: 'Fast.' });
   * ```
   * @throws WagyuApiError when the API refuses the review: `invalid_request` for a rating that is not an integer from 1
   *   to 5, or a comment over 500 characters; `conflict` when the order already has a different review.
   */
  async setReview(order: OwnedOrderRef, review: OrderReviewInput, options?: RequestOptions): Promise<void> {
    const body = {
      ratingSpeed: review.speed,
      ratingRate: review.rate,
      ratingExperience: review.experience,
      ...(review.comment === undefined ? {} : { comment: review.comment }),
    } satisfies WireOrderReviewRequest;
    try {
      await this.#transport.send(
        'submitOrderReview',
        { path: { id: order.id }, body, sessionId: order.sessionId },
        options,
      );
    } catch (error) {
      if (!isWagyuApiError(error, 'conflict')) throw error;
      const stored = await this.review(order, forOtherRequests(options));
      const same =
        stored !== null &&
        stored.speed === review.speed &&
        stored.rate === review.rate &&
        stored.experience === review.experience &&
        stored.comment === (review.comment ?? null);
      if (!same) throw error;
    }
  }

  /**
   * Deletes a finished order: its customer can no longer list, read or act on it. It leaves its session's order list
   * and later reads of it, with its session or its recipient, are refused (`autoDelete` on `wagyu.swaps.create` does
   * the same on its own about 10 minutes after a swap is finished). Sent once: never retried;
   * when it fails with `outcomeUnknown`, or is aborted through `signal` after it was sent, read the order with `get`
   * to see whether it is gone.
   */
  async delete(order: OwnedOrderRef, options?: RequestOptions): Promise<void> {
    await this.#transport.send(
      'deleteOrder',
      { path: { id: order.id }, body: {}, sessionId: order.sessionId },
      options,
    );
    this.#types.delete(order.id);
  }
}

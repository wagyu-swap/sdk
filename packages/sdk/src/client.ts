import { toSiteNotice } from './adapt.ts';
import { TokenCache } from './assets.ts';
import { ORDER_EVENTS_PATH } from './generated/realtime.ts';
import type { SiteNotice } from './model.ts';
import { Realtime } from './realtime.ts';
import { Bridges, Nodes, Orders, OrderTypes, Points, Stats, Swaps } from './resources.ts';
import { type Call, type OperationId, type RequestOptions, Transport, type WagyuOptions } from './transport.ts';

/**
 * Direct access to the API's JSON, without the SDK's model: for an operation the model does not cover yet. Prefer the
 * typed methods (`wagyu.swaps`, `wagyu.orders`…), which return the model and keep working when the wire format
 * changes.
 */
export interface RawClient {
  /**
   * Sends any operation by its `operationId`, with the client's retries, timeouts and errors, and returns its JSON as
   * the API sent it. The result is `unknown` on purpose: the wire format is not part of this SDK's versioned surface
   * and can change in any release, so check the fields you read (or use the SDK's model, which is versioned). A write
   * the SDK does not know to be safe to resend is sent once; when it fails with `outcomeUnknown`, or is aborted through
   * `signal` after it was sent, it may have taken effect.
   *
   * @example
   * ```ts
   * const terms: unknown = await wagyu.raw.request('getSwapTerms');
   * ```
   */
  request(operation: OperationId, call?: Call, options?: RequestOptions): Promise<unknown>;
}

/**
 * A client of the Wagyu API.
 *
 * @example
 * ```ts
 * import { Wagyu } from '@wagyu-swap/sdk';
 *
 * const wagyu = new Wagyu();
 * const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
 * const order = await wagyu.swaps.create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: moneroAddress });
 * const done = await wagyu.orders.wait(order);
 * ```
 */
export class Wagyu {
  /** Cross-chain swaps: list assets, quote, create. */
  readonly swaps: Swaps;
  /** The native bridge: a coin to its wrapped token and back. */
  readonly bridges: Bridges;
  /** Orders of every product: read, follow and act on them. */
  readonly orders: Orders;
  /** Wagyu points: what an address has earned, and the leaderboard. */
  readonly points: Points;
  /** Protocol statistics. */
  readonly stats: Stats;
  /** Monero nodes for a self-custody wallet. */
  readonly nodes: Nodes;
  /** The API's raw JSON responses, without the SDK's model. */
  readonly raw: RawClient;

  readonly #options: WagyuOptions;
  readonly #transport: Transport;

  constructor(options: WagyuOptions = {}) {
    this.#options = options;
    const transport = new Transport(options);
    const types = new OrderTypes();
    this.#transport = transport;
    this.swaps = new Swaps(transport, new TokenCache(), types);
    this.bridges = new Bridges(transport, types);
    const realtime = new Realtime(
      transport.socketUrl(ORDER_EVENTS_PATH),
      options.WebSocket ?? ('WebSocket' in globalThis ? globalThis.WebSocket : undefined),
      transport.log,
    );
    this.orders = new Orders(transport, types, realtime);
    this.points = new Points(transport);
    this.stats = new Stats(transport);
    this.nodes = new Nodes(transport);
    this.raw = { request: (operation, call, requestOptions) => transport.send(operation, call, requestOptions) };
  }

  /**
   * Returns a new client with the given settings changed and the others kept.
   *
   * @example
   * ```ts
   * const quick = wagyu.withOptions({ timeout: 5_000, maxRetries: 0 });
   * ```
   */
  withOptions(options: WagyuOptions): Wagyu {
    return new Wagyu({ ...this.#options, ...options });
  }

  /** The site-wide notice to display in an interface (`info`, `warning` or `outage`), or `null`. */
  async notice(options?: RequestOptions): Promise<SiteNotice | null> {
    return this.#transport.read('getSiteNotice', toSiteNotice, {}, options);
  }
}

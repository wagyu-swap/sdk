/**
 * The Wagyu SDK for [Effect](https://effect.website) 4. Every method returns an `Effect` (or a `Stream` for `watch`
 * and the lists: `swaps.tokens`, `orders.list`, `orders.fills`) with typed, tagged errors. Interrupting it cancels the
 * HTTP request.
 *
 * `effect` is an optional peer dependency: only this entry point imports it.
 *
 * @example
 * ```ts
 * import { Effect } from 'effect';
 * import { WagyuClient, layer } from '@wagyu-swap/sdk/effect';
 *
 * const program = Effect.gen(function* () {
 *   const wagyu = yield* WagyuClient;
 *   const quote = yield* wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
 *   return quote.to?.formatted;
 * }).pipe(
 *   Effect.catchTag('WagyuApiError', (error) => Effect.succeed(`failed: ${error.code}`)),
 *   Effect.provide(layer()),
 * );
 * ```
 *
 * @packageDocumentation
 */

import { type Cause, Context, Data, Effect, Layer, Stream } from 'effect';
import { Wagyu } from './client.ts';
import {
  WagyuApiError as ApiErrorClass,
  WagyuConnectionError as ConnectionErrorClass,
  WagyuError,
  WagyuTimeoutError,
} from './errors.ts';
import type { ApiErrorCode } from './generated/operations.ts';
import type { SiteNotice } from './model.ts';
import type { Bridges, Nodes, Orders, PagePromise, Points, Stats, Swaps } from './resources.ts';
import { anySignal } from './sleep.ts';
import type { Call, OperationId, RequestOptions, WagyuOptions } from './transport.ts';

/** A tagged error class, as `Data.TaggedError(tag)` makes it. */
type TaggedErrorClass<Tag extends string, Fields> = new (
  fields: Fields,
) => Cause.YieldableError & { readonly _tag: Tag } & Readonly<Fields>;

/** What a {@link WagyuApiError} carries. */
export interface ApiErrorFields {
  /** The API's message, suitable for end users: the same as `shortMessage`. */
  readonly message: string;
  /** The API's message, suitable for end users, as the Promise client's `WagyuApiError.shortMessage`. */
  readonly shortMessage: string;
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly operation: OperationId;
  readonly docsUrl: string;
  readonly retryAfter: number | undefined;
  readonly minAmountUsd: number | undefined;
  /** A finer reason within `code`, or `null`. An open set: always handle a reason you do not know. */
  readonly reason: string | null;
  /** With a rate limit: the limit that was reached, or `null`. An open set, like `reason`. */
  readonly rateLimitResource: string | null;
  /** With `reason` `'too_many_payees'` or `'split_token_unsupported'`: how many addresses it pays now, or `null`. */
  readonly maxPayees: number | null;
  /** The request field at fault, as a dotted path in the API's request (`payeeSharesBps[1]`), or `null`. Open. */
  readonly param: string | null;
  /** The API's id for the request (`X-Request-Id`): quote it to support. `null` when the response names none. */
  readonly requestId: string | null;
  /** `true` when a call that is never resent got no definitive answer: it may have taken effect. Find the order. */
  readonly outcomeUnknown: boolean;
  readonly cause: ApiErrorClass;
}

/** What a {@link WagyuConnectionError} carries. */
export interface ConnectionErrorFields {
  readonly message: string;
  readonly timedOut: boolean;
  /** The operation that got no response, by its OpenAPI `operationId`. */
  readonly operation: OperationId | null;
  /** `true` when the call is never resent: it may have taken effect. Find the order first. */
  readonly outcomeUnknown: boolean;
  /** `null`: the request got no response, so the API named no request id. Here so every failure has one. */
  readonly requestId: string | null;
  readonly cause: unknown;
}

/** What a {@link WagyuSdkError} carries. */
export interface SdkErrorFields {
  readonly message: string;
  /** The operation that failed, or `null` for a failure the SDK finds itself or an invalid argument. */
  readonly operation: OperationId | null;
  /** The API's id for the request (`X-Request-Id`), or `null` when there was no response or it named none. */
  readonly requestId: string | null;
  readonly cause: unknown;
}

const ApiErrorBase: TaggedErrorClass<'WagyuApiError', ApiErrorFields> = Data.TaggedError('WagyuApiError');
const ConnectionErrorBase: TaggedErrorClass<'WagyuConnectionError', ConnectionErrorFields> =
  Data.TaggedError('WagyuConnectionError');
const SdkErrorBase: TaggedErrorClass<'WagyuSdkError', SdkErrorFields> = Data.TaggedError('WagyuSdkError');

/** The API returned an error. Branch on `code` (`Effect.catchTag('WagyuApiError', …)`, then `error.code`). */
export class WagyuApiError extends ApiErrorBase {}

/** The request got no response: the network failed, or `timeout` passed (`timedOut`). */
export class WagyuConnectionError extends ConnectionErrorBase {}

/**
 * Any other failure: an invalid argument, a response the SDK cannot read, an order that cannot do what was asked, or an
 * owner write (`setRefundAddress`, `setPayoutAddress`, `continueWithDeposit`) that was saved but whose read-back failed:
 * its message says so, its `cause` is the Promise client's `WagyuReadBackError`, and the write must not be sent again.
 * The Promise client's error is always its `cause`: check `cause instanceof WagyuReadBackError` to tell a read-back,
 * and likewise `WagyuTokenError`, `WagyuDepositAddressError` and `WagyuResponseValidationError` (with `createdOrder`).
 */
export class WagyuSdkError extends SdkErrorBase {}

/** Every error a call through this entry point can fail with. */
export type WagyuFailure = WagyuApiError | WagyuConnectionError | WagyuSdkError;

/** Converts an error thrown by the Promise client to its tagged equivalent. */
export function toFailure(error: unknown): WagyuFailure {
  if (error instanceof ApiErrorClass) {
    return new WagyuApiError({
      message: error.shortMessage,
      shortMessage: error.shortMessage,
      status: error.status,
      code: error.code,
      operation: error.operation,
      docsUrl: error.docsUrl,
      retryAfter: error.retryAfter,
      minAmountUsd: error.minAmountUsd,
      reason: error.reason,
      rateLimitResource: error.rateLimitResource,
      maxPayees: error.maxPayees,
      param: error.param,
      requestId: error.requestId,
      outcomeUnknown: error.outcomeUnknown,
      cause: error,
    });
  }
  if (error instanceof ConnectionErrorClass) {
    return new WagyuConnectionError({
      message: error.message,
      timedOut: error instanceof WagyuTimeoutError,
      operation: error.operation,
      outcomeUnknown: error.outcomeUnknown,
      requestId: error.requestId,
      cause: error,
    });
  }
  return new WagyuSdkError({
    message: error instanceof Error ? error.message : String(error),
    operation: error instanceof WagyuError ? error.operation : null,
    requestId: error instanceof WagyuError ? error.requestId : null,
    cause: error,
  });
}

/**
 * A Promise client method as exposed here: a `Stream` of every item for a list or a watch, an `Effect` otherwise.
 */
type Effectful<Method> = Method extends (...args: infer Args) => PagePromise<infer Item>
  ? (...args: Args) => Stream.Stream<Item, WagyuFailure>
  : Method extends (...args: infer Args) => AsyncGenerator<infer Item, void, undefined>
    ? (...args: Args) => Stream.Stream<Item, WagyuFailure>
    : Method extends (...args: infer Args) => Promise<infer Value>
      ? (...args: Args) => Effect.Effect<Value, WagyuFailure>
      : never;

/** A Promise client resource (`swaps`, `bridges`…) with every method returning an `Effect` or a `Stream`. */
export type EffectResource<Resource> = { readonly [Name in keyof Resource]: Effectful<Resource[Name]> };

/** The client this entry point provides: the same resources and methods as {@link Wagyu}. */
export interface WagyuEffectClient {
  readonly swaps: EffectResource<Wagyu['swaps']>;
  readonly bridges: EffectResource<Wagyu['bridges']>;
  readonly orders: EffectResource<Wagyu['orders']>;
  /** Wagyu points: what an address has earned, and the leaderboard. */
  readonly points: EffectResource<Wagyu['points']>;
  /** Protocol statistics. */
  readonly stats: EffectResource<Wagyu['stats']>;
  /** Monero nodes for a self-custody wallet. */
  readonly nodes: EffectResource<Wagyu['nodes']>;
  /** The site-wide notice, or `null`. */
  notice(options?: RequestOptions): Effect.Effect<SiteNotice | null, WagyuFailure>;
  /** The API's raw JSON responses, without the SDK's model. The result is `unknown` on purpose, as in {@link Wagyu}. */
  readonly raw: {
    request(operation: OperationId, call?: Call, options?: RequestOptions): Effect.Effect<unknown, WagyuFailure>;
  };
}

/** Request options with the interruption signal, and the caller's own `signal` when there is one. */
function withSignal<Options extends RequestOptions>(
  options: Options | undefined,
  signal: AbortSignal,
): Options & { signal: AbortSignal } {
  const own = options?.signal;
  return { ...(options as Options), signal: own ? anySignal([own, signal]) : signal };
}

/** A call of the Promise client as an `Effect`: interrupting it aborts `signal`. */
function attempt<Value>(run: (signal: AbortSignal) => Promise<Value>): Effect.Effect<Value, WagyuFailure> {
  return Effect.tryPromise({ try: run, catch: toFailure });
}

/** A list or a watch of the Promise client as a `Stream`: ending or interrupting it aborts `signal`. */
function stream<Item>(open: (signal: AbortSignal) => AsyncIterable<Item>): Stream.Stream<Item, WagyuFailure> {
  return Stream.suspend(() => {
    const controller = new AbortController();
    return Stream.fromAsyncIterable(open(controller.signal), toFailure).pipe(
      Stream.ensuring(Effect.sync(() => controller.abort())),
    );
  });
}

function effectSwaps(swaps: Swaps): EffectResource<Swaps> {
  return {
    quote: (request, options) => attempt((signal) => swaps.quote(request, withSignal(options, signal))),
    create: (request, options) => attempt((signal) => swaps.create(request, withSignal(options, signal))),
    assets: (options) => attempt((signal) => swaps.assets(withSignal(options, signal))),
    tokens: (query, options) => stream((signal) => swaps.tokens(query, withSignal(options, signal))),
    terms: (options) => attempt((signal) => swaps.terms(withSignal(options, signal))),
    recent: (options) => attempt((signal) => swaps.recent(withSignal(options, signal))),
    routeStats: (options) => attempt((signal) => swaps.routeStats(withSignal(options, signal))),
  };
}

function effectBridges(bridges: Bridges): EffectResource<Bridges> {
  return {
    quote: (request, options) => attempt((signal) => bridges.quote(request, withSignal(options, signal))),
    create: (request, options) => attempt((signal) => bridges.create(request, withSignal(options, signal))),
    assets: (options) => attempt((signal) => bridges.assets(withSignal(options, signal))),
    terms: (options) => attempt((signal) => bridges.terms(withSignal(options, signal))),
    recent: (options) => attempt((signal) => bridges.recent(withSignal(options, signal))),
  };
}

function effectOrders(orders: Orders): EffectResource<Orders> {
  return {
    get: (order, options) => attempt((signal) => orders.get(order, withSignal(options, signal))),
    watch: (order, options) => stream((signal) => orders.watch(order, withSignal(options, signal))),
    wait: (order, options) => attempt((signal) => orders.wait(order, withSignal(options, signal))),
    deposit: (order, options) => attempt((signal) => orders.deposit(order, withSignal(options, signal))),
    list: (query, options) => stream((signal) => orders.list(query, withSignal(options, signal))),
    fills: (order, query, options) => stream((signal) => orders.fills(order, query, withSignal(options, signal))),
    setRefundAddress: (order, address, options) =>
      attempt((signal) => orders.setRefundAddress(order, address, withSignal(options, signal))),
    setPayoutAddress: (order, address, options) =>
      attempt((signal) => orders.setPayoutAddress(order, address, withSignal(options, signal))),
    continueWithDeposit: (order, options) =>
      attempt((signal) => orders.continueWithDeposit(order, withSignal(options, signal))),
    review: (order, options) => attempt((signal) => orders.review(order, withSignal(options, signal))),
    setReview: (order, review, options) =>
      attempt((signal) => orders.setReview(order, review, withSignal(options, signal))),
    delete: (order, options) => attempt((signal) => orders.delete(order, withSignal(options, signal))),
  };
}

function effectPoints(points: Points): EffectResource<Points> {
  return {
    get: (address, options) => attempt((signal) => points.get(address, withSignal(options, signal))),
    leaderboard: (query, options) => attempt((signal) => points.leaderboard(query, withSignal(options, signal))),
  };
}

function effectStats(stats: Stats): EffectResource<Stats> {
  return {
    daily: (query, options) => attempt((signal) => stats.daily(query, withSignal(options, signal))),
  };
}

function effectNodes(nodes: Nodes): EffectResource<Nodes> {
  return {
    list: (options) => attempt((signal) => nodes.list(withSignal(options, signal))),
  };
}

/** Creates a client for this entry point, with the same settings as {@link Wagyu}. */
export function make(options: WagyuOptions = {}): WagyuEffectClient {
  const wagyu = new Wagyu(options);
  return {
    swaps: effectSwaps(wagyu.swaps),
    bridges: effectBridges(wagyu.bridges),
    orders: effectOrders(wagyu.orders),
    points: effectPoints(wagyu.points),
    stats: effectStats(wagyu.stats),
    nodes: effectNodes(wagyu.nodes),
    notice: (requestOptions) => attempt((signal) => wagyu.notice(withSignal(requestOptions, signal))),
    raw: {
      request: (operation, call, requestOptions) =>
        attempt((signal) => wagyu.raw.request(operation, call, withSignal(requestOptions, signal))),
    },
  };
}

/** The Wagyu client as an Effect service: `const wagyu = yield* WagyuClient`. */
export const WagyuClient: Context.Service<WagyuEffectClient, WagyuEffectClient> =
  Context.Service<WagyuEffectClient>('@wagyu-swap/sdk/WagyuClient');

/**
 * A layer that provides {@link WagyuClient}, built with {@link make} from `options` (or the environment defaults) when
 * the layer is built, so it reads `WAGYU_*` variables then.
 */
export function layer(options: WagyuOptions = {}): Layer.Layer<WagyuEffectClient> {
  return Layer.sync(WagyuClient, () => make(options));
}

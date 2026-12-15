import { toCreatedRef } from './adapt.ts';
import type { ApiErrorCode } from './generated/operations.ts';
import { API_ERROR_CODES } from './generated/operations.ts';
import * as tables from './generated/tables.ts';
import type { Order, Token } from './model.ts';
import type { OperationId } from './transport.ts';

/**
 * Base class of every error this SDK throws. Thrown as is only by `wagyu.orders.wait`, when it ends before it could read
 * the order once, and by `wagyu.orders.deposit` on a payee's own read of an order split between addresses, which never
 * shows the deposit.
 *
 * @example
 * ```ts
 * try {
 *   await wagyu.swaps.create({ ...request, sessionId });
 * } catch (error) {
 *   if (!(error instanceof WagyuError && error.outcomeUnknown)) throw error;
 *   // The order may exist: look for it before creating another.
 *   for await (const each of wagyu.orders.list({ sessionId })) console.log(each.id, each.status);
 * }
 * ```
 */
export class WagyuError extends Error {
  override name = 'WagyuError';
  /**
   * The operation that failed, by its OpenAPI `operationId`, or `null` for a failure the SDK finds itself, without the
   * API saying so (a token lookup that finds no single token, an order that ended).
   */
  readonly operation: OperationId | null;
  /**
   * `true` when a call that is never resent (creating an order, continuing with a deposit, deleting an order, any raw
   * write the SDK does not know to be safe) got no definitive answer: no response, a timeout, an HTTP 5xx, or an error
   * response the SDK cannot read. It may have taken effect. Do not send it again: find the order first, with
   * `wagyu.orders.list({ sessionId })` or `wagyu.orders.get`. Always `false` for a call the SDK retries.
   */
  readonly outcomeUnknown: boolean;
  /**
   * The API's id for the request that failed (`X-Request-Id`, such as `req_…`), or `null` when there was no response or
   * it named none (an edge-cached read has none). Quote it to [Wagyu support](https://t.me/wagyu_support) to find
   * this exact request. Opaque: never parse it. Not a secret. In a browser, it is readable only when the API exposes
   * the header to your page's origin; otherwise it is `null`.
   */
  readonly requestId: string | null;

  constructor(
    message: string,
    options?: ErrorOptions & {
      operation?: OperationId | null | undefined;
      outcomeUnknown?: boolean | undefined;
      requestId?: string | null | undefined;
    },
  ) {
    super(message, options);
    this.operation = options?.operation ?? null;
    this.outcomeUnknown = options?.outcomeUnknown ?? false;
    this.requestId = options?.requestId ?? null;
  }
}

/**
 * An owner write (`setRefundAddress`, `setPayoutAddress`, `continueWithDeposit`) was saved, but reading the order back
 * failed. Its message says the change was saved, its `operation` names the write, and its `cause` is the read's error;
 * its `requestId` is the read's, when the read got a response.
 * The write must not be sent again: read the order later with `wagyu.orders.get`. It is neither a connection nor an API
 * error, so code that retries those does not resend the write.
 */
export class WagyuReadBackError extends WagyuError {
  override name = 'WagyuReadBackError';
}

/**
 * The API returned an error. Branch on `code`, the stable, documented reason, not on the message, then on `reason`;
 * `param` names the request field at fault. `shortMessage` is the API's message, suitable for end users; `message` adds
 * the code, the request id and the docs link, for logs. Quote `requestId` to support. For a call that is never resent,
 * `outcomeUnknown` is `true` on an HTTP 5xx or an error response the SDK cannot read.
 *
 * @example
 * ```ts
 * try {
 *   await wagyu.swaps.quote(request);
 * } catch (error) {
 *   if (isWagyuApiError(error, 'amount_below_minimum')) console.log(`Send at least $${error.minAmountUsd}`);
 *   else throw error;
 * }
 * ```
 */
export class WagyuApiError extends WagyuError {
  override name = 'WagyuApiError';
  /** The API's message, suitable for end users. */
  readonly shortMessage: string;
  /** The HTTP status code. */
  readonly status: number;
  /** The documented error code. */
  readonly code: ApiErrorCode;
  /** With `rate_limited`: seconds to wait before trying again. */
  readonly retryAfter: number | undefined;
  /** With `amount_below_minimum`: the smallest accepted amount, in US dollars. */
  readonly minAmountUsd: number | undefined;
  /**
   * A finer reason within `code`, when the API states one (`session_retired` with `conflict`), or `null`. An open set:
   * the API adds reasons without notice, so always handle a reason you do not know.
   */
  readonly reason: string | null;
  /**
   * With a rate limit: the limit that was reached, when the API names it (`open_orders`, `creation`, `quotes`…), or
   * `null`. An open set, like `reason`.
   */
  readonly rateLimitResource: string | null;
  /**
   * With `reason === 'too_many_payees'`: how many addresses the route pays now (the quote's `payees.maxCount`), or
   * `null`. Split between at most that many, or pay one address when it is 1. With `reason ===
   * 'split_token_unsupported'` (`param` `'toToken'`): 1, since the output token cannot be split on this route: pay it
   * to one address, or choose a token the route splits (`SwapPayoutOption.toTokens`).
   */
  readonly maxPayees: number | null;
  /**
   * The request field at fault, when one field caused the error, or `null`: a dotted path in the API's request, as the
   * API reference names its fields (`payeeSharesBps[1]`), for pointing at the input to fix. An open set, like `reason`:
   * read it as a hint, never against a list.
   */
  readonly param: string | null;
  /** The operation that failed, by its OpenAPI `operationId`. */
  declare readonly operation: OperationId;
  /** The API reference page of the operation that failed. */
  readonly docsUrl: string;

  constructor(details: {
    status: number;
    code: ApiErrorCode;
    message: string;
    operation: OperationId;
    retryAfter?: number | undefined;
    minAmountUsd?: number | undefined;
    reason?: string | null | undefined;
    rateLimitResource?: string | null | undefined;
    maxPayees?: number | null | undefined;
    param?: string | null | undefined;
    requestId?: string | null | undefined;
    outcomeUnknown?: boolean | undefined;
  }) {
    const docs = docsUrl(details.operation);
    const request = details.requestId ? `\nRequest id: ${details.requestId}` : '';
    super(`${details.message}\n\nCode: ${details.code} (HTTP ${details.status})${request}\nDocs: ${docs}`, {
      operation: details.operation,
      outcomeUnknown: details.outcomeUnknown,
      requestId: details.requestId,
    });
    this.shortMessage = details.message;
    this.status = details.status;
    this.code = details.code;
    this.retryAfter = details.retryAfter;
    this.minAmountUsd = details.minAmountUsd;
    this.reason = details.reason ?? null;
    this.rateLimitResource = details.rateLimitResource ?? null;
    this.maxPayees = details.maxPayees ?? null;
    this.param = details.param ?? null;
    this.docsUrl = docs;
  }
}

/** The API reference page of an operation, from its `operationId` (`quoteSwap` → `/api-reference/quote-swap`). */
export function docsUrl(operation: string): string {
  return `https://docs.wagyu.xyz/api-reference/${operation.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

/**
 * The request got no response: the network failed, or the connection was refused or dropped. `operation` names the
 * call; for a call that is never resent, `outcomeUnknown` is `true`.
 */
export class WagyuConnectionError extends WagyuError {
  override name = 'WagyuConnectionError';
}

/** The request got no response within its `timeout`. */
export class WagyuTimeoutError extends WagyuConnectionError {
  override name = 'WagyuTimeoutError';
}

/** Whether `error` is an API error, optionally with one of the given codes. Narrows the type of `error`. */
export function isWagyuApiError<Code extends ApiErrorCode = ApiErrorCode>(
  error: unknown,
  ...codes: readonly Code[]
): error is WagyuApiError & { readonly code: Code } {
  return error instanceof WagyuApiError && (codes.length === 0 || codes.some((code) => code === error.code));
}

/** Operations that create an order: a response the SDK cannot read still means the order exists. */
const CREATES: ReadonlySet<string> = new Set<OperationId>(tables.CREATES);

/**
 * @internal What a connection error or a timeout on `operation` adds to its message: for an order creation, that the
 * order may exist (the API may have created it before the answer was lost), so it is not created twice.
 */
export function unansweredCreate(operation: string): string {
  return CREATES.has(operation) ? '. The order may have been created: do not create it again without checking' : '';
}

/**
 * The API returned a success response this version of the SDK cannot read into its model. `body` holds the response
 * as sent; `wagyu.raw.request(...)` returns any operation's JSON without the model. For an order creation, the order
 * exists: `createdOrder` holds its id and session when the response states them.
 *
 * @example
 * ```ts
 * try {
 *   return await wagyu.swaps.create(request);
 * } catch (error) {
 *   if (!(error instanceof WagyuResponseValidationError && error.createdOrder)) throw error;
 *   return wagyu.orders.get(error.createdOrder);
 * }
 * ```
 */
export class WagyuResponseValidationError extends WagyuError {
  override name = 'WagyuResponseValidationError';
  /** The operation whose response could not be read, by its OpenAPI `operationId`. */
  declare readonly operation: OperationId;
  /** The response body as the API sent it. */
  readonly body: unknown;
  /**
   * For an order creation, the order that was created, when the response states its id and session: track it with
   * `wagyu.orders.get` and do not create it again. `null` for any other operation, or when the response states neither.
   */
  readonly createdOrder: { readonly id: string; readonly sessionId: string } | null;

  constructor(details: {
    operation: OperationId;
    body: unknown;
    cause: unknown;
    requestId?: string | null | undefined;
  }) {
    const reason = details.cause instanceof Error ? details.cause.message : String(details.cause);
    const creates = CREATES.has(details.operation);
    const created = creates ? ' The order was created: do not create it again; its id and sessionId are in .body.' : '';
    super(
      `${details.operation}: this version of the SDK cannot read the response (${reason}). Upgrade @wagyu-swap/sdk; the raw response is in .body.${created}`,
      { cause: details.cause, operation: details.operation, requestId: details.requestId },
    );
    this.body = details.body;
    this.createdOrder = creates ? toCreatedRef(details.body) : null;
  }
}

/**
 * A token a request names by symbol or address could not be resolved to one token: no token on that chain matches
 * (`not_found`), or several do (`ambiguous`). Thrown by `wagyu.swaps.quote` and `wagyu.swaps.create` before anything is
 * sent. `direction` says which side of the swap names it.
 *
 * @example
 * ```ts
 * try {
 *   await wagyu.swaps.quote({ from: { chain: 'ethereum', token: 'USDT' }, to: 'XMR', amount: '100' });
 * } catch (error) {
 *   if (!(error instanceof WagyuTokenError && error.reason === 'ambiguous')) throw error;
 *   for (const token of error.candidates) console.log(token.symbol, token.name, token.token);
 * }
 * ```
 */
export class WagyuTokenError extends WagyuError {
  override name = 'WagyuTokenError';
  /** `not_found`: search with `wagyu.swaps.tokens({ q })`. `ambiguous`: pass one of `candidates` by its address. */
  readonly reason: 'not_found' | 'ambiguous';
  /** The chain searched. */
  readonly chainId: number;
  /** The symbol or address as the request gave it. */
  readonly query: string;
  /** The side of the swap that names the token: `from` (sent) or `to` (paid out). */
  readonly direction: 'from' | 'to';
  /** With `ambiguous`, the tokens that match; empty with `not_found`. */
  readonly candidates: readonly Token[];

  constructor(
    message: string,
    details: {
      reason: 'not_found' | 'ambiguous';
      chainId: number;
      query: string;
      direction: 'from' | 'to';
      candidates: readonly Token[];
    },
  ) {
    super(message);
    this.reason = details.reason;
    this.chainId = details.chainId;
    this.query = details.query;
    this.direction = details.direction;
    this.candidates = details.candidates;
  }
}

/**
 * `wagyu.orders.deposit` has no deposit address to give: the order ended or expired first (`order_ended`: never send
 * to it), or `maxWait` passed before the address was ready (`max_wait`). `order` is the last read of the order.
 *
 * @example
 * ```ts
 * try {
 *   const { address } = await wagyu.orders.deposit(order, { maxWait: 600_000 });
 * } catch (error) {
 *   if (!(error instanceof WagyuDepositAddressError && error.reason === 'order_ended')) throw error;
 *   console.log(`never send to ${order.id}: it is ${error.order?.status}`);
 * }
 * ```
 */
export class WagyuDepositAddressError extends WagyuError {
  override name = 'WagyuDepositAddressError';
  /** `order_ended`: the order is final, failed or expired; nothing sent to it is credited. `max_wait`: try later. */
  readonly reason: 'order_ended' | 'max_wait';
  /** The last read of the order, or `null` when it was never read. */
  readonly order: Order | null;

  constructor(message: string, details: { reason: 'order_ended' | 'max_wait'; order: Order | null }) {
    super(message);
    this.reason = details.reason;
    this.order = details.order;
  }
}

const KNOWN_CODES: ReadonlySet<string> = new Set(API_ERROR_CODES);

/** Whether a value is one of the documented error codes. */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && KNOWN_CODES.has(value);
}

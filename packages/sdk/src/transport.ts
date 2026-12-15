import {
  isApiErrorCode,
  unansweredCreate,
  WagyuApiError,
  WagyuConnectionError,
  WagyuResponseValidationError,
  WagyuTimeoutError,
} from './errors.ts';
import type { operations } from './generated/openapi.ts';
import { DEFAULT_BASE_URL, OPERATIONS } from './generated/operations.ts';
import * as tables from './generated/tables.ts';
import { anySignal, sleep } from './sleep.ts';

/** An operation of the API, by its OpenAPI `operationId`. */
export type OperationId = keyof typeof OPERATIONS;

/** @internal An operation's success response body. */
type Result<Operation extends OperationId & keyof operations> =
  operations[Operation]['responses'][200]['content']['application/json'];

/** Per-call settings. Each overrides the client's setting for that call. */
export interface RequestOptions {
  /** Cancels the call, including its retries. */
  readonly signal?: AbortSignal | undefined;
  /** Milliseconds to wait for each attempt's response. */
  readonly timeout?: number | undefined;
  /** How many times a safe call is retried after a rate limit, an outage or a network failure. */
  readonly maxRetries?: number | undefined;
  /**
   * Extra headers for the request of the operation the method is named for, such as a header your integration
   * requires on order creation. Never sent with the other requests a method makes (the token lookups of
   * `swaps.quote` and `swaps.create`, the read-back after an owner write); resent with each retry. Never logged. The
   * names the SDK sets itself throw a `TypeError` (`accept`, `content-type`, `content-length`, `host`, `cookie`,
   * `authorization`, `x-session-id`, `x-integrator-key`, `x-api-key`), case-insensitively. In a browser, a header the
   * API does not allow across origins fails the request: call the API from a server or an approved origin.
   *
   * @example
   * ```ts
   * await wagyu.swaps.create(request, { headers: { 'x-example-check': checkToken }, integratorKey: callKey });
   * ```
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /**
   * The integrator key for the request of the operation the method is named for, in place of the client's; `null`
   * sends none. Like `headers`, never sent with a method's other requests, which use the client's key.
   */
  readonly integratorKey?: string | null | undefined;
}

/** How much the client logs, from nothing (`off`) to every request and response (`debug`). */
export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug';

/** Where the client logs. `console` works, as do pino, winston and most loggers. */
export interface Logger {
  error(message: string, details?: Readonly<Record<string, unknown>>): void;
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  debug(message: string, details?: Readonly<Record<string, unknown>>): void;
}

/** Client settings. */
export interface WagyuOptions extends Omit<RequestOptions, 'signal' | 'headers' | 'integratorKey'> {
  /**
   * Your integrator key, sent as `x-integrator-key`. Defaults to the `WAGYU_INTEGRATOR_KEY` environment variable, where
   * the runtime has one. Optional: quoting, creating and tracking orders all work without it. The key attributes orders
   * to your integration and collects your integrator fee. Keep a confidential key on a server.
   */
  readonly integratorKey?: string | undefined;
  /** API origin. Defaults to the `WAGYU_BASE_URL` environment variable, then the public API, {@link DEFAULT_BASE_URL}. */
  readonly baseUrl?: string | undefined;
  /** A custom `fetch`, for runtimes without a global one, proxies or tests. */
  readonly fetch?: typeof globalThis.fetch | undefined;
  /**
   * How much the client logs. Defaults to the `WAGYU_LOG` environment variable, then `warn` (retries and failures).
   * Logs never include the integrator key, a session id or a destination address.
   */
  readonly logLevel?: LogLevel | undefined;
  /** Where the client logs. Defaults to `console`. */
  readonly logger?: Logger | undefined;
  /**
   * A WebSocket constructor for `realtime` watches, for runtimes without a global one, or for tests. Defaults to
   * `globalThis.WebSocket`.
   */
  readonly WebSocket?: typeof globalThis.WebSocket | undefined;
}

/** One call: the operation's path parameters, query, JSON body and owner session. */
export interface Call {
  readonly path?: Readonly<Record<string, string>> | undefined;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
  readonly body?: unknown;
  readonly sessionId?: string | undefined;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_BACKOFF = 8_000;
/** A `Retry-After` longer than this stops retrying: the caller decides whether to wait that long. */
const MAX_RETRY_AFTER = 60_000;
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const LOG_LEVELS: readonly LogLevel[] = ['off', 'error', 'warn', 'info', 'debug'];
const SET_BY_SDK = 'the SDK sets it';
const CREDENTIALS = 'the SDK sends credentials only as the integratorKey option and the order the method takes';
/** The headers a call's `headers` option cannot set, each with what to do instead. */
const RESERVED_HEADERS: ReadonlyMap<string, string> = new Map([
  ['accept', SET_BY_SDK],
  ['content-type', SET_BY_SDK],
  ['content-length', SET_BY_SDK],
  ['host', SET_BY_SDK],
  ['cookie', CREDENTIALS],
  ['authorization', CREDENTIALS],
  ['x-session-id', 'pass the order (an OrderRef) or the sessionId the method takes'],
  ['x-integrator-key', 'use the integratorKey option'],
  ['x-api-key', 'use the integratorKey option'],
]);

function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.some((level) => level === value);
}

/** A logger that forwards only the messages at or above `level`. */
function leveledLogger(level: LogLevel, logger: Logger): Logger {
  const rank = LOG_LEVELS.indexOf(level);
  const at =
    (name: Exclude<LogLevel, 'off'>) =>
    (message: string, details?: Readonly<Record<string, unknown>>): void => {
      if (LOG_LEVELS.indexOf(name) <= rank) logger[name](`[wagyu] ${message}`, details);
    };
  return { error: at('error'), warn: at('warn'), info: at('info'), debug: at('debug') };
}

/**
 * The calls other than reads that are safe to resend: they change nothing, or set a value to the same thing twice.
 * Anything not listed here (creating an order, staking a bet, an operation added to the API later) is sent once: the
 * API has no idempotency key, so a resent call could do it twice.
 */
const RETRY_SAFE_WRITES: ReadonlySet<OperationId> = new Set<OperationId>(tables.RETRY_SAFE_WRITES);

/** @internal Whether the call is safe to resend: every read, and the writes in {@link RETRY_SAFE_WRITES}. */
export function isRetrySafe(operation: OperationId): boolean {
  return OPERATIONS[operation].method === 'GET' || RETRY_SAFE_WRITES.has(operation);
}

/**
 * Whether a call that failed may still have taken effect (`outcomeUnknown`): it is never resent, and it got no
 * definitive answer. `answered` is `false` for no response at all, an HTTP 5xx, or an error response that is not the
 * API's envelope (a proxy's page). A retry-safe call is resent instead, so its outcome is never unknown.
 */
function outcomeUnknown(operation: OperationId, answered: boolean): boolean {
  return !answered && !isRetrySafe(operation);
}

/** Milliseconds before attempt `attempt + 1`: exponential backoff with jitter, capped. */
function backoff(attempt: number): number {
  return Math.min(MAX_BACKOFF, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
}

/** An HTTP date (RFC 9110's IMF-fixdate), such as `Wed, 21 Oct 2026 07:28:00 GMT`. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Seconds from a `Retry-After` header (seconds, or an HTTP date still to come) or a `retryAfter` body field.
 * `undefined` when neither states a wait, so the caller backs off instead.
 */
function retryAfterSeconds(header: string | null, body: unknown): number | undefined {
  const value = header?.trim() ?? '';
  const seconds = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (Number.isFinite(seconds)) return seconds;
  // A real date only: Date.parse rolls '31 Feb' over to March, so the date must print back exactly as sent.
  const at = HTTP_DATE.test(value) ? Date.parse(value) : Number.NaN;
  const real = Number.isFinite(at) && new Date(at).toUTCString() === value;
  const until = real ? Math.ceil((at - Date.now()) / 1000) : Number.NaN;
  if (until > 0) return until;
  const field = typeof body === 'object' && body !== null && 'retryAfter' in body ? body.retryAfter : undefined;
  return typeof field === 'number' && field >= 0 ? field : undefined;
}

/** The response body as JSON, as text when it is not JSON, or `undefined` when empty. */
async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A non-empty string field of an error body, kept as sent (an open set), or `null`. */
function openString(fields: object, name: string): string | null {
  const value: unknown = name in fields ? Reflect.get(fields, name) : undefined;
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The API's id for the request (`X-Request-Id`), or `null` when the response names none. */
function requestIdOf(response: Response): string | null {
  return response.headers.get('x-request-id')?.trim() || null;
}

/**
 * The API error of a response that is not OK. `reason`, `param` and the rate limit's resource are open sets: any
 * non-empty string is kept as sent.
 */
function apiError(operation: OperationId, response: Response, body: unknown): WagyuApiError {
  const fields = typeof body === 'object' && body !== null ? body : {};
  const code = 'code' in fields && isApiErrorCode(fields.code) ? fields.code : 'request_failed';
  const stated = 'error' in fields && typeof fields.error === 'string' ? fields.error : undefined;
  const minAmountUsd =
    'minAmountUsd' in fields && typeof fields.minAmountUsd === 'number' ? fields.minAmountUsd : undefined;
  const maxPayees =
    'maxPayees' in fields &&
    typeof fields.maxPayees === 'number' &&
    Number.isSafeInteger(fields.maxPayees) &&
    fields.maxPayees >= 1
      ? fields.maxPayees
      : null;
  return new WagyuApiError({
    status: response.status,
    code,
    message: stated ?? `${response.status} ${response.statusText}`,
    operation,
    retryAfter: retryAfterSeconds(response.headers.get('retry-after'), body),
    minAmountUsd,
    reason: openString(fields, 'reason'),
    param: openString(fields, 'param'),
    requestId: requestIdOf(response),
    maxPayees,
    rateLimitResource: response.headers.get('x-ratelimit-resource')?.trim() || null,
    outcomeUnknown: outcomeUnknown(operation, response.status < 500 && stated !== undefined),
  });
}

/** An environment variable on runtimes that have them (Node, Bun, Deno); `undefined` in a browser. */
function readEnv(name: string): string | undefined {
  const runtime: unknown = Reflect.get(globalThis, 'process');
  if (typeof runtime !== 'object' || runtime === null || !('env' in runtime)) return undefined;
  const env: unknown = runtime.env;
  const value: unknown = typeof env === 'object' && env !== null ? Reflect.get(env, name) : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A rate limit or an outage: HTTP 429, 502, 503 or 504, or the codes `rate_limited` and `unavailable`. */
function isRetryableApiError(error: WagyuApiError): boolean {
  return RETRYABLE_STATUSES.has(error.status) || error.code === 'rate_limited' || error.code === 'unavailable';
}

/** @internal Whether a failure is worth another try later: a network failure, a timeout, a rate limit or an outage. */
export function isTransient(error: unknown): error is WagyuConnectionError | WagyuApiError {
  return error instanceof WagyuConnectionError || (error instanceof WagyuApiError && isRetryableApiError(error));
}

/**
 * @internal An error message without URLs: a fetch or WebSocket implementation can name the full URL, which may carry
 * an address.
 */
export function withoutUrls(message: string): string {
  return message.replaceAll(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>');
}

/** Sends API calls: URLs, credentials, timeouts, retries and errors. */
export class Transport {
  readonly #baseUrl: string;
  readonly #integratorKey: string | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeout: number;
  readonly #maxRetries: number;
  readonly #log: Logger;

  constructor(options: WagyuOptions = {}) {
    this.#baseUrl = (options.baseUrl ?? readEnv('WAGYU_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#integratorKey = options.integratorKey ?? readEnv('WAGYU_INTEGRATOR_KEY');
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const fromEnv = readEnv('WAGYU_LOG');
    const level = options.logLevel ?? (isLogLevel(fromEnv) ? fromEnv : 'warn');
    this.#log = leveledLogger(level, options.logger ?? console);
  }

  /** @internal The client's logger, at its level. */
  get log(): Logger {
    return this.#log;
  }

  /** @internal The WebSocket URL of a channel: the API origin, with `ws` for `http` and `wss` for `https`. */
  socketUrl(path: string): string {
    return `${this.#baseUrl.replace(/^http/, 'ws')}${path}`;
  }

  /**
   * @internal Sends an operation and reads its success response into the SDK's model with `translate`. A response
   * `translate` cannot read throws {@link WagyuResponseValidationError}.
   */
  async read<Operation extends OperationId, Model>(
    operation: Operation,
    translate: (body: Result<Operation>) => Model,
    call: Call = {},
    options: RequestOptions = {},
  ): Promise<Model> {
    const { body, requestId } = await this.#exchange(operation, call, options);
    try {
      return translate(body);
    } catch (cause) {
      throw new WagyuResponseValidationError({ operation, body, cause, requestId });
    }
  }

  /** @internal Sends an operation and returns its success response body, or throws a {@link WagyuError}. */
  async send<Operation extends OperationId>(
    operation: Operation,
    call: Call = {},
    options: RequestOptions = {},
  ): Promise<Result<Operation>> {
    return (await this.#exchange(operation, call, options)).body;
  }

  /** Sends an operation and returns its success response body with the API's id for the request. */
  async #exchange<Operation extends OperationId>(
    operation: Operation,
    call: Call,
    options: RequestOptions,
  ): Promise<{ body: Result<Operation>; requestId: string | null }> {
    const { method, path } = OPERATIONS[operation];
    const url = new URL(
      this.#baseUrl +
        path.replace(/\{(\w+)\}/g, (_, name: string) => {
          const value = call.path?.[name];
          if (value === undefined) throw new TypeError(`${operation}: missing path parameter "${name}"`);
          return encodeURIComponent(value);
        }),
    );
    for (const [name, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers = new Headers({ accept: 'application/json' });
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      const instead = RESERVED_HEADERS.get(name.toLowerCase());
      if (instead !== undefined) {
        throw new TypeError(`${operation}: the headers option cannot set ${name.toLowerCase()}: ${instead}`);
      }
      try {
        headers.set(name, value);
      } catch {
        // The runtime's own message quotes the name or the value, which can be a credential.
        throw new TypeError(`${operation}: the headers option holds a name or value that is not a valid header`);
      }
    }
    if (call.body !== undefined) headers.set('content-type', 'application/json');
    const integratorKey = options.integratorKey === undefined ? this.#integratorKey : options.integratorKey;
    if (integratorKey) headers.set('x-integrator-key', integratorKey);
    if (call.sessionId) headers.set('x-session-id', call.sessionId);
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);

    const maxRetries = isRetrySafe(operation) ? (options.maxRetries ?? this.#maxRetries) : 0;
    const timeout = options.timeout ?? this.#timeout;
    for (let attempt = 0; ; attempt += 1) {
      // The route's template, never the URL: ids, addresses and the destination proof stay out of the logs.
      this.#log.debug(`${method} ${path}`, { operation, attempt });
      const started = Date.now();
      const timer = AbortSignal.timeout(timeout);
      const signal = options.signal ? anySignal([options.signal, timer]) : timer;
      let response: Response;
      let data: unknown;
      try {
        response = await this.#fetch(url, { method, headers, body: body ?? null, signal });
        // Inside the try: a connection reset or a timeout while the body streams in is a connection failure too.
        data = await readJson(response);
      } catch (cause) {
        if (options.signal?.aborted) throw options.signal.reason;
        const created = unansweredCreate(operation);
        const details = { cause, operation, outcomeUnknown: outcomeUnknown(operation, false) };
        const error = timer.aborted
          ? new WagyuTimeoutError(`${operation}: no response within ${timeout} ms${created}`, details)
          : new WagyuConnectionError(
              `${operation}: ${cause instanceof Error ? withoutUrls(cause.message) : 'network error'}${created}`,
              details,
            );
        if (attempt >= maxRetries) {
          this.#log.error(error.message, { operation });
          throw error;
        }
        const wait = backoff(attempt);
        this.#log.warn(`${error.message}; retrying in ${Math.round(wait)} ms`, { operation, attempt });
        await sleep(wait, options.signal);
        continue;
      }
      this.#log.debug(`${response.status} ${method} ${path}`, { operation, ms: Date.now() - started });
      // Untyped JSON enters here; `read` checks it against the model.
      if (response.ok) return { body: data as Result<Operation>, requestId: requestIdOf(response) };
      const error = apiError(operation, response, data);
      const wait = error.retryAfter === undefined ? backoff(attempt) : error.retryAfter * 1000;
      if (attempt >= maxRetries || !isRetryableApiError(error) || wait > MAX_RETRY_AFTER) {
        if (response.status >= 500) this.#log.error(`${operation}: ${error.status} ${error.code}`, { operation });
        throw error;
      }
      this.#log.warn(`${operation}: ${error.status} ${error.code}; retrying in ${Math.round(wait)} ms`, {
        operation,
        attempt,
      });
      await sleep(wait, options.signal);
    }
  }
}

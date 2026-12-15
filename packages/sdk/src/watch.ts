import { WagyuApiError } from './errors.ts';
import type { Order } from './model.ts';
import type { Follower } from './realtime.ts';
import { anySignal, sleep } from './sleep.ts';
import { isTransient, type RequestOptions } from './transport.ts';

/** The minimum interval between two reads of an order, in milliseconds, set by the API. */
export const MIN_POLL_INTERVAL = 30_000;

/** The polling interval: `requested`, or the API's minimum by default. Throws when `requested` is below the minimum. */
function pollInterval(requested: number | undefined): number {
  const interval = requested ?? MIN_POLL_INTERVAL;
  if (interval < MIN_POLL_INTERVAL) {
    throw new RangeError(`interval must be at least ${MIN_POLL_INTERVAL} ms (the API's polling rule), got ${interval}`);
  }
  return interval;
}

/** Options for following an order. */
export interface WatchOptions extends RequestOptions {
  /** Milliseconds between two reads. At least 30,000 (the API's polling rule), which is also the default. */
  readonly interval?: number | undefined;
  /**
   * Stop after this many milliseconds, even if the order is not final. Without it, a watch runs until the order is
   * final, and an order nobody pays never is.
   */
  readonly maxWait?: number | undefined;
  /**
   * Also follow the order over the API's WebSocket, when the ref carries a `sessionId` and the runtime has a
   * WebSocket: a change then arrives as it happens. Polling continues underneath. TypeScript only. Default `false`.
   */
  readonly realtime?: boolean | undefined;
}

/** Options for `wait`. */
export interface WaitOptions extends WatchOptions {
  /** Called with each new state of the order, including the first read. */
  readonly onUpdate?: ((order: Order) => void) | undefined;
}

/**
 * The part of an order a watch compares between two reads: everything the customer can see change, deposit
 * confirmations, transactions, each payee's payment and the delivery time included.
 */
function visibleState(order: Order): string {
  const recovery = order.refundRecovery;
  return JSON.stringify([
    order.status,
    order.stage,
    order.nextAction,
    order.notice,
    order.deposit.address,
    order.deposit.arrived?.atomic ?? null,
    order.deposit.confirmations?.received ?? null,
    order.transactions.map((transaction) => [transaction.type, transaction.hash]),
    order.type === 'swap' ? (order.swap.to?.atomic ?? null) : null,
    order.failureReason,
    order.rewards?.status ?? null,
    recovery && [recovery.phase, recovery.destination, recovery.amount?.atomic ?? null],
    order.payoutAddressPosition,
    order.delivery?.sendBy ?? null,
    order.payees.map((payee) => [payee.address, payee.received?.atomic ?? null, payee.payout?.hash ?? null]),
  ]);
}

/** @internal Subscribes a watch to the order's frames: how to stop, or `undefined` when the watch polls only. */
export type Follow = (follower: Follower) => (() => void) | undefined;

/** Resolves after `ms`, or as soon as `wake` is called; rejects with the signal's reason as soon as it aborts. */
function pause(ms: number, signal: AbortSignal | undefined): { done: Promise<void>; wake: () => void } {
  const early = new AbortController();
  const done = sleep(ms, signal ? anySignal([signal, early.signal]) : early.signal).catch((reason: unknown) => {
    if (!early.signal.aborted) throw reason;
  });
  return { done, wake: () => early.abort() };
}

/**
 * Reads an order every `interval` and yields it whenever its visible state changes, until it is final or `maxWait`
 * has passed. A network failure, rate limit or outage does not end the watch: it tries again on the next tick (or
 * after `Retry-After`, when longer), until the deadline. Other errors are thrown.
 *
 * With `follow`, frames of the order are yielded the same way as they arrive, the polling going on underneath; a read
 * that started before the last frame arrived is older than it, and dropped. Such a watch waits for frames until the
 * deadline.
 */
export async function* watchOrder(
  read: (options: RequestOptions) => Promise<Order>,
  options: WatchOptions = {},
  follow?: Follow,
): AsyncGenerator<Order, void, undefined> {
  const interval = pollInterval(options.interval);
  const deadline = options.maxWait === undefined ? undefined : Date.now() + options.maxWait;
  let previous: string | undefined;
  /** The latest frame not yet handled, and how many frames arrived so far. */
  let frame: Order | undefined;
  let frames = 0;
  /** When the next read starts, and the earliest the API allows it: a reconnect pulls `next` forward to that. */
  let next = Date.now();
  let earliest = next;
  let wake: (() => void) | undefined;
  const stop = follow?.({
    order: (order) => {
      frame = order;
      frames += 1;
      wake?.();
    },
    reconnected: () => {
      next = Math.min(next, Math.max(earliest, Date.now()));
      wake?.();
    },
  });
  try {
    for (;;) {
      let order: Order | undefined = frame;
      frame = undefined;
      if (order === undefined && Date.now() >= next) {
        const started = Date.now();
        const framesBefore = frames;
        let wait = interval;
        earliest = started + interval;
        try {
          const result = await read(options);
          if (frames === framesBefore) order = result;
        } catch (error) {
          if (!isTransient(error)) throw error;
          const retryAfter = error instanceof WagyuApiError ? error.retryAfter : undefined;
          if (retryAfter !== undefined) wait = Math.max(interval, retryAfter * 1000);
          // At the deadline, a watch that never read the order has nothing to show but the error.
          if (deadline !== undefined && Date.now() + wait > deadline && previous === undefined) throw error;
          if (wait > interval) earliest = Date.now() + wait;
        }
        next = Date.now() + wait;
      }
      if (order !== undefined) {
        const state = visibleState(order);
        if (state !== previous) {
          previous = state;
          yield order;
        }
        if (order.final) return;
      }
      if (deadline !== undefined) {
        // Without frames to wait for, a watch whose next read falls past the deadline ends now.
        if (Date.now() >= deadline || (stop === undefined && next > deadline)) return;
      }
      if (frame !== undefined) continue;
      const until = deadline === undefined ? next : Math.min(next, deadline);
      const pending = pause(until - Date.now(), options.signal);
      wake = pending.wake;
      await pending.done;
      wake = undefined;
    }
  } finally {
    stop?.();
  }
}

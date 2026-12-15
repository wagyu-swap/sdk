// Follows owned orders over the API's owner channel: one socket per client, opened when a watch asks for it and closed
// when the last one ends. Each frame is a complete order, read through the same adapter as a REST read. The watch keeps
// polling underneath (watch.ts): a frame only makes an update arrive sooner, and the server drops a subscription whose
// access lapsed without a frame or a close, which only polling notices.

import type { OrderRef } from './access.ts';
import { toOrder } from './adapt.ts';
import { ORDER_EVENTS_PATH, type OrderSnapshot, type OrderSubscription } from './generated/realtime.ts';
import type { Order } from './model.ts';
import { type Logger, withoutUrls } from './transport.ts';

/** The server re-sends the snapshot of every subscription this often. */
const HEARTBEAT = 20_000;
/** The server's limits per socket: past them it closes the socket. */
const MAX_SUBSCRIPTIONS = 50;
const MAX_MESSAGES_PER_MINUTE = 100;
/** The close of a refused subscribe, or of a message the server does not accept. It names no order. */
const REFUSED = 4404;
const MIN_RECONNECT_DELAY = 1_000;
const MAX_RECONNECT_DELAY = 30_000;
/** A connection open this long resets the reconnect delay. */
const HEALTHY = 60_000;

/** @internal What a watch hears from the socket. */
export interface Follower {
  /** A frame of the order, read into the model. */
  order(order: Order): void;
  /** The socket is open again after a drop: frames may have been missed. */
  reconnected(): void;
}

/** An order the socket follows, with the session that owns it and the watches following it. */
interface Followed {
  readonly sessionId: string;
  readonly followers: Set<Follower>;
  /** Whether a subscribe for it was sent on the current socket. */
  subscribed: boolean;
}

/** The order id a frame states, read before the frame goes through the model. */
function frameOrderId(frame: unknown): string | undefined {
  if (typeof frame !== 'object' || frame === null || !('orderId' in frame)) return undefined;
  return typeof frame.orderId === 'string' ? frame.orderId : undefined;
}

/** @internal The client's socket to the owner channel, shared by every watch with `realtime: true`. */
export class Realtime {
  readonly #url: string;
  readonly #WebSocket: typeof globalThis.WebSocket | undefined;
  readonly #log: Logger;
  readonly #orders = new Map<string, Followed>();
  #socket: WebSocket | undefined;
  /** When the current socket opened, or `undefined` until it does. */
  #openedAt: number | undefined;
  /** Whether a socket of this client was ever open, so the next open is a reconnect. */
  #wasOpen = false;
  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** The orders to subscribe on the current socket, in order: one at a time. */
  #queue: string[] = [];
  /** The order whose subscribe was sent and whose first snapshot has not arrived: a refusal now is its own. */
  #pending: string | undefined;
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribes: string[] = [];
  /** When each message of the last minute was sent on the current socket. */
  #sent: number[] = [];
  #sendTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string, WebSocket: typeof globalThis.WebSocket | undefined, log: Logger) {
    this.#url = url;
    this.#WebSocket = WebSocket;
    this.#log = log;
  }

  /**
   * Sends each frame of an owned order to `follower` until the returned function is called. Returns `undefined` when
   * the order cannot be followed here (a read-only ref, no WebSocket, or the socket's subscription limit): the watch
   * then polls only.
   */
  follow(ref: OrderRef, follower: Follower): (() => void) | undefined {
    if (!('sessionId' in ref) || typeof ref.sessionId !== 'string') {
      this.#log.debug('realtime follows owned orders only: polling');
      return undefined;
    }
    if (this.#WebSocket === undefined) {
      this.#log.debug('realtime needs a WebSocket, and this runtime has none: polling');
      return undefined;
    }
    const { id, sessionId } = ref;
    let followed = this.#orders.get(id);
    if (followed === undefined) {
      if (this.#orders.size >= MAX_SUBSCRIPTIONS) {
        this.#log.debug(`realtime follows at most ${MAX_SUBSCRIPTIONS} orders per client: polling`);
        return undefined;
      }
      followed = { sessionId, followers: new Set(), subscribed: false };
      this.#orders.set(id, followed);
      this.#queue.push(id);
      if (this.#socket === undefined && this.#reconnectTimer === undefined) this.#connect();
      else this.#pump();
    }
    const entry = followed;
    entry.followers.add(follower);
    return () => this.#unfollow(id, entry, follower);
  }

  #unfollow(id: string, followed: Followed, follower: Follower): void {
    followed.followers.delete(follower);
    // An order the socket dropped after a refusal is already gone.
    if (followed.followers.size > 0 || this.#orders.get(id) !== followed) return;
    this.#orders.delete(id);
    this.#queue = this.#queue.filter((each) => each !== id);
    if (this.#orders.size === 0) {
      this.#close();
      return;
    }
    if (followed.subscribed) this.#unsubscribes.push(id);
    if (this.#pending === id) this.#settlePending();
    else this.#pump();
  }

  #connect(): void {
    const WebSocket = this.#WebSocket;
    if (WebSocket === undefined) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.#url);
    } catch (cause) {
      this.#log.debug(`realtime: ${ORDER_EVENTS_PATH} did not open: ${withoutUrls(String(cause))}`);
      this.#reconnect();
      return;
    }
    this.#socket = socket;
    socket.addEventListener('open', () => this.#opened(socket));
    socket.addEventListener('message', (event) => this.#frame(socket, event.data));
    socket.addEventListener('close', (event) => this.#closed(socket, event.code));
    // The close that follows an error reconnects. A WebSocket built on an event emitter, such as `ws`, throws an
    // error nobody listens for out of the process instead.
    socket.addEventListener('error', () => undefined);
  }

  #opened(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#openedAt = Date.now();
    this.#log.debug(`realtime: ${ORDER_EVENTS_PATH} open`);
    this.#queue = [...this.#orders.keys()];
    this.#pump();
    if (this.#wasOpen) {
      for (const followed of this.#orders.values()) for (const follower of followed.followers) follower.reconnected();
    }
    this.#wasOpen = true;
  }

  /** Sends what is waiting, within the server's message limit: unsubscribes, then the next subscribe. */
  #pump(): void {
    const socket = this.#socket;
    if (socket === undefined || this.#openedAt === undefined || this.#sendTimer !== undefined) return;
    for (;;) {
      const message = this.#nextMessage();
      if (message === undefined) return;
      const now = Date.now();
      this.#sent = this.#sent.filter((at) => now - at < 60_000);
      const oldest = this.#sent[0];
      if (this.#sent.length >= MAX_MESSAGES_PER_MINUTE && oldest !== undefined) {
        this.#sendTimer = setTimeout(
          () => {
            this.#sendTimer = undefined;
            this.#pump();
          },
          oldest + 60_000 - now,
        );
        return;
      }
      this.#sent.push(now);
      if (message.type === 'subscribe') {
        this.#queue.shift();
        const followed = this.#orders.get(message.orderId);
        if (followed) followed.subscribed = true;
        this.#pending = message.orderId;
        // The server answers a subscribe with a snapshot, then one every heartbeat. Without one, it dropped the
        // subscription: polling covers that order, and the next subscribe goes out.
        this.#pendingTimer = setTimeout(() => this.#settlePending(), 2 * HEARTBEAT);
      } else {
        this.#unsubscribes.shift();
      }
      socket.send(JSON.stringify(message));
    }
  }

  #nextMessage(): OrderSubscription | undefined {
    const unsubscribe = this.#unsubscribes[0];
    if (unsubscribe !== undefined) return { type: 'unsubscribe', orderId: unsubscribe };
    const next = this.#queue[0];
    const followed = next === undefined ? undefined : this.#orders.get(next);
    if (this.#pending !== undefined || next === undefined || followed === undefined) return undefined;
    return { type: 'subscribe', orderId: next, sessionId: followed.sessionId };
  }

  #settlePending(): void {
    clearTimeout(this.#pendingTimer);
    this.#pendingTimer = undefined;
    this.#pending = undefined;
    this.#pump();
  }

  #frame(socket: WebSocket, data: unknown): void {
    if (this.#socket !== socket) return;
    let frame: unknown;
    try {
      frame = typeof data === 'string' ? JSON.parse(data) : undefined;
    } catch {
      frame = undefined;
    }
    const id = frameOrderId(frame);
    if (id === undefined) {
      this.#log.debug(`realtime: a frame on ${ORDER_EVENTS_PATH} names no order; dropped`);
      return;
    }
    if (id === this.#pending) this.#settlePending();
    const followed = this.#orders.get(id);
    if (followed === undefined) return;
    let order: Order;
    try {
      // The server checks each frame against the order read's contract; the model reads it as it reads that.
      order = toOrder(frame as OrderSnapshot);
    } catch {
      this.#log.debug(`realtime: a frame on ${ORDER_EVENTS_PATH} the SDK cannot read; dropped`);
      return;
    }
    for (const follower of followed.followers) follower.order(order);
  }

  #closed(socket: WebSocket, code: number): void {
    if (this.#socket !== socket) return;
    const healthy = this.#openedAt !== undefined && Date.now() - this.#openedAt >= HEALTHY;
    const refused = code === REFUSED ? this.#pending : undefined;
    this.#reset();
    this.#log.debug(`realtime: ${ORDER_EVENTS_PATH} closed (${code})`);
    if (refused !== undefined) {
      // Subscribes go out one at a time, so the refusal is the pending one's: that order is followed by polling.
      this.#orders.delete(refused);
      this.#log.debug('realtime: a subscribe was refused: that order is followed by polling only');
    }
    if (healthy) this.#attempt = 0;
    if (this.#orders.size > 0) this.#reconnect();
  }

  /** Opens a new socket after a full-jitter delay that doubles from 1 s up to 30 s. */
  #reconnect(): void {
    const delay = Math.random() * Math.min(MAX_RECONNECT_DELAY, MIN_RECONNECT_DELAY * 2 ** this.#attempt);
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connect();
    }, delay);
  }

  /** Forgets the current socket and everything sent on it. */
  #reset(): void {
    clearTimeout(this.#pendingTimer);
    clearTimeout(this.#sendTimer);
    this.#socket = undefined;
    this.#openedAt = undefined;
    this.#pending = undefined;
    this.#pendingTimer = undefined;
    this.#sendTimer = undefined;
    this.#queue = [];
    this.#unsubscribes = [];
    this.#sent = [];
    for (const followed of this.#orders.values()) followed.subscribed = false;
  }

  /** Closes the socket: no watch follows an order any more. */
  #close(): void {
    const socket = this.#socket;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#reset();
    this.#attempt = 0;
    this.#wasOpen = false;
    socket?.close(1000);
  }
}

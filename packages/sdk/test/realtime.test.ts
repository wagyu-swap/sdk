import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { make } from '../src/effect.ts';
import { type Logger, MIN_POLL_INTERVAL, type Order, Wagyu, type WagyuOptions } from '../src/index.ts';
import { json } from './fake-api.ts';

const fixture: { orders: { name: string; wire: Record<string, unknown> }[] } = JSON.parse(
  readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'),
);

/** An order of the fixture, as the API sends it for `id`: the body of a REST read and of a frame. */
function snapshot(name: string, id = 'SW1'): Record<string, unknown> {
  const entry = fixture.orders.find((each) => each.name === name);
  if (!entry) throw new Error(`no fixture ${name}`);
  return { ...entry.wire, orderId: id };
}

/** A WebSocket the test drives: it records what the client sends, and opens, sends frames and closes on demand. */
class FakeSocket extends EventTarget {
  static readonly all: FakeSocket[] = [];
  readonly url: string;
  readonly sent: { readonly type: string; readonly orderId: string; readonly sessionId?: string }[] = [];
  closedWith: number | undefined;

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.all.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code: number): void {
    this.closedWith = code;
  }

  open(): void {
    this.dispatchEvent(new Event('open'));
  }

  frame(body: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(body) }));
  }

  /** The server closes the socket. */
  drop(code: number): void {
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }

  /** The orders subscribed, in order. */
  get subscribed(): string[] {
    return this.sent.filter((message) => message.type === 'subscribe').map((message) => message.orderId);
  }
}

function lastSocket(): FakeSocket {
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error('no socket was opened');
  return socket;
}

/** A logger that records every line. */
function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const keep = (level: string) => (message: string, details?: Readonly<Record<string, unknown>>) => {
    lines.push(`${level} ${message} ${JSON.stringify(details ?? {})}`);
  };
  return { lines, error: keep('error'), warn: keep('warn'), info: keep('info'), debug: keep('debug') };
}

/** A client whose REST reads answer `current()` for every order, with the fake WebSocket. */
function client(current: (id: string) => Record<string, unknown>, options: WagyuOptions = {}) {
  const reads: string[] = [];
  const wagyu = new Wagyu({
    fetch: async (input) => {
      const id = new URL(String(input)).pathname.split('/').at(-1) ?? '';
      reads.push(id);
      return json(current(id));
    },
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    baseUrl: 'https://api.example.com',
    ...options,
  });
  return { wagyu, reads };
}

/** Follows `iterable` in the background, keeping every status it yields. */
function collect(iterable: AsyncIterable<Order>): { seen: string[]; done: Promise<void> } {
  const seen: string[] = [];
  const done = (async () => {
    for await (const order of iterable) seen.push(order.status);
  })();
  return { seen, done };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeSocket.all.length = 0;
});

describe('a realtime watch', () => {
  it('subscribes an owned order on the owner channel, with the session in the message only', async () => {
    vi.useFakeTimers();
    const { wagyu } = client(() => snapshot('swap-awaiting'));
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 'session-1' }, { realtime: true, maxWait: 1 }));
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(1);
    await watch.done;

    expect(lastSocket().url).toBe('wss://api.example.com/v2/orders/events');
    expect(lastSocket().sent).toEqual([{ type: 'subscribe', orderId: 'SW1', sessionId: 'session-1' }]);
  });

  it('yields a frame as it arrives, and keeps polling every 30 s underneath', async () => {
    vi.useFakeTimers();
    let current = snapshot('swap-awaiting');
    const { wagyu, reads } = client(() => current);
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    const socket = lastSocket();
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.seen).toEqual(['awaiting_deposit']);

    current = snapshot('swap-processing-confirming');
    socket.frame(current);
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.seen).toEqual(['awaiting_deposit', 'processing']);
    expect(reads).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);
    expect(reads).toHaveLength(2);
    current = snapshot('swap-completed');
    socket.frame(current);
    await watch.done;
    expect(watch.seen).toEqual(['awaiting_deposit', 'processing', 'completed']);
    // The last watch ended: the socket closes.
    expect(socket.closedWith).toBe(1000);
  });

  it('neither yields nor reads on the 20 s heartbeat’s identical snapshots', async () => {
    vi.useFakeTimers();
    const { wagyu, reads } = client(() => snapshot('swap-awaiting'));
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true, maxWait: 60_000 }));
    const socket = lastSocket();
    socket.open();
    for (let elapsed = 0; elapsed < 60_000; elapsed += 20_000) {
      socket.frame(snapshot('swap-awaiting'));
      await vi.advanceTimersByTimeAsync(20_000);
    }
    await watch.done;

    expect(watch.seen).toEqual(['awaiting_deposit']);
    // The reads of the polling floor only: at 0, 30 and 60 s.
    expect(reads).toHaveLength(3);
  });

  it('drops a REST read that started before the last frame arrived', async () => {
    vi.useFakeTimers();
    let answer: ((response: Response) => void) | undefined;
    const wagyu = new Wagyu({
      fetch: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
      WebSocket: FakeSocket as unknown as typeof WebSocket,
    });
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true, maxWait: 10_000 }));
    const socket = lastSocket();
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    socket.frame(snapshot('swap-processing-confirming'));
    await vi.advanceTimersByTimeAsync(0);
    answer?.(json(snapshot('swap-awaiting')));
    await vi.advanceTimersByTimeAsync(10_000);
    await watch.done;

    expect(watch.seen).toEqual(['processing']);
  });

  it('drops a frame the SDK cannot read, and logs no URL or session', async () => {
    vi.useFakeTimers();
    const logger = recordingLogger();
    const { wagyu } = client(() => snapshot('swap-awaiting'), { logLevel: 'debug', logger });
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 'secret-session' }, { realtime: true }));
    const socket = lastSocket();
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    socket.frame({ orderId: 'SW1', product: 'liquidity' });
    socket.frame(snapshot('swap-completed'));
    await watch.done;

    expect(watch.seen).toEqual(['awaiting_deposit', 'completed']);
    const all = logger.lines.join('\n');
    expect(all).toContain('cannot read; dropped');
    expect(all).not.toMatch(/secret-session|example\.com|wss:/);
  });

  it('keeps a subscription the server dropped silently going by polling', async () => {
    vi.useFakeTimers();
    let current = snapshot('swap-awaiting');
    const { wagyu, reads } = client(() => current);
    const watch = collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    const socket = lastSocket();
    socket.open();
    socket.frame(current);
    await vi.advanceTimersByTimeAsync(0);
    // The server stops sending frames for the order, with no close: the next poll still sees the change.
    current = snapshot('swap-completed');
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);
    await watch.done;

    expect(watch.seen).toEqual(['awaiting_deposit', 'completed']);
    expect(reads).toHaveLength(2);
  });

  it('polls only for a read-only ref, logging why once', async () => {
    vi.useFakeTimers();
    const logger = recordingLogger();
    const { wagyu, reads } = client(() => snapshot('swap-completed'), { logLevel: 'debug', logger });
    await collect(wagyu.orders.watch({ id: 'SW1', recipient: '4A' }, { realtime: true })).done;

    expect(FakeSocket.all).toEqual([]);
    expect(reads).toHaveLength(1);
    expect(logger.lines.filter((line) => line.includes('owned orders only'))).toHaveLength(1);
  });

  it('polls only where the runtime has no WebSocket', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', undefined);
    const logger = recordingLogger();
    const { wagyu } = client(() => snapshot('swap-completed'), { WebSocket: undefined, logLevel: 'debug', logger });
    const done = await wagyu.orders.wait({ id: 'SW1', sessionId: 's' }, { realtime: true });

    expect(done.status).toBe('completed');
    expect(logger.lines.filter((line) => line.includes('needs a WebSocket'))).toHaveLength(1);
  });

  it('waits for the deposit address over the socket', async () => {
    vi.useFakeTimers();
    const pending = { ...snapshot('bridge-withdraw-awaiting', 'wd_1'), xmr1DepositAddress: null };
    const { wagyu, reads } = client(() => pending);
    const deposit = wagyu.orders.deposit({ id: 'wd_1', sessionId: 's' }, { realtime: true });
    const socket = lastSocket();
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    socket.frame(snapshot('bridge-withdraw-awaiting', 'wd_1'));

    await expect(deposit).resolves.toMatchObject({ address: expect.any(String) });
    expect(reads).toHaveLength(1);
    expect(socket.closedWith).toBe(1000);
  });
});

describe('the realtime socket', () => {
  it('is shared by the watches of one client, subscribes one order at a time, and unsubscribes what ends', async () => {
    vi.useFakeTimers();
    const { wagyu } = client((id) => snapshot('swap-awaiting', id));
    const first = new AbortController();
    const a = collect(wagyu.orders.watch({ id: 'A', sessionId: 's' }, { realtime: true, signal: first.signal }));
    const b = collect(wagyu.orders.watch({ id: 'B', sessionId: 's' }, { realtime: true }));
    await vi.advanceTimersByTimeAsync(0);
    const socket = lastSocket();
    socket.open();
    expect(FakeSocket.all).toHaveLength(1);
    expect(socket.subscribed).toEqual(['A']);
    socket.frame(snapshot('swap-awaiting', 'A'));
    expect(socket.subscribed).toEqual(['A', 'B']);

    first.abort();
    await expect(a.done).rejects.toThrow();
    expect(socket.sent.at(-1)).toEqual({ type: 'unsubscribe', orderId: 'A' });
    expect(socket.closedWith).toBeUndefined();
    socket.frame(snapshot('swap-completed', 'B'));
    await b.done;
    expect(socket.closedWith).toBe(1000);
  });

  it('blames a 4404 on the pending subscribe alone: that order polls, the others resubscribe', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { wagyu, reads } = client((id) => snapshot('swap-awaiting', id));
    collect(wagyu.orders.watch({ id: 'A', sessionId: 's' }, { realtime: true }));
    collect(wagyu.orders.watch({ id: 'B', sessionId: 's' }, { realtime: true }));
    await vi.advanceTimersByTimeAsync(0);
    const socket = lastSocket();
    socket.open();
    socket.frame(snapshot('swap-awaiting', 'A'));
    socket.drop(4404);
    await vi.advanceTimersByTimeAsync(500);

    const next = lastSocket();
    expect(next).not.toBe(socket);
    next.open();
    expect(next.subscribed).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);
    // B is still followed: by polling.
    expect(reads.filter((id) => id === 'B')).toHaveLength(2);
  });

  it('moves on to the next subscribe when the server never answers one', async () => {
    vi.useFakeTimers();
    const { wagyu } = client((id) => snapshot('swap-awaiting', id));
    collect(wagyu.orders.watch({ id: 'A', sessionId: 's' }, { realtime: true }));
    collect(wagyu.orders.watch({ id: 'B', sessionId: 's' }, { realtime: true }));
    await vi.advanceTimersByTimeAsync(0);
    const socket = lastSocket();
    socket.open();
    await vi.advanceTimersByTimeAsync(39_999);
    expect(socket.subscribed).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.subscribed).toEqual(['A', 'B']);
  });

  it('reconnects with a jittered backoff that doubles up to 30 s and resets after a healthy minute', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { wagyu, reads } = client(() => snapshot('swap-awaiting'));
    collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    await vi.advanceTimersByTimeAsync(0);
    const delays: number[] = [];
    for (let drop = 0; drop < 7; drop += 1) {
      const socket = lastSocket();
      socket.drop(1013);
      const opened = FakeSocket.all.length;
      let waited = 0;
      while (FakeSocket.all.length === opened) {
        await vi.advanceTimersByTimeAsync(250);
        waited += 250;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000]);

    const healthy = lastSocket();
    healthy.open();
    expect(healthy.subscribed).toEqual(['SW1']);
    await vi.advanceTimersByTimeAsync(60_000);
    healthy.drop(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all.at(-1)).not.toBe(healthy);
    // Reconnects never read faster than the polling rule: one read per 30 s, from the first.
    const elapsed = 500 + 1000 + 2000 + 4000 + 8000 + 15_000 + 15_000 + 60_000 + 500;
    expect(reads).toHaveLength(Math.floor(elapsed / MIN_POLL_INTERVAL) + 1);
  });

  it('reads as soon as the polling rule allows after a reconnect, never sooner', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const starts: number[] = [];
    // Each read takes 5 s: the next poll is due 30 s after the end of the last one, the rule allows it 5 s earlier.
    const wagyu = new Wagyu({
      fetch: async () => {
        starts.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return json(snapshot('swap-awaiting'));
      },
      WebSocket: FakeSocket as unknown as typeof WebSocket,
    });
    const begin = Date.now();
    collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(starts).toHaveLength(1);
    lastSocket().drop(1006);
    await vi.advanceTimersByTimeAsync(0);
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(0);

    expect(starts.map((at) => at - begin)).toEqual([0, 31_000]);
  });

  it('keeps a Retry-After wait through a reconnect', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const replies = [
      json({ code: 'rate_limited', error: 'slow down' }, { status: 429, headers: { 'retry-after': '90' } }),
      json(snapshot('swap-awaiting')),
      json(snapshot('swap-awaiting')),
    ];
    const starts: number[] = [];
    const wagyu = new Wagyu({
      fetch: async () => {
        starts.push(Date.now());
        const reply = replies.shift();
        if (!reply) throw new Error('no reply queued');
        return reply;
      },
      WebSocket: FakeSocket as unknown as typeof WebSocket,
      maxRetries: 0,
    });
    const begin = Date.now();
    collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(40_000);
    lastSocket().drop(1006);
    await vi.advanceTimersByTimeAsync(0);
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(50_000);

    expect(starts.map((at) => at - begin)).toEqual([0, 90_000]);
  });

  it('follows at most 50 orders, then polls', async () => {
    vi.useFakeTimers();
    const logger = recordingLogger();
    const { wagyu } = client((id) => snapshot('swap-awaiting', id), { logLevel: 'debug', logger });
    for (let index = 0; index < 51; index += 1) {
      collect(wagyu.orders.watch({ id: `O${index}`, sessionId: 's' }, { realtime: true }));
    }
    await vi.advanceTimersByTimeAsync(0);
    const socket = lastSocket();
    socket.open();
    for (let index = 0; index < 51; index += 1) socket.frame(snapshot('swap-awaiting', `O${index}`));

    expect(socket.subscribed).toHaveLength(50);
    expect(logger.lines.filter((line) => line.includes('at most 50 orders'))).toHaveLength(1);
  });

  it('sends at most 100 messages a minute', async () => {
    vi.useFakeTimers();
    const { wagyu } = client((id) => snapshot('swap-awaiting', id));
    const watches = new Map<string, AbortController>();
    const follow = (id: string) => {
      const controller = new AbortController();
      watches.set(id, controller);
      collect(wagyu.orders.watch({ id, sessionId: 's' }, { realtime: true, signal: controller.signal })).done.catch(
        () => undefined,
      );
    };
    follow('keep');
    await vi.advanceTimersByTimeAsync(0);
    const socket = lastSocket();
    socket.open();
    socket.frame(snapshot('swap-awaiting', 'keep'));
    // Each order subscribed then ended: two messages.
    for (let index = 0; index < 50; index += 1) {
      follow(`O${index}`);
      socket.frame(snapshot('swap-awaiting', `O${index}`));
      watches.get(`O${index}`)?.abort();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(socket.sent).toHaveLength(100);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(socket.sent).toHaveLength(100);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.sent).toHaveLength(101);
  });

  it('logs a WebSocket that cannot open without its URL, and polls', async () => {
    vi.useFakeTimers();
    const logger = recordingLogger();
    class Refusing {
      constructor(url: string) {
        throw new TypeError(`cannot open ${url}`);
      }
    }
    const { wagyu } = client(() => snapshot('swap-completed'), {
      WebSocket: Refusing as unknown as typeof WebSocket,
      logLevel: 'debug',
      logger,
    });
    await expect(wagyu.orders.wait({ id: 'SW1', sessionId: 's' }, { realtime: true })).resolves.toMatchObject({
      status: 'completed',
    });

    const all = logger.lines.join('\n');
    expect(all).toContain('did not open: TypeError: cannot open <url>');
    expect(all).not.toContain('example.com');
  });
  it('reconnects after an error on a WebSocket built on an event emitter, which would otherwise throw it', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    // The shape of `ws`: listeners go through `on`, and an 'error' nobody listens for is thrown.
    const sockets: Emitting[] = [];
    class Emitting extends EventEmitter {
      constructor() {
        super();
        sockets.push(this);
      }
      addEventListener(type: string, listener: (event: unknown) => void): void {
        this.on(type, listener);
      }
      send(): void {}
      close(): void {}
    }
    const { wagyu } = client(() => snapshot('swap-awaiting'), { WebSocket: Emitting as unknown as typeof WebSocket });
    collect(wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }));
    await vi.advanceTimersByTimeAsync(0);
    const [refused] = sockets;
    expect(() => refused?.emit('error', new Error('connect ECONNREFUSED'))).not.toThrow();
    refused?.emit('close', { code: 1006 });
    await vi.advanceTimersByTimeAsync(0);

    expect(sockets).toHaveLength(2);
  });
});

describe('a realtime watch in Effect', () => {
  it('closes the socket when the stream is interrupted', async () => {
    const wagyu = make({
      fetch: async () => json(snapshot('swap-awaiting')),
      WebSocket: FakeSocket as unknown as typeof WebSocket,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Stream.runDrain(
          wagyu.orders.watch({ id: 'SW1', sessionId: 's' }, { realtime: true }),
        ).pipe(Effect.forkChild);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        lastSocket().open();
        expect(lastSocket().subscribed).toEqual(['SW1']);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(lastSocket().closedWith).toBe(1000);
  });
});

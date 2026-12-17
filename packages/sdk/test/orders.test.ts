import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MIN_POLL_INTERVAL,
  type Order,
  type OwnedOrderRef,
  type RequestOptions,
  Wagyu,
  WagyuApiError,
  WagyuConnectionError,
  WagyuDepositAddressError,
  WagyuError,
  WagyuReadBackError,
  WagyuResponseValidationError,
} from '../src/index.ts';
import { fakeApi, json } from './fake-api.ts';

const fixture: { orders: { name: string; wire: Record<string, unknown> }[] } = JSON.parse(
  readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'),
);
const wire = (name: string): Record<string, unknown> => {
  const entry = fixture.orders.find((each) => each.name === name);
  if (!entry) throw new Error(`no fixture ${name}`);
  return entry.wire;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('orders.get', () => {
  it('reads each product from its own route, by the id’s prefix', async () => {
    const api = fakeApi(
      json(wire('swap-awaiting')),
      json(wire('bridge-withdraw-awaiting')),
      json(wire('coinflip-awaiting')),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });

    expect((await wagyu.orders.get({ id: 'SWAWAITING', sessionId: 's' })).type).toBe('swap');
    expect((await wagyu.orders.get({ id: 'wd_EXAMPLE1', recipient: '4A' })).type).toBe('bridge');
    expect((await wagyu.orders.get({ id: 'cf_EXAMPLE1', sessionId: 's' })).type).toBe('coinflip');
    expect(api.requests.map((request) => request.url.pathname)).toEqual([
      '/v2/swaps/SWAWAITING',
      '/v2/bridges/wd_EXAMPLE1',
      '/v2/coinflips/cf_EXAMPLE1',
    ]);
    expect(api.requests[1]?.url.searchParams.get('verify')).toBe('4A');
  });

  it('reads an id without a prefix as a bridge order when it is not a swap, then remembers', async () => {
    const api = fakeApi(
      json({ code: 'not_found', error: 'Not found.' }, { status: 404 }),
      json(wire('bridge-deposit-completed')),
      json(wire('bridge-deposit-completed')),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });

    expect((await wagyu.orders.get({ id: 'OLDBRIDGE', sessionId: 's' })).type).toBe('bridge');
    await wagyu.orders.get({ id: 'OLDBRIDGE', sessionId: 's' });
    expect(api.requests.map((request) => request.url.pathname)).toEqual([
      '/v2/swaps/OLDBRIDGE',
      '/v2/bridges/OLDBRIDGE',
      '/v2/bridges/OLDBRIDGE',
    ]);
  });
});

describe('following an order', () => {
  it('yields each change once, every 30 seconds, and stops when final', async () => {
    vi.useFakeTimers();
    const api = fakeApi(
      json(wire('swap-awaiting')),
      json(wire('swap-awaiting')),
      json(wire('swap-processing-confirming')),
      json(wire('swap-failed')),
      json(wire('swap-completed')),
    );
    const seen: string[] = [];
    const watching = (async () => {
      for await (const order of new Wagyu({ fetch: api.fetch }).orders.watch({ id: 'SW1', sessionId: 's' })) {
        seen.push(order.status);
      }
    })();

    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL - 1);
    expect(api.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4 * MIN_POLL_INTERVAL);
    await watching;

    expect(seen).toEqual(['awaiting_deposit', 'processing', 'failed', 'completed']);
  });

  it('returns the final order and reports every update', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json(wire('bridge-deposit-processing-confirming')), json(wire('bridge-deposit-refunded')));
    const updates: string[] = [];
    const done = new Wagyu({ fetch: api.fetch }).orders.wait(
      { id: 'dep_EXAMPLE1', sessionId: 's' },
      { onUpdate: (order) => updates.push(order.status) },
    );
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);

    await expect(done).resolves.toMatchObject({ status: 'refunded', final: true });
    expect(updates).toEqual(['processing', 'refunded']);
  });

  it('stops after maxWait with the last order read, even when it is not final', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json(wire('swap-awaiting')), json(wire('swap-awaiting')), json(wire('swap-awaiting')));
    const done = new Wagyu({ fetch: api.fetch }).orders.wait(
      { id: 'SW1', sessionId: 's' },
      { maxWait: 2 * MIN_POLL_INTERVAL },
    );
    await vi.advanceTimersByTimeAsync(3 * MIN_POLL_INTERVAL);

    await expect(done).resolves.toMatchObject({ status: 'awaiting_deposit', final: false });
    expect(api.requests).toHaveLength(3);
  });

  it('keeps polling through a network failure, an outage and a rate limit, honoring a longer Retry-After', async () => {
    vi.useFakeTimers();
    const api = fakeApi(
      json(wire('swap-awaiting')),
      new TypeError('fetch failed'),
      json({ code: 'unavailable', error: 'down' }, { status: 503 }),
      json({ code: 'rate_limited', error: 'slow down' }, { status: 429, headers: { 'retry-after': '90' } }),
      json(wire('swap-completed')),
    );
    const done = new Wagyu({ fetch: api.fetch, maxRetries: 0 }).orders.wait({ id: 'SW1', sessionId: 's' });

    await vi.advanceTimersByTimeAsync(3 * MIN_POLL_INTERVAL);
    expect(api.requests).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(90_000 - 1);
    expect(api.requests).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);

    await expect(done).resolves.toMatchObject({ status: 'completed', final: true });
  });

  it('still throws an error that is not transient', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json(wire('swap-awaiting')), json({ code: 'not_found', error: 'gone' }, { status: 404 }));
    const done = new Wagyu({ fetch: api.fetch }).orders.wait({ id: 'SW1', sessionId: 's' }).catch((caught) => caught);
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);

    await expect(done).resolves.toBeInstanceOf(WagyuApiError);
  });

  it('throws the transient error when the deadline passes before any read succeeds', async () => {
    vi.useFakeTimers();
    const api = fakeApi(new TypeError('fetch failed'), new TypeError('fetch failed'));
    const done = new Wagyu({ fetch: api.fetch, maxRetries: 0 }).orders
      .wait({ id: 'SW1', sessionId: 's' }, { maxWait: MIN_POLL_INTERVAL })
      .catch((caught) => caught);
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);

    await expect(done).resolves.toBeInstanceOf(WagyuConnectionError);
    expect(api.requests).toHaveLength(2);
  });

  it('yields a change of what arrived, the expected payout, the refund, the failure reason or the rewards', async () => {
    vi.useFakeTimers();
    const base = wire('swap-refund-requested-token');
    const { refundRecovery } = base;
    const recovery = refundRecovery as Record<string, unknown>;
    const reads: Record<string, unknown>[] = [
      base,
      base,
      { ...base, refundRecovery: { ...recovery, phase: 'in_progress' } },
      {
        ...base,
        refundRecovery: { ...recovery, phase: 'in_progress', destination: { address: '0xother', source: 'customer' } },
      },
      {
        ...base,
        refundRecovery: {
          ...recovery,
          phase: 'in_progress',
          destination: { address: '0xother', source: 'customer' },
          amountAtomic: '597000000',
        },
      },
      { ...base, refundRecovery: null, observedDepositAmount: '600000' },
      { ...base, refundRecovery: null, observedDepositAmount: '600000', fundedExpectedOutput: '774000000000' },
      {
        ...base,
        refundRecovery: null,
        rewards: { status: 'pending', wagyuEarned: 0, wagyuBonusEarned: 0, wagyuTotalEarned: 0 },
      },
      {
        ...base,
        refundRecovery: null,
        rewards: { status: 'earned', wagyuEarned: 0, wagyuBonusEarned: 0, wagyuTotalEarned: 0 },
      },
      { ...base, refundRecovery: null, customerState: { kind: 'failed' }, errorMessage: 'First reason.' },
      { ...base, refundRecovery: null, customerState: { kind: 'failed' }, errorMessage: 'Second reason.' },
      wire('swap-completed'),
    ];
    const api = fakeApi(...reads.map((each) => json(each)));
    const seen: Order[] = [];
    const watching = (async () => {
      for await (const order of new Wagyu({ fetch: api.fetch }).orders.watch({ id: 'SW1', sessionId: 's' })) {
        seen.push(order);
      }
    })();
    await vi.advanceTimersByTimeAsync(reads.length * MIN_POLL_INTERVAL);
    await watching;

    expect(api.requests).toHaveLength(reads.length);
    // Every read but the repeated first one is a change the customer can see.
    expect(seen).toHaveLength(reads.length - 1);
    expect(seen.map((order) => order.failureReason).slice(-3)).toEqual(['First reason.', 'Second reason.', null]);
  });

  // A screen counting "1 of 2 confirmations" or linking the deposit transaction must hear of those changes too.
  it('yields a new confirmation count and a new transaction', async () => {
    vi.useFakeTimers();
    const confirming = {
      ...wire('swap-refund-requested-token'),
      refundRecovery: null,
      customerState: { kind: 'processing', stage: 'confirming' },
      requiredConfirmations: 2,
    };
    const reads: Record<string, unknown>[] = [
      { ...confirming, confirmations: 0 },
      { ...confirming, confirmations: 0 },
      { ...confirming, confirmations: 1 },
      { ...confirming, confirmations: 1, depositTxHash: `0x${'ab'.repeat(32)}` },
      wire('swap-completed'),
    ];
    const api = fakeApi(...reads.map((each) => json(each)));
    const seen: Order[] = [];
    const watching = (async () => {
      for await (const order of new Wagyu({ fetch: api.fetch }).orders.watch({ id: 'SW1', sessionId: 's' })) {
        seen.push(order);
      }
    })();
    await vi.advanceTimersByTimeAsync(reads.length * MIN_POLL_INTERVAL);
    await watching;

    expect(seen.map((order) => order.deposit.confirmations?.received ?? null).slice(0, 3)).toEqual([0, 1, 1]);
    expect(seen.map((order) => order.transactions.length).slice(0, 3)).toEqual([0, 0, 1]);
    expect(seen).toHaveLength(reads.length - 1);
  });

  it('never ends a watch on a state this SDK version does not know: maxWait bounds it', async () => {
    vi.useFakeTimers();
    const unknown = { ...wire('swap-completed'), customerState: { kind: 'on_hold' } };
    const api = fakeApi(json(unknown), json(unknown), json(unknown));
    const done = new Wagyu({ fetch: api.fetch }).orders.wait(
      { id: 'SW1', sessionId: 's' },
      { maxWait: 2 * MIN_POLL_INTERVAL },
    );
    await vi.advanceTimersByTimeAsync(3 * MIN_POLL_INTERVAL);

    await expect(done).resolves.toMatchObject({ status: 'processing', final: false });
    expect(api.requests).toHaveLength(3);
  });

  it('refuses to poll faster than the API allows', async () => {
    const watch = new Wagyu({ fetch: fakeApi().fetch }).orders.watch(
      { id: 'SW1', sessionId: 's' },
      { interval: 1_000 },
    );
    await expect(watch.next()).rejects.toThrow(RangeError);
  });
});

describe('orders.deposit', () => {
  it('returns the deposit at once when its address is there', async () => {
    const api = fakeApi(json(wire('bridge-withdraw-awaiting')));
    const deposit = await new Wagyu({ fetch: api.fetch }).orders.deposit({ id: 'wd_EXAMPLE1', sessionId: 's' });
    expect(deposit.address).toBe('0x5f0000000000000000000000000000000000c0de');
  });

  it('reads again every 30 seconds until the address is ready', async () => {
    vi.useFakeTimers();
    const api = fakeApi(
      json(wire('bridge-withdraw-no-address-yet')),
      json(wire('bridge-withdraw-empty-address')),
      json(wire('bridge-withdraw-awaiting')),
    );
    const pending = new Wagyu({ fetch: api.fetch }).orders.deposit({ id: 'wd_EXAMPLE1', sessionId: 's' });
    await vi.advanceTimersByTimeAsync(2 * MIN_POLL_INTERVAL);

    await expect(pending).resolves.toMatchObject({ address: '0x5f0000000000000000000000000000000000c0de' });
    expect(api.requests).toHaveLength(3);
  });

  it('throws when the address is not ready within maxWait', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json(wire('bridge-withdraw-no-address-yet')), json(wire('bridge-withdraw-no-address-yet')));
    const pending = new Wagyu({ fetch: api.fetch }).orders
      .deposit({ id: 'wd_EXAMPLE1', sessionId: 's' }, { maxWait: MIN_POLL_INTERVAL })
      .catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MIN_POLL_INTERVAL);

    const error = await pending;
    expect(error).toBeInstanceOf(WagyuDepositAddressError);
    expect(error).toBeInstanceOf(WagyuError);
    expect(error).toMatchObject({
      name: 'WagyuDepositAddressError',
      reason: 'max_wait',
      operation: null,
      order: { id: 'wd_EXAMPLE1', deposit: { address: null } },
    });
    expect(String(error)).toMatch(/deposit address of wd_EXAMPLE1 was not ready within 30000 ms/);
    expect(api.requests).toHaveLength(2);
  });

  it('keeps polling through an outage until the address is ready', async () => {
    vi.useFakeTimers();
    const api = fakeApi(
      json(wire('bridge-withdraw-no-address-yet')),
      json({ code: 'unavailable', error: 'down' }, { status: 503 }),
      json(wire('bridge-withdraw-awaiting')),
    );
    const pending = new Wagyu({ fetch: api.fetch, maxRetries: 0 }).orders.deposit({
      id: 'wd_EXAMPLE1',
      sessionId: 's',
    });
    await vi.advanceTimersByTimeAsync(2 * MIN_POLL_INTERVAL);

    await expect(pending).resolves.toMatchObject({ address: '0x5f0000000000000000000000000000000000c0de' });
  });

  it.each(['expired', 'failed', 'refunded', 'completed'])('stops on a %s order without an address', async (state) => {
    const api = fakeApi(json({ ...wire(`bridge-withdraw-${state}`), xmr1DepositAddress: null }));
    const error = await new Wagyu({ fetch: api.fetch }).orders
      .deposit({ id: 'wd_EXAMPLE1', sessionId: 's' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuDepositAddressError);
    expect(error).toMatchObject({ reason: 'order_ended', order: { status: state } });
    expect(String(error)).toMatch(/do not send/);
  });

  it.each([
    ['bridge-withdraw-expired', 'wd_EXAMPLE1'],
    ['swap-expired', 'SWEXPIRED'],
  ])('never hands out the old deposit address of an order that ended (%s)', async (name, id) => {
    expect(wire(name)).toBeDefined();
    const api = fakeApi(json(wire(name)));
    const error = await new Wagyu({ fetch: api.fetch }).orders
      .deposit({ id, sessionId: 's' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'order_ended', order: { id: expect.any(String) } });
    expect(String(error)).toMatch(/do not send/);
  });
});

type Write = (wagyu: Wagyu, order: OwnedOrderRef, options?: RequestOptions) => Promise<Order>;

const WRITES: readonly [name: string, write: Write, method: string, path: string, saved: RegExp][] = [
  [
    'setRefundAddress',
    (wagyu, order, options) => wagyu.orders.setRefundAddress(order, 'bc1qrefund', options),
    'PUT',
    '/v2/orders/SW1/refund-address',
    /^the refund address of SW1 was saved, but the order could not be read back: /,
  ],
  [
    'setPayoutAddress',
    (wagyu, order, options) => wagyu.orders.setPayoutAddress(order, '4Anewpayout', options),
    'PUT',
    '/v2/orders/SW1/payout-address',
    /^the payout address of SW1 was saved, but the order could not be read back: /,
  ],
  [
    'continueWithDeposit',
    (wagyu, order, options) => wagyu.orders.continueWithDeposit(order, options),
    'POST',
    '/v2/orders/SW1/deposit-wait/close',
    /^SW1 continues with the amount that arrived, but the order could not be read back: /,
  ],
];

const WRITE_OPERATIONS: Readonly<Record<string, string>> = {
  setRefundAddress: 'submitRefundAddress',
  setPayoutAddress: 'submitPayoutAddress',
  continueWithDeposit: 'continueOnArrivedDeposit',
};

describe('writes return the order', () => {
  const owner = { id: 'SW1', sessionId: 's' };

  it('sets a refund address, then reads the order back', async () => {
    const api = fakeApi(json({ ok: true }), json(wire('swap-processing-confirming')));
    const order = await new Wagyu({ fetch: api.fetch }).orders.setRefundAddress(owner, 'bc1qrefund');
    expect(order.status).toBe('processing');
    expect(api.requests[0]?.body).toEqual({ refundAddress: 'bc1qrefund' });
    expect(api.requests.map((request) => request.method)).toEqual(['PUT', 'GET']);
  });

  it('exposes the refund address the answer to the write echoes, next to the order read back', async () => {
    const api = fakeApi(
      json({ ok: true, refundAddress: 'bc1qrefund' }),
      json(wire('swap-processing-confirming')),
      json({ ok: true }),
      json(wire('swap-processing-confirming')),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const order = await wagyu.orders.setRefundAddress(owner, 'bc1qrefund');
    expect(order.savedRefundAddress).toBe('bc1qrefund');
    expect(order).toMatchObject({ id: 'SWPROCESSI', status: 'processing' });
    // An answer that does not echo it states none.
    await expect(wagyu.orders.setRefundAddress(owner, 'bc1qrefund')).resolves.toMatchObject({
      savedRefundAddress: null,
    });
  });

  it.each(WRITES)('%s writes once, then reads the order back', async (_name, write, method, path) => {
    const api = fakeApi(json({ ok: true }), json(wire('swap-processing-confirming')));
    const order = await write(new Wagyu({ fetch: api.fetch }), owner);
    expect(order).toMatchObject({ id: 'SWPROCESSI', status: 'processing' });
    expect(api.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([
      `${method} ${path}`,
      'GET /v2/swaps/SW1',
    ]);
    expect(api.requests.map((request) => request.headers.get('x-session-id'))).toEqual(['s', 's']);
  });

  it.each(WRITES)('%s retries the read-back like any read', async (_name, write) => {
    const outage = () => json({ code: 'unavailable', error: 'down' }, { status: 503, headers: { 'retry-after': '0' } });
    const api = fakeApi(json({ ok: true }), outage(), outage(), json(wire('swap-processing-confirming')));
    await expect(write(new Wagyu({ fetch: api.fetch }), owner)).resolves.toMatchObject({ status: 'processing' });
    expect(api.requests.map((request) => request.method)).toEqual([expect.any(String), 'GET', 'GET', 'GET']);
  });

  it.each(WRITES)(
    '%s says the write was applied when only the read-back fails, with an error nothing retries',
    async (name, write, _method, _path, saved) => {
      const api = fakeApi(json({ ok: true }), new TypeError('fetch failed'));
      const error = await write(new Wagyu({ fetch: api.fetch }), owner, { maxRetries: 0 }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(WagyuReadBackError);
      expect(error).toBeInstanceOf(WagyuError);
      expect(error).not.toBeInstanceOf(WagyuConnectionError);
      expect(error).not.toBeInstanceOf(WagyuApiError);
      expect((error as Error).name).toBe('WagyuReadBackError');
      expect(String((error as Error).message)).toMatch(saved);
      expect((error as Error).message).toMatch(/fetch failed$/);
      expect((error as Error).cause).toBeInstanceOf(WagyuConnectionError);
      expect(error).toMatchObject({ operation: WRITE_OPERATIONS[name], outcomeUnknown: false, requestId: null });
      // The write is not sent again.
      expect(api.requests).toHaveLength(2);
    },
  );

  it.each(WRITES)(
    '%s sends the call’s headers and key with the write only, not the read-back',
    async (_name, write) => {
      const api = fakeApi(json({ ok: true }), json(wire('swap-processing-confirming')));
      const wagyu = new Wagyu({ fetch: api.fetch, integratorKey: 'ik_client' });
      await write(wagyu, owner, { headers: { 'x-trace': 't1' }, integratorKey: 'ik_call' });
      expect(
        api.requests.map((request) => [request.headers.get('x-trace'), request.headers.get('x-integrator-key')]),
      ).toEqual([
        ['t1', 'ik_call'],
        [null, 'ik_client'],
      ]);
    },
  );

  it.each(WRITES)('%s names the API error of a failed read-back', async (_name, write, _method, _path, saved) => {
    const api = fakeApi(
      json({ ok: true }),
      json(
        { code: 'forbidden', error: 'Not your order.' },
        { status: 403, headers: { 'x-request-id': 'req_00000000000000000000000002' } },
      ),
    );
    const error = await write(new Wagyu({ fetch: api.fetch }), owner).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuReadBackError);
    // The read's request id: the read is the request that failed.
    expect(error).toMatchObject({ requestId: 'req_00000000000000000000000002' });
    expect(error).not.toBeInstanceOf(WagyuApiError);
    expect((error as Error).message).toMatch(saved);
    expect((error as Error).message).toMatch(/Not your order\. \(forbidden\)$/);
    expect((error as Error).cause).toBeInstanceOf(WagyuApiError);
  });

  it.each(WRITES)('%s rejects with the caller’s own reason when aborted during the read-back', async (_name, write) => {
    const controller = new AbortController();
    const api = fakeApi(json({ ok: true }), () => {
      controller.abort(new Error('user left'));
      throw new DOMException('aborted', 'AbortError');
    });
    const error = await write(new Wagyu({ fetch: api.fetch }), owner, { signal: controller.signal }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toEqual(new Error('user left'));
    expect(error).not.toBeInstanceOf(WagyuError);
    expect(api.requests).toHaveLength(2);
  });

  it.each(WRITES)('%s still rejects with the write’s own error when the write fails', async (_name, write) => {
    const api = fakeApi(json({ code: 'conflict', error: 'Not now.' }, { status: 409 }));
    const error = await write(new Wagyu({ fetch: api.fetch }), owner).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuApiError);
    expect(api.requests).toHaveLength(1);
  });
});

describe('points', () => {
  it('reads an address’s points from the public route, without a session', async () => {
    const api = fakeApi(
      json({
        address: '0x8a1c00000000000000000000000000000000b1d9',
        volumeUsd: 2500,
        eligibleOrderVolumeUsd: 2400.5,
        bonusVolumeUsd: 100,
        wagyu: 2750.25,
        rank: 12,
        tradeCount: 3,
        lastOrderAt: '2026-11-27T12:00:00.000Z',
        formula: { pointsPerUsd: 1, label: 'example' },
      }),
    );
    const points = await new Wagyu({ fetch: api.fetch }).points.get('0x8a1c00000000000000000000000000000000b1d9');
    expect(points).toEqual({
      address: '0x8a1c00000000000000000000000000000000b1d9',
      total: '2750.25',
      rank: 12,
      orderCount: 3,
      volumeUsd: '2500',
      eligibleVolumeUsd: '2400.5',
      bonusVolumeUsd: '100',
      pointsPerUsd: '1',
      formulaLabel: 'example',
      lastOrderAt: '2026-11-27T12:00:00.000Z',
    });
    expect(api.requests[0]?.method).toBe('GET');
    expect(api.requests[0]?.url.pathname).toBe('/v2/points/0x8a1c00000000000000000000000000000000b1d9');
    expect(api.requests[0]?.headers.get('x-session-id')).toBeNull();
  });

  it('fails the read cleanly when the trade count is not an integer', async () => {
    const api = fakeApi(
      json({
        address: 'a1',
        volumeUsd: 1,
        eligibleOrderVolumeUsd: 1,
        bonusVolumeUsd: 0,
        wagyu: 1,
        rank: 1.5,
        tradeCount: 2.5,
        lastOrderAt: null,
        formula: { pointsPerUsd: 1, label: 'example' },
      }),
    );
    const error = await new Wagyu({ fetch: api.fetch }).points.get('a1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect((error as WagyuResponseValidationError).operation).toBe('getPoints');
  });

  it('encodes the address into the path', async () => {
    const api = fakeApi(json({ code: 'invalid_request', error: 'bad address' }, { status: 400 }));
    await expect(new Wagyu({ fetch: api.fetch }).points.get('a/b?c')).rejects.toBeInstanceOf(WagyuApiError);
    expect(api.requests[0]?.url.pathname).toBe('/v2/points/a%2Fb%3Fc');
  });
});

describe('paging', () => {
  it('returns one page when awaited, and every item when iterated', async () => {
    const token = (symbol: string) => ({
      address: symbol,
      symbol,
      decimals: 6,
      chainId: 1,
      name: symbol,
      logoURI: '',
      priceUSD: '1',
    });
    const api = fakeApi(
      json({ tokens: [token('A'), token('B')], total: 3, nextOffset: 2 }),
      json({ tokens: [token('A'), token('B')], total: 3, nextOffset: 2 }),
      json({ tokens: [token('C')], total: 3 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });

    const page = await wagyu.swaps.tokens({ q: 'x' });
    const symbols: string[] = [];
    for await (const each of wagyu.swaps.tokens({ q: 'x' })) symbols.push(each.symbol);

    expect(page).toMatchObject({ data: [{ symbol: 'A' }, { symbol: 'B' }], nextCursor: '2' });
    expect(symbols).toEqual(['A', 'B', 'C']);
    expect(api.requests.map((request) => request.url.searchParams.get('offset'))).toEqual([null, null, '2']);
    expect(api.requests[0]?.url.searchParams.get('direction')).toBe('from');
  });

  it('pages a session’s orders until a short page', async () => {
    const summary = (orderId: string) => ({
      orderId,
      product: 'swap',
      status: 'completed',
      chainId: 0,
      toAddress: null,
      depositAddress: null,
      createdAt: null,
      updatedAt: null,
    });
    const api = fakeApi(json({ orders: [summary('1'), summary('2')] }), json({ orders: [summary('3')] }));
    const ids: string[] = [];
    for await (const order of new Wagyu({ fetch: api.fetch }).orders.list({ sessionId: 's', limit: 2 })) {
      ids.push(order.id);
    }
    expect(ids).toEqual(['1', '2', '3']);
    expect(api.requests.map((request) => request.url.searchParams.get('offset'))).toEqual(['0', '2']);
  });

  it('pages a session’s orders with the contract’s default page size when no limit is set', async () => {
    const summary = (orderId: string) => ({
      orderId,
      product: 'swap',
      status: 'completed',
      chainId: 0,
      toAddress: null,
      depositAddress: null,
      createdAt: null,
      updatedAt: null,
    });
    const full = Array.from({ length: 200 }, (_, index) => summary(`A${index}`));
    const api = fakeApi(
      json({ orders: full }),
      json({ orders: [summary('B'), { ...summary('C'), product: 'liquidity' }] }),
    );
    const ids: string[] = [];
    for await (const order of new Wagyu({ fetch: api.fetch }).orders.list({ sessionId: 's' })) ids.push(order.id);
    // The last page is short: no third request. An order of a product this version does not know is left out.
    expect(ids).toHaveLength(201);
    expect(ids.at(-1)).toBe('B');
    expect(api.requests.map((request) => request.url.searchParams.get('offset'))).toEqual(['0', '200']);
    expect(api.requests[0]?.url.searchParams.has('limit')).toBe(false);
    const page = await new Wagyu({ fetch: fakeApi(json({ orders: [summary('D')] })).fetch }).orders.list({
      sessionId: 's',
    });
    expect(page.nextCursor).toBeNull();
  });

  it('never raises an unhandled rejection for a list that is not awaited right away', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const api = fakeApi(json({ code: 'forbidden', error: 'Not yours.' }, { status: 403 }));
      const list = new Wagyu({ fetch: api.fetch }).orders.list({ sessionId: 's' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      // The caller still gets the error when it awaits the list.
      await expect(list).rejects.toBeInstanceOf(WagyuApiError);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('pages a swap’s trades with the venue’s cursor', async () => {
    const api = fakeApi(
      json({
        fills: [{ time: 0, side: 'Buy', price: 1, size: 2, value: 2, fee: 0, feeToken: 'USDC' }],
        status: 'complete',
        nextCursor: 'c1',
      }),
    );
    const page = await new Wagyu({ fetch: api.fetch }).orders.fills({ id: 'SW1', sessionId: 's' }, { cursor: 'c0' });
    expect(page).toMatchObject({ data: [{ side: 'buy', price: '1', size: '2' }], nextCursor: 'c1' });
    expect(api.requests[0]?.url.searchParams.get('before')).toBe('c0');
  });
});

describe('creating and quoting', () => {
  const created: { name: string; wire: Record<string, unknown> }[] = JSON.parse(
    readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'),
  ).created;
  const createdWire = (name: string): Record<string, unknown> => {
    const entry = created.find((each) => each.name === name);
    if (!entry) throw new Error(`no fixture ${name}`);
    return entry.wire;
  };

  it('keeps the refund address a create sent, since the response does not repeat it', async () => {
    const api = fakeApi(json(createdWire('created-swap')));
    const order = await new Wagyu({ fetch: api.fetch }).swaps.create({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      recipient: '4Arecipient',
      refundAddress: 'bc1qrefund',
    });
    expect(order.refundAddress).toBe('bc1qrefund');
  });

  it('names the asset a created swap pays out even when it states no expected output', async () => {
    const api = fakeApi(json(createdWire('created-swap-no-expected-output')));
    // The model comes from the response alone: the asset it names is the one to check before paying.
    const order = await new Wagyu({ fetch: api.fetch }).swaps.create({
      from: 'XMR',
      to: { chain: 'arbitrum' },
      amount: '1',
      recipient: '0x7e5f00000000000000000000000000000000a11c',
    });
    expect(order.type === 'swap' && order.swap.to).toBeNull();
    expect(order.type === 'swap' && order.swap.toAsset).toEqual({
      chainId: 42161,
      token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      symbol: 'USDC',
      decimals: 6,
    });
  });

  it('fails a create whose response is not a swap, and still names the order it created', async () => {
    const wireCreated = { ...createdWire('created-swap'), product: 'bridge' };
    const api = fakeApi(json(wireCreated));
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4Arecipient' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect(error).toMatchObject({
      operation: 'createSwapOrder',
      createdOrder: { id: 'SWNEW001', sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c60' },
    });
    expect(String(error)).toMatch(/the create answered a "bridge" order, not a swap/);
  });

  it.each(['swap', undefined])(
    'fails a bridge create whose response states product %j, and still names the order it created',
    async (product) => {
      const { product: _product, ...rest } = createdWire('created-bridge-deposit');
      const wireCreated = product === undefined ? rest : { ...rest, product };
      const api = fakeApi(json(wireCreated));
      const error = await new Wagyu({ fetch: api.fetch }).bridges
        .create({ asset: 'xmr', direction: 'deposit', recipient: '0x1' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WagyuResponseValidationError);
      expect(error).toMatchObject({
        operation: 'createBridgeOrder',
        createdOrder: { id: rest['orderId'], sessionId: rest['sessionId'] },
      });
      expect(String(error)).toMatch(/not a bridge order/);
    },
  );

  it('fails a created swap whose expected output it cannot format, and still names the order it created', async () => {
    const api = fakeApi(json({ ...createdWire('created-swap'), toTokenDecimals: 37 }));
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4Arecipient' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect(error).toMatchObject({
      operation: 'createSwapOrder',
      createdOrder: { id: 'SWNEW001', sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c60' },
    });
    expect(String(error)).toMatch(/without readable decimals/);
  });

  it('states a bridge quote’s flat and percentage fees apart, in the asset sent', async () => {
    const api = fakeApi(
      json({
        asset: 'xmr',
        direction: 'withdraw',
        grossAtomic: '10000000000000',
        netAtomic: '9974500000000',
        feeAtomic: '25500000000',
        flatFeeAtomic: '500000000',
        percentFeeAtomic: '25000000000',
        feePercent: 0.25,
        minimumAtomic: '10000000000',
        belowMinimum: false,
        available: true,
      }),
    );
    const quote = await new Wagyu({ fetch: api.fetch }).bridges.quote({
      asset: 'XMR',
      direction: 'withdraw',
      amount: '10',
    });
    expect(quote.feeParts?.flat).toMatchObject({ atomic: '500000000', formatted: '0.0005' });
    expect(quote.feeParts?.percent).toMatchObject({ atomic: '25000000000', formatted: '0.025' });
    expect(quote.feeParts?.flat?.asset).toEqual(quote.from.asset);
    expect(quote.fees).toEqual([
      { type: 'wagyu', amount: expect.objectContaining({ atomic: '25500000000' }), usd: null },
    ]);
    expect(quote.feeBps).toBe(25);
  });

  it('reads a bridge fee part that is not an atomic amount as null', async () => {
    const api = fakeApi(
      json({
        asset: 'xmr',
        direction: 'deposit',
        grossAtomic: '1000',
        netAtomic: null,
        feeAtomic: null,
        flatFeeAtomic: null,
        percentFeeAtomic: '0.5',
        feePercent: null,
        minimumAtomic: '10000000000',
        belowMinimum: true,
      }),
    );
    const quote = await new Wagyu({ fetch: api.fetch }).bridges.quote({
      asset: 'xmr',
      direction: 'deposit',
      amount: 1n,
    });
    expect(quote.feeParts).toEqual({ flat: null, percent: null });
  });

  it('fails the read of a bridge order or quote whose direction this version does not know', async () => {
    const api = fakeApi(
      json({ ...wire('bridge-deposit-completed'), direction: 'loop' }),
      json({
        asset: 'xmr',
        direction: 'loop',
        grossAtomic: '10',
        netAtomic: '9',
        feeAtomic: null,
        flatFeeAtomic: null,
        percentFeeAtomic: null,
        feePercent: null,
        minimumAtomic: '1',
        belowMinimum: false,
      }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const read = await wagyu.orders.get({ id: 'dep_EXAMPLE1', sessionId: 's' }).catch((caught: unknown) => caught);
    expect(read).toBeInstanceOf(WagyuResponseValidationError);
    expect(String(read)).toMatch(/unknown bridge direction "loop"/);
    await expect(wagyu.bridges.quote({ asset: 'xmr', direction: 'deposit', amount: '1' })).rejects.toBeInstanceOf(
      WagyuResponseValidationError,
    );
  });

  it('says the order may exist when a create gets no answer, so it is not created twice', async () => {
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4Arecipient' } as const;
    const network = await new Wagyu({ fetch: fakeApi(new TypeError('fetch failed')).fetch }).swaps
      .create(request)
      .catch((caught: unknown) => caught);
    expect(network).toBeInstanceOf(WagyuConnectionError);
    expect(String(network)).toMatch(/fetch failed\. The order may have been created: do not create it again/);
    const read = await new Wagyu({ fetch: fakeApi(new TypeError('fetch failed')).fetch, maxRetries: 0 }).swaps
      .terms()
      .catch((caught: unknown) => caught);
    expect(String(read)).not.toMatch(/order may have been created/);
  });

  it('refuses an exact-output quote that states no amount to send, instead of reporting 0', async () => {
    const api = fakeApi(json({ toAmount: '1500000000000', fromSymbol: 'BTC', toSymbol: 'XMR' }));
    await expect(
      new Wagyu({ fetch: api.fetch }).swaps.quote({ from: 'BTC', to: 'XMR', toAmount: '1.5' }),
    ).rejects.toBeInstanceOf(WagyuResponseValidationError);
  });

  it('states a fee rate of 0 when the quote has an empty fee breakdown', async () => {
    const api = fakeApi(json({ toAmount: '1', fromAmount: '1', feeFraction: 0, feeBreakdown: {} }));
    const quote = await new Wagyu({ fetch: api.fetch }).swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
    expect(quote.feeBps).toBe(0);
    expect(quote.fees).toEqual([]);
  });
});

describe('split payouts and the payout delay', () => {
  const created: { name: string; wire: Record<string, unknown> }[] = JSON.parse(
    readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'),
  ).created;
  const createdWire = (name: string): Record<string, unknown> => {
    const entry = created.find((each) => each.name === name);
    if (!entry) throw new Error(`no fixture ${name}`);
    return entry.wire;
  };
  const SPLIT = [
    { address: '<Monero address A>', shareBps: 5000 },
    { address: '<Monero address B>', shareBps: 3000 },
    { address: '<Monero subaddress C>', shareBps: 2000 },
  ];

  it('creates a split, delayed swap: payees and the window go to the API, the order reads them back', async () => {
    const api = fakeApi(json(createdWire('created-swap-split-delayed')));
    const order = await new Wagyu({ fetch: api.fetch }).swaps.create({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      payees: SPLIT,
      deliveryWindowSeconds: 1800,
    });
    expect(api.requests[0]?.body).toMatchObject({ payees: SPLIT, delivery: { windowSeconds: 1800 } });
    expect(api.requests[0]?.body).not.toHaveProperty('toAddress');
    expect(order.payees.map((payee) => [payee.address, payee.shareBps])).toEqual(
      SPLIT.map((payee) => [payee.address, payee.shareBps]),
    );
    expect(order.recipient?.address).toBe('<Monero address A>');
    expect(order.delivery).toEqual({ windowSeconds: 1800, startSeconds: null, sendBy: null });
    expect(api.requests[0]?.body).not.toHaveProperty('autoDelete');
    expect(order.autoDelete).toBe(false);
  });

  it('creates a swap with autoDelete: it goes to the API, the created order states it', async () => {
    const api = fakeApi(json(createdWire('created-swap-auto-delete')));
    const order = await new Wagyu({ fetch: api.fetch }).swaps.create({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      recipient: '4Arecipient',
      deliveryWindowSeconds: 1800,
      autoDelete: true,
    });
    expect(api.requests[0]?.body).toMatchObject({ autoDelete: true, delivery: { windowSeconds: 1800 } });
    expect(order.autoDelete).toBe(true);
    // The create response does not echo where the window starts: a read states it.
    expect(order.delivery).toEqual({ windowSeconds: 1800, startSeconds: null, sendBy: null });
  });

  it('sends autoDelete false when asked, and reads it back as the owner session sees it', async () => {
    const api = fakeApi(json(createdWire('created-swap')), json(wire('swap-auto-delete')));
    const wagyu = new Wagyu({ fetch: api.fetch });
    const created = await wagyu.swaps.create({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      recipient: '4Arecipient',
      autoDelete: false,
    });
    expect(api.requests[0]?.body).toMatchObject({ autoDelete: false });
    expect(created.autoDelete).toBe(false);
    const read = await wagyu.orders.get({ id: 'SWAUTODELE', sessionId: 's' });
    expect(read.autoDelete).toBe(true);
  });

  it('reads autoDelete as null where the read does not state it: a recipient read, a bridge, a coinflip', async () => {
    const api = fakeApi(
      json(wire('swap-completed')),
      json(wire('bridge-withdraw-awaiting')),
      json(wire('coinflip-awaiting')),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    expect((await wagyu.orders.get({ id: 'SWCOMPLETE', recipient: '4A' })).autoDelete).toBeNull();
    expect((await wagyu.orders.get({ id: 'wd_EXAMPLE1', recipient: '4A' })).autoDelete).toBeNull();
    expect((await wagyu.orders.get({ id: 'cf_EXAMPLE1', sessionId: 's' })).autoDelete).toBeNull();
  });

  it('reads where a delivery window starts: the next-shorter window offered, the shortest from 0', async () => {
    const api = fakeApi(json(wire('swap-delivery-start')), json(wire('swap-delivery-start-zero')));
    const wagyu = new Wagyu({ fetch: api.fetch });
    expect((await wagyu.orders.get({ id: 'SWDELIVERY', sessionId: 's' })).delivery).toEqual({
      windowSeconds: 1800,
      startSeconds: 900,
      sendBy: '2026-11-27T13:00:00.000Z',
    });
    expect((await wagyu.orders.get({ id: 'SWDELIVERY', sessionId: 's' })).delivery?.startSeconds).toBe(0);
  });

  it('reads a window start the API does not state, or cannot be one, as null, keeping the window', async () => {
    const api = fakeApi(
      json(wire('swap-delivery-waiting')),
      json({ ...wire('swap-delivery-waiting'), delivery: { windowSeconds: 1800, startSeconds: 1800, sendBy: null } }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    expect((await wagyu.orders.get({ id: 'SWDELIVERY', sessionId: 's' })).delivery).toMatchObject({
      windowSeconds: 3600,
      startSeconds: null,
    });
    expect((await wagyu.orders.get({ id: 'SWDELIVERY', sessionId: 's' })).delivery).toMatchObject({
      windowSeconds: 1800,
      startSeconds: null,
    });
  });

  it('sends toAddress and no delivery for a create that pays one address, as 1.2 did', async () => {
    const api = fakeApi(json(createdWire('created-swap')));
    const order = await new Wagyu({ fetch: api.fetch }).swaps.create({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      recipient: '4Arecipient',
    });
    expect(api.requests[0]?.body).toMatchObject({ toAddress: '4Arecipient' });
    expect(api.requests[0]?.body).not.toHaveProperty('payees');
    expect(api.requests[0]?.body).not.toHaveProperty('delivery');
    expect(order.payees).toEqual([{ ...order.recipient, shareBps: 10_000, received: null, payout: null }]);
    expect(order.delivery).toBeNull();
  });

  it('refuses a create with both or neither of recipient and payees, before any request', async () => {
    const api = fakeApi();
    const swaps = new Wagyu({ fetch: api.fetch }).swaps;
    const untyped = (request: unknown) => swaps.create(request as Parameters<typeof swaps.create>[0]);
    await expect(untyped({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4A', payees: SPLIT })).rejects.toThrow(
      TypeError,
    );
    await expect(untyped({ from: 'BTC', to: 'XMR', amount: '0.01' })).rejects.toThrow(TypeError);
    expect(api.requests).toHaveLength(0);
  });

  it('quotes a split: shares go to the API, the answer states the limit, each address amount and the windows', async () => {
    const api = fakeApi(
      json({
        fromAmount: '1000000',
        toAmount: '1290000000000',
        fromAmountUsd: '600.50',
        minDepositUsd: 100,
        payees: { maxCount: 10, expected: ['645000000000', '387000000000', '258000000000'] },
        delivery: { windowsSeconds: [3600, 900, 1800] },
      }),
    );
    const quote = await new Wagyu({ fetch: api.fetch }).swaps.quote({
      from: 'BTC',
      to: 'XMR',
      amount: '0.01',
      payeeSharesBps: [5000, 3000, 2000],
    });
    expect(api.requests[0]?.body).toMatchObject({ payeeSharesBps: [5000, 3000, 2000] });
    expect(quote.payees.maxCount).toBe(10);
    expect(quote.payees.expected?.map((amount) => amount.formatted)).toEqual(['0.645', '0.387', '0.258']);
    expect(quote.delivery).toEqual({ windowsSeconds: [900, 1800, 3600] });
    expect(quote.minimumUsd).toBe('100');
  });

  it('reads a quote without payees or delivery as a route that pays one address as soon as it can', async () => {
    const api = fakeApi(json({ fromAmount: '1000000', toAmount: '1290000000000' }));
    const quote = await new Wagyu({ fetch: api.fetch }).swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
    expect(api.requests[0]?.body).not.toHaveProperty('payeeSharesBps');
    expect(quote.payees).toEqual({ maxCount: 1, expected: null });
    expect(quote.delivery).toBeNull();
  });

  it('sends a split toward a token as any split, and reads a token the route does not split as a refusal', async () => {
    const token = { chainId: 42161, token: '0x0000000000000000000000000000000000000001', symbol: 'TKN', decimals: 18 };
    const listed = { address: token.token, symbol: 'TKN', decimals: 18, chainId: 42161, name: 'Token', logoURI: '' };
    const api = fakeApi(
      json({ tokens: [{ ...listed, priceUSD: '1' }], total: 1 }),
      json(
        {
          code: 'invalid_request',
          error: 'This token cannot be split between payees on this route.',
          reason: 'split_token_unsupported',
          param: 'toToken',
          maxPayees: 1,
        },
        { status: 400 },
      ),
    );
    const payees = [
      { address: '0x000000000000000000000000000000000000000a', shareBps: 5000 },
      { address: '0x000000000000000000000000000000000000000b', shareBps: 5000 },
    ];
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .create({ from: 'XMR', to: token, amount: '1', refundAddress: '<Monero address>', payees })
      .catch((caught: unknown) => caught);

    expect(api.requests[1]?.body).toMatchObject({ toChainId: 42161, toToken: token.token, payees });
    expect(error).toBeInstanceOf(WagyuApiError);
    expect(error).toMatchObject({
      operation: 'createSwapOrder',
      reason: 'split_token_unsupported',
      param: 'toToken',
      maxPayees: 1,
    });
  });

  it('passes on the minimum of a split the API refuses as below it, in US dollars', async () => {
    const api = fakeApi(
      json({ code: 'amount_below_minimum', error: 'Below the minimum', minAmountUsd: 250 }, { status: 400 }),
    );
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .quote({ from: 'BTC', to: 'XMR', amount: '0.001', payeeSharesBps: [9600, 400] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuApiError);
    expect(error).toMatchObject({ code: 'amount_below_minimum', minAmountUsd: 250 });
  });

  it('replaces the address the order asks for, by its position, and sends no position without one', async () => {
    const api = fakeApi(
      json({ ok: true, payoutAddress: '<new>' }),
      json(wire('swap-split-action-payout-address')),
      json({ ok: true, payoutAddress: '<new>' }),
      json(wire('swap-processing-confirming')),
    );
    const orders = new Wagyu({ fetch: api.fetch }).orders;
    const owner = { id: 'SW1', sessionId: 's' };
    const asked = await orders.setPayoutAddress(owner, '<new>', { position: 2 });
    expect(api.requests[0]?.body).toEqual({ payoutAddress: '<new>', position: 2 });
    expect(asked.payoutAddressPosition).toBe(2);
    await orders.setPayoutAddress(owner, '<new>', { position: null });
    expect(api.requests[2]?.body).toEqual({ payoutAddress: '<new>' });
  });

  it('tells a payee reading its own payment that the deposit is the payer’s, instead of polling forever', async () => {
    const api = fakeApi(json(wire('swap-split-payee-read')));
    const error = await new Wagyu({ fetch: api.fetch }).orders
      .deposit({ id: 'SW1', recipient: '<Monero address B>' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuError);
    expect(error).not.toBeInstanceOf(WagyuDepositAddressError);
    expect(api.requests).toHaveLength(1);
  });

  it('reads the proof a ref sends: a recipient ref with an undefined sessionId is a payee read too', async () => {
    const api = fakeApi(json(wire('swap-split-payee-read')));
    const ref = { id: 'SW1', sessionId: undefined as string | undefined, recipient: '<Monero address B>' };
    const error = await new Wagyu({ fetch: api.fetch }).orders.deposit(ref).catch((caught: unknown) => caught);
    expect(api.requests[0]?.url.searchParams.get('verify')).toBe('<Monero address B>');
    expect(error).toBeInstanceOf(WagyuError);
    expect(error).not.toBeInstanceOf(WagyuDepositAddressError);
  });

  it('yields when a payee is paid or the delivery time changes', async () => {
    vi.useFakeTimers();
    const owner = wire('swap-split-delayed-owner');
    const { payees: wirePayees } = owner;
    const ownerPayees = wirePayees as Record<string, unknown>[];
    const sentC = { ...ownerPayees[2], deliveredAtomic: null, txHash: 'd4'.repeat(32) };
    const paidC = { ...sentC, deliveredAtomic: '258000000000' };
    const api = fakeApi(
      json(owner),
      json({ ...owner, payees: [ownerPayees[0], ownerPayees[1], sentC] }),
      json({ ...owner, payees: [ownerPayees[0], ownerPayees[1], paidC] }),
      json({
        ...owner,
        payees: [ownerPayees[0], ownerPayees[1], paidC],
        delivery: { windowSeconds: 1800, sendBy: null },
      }),
      json(wire('swap-split-completed-owner')),
    );
    const seen: unknown[] = [];
    const watching = (async () => {
      for await (const order of new Wagyu({ fetch: api.fetch }).orders.watch({ id: 'SW1', sessionId: 's' })) {
        seen.push([order.payees[2]?.received?.formatted ?? null, order.delivery?.sendBy ?? null, order.status]);
      }
    })();
    await vi.advanceTimersByTimeAsync(5 * MIN_POLL_INTERVAL);
    await watching;
    expect(seen).toEqual([
      [null, '2026-11-27T13:00:00.000Z', 'processing'],
      [null, '2026-11-27T13:00:00.000Z', 'processing'],
      ['0.258', '2026-11-27T13:00:00.000Z', 'processing'],
      ['0.258', null, 'processing'],
      ['0.258', null, 'completed'],
    ]);
  });

  it('yields when a new address is asked for another payee, or a payee address is replaced', async () => {
    vi.useFakeTimers();
    const asked = wire('swap-split-action-payout-address');
    const { payees: wirePayees } = asked;
    const [first, second, third] = wirePayees as Record<string, unknown>[];
    const atPosition = (position: number) => ({
      ...asked,
      customerState: { kind: 'action_required', action: 'payout_address', payeePosition: position },
    });
    const api = fakeApi(
      json(atPosition(2)),
      json(atPosition(1)),
      json({ ...atPosition(1), payees: [first, { ...second, address: '<new Monero address B>' }, third] }),
      json(wire('swap-completed')),
    );
    const seen: unknown[] = [];
    const watching = (async () => {
      for await (const order of new Wagyu({ fetch: api.fetch }).orders.watch({ id: 'SW1', sessionId: 's' })) {
        seen.push([order.payoutAddressPosition, order.payees[1]?.address ?? null]);
      }
    })();
    await vi.advanceTimersByTimeAsync(3 * MIN_POLL_INTERVAL);
    await watching;
    expect(seen).toEqual([
      [2, '<Monero address B>'],
      [1, '<Monero address B>'],
      [1, '<new Monero address B>'],
      [null, null],
    ]);
  });

  it('fails the read of a split order whose payee states no address: positions would shift', async () => {
    const order = wire('swap-split-delayed-owner');
    const { payees: wirePayees } = order;
    const api = fakeApi(
      json({ ...order, payees: [{ shareBps: 5000, deliveredAtomic: null }, ...(wirePayees as unknown[]).slice(1)] }),
    );
    await expect(new Wagyu({ fetch: api.fetch }).orders.get({ id: 'SW1', sessionId: 's' })).rejects.toBeInstanceOf(
      WagyuResponseValidationError,
    );
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wagyu, WagyuApiError, WagyuResponseValidationError } from '../src/index.ts';
import { fakeApi, json } from './fake-api.ts';

const NOW = '2026-11-27T12:00:00.000Z';

afterEach(() => {
  vi.useRealTimers();
});

describe('points.leaderboard', () => {
  const row = {
    address: '0x8a1c00000000000000000000000000000000b1d9',
    volumeUsd: 1234.567,
    eligibleOrderVolumeUsd: 1200,
    bonusVolumeUsd: 34.5,
    wagyu: 1300.25,
    tradeCount: 4,
    lastOrderAt: NOW,
    rank: 1,
    totalVolume: 1234.567,
  };

  it('reads the ranked rows like a points balance, with the limit asked', async () => {
    const api = fakeApi(json({ data: [row] }));
    const entries = await new Wagyu({ fetch: api.fetch }).points.leaderboard({ limit: 10 });

    expect(entries).toEqual([
      {
        rank: 1,
        address: row.address,
        total: '1300.25',
        orderCount: 4,
        volumeUsd: '1234.57',
        eligibleVolumeUsd: '1200',
        bonusVolumeUsd: '34.5',
        lastOrderAt: NOW,
      },
    ]);
    const [request] = api.requests;
    expect(request?.url.pathname).toBe('/v2/points/leaderboard');
    expect(request?.url.searchParams.get('limit')).toBe('10');
    expect(request?.headers.has('x-session-id')).toBe(false);
  });

  it('sends no limit when none is asked, and fails the read of a rank that is not an integer', async () => {
    const api = fakeApi(json({ data: [] }), json({ data: [{ ...row, rank: 1.5 }] }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await expect(wagyu.points.leaderboard()).resolves.toEqual([]);
    expect(api.requests[0]?.url.search).toBe('');
    await expect(wagyu.points.leaderboard()).rejects.toBeInstanceOf(WagyuResponseValidationError);
  });
});

describe('recent orders', () => {
  const row = {
    orderId: 'row-1',
    status: 'completed',
    from: 'BTC',
    fromChainId: 20000000000001,
    fromAmount: '1000000',
    fromTokenDecimals: 8,
    to: 'XMR',
    toChainId: 0,
    toAmount: '1290000000000',
    toTokenDecimals: 12,
    createdAt: NOW,
    completedAt: NOW,
  };

  it('reads each row with a key that is not an order id, and its amounts with their decimals', async () => {
    const api = fakeApi(json([row]));
    const [recent] = await new Wagyu({ fetch: api.fetch }).swaps.recent();

    expect(recent).toEqual({
      key: 'row-1',
      from: { symbol: 'BTC', chainId: 20000000000001, amount: { atomic: '1000000', formatted: '0.01' } },
      to: { symbol: 'XMR', chainId: 0, amount: { atomic: '1290000000000', formatted: '1.29' } },
      createdAt: NOW,
      completedAt: NOW,
    });
    expect(recent).not.toHaveProperty('id');
    expect(api.requests[0]?.url.pathname).toBe('/v2/recent-swaps');
  });

  it('reads an amount without decimals, or that is not atomic, as null, and a missing chain as null', async () => {
    const sparse = {
      orderId: 'row-2',
      status: 'completed',
      from: 'XMR',
      to: 'HXMR',
      createdAt: null,
      completedAt: null,
    };
    const api = fakeApi(json([sparse, { ...row, fromAmount: '0.01', toTokenDecimals: 300 }]));
    const [bare, malformed] = await new Wagyu({ fetch: api.fetch }).bridges.recent();

    expect(bare).toEqual({
      key: 'row-2',
      from: { symbol: 'XMR', chainId: null, amount: null },
      to: { symbol: 'HXMR', chainId: null, amount: null },
      createdAt: null,
      completedAt: null,
    });
    expect(malformed?.from.amount).toBeNull();
    expect(malformed?.to.amount).toBeNull();
    expect(api.requests[0]?.url.pathname).toBe('/v2/bridges/recent');
  });
});

describe('swaps.routeStats', () => {
  it('reads each route with sides a quote takes as they are', async () => {
    const api = fakeApi(
      json({
        asOf: NOW,
        basis: 'projection_system_seconds',
        cohort: 'completed_at',
        minimumSamples: 5,
        windowDays: 30,
        windowStart: '2026-10-28T12:00:00.000Z',
        routes: [
          {
            fromChainId: 20000000000001,
            fromToken: 'bitcoin',
            toChainId: 0,
            toToken: 'XMR',
            sampleCount: 12,
            medianSeconds: 1260,
          },
          {
            fromChainId: 1,
            fromToken: '0x0000000000000000000000000000000000000000',
            toChainId: 0,
            toToken: 'XMR',
            sampleCount: 2,
            medianSeconds: null,
          },
        ],
      }),
      json({ toAmount: '1', fromAmount: '100000000' }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const stats = await wagyu.swaps.routeStats();

    expect(stats).toEqual({
      asOf: NOW,
      windowStart: '2026-10-28T12:00:00.000Z',
      windowDays: 30,
      minimumSamples: 5,
      routes: [
        {
          from: { chainId: 20000000000001, token: 'bitcoin' },
          to: { chainId: 0, token: 'XMR' },
          samples: 12,
          medianSeconds: 1260,
        },
        {
          from: { chainId: 1, token: '0x0000000000000000000000000000000000000000' },
          to: { chainId: 0, token: 'XMR' },
          samples: 2,
          medianSeconds: null,
        },
      ],
    });
    expect(api.requests[0]?.url.pathname).toBe('/v2/swaps/route-stats');
    const [route] = stats.routes;
    if (!route) throw new Error('no route');
    await wagyu.swaps.quote({ from: route.from, to: route.to, amount: '1' });
    expect(api.requests[1]?.body).toMatchObject({ fromChainId: 20000000000001, fromToken: 'bitcoin', toToken: 'XMR' });
  });
});

describe('stats.daily', () => {
  const period = { orders: 10, completed: 8, failed: 1, swaps: 7, bridge: 3, volumeUsd: 12345.678 };

  it('asks for the freshness metadata, and reads volumes to the cent', async () => {
    const api = fakeApi(
      json({
        stats24h: period,
        totals: { ...period, orders: 100 },
        daily: [{ ...period, date: '2026-11-27' }],
        metadata: {
          asOf: NOW,
          dayBasis: 'created_at_utc',
          currentProducts: ['swap', 'bridge'],
          volumeIncludesLegacy: true,
          orderCountsIncludeLegacy: true,
          legacyAsOf: null,
          unvaluedLegacyCompletedOrders: null,
        },
      }),
    );
    const stats = await new Wagyu({ fetch: api.fetch }).stats.daily({ days: 7 });

    const read = { orders: 10, completed: 8, failed: 1, swaps: 7, bridges: 3, volumeUsd: '12345.68' };
    expect(stats).toEqual({
      asOf: NOW,
      last24h: read,
      total: { ...read, orders: 100 },
      days: [{ ...read, date: '2026-11-27' }],
    });
    const [request] = api.requests;
    expect(request?.url.pathname).toBe('/v2/stats/daily');
    expect(Object.fromEntries(request?.url.searchParams ?? [])).toEqual({ days: '7', includeMetadata: 'true' });
  });

  it('states no freshness when the response has no metadata', async () => {
    const api = fakeApi(json({ stats24h: period, totals: period, daily: [] }));
    const stats = await new Wagyu({ fetch: api.fetch }).stats.daily();
    expect(stats.asOf).toBeNull();
    expect(api.requests[0]?.url.searchParams.has('days')).toBe(false);
  });
});

describe('order reviews', () => {
  const owner = { id: 'SW1', sessionId: 's' };

  it('reads a review with either proof of access, or null when there is none', async () => {
    const review = {
      orderId: 'SW1',
      ratingSpeed: 5,
      ratingRate: 4,
      ratingExperience: 3,
      comment: null,
      createdAt: NOW,
    };
    const api = fakeApi(json({ review }), json({ review: null }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await expect(wagyu.orders.review(owner)).resolves.toEqual({
      speed: 5,
      rate: 4,
      experience: 3,
      comment: null,
      createdAt: NOW,
    });
    await expect(wagyu.orders.review({ id: 'SW1', recipient: '<Monero address>' })).resolves.toBeNull();
    const [bySession, byRecipient] = api.requests;
    expect(bySession?.url.pathname).toBe('/v2/orders/SW1/review');
    expect(bySession?.headers.get('x-session-id')).toBe('s');
    expect(byRecipient?.url.searchParams.get('verify')).toBe('<Monero address>');
  });

  it('submits a review with the owner session, leaving out a comment not given', async () => {
    const api = fakeApi(json({ success: true }), json({ success: true }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await expect(wagyu.orders.setReview(owner, { speed: 5, rate: 4, experience: 5 })).resolves.toBeUndefined();
    await wagyu.orders.setReview(owner, { speed: 1, rate: 1, experience: 1, comment: 'Slow.' });

    expect(api.requests.map((request) => [request.method, request.url.pathname, request.body])).toEqual([
      ['PUT', '/v2/orders/SW1/review', { ratingSpeed: 5, ratingRate: 4, ratingExperience: 5 }],
      ['PUT', '/v2/orders/SW1/review', { ratingSpeed: 1, ratingRate: 1, ratingExperience: 1, comment: 'Slow.' }],
    ]);
    expect(api.requests[0]?.headers.get('x-session-id')).toBe('s');
  });

  it('resends a review after an outage', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json({ code: 'unavailable', error: 'down' }, { status: 503 }), json({ success: true }));
    const submitted = new Wagyu({ fetch: api.fetch }).orders.setReview(owner, { speed: 5, rate: 5, experience: 5 });
    await vi.runAllTimersAsync();
    await submitted;
    expect(api.requests).toHaveLength(2);
  });

  const conflict = () => json({ code: 'conflict', error: 'Review already submitted for this order' }, { status: 409 });
  const stored = (comment: string | null) =>
    json({
      review: { orderId: 'SW1', ratingSpeed: 5, ratingRate: 4, ratingExperience: 5, comment, createdAt: NOW },
    });

  it('succeeds when a resend finds its own review saved by the attempt whose answer was lost', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json({ code: 'unavailable', error: 'down' }, { status: 503 }), conflict(), stored('Fast.'));
    const submitted = new Wagyu({ fetch: api.fetch }).orders.setReview(
      owner,
      { speed: 5, rate: 4, experience: 5, comment: 'Fast.' },
      { headers: { 'x-trace': '1' } },
    );
    await vi.runAllTimersAsync();

    await expect(submitted).resolves.toBeUndefined();
    const read = api.requests[2];
    expect([read?.method, read?.url.pathname, read?.headers.get('x-session-id')]).toEqual([
      'GET',
      '/v2/orders/SW1/review',
      's',
    ]);
    expect(read?.headers.has('x-trace')).toBe(false);
  });

  it('refuses with the conflict when the order already has a different review', async () => {
    const api = fakeApi(conflict(), stored(null));
    await expect(
      new Wagyu({ fetch: api.fetch }).orders.setReview(owner, { speed: 5, rate: 4, experience: 5, comment: 'Fast.' }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
  });
});

describe('swaps.terms payoutOptions', () => {
  const terms = {
    depositWindowMinutes: 60,
    chains: [{ chainId: 1, depositEnabled: true, minDepositUsd: 20, confirmations: { min: 2, max: 2 } }],
    partialDeposit: { executesFromPercent: 99, noticeFromPercent: 0.5, continueFromUsd: 10 },
    recoveryCheckMinutes: 15,
    integratorFee: { maxPercent: 5 },
    defaultLimits: {
      requestLimitPerMin: 600,
      quoteLimitPerMin: 60,
      createLimitPerMin: 6,
      maxOpenOrders: 5,
      openOrderWindowMinutes: 30,
    },
  };

  it('reads each pair that may split or delay its payout, and null when the terms leave them out', async () => {
    const api = fakeApi(
      json({
        ...terms,
        payoutOptions: [
          { fromChainId: 1, toChainId: 0, payees: { maxCount: 10 }, delivery: { windowsSeconds: [3600, 900] } },
          { fromChainId: 20000000000001, toChainId: 0, payees: { maxCount: 1 }, delivery: { windowsSeconds: [] } },
          { fromChainId: 'one', toChainId: 0, payees: { maxCount: 10 }, delivery: { windowsSeconds: [] } },
          { fromChainId: 56, toChainId: 0, payees: { maxCount: 0 }, delivery: { windowsSeconds: [900] } },
        ],
      }),
      json({ ...terms, payoutOptions: [] }),
      json(terms),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });

    const windows = (windowsSeconds: number[]) => ({ windowsSeconds, splitWindowsSeconds: null });
    expect((await wagyu.swaps.terms()).payoutOptions).toEqual([
      { fromChainId: 1, toChainId: 0, payees: { maxCount: 10 }, delivery: windows([900, 3600]), toTokens: null },
      { fromChainId: 20000000000001, toChainId: 0, payees: { maxCount: 1 }, delivery: null, toTokens: null },
      // A count the SDK cannot read is one address: a split is never offered on a guess.
      { fromChainId: 56, toChainId: 0, payees: { maxCount: 1 }, delivery: windows([900]), toTokens: null },
    ]);
    // An empty list says no pair splits or delays now; a missing one says nothing.
    expect((await wagyu.swaps.terms()).payoutOptions).toEqual([]);
    expect((await wagyu.swaps.terms()).payoutOptions).toBeNull();
  });

  it('reads the tokens a split may pay and the windows only a split may choose', async () => {
    const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
    const toToken = { fromChainId: 0, toChainId: 42161, payees: { maxCount: 5 } };
    const api = fakeApi(
      json({
        ...terms,
        payoutOptions: [
          {
            ...toToken,
            delivery: { windowsSeconds: [], splitWindowsSeconds: [7200, 1800, 0, -60, 2.5, '900'] },
            toTokens: { native: true, standardErc20: false, listed: [USDC.toUpperCase().replace('0X', '0x'), 7, ''] },
          },
          // Toward a token with no split window: no delay at all.
          { ...toToken, delivery: { windowsSeconds: [], splitWindowsSeconds: [] }, toTokens: { native: false } },
          // Split windows stated but unreadable: a split may choose none, one address still may.
          { ...toToken, delivery: { windowsSeconds: [600], splitWindowsSeconds: 'soon' }, toTokens: 'all' },
          { ...toToken, delivery: { windowsSeconds: [600], splitWindowsSeconds: null }, toTokens: null },
        ],
      }),
    );
    const options = (await new Wagyu({ fetch: api.fetch }).swaps.terms()).payoutOptions;

    expect(options).toEqual([
      {
        ...toToken,
        delivery: { windowsSeconds: [], splitWindowsSeconds: [1800, 7200] },
        toTokens: { native: true, standardErc20: false, listed: [USDC] },
      },
      // Stated but unreadable, a token field splits nothing: a split is never offered on a guess.
      { ...toToken, delivery: null, toTokens: { native: false, standardErc20: false, listed: [] } },
      {
        ...toToken,
        delivery: { windowsSeconds: [600], splitWindowsSeconds: [] },
        toTokens: { native: false, standardErc20: false, listed: [] },
      },
      { ...toToken, delivery: { windowsSeconds: [600], splitWindowsSeconds: null }, toTokens: null },
    ]);
  });

  it('reads how many addresses a route pays from a too_many_payees refusal', async () => {
    const tooMany = {
      code: 'invalid_request',
      error: 'This route pays at most 10 addresses.',
      reason: 'too_many_payees',
      maxPayees: 10,
    };
    const api = fakeApi(
      json(tooMany, { status: 400 }),
      json({ ...tooMany, maxPayees: 2.5 }, { status: 400 }),
      json({ code: 'invalid_request', error: 'payees[1].address repeats payees[0].address.' }, { status: 400 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const quote = () =>
      wagyu.swaps.quote({
        from: 'BTC',
        to: 'XMR',
        amount: '0.05',
        payeeSharesBps: [...Array<number>(10).fill(909), 910],
      });

    await expect(quote()).rejects.toMatchObject({ code: 'invalid_request', reason: 'too_many_payees', maxPayees: 10 });
    await expect(quote()).rejects.toMatchObject({ reason: 'too_many_payees', maxPayees: null });
    await expect(quote()).rejects.toMatchObject({ reason: null, maxPayees: null });
  });

  it('reads a split_token_unsupported refusal: the output token is paid to one address', async () => {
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
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .quote({
        from: 'XMR',
        to: token,
        amount: '1',
        payeeSharesBps: [5000, 5000],
      })
      .catch((caught: unknown) => caught);

    expect(api.requests[1]?.body).toMatchObject({ toToken: token.token, payeeSharesBps: [5000, 5000] });
    expect(error).toBeInstanceOf(WagyuApiError);
    expect(error).toMatchObject({
      operation: 'quoteSwap',
      code: 'invalid_request',
      reason: 'split_token_unsupported',
      param: 'toToken',
      maxPayees: 1,
    });
  });
});

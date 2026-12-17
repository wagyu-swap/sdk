import { readdirSync, readFileSync } from 'node:fs';
import { Effect, Fiber, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { layer, make, WagyuApiError, WagyuClient, WagyuSdkError } from '../src/effect.ts';
import {
  WagyuConnectionError as PromiseConnectionError,
  Wagyu,
  WagyuReadBackError,
  WagyuTokenError,
} from '../src/index.ts';
import { fakeApi, json } from './fake-api.ts';

/** The methods that return a list or a watch, and so a `Stream` in the Effect client. */
const STREAM_METHODS: ReadonlySet<string> = new Set(['watch', 'tokens', 'list', 'fills']);

const QUOTE = { from: 'BTC', to: 'XMR', amount: 1n } as const;
const WIRE = { fromChainId: 20000000000001, fromToken: 'bitcoin', toChainId: 0, toToken: 'XMR', fromAmount: '1' };

describe('the Effect entry point', () => {
  it('runs a quote through the service and its layer', async () => {
    const api = fakeApi(json({ toAmount: '42', fromAmount: '1' }));
    const program = Effect.gen(function* () {
      const wagyu = yield* WagyuClient;
      return yield* wagyu.swaps.quote(QUOTE);
    }).pipe(Effect.provide(layer({ fetch: api.fetch })));

    await expect(Effect.runPromise(program)).resolves.toMatchObject({ to: { atomic: '42' } });
    expect(api.requests[0]?.body).toEqual(WIRE);
  });

  it('fails with a tagged WagyuApiError that keeps the code and the reference page', async () => {
    const api = fakeApi(json({ code: 'no_route', error: 'none' }, { status: 422 }));
    const wagyu = make({ fetch: api.fetch });
    const recovered = wagyu.swaps
      .quote(QUOTE)
      .pipe(Effect.catchTag('WagyuApiError', (error) => Effect.succeed(`${error.code} ${error.docsUrl}`)));

    await expect(Effect.runPromise(recovered)).resolves.toBe(
      'no_route https://docs.wagyu.xyz/api-reference/quote-swap',
    );
    const error = await Effect.runPromise(
      Effect.flip(
        make({ fetch: fakeApi(json({ code: 'no_route', error: 'x' }, { status: 422 })).fetch }).swaps.quote(QUOTE),
      ),
    );
    expect(error).toBeInstanceOf(WagyuApiError);
  });

  it('keeps the API’s message for end users as shortMessage, as the Promise client does', async () => {
    const api = fakeApi(json({ code: 'no_route', error: 'No route for this pair.' }, { status: 422 }));
    const error = await Effect.runPromise(Effect.flip(make({ fetch: api.fetch }).swaps.quote(QUOTE)));
    if (!(error instanceof WagyuApiError)) throw new Error('not a WagyuApiError');
    expect(error.shortMessage).toBe('No route for this pair.');
    expect(error.message).toBe(error.shortMessage);
    expect(error.shortMessage).toBe(error.cause.shortMessage);
  });

  it('fails a token stream for an unknown chain with a typed WagyuSdkError, not a defect', async () => {
    const wagyu = make({ fetch: fakeApi().fetch });
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(wagyu.swaps.tokens({ chain: 'optimism' }))));
    expect(error).toBeInstanceOf(WagyuSdkError);
  });

  it('still cancels on the caller’s own signal', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        seen = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const running = Effect.runPromise(Effect.flip(make({ fetch }).swaps.terms({ signal: controller.signal })));
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await running;
    expect(seen?.aborted).toBe(true);
  });

  it('fails with a WagyuConnectionError when the network does', async () => {
    const wagyu = make({ maxRetries: 0, fetch: () => Promise.reject(new TypeError('fetch failed')) });
    const error = await Effect.runPromise(Effect.flip(wagyu.swaps.terms()));
    expect(error._tag).toBe('WagyuConnectionError');
    expect(error).toMatchObject({ operation: 'getSwapTerms', outcomeUnknown: false, requestId: null });
  });

  it('carries whether a call that is never resent may have taken effect', async () => {
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' } as const;
    const network = make({ fetch: () => Promise.reject(new TypeError('fetch failed')) });
    await expect(Effect.runPromise(Effect.flip(network.swaps.create(request)))).resolves.toMatchObject({
      _tag: 'WagyuConnectionError',
      operation: 'createSwapOrder',
      outcomeUnknown: true,
    });
    const outage = make({ fetch: fakeApi(json({ code: 'unavailable', error: 'down' }, { status: 503 })).fetch });
    await expect(Effect.runPromise(Effect.flip(outage.swaps.create(request)))).resolves.toMatchObject({
      _tag: 'WagyuApiError',
      outcomeUnknown: true,
    });
  });

  it('keeps the API error’s reason and rate limit resource', async () => {
    const api = fakeApi(
      json(
        { code: 'rate_limited', error: 'Too many open orders.', reason: 'open_orders', param: 'fromAmount' },
        {
          status: 429,
          headers: { 'x-ratelimit-resource': 'open_orders', 'x-request-id': 'req_00000000000000000000000003' },
        },
      ),
    );
    const error = await Effect.runPromise(Effect.flip(make({ fetch: api.fetch, maxRetries: 0 }).swaps.terms()));
    expect(error).toMatchObject({
      _tag: 'WagyuApiError',
      reason: 'open_orders',
      rateLimitResource: 'open_orders',
      param: 'fromAmount',
      requestId: 'req_00000000000000000000000003',
      outcomeUnknown: false,
    });
  });

  it('fails a token lookup with a WagyuSdkError whose cause is the WagyuTokenError', async () => {
    const api = fakeApi(json({ tokens: [], total: 0 }));
    const error = await Effect.runPromise(
      Effect.flip(
        make({ fetch: api.fetch }).swaps.quote({ from: { chain: 'ethereum', token: 'NOPE' }, to: 'XMR', amount: '1' }),
      ),
    );
    expect(error).toBeInstanceOf(WagyuSdkError);
    expect(error).toMatchObject({ operation: null });
    expect(error.cause).toBeInstanceOf(WagyuTokenError);
  });

  it('names the operation of a response it cannot read', async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        make({
          fetch: fakeApi(json({ unexpected: true }, { headers: { 'x-request-id': 'req_00000000000000000000000004' } }))
            .fetch,
        }).swaps.terms(),
      ),
    );
    expect(error).toMatchObject({
      _tag: 'WagyuSdkError',
      operation: 'getSwapTerms',
      requestId: 'req_00000000000000000000000004',
    });
  });

  it('reads the public data through the service', async () => {
    const period = { orders: 1, completed: 1, failed: 0, swaps: 1, bridge: 0, volumeUsd: 10 };
    const api = fakeApi(json({ stats24h: period, totals: period, daily: [] }), json({ data: [] }));
    const wagyu = make({ fetch: api.fetch });
    await expect(Effect.runPromise(wagyu.stats.daily({ days: 1 }))).resolves.toMatchObject({ last24h: { orders: 1 } });
    await expect(Effect.runPromise(wagyu.points.leaderboard())).resolves.toEqual([]);
  });

  it('cancels the request when the effect is interrupted', async () => {
    let seen: AbortSignal | undefined;
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        seen = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const fiber = Effect.runFork(make({ fetch }).swaps.terms());
    await new Promise((resolve) => setTimeout(resolve, 10));
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(seen?.aborted).toBe(true);
  });

  it('puts the signal in the options argument, after optional ones', async () => {
    let signal: AbortSignal | undefined;
    let url: URL | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      signal = init?.signal ?? undefined;
      url = new URL(input instanceof Request ? input.url : input);
      return json({ orders: [], tokens: [], total: 0 });
    };
    await Effect.runPromise(Stream.runCollect(make({ fetch }).orders.list({ sessionId: 's', limit: 5 })));
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(url?.searchParams.get('limit')).toBe('5');

    await Effect.runPromise(Stream.runCollect(make({ fetch }).swaps.tokens()));
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('reads points through the service', async () => {
    const api = fakeApi(
      json({
        address: 'a1',
        volumeUsd: 1,
        eligibleOrderVolumeUsd: 1,
        bonusVolumeUsd: 0,
        wagyu: 1.5,
        rank: null,
        tradeCount: 1,
        lastOrderAt: null,
        formula: { pointsPerUsd: 1.5, label: 'example' },
      }),
    );
    const points = await Effect.runPromise(make({ fetch: api.fetch }).points.get('a1'));
    expect(points).toMatchObject({ address: 'a1', total: '1.5', rank: null, formulaLabel: 'example' });
  });

  it('lists the nodes and reads the bridge terms', async () => {
    const terms = {
      fees: {
        depositFeeRate: 0,
        withdrawalFeeRate: 0.02,
        withdrawalFlat: {},
        withdrawalFlatXmr: 0,
        withdrawalFlatTrx: 0,
      },
      assets: [{ key: 'xmr', deposit: false, withdraw: false }],
    };
    const api = fakeApi(json({ nodes: ['node-1.example.test:18089'] }), json(terms));
    const wagyu = make({ fetch: api.fetch });
    await expect(Effect.runPromise(wagyu.nodes.list())).resolves.toEqual(['node-1.example.test:18089']);
    const read = await Effect.runPromise(wagyu.bridges.terms());
    expect(read).toMatchObject({ withdrawalFeeBps: 200, assets: [{ key: 'xmr', deposit: { enabled: false } }] });
  });

  it('fails an owner write whose read-back fails with a WagyuSdkError, not a retryable error', async () => {
    const api = fakeApi(json({ ok: true }), new TypeError('fetch failed'));
    const error = await Effect.runPromise(
      Effect.flip(
        make({ fetch: api.fetch, maxRetries: 0 }).orders.setRefundAddress({ id: 'SW1', sessionId: 's' }, 'bc1q'),
      ),
    );
    expect(error).toBeInstanceOf(WagyuSdkError);
    expect(error.message).toMatch(/^the refund address of SW1 was saved/);
    // The Promise client's error is the cause, so a read-back can be told apart.
    expect(error.cause).toBeInstanceOf(WagyuReadBackError);
    expect((error.cause as Error).cause).toBeInstanceOf(PromiseConnectionError);
  });

  it('streams every item of a list', async () => {
    const api = fakeApi(
      json({
        tokens: [{ address: 'A', symbol: 'A', decimals: 6, chainId: 1, name: 'A', logoURI: '', priceUSD: '1' }],
        total: 2,
        nextOffset: 1,
      }),
      json({
        tokens: [{ address: 'B', symbol: 'B', decimals: 6, chainId: 1, name: 'B', logoURI: '', priceUSD: '1' }],
        total: 2,
      }),
    );
    const tokens = await Effect.runPromise(Stream.runCollect(make({ fetch: api.fetch }).swaps.tokens()));
    expect(tokens.map((token) => token.symbol)).toEqual(['A', 'B']);
  });

  it('returns a Stream exactly for the methods that return a list or a watch', () => {
    const client = new Wagyu({ fetch: () => Promise.reject(new Error('no network in this test')) });
    const generators: string[] = [];
    for (const resource of [client.swaps, client.bridges, client.orders, client.points, client.stats]) {
      for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(resource))) {
        const member: unknown = Reflect.get(resource, name);
        if (name === 'constructor' || typeof member !== 'function') continue;
        let result: unknown;
        try {
          result = Reflect.apply(member, resource, [{ id: 'x', sessionId: 's', direction: 'from' }, {}, {}, {}]);
        } catch {
          continue;
        }
        if (result instanceof Promise) result.catch(() => undefined);
        if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result) generators.push(name);
      }
    }
    expect(new Set(generators)).toEqual(STREAM_METHODS);
  });

  it('is the only module that imports effect', () => {
    const sources = new URL('../src/', import.meta.url);
    const importers = readdirSync(sources, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /from 'effect'/.test(readFileSync(new URL(file, sources), 'utf8')));
    expect(importers).toEqual(['effect.ts']);
  });
});

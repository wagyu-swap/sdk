import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chainIdOf } from '../src/assets.ts';
import { OPERATIONS } from '../src/generated/operations.ts';
import {
  docsUrl,
  isWagyuApiError,
  Wagyu,
  WagyuApiError,
  WagyuConnectionError,
  WagyuError,
  WagyuResponseValidationError,
  WagyuTimeoutError,
  WagyuTokenError,
} from '../src/index.ts';
import { OrderTypes } from '../src/resources.ts';
import { isRetrySafe, type OperationId } from '../src/transport.ts';
import { fakeApi, json } from './fake-api.ts';

const BTC_CHAIN = 20000000000001;
const WIRE_QUOTE = { toAmount: '512000000000', fromAmount: '1000000', fromSymbol: 'BTC', toSymbol: 'XMR' };
const USDT = {
  address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  symbol: 'USDT',
  decimals: 6,
  chainId: 1,
  name: 'Tether',
  logoURI: '',
  priceUSD: '1',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('requests', () => {
  it('quotes against the public API, translating the request and the response', async () => {
    const api = fakeApi(json({ ...WIRE_QUOTE, feeFraction: 0.02, minDepositUsd: 25, fromAmountUsd: '600.5' }));
    const wagyu = new Wagyu({ fetch: api.fetch, integratorKey: 'ik_test' });

    const quote = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01', integratorFeeBps: 50 });

    expect(quote).toMatchObject({
      from: {
        asset: { chainId: BTC_CHAIN, token: 'bitcoin', symbol: 'BTC', decimals: 8 },
        atomic: '1000000',
        formatted: '0.01',
      },
      to: {
        asset: { chainId: 0, token: 'XMR', symbol: 'XMR', decimals: 12 },
        atomic: '512000000000',
        formatted: '0.512',
      },
      feeBps: 200,
      minimumUsd: '25',
      belowMinimum: false,
      // A swap quote's fees are in `fees`: it has no bridge fee parts.
      feeParts: null,
    });
    const [request] = api.requests;
    const contract: { servers: { url: string }[] } = JSON.parse(
      readFileSync(new URL('../../../openapi.json', import.meta.url), 'utf8'),
    );
    expect(request?.url.href).toBe(`${contract.servers[0]?.url}/v2/swaps/quote`);
    expect(request?.headers.get('x-integrator-key')).toBe('ik_test');
    expect(request?.body).toEqual({
      fromChainId: BTC_CHAIN,
      fromToken: 'bitcoin',
      toChainId: 0,
      toToken: 'XMR',
      fromAmount: '1000000',
      integratorFeePercent: 0.5,
    });
  });

  it('takes an amount as a decimal string or a bigint in atomic units, never as a number', async () => {
    const api = fakeApi(json(WIRE_QUOTE), json(WIRE_QUOTE));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: 1_000_000n });
    await wagyu.swaps.quote({ from: 'btc', to: 'XMR', toAmount: '1.5' });
    // @ts-expect-error a number loses money to floating point
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: 0.01 })).rejects.toThrow(TypeError);
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.000000001' })).rejects.toThrow(RangeError);

    expect(api.requests.map((request) => request.body)).toMatchObject([
      { fromAmount: '1000000' },
      { toAmount: '1500000000000' },
    ]);
  });

  it('refuses a fractional rate and a quote with no amount, or two', async () => {
    const wagyu = new Wagyu({ fetch: fakeApi().fetch });
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '1', integratorFeeBps: 12.5 })).rejects.toThrow(
      RangeError,
    );
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR' })).rejects.toThrow(TypeError);
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '1', toAmount: '1' })).rejects.toThrow(TypeError);
  });

  it('names a chain’s own coin by symbol, by chain alone, or by chain and symbol', async () => {
    const api = fakeApi(json(WIRE_QUOTE), json(WIRE_QUOTE));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await wagyu.swaps.quote({ from: 'ETH', to: { chain: 'monero' }, amount: '1' });
    await wagyu.swaps.quote({ from: { chain: 'arbitrum', token: 'eth' }, to: { chain: 0, token: 'XMR' }, amount: '1' });

    expect(api.requests.map((request) => request.body)).toMatchObject([
      { fromChainId: 1, fromToken: '0x0000000000000000000000000000000000000000', toChainId: 0, toToken: 'XMR' },
      {
        fromChainId: 42161,
        fromToken: '0x0000000000000000000000000000000000000000',
        fromAmount: '1000000000000000000',
      },
    ]);
  });

  it('totals every fee line, venue fees included, and states no rate when the fee is in the price', async () => {
    const feeBreakdown = {
      platformFeeRate: 0.02,
      platformFeeXmr: '0.01',
      platformFeeUsd: '4.00',
      bridgeFlatFeeXmr: '0',
      bridgeFlatFeeUsd: '0.00',
      hlSizeRoundingXmr: '0',
      hlSizeRoundingUsd: '0.00',
      hlTakerFeeXmr: '0.001',
      hlTakerFeeUsd: '0.40',
      totalFeeUsd: '4.00',
      totalCostUsd: '4.40',
    };
    const api = fakeApi(
      json({ ...WIRE_QUOTE, feeFraction: 0.02, feeBreakdown }),
      json({ ...WIRE_QUOTE, feeFraction: 0, feeBreakdown: null }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });

    const priced = await wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' });
    expect(priced).toMatchObject({ feeTotalUsd: '4.4', feeBps: 200 });
    expect(priced.fees.map((fee) => [fee.type, fee.usd, fee.amount?.usd])).toEqual([
      ['wagyu', '4.00', '4.00'],
      ['venue', '0.40', '0.40'],
    ]);
    const inRate = await wagyu.swaps.quote({ from: 'XMR', to: 'BTC', amount: '1' });
    expect(inRate).toMatchObject({ feeBps: null, fees: [], feeTotalUsd: null });
  });

  it('refuses a symbol that is not a coin, and a chain it does not know', async () => {
    const wagyu = new Wagyu({ fetch: fakeApi().fetch });
    await expect(wagyu.swaps.quote({ from: 'USDT', to: 'XMR', amount: '1' })).rejects.toThrow(
      "{ chain: 'ethereum', token: 'USDT' }",
    );
    await expect(wagyu.swaps.quote({ from: { chain: 'atlantis' }, to: 'XMR', amount: '1' })).rejects.toThrow(
      'unknown chain "atlantis"',
    );
  });

  it('reads a chain by its name in either spelling, or by the API key', () => {
    for (const name of ['hyperEvm', 'hyper_evm', 'HyperEVM', 'hyp']) expect(chainIdOf(name)).toBe(999);
    expect(chainIdOf('arb')).toBe(42_161);
    expect(chainIdOf('bitcoin')).toBe(20_000_000_000_001);
  });

  it('finds a token by symbol or address once, reads the amount with its decimals, then remembers it', async () => {
    const usdt = { chain: 'ethereum', token: 'USDT' } as const;
    const api = fakeApi(json({ tokens: [USDT], total: 1 }), json(WIRE_QUOTE), json(WIRE_QUOTE), json(WIRE_QUOTE));
    const wagyu = new Wagyu({ fetch: api.fetch });

    const first = await wagyu.swaps.quote({ from: usdt, to: 'XMR', amount: '500' });
    await wagyu.swaps.quote({ from: usdt, to: 'XMR', amount: '500' });
    await wagyu.swaps.quote({
      from: { chain: 'ethereum', token: USDT.address.toLowerCase() },
      to: 'XMR',
      amount: '500',
    });

    expect(first.from.asset).toEqual({ chainId: 1, token: USDT.address, symbol: 'USDT', decimals: 6 });
    expect(api.requests.map((request) => request.url.pathname)).toEqual([
      '/v2/swaps/assets/tokens',
      '/v2/swaps/quote',
      '/v2/swaps/quote',
      '/v2/swaps/quote',
    ]);
    expect(api.requests[0]?.url.searchParams.get('q')).toBe('USDT');
    expect(api.requests[1]?.body).toMatchObject({ fromToken: USDT.address, fromAmount: '500000000' });
  });

  it('reads decimals from the API, never from the asset object the caller passes', async () => {
    const api = fakeApi(json({ tokens: [USDT], total: 1 }), json(WIRE_QUOTE));
    const wrong = { chainId: 1, token: USDT.address, symbol: 'USDT', decimals: 18 };
    const quote = await new Wagyu({ fetch: api.fetch }).swaps.quote({ from: wrong, to: 'XMR', amount: '500' });
    expect(quote.from.asset.decimals).toBe(6);
    expect(api.requests[1]?.body).toMatchObject({ fromAmount: '500000000' });
  });

  it('looks a symbol up again for the other side of a swap, whose token list can differ', async () => {
    const payout = { ...USDT, address: '0x2222222222222222222222222222222222222222' };
    const api = fakeApi(
      json({ tokens: [USDT], total: 1 }),
      json(WIRE_QUOTE),
      json({ tokens: [payout], total: 1 }),
      json(WIRE_QUOTE),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const usdt = { chain: 'ethereum', token: 'USDT' } as const;

    await wagyu.swaps.quote({ from: usdt, to: 'XMR', amount: '1' });
    await wagyu.swaps.quote({ from: 'XMR', to: usdt, amount: '1' });

    expect(api.requests[2]?.url.searchParams.get('direction')).toBe('to');
    expect(api.requests[3]?.body).toMatchObject({ toToken: payout.address });
  });

  it('rejects a token list for an unknown chain as a promise, without throwing', async () => {
    const api = fakeApi();
    const page = new Wagyu({ fetch: api.fetch }).swaps.tokens({ chain: 'optimism' });
    await expect(page).rejects.toBeInstanceOf(TypeError);
    expect(api.requests).toHaveLength(0);
  });

  it('prefers the exact spelling of a symbol over a copy in another case', async () => {
    const impostor = { ...USDT, address: '0x2222222222222222222222222222222222222222', symbol: 'Usdt', decimals: 18 };
    const api = fakeApi(json({ tokens: [impostor, USDT], total: 2 }), json(WIRE_QUOTE));
    const quote = await new Wagyu({ fetch: api.fetch }).swaps.quote({
      from: { chain: 'ethereum', token: 'USDT' },
      to: 'XMR',
      amount: '1',
    });
    expect(quote.from.asset.token).toBe(USDT.address);
  });

  it('refuses a symbol two tokens share, and one the API does not list', async () => {
    const fake = { ...USDT, address: '0x1111111111111111111111111111111111111111' };
    const api = fakeApi(json({ tokens: [USDT, fake], total: 2 }), json({ tokens: [], total: 0 }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await expect(
      wagyu.swaps.quote({ from: { chain: 'ethereum', token: 'USDT' }, to: 'XMR', amount: '1' }),
    ).rejects.toThrow('"USDT" names 2 tokens on chain 1');
    await expect(
      wagyu.swaps.quote({ from: 'XMR', to: { chain: 'ethereum', token: 'NOPE' }, amount: '1' }),
    ).rejects.toThrow('no token "NOPE" on chain 1 that a swap can pay out');
  });

  it('says which token a request names ambiguously or not at all, with the candidates to pick from', async () => {
    const fake = { ...USDT, address: '0x1111111111111111111111111111111111111111' };
    const api = fakeApi(json({ tokens: [USDT, fake], total: 2 }), json({ tokens: [], total: 0 }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    const ambiguous = await wagyu.swaps
      .quote({ from: { chain: 'ethereum', token: 'USDT' }, to: 'XMR', amount: '1' })
      .catch((caught: unknown) => caught);
    expect(ambiguous).toBeInstanceOf(WagyuTokenError);
    expect(ambiguous).toBeInstanceOf(WagyuError);
    expect(ambiguous).toMatchObject({
      name: 'WagyuTokenError',
      reason: 'ambiguous',
      chainId: 1,
      query: 'USDT',
      direction: 'from',
      operation: null,
      outcomeUnknown: false,
    });
    expect((ambiguous as WagyuTokenError).candidates.map((token) => token.token)).toEqual([USDT.address, fake.address]);

    const missing = await wagyu.swaps
      .create({ from: 'XMR', to: { chain: 'ethereum', token: 'NOPE' }, amount: '1', recipient: '0x1' })
      .catch((caught: unknown) => caught);
    expect(missing).toMatchObject({ reason: 'not_found', query: 'NOPE', direction: 'to', candidates: [] });
    expect(api.requests.map((request) => request.url.pathname)).toEqual([
      '/v2/swaps/assets/tokens',
      '/v2/swaps/assets/tokens',
    ]);
  });

  it('proves order access with the session header or the recipient, never both', async () => {
    const api = fakeApi(json({}), json({}));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await wagyu.raw.request('getSwapOrder', { path: { id: 'sw_ABC/123' }, sessionId: 'session-1' });
    await wagyu.raw.request('getSwapOrder', { path: { id: 'sw_ABC/123' }, query: { verify: '4Arecipient' } });

    const [bySession, byAddress] = api.requests;
    expect(bySession?.url.pathname).toBe('/v2/swaps/sw_ABC%2F123');
    expect(bySession?.headers.get('x-session-id')).toBe('session-1');
    expect(byAddress?.url.searchParams.get('verify')).toBe('4Arecipient');
    expect(byAddress?.headers.has('x-session-id')).toBe(false);
  });

  it('refuses a bridge asset it does not know instead of guessing its decimals', async () => {
    const api = fakeApi();
    const wagyu = new Wagyu({ fetch: api.fetch });
    await expect(wagyu.bridges.quote({ asset: 'btc', direction: 'deposit', amount: '1' })).rejects.toThrow(
      'unknown bridge asset "btc": wagyu.bridges.assets() lists the assets the bridge offers',
    );
    await expect(wagyu.bridges.create({ asset: 'btc', direction: 'deposit', recipient: '0x1' })).rejects.toThrow(
      TypeError,
    );
    expect(api.requests).toHaveLength(0);
  });

  it('flags a quote below the minimum by exact decimal comparison', async () => {
    const api = fakeApi(
      json({ ...WIRE_QUOTE, minDepositUsd: 25, fromAmountUsd: '24.999999999999999999' }),
      json({ ...WIRE_QUOTE, minDepositUsd: 25, fromAmountUsd: '25.000000000000000000' }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' })).resolves.toMatchObject({
      belowMinimum: true,
    });
    await expect(wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' })).resolves.toMatchObject({
      belowMinimum: false,
    });
  });

  it('refuses a sender address on a bridge deposit', async () => {
    const wagyu = new Wagyu({ fetch: fakeApi().fetch });
    await expect(
      wagyu.bridges.create({ asset: 'xmr', direction: 'deposit', recipient: '0x1', senderAddress: '0x2' }),
    ).rejects.toThrow(TypeError);
  });

  it('reads the site-wide notice, or null when there is none', async () => {
    const notice = { message: 'Deposits are delayed.', level: 'warning', updatedAt: '2026-11-23T10:00:00.000Z' };
    const api = fakeApi(json({ notice }), json({ notice: null }));
    const wagyu = new Wagyu({ fetch: api.fetch });

    await expect(wagyu.notice()).resolves.toEqual(notice);
    await expect(wagyu.notice()).resolves.toBeNull();
    expect(api.requests[0]?.url.pathname).toBe('/v2/notice');
  });
});

describe('settings', () => {
  it('reads the integrator key and the base URL from the environment when not given', async () => {
    vi.stubEnv('WAGYU_INTEGRATOR_KEY', 'ik_env');
    vi.stubEnv('WAGYU_BASE_URL', 'https://api.example.test');
    const api = fakeApi(json({}), json({}));

    await new Wagyu({ fetch: api.fetch }).raw.request('getBridgeTerms');
    await new Wagyu({ fetch: api.fetch, integratorKey: 'ik_given' }).raw.request('getBridgeTerms');

    expect(api.requests[0]?.url.origin).toBe('https://api.example.test');
    expect(api.requests[0]?.headers.get('x-integrator-key')).toBe('ik_env');
    expect(api.requests[1]?.headers.get('x-integrator-key')).toBe('ik_given');
  });

  it('withOptions changes the given settings and keeps the rest', async () => {
    const api = fakeApi(json({}));
    const wagyu = new Wagyu({ fetch: api.fetch, integratorKey: 'ik_test', baseUrl: 'https://api.example.test' });

    await wagyu.withOptions({ baseUrl: 'https://other.example.test' }).raw.request('getBridgeTerms');

    expect(api.requests[0]?.url.origin).toBe('https://other.example.test');
    expect(api.requests[0]?.headers.get('x-integrator-key')).toBe('ik_test');
  });
});

describe('per-call headers and integrator key', () => {
  const CREATED_SWAP = {
    orderId: 'SWNEW0001',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c61',
    product: 'swap',
    status: 'awaiting_deposit',
    customerState: { kind: 'awaiting_deposit' },
    depositAddress: '0x5f0000000000000000000000000000000000c0de',
    depositChainId: 1,
    depositToken: USDT.address,
    depositTokenSymbol: 'USDT',
    depositTokenDecimals: 6,
    depositAmount: '1000000',
    toChainId: 0,
    toToken: 'XMR',
    toTokenSymbol: 'XMR',
    toTokenDecimals: 12,
    toAddress: '<Monero address>',
    expectedOutput: '1000000000',
  };

  it('sends them with the request the method is named for, never with its token lookup', async () => {
    const api = fakeApi(json({ tokens: [USDT], total: 1 }), json(CREATED_SWAP));
    const wagyu = new Wagyu({ fetch: api.fetch, integratorKey: 'ik_client' });

    await wagyu.swaps.create(
      { from: { chain: 'ethereum', token: 'USDT' }, to: 'XMR', amount: '1', recipient: '<Monero address>' },
      { headers: { 'x-check-token': 'single-use' }, integratorKey: 'ik_call' },
    );

    const [lookup, create] = api.requests;
    expect(lookup?.url.pathname).toBe('/v2/swaps/assets/tokens');
    expect(lookup?.headers.has('x-check-token')).toBe(false);
    expect(lookup?.headers.get('x-integrator-key')).toBe('ik_client');
    expect(create?.url.pathname).toBe('/v2/swaps');
    expect(create?.headers.get('x-check-token')).toBe('single-use');
    expect(create?.headers.get('x-integrator-key')).toBe('ik_call');
  });

  it('sends no integrator key when the call passes null, and the client’s when it passes none', async () => {
    const api = fakeApi(json({}), json({}));
    const wagyu = new Wagyu({ fetch: api.fetch, integratorKey: 'ik_client' });

    await wagyu.raw.request('getSwapTerms', {}, { integratorKey: null });
    await wagyu.raw.request('getSwapTerms', {}, { integratorKey: undefined });

    expect(api.requests.map((request) => request.headers.get('x-integrator-key'))).toEqual([null, 'ik_client']);
  });

  it('resends them with each retry of a call that is retried', async () => {
    vi.useFakeTimers();
    const api = fakeApi(json({ code: 'unavailable', error: 'down' }, { status: 503 }), json({}));
    const read = new Wagyu({ fetch: api.fetch }).raw.request('getSwapTerms', {}, { headers: { 'x-trace': 't1' } });
    await vi.runAllTimersAsync();
    await read;
    expect(api.requests.map((request) => request.headers.get('x-trace'))).toEqual(['t1', 't1']);
  });

  it.each([
    ['X-Session-Id', /cannot set x-session-id: pass the order \(an OrderRef\) or the sessionId/],
    ['x-integrator-key', /cannot set x-integrator-key: use the integratorKey option/],
    ['X-API-Key', /cannot set x-api-key: use the integratorKey option/],
    ['Authorization', /cannot set authorization: the SDK sends credentials only as the integratorKey option/],
    ['Cookie', /cannot set cookie/],
    ['Content-Type', /cannot set content-type: the SDK sets it/],
    ['accept', /cannot set accept/],
    ['Content-Length', /cannot set content-length/],
    ['Host', /cannot set host/],
  ])('refuses to set %s, naming the option to use, before sending anything', async (name, message) => {
    const api = fakeApi();
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .terms({ headers: { [name]: 'secret-value' } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain('secret-value');
    expect(api.requests).toHaveLength(0);
  });

  it('refuses a header the runtime cannot send without quoting its name or value', async () => {
    const api = fakeApi();
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .terms({ headers: { 'x-check': 'secret\nvalue' } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      'getSwapTerms: the headers option holds a name or value that is not a valid header',
    );
    expect(api.requests).toHaveLength(0);
  });
});

describe('errors', () => {
  it('throws the API error with its code, message and fields', async () => {
    const api = fakeApi(
      json({ code: 'amount_below_minimum', error: 'Amount below minimum.', minAmountUsd: 5 }, { status: 400 }),
    );
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .quote({ from: 'BTC', to: 'XMR', amount: '0.00000001' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WagyuApiError);
    expect(isWagyuApiError(error, 'amount_below_minimum')).toBe(true);
    expect(error).toMatchObject({
      status: 400,
      code: 'amount_below_minimum',
      minAmountUsd: 5,
      operation: 'quoteSwap',
      shortMessage: 'Amount below minimum.',
      message:
        'Amount below minimum.\n\nCode: amount_below_minimum (HTTP 400)\nDocs: https://docs.wagyu.xyz/api-reference/quote-swap',
    });
  });

  it('surfaces a paused route as its own code, unretried', async () => {
    const api = fakeApi(json({ code: 'paused', error: 'The bridge is paused.' }, { status: 409 }));
    const error = await new Wagyu({ fetch: api.fetch }).bridges
      .quote({ asset: 'XMR', direction: 'deposit', amount: '1' })
      .catch((caught: unknown) => caught);

    expect(isWagyuApiError(error, 'paused')).toBe(true);
    expect(api.requests).toHaveLength(1);
  });

  it('links the API reference page of the operation that failed', () => {
    expect(docsUrl('getSwapAssetTokens')).toBe('https://docs.wagyu.xyz/api-reference/get-swap-asset-tokens');
  });

  it('throws WagyuResponseValidationError with the body when a success response cannot be read', async () => {
    const api = fakeApi(json({ unexpected: true }));
    const error = await new Wagyu({ fetch: api.fetch }).swaps.terms().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect(error).toBeInstanceOf(WagyuError);
    expect(error).toMatchObject({ operation: 'getSwapTerms', body: { unexpected: true }, requestId: null });
  });

  it('keeps the request id of a success response it cannot read', async () => {
    const api = fakeApi(json({ unexpected: true }, { headers: { 'x-request-id': 'req_00000000000000000000000001' } }));
    const error = await new Wagyu({ fetch: api.fetch }).swaps.terms().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect(error).toMatchObject({ requestId: 'req_00000000000000000000000001' });
  });

  it('says the order exists when a create response cannot be read, so the caller does not create it twice', async () => {
    const api = fakeApi(json({ unexpected: true }));
    const error = await new Wagyu({ fetch: api.fetch }).swaps
      .create({ from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WagyuResponseValidationError);
    expect(String(error)).toContain('The order was created: do not create it again');
    expect(error).toMatchObject({ operation: 'createSwapOrder', createdOrder: null, outcomeUnknown: false });
    expect(api.requests).toHaveLength(1);
  });

  it('hands over the created order when a create response it cannot read states its id and session', async () => {
    const api = fakeApi(
      json({ orderId: 'dep_EXAMPLE1', sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c61', direction: 'sideways' }),
      json({ orderId: 'dep_EXAMPLE1', sessionId: 42 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const create = () =>
      wagyu.bridges.create({ asset: 'xmr', direction: 'deposit', recipient: '0x1' }).catch((caught: unknown) => caught);

    await expect(create()).resolves.toMatchObject({
      operation: 'createBridgeOrder',
      createdOrder: { id: 'dep_EXAMPLE1', sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c61' },
    });
    await expect(create()).resolves.toMatchObject({ createdOrder: null });
  });

  it('names no created order for a read it cannot read, whatever the body says', async () => {
    const api = fakeApi(json({ orderId: 'SW1', sessionId: 'session-1' }));
    const error = await new Wagyu({ fetch: api.fetch }).swaps.terms().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ operation: 'getSwapTerms', createdOrder: null });
  });

  it('reads the reason and the rate limit’s resource as the API sends them, never against a list', async () => {
    const api = fakeApi(
      json({ code: 'conflict', error: 'Start a new session.', reason: 'session_retired' }, { status: 409 }),
      json(
        { code: 'rate_limited', error: 'Too many open orders.', reason: 'a_reason_added_later' },
        { status: 429, headers: { 'x-ratelimit-resource': 'a_limit_added_later' } },
      ),
      json({ code: 'conflict', error: 'Not now.', reason: 7 }, { status: 409 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' } as const;

    await expect(wagyu.swaps.create(request)).rejects.toMatchObject({
      code: 'conflict',
      reason: 'session_retired',
      rateLimitResource: null,
      shortMessage: 'Start a new session.',
    });
    await expect(wagyu.swaps.create(request)).rejects.toMatchObject({
      code: 'rate_limited',
      reason: 'a_reason_added_later',
      rateLimitResource: 'a_limit_added_later',
    });
    await expect(wagyu.swaps.create(request)).rejects.toMatchObject({ reason: null, rateLimitResource: null });
  });

  it('reads the field at fault and the request id, and quotes the request id in the message', async () => {
    const api = fakeApi(
      json(
        { code: 'invalid_request', error: 'Expected a number.', param: 'payeeSharesBps[1]' },
        { status: 400, headers: { 'x-request-id': 'req_00000000000000000000000001' } },
      ),
      json({ code: 'invalid_request', error: 'Invalid.', param: '' }, { status: 400 }),
      json({ code: 'invalid_request', error: 'Invalid.', param: 7 }, { status: 400 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const error = await wagyu.swaps.terms().catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'invalid_request',
      param: 'payeeSharesBps[1]',
      requestId: 'req_00000000000000000000000001',
    });
    expect((error as Error).message).toContain('Request id: req_00000000000000000000000001');
    for (let each = 0; each < 2; each += 1) {
      const next = await wagyu.swaps.terms().catch((caught: unknown) => caught);
      expect(next).toMatchObject({ param: null, requestId: null });
      expect((next as Error).message).not.toContain('Request id');
    }
  });

  it('has no request id when there was no response', async () => {
    const api = fakeApi(new TypeError('fetch failed'));
    const error = await new Wagyu({ fetch: api.fetch, maxRetries: 0 }).swaps.terms().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuConnectionError);
    expect(error).toMatchObject({ requestId: null });
  });

  it('reports a response that is not the error envelope as request_failed', async () => {
    const api = fakeApi(new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
    const error = await new Wagyu({ fetch: api.fetch, maxRetries: 0 }).raw
      .request('getSwapTerms')
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ status: 502, code: 'request_failed', shortMessage: '502 Bad Gateway' });
  });
});

describe('retries', () => {
  it('waits Retry-After on a rate limit, then retries a read', async () => {
    vi.useFakeTimers();
    const api = fakeApi(
      json({ code: 'rate_limited', error: 'Too many requests.' }, { status: 429, headers: { 'retry-after': '2' } }),
      json({ ok: true }),
    );
    const read = new Wagyu({ fetch: api.fetch }).raw.request('getBridgeTerms');

    await vi.advanceTimersByTimeAsync(1_999);
    expect(api.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toEqual({ ok: true });
  });

  it('retries a read after a network failure', async () => {
    vi.useFakeTimers();
    const api = fakeApi(new TypeError('fetch failed'), json({ ok: true }));
    const read = new Wagyu({ fetch: api.fetch }).raw.request('getSwapTerms');

    await vi.runAllTimersAsync();
    await expect(read).resolves.toEqual({ ok: true });
  });

  it('never resends an order creation, even on an outage or a network failure', async () => {
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4Arecipient' };
    const outage = fakeApi(json({ code: 'unavailable', error: 'Service unavailable.' }, { status: 503 }));
    await expect(new Wagyu({ fetch: outage.fetch }).swaps.create(request)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(outage.requests).toHaveLength(1);

    const network = fakeApi(new TypeError('fetch failed'));
    await expect(new Wagyu({ fetch: network.fetch }).swaps.create(request)).rejects.toBeInstanceOf(
      WagyuConnectionError,
    );
    expect(network.requests).toHaveLength(1);
  });

  it('waits a Retry-After given as an HTTP date', async () => {
    vi.useFakeTimers();
    const at = new Date(Date.now() + 3_000).toUTCString();
    const api = fakeApi(
      json({ code: 'unavailable', error: 'Down.' }, { status: 503, headers: { 'retry-after': at } }),
      json({ ok: true }),
    );
    const read = new Wagyu({ fetch: api.fetch }).raw.request('getBridgeTerms');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(read).resolves.toEqual({ ok: true });
  });

  it('backs off instead of retrying at once on a Retry-After date in the past, or one it cannot read', async () => {
    for (const header of ['Wed, 21 Oct 2015 07:28:00 GMT', 'Wed, 31 Feb 2099 07:28:00 GMT', '-1', 'soon 5']) {
      vi.useFakeTimers();
      const api = fakeApi(
        json({ code: 'unavailable', error: 'Down.' }, { status: 503, headers: { 'retry-after': header } }),
        json({ ok: true }),
      );
      const read = new Wagyu({ fetch: api.fetch }).raw.request('getBridgeTerms');
      await vi.advanceTimersByTimeAsync(100);
      expect({ header, calls: api.requests.length }).toEqual({ header, calls: 1 });
      await vi.runAllTimersAsync();
      await expect(read).resolves.toEqual({ ok: true });
      vi.useRealTimers();
    }
  });

  it('keeps URLs, which can carry an address, out of a connection error', async () => {
    const api = fakeApi(new TypeError('request to https://api.wagyu.xyz/v2/swaps/SW1?verify=4Asecret failed'));
    const error = await new Wagyu({ fetch: api.fetch, maxRetries: 0 }).raw
      .request('getSwapTerms')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagyuConnectionError);
    expect(String(error)).not.toMatch(/4Asecret|https:/);
  });

  it('resends reads and the writes that are safe twice, and nothing else', () => {
    const writes = (Object.keys(OPERATIONS) as OperationId[]).filter((id) => OPERATIONS[id].method !== 'GET');
    // A new write in the API is sent once until it is reviewed and listed here.
    expect(Object.fromEntries(writes.map((id) => [id, isRetrySafe(id)]))).toEqual({
      cashOutCoinflip: false,
      coinflipPresence: true,
      continueOnArrivedDeposit: false,
      createBridgeOrder: false,
      createCoinflipOrder: false,
      createSwapOrder: false,
      deleteOrder: false,
      placeCoinflipBet: false,
      quoteSwap: true,
      reopenCoinflip: false,
      resolveCoinflip: false,
      submitOrderReview: true,
      submitPayoutAddress: true,
      submitRefundAddress: true,
    });
    for (const id of Object.keys(OPERATIONS) as OperationId[]) {
      if (OPERATIONS[id].method === 'GET') expect(isRetrySafe(id)).toBe(true);
    }
  });

  describe('a call that is never resent and gets no definitive answer has an unknown outcome', () => {
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' } as const;
    const create = (reply: Response | Error) =>
      new Wagyu({ fetch: fakeApi(reply).fetch }).swaps.create(request).catch((caught: unknown) => caught);

    it.each([500, 502, 503, 504])('on HTTP %i, even with the API’s envelope', async (status) => {
      const error = await create(json({ code: 'unavailable', error: 'Something went wrong.' }, { status }));
      expect(error).toBeInstanceOf(WagyuApiError);
      expect(error).toMatchObject({ status, operation: 'createSwapOrder', outcomeUnknown: true });
    });

    it('on an error response that is not the API’s envelope', async () => {
      const error = await create(new Response('<html>Request Timeout</html>', { status: 408 }));
      expect(error).toMatchObject({ status: 408, code: 'request_failed', outcomeUnknown: true });
    });

    it('on a network failure and a timeout', async () => {
      await expect(create(new TypeError('fetch failed'))).resolves.toMatchObject({
        operation: 'createSwapOrder',
        outcomeUnknown: true,
      });
      const slow = fakeApi(
        (sent) =>
          new Promise<Response>((_, reject) => {
            sent.signal?.addEventListener('abort', () => reject(sent.signal?.reason));
          }),
      );
      const error = await new Wagyu({ fetch: slow.fetch, timeout: 10 }).swaps
        .create(request)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WagyuTimeoutError);
      expect(error).toMatchObject({ operation: 'createSwapOrder', outcomeUnknown: true });
    });

    it('but not on an answer the API states, such as a refusal or a pause', async () => {
      await expect(
        create(json({ code: 'paused', error: 'Swaps are paused.' }, { status: 409 })),
      ).resolves.toMatchObject({ code: 'paused', outcomeUnknown: false });
      await expect(create(json({ code: 'rate_limited', error: 'Too many.' }, { status: 429 }))).resolves.toMatchObject({
        outcomeUnknown: false,
      });
    });

    it('nor for a call that is resent, such as setting a refund address or a read', async () => {
      const outage = () => json({ code: 'unavailable', error: 'down' }, { status: 503 });
      const api = fakeApi(outage(), new TypeError('fetch failed'));
      const wagyu = new Wagyu({ fetch: api.fetch, maxRetries: 0 });

      await expect(wagyu.orders.setRefundAddress({ id: 'SW1', sessionId: 's' }, 'bc1qrefund')).rejects.toMatchObject({
        status: 503,
        operation: 'submitRefundAddress',
        outcomeUnknown: false,
      });
      await expect(wagyu.swaps.terms()).rejects.toMatchObject({ operation: 'getSwapTerms', outcomeUnknown: false });
    });

    it('for a raw write the SDK does not know to be safe', async () => {
      const api = fakeApi(json({ code: 'unavailable', error: 'Busy.' }, { status: 503 }));
      await expect(
        new Wagyu({ fetch: api.fetch }).raw.request('placeCoinflipBet', { path: { id: 'x' }, body: {} }),
      ).rejects.toMatchObject({ operation: 'placeCoinflipBet', outcomeUnknown: true });
    });
  });

  it('never resends a coinflip decision, which can stake a bet', async () => {
    const api = fakeApi(json({ code: 'unavailable', error: 'Service unavailable.' }, { status: 503 }));
    await expect(
      new Wagyu({ fetch: api.fetch }).raw.request('resolveCoinflip', { path: { id: 'x' }, body: {} }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(api.requests).toHaveLength(1);
  });
});

describe('reading the response body', () => {
  /** A response whose body fails while it streams in, as on a connection reset. */
  const reset = (): Response =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError('terminated'));
        },
      }),
      { status: 200 },
    );

  it('treats a connection reset while the body streams in as a connection failure, and retries a read', async () => {
    vi.useFakeTimers();
    const api = fakeApi(reset(), json({ ok: true }));
    const read = new Wagyu({ fetch: api.fetch }).raw.request('getSwapTerms');

    await vi.runAllTimersAsync();
    await expect(read).resolves.toEqual({ ok: true });
    expect(api.requests).toHaveLength(2);
  });

  it('never resends an order creation after a body reset', async () => {
    const api = fakeApi(reset());
    const request = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4Arecipient' };
    await expect(new Wagyu({ fetch: api.fetch }).swaps.create(request)).rejects.toBeInstanceOf(WagyuConnectionError);
    expect(api.requests).toHaveLength(1);
  });

  it('throws a timeout error when the body does not arrive in time', async () => {
    const api = fakeApi(
      (request) =>
        new Response(
          new ReadableStream({
            start(controller) {
              request.signal?.addEventListener('abort', () => controller.error(request.signal?.reason));
            },
          }),
          { status: 200 },
        ),
    );
    await expect(new Wagyu({ fetch: api.fetch, timeout: 10, maxRetries: 0 }).swaps.terms()).rejects.toBeInstanceOf(
      WagyuTimeoutError,
    );
  });
});

describe('the order type cache', () => {
  it('keeps the most recently used ids only', () => {
    const types = new OrderTypes();
    for (let index = 0; index <= OrderTypes.MAX; index += 1) types.set(`id${index}`, 'swap');
    expect(types.size).toBe(OrderTypes.MAX);
    expect(types.get('id0')).toBeUndefined();
    expect(types.get(`id${OrderTypes.MAX}`)).toBe('swap');
  });
});

describe('raw', () => {
  it('sends any operation by its id, with the client’s settings, and returns its JSON as sent', async () => {
    const api = fakeApi(json({ depositWindowMinutes: 60 }));
    const terms = await new Wagyu({ fetch: api.fetch, baseUrl: 'https://api.example.test' }).raw.request(
      'getSwapTerms',
    );

    expect(terms).toEqual({ depositWindowMinutes: 60 });
    expect(api.requests[0]?.url.href).toBe('https://api.example.test/v2/swaps/terms');
  });
});

describe('cancellation', () => {
  it('throws a timeout error when no response arrives in time', async () => {
    const api = fakeApi(
      () =>
        new Promise<Response>((_, reject) => {
          setTimeout(() => reject(new DOMException('aborted', 'TimeoutError')), 50);
        }),
    );
    await expect(new Wagyu({ fetch: api.fetch, timeout: 10, maxRetries: 0 }).swaps.terms()).rejects.toBeInstanceOf(
      WagyuTimeoutError,
    );
  });

  it('rejects with the caller’s own reason when the caller aborts', async () => {
    const controller = new AbortController();
    const api = fakeApi(() => {
      controller.abort(new Error('user left'));
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(new Wagyu({ fetch: api.fetch }).swaps.terms({ signal: controller.signal })).rejects.toThrow(
      'user left',
    );
  });
});

/**
 * Operations the SDK deliberately leaves to `wagyu.raw.request`: the coinflip tables (a first-party product whose
 * schema still changes). Identical to RAW_ONLY in the Python suite.
 */
const RAW_ONLY = [
  'cashOutCoinflip',
  'coinflipPresence',
  'createCoinflipOrder',
  'getCoinflipTerms',
  'getRecentCoinflipRounds',
  'placeCoinflipBet',
  'reopenCoinflip',
  'resolveCoinflip',
];

describe('contract coverage', () => {
  it('reaches every operation through a typed method, or lists it as raw-only on purpose', () => {
    const source = ['resources.ts', 'client.ts']
      .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'))
      .join('\n');
    const typed = Object.keys(OPERATIONS).filter((operation) => source.includes(`'${operation}'`));
    const untyped = Object.keys(OPERATIONS).filter((operation) => !typed.includes(operation));

    expect(untyped.sort()).toEqual([...RAW_ONLY].sort());
  });
});

// Older browsers have no AbortSignal.any: a call with a signal must still run there, and still stop when it aborts.
describe('a runtime without AbortSignal.any', () => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  afterEach(() => {
    if (any) Object.defineProperty(AbortSignal, 'any', any);
  });

  it('sends a call with a signal, and stops it when the signal aborts', async () => {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    const api = fakeApi(json(WIRE_QUOTE));
    const wagyu = new Wagyu({ fetch: api.fetch });
    await expect(
      wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' }, { signal: new AbortController().signal }),
    ).resolves.toBeDefined();

    const stop = new AbortController();
    stop.abort(new Error('stopped by the caller'));
    await expect(
      wagyu.swaps.quote({ from: 'BTC', to: 'XMR', amount: '0.01' }, { signal: stop.signal }),
    ).rejects.toThrow('stopped by the caller');
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ORDER_LIST_LIMIT,
  toBridgeAssets,
  toBridgeQuote,
  toBridgeTerms,
  toCreatedBridge,
  toCreatedCoinflip,
  toCreatedSwap,
  toFillPage,
  toOrder,
  toOrderPage,
  toPointsBalance,
  toSiteNotice,
  toSummary,
  toTokenPage,
} from '../src/adapt.ts';
import type {
  BridgeOrder as WireBridgeOrder,
  CoinflipOrder as WireCoinflipOrder,
  CreatedBridgeOrder as WireCreatedBridgeOrder,
  CreatedCoinflipOrder as WireCreatedCoinflipOrder,
  CreatedSwapOrder as WireCreatedSwapOrder,
  OrderSummary as WireOrderSummary,
  SwapOrder as WireSwapOrder,
} from '../src/generated/schemas.ts';
import type { BridgeTerms, Order } from '../src/index.ts';

interface Case<Wire> {
  readonly name: string;
  readonly wire: Wire;
  readonly expected: Record<string, unknown>;
}

type CreatedCase =
  | (Case<WireCreatedSwapOrder> & { type: 'swap'; deliveryWindow?: number; autoDelete?: boolean })
  | (Case<WireCreatedBridgeOrder> & { type: 'bridge' })
  | (Case<WireCreatedCoinflipOrder> & { type: 'coinflip' });

// The fixture is JSON written by tools/codegen/fixtures.ts from wire-typed values.
const fixture: {
  orders: Case<WireSwapOrder | WireBridgeOrder | WireCoinflipOrder>[];
  created: CreatedCase[];
  summaries: Case<WireOrderSummary>[];
  malformed: Case<WireSwapOrder | WireBridgeOrder | WireCoinflipOrder>[];
  newer: Case<WireSwapOrder | WireBridgeOrder | WireCoinflipOrder>[];
} = JSON.parse(readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'));

function created(entry: CreatedCase) {
  switch (entry.type) {
    case 'swap':
      return toCreatedSwap(entry.wire, null, entry.deliveryWindow ?? null, entry.autoDelete ?? false);
    case 'bridge':
      return toCreatedBridge(entry.wire);
    case 'coinflip':
      return toCreatedCoinflip(entry.wire);
  }
}

const STATUSES = ['awaiting_deposit', 'processing', 'completed', 'refunded', 'failed', 'expired'];
/** No asset, chain or venue in a field name: values carry them. */
const FORBIDDEN_KEY = /xmr|^hl|[a-z]Hl|hyperliquid|monero/i;
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** The paths of every `undefined` in a model: a field the model types `X | null` is `null` when not stated. */
function undefinedPaths(value: unknown, path = ''): string[] {
  if (value === undefined) return [path];
  if (Array.isArray(value)) return value.flatMap((item, index) => undefinedPaths(item, `${path}[${index}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => undefinedPaths(item, `${path}.${key}`));
}

function keys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keys(item, `${path}[${index}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => [`${path}.${key}`, ...keys(item, `${path}.${key}`)]);
}

describe('every order shape the OpenAPI spec allows', () => {
  it.each(fixture.orders)('$name', ({ wire, expected }) => {
    const order = toOrder(wire);
    expect(plain(order)).toEqual(expected);
    expect(STATUSES).toContain(order.status);
    expect(order.final).toBe(order.status === 'completed' || order.status === 'refunded');
    expect(keys(order).filter((path) => FORBIDDEN_KEY.test(path.split('.').at(-1) ?? ''))).toEqual([]);
  });

  it.each(fixture.created)('$name', (entry) => {
    const order = created(entry);
    expect(plain(order)).toEqual(entry.expected);
    expect(order.sessionId).toBe(entry.wire.sessionId);
  });

  it.each(fixture.summaries)('$name', ({ wire, expected }) => {
    expect(plain(toSummary(wire))).toEqual(expected);
  });
});

describe('a field that breaks the spec never fails the read', () => {
  it.each(fixture.malformed)('$name', ({ wire, expected }) => {
    const order = toOrder(wire);
    expect(plain(order)).toEqual(expected);
  });
});

describe('a value a newer API sends reads as documented, never as a guess', () => {
  it.each(fixture.newer)('$name', ({ wire, expected }) => {
    expect(plain(toOrder(wire))).toEqual(expected);
  });
});

describe('a field the model types X | null is null, never undefined', () => {
  it('in every order, created order and summary of the fixture', () => {
    const models = [
      ...[...fixture.orders, ...fixture.malformed, ...fixture.newer].map((entry) => toOrder(entry.wire)),
      ...fixture.created.map(created),
      ...fixture.summaries.map((entry) => toSummary(entry.wire)),
    ];
    expect(models.flatMap((model) => undefinedPaths(model))).toEqual([]);
  });

  it('in a page of tokens whose next offset is null', () => {
    const page = toTokenPage(
      JSON.parse(
        '{"tokens":[{"address":"A","symbol":"A","decimals":6,"chainId":1,"name":"A"}],"total":1,"nextOffset":null}',
      ),
    );
    expect(page.nextCursor).toBeNull();
    expect(undefinedPaths(page)).toEqual([]);
    expect(toTokenPage({ tokens: [], total: 0, nextOffset: 5 }).nextCursor).toBeNull();
    expect(
      toTokenPage({
        tokens: page.data.map(() => JSON.parse('{"address":"A","symbol":"A","decimals":6,"chainId":1,"name":"A"}')),
        total: 9,
        nextOffset: 1,
      }).nextCursor,
    ).toBe('1');
  });

  it('in a bridge quote without its fee percent', () => {
    const quote = toBridgeQuote(
      JSON.parse(
        '{"asset":"xmr","direction":"deposit","grossAtomic":"10","netAtomic":"9","feeAtomic":"1","minimumAtomic":"1","belowMinimum":false}',
      ),
    );
    expect(quote).toMatchObject({ feeBps: null, available: true, feeParts: { flat: null, percent: null } });
    expect(undefinedPaths(quote)).toEqual([]);
  });

  it('in points without their last order, a site notice without its date, and a page of fills', () => {
    const points = toPointsBalance(
      JSON.parse(
        '{"address":"a1","volumeUsd":1,"eligibleOrderVolumeUsd":1,"bonusVolumeUsd":0,"wagyu":1,"tradeCount":1,"formula":{"pointsPerUsd":1,"label":"x"}}',
      ),
    );
    expect(points).toMatchObject({ rank: null, lastOrderAt: null });
    expect(undefinedPaths(points)).toEqual([]);
    const notice = toSiteNotice(JSON.parse('{"notice":{"message":"Hi","level":"info"}}'));
    expect(notice).toEqual({ message: 'Hi', level: 'info', updatedAt: null });
    const fills = toFillPage(
      JSON.parse(
        '{"fills":[{"time":0,"side":"Buy","price":1,"size":1,"value":1,"fee":0,"feeToken":"USDC"}],"status":"complete"}',
      ),
    );
    expect(fills.nextCursor).toBeNull();
    expect(undefinedPaths(fills)).toEqual([]);
  });
});

describe('values this SDK version does not know', () => {
  const newer = new Map(fixture.newer.map((entry) => [entry.name, toOrder(entry.wire)]));
  const get = (name: string): Order => {
    const order = newer.get(name);
    if (!order) throw new Error(`no fixture ${name}`);
    return order;
  };

  it('reads a customer state it does not know as processing, never from the wire status', () => {
    for (const name of ['swap-state-unknown', 'bridge-withdraw-state-unknown']) {
      expect(get(name)).toMatchObject({
        status: 'processing',
        final: false,
        stage: null,
        nextAction: null,
        notice: null,
      });
    }
    // The wire status says completed: the customer state, which is authoritative, wins.
    const wire = fixture.newer.find((entry) => entry.name === 'swap-state-unknown')?.wire;
    expect(wire?.status).toBe('completed');
  });

  it('reads a notice it does not know as unknown, never as a guess', () => {
    expect(get('swap-awaiting-notice-unknown').notice).toEqual({ type: 'unknown', minimum: null });
    expect(get('swap-processing-notice-unknown')).toMatchObject({ stage: 'trading', notice: { type: 'unknown' } });
    expect(get('swap-paused-reason-unknown')).toMatchObject({ stage: 'paused', notice: { type: 'unknown' } });
    expect(get('swap-processing-stage-unknown')).toMatchObject({ stage: 'processing', notice: null });
  });

  it('reads a descriptive value it does not know as null', () => {
    const order = get('swap-descriptive-values-unknown');
    if (order.type !== 'swap') throw new Error('not a swap');
    expect(order.swap.route.map((each) => each.status)).toEqual([null]);
    expect(order.swap.execution?.status).toBeNull();
    // Only the API's documented spellings of a side: `Buy` and `Sell`.
    expect(order.swap.execution?.fills.map((fill) => fill.side)).toEqual([null, null, 'sell']);
    expect(order.swap.execution?.twap).toMatchObject({ status: null, side: null, slicesCompleted: 2 });
    expect(
      toSiteNotice(JSON.parse('{"notice":{"message":"Hi","level":"maintenance","updatedAt":null}}'))?.level,
    ).toBeNull();
  });

  it('fails the read of a bridge order whose direction it does not know: it cannot describe it', () => {
    const wire = JSON.parse(
      JSON.stringify({
        ...fixture.orders.find((each) => each.name === 'bridge-deposit-completed')?.wire,
        direction: 'loop',
      }),
    );
    expect(() => toOrder(wire)).toThrow(/unknown bridge direction "loop"/);
    const createdWire = fixture.created.find((each) => each.name === 'created-bridge-deposit')?.wire;
    expect(() => toCreatedBridge(JSON.parse(JSON.stringify({ ...createdWire, direction: 'loop' })))).toThrow(TypeError);
    expect(() =>
      toBridgeQuote(
        JSON.parse(
          '{"asset":"xmr","direction":"loop","grossAtomic":"10","netAtomic":"9","feeAtomic":null,"flatFeeAtomic":null,"percentFeeAtomic":null,"feePercent":null,"minimumAtomic":"1","belowMinimum":false}',
        ),
      ),
    ).toThrow(TypeError);
  });

  it('leaves an order of a product it does not know out of a list, and guesses no chain for a direction', () => {
    const summaries = new Map(fixture.summaries.map((entry) => [entry.name, toSummary(entry.wire)]));
    expect(summaries.get('summary-unknown-product')).toBeNull();
    expect(summaries.get('summary-bridge-direction-unknown')?.transactions).toMatchObject([
      { type: 'deposit', chainId: null, explorerUrl: null },
    ]);
  });
});

describe('a page of a session’s orders', () => {
  const summary = (orderId: string, product = 'swap') =>
    JSON.parse(
      JSON.stringify({
        orderId,
        product,
        status: 'completed',
        chainId: 0,
        toAddress: null,
        depositAddress: null,
        createdAt: null,
        updatedAt: null,
      }),
    );
  const orders = (count: number, product?: string) =>
    Array.from({ length: count }, (_, index) => summary(`O${index}`, product));

  it('uses the contract’s default page size when no limit is set', () => {
    const contract = JSON.parse(readFileSync(new URL('../../../openapi.json', import.meta.url), 'utf8'));
    const parameters: { name: string; schema: { default?: number } }[] = contract.paths['/v2/orders'].get.parameters;
    expect(parameters.find((each) => each.name === 'limit')?.schema.default).toBe(DEFAULT_ORDER_LIST_LIMIT);
    expect(toOrderPage({ orders: orders(DEFAULT_ORDER_LIST_LIMIT) }, 0, undefined).nextCursor).toBe('200');
    expect(toOrderPage({ orders: orders(DEFAULT_ORDER_LIST_LIMIT - 1) }, 0, undefined).nextCursor).toBeNull();
    expect(toOrderPage({ orders: [] }, 400, undefined).nextCursor).toBeNull();
  });

  it('uses the limit asked, and counts the orders it leaves out to find the next page', () => {
    expect(toOrderPage({ orders: orders(2) }, 4, 2).nextCursor).toBe('6');
    expect(toOrderPage({ orders: orders(1) }, 4, 2).nextCursor).toBeNull();
    const mixed = toOrderPage({ orders: [summary('A'), summary('B', 'liquidity')] }, 0, 2);
    expect(mixed.data.map((each) => each.id)).toEqual(['A']);
    expect(mixed.nextCursor).toBe('2');
  });
});

describe('the rules of the model', () => {
  const byName = new Map(fixture.orders.map((entry) => [entry.name, toOrder(entry.wire)]));
  const wireOf = (name: string) => {
    const entry = fixture.orders.find((each) => each.name === name);
    if (!entry) throw new Error(`no fixture ${name}`);
    return entry.wire;
  };
  const get = (name: string): Order => {
    const order = byName.get(name);
    if (!order) throw new Error(`no fixture ${name}`);
    return order;
  };

  it('never shows an older wire status: each reads as awaiting_deposit or processing', () => {
    for (const legacy of ['awaiting-hxmr', 'awaiting-xmr1', 'awaiting-trx1', 'awaiting-zec1']) {
      expect(get(`bridge-withdraw-${legacy}`).status).toBe('awaiting_deposit');
    }
    expect(get('swap-needs-review').status).toBe('processing');
  });

  it('takes status, stage, next action and notice from what the customer sees', () => {
    expect(get('swap-action-coinflip')).toMatchObject({ status: 'processing', nextAction: 'coinflip_decision' });
    expect(get('swap-action-refund-address').nextAction).toBe('refund_address');
    expect(get('swap-paused-preparing-refund')).toMatchObject({
      stage: 'paused',
      notice: { type: 'preparing_refund' },
    });
    expect(get('swap-awaiting-below-minimum').notice).toEqual({
      type: 'below_minimum',
      minimum: {
        asset: { chainId: 20000000000001, token: 'bitcoin', symbol: 'BTC', decimals: 8 },
        atomic: '500000',
        formatted: '0.005',
        usd: null,
      },
    });
    expect(get('swap-processing-trading-checking')).toMatchObject({ stage: 'trading', notice: { type: 'checking' } });
    expect(get('swap-expired').final).toBe(false);
    expect(get('swap-failed').final).toBe(false);
  });

  it('reads an action a newer API adds as unknown, so the customer still sees they must act', () => {
    for (const product of ['swap', 'bridge-deposit', 'bridge-withdraw']) {
      expect(get(`${product}-action-unknown`)).toMatchObject({ status: 'processing', nextAction: 'unknown' });
    }
    expect(get('swap-processing-confirming').nextAction).toBeNull();
  });

  it('states Wagyu’s explanation of the status, or null', () => {
    expect(get('swap-failed-with-message')).toMatchObject({
      status: 'failed',
      failureReason: 'The route is no longer available.',
    });
    expect(get('swap-failed').failureReason).toBeNull();
    expect(get('swap-failed').failureReason).toBe(wireOf('swap-failed').errorMessage);
    // Only for a failed order: a message on another state may be stale. An empty message is no reason.
    expect(wireOf('swap-processing-with-message').errorMessage).toBe('Retrying the route.');
    expect(get('swap-processing-with-message').failureReason).toBeNull();
    expect(get('swap-failed-empty-message').failureReason).toBeNull();
  });

  it('describes a refund recovery in each phase, with its amount only when its asset is fully known', () => {
    const required = get('swap-refund-address-required');
    expect(required.nextAction).toBe('refund_address');
    expect(required.refundRecovery).toEqual({
      type: 'source',
      phase: 'address_required',
      chainId: 20000000000001,
      symbol: 'BTC',
      // No token on the wire is the chain's native coin.
      amount: {
        asset: { chainId: 20000000000001, token: 'bitcoin', symbol: 'BTC', decimals: 8 },
        atomic: '1000000',
        formatted: '0.01',
        usd: null,
      },
      requestedAt: null,
      suggestedAddress: 'bc1qexamplerefund000000000000000000000000000',
      destination: null,
    });
    expect(get('swap-refund-requested-token').refundRecovery).toMatchObject({
      type: 'wrong_chain',
      phase: 'requested',
      chainId: 42161,
      amount: { asset: { token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 }, formatted: '598' },
      requestedAt: '2026-11-27T12:00:00.000Z',
      suggestedAddress: null,
      destination: { address: '0x7e5f00000000000000000000000000000000a11c', source: 'customer' },
    });
    // Unknown decimals, or a native coin on a chain this SDK version does not know: no amount, never guessed.
    expect(get('swap-refund-in-progress-unknown-decimals').refundRecovery).toMatchObject({
      phase: 'in_progress',
      symbol: 'EXT',
      amount: null,
      destination: { source: 'sender' },
    });
    expect(get('swap-refund-native-unknown-chain').refundRecovery).toMatchObject({
      chainId: 424242,
      amount: null,
      suggestedAddress: null,
    });
    expect(get('coinflip-refund-table-deposit').refundRecovery).toMatchObject({
      type: 'table_deposit',
      amount: { asset: { chainId: 0, token: 'XMR', decimals: 12 }, formatted: '0.25' },
      suggestedAddress: '<Monero address>',
    });
    expect(get('swap-awaiting').refundRecovery).toBeNull();
  });

  it('reads a refund recovery with a type or phase a newer API adds as null, without failing the read', () => {
    expect(get('swap-refund-unknown-phase')).toMatchObject({ status: 'processing', refundRecovery: null });
    expect(get('swap-refund-unknown-kind')).toMatchObject({ status: 'processing', refundRecovery: null });
  });

  it('keeps a refund recovery whose destination source a newer API adds, without the destination', () => {
    expect(get('swap-refund-unknown-destination-source').refundRecovery).toMatchObject({
      phase: 'requested',
      amount: { atomic: '1000000' },
      destination: null,
    });
  });

  it('falls back to the chain’s native coin only for a native asset', () => {
    expect(get('swap-refund-token-without-address').refundRecovery).toMatchObject({
      symbol: 'USDT',
      chainId: 1,
      amount: null,
    });
    expect(get('swap-refund-address-required').refundRecovery?.amount?.asset.token).toBe('bitcoin');
  });

  describe('a malformed new field reads as null on its own', () => {
    const malformed = new Map(fixture.malformed.map((entry) => [entry.name, toOrder(entry.wire)]));
    const bad = (name: string): Order => {
      const order = malformed.get(`malformed-${name}`);
      if (!order) throw new Error(`no fixture malformed-${name}`);
      return order;
    };

    it('an amount that is not an atomic integer: no amount, the recovery stays', () => {
      for (const name of ['recovery-amount-empty', 'recovery-amount-decimal', 'recovery-amount-number']) {
        expect(bad(name).refundRecovery).toMatchObject({ type: 'source', phase: 'address_required', amount: null });
      }
      expect(bad('recovery-asset-decimals-text').refundRecovery).toMatchObject({ symbol: 'BTC', amount: null });
    });

    it('an asset that is missing or not an object: no recovery', () => {
      for (const name of ['recovery-no-asset', 'recovery-asset-not-object', 'recovery-not-object']) {
        expect(bad(name).refundRecovery).toBeNull();
        expect(bad(name).nextAction).toBe('refund_address');
      }
    });

    it('a destination without its address or source: no destination', () => {
      for (const name of ['recovery-destination-no-address', 'recovery-destination-no-source']) {
        expect(bad(name).refundRecovery).toMatchObject({ phase: 'requested', destination: null });
      }
    });

    it('a missing requestedAt or suggestedAddress: null, never undefined', () => {
      const recovery = bad('recovery-no-requested-at').refundRecovery;
      expect(recovery).not.toBeNull();
      expect(recovery?.requestedAt).toBeNull();
      expect(recovery?.suggestedAddress).toBeNull();
      expect(Object.values(recovery ?? {})).not.toContain(undefined);
    });

    it('a reward count that is not a finite number: no rewards', () => {
      for (const name of [
        'rewards-count-text',
        'rewards-count-null',
        'rewards-compensation-null',
        'rewards-count-bool',
      ]) {
        expect(bad(name).rewards).toBeNull();
      }
    });

    it('a deposit amount or revised output that is not an atomic integer: the quote stands', () => {
      const short = bad('short-deposit-amounts');
      expect(short.deposit.arrived).toBeNull();
      expect(short.type === 'swap' && short.swap.to).toEqual(short.type === 'swap' && short.swap.quotedTo);
      expect(short.notice?.type).toBe('below_expected');
    });

    it('a failure message that is not text: no reason', () => {
      expect(bad('failure-reason-not-text')).toMatchObject({ status: 'failed', failureReason: null });
    });
  });

  it('prints a reward count of -0 as 0', () => {
    const wire = JSON.parse(JSON.stringify(wireOf('swap-completed-rewards')));
    wire.rewards.wagyuBonusEarned = -0;
    expect(toOrder(wire).rewards?.points.bonus).toBe('0');
  });

  it('revises the expected output up as well as down, to what arrived', () => {
    const wire = JSON.parse(JSON.stringify(wireOf('swap-short-deposit')));
    wire.observedDepositAmount = '1500000';
    wire.fundedExpectedOutput = '1935000000000';
    const order = toOrder(wire);
    expect(order.type === 'swap' && [order.swap.to?.formatted, order.swap.quotedTo?.formatted]).toEqual([
      '1.935',
      '1.29',
    ]);
  });

  it('states the points an order earns as decimal strings, compensation 0 when absent', () => {
    expect(get('swap-completed-rewards').rewards).toEqual({
      status: 'earned',
      points: { base: '600.5', bonus: '60.05', compensation: '25', total: '685.55' },
    });
    expect(get('bridge-deposit-rewards-pending').rewards).toEqual({
      status: 'pending',
      points: { base: '0', bonus: '0', compensation: '0', total: '0' },
    });
    expect(get('swap-rewards-unknown-status').rewards).toBeNull();
    expect(get('swap-completed').rewards).toBeNull();
  });

  it('expects what the amount that arrived buys, and keeps the original quote beside it', () => {
    const short = get('swap-short-deposit');
    expect(short.notice?.type).toBe('below_expected');
    expect(short.deposit.arrived).toMatchObject({ atomic: '600000', formatted: '0.006', asset: { symbol: 'BTC' } });
    expect(short.type === 'swap' && short.swap.to).toMatchObject({
      atomic: '774000000000',
      formatted: '0.774',
      asset: { symbol: 'XMR', decimals: 12 },
    });
    expect(short.type === 'swap' && short.swap.quotedTo?.atomic).toBe('1290000000000');
    // What arrived as asked: the estimate is the quote.
    const asQuoted = get('swap-funded-as-quoted');
    expect(asQuoted.deposit.arrived?.atomic).toBe('1000000');
    expect(asQuoted.type === 'swap' && asQuoted.swap.to).toEqual(asQuoted.type === 'swap' && asQuoted.swap.quotedTo);
    // Nothing arrived yet: the quote.
    const awaiting = get('swap-awaiting');
    expect(awaiting.deposit.arrived).toBeNull();
    expect(awaiting.type === 'swap' && awaiting.swap.to).toEqual(awaiting.type === 'swap' && awaiting.swap.quotedTo);
  });

  it('formats a refund amount only with decimals from 0 to 255, and keeps the recovery otherwise', () => {
    for (const name of ['too-large', 'negative', 'fraction']) {
      const entry = fixture.malformed.find((each) => each.name === `malformed-recovery-asset-decimals-${name}`);
      if (!entry) throw new Error(`no fixture ${name}`);
      expect(toOrder(entry.wire).refundRecovery).toMatchObject({
        phase: 'address_required',
        symbol: 'BTC',
        amount: null,
      });
    }
  });

  it('reads a malformed notice as unknown, and a minimum it cannot read as null', () => {
    const malformed = new Map(fixture.malformed.map((entry) => [entry.name, toOrder(entry.wire)]));
    expect(malformed.get('malformed-notice-minimum-null')?.notice).toEqual({ type: 'below_minimum', minimum: null });
    expect(malformed.get('malformed-paused-minimum-null')?.notice).toEqual({ type: 'below_minimum', minimum: null });
    for (const name of ['notice-empty', 'notice-text', 'processing-notice-empty', 'paused-no-reason']) {
      expect(malformed.get(`malformed-${name}`)?.notice).toEqual({ type: 'unknown', minimum: null });
    }
    expect(malformed.get('malformed-confirmations-null')?.deposit.confirmations).toBeNull();
    expect(malformed.get('malformed-address-form-without-kind')?.deposit.addressForms).toEqual([
      { kind: 'transparent', address: 'bc1qexampledepositaddress0000000000000000000' },
    ]);
    const partial = malformed.get('malformed-delivered-token-partial');
    expect(partial?.type === 'swap' && partial.swap.received).toBeNull();
  });

  it('gives a created order every field of a read, null until the API states it', () => {
    for (const entry of fixture.created) {
      expect(created(entry)).toMatchObject({ failureReason: null, refundRecovery: null, rewards: null });
      expect(created(entry).deposit.arrived).toBeNull();
    }
  });

  it('never formats an amount with guessed decimals', () => {
    const unknownAsset = get('bridge-deposit-unknown-asset');
    expect(unknownAsset.type === 'bridge' && unknownAsset.bridge).toEqual({
      asset: 'btc',
      direction: 'deposit',
      from: null,
      to: null,
    });
    expect(unknownAsset.fees).toEqual([{ type: 'wagyu', amount: null, usd: '600' }]);
    expect(unknownAsset.recipient?.chainId).toBeNull();

    // A swap order that states neither its asset sent nor a chain the SDK knows has no `from` amount.
    const wire = wireOf('swap-completed');
    const unstated: WireSwapOrder = JSON.parse(
      JSON.stringify({ ...wire, fromChainId: 424_242, fromToken: undefined, depositToken: undefined }),
    );
    const order = toOrder(unstated);
    expect(order.type === 'swap' && order.swap.from).toBeNull();
  });

  it('names the asset paid out without an expected output, never as a zero amount', () => {
    const order = get('swap-no-expected-output');
    expect(order.type === 'swap' && order.swap.to).toBeNull();
    expect(order.type === 'swap' && order.swap.quotedTo).toBeNull();
    expect(order.type === 'swap' && order.swap.toAsset).toEqual({
      chainId: 42161,
      token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      symbol: 'USDC',
      decimals: 6,
    });
    const row = fixture.summaries.find((entry) => entry.name === 'summary-swap-no-expected-output');
    if (!row) throw new Error('no fixture summary-swap-no-expected-output');
    const summary = toSummary(row.wire);
    expect(summary?.to).toBeNull();
    // The row states neither the symbol nor the decimals: the asset is named without them.
    expect(summary?.toAsset).toEqual({
      chainId: 42161,
      token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      symbol: null,
      decimals: null,
    });
    // An order that names no output token names no asset.
    const empty = fixture.malformed.find((entry) => entry.name === 'malformed-to-token-empty');
    const read = empty && toOrder(empty.wire);
    expect(read?.type === 'swap' && read.swap.toAsset).toBeNull();
  });

  it('states in an output asset reference only what the contract allows', () => {
    const row = fixture.summaries.find((entry) => entry.name === 'summary-swap-no-expected-output');
    if (!row) throw new Error('no fixture summary-swap-no-expected-output');
    expect(toSummary({ ...row.wire, toChainId: -1 })?.toAsset).toBeNull();
    expect(toSummary({ ...row.wire, toTokenSymbol: 'USDC', toTokenDecimals: 37 })?.toAsset).toMatchObject({
      symbol: 'USDC',
      decimals: null,
    });
  });

  it('names a created swap’s output asset without its symbol and decimals, and never guesses them', () => {
    const entry = fixture.created.find((each) => each.name === 'created-swap-no-expected-output');
    if (entry?.type !== 'swap') throw new Error('no fixture created-swap-no-expected-output');
    const { toTokenSymbol: _symbol, toTokenDecimals: _decimals, ...bare } = entry.wire;
    const read: WireCreatedSwapOrder = JSON.parse(JSON.stringify(bare));
    const created = toCreatedSwap(read);
    expect(created.type === 'swap' && created.swap.to).toBeNull();
    expect(created.type === 'swap' && created.swap.toAsset).toEqual({
      chainId: 42161,
      token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      symbol: null,
      decimals: null,
    });
    // An expected output it cannot format fails the read: its decimals are never guessed.
    expect(() => toCreatedSwap({ ...read, expectedOutput: '1000000' })).toThrow(/without readable decimals/);
  });

  /** A fixture case's wire, as JSON a response could carry (so a test can give a field a value the spec does not). */
  const caseWire = (group: 'orders' | 'summaries' | 'created', name: string): Record<string, unknown> => {
    const entry = fixture[group].find((each) => each.name === name);
    if (!entry) throw new Error(`no fixture ${name}`);
    return JSON.parse(JSON.stringify(entry.wire));
  };

  it.each([7, null, ['xmr']])('reads a listed bridge order whose asset key is %j as an unknown asset', (asset) => {
    const row = { ...caseWire('summaries', 'summary-bridge-completed'), asset };
    const summary = toSummary(JSON.parse(JSON.stringify(row)));
    expect(summary?.transactions[0]?.chainId).toBeNull();
    const page = toOrderPage(
      JSON.parse(JSON.stringify({ orders: [row, caseWire('summaries', 'summary-bridge-awaiting')] })),
      0,
      undefined,
    );
    expect(page.data).toHaveLength(2);
  });

  it('types the terms tables as partial: a key the API does not state is absent', () => {
    // An indexed access type ignores `noUncheckedIndexedAccess`: this compiles only while an entry may be `undefined`.
    const absent: BridgeTerms['minimums'][string] = undefined;
    const flat: BridgeTerms['withdrawalFlatFees'][string] = undefined;
    const fees = { depositFeeRate: 0, withdrawalFeeRate: 0.02, withdrawalFlatXmr: 0, withdrawalFlatTrx: 0 };
    const terms = toBridgeTerms({ fees: { ...fees, withdrawalFlat: { xmr: 0.0005 } } });
    expect([terms.minimums['xmr'], terms.withdrawalFlatFees['trx']]).toEqual([absent, flat]);
  });

  it.each([{ key: 'xmr' }, 'xmr', 7])('fails bridge terms whose assets are %j, not a list', (assets) => {
    const fees = {
      depositFeeRate: 0,
      withdrawalFeeRate: 0.02,
      withdrawalFlat: {},
      withdrawalFlatXmr: 0,
      withdrawalFlatTrx: 0,
    };
    expect(() => toBridgeTerms(JSON.parse(JSON.stringify({ fees, assets })))).toThrow(/assets that are not a list/);
  });

  it('names a known bridge key on an order in lower case, as the terms do', () => {
    const terms = toBridgeTerms({
      fees: {
        depositFeeRate: 0,
        withdrawalFeeRate: 0.02,
        withdrawalFlat: { xmr: 0.0005 },
        withdrawalFlatXmr: 0,
        withdrawalFlatTrx: 0,
      },
      minimums: { xmr: 0.01 },
    });
    const order = toOrder(
      JSON.parse(JSON.stringify({ ...caseWire('orders', 'bridge-deposit-completed'), asset: 'XMR' })),
    );
    expect(order.type === 'bridge' && order.bridge.asset).toBe('xmr');
    expect(order).toEqual(toOrder(JSON.parse(JSON.stringify(caseWire('orders', 'bridge-deposit-completed')))));
    expect(order.type === 'bridge' && terms.minimums[order.bridge.asset]).toBe('0.01');
    const created = toCreatedBridge(
      JSON.parse(JSON.stringify({ ...caseWire('created', 'created-bridge-deposit'), asset: 'Xmr' })),
    );
    expect(created.type === 'bridge' && created.bridge.asset).toBe('xmr');
    // A key this version does not know stays as the API sent it.
    const unknown = toOrder(
      JSON.parse(JSON.stringify({ ...caseWire('orders', 'bridge-deposit-completed'), asset: 'BTC' })),
    );
    expect(unknown.type === 'bridge' && unknown.bridge.asset).toBe('BTC');
  });

  it.each([7, null, ['xmr']])('fails an order read or a created order whose bridge key is %j', (asset) => {
    const order = JSON.parse(JSON.stringify({ ...caseWire('orders', 'bridge-deposit-completed'), asset }));
    expect(() => toOrder(order)).toThrow(/the bridge order states no asset key/);
    const created = JSON.parse(JSON.stringify({ ...caseWire('created', 'created-bridge-deposit'), asset }));
    expect(() => toCreatedBridge(created)).toThrow(/the bridge order states no asset key/);
  });

  it.each([
    [0, 0],
    [36, 36],
    [37, null],
    [-1, null],
    [6.5, null],
    [true, null],
  ])('reads output decimals of %j once, for the reference and the amounts', (decimals, readable) => {
    const order = toOrder(
      JSON.parse(JSON.stringify({ ...caseWire('orders', 'swap-awaiting'), toTokenDecimals: decimals })),
    );
    if (order.type !== 'swap') throw new Error('not a swap');
    expect(order.swap.toAsset?.decimals).toBe(readable);
    expect(order.swap.to === null).toBe(readable === null);
    if (order.swap.to) expect(order.swap.to.asset.decimals).toBe(readable);
    const summary = toSummary(
      JSON.parse(JSON.stringify({ ...caseWire('summaries', 'summary-swap'), toTokenDecimals: decimals })),
    );
    expect(summary?.toAsset?.decimals).toBe(readable);
    expect(summary?.to === null).toBe(readable === null);
    const created = JSON.parse(JSON.stringify({ ...caseWire('created', 'created-swap'), toTokenDecimals: decimals }));
    if (readable === null) {
      // A created swap is about to be paid: an expected output it cannot format fails the read.
      expect(() => toCreatedSwap(created)).toThrow(/without readable decimals/);
    } else {
      const read = toCreatedSwap(created);
      expect(read.type === 'swap' && read.swap.to?.asset.decimals).toBe(readable);
    }
  });

  it.each([
    [12, '1.288'],
    [36, '0.000000000000000000000001288'],
    [37, null],
  ])(
    'formats what a swap received in its output asset only with output decimals it reads (%j)',
    (decimals, formatted) => {
      const order = toOrder(
        JSON.parse(JSON.stringify({ ...caseWire('orders', 'swap-completed-full'), toTokenDecimals: decimals })),
      );
      if (order.type !== 'swap') throw new Error('not a swap');
      expect(order.swap.received?.formatted ?? null).toBe(formatted);
      expect(order.transactions.find((each) => each.type === 'payout')?.amount?.formatted ?? null).toBe(formatted);
      expect(order.payees.map((payee) => payee.received?.formatted ?? null)).toEqual([formatted]);
      // A delivered token states its own decimals: they are read as any other asset's.
      const delivered = toOrder(
        JSON.parse(
          JSON.stringify({
            ...caseWire('orders', 'swap-completed-full'),
            toTokenDecimals: decimals,
            deliveredToken: { chainId: 0, token: 'XMR', symbol: 'XMR', decimals: 12 },
          }),
        ),
      );
      expect(delivered.type === 'swap' && delivered.swap.received?.formatted).toBe('1.288');
    },
  );

  it('lists only the bridge assets this SDK version knows', () => {
    const terms = {
      assets: [
        { key: 'xmr', deposit: true, withdraw: true },
        { key: 'btc', deposit: true, withdraw: true },
      ],
      fees: {
        depositFeeRate: 0,
        withdrawalFeeRate: 0.02,
        withdrawalFlat: {},
        withdrawalFlatTrx: 0,
        withdrawalFlatXmr: 0,
      },
    };
    expect(toBridgeAssets(JSON.parse(JSON.stringify(terms))).map((asset) => asset.key)).toEqual(['xmr']);
  });

  it('reads an address’s points as decimal strings', () => {
    const wire = {
      address: '0x8a1c00000000000000000000000000000000b1d9',
      volumeUsd: 12500.75,
      eligibleOrderVolumeUsd: 12000.5,
      bonusVolumeUsd: 1e-7,
      wagyu: 13200.55,
      rank: null,
      tradeCount: 7,
      lastOrderAt: null,
      formula: { pointsPerUsd: 1.1, label: 'example' },
    };
    expect(toPointsBalance(wire)).toEqual({
      address: '0x8a1c00000000000000000000000000000000b1d9',
      total: '13200.55',
      rank: null,
      orderCount: 7,
      volumeUsd: '12500.75',
      eligibleVolumeUsd: '12000.5',
      bonusVolumeUsd: '0',
      pointsPerUsd: '1.1',
      formulaLabel: 'example',
      lastOrderAt: null,
    });
    // A label that is not a non-empty string is not stated.
    expect(toPointsBalance({ ...wire, formula: { pointsPerUsd: 1.1, label: '' } }).formulaLabel).toBeNull();
    expect(
      toPointsBalance(JSON.parse(JSON.stringify({ ...wire, formula: { pointsPerUsd: 1.1 } }))).formulaLabel,
    ).toBeNull();
    // Dollar volumes are rounded to the cent, half away from zero; points stay exact.
    const rounded = toPointsBalance({
      ...wire,
      volumeUsd: 12500.755,
      eligibleOrderVolumeUsd: 0.004,
      bonusVolumeUsd: 2.005,
      wagyu: 1e-7,
    });
    expect([rounded.volumeUsd, rounded.eligibleVolumeUsd, rounded.bonusVolumeUsd, rounded.total]).toEqual([
      '12500.76',
      '0',
      '2.01',
      '0.0000001',
    ]);
    // A rank that is not an integer is not a rank; an order count that is not one fails the read.
    expect(toPointsBalance({ ...wire, rank: 3 }).rank).toBe(3);
    expect(toPointsBalance({ ...wire, rank: 2.5 }).rank).toBeNull();
    expect(toPointsBalance(JSON.parse(JSON.stringify({ ...wire, rank: true }))).rank).toBeNull();
    expect(() => toPointsBalance({ ...wire, tradeCount: 7.5 })).toThrow(TypeError);
  });

  it('gives every product one deposit instruction; a withdrawal’s address may not be ready yet', () => {
    expect(get('bridge-withdraw-awaiting').deposit.address).toBe('0x5f0000000000000000000000000000000000c0de');
    expect(get('bridge-withdraw-empty-address').deposit.address).toBeNull();
    expect(get('bridge-withdraw-no-address-yet').deposit.address).toBeNull();
    expect(get('bridge-deposit-awaiting').deposit).toMatchObject({
      address: '8BxExampleMoneroSubaddress',
      amount: null,
    });
    expect(get('swap-awaiting').deposit.amount?.atomic).toBe('1000000');
  });

  it('keeps every amount exact: atomic integer strings, dollars and prices as decimal strings', () => {
    const settled = get('bridge-withdraw-settled');
    expect(settled.type === 'bridge' && settled.bridge.to?.atomic).toBe('1225000000000');
    expect(settled.fees).toEqual([
      {
        type: 'wagyu',
        amount: {
          asset: { chainId: 0, token: 'XMR', symbol: 'XMR', decimals: 12 },
          atomic: '25000000000',
          formatted: '0.025',
          usd: '5.12',
        },
        usd: '5.12',
      },
    ]);
    const amountOnly = get('bridge-deposit-amount-only');
    expect(amountOnly.type === 'bridge' && amountOnly.bridge.from?.atomic).toBe('1250000000000');
    const full = get('swap-completed-full');
    expect(full.type === 'swap' && full.swap.execution?.fills.map((fill) => fill.price)).toEqual([
      '465.12',
      '0.0000001',
    ]);
    for (const order of byName.values()) {
      for (const path of keys(order).filter((key) => key.endsWith('.atomic'))) {
        const value = path
          .split(/\.|\[|\]/)
          .filter(Boolean)
          .reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], order);
        expect(value).toMatch(/^\d+$/);
      }
    }
  });

  it('lists a listed order’s transactions like an order read, and when its deposit window closes', () => {
    const summaries = new Map(fixture.summaries.map((entry) => [entry.name, toSummary(entry.wire)]));
    const summary = (name: string) => {
      const found = summaries.get(name);
      if (!found) throw new Error(`no fixture ${name}`);
      return found;
    };
    expect(summary('summary-swap')).toMatchObject({ transactions: [], expiresAt: null });
    expect(summary('summary-swap-with-transactions').expiresAt).toBe('2026-11-27T13:00:00.000Z');
    expect(summary('summary-swap-with-transactions').transactions.map(({ type, chainId }) => [type, chainId])).toEqual([
      ['deposit', 20000000000001],
      ['payout', 0],
    ]);
    expect(summary('summary-bridge-completed').transactions.map(({ type, chainId }) => [type, chainId])).toEqual([
      ['deposit', 0],
      ['payout', 1337],
    ]);
    expect(summary('summary-coinflip').transactions).toMatchObject([
      { type: 'deposit', explorerUrl: expect.any(String) },
    ]);
    expect(summary('summary-review')).toMatchObject({ transactions: [], expiresAt: null });
    // A row without a customer state: the status comes from the wire status, as in 1.1, and nothing else is stated.
    expect(summary('summary-review').status).toBe('processing');
    expect(summary('summary-bridge-legacy').status).toBe('awaiting_deposit');
    expect(summary('summary-swap')).toMatchObject({
      stage: null,
      nextAction: null,
      notice: null,
      depositObserved: null,
    });
  });

  it('reads a listed order’s lifecycle from its customer state, never from its wire status', () => {
    const summaries = new Map(fixture.summaries.map((entry) => [entry.name, toSummary(entry.wire)]));
    const lifecycle = (name: string) => {
      const found = summaries.get(name);
      if (!found) throw new Error(`no fixture ${name}`);
      const { status, stage, nextAction, notice, depositObserved, final } = found;
      return { status, stage, nextAction, notice: notice?.type ?? null, depositObserved, final };
    };
    expect(lifecycle('summary-swap-customer-state')).toEqual({
      status: 'processing',
      stage: 'trading',
      nextAction: null,
      notice: null,
      depositObserved: true,
      final: false,
    });
    // A late deposit at an expired order: whatever the wire status, the customer state says it is being checked.
    expect(lifecycle('summary-swap-expired-late-deposit')).toMatchObject({
      status: 'processing',
      notice: 'checking',
      nextAction: null,
      depositObserved: true,
    });
    expect(lifecycle('summary-swap-expired-refund-address')).toMatchObject({
      status: 'processing',
      nextAction: 'refund_address',
    });
    // The wire status says it still waits for its deposit; the customer state says it expired.
    expect(lifecycle('summary-bridge-customer-state')).toMatchObject({ status: 'expired', depositObserved: false });
    expect(summaries.get('summary-swap-awaiting-below-minimum')?.notice).toMatchObject({
      type: 'below_minimum',
      minimum: { atomic: '500000', formatted: '0.005', asset: { symbol: 'BTC' } },
    });
    expect(lifecycle('summary-customer-state-unknown')).toMatchObject({
      status: 'processing',
      stage: null,
      final: false,
    });
    expect(lifecycle('summary-customer-state-malformed')).toMatchObject({
      status: 'awaiting_deposit',
      depositObserved: null,
    });
  });

  it('lists the transactions with their explorer links', () => {
    expect(get('swap-completed-full').transactions.map((transaction) => transaction.type)).toEqual([
      'deposit',
      'payout',
    ]);
    expect(get('swap-refunded-with-refund-tx').transactions.at(-1)).toMatchObject({
      type: 'refund',
      explorerUrl: expect.stringContaining('mempool.space'),
    });
  });
});

describe('the public surface', () => {
  it('names no asset, chain or venue in a type, field, method or comment', () => {
    for (const file of ['model.ts', 'resources.ts', 'client.ts', 'index.ts', 'watch.ts', 'access.ts', 'effect.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      expect({ file, hits: source.match(/xmr1|Xmr|\bhl[A-Z]|hlFill|awaiting_hxmr/g) ?? [] }).toEqual({
        file,
        hits: [],
      });
    }
  });
});

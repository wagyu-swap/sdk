// A client written against 1.2, kept as it was: it must compile under strict mode and read the same values. 1.3 adds
// split payouts and the payout delay; an order that pays one address as soon as it can is read exactly as before.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type CreatedOrder,
  type Order,
  type Quote,
  type Recipient,
  type SwapCreateRequest,
  type SwapQuoteRequest,
  Wagyu,
} from '../src/index.ts';
import { fakeApi, json } from './fake-api.ts';

const fixture: {
  orders: { name: string; wire: unknown }[];
  created: { name: string; wire: unknown }[];
} = JSON.parse(readFileSync(new URL('./v2-orders.json', import.meta.url), 'utf8'));
const wire = (list: { name: string; wire: unknown }[], name: string): unknown =>
  list.find((each) => each.name === name)?.wire;

// The type patterns a 1.2 client may use on the request types: extending, `Omit`, `Pick`, indexed access.
interface StoredCreate extends SwapCreateRequest {
  readonly label: string;
}
type CreateWithoutSession = Omit<SwapCreateRequest, 'sessionId'>;
type RecipientOnly = Pick<SwapCreateRequest, 'recipient'>;
const recipientOf = (request: SwapCreateRequest): SwapCreateRequest['recipient'] => request.recipient;

/** What a 1.2 client shows of an order: every field it could read, by its 1.2 type. */
function summary(order: Order): Record<string, unknown> {
  const recipient: Recipient | null = order.recipient;
  const address: string | null = order.deposit.address;
  return {
    status: order.status,
    final: order.final,
    recipient: recipient?.address ?? null,
    deposit: address,
    amount: order.deposit.amount?.formatted ?? null,
    payouts: order.transactions.filter((each) => each.type === 'payout').map((each) => each.hash),
    to: order.type === 'swap' ? (order.swap.to?.formatted ?? null) : null,
    received: order.type === 'swap' ? (order.swap.received?.formatted ?? null) : null,
  };
}

describe('a client written against 1.2', () => {
  it('builds its requests with the 1.2 request types', () => {
    const stored: StoredCreate = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4A', label: 'savings' };
    const withoutSession: CreateWithoutSession = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4A' };
    const only: RecipientOnly = { recipient: '4A' };
    expect([recipientOf(stored), withoutSession.recipient, only.recipient]).toEqual(['4A', '4A', '4A']);
  });

  it('creates, reads and quotes an ordinary order with the same requests and the same values', async () => {
    const api = fakeApi(
      json(wire(fixture.created, 'created-swap')),
      json(wire(fixture.orders, 'swap-completed')),
      json({ fromAmount: '1000000', toAmount: '1290000000000', fromAmountUsd: '600.50', minDepositUsd: 25 }),
    );
    const wagyu = new Wagyu({ fetch: api.fetch });
    const request: CreateWithoutSession = { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '<Monero address>' };
    const order: CreatedOrder = await wagyu.swaps.create(request);
    const read: Order = await wagyu.orders.get(order);
    const ask: SwapQuoteRequest = { from: 'BTC', to: 'XMR', amount: '0.01' };
    const quote: Quote = await wagyu.swaps.quote(ask);

    expect(api.requests[0]?.body).toEqual({
      fromChainId: 20000000000001,
      fromToken: 'bitcoin',
      toChainId: 0,
      toToken: 'XMR',
      fromAmount: '1000000',
      toAddress: '<Monero address>',
    });
    expect(api.requests[2]?.body).toEqual({
      fromChainId: 20000000000001,
      fromToken: 'bitcoin',
      toChainId: 0,
      toToken: 'XMR',
      fromAmount: '1000000',
    });
    expect(summary(order)).toEqual({
      status: 'awaiting_deposit',
      final: false,
      recipient: '<Monero address>',
      deposit: 'bc1qexampledepositaddress0000000000000000000',
      amount: '0.01',
      payouts: [],
      to: '1.29',
      received: null,
    });
    expect(summary(read)).toMatchObject({ status: 'completed', final: true, recipient: '<Monero address>' });
    expect([quote.to?.formatted, quote.minimumUsd, quote.belowMinimum]).toEqual(['1.29', '25', false]);
  });
});

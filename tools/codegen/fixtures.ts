// Writes packages/sdk/test/v2-orders.json: every order shape the OpenAPI spec allows (each product, each customer
// state, both bridge directions, the older statuses, refund recoveries, rewards, short deposits), values a newer API
// may send, and malformed values, each with the model the SDK produces. Both SDKs' tests read this file: the
// TypeScript adapter defines `expected`, the Python adapter must produce the same, and both test suites check the
// model's rules on top. A case of an earlier release keeps its wire input byte for byte: add cases, never edit one.
// Usage: pnpm fixtures (from the repository root), then review the diff.

import { writeFileSync } from 'node:fs';
import { toCreatedBridge, toCreatedCoinflip, toCreatedSwap, toOrder, toSummary } from '../../packages/sdk/src/adapt.ts';
import type {
  BridgeOrder as WireBridgeOrder,
  CoinflipOrder as WireCoinflipOrder,
  CreatedBridgeOrder as WireCreatedBridgeOrder,
  CreatedCoinflipOrder as WireCreatedCoinflipOrder,
  CreatedSwapOrder as WireCreatedSwapOrder,
  CustomerOrderState as WireCustomerState,
  OrderSummary as WireOrderSummary,
  OrderStatus as WireStatus,
  SwapOrder as WireSwapOrder,
} from '../../packages/sdk/src/generated/schemas.ts';
import type { CreatedOrder, OrderType } from '../../packages/sdk/src/model.ts';

type WireOrder = WireSwapOrder | WireBridgeOrder | WireCoinflipOrder;
type WireBridgeDeposit = Extract<WireBridgeOrder, { direction: 'deposit' }>;
type WireBridgeWithdrawal = Extract<WireBridgeOrder, { direction: 'withdraw' }>;

/** A value a newer API may send that the current OpenAPI spec does not allow: untyped JSON, as it would arrive. */
function fromNewerApi<Value>(json: string): Value {
  return JSON.parse(json);
}

const NOW = '2026-11-27T12:00:00.000Z';
const LATER = '2026-11-27T13:00:00.000Z';
const MONERO = '<Monero address>';

const STATES: readonly [name: string, status: WireStatus, state: WireCustomerState][] = [
  ['awaiting', 'awaiting_deposit', { kind: 'awaiting_deposit' }],
  ['awaiting-below-expected', 'awaiting_deposit', { kind: 'awaiting_deposit', notice: { kind: 'below_expected' } }],
  [
    'awaiting-below-minimum',
    'awaiting_deposit',
    { kind: 'awaiting_deposit', notice: { kind: 'below_minimum', minimumDepositAmount: '500000' } },
  ],
  ['processing-confirming', 'processing', { kind: 'processing', stage: 'confirming' }],
  ['processing-trading-checking', 'processing', { kind: 'processing', stage: 'trading', notice: { kind: 'checking' } }],
  ['action-coinflip', 'processing', { kind: 'action_required', action: 'coinflip' }],
  ['action-refund-address', 'processing', { kind: 'action_required', action: 'refund_address' }],
  ['action-payout-address', 'processing', { kind: 'action_required', action: 'payout_address' }],
  ['paused-preparing-refund', 'processing', { kind: 'paused', reason: 'preparing_refund' }],
  ['paused-below-minimum', 'processing', { kind: 'paused', reason: 'below_minimum', minimumDepositAmount: '500000' }],
  ['completed', 'completed', { kind: 'completed' }],
  ['refunded', 'refunded', { kind: 'refunded' }],
  ['expired', 'expired', { kind: 'expired' }],
  ['failed', 'failed', { kind: 'failed' }],
  ['needs-review', 'needs_review', { kind: 'processing', stage: 'processing' }],
  ['action-unknown', 'processing', fromNewerApi('{"kind":"action_required","action":"sign_message"}')],
];

// Statuses an older order can still carry while it waits for its deposit.
const LEGACY_AWAITING: readonly WireStatus[] = ['awaiting_hxmr', 'awaiting_xmr1', 'awaiting_trx1', 'awaiting_zec1'];

const COMMON = { createdAt: NOW, updatedAt: LATER, errorMessage: null, coinflipLost: false, hasReview: false };

function swap(
  name: string,
  status: WireStatus,
  customerState: WireCustomerState,
  extra: Partial<WireSwapOrder> = {},
): WireSwapOrder {
  return {
    orderId: `SW${name.toUpperCase().replaceAll('-', '').slice(0, 8)}`,
    product: 'swap',
    status,
    chainId: 0,
    toAddress: MONERO,
    depositAddress: 'bc1qexampledepositaddress0000000000000000000',
    fromChainId: 20000000000001,
    depositChainId: 20000000000001,
    fromToken: 'bitcoin',
    depositToken: 'bitcoin',
    fromTokenSymbol: 'BTC',
    depositTokenSymbol: 'BTC',
    fromTokenDecimals: 8,
    depositTokenDecimals: 8,
    fromAmount: '1000000',
    depositAmount: '1000000',
    toChainId: 0,
    toToken: 'XMR',
    toTokenSymbol: 'XMR',
    toTokenDecimals: 12,
    expectedOutput: '1290000000000',
    expiresAt: LATER,
    amountUsd: 600.5,
    customerState,
    ...COMMON,
    ...extra,
  };
}

const HYPERLIQUID_ADDRESS = '0x8a1c00000000000000000000000000000000b1d9';
const BITCOIN_REFUND = 'bc1qexamplerefund000000000000000000000000000';
const ARBITRUM_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const EVM_REFUND = '0x7e5f00000000000000000000000000000000a11c';

type WireRefundRecovery = NonNullable<WireSwapOrder['refundRecovery']>;
type WireRewards = NonNullable<WireSwapOrder['rewards']>;

/** A refund recovery of the source deposit: Bitcoin, the chain's native coin (no token). */
const RECOVERY: WireRefundRecovery = {
  kind: 'source',
  phase: 'address_required',
  chainId: 20000000000001,
  asset: { type: 'native', token: null, symbol: 'BTC', decimals: 8 },
  amountAtomic: '1000000',
  requestedAt: null,
  suggestedAddress: BITCOIN_REFUND,
};

const REWARDS: WireRewards = {
  status: 'earned',
  wagyuEarned: 600.5,
  wagyuBonusEarned: 60.05,
  wagyuCompensation: 25,
  wagyuTotalEarned: 685.55,
  policyKey: 'example-policy',
};

function bridgeDeposit(
  status: WireStatus,
  customerState: WireCustomerState,
  extra: Partial<WireBridgeDeposit> = {},
): WireBridgeDeposit {
  return {
    orderId: 'dep_EXAMPLE1',
    product: 'bridge',
    status,
    asset: 'xmr',
    direction: 'deposit',
    chainId: 1337,
    toAddress: HYPERLIQUID_ADDRESS,
    destination: HYPERLIQUID_ADDRESS,
    expiresAt: LATER,
    customerState,
    ...COMMON,
    depositAddress: '8BxExampleMoneroSubaddress',
    ...extra,
  };
}

function bridgeWithdrawal(
  status: WireStatus,
  customerState: WireCustomerState,
  extra: Partial<WireBridgeWithdrawal> = {},
): WireBridgeWithdrawal {
  return {
    orderId: 'wd_EXAMPLE1',
    product: 'bridge',
    status,
    asset: 'xmr',
    direction: 'withdraw',
    chainId: 0,
    toAddress: MONERO,
    destination: MONERO,
    expiresAt: LATER,
    customerState,
    ...COMMON,
    xmr1DepositAddress: '0x5f0000000000000000000000000000000000c0de',
    ...extra,
  };
}

function coinflip(
  status: WireStatus,
  customerState: WireCustomerState,
  extra: Partial<WireCoinflipOrder> = {},
): WireCoinflipOrder {
  return {
    orderId: 'cf_EXAMPLE1',
    product: 'coinflip',
    status,
    asset: 'xmr',
    chainId: 0,
    toAddress: MONERO,
    depositAddress: '8BxExampleMoneroSubaddress',
    customerState,
    maxPayoutUsd: 250,
    ...COMMON,
    ...extra,
  };
}

// An order split between three Monero addresses, from Arbitrum USDC (splits pay out XMR, from any source but XMR).
const PAYEE_A = '<Monero address A>';
const PAYEE_B = '<Monero address B>';
const PAYEE_C = '<Monero subaddress C>';
const SPLIT_TX_A = 'a1'.repeat(32);
const SPLIT_TX_B = 'b2'.repeat(32);
const SPLIT_TX_ALL = 'c3'.repeat(32);
const SPLIT_FROM_USDC: Partial<WireSwapOrder> = {
  depositAddress: '0x5e1f0000000000000000000000000000000d3b0a',
  fromChainId: 42161,
  depositChainId: 42161,
  fromToken: ARBITRUM_USDC,
  depositToken: ARBITRUM_USDC,
  fromTokenSymbol: 'USDC',
  depositTokenSymbol: 'USDC',
  fromTokenDecimals: 6,
  depositTokenDecimals: 6,
  fromAmount: '600000000',
  depositAmount: '600000000',
};

/** A split order as its payer reads it (the owner session): every payee, each with its share. */
function split(name: string, status: WireStatus, state: WireCustomerState, extra: Partial<WireSwapOrder> = {}) {
  return swap(name, status, state, {
    ...SPLIT_FROM_USDC,
    toAddress: PAYEE_A,
    payees: [
      { address: PAYEE_A, shareBps: 5000, deliveredAtomic: null },
      { address: PAYEE_B, shareBps: 3000, deliveredAtomic: null },
      { address: PAYEE_C, shareBps: 2000, deliveredAtomic: null },
    ],
    ...extra,
  });
}

/**
 * The same order as payee B reads it (`?verify=<its address>`): its own payment only. No deposit address, no amount
 * asked or sent, no share, no update time, none of the payer's own fields.
 */
const PAYEE_READ: WireSwapOrder = (() => {
  const {
    depositAddress: _depositAddress,
    fromAmount: _fromAmount,
    depositAmount: _depositAmount,
    amountUsd: _amountUsd,
    ...rest
  } = split('payee-read', 'processing', { kind: 'processing', stage: 'sending' });
  return {
    ...rest,
    toAddress: PAYEE_B,
    payees: [{ address: PAYEE_B, deliveredAtomic: '387000000000', txHash: SPLIT_TX_B }],
    expectedOutput: '387000000000',
    actualOutput: '387000000000',
    receivingTxHash: SPLIT_TX_B,
    updatedAt: null,
    delivery: { windowSeconds: 1800, sendBy: null },
  };
})();

const orders: [string, WireOrder][] = [
  ...STATES.map(([name, status, state]): [string, WireOrder] => [`swap-${name}`, swap(name, status, state)]),
  ...STATES.map(([name, status, state]): [string, WireOrder] => [
    `bridge-deposit-${name}`,
    bridgeDeposit(status, state),
  ]),
  ...STATES.map(([name, status, state]): [string, WireOrder] => [
    `bridge-withdraw-${name}`,
    bridgeWithdrawal(status, state),
  ]),
  ...LEGACY_AWAITING.map((status): [string, WireOrder] => [
    `bridge-withdraw-${status.replace('_', '-')}`,
    bridgeWithdrawal(status, { kind: 'awaiting_deposit' }),
  ]),
  [
    'bridge-withdraw-no-address-yet',
    bridgeWithdrawal('processing', { kind: 'processing', stage: 'processing' }, { xmr1DepositAddress: null }),
  ],
  [
    'bridge-withdraw-empty-address',
    bridgeWithdrawal('processing', { kind: 'processing', stage: 'processing' }, { xmr1DepositAddress: '' }),
  ],
  [
    'bridge-withdraw-settled',
    bridgeWithdrawal(
      'completed',
      { kind: 'completed' },
      {
        txIn: '0xaaaa000000000000000000000000000000000000000000000000000000000001',
        txOut: 'f00d000000000000000000000000000000000000000000000000000000000002',
        bridgeSettlement: {
          direction: 'withdraw',
          input: { asset: 'HXMR', amountAtomic: '1250000000000', decimals: 12 },
          output: { asset: 'XMR', amountAtomic: '1225000000000', decimals: 12 },
          fee: { asset: 'XMR', amountAtomic: '25000000000', decimals: 12, percent: 2, amountUsd: 5.12 },
        },
        receivedXmr: 1.225,
        amount: 1.25,
        completedAt: LATER,
      },
    ),
  ],
  [
    'bridge-deposit-amount-only',
    bridgeDeposit(
      'completed',
      { kind: 'completed' },
      { amount: 1.25, txIn: 'beef000000000000000000000000000000000000000000000000000000000003' },
    ),
  ],
  [
    // A bridge asset this SDK version does not know: no amount is formatted with guessed decimals.
    'bridge-deposit-unknown-asset',
    bridgeDeposit(
      'completed',
      { kind: 'completed' },
      {
        ...fromNewerApi<Partial<WireBridgeDeposit>>('{"asset":"btc"}'),
        amount: 0.5,
        txIn: 'beef000000000000000000000000000000000000000000000000000000000007',
        txOut: '0xbeef000000000000000000000000000000000000000000000000000000000008',
        bridgeSettlement: {
          direction: 'deposit',
          input: { asset: 'BTC', amountAtomic: '50000000', decimals: 8 },
          output: { asset: 'HBTC', amountAtomic: '49000000', decimals: 8 },
          fee: { asset: 'BTC', amountAtomic: '1000000', decimals: 8, percent: 2, amountUsd: 600 },
        },
      },
    ),
  ],
  [
    'swap-completed-full',
    swap(
      'full',
      'completed',
      { kind: 'completed' },
      {
        depositTxHash: 'aa00000000000000000000000000000000000000000000000000000000000004',
        receivingTxHash: 'bb00000000000000000000000000000000000000000000000000000000000005',
        actualOutput: '1288000000000',
        integratorFeeUsd: 3,
        refundAddress: 'bc1qexamplerefund000000000000000000000000000',
        confirmations: 2,
        requiredConfirmations: 2,
        depositObserved: true,
        hlFills: [
          {
            tradeId: '1',
            txHash: '0xfill1',
            time: 1764244800000,
            side: 'Buy',
            price: 465.12,
            size: 1.2,
            value: 558.144,
            fee: 0.0001,
            feeToken: 'USDC',
          },
          { time: 1764244801000, side: 'Sell', price: 1e-7, size: 3, value: 3e-7, fee: 0, feeToken: 'USDC' },
        ],
        hlFillsStatus: 'complete',
        hlFillsNextCursor: '1764244800000',
        twap: {
          enabled: true,
          status: 'completed',
          side: 'buy',
          filledPercent: 100,
          chunksCompleted: 4,
          chunksTotal: 4,
          startedAt: NOW,
          completedAt: LATER,
        },
        routing: {
          topology: 'single',
          branchCount: 1,
          phase: 'settled',
          status: 'done',
          branches: { total: 1, completed: 1, pending: 0, attention: 0 },
          routes: [
            {
              provider: 'example',
              tool: 'bridge',
              txHash: '0xroute',
              fromChainId: 20000000000001,
              toChainId: 42161,
              attempt: 1,
              status: 'done',
              statusMessage: null,
              trackerUrl: 'https://example.com/tx/0xroute',
            },
          ],
        },
      },
    ),
  ],
  [
    'swap-completed-other-token',
    swap(
      'other',
      'completed',
      { kind: 'completed' },
      {
        actualOutput: '598000000',
        deliveredToken: {
          chainId: 42161,
          token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
          symbol: 'USDC',
          decimals: 6,
        },
      },
    ),
  ],
  // Fills are listed but none happened yet: an execution with no fills, in both SDKs.
  [
    'swap-processing-no-fills-yet',
    swap('nofills', 'processing', { kind: 'processing', stage: 'trading' }, { hlFills: [] }),
  ],
  [
    'swap-refunded-with-refund-tx',
    swap(
      'refundtx',
      'refunded',
      { kind: 'refunded' },
      {
        refund: {
          txHash: 'cc00000000000000000000000000000000000000000000000000000000000006',
          chainId: 20000000000001,
          toAddress: 'bc1qexamplerefund000000000000000000000000000',
        },
      },
    ),
  ],
  ...STATES.filter(([name]) => ['awaiting', 'processing-confirming', 'completed', 'expired'].includes(name)).map(
    ([name, status, state]): [string, WireOrder] => [`coinflip-${name}`, coinflip(status, state)],
  ),
  [
    'swap-failed-with-message',
    swap(
      'message',
      'failed',
      { kind: 'failed' },
      { orderId: 'SWMESSAGE', errorMessage: 'The route is no longer available.' },
    ),
  ],
  // Refund recoveries, each phase.
  [
    'swap-refund-address-required',
    swap(
      'refundrequired',
      'processing',
      { kind: 'action_required', action: 'refund_address' },
      {
        orderId: 'SWREFUND1',
        refundRecovery: RECOVERY,
      },
    ),
  ],
  [
    'swap-refund-requested-token',
    swap(
      'refundrequested',
      'processing',
      { kind: 'processing', stage: 'refunding' },
      {
        orderId: 'SWREFUND2',
        refundRecovery: {
          kind: 'wrong_chain',
          phase: 'requested',
          chainId: 42161,
          asset: { type: 'erc20', token: ARBITRUM_USDC, symbol: 'USDC', decimals: 6 },
          amountAtomic: '598000000',
          requestedAt: NOW,
          destination: { address: EVM_REFUND, source: 'customer' },
        },
      },
    ),
  ],
  [
    'swap-refund-in-progress-unknown-decimals',
    swap(
      'refundprogress',
      'processing',
      { kind: 'processing', stage: 'refunding' },
      {
        orderId: 'SWREFUND3',
        refundRecovery: {
          kind: 'source',
          phase: 'in_progress',
          chainId: 1,
          asset: { type: 'erc20', token: '0x1111000000000000000000000000000000000001', symbol: 'EXT', decimals: null },
          amountAtomic: '5000',
          requestedAt: NOW,
          destination: { address: EVM_REFUND, source: 'sender' },
        },
      },
    ),
  ],
  [
    // The chain's native coin on a chain this SDK version does not know: its token id is unknown, so no amount.
    'swap-refund-native-unknown-chain',
    swap(
      'refundunknownchain',
      'processing',
      { kind: 'action_required', action: 'refund_address' },
      {
        orderId: 'SWREFUND4',
        refundRecovery: {
          ...RECOVERY,
          chainId: 424242,
          asset: { type: 'native', token: null, symbol: 'NEW', decimals: 18 },
          suggestedAddress: '',
        },
      },
    ),
  ],
  [
    'swap-refund-unknown-phase',
    swap(
      'refundunknownphase',
      'processing',
      { kind: 'processing', stage: 'refunding' },
      {
        orderId: 'SWREFUND5',
        ...fromNewerApi<Partial<WireSwapOrder>>(
          JSON.stringify({ refundRecovery: { ...RECOVERY, phase: 'awaiting_signature' } }),
        ),
      },
    ),
  ],
  [
    'swap-refund-unknown-kind',
    swap(
      'refundunknownkind',
      'processing',
      { kind: 'processing', stage: 'refunding' },
      {
        orderId: 'SWREFUND6',
        ...fromNewerApi<Partial<WireSwapOrder>>(JSON.stringify({ refundRecovery: { ...RECOVERY, kind: 'partial' } })),
      },
    ),
  ],
  [
    // A destination source a newer API adds: the recovery stays, its destination is not described.
    'swap-refund-unknown-destination-source',
    swap(
      'refunddestsource',
      'processing',
      { kind: 'processing', stage: 'refunding' },
      {
        orderId: 'SWREFUND7',
        ...fromNewerApi<Partial<WireSwapOrder>>(
          JSON.stringify({
            refundRecovery: {
              ...RECOVERY,
              phase: 'requested',
              requestedAt: NOW,
              destination: { address: BITCOIN_REFUND, source: 'support' },
            },
          }),
        ),
      },
    ),
  ],
  [
    // A token asset without its token: only a native asset falls back to the chain's native coin.
    'swap-refund-token-without-address',
    swap(
      'refundnotoken',
      'processing',
      { kind: 'action_required', action: 'refund_address' },
      {
        orderId: 'SWREFUND8',
        refundRecovery: {
          ...RECOVERY,
          chainId: 1,
          asset: { type: 'erc20', token: null, symbol: 'USDT', decimals: 6 },
          amountAtomic: '5000000',
        },
      },
    ),
  ],
  [
    // The API's message on an order that did not fail is not stated: it may be stale.
    'swap-processing-with-message',
    swap(
      'processingmessage',
      'processing',
      { kind: 'processing', stage: 'trading' },
      { orderId: 'SWMESSAGE2', errorMessage: 'Retrying the route.' },
    ),
  ],
  [
    'swap-failed-empty-message',
    swap('emptymessage', 'failed', { kind: 'failed' }, { orderId: 'SWMESSAGE3', errorMessage: '' }),
  ],
  [
    'coinflip-refund-table-deposit',
    coinflip(
      'processing',
      { kind: 'action_required', action: 'refund_address' },
      {
        refundRecovery: {
          kind: 'table_deposit',
          phase: 'address_required',
          chainId: 0,
          asset: { type: 'native', token: null, symbol: 'XMR', decimals: 12 },
          amountAtomic: '250000000000',
          requestedAt: null,
          suggestedAddress: MONERO,
        },
      },
    ),
  ],
  // Rewards.
  [
    'swap-completed-rewards',
    swap('rewards', 'completed', { kind: 'completed' }, { orderId: 'SWREWARDS', rewards: REWARDS }),
  ],
  [
    'bridge-deposit-rewards-pending',
    bridgeDeposit(
      'processing',
      { kind: 'processing', stage: 'confirming' },
      {
        rewards: {
          status: 'pending',
          wagyuEarned: 0,
          wagyuBonusEarned: 0,
          wagyuTotalEarned: 0,
          policyKey: null,
        },
      },
    ),
  ],
  [
    'swap-rewards-unknown-status',
    swap(
      'rewardsunknown',
      'completed',
      { kind: 'completed' },
      {
        orderId: 'SWREWARDS2',
        ...fromNewerApi<Partial<WireSwapOrder>>(JSON.stringify({ rewards: { ...REWARDS, status: 'vesting' } })),
      },
    ),
  ],
  // A short deposit: less than quoted arrived; the order can continue with what it buys.
  [
    'swap-short-deposit',
    swap(
      'short',
      'awaiting_deposit',
      { kind: 'awaiting_deposit', notice: { kind: 'below_expected' } },
      {
        orderId: 'SWSHORT',
        depositObserved: true,
        observedDepositAmount: '600000',
        observedDepositTxHash: 'dd00000000000000000000000000000000000000000000000000000000000009',
        fundedExpectedOutput: '774000000000',
      },
    ),
  ],
  [
    'swap-funded-as-quoted',
    swap(
      'asquoted',
      'processing',
      { kind: 'processing', stage: 'trading' },
      {
        orderId: 'SWASQUOTED',
        depositObserved: true,
        observedDepositAmount: '1000000',
        fundedExpectedOutput: '1290000000000',
      },
    ),
  ],
  // A split order, delayed: each payee is paid in its own transaction at its own time. A paid, B paid, C waiting.
  [
    'swap-split-delayed-owner',
    split(
      'split-delayed',
      'processing',
      { kind: 'processing', stage: 'sending' },
      {
        payees: [
          { address: PAYEE_A, shareBps: 5000, deliveredAtomic: '645000000000', txHash: SPLIT_TX_A },
          { address: PAYEE_B, shareBps: 3000, deliveredAtomic: '387000000000', txHash: SPLIT_TX_B },
          { address: PAYEE_C, shareBps: 2000, deliveredAtomic: null, txHash: null },
        ],
        receivingTxHash: SPLIT_TX_A,
        delivery: { windowSeconds: 1800, sendBy: LATER },
      },
    ),
  ],
  // A split order paid at once: one transaction paid every payee.
  [
    'swap-split-completed-owner',
    split(
      'split-completed',
      'completed',
      { kind: 'completed' },
      {
        payees: [
          { address: PAYEE_A, shareBps: 5000, deliveredAtomic: '645000000000', txHash: SPLIT_TX_ALL },
          { address: PAYEE_B, shareBps: 3000, deliveredAtomic: '387000000000', txHash: SPLIT_TX_ALL },
          { address: PAYEE_C, shareBps: 2000, deliveredAtomic: '258000000000', txHash: SPLIT_TX_ALL },
        ],
        receivingTxHash: SPLIT_TX_ALL,
        actualOutput: '1290000000000',
      },
    ),
  ],
  // Payee C cannot be paid: the payer is asked for a new address for that position.
  [
    'swap-split-action-payout-address',
    split('split-payout-address', 'processing', {
      kind: 'action_required',
      action: 'payout_address',
      payeePosition: 2,
    }),
  ],
  ['swap-split-payee-read', PAYEE_READ],
  // An order paying one address, delayed: waiting for its time, then paid.
  [
    'swap-delivery-waiting',
    swap(
      'delivery-waiting',
      'processing',
      { kind: 'processing', stage: 'sending' },
      {
        delivery: { windowSeconds: 3600, sendBy: LATER },
      },
    ),
  ],
  [
    'swap-delivery-completed',
    swap(
      'delivery-completed',
      'completed',
      { kind: 'completed' },
      {
        delivery: { windowSeconds: 900, sendBy: null },
        actualOutput: '1290000000000',
        receivingTxHash: SPLIT_TX_ALL,
      },
    ),
  ],
  // The 1800 window of a route offering [900, 1800]: paid between 900 and 1800 seconds after the swap has run.
  [
    'swap-delivery-start',
    swap(
      'delivery-start',
      'processing',
      { kind: 'processing', stage: 'sending' },
      {
        delivery: { windowSeconds: 1800, startSeconds: 900, sendBy: LATER },
      },
    ),
  ],
  // The shortest window starts at 0.
  [
    'swap-delivery-start-zero',
    swap(
      'delivery-start-zero',
      'processing',
      { kind: 'processing', stage: 'sending' },
      {
        delivery: { windowSeconds: 900, startSeconds: 0, sendBy: LATER },
      },
    ),
  ],
  // Read with the owner session: an order created with autoDelete, and one created without it.
  ['swap-auto-delete', swap('auto-delete', 'completed', { kind: 'completed' }, { autoDelete: true })],
  [
    'swap-auto-delete-off',
    swap('auto-delete-off', 'awaiting_deposit', { kind: 'awaiting_deposit' }, { autoDelete: false }),
  ],
  // No expected output stated yet: `swap.to` is null, and `swap.toAsset` still names the asset paid out.
  [
    'swap-no-expected-output',
    (() => {
      const { expectedOutput: _stated, ...unstated } = swap(
        'no-expected',
        'awaiting_deposit',
        { kind: 'awaiting_deposit' },
        {
          fromChainId: 0,
          depositChainId: 0,
          fromToken: 'XMR',
          depositToken: 'XMR',
          fromTokenSymbol: 'XMR',
          depositTokenSymbol: 'XMR',
          fromTokenDecimals: 12,
          depositTokenDecimals: 12,
          fromAmount: '1000000000000',
          depositAmount: '1000000000000',
          depositAddress: '8BxExampleMoneroSubaddress',
          toChainId: 42161,
          toToken: ARBITRUM_USDC,
          toTokenSymbol: 'USDC',
          toTokenDecimals: 6,
          toAddress: EVM_REFUND,
        },
      );
      return unstated;
    })(),
  ],
];

// Values that break the OpenAPI spec. A malformed field reads as null (a malformed notice as `unknown`), never as a
// failed read, and both SDKs read it the same way. Python checks these without validating them against the spec.
const BASE = swap('malformed', 'processing', { kind: 'action_required', action: 'refund_address' });
const malformedRecovery = (name: string, recovery: unknown): [string, WireOrder] => [
  `malformed-${name}`,
  fromNewerApi<WireOrder>(JSON.stringify({ ...BASE, orderId: `SWBAD-${name}`, refundRecovery: recovery })),
];
const malformedOrder = (name: string, extra: Record<string, unknown>): [string, WireOrder] => [
  `malformed-${name}`,
  fromNewerApi<WireOrder>(JSON.stringify({ ...BASE, orderId: `SWBAD-${name}`, ...extra })),
];
const malformedRewards = (name: string, earned: unknown): [string, WireOrder] => [
  `malformed-${name}`,
  fromNewerApi<WireOrder>(JSON.stringify({ ...BASE, orderId: `SWBAD-${name}`, rewards: earned })),
];
const malformed: [string, WireOrder][] = [
  // A payee's share, amount or hash that cannot be read is null on its own; the payee stays at its position.
  [
    'malformed-payee-fields',
    fromNewerApi<WireOrder>(
      JSON.stringify(
        split(
          'malformed-payees',
          'processing',
          { kind: 'processing', stage: 'sending' },
          {
            payees: fromNewerApi(
              JSON.stringify([
                { address: PAYEE_A, shareBps: 0, deliveredAtomic: '1.5', txHash: 7 },
                { address: PAYEE_B, shareBps: 'half', deliveredAtomic: null },
              ]),
            ),
          },
        ),
      ),
    ),
  ],
  // A delivery window or a payee position that is not a positive integer reads as not stated.
  [
    'malformed-delivery-and-position',
    fromNewerApi<WireOrder>(
      JSON.stringify(
        split(
          'malformed-delivery',
          'processing',
          fromNewerApi('{"kind":"action_required","action":"payout_address","payeePosition":-1}'),
          {
            delivery: fromNewerApi('{"windowSeconds":0,"sendBy":null}'),
          },
        ),
      ),
    ),
  ],
  // A window start that is not an integer from 0 to below the window's end reads as not stated; the window stays.
  malformedOrder('delivery-start-negative', { delivery: { windowSeconds: 1800, startSeconds: -900, sendBy: null } }),
  malformedOrder('delivery-start-text', { delivery: { windowSeconds: 1800, startSeconds: '900', sendBy: null } }),
  malformedOrder('delivery-start-at-end', { delivery: { windowSeconds: 1800, startSeconds: 1800, sendBy: null } }),
  malformedOrder('delivery-start-fraction', { delivery: { windowSeconds: 1800, startSeconds: 900.5, sendBy: null } }),
  // autoDelete that is not a boolean reads as not stated.
  malformedOrder('auto-delete-text', { autoDelete: 'true' }),
  malformedOrder('auto-delete-number', { autoDelete: 1 }),
  malformedRecovery('recovery-amount-empty', { ...RECOVERY, amountAtomic: '' }),
  malformedRecovery('recovery-amount-decimal', { ...RECOVERY, amountAtomic: '0.5' }),
  malformedRecovery('recovery-amount-number', { ...RECOVERY, amountAtomic: 1000000 }),
  malformedRecovery('recovery-no-asset', { ...RECOVERY, asset: undefined }),
  malformedRecovery('recovery-asset-not-object', { ...RECOVERY, asset: 'BTC' }),
  malformedRecovery('recovery-asset-decimals-text', { ...RECOVERY, asset: { ...RECOVERY.asset, decimals: '8' } }),
  malformedRecovery('recovery-destination-no-address', {
    ...RECOVERY,
    phase: 'requested',
    destination: { source: 'customer' },
  }),
  malformedRecovery('recovery-destination-no-source', {
    ...RECOVERY,
    phase: 'requested',
    destination: { address: BITCOIN_REFUND },
  }),
  malformedRecovery('recovery-no-requested-at', { ...RECOVERY, requestedAt: undefined, suggestedAddress: undefined }),
  malformedRecovery('recovery-not-object', 'source'),
  malformedRewards('rewards-count-text', { ...REWARDS, wagyuEarned: '600.5' }),
  malformedRewards('rewards-count-null', { ...REWARDS, wagyuTotalEarned: null }),
  malformedRewards('rewards-compensation-null', { ...REWARDS, wagyuCompensation: null }),
  malformedRewards('rewards-count-bool', { ...REWARDS, wagyuBonusEarned: true }),
  [
    'malformed-short-deposit-amounts',
    fromNewerApi<WireOrder>(
      JSON.stringify({
        ...swap('badshort', 'awaiting_deposit', { kind: 'awaiting_deposit', notice: { kind: 'below_expected' } }),
        orderId: 'SWBADSHORT',
        observedDepositAmount: '0.006',
        fundedExpectedOutput: '',
      }),
    ),
  ],
  [
    'malformed-failure-reason-not-text',
    fromNewerApi<WireOrder>(
      JSON.stringify({ ...swap('badmessage', 'failed', { kind: 'failed' }), orderId: 'SWBADMSG', errorMessage: 42 }),
    ),
  ],
  // Decimals outside 0–255 describe no amount: the recovery stays, without its amount.
  malformedRecovery('recovery-asset-decimals-too-large', { ...RECOVERY, asset: { ...RECOVERY.asset, decimals: 256 } }),
  malformedRecovery('recovery-asset-decimals-negative', { ...RECOVERY, asset: { ...RECOVERY.asset, decimals: -1 } }),
  malformedRecovery('recovery-asset-decimals-fraction', { ...RECOVERY, asset: { ...RECOVERY.asset, decimals: 8.5 } }),
  malformedOrder('notice-minimum-null', {
    customerState: { kind: 'awaiting_deposit', notice: { kind: 'below_minimum', minimumDepositAmount: null } },
  }),
  malformedOrder('paused-minimum-null', {
    customerState: { kind: 'paused', reason: 'below_minimum', minimumDepositAmount: null },
  }),
  malformedOrder('notice-empty', { customerState: { kind: 'awaiting_deposit', notice: {} } }),
  malformedOrder('notice-text', { customerState: { kind: 'awaiting_deposit', notice: 'below_expected' } }),
  malformedOrder('processing-notice-empty', { customerState: { kind: 'processing', stage: 'trading', notice: {} } }),
  malformedOrder('paused-no-reason', { customerState: { kind: 'paused' } }),
  malformedOrder('confirmations-null', { depositObserved: true, confirmations: null, requiredConfirmations: 2 }),
  malformedOrder('confirmations-fraction', { depositObserved: true, confirmations: 1.5, requiredConfirmations: 2 }),
  malformedOrder('delivered-token-partial', {
    customerState: { kind: 'completed' },
    status: 'completed',
    actualOutput: '598000000',
    deliveredToken: { chainId: 42161, symbol: 'USDC' },
  }),
  malformedOrder('address-form-without-kind', {
    depositAddressForms: [
      { address: 'bc1qexampledepositaddress0000000000000000000' },
      { kind: 'transparent', address: 'bc1qexampledepositaddress0000000000000000000' },
      { kind: 'shielded' },
      'bc1q',
    ],
  }),
  malformedOrder('deposit-observed-not-boolean', { depositObserved: 'yes' }),
  // An empty output token names no asset: `swap.toAsset` is null, never a guess.
  malformedOrder('to-token-empty', { toToken: '', expectedOutput: undefined }),
  // Fields the spec requires, left out: every field the model types `X | null` reads as null, never undefined.
  [
    'malformed-swap-missing-fields',
    fromNewerApi<WireOrder>(
      JSON.stringify({
        ...swap('missing', 'awaiting_deposit', { kind: 'awaiting_deposit' }),
        orderId: 'SWBADMISSING',
        toChainId: undefined,
        createdAt: undefined,
        updatedAt: undefined,
        expiresAt: undefined,
        toAddress: undefined,
      }),
    ),
  ],
  [
    'malformed-bridge-missing-fields',
    fromNewerApi<WireOrder>(
      JSON.stringify({
        ...bridgeDeposit('completed', { kind: 'completed' }),
        createdAt: undefined,
        updatedAt: undefined,
        toAddress: '',
        destination: undefined,
        txIn: '',
        depositTxHash: 'beef000000000000000000000000000000000000000000000000000000000003',
      }),
    ),
  ],
  [
    'malformed-coinflip-empty-address',
    fromNewerApi<WireOrder>(
      JSON.stringify({ ...coinflip('completed', { kind: 'completed' }), toAddress: '', destination: MONERO }),
    ),
  ],
];

// Values a newer API may send that this SDK version does not know: a customer state, a notice kind, a pause reason, or a
// descriptive value (a route leg's status, a fill's side…). Each reads as documented in the model, never as a guess and
// never as a failed read.
const newerOrder = (name: string, base: WireOrder, extra: Record<string, unknown>): [string, WireOrder] => [
  name,
  fromNewerApi<WireOrder>(JSON.stringify({ ...base, ...extra })),
];
const newer: [string, WireOrder][] = [
  // The wire status says completed; the customer state, which is authoritative, is one this version does not know.
  newerOrder('swap-state-unknown', swap('stateunknown', 'completed', { kind: 'completed' }), {
    orderId: 'SWSTATEUNKNOWN',
    customerState: { kind: 'on_hold', since: NOW },
  }),
  newerOrder('bridge-withdraw-state-unknown', bridgeWithdrawal('expired', { kind: 'expired' }), {
    customerState: { kind: 'under_review' },
  }),
  newerOrder('swap-awaiting-notice-unknown', swap('noticeunknown', 'awaiting_deposit', { kind: 'awaiting_deposit' }), {
    orderId: 'SWNOTICEUNKNOWN',
    customerState: { kind: 'awaiting_deposit', notice: { kind: 'above_maximum', maximumDepositAmount: '9000000' } },
  }),
  newerOrder(
    'swap-processing-notice-unknown',
    swap('procnotice', 'processing', { kind: 'processing', stage: 'trading' }),
    {
      orderId: 'SWPROCNOTICE',
      customerState: { kind: 'processing', stage: 'trading', notice: { kind: 'delayed' } },
    },
  ),
  newerOrder(
    'swap-paused-reason-unknown',
    swap('pausedreason', 'processing', { kind: 'paused', reason: 'preparing_refund' }),
    {
      orderId: 'SWPAUSEDREASON',
      customerState: { kind: 'paused', reason: 'compliance_check' },
    },
  ),
  newerOrder(
    'swap-processing-stage-unknown',
    swap('stageunknown', 'processing', { kind: 'processing', stage: 'trading' }),
    {
      orderId: 'SWSTAGEUNKNOWN',
      customerState: { kind: 'processing', stage: 'settling' },
    },
  ),
  newerOrder('swap-descriptive-values-unknown', swap('enums', 'processing', { kind: 'processing', stage: 'trading' }), {
    orderId: 'SWENUMS',
    hlFills: [
      { time: 1764244800000, side: 'B', price: 1, size: 1, value: 1, fee: 0, feeToken: 'USDC' },
      { time: 1764244801000, side: 'buy', price: 1, size: 1, value: 1, fee: 0, feeToken: 'USDC' },
      { time: 1764244802000, side: 'Sell', price: 1, size: 1, value: 1, fee: 0, feeToken: 'USDC' },
    ],
    hlFillsStatus: 'archived',
    twap: {
      enabled: true,
      status: 'paused',
      side: 'hold',
      filledPercent: 50,
      chunksCompleted: 2,
      chunksTotal: 4,
      startedAt: NOW,
    },
    routing: {
      topology: 'single',
      branchCount: 1,
      phase: 'routing',
      status: 'pending',
      branches: { total: 1, completed: 0, pending: 1, attention: 0 },
      routes: [
        {
          provider: 'example',
          tool: 'bridge',
          txHash: null,
          fromChainId: 20000000000001,
          toChainId: 42161,
          attempt: 1,
          status: 'stuck',
          statusMessage: null,
          trackerUrl: null,
        },
      ],
    },
  }),
];

/** A created order case, with the model `read` makes of it. */
function createdCase<Wire>(name: string, type: OrderType, read: (wire: Wire) => CreatedOrder, wire: Wire) {
  return { name, type, wire, expected: json(read(wire)) };
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const created = [
  {
    ...createdCase<WireCreatedSwapOrder>(
      'created-swap-split-delayed',
      'swap',
      (wire) => toCreatedSwap(wire, null, 1800),
      {
        orderId: 'SWNEW003',
        product: 'swap',
        sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c63',
        status: 'awaiting_deposit',
        customerState: { kind: 'awaiting_deposit' },
        depositAddress: '0x5e1f0000000000000000000000000000000d3b0a',
        depositChainId: 42161,
        depositToken: ARBITRUM_USDC,
        depositTokenSymbol: 'USDC',
        depositTokenDecimals: 6,
        depositAmount: '600000000',
        toChainId: 0,
        toToken: 'XMR',
        toTokenSymbol: 'XMR',
        toTokenDecimals: 12,
        toAddress: PAYEE_A,
        payees: [
          { address: PAYEE_A, shareBps: 5000, deliveredAtomic: null },
          { address: PAYEE_B, shareBps: 3000, deliveredAtomic: null },
          { address: PAYEE_C, shareBps: 2000, deliveredAtomic: null },
        ],
        expectedOutput: '1290000000000',
        amountUsd: 600,
        expiresAt: LATER,
      },
    ),
    deliveryWindow: 1800,
  },
  createdCase<WireCreatedSwapOrder>('created-swap', 'swap', toCreatedSwap, {
    orderId: 'SWNEW001',
    product: 'swap',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c60',
    status: 'awaiting_deposit',
    customerState: { kind: 'awaiting_deposit' },
    depositAddress: 'bc1qexampledepositaddress0000000000000000000',
    depositChainId: 20000000000001,
    depositToken: 'bitcoin',
    depositTokenSymbol: 'BTC',
    depositTokenDecimals: 8,
    depositAmount: '1000000',
    toChainId: 0,
    toToken: 'XMR',
    toTokenSymbol: 'XMR',
    toTokenDecimals: 12,
    toAddress: MONERO,
    expectedOutput: '1290000000000',
    amountUsd: 600.5,
    expiresAt: LATER,
  }),
  // Created without an expected output: `swap.to` is null, `swap.toAsset` names the asset to check before paying.
  createdCase<WireCreatedSwapOrder>('created-swap-no-expected-output', 'swap', toCreatedSwap, {
    orderId: 'SWNEW005',
    product: 'swap',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c65',
    status: 'awaiting_deposit',
    customerState: { kind: 'awaiting_deposit' },
    depositAddress: '8BxExampleMoneroSubaddress',
    depositChainId: 0,
    depositToken: 'XMR',
    depositTokenSymbol: 'XMR',
    depositTokenDecimals: 12,
    depositAmount: '1000000000000',
    toChainId: 42161,
    toToken: ARBITRUM_USDC,
    toTokenSymbol: 'USDC',
    toTokenDecimals: 6,
    toAddress: EVM_REFUND,
    expectedOutput: null,
    amountUsd: 160,
    expiresAt: LATER,
  }),
  // Created with autoDelete and a delivery window: the response echoes neither, the model states what was asked.
  {
    ...createdCase<WireCreatedSwapOrder>(
      'created-swap-auto-delete',
      'swap',
      (wire) => toCreatedSwap(wire, null, 1800, true),
      {
        orderId: 'SWNEW004',
        product: 'swap',
        sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c64',
        status: 'awaiting_deposit',
        customerState: { kind: 'awaiting_deposit' },
        depositAddress: 'bc1qexampledepositaddress0000000000000000004',
        depositChainId: 20000000000001,
        depositToken: 'bitcoin',
        depositTokenSymbol: 'BTC',
        depositTokenDecimals: 8,
        depositAmount: '1000000',
        toChainId: 0,
        toToken: 'XMR',
        toTokenSymbol: 'XMR',
        toTokenDecimals: 12,
        toAddress: MONERO,
        expectedOutput: '1290000000000',
        amountUsd: 600.5,
        expiresAt: LATER,
      },
    ),
    deliveryWindow: 1800,
    autoDelete: true,
  },
  createdCase<WireCreatedBridgeOrder>('created-bridge-deposit', 'bridge', toCreatedBridge, {
    orderId: 'dep_NEW00001',
    product: 'bridge',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c61',
    asset: 'xmr',
    status: 'awaiting_deposit',
    customerState: { kind: 'awaiting_deposit' },
    destination: '0x8a1c00000000000000000000000000000000b1d9',
    expiresAt: LATER,
    direction: 'deposit',
    depositAddress: '8BxExampleMoneroSubaddress',
    depositAddressForms: [{ kind: 'transparent', address: '8BxExampleMoneroSubaddress' }],
  }),
  createdCase<WireCreatedBridgeOrder>('created-bridge-withdraw-address-pending', 'bridge', toCreatedBridge, {
    orderId: 'wd_NEW00001',
    product: 'bridge',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c62',
    asset: 'xmr',
    status: 'processing',
    customerState: { kind: 'processing', stage: 'processing' },
    destination: MONERO,
    expiresAt: LATER,
    direction: 'withdraw',
    xmr1DepositAddress: '',
  }),
  createdCase<WireCreatedBridgeOrder>('created-bridge-withdraw-legacy-status', 'bridge', toCreatedBridge, {
    orderId: 'wd_NEW00002',
    product: 'bridge',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c63',
    asset: 'xmr',
    status: 'awaiting_hxmr',
    customerState: { kind: 'awaiting_deposit' },
    destination: MONERO,
    expiresAt: LATER,
    direction: 'withdraw',
    xmr1DepositAddress: '0x5f0000000000000000000000000000000000c0de',
  }),
  createdCase<WireCreatedCoinflipOrder>('created-coinflip', 'coinflip', toCreatedCoinflip, {
    orderId: 'cf_NEW00001',
    sessionId: '3f6e2a9c-1b7d-4e0a-9c2f-8d1e5b7a4c64',
    product: 'coinflip',
    asset: 'xmr',
    maxPayoutUsd: 250,
    status: 'awaiting_deposit',
    customerState: { kind: 'awaiting_deposit' },
    depositAddress: '8BxExampleMoneroSubaddress',
    expiresAt: LATER,
    minAtomic: '10000000000',
    feePercent: 1,
    edgePercent: 2,
  }),
];

const summaries: [string, WireOrderSummary][] = [
  // A split order in a list: its payees as the list states them, no payout amount for the whole.
  [
    'summary-swap-split',
    {
      orderId: 'SW11',
      product: 'swap',
      status: 'processing',
      chainId: 0,
      toAddress: PAYEE_A,
      depositAddress: '0x5e1f0000000000000000000000000000000d3b0a',
      createdAt: NOW,
      updatedAt: LATER,
      toChainId: 0,
      toToken: 'XMR',
      toTokenSymbol: 'XMR',
      toTokenDecimals: 12,
      expectedOutput: '1290000000000',
      receivingTxHash: SPLIT_TX_A,
      payees: [
        { address: PAYEE_A, shareBps: 5000, deliveredAtomic: '645000000000', txHash: SPLIT_TX_A },
        { address: PAYEE_B, shareBps: 5000, deliveredAtomic: null, txHash: null },
      ],
      customerState: { kind: 'processing', stage: 'sending' },
      depositObserved: true,
    },
  ],
  [
    'summary-swap',
    {
      orderId: 'SW1',
      product: 'swap',
      status: 'completed',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: 'bc1q',
      createdAt: NOW,
      updatedAt: LATER,
      fromChainId: 20000000000001,
      fromToken: 'bitcoin',
      fromTokenSymbol: 'BTC',
      fromTokenDecimals: 8,
      fromAmount: '1000000',
      toChainId: 0,
      toToken: 'XMR',
      toTokenSymbol: 'XMR',
      toTokenDecimals: 12,
      expectedOutput: '1290000000000',
      amountUsd: 600.5,
    },
  ],
  [
    'summary-bridge-legacy',
    {
      orderId: 'wd_1',
      product: 'bridge',
      status: 'awaiting_xmr1',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: null,
      createdAt: NOW,
      updatedAt: LATER,
    },
  ],
  [
    'summary-swap-with-transactions',
    {
      orderId: 'SW3',
      product: 'swap',
      status: 'completed',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: 'bc1q',
      createdAt: NOW,
      updatedAt: LATER,
      expiresAt: LATER,
      depositTxHash: 'aa00000000000000000000000000000000000000000000000000000000000004',
      receivingTxHash: 'bb00000000000000000000000000000000000000000000000000000000000005',
      depositChainId: 20000000000001,
      fromChainId: 20000000000001,
      fromToken: 'bitcoin',
      fromTokenSymbol: 'BTC',
      fromTokenDecimals: 8,
      fromAmount: '1000000',
      toChainId: 0,
      toToken: 'XMR',
      toTokenSymbol: 'XMR',
      toTokenDecimals: 12,
      expectedOutput: '1290000000000',
      amountUsd: 600.5,
    },
  ],
  [
    'summary-bridge-awaiting',
    {
      orderId: 'wd_2',
      product: 'bridge',
      status: 'awaiting_hxmr',
      asset: 'xmr',
      direction: 'withdraw',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: '0x5f0000000000000000000000000000000000c0de',
      createdAt: NOW,
      updatedAt: LATER,
      expiresAt: LATER,
    },
  ],
  [
    'summary-bridge-completed',
    {
      orderId: 'dep_2',
      product: 'bridge',
      status: 'completed',
      asset: 'xmr',
      direction: 'deposit',
      chainId: 1337,
      toAddress: HYPERLIQUID_ADDRESS,
      depositAddress: null,
      createdAt: NOW,
      updatedAt: LATER,
      depositTxHash: 'beef000000000000000000000000000000000000000000000000000000000003',
      receivingTxHash: '0xbeef000000000000000000000000000000000000000000000000000000000008',
    },
  ],
  [
    'summary-coinflip',
    {
      orderId: 'cf_2',
      product: 'coinflip',
      status: 'processing',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: null,
      createdAt: NOW,
      updatedAt: LATER,
      depositTxHash: 'ee0000000000000000000000000000000000000000000000000000000000000a',
    },
  ],
  [
    'summary-review',
    {
      orderId: 'SW2',
      product: 'swap',
      status: 'needs_review',
      chainId: null,
      toAddress: null,
      depositAddress: null,
      createdAt: null,
      updatedAt: null,
    },
  ],
  // A product this SDK version does not know: the list leaves it out (`expected` is null).
  [
    'summary-unknown-product',
    fromNewerApi<WireOrderSummary>(
      JSON.stringify({
        orderId: 'lp_1',
        product: 'liquidity',
        status: 'completed',
        chainId: 0,
        toAddress: MONERO,
        depositAddress: null,
        createdAt: NOW,
        updatedAt: LATER,
      }),
    ),
  ],
  // A bridge direction this SDK version does not know: no chain is guessed.
  [
    'summary-bridge-direction-unknown',
    fromNewerApi<WireOrderSummary>(
      JSON.stringify({
        orderId: 'dep_3',
        product: 'bridge',
        status: 'completed',
        asset: 'xmr',
        direction: 'loop',
        chainId: 1337,
        toAddress: HYPERLIQUID_ADDRESS,
        depositAddress: null,
        createdAt: NOW,
        updatedAt: LATER,
        depositTxHash: 'beef000000000000000000000000000000000000000000000000000000000003',
      }),
    ),
  ],
  // Fields the spec requires, left out: null, never undefined.
  [
    'summary-missing-fields',
    fromNewerApi<WireOrderSummary>(
      JSON.stringify({ orderId: 'SW4', product: 'swap', status: 'processing', toAddress: MONERO }),
    ),
  ],
  // A row with a customer state reads its lifecycle from it, as an order read does.
  [
    'summary-swap-customer-state',
    {
      orderId: 'SW5',
      product: 'swap',
      status: 'processing',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: 'bc1q',
      createdAt: NOW,
      updatedAt: LATER,
      customerState: { kind: 'processing', stage: 'trading' },
      depositObserved: true,
    },
  ],
  // A deposit seen but under the minimum: the row's minimum is read in the deposit asset.
  [
    'summary-swap-awaiting-below-minimum',
    {
      orderId: 'SW6',
      product: 'swap',
      status: 'awaiting_deposit',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: 'bc1q',
      createdAt: NOW,
      updatedAt: LATER,
      expiresAt: LATER,
      depositChainId: 20000000000001,
      depositToken: 'bitcoin',
      depositTokenSymbol: 'BTC',
      depositTokenDecimals: 8,
      customerState: { kind: 'awaiting_deposit', notice: { kind: 'below_minimum', minimumDepositAmount: '500000' } },
      depositObserved: true,
    },
  ],
  // A late deposit at an expired order: the row's state decides, not its wire status.
  [
    'summary-swap-expired-late-deposit',
    {
      orderId: 'SW7',
      product: 'swap',
      status: 'processing',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: '8BxExampleMoneroSubaddress',
      createdAt: NOW,
      updatedAt: LATER,
      expiresAt: NOW,
      customerState: { kind: 'processing', stage: 'confirming', notice: { kind: 'checking' } },
      depositObserved: true,
    },
  ],
  [
    'summary-swap-expired-refund-address',
    {
      orderId: 'SW8',
      product: 'swap',
      status: 'expired',
      chainId: 0,
      toAddress: MONERO,
      depositAddress: 'bc1q',
      createdAt: NOW,
      updatedAt: LATER,
      expiresAt: NOW,
      customerState: { kind: 'action_required', action: 'refund_address' },
      depositObserved: true,
    },
  ],
  [
    'summary-bridge-customer-state',
    {
      orderId: 'dep_4',
      product: 'bridge',
      status: 'awaiting_xmr1',
      asset: 'xmr',
      direction: 'deposit',
      chainId: 1337,
      toAddress: HYPERLIQUID_ADDRESS,
      depositAddress: '8BxExampleMoneroSubaddress',
      createdAt: NOW,
      updatedAt: LATER,
      customerState: { kind: 'expired' },
      depositObserved: false,
    },
  ],
  // A customer state this SDK version does not know reads as `processing`, as in an order read.
  [
    'summary-customer-state-unknown',
    fromNewerApi<WireOrderSummary>(
      JSON.stringify({
        orderId: 'SW9',
        product: 'swap',
        status: 'processing',
        chainId: 0,
        toAddress: MONERO,
        depositAddress: null,
        createdAt: NOW,
        updatedAt: LATER,
        customerState: { kind: 'on_hold', since: NOW },
      }),
    ),
  ],
  // A row without an expected output, nor the output's symbol and decimals: `to` is null, `toAsset` names the asset.
  [
    'summary-swap-no-expected-output',
    {
      orderId: 'SW12',
      product: 'swap',
      status: 'awaiting_deposit',
      chainId: 0,
      toAddress: EVM_REFUND,
      depositAddress: '8BxExampleMoneroSubaddress',
      createdAt: NOW,
      updatedAt: LATER,
      fromChainId: 0,
      fromToken: 'XMR',
      fromTokenSymbol: 'XMR',
      fromTokenDecimals: 12,
      fromAmount: '1000000000000',
      toChainId: 42161,
      toToken: ARBITRUM_USDC,
      customerState: { kind: 'awaiting_deposit' },
      depositObserved: false,
    },
  ],
  // A customer state or deposit flag that is not what the spec allows: read as if the row did not state it.
  [
    'summary-customer-state-malformed',
    fromNewerApi<WireOrderSummary>(
      JSON.stringify({
        orderId: 'SW10',
        product: 'swap',
        status: 'awaiting_deposit',
        chainId: 0,
        toAddress: MONERO,
        depositAddress: null,
        createdAt: NOW,
        updatedAt: LATER,
        customerState: null,
        depositObserved: 'yes',
      }),
    ),
  ],
];

const fixture = {
  orders: orders.map(([name, wire]) => ({ name, wire, expected: json(toOrder(wire)) })),
  created,
  summaries: summaries.map(([name, wire]) => ({ name, wire, expected: json(toSummary(wire)) })),
  malformed: malformed.map(([name, wire]) => ({ name, wire, expected: json(toOrder(wire)) })),
  newer: newer.map(([name, wire]) => ({ name, wire, expected: json(toOrder(wire)) })),
};

writeFileSync(
  new URL('../../packages/sdk/test/v2-orders.json', import.meta.url),
  `${JSON.stringify(fixture, null, 2)}\n`,
);
console.log(
  `packages/sdk/test/v2-orders.json: ${fixture.orders.length} orders, ${fixture.created.length} created, ${fixture.summaries.length} summaries, ${fixture.malformed.length} malformed, ${fixture.newer.length} newer`,
);

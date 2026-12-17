// The only module that knows the API's wire format: it converts each response into the SDK's model (model.ts). If the
// API ever serves the model directly, this module goes away without changing anything callers see.
//
// Rules every conversion follows:
// - `customerState` is authoritative: an order's status, stage, action and notice come from it, never from the wire
//   `status`. A state, notice or action this version does not know reads as documented in model.ts, never as a guess.
// - A descriptive value this version does not know (a route leg's status, a fill's side…) reads as `null`.
// - A field the model types `X | null` is `null` when the wire leaves it out: never `undefined`.
// - An amount is formatted only with decimals that are an integer from 0 to 255, and an amount in an order's output asset
//   (expected, quoted, received or paid out, without a `deliveredToken`) only with output decimals from 0 to 36, as the
//   contract's `TokenDecimals`; a 1.1 field whose decimals or amount cannot be read is `null` on its own and never fails
//   the read.

import { bridgeAssets, knownBridgeKey, nativeAsset } from './assets.ts';
import { CHAINS, transactionUrl } from './chains.ts';
import { FINAL_ORDER_STATUSES } from './generated/operations.ts';
import type {
  BridgeOrder as WireBridgeOrder,
  BridgeQuote as WireBridgeQuote,
  BridgeTerms as WireBridgeTerms,
  CoinflipOrder as WireCoinflipOrder,
  CreatedBridgeOrder as WireCreatedBridgeOrder,
  CreatedCoinflipOrder as WireCreatedCoinflipOrder,
  CreatedSwapOrder as WireCreatedSwapOrder,
  CustomerOrderState as WireCustomerState,
  HyperliquidFill as WireFill,
  HyperliquidFillPage as WireFillPage,
  PointsLeaderboard as WireLeaderboard,
  MoneroNodes as WireNodes,
  OrderList as WireOrderList,
  OrderReview as WireOrderReview,
  OrderSummary as WireOrderSummary,
  PointsBalance as WirePoints,
  ProtocolStats as WireProtocolStats,
  RecentOrderList as WireRecentOrderList,
  RefundAddressAccepted as WireRefundAddressAccepted,
  RouteLeg as WireRouteLeg,
  RouteStats as WireRouteStats,
  SwapAssets as WireSwapAssets,
  SwapOrder as WireSwapOrder,
  SwapQuote as WireSwapQuote,
  SwapTerms as WireSwapTerms,
  SwapTokenPage as WireTokenPage,
  TwapExecution as WireTwap,
} from './generated/schemas.ts';
import type {
  Amount,
  Asset,
  AssetRef,
  BridgeAsset,
  BridgeOrder,
  BridgeTerms,
  CoinflipOrder,
  CreatedOrder,
  DailyStats,
  Deposit,
  Execution,
  Fee,
  Fill,
  LeaderboardEntry,
  NextAction,
  Notice,
  Order,
  OrderBase,
  OrderDelivery,
  OrderReview,
  OrderStage,
  OrderStatus,
  OrderSummary,
  OrderType,
  Page,
  Payee,
  PointsBalance,
  Quote,
  QuoteDelivery,
  QuoteFeeParts,
  QuotePayees,
  RecentOrder,
  RecentSide,
  Recipient,
  RefundRecovery,
  Rewards,
  RouteLeg,
  RouteStats,
  SiteNotice,
  StatsPeriod,
  SwapChain,
  SwapOrder,
  SwapPayoutDelivery,
  SwapPayoutOption,
  SwapPayoutTokens,
  SwapTerms,
  Token,
  Transaction,
  Twap,
} from './model.ts';
import {
  addDecimals,
  compareDecimals,
  decimalToAtomic,
  fractionToBps,
  numberToDecimal,
  percentToBps,
  roundDecimal,
} from './money.ts';
import { formatUnits } from './units.ts';

type WireOrder = WireSwapOrder | WireBridgeOrder | WireCoinflipOrder;
/** A wire object read field by field, for fields that may be missing or malformed. */
type WireRecord = Readonly<Record<string, unknown>>;

const STATUSES: readonly OrderStatus[] = [
  'awaiting_deposit',
  'processing',
  'completed',
  'refunded',
  'failed',
  'expired',
];
const STAGES: readonly OrderStage[] = ['processing', 'confirming', 'routing', 'trading', 'sending', 'refunding'];
const FINAL: ReadonlySet<string> = new Set(FINAL_ORDER_STATUSES);
const PRODUCTS: readonly OrderType[] = ['swap', 'bridge', 'coinflip'];
const DIRECTIONS: readonly BridgeOrder['bridge']['direction'][] = ['deposit', 'withdraw'];
const NEXT_ACTIONS: ReadonlyMap<unknown, NextAction> = new Map([
  ['coinflip', 'coinflip_decision'],
  ['refund_address', 'refund_address'],
  ['payout_address', 'payout_address'],
]);
const RECOVERY_TYPES: readonly RefundRecovery['type'][] = ['wrong_chain', 'source', 'table_deposit'];
const RECOVERY_PHASES: readonly RefundRecovery['phase'][] = ['address_required', 'requested', 'in_progress'];
const REFUND_SOURCES: readonly NonNullable<RefundRecovery['destination']>['source'][] = ['customer', 'sender'];
const REWARD_STATUSES: readonly Rewards['status'][] = ['pending', 'earned', 'not_eligible'];
const ROUTE_STATUSES: readonly NonNullable<RouteLeg['status']>[] = [
  'pending',
  'done',
  'refunded',
  'failed',
  'partial',
  'unavailable',
];
const EXECUTION_STATUSES: readonly NonNullable<Execution['status']>[] = ['pending', 'complete', 'incomplete'];
const TWAP_STATUSES: readonly NonNullable<Twap['status']>[] = ['running', 'completed', 'failed'];
const SIDES: readonly NonNullable<Twap['side']>[] = ['buy', 'sell'];
/** The venue's spellings of a fill's side: the API documents these two only. */
const FILL_SIDES: ReadonlyMap<unknown, NonNullable<Fill['side']>> = new Map([
  ['Buy', 'buy'],
  ['Sell', 'sell'],
]);
const SITE_NOTICE_LEVELS: readonly NonNullable<SiteNotice['level']>[] = ['info', 'warning', 'outage'];

/**
 * The page size of `listSessionOrders` when the request sets no `limit`: the contract's default. A page this long (or
 * as long as the `limit` asked) may have a next page; a shorter one is the last.
 */
export const DEFAULT_ORDER_LIST_LIMIT = 200;

/** Whether `value` is one of `values`, narrowing a wire value to the model's union. */
function isOneOf<Value extends string>(values: readonly Value[], value: unknown): value is Value {
  return values.some((each) => each === value);
}

/** A wire value as one of `values`, or `null` for a value this SDK version does not know. */
function oneOf<Value extends string>(values: readonly Value[], value: unknown): Value | null {
  return isOneOf(values, value) ? value : null;
}

/** Whether a wire value is a JSON object. Fields added in 1.1 are read through this: a malformed one never fails a read. */
function isRecord(value: unknown): value is WireRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A wire string, or `null` when it is missing, empty or not a string. */
function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Whether a wire value is an amount in atomic units: an integer string. */
function isAtomic(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

/** Whether a wire value is a finite number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A wire integer a JSON number carries exactly, or `null`. */
function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/** Wire decimals an amount can be formatted with (an integer from 0 to 255), or `null`. */
function decimalsOf(value: unknown): number | null {
  const decimals = integer(value);
  return decimals !== null && decimals >= 0 && decimals <= 255 ? decimals : null;
}

function isOrderStatus(value: string): value is OrderStatus {
  return isOneOf(STATUSES, value);
}

function isOrderStage(value: unknown): value is OrderStage {
  return isOneOf(STAGES, value);
}

/** A number or decimal string as a decimal string, or `null`. */
function usd(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return typeof value === 'number' ? numberToDecimal(value) : value;
}

function amountOf(asset: Asset, atomic: string, dollars: number | string | null | undefined = null): Amount {
  return { asset, atomic, formatted: formatUnits(atomic, asset.decimals), usd: usd(dollars) };
}

/**
 * An amount of `asset`, or `null` when there is no asset, its decimals are not an integer from 0 to 255, or `atomic`
 * is not an atomic integer. The fields added in 1.1 are formatted through this: they never fail a read.
 */
function amountIfReadable(asset: Asset | null, atomic: unknown): Amount | null {
  if (asset === null || decimalsOf(asset.decimals) === null || !isAtomic(atomic)) return null;
  return amountOf(asset, atomic);
}

function assetOf(
  chainId: number | null | undefined,
  token: string | undefined,
  symbol: string | undefined,
  decimals: number | undefined,
): Asset | null {
  if (chainId === null || chainId === undefined || token === undefined || decimals === undefined) return null;
  return { chainId, token, symbol: symbol ?? token, decimals };
}

/** The most decimals the contract's `TokenDecimals` allows: an {@link AssetRef} states no others. */
const MAX_TOKEN_DECIMALS = 36;

/**
 * The asset a response names by its chain and token, with its symbol and decimals when it states them, or `null`
 * without a readable chain (a non-negative integer, as the contract's `ChainId`) and token. Decimals outside the
 * contract's `TokenDecimals` (an integer from 0 to 36) read as `null`. Unlike {@link assetOf}, it needs no decimals: it
 * describes no amount.
 */
function assetRefOf(chainId: unknown, token: unknown, symbol: unknown, decimals: unknown): AssetRef | null {
  const id = integer(chainId);
  const address = text(token);
  if (id === null || id < 0 || address === null) return null;
  const places = integer(decimals);
  const readable = places !== null && places >= 0 && places <= MAX_TOKEN_DECIMALS ? places : null;
  return { chainId: id, token: address, symbol: text(symbol), decimals: readable };
}

/** The output fields an order, a created order or a list row may state. */
interface WireOutput {
  readonly toChainId?: unknown;
  readonly toToken?: unknown;
  readonly toTokenSymbol?: unknown;
  readonly toTokenDecimals?: unknown;
}

/**
 * The asset an order pays out, read once for both of its uses: `ref` names it (see {@link assetRefOf}), and `asset` is
 * the asset its amounts are in, only when `ref` states its decimals. An output amount is never formatted with decimals
 * the reference does not state (outside the contract's 0 to 36, or not an integer): it reads as `null`.
 */
function outputAssetOf(order: WireOutput): { ref: AssetRef | null; asset: Asset | null } {
  const ref = assetRefOf(order.toChainId, order.toToken, order.toTokenSymbol, order.toTokenDecimals);
  const asset =
    ref !== null && ref.decimals !== null
      ? { chainId: ref.chainId, token: ref.token, symbol: ref.symbol ?? ref.token, decimals: ref.decimals }
      : null;
  return { ref, asset };
}

/** A list row's status from its wire status, when it states no customer state. A newer one reads as `processing`. */
function statusFromWire(status: string): OrderStatus {
  if (status.startsWith('awaiting_')) return 'awaiting_deposit';
  return isOrderStatus(status) ? status : 'processing';
}

/** A bridge direction. A direction this SDK version does not know fails the read: it cannot describe that order. */
function bridgeDirection(value: unknown): BridgeOrder['bridge']['direction'] {
  if (isOneOf(DIRECTIONS, value)) return value;
  throw new TypeError(`unknown bridge direction ${JSON.stringify(value)}`);
}

type Lifecycle = Pick<OrderBase, 'status' | 'stage' | 'nextAction' | 'notice' | 'final' | 'payoutAddressPosition'>;

/** The whole of an order's output, in basis points: the share of the one address an order pays when it is not split. */
const WHOLE_BPS = 10_000;

/** A wire position (an index in a list): a non-negative integer, or `null`. */
function positionOf(value: unknown): number | null {
  const position = integer(value);
  return position !== null && position >= 0 ? position : null;
}

/**
 * A notice, from its wire kind: one this version knows, `unknown` for any other (a kind it does not know, a notice
 * without a kind, or one that is not an object), or `null` when there is none. A kind is never guessed.
 */
function noticeOf(
  value: unknown,
  known: readonly Exclude<Notice['type'], 'unknown'>[],
  minimum: (atomic: unknown) => Amount | null,
): Notice | null {
  if (value === null || value === undefined) return null;
  const { kind, minimumDepositAmount }: WireRecord = isRecord(value) ? value : {};
  if (!isOneOf(known, kind)) return { type: 'unknown', minimum: null };
  return { type: kind, minimum: kind === 'below_minimum' ? minimum(minimumDepositAmount) : null };
}

/**
 * Status, stage, next action, notice and `final`, from the customer state alone, which the API makes authoritative:
 * never from the wire `status`. A state this SDK version does not know reads as `processing`, not final, with no
 * stage, action or notice.
 */
function lifecycle(state: WireCustomerState, depositAsset: Asset | null): Lifecycle {
  if (!isRecord(state)) throw new TypeError('the order states no customer state');
  const { kind, notice, stage, action, reason, minimumDepositAmount, payeePosition }: WireRecord = state;
  const minimum = (atomic: unknown): Amount | null => amountIfReadable(depositAsset, atomic);
  const at = (status: OrderStatus, rest: Partial<Lifecycle> = {}): Lifecycle => ({
    status,
    stage: null,
    nextAction: null,
    notice: null,
    final: FINAL.has(status),
    payoutAddressPosition: null,
    ...rest,
  });
  switch (kind) {
    case 'awaiting_deposit':
      return at('awaiting_deposit', { notice: noticeOf(notice, ['below_expected', 'below_minimum'], minimum) });
    case 'processing':
      return at('processing', {
        stage: isOrderStage(stage) ? stage : 'processing',
        notice: noticeOf(notice, ['checking'], minimum),
      });
    case 'action_required':
      // An action added by a newer API still says that the customer must act. On an order split between addresses, a
      // new payout address is asked for one of them, named by its position.
      return at('processing', {
        nextAction: NEXT_ACTIONS.get(action) ?? 'unknown',
        payoutAddressPosition: action === 'payout_address' ? positionOf(payeePosition) : null,
      });
    case 'paused':
      // A paused order always has a notice: the reason is its kind.
      return at('processing', {
        stage: 'paused',
        notice: noticeOf({ kind: reason, minimumDepositAmount }, ['below_minimum', 'preparing_refund'], minimum),
      });
    case 'completed':
    case 'refunded':
    case 'expired':
    case 'failed':
      return at(kind);
    default:
      // A state this SDK version does not know. Not final: `maxWait` bounds a watch.
      return at('processing');
  }
}

/**
 * The refund the order needs or is making. A recovery whose type or phase this SDK version does not know, or without a
 * readable asset, reads as `null`; a malformed amount, decimals or destination reads as `null` on its own.
 */
function refundRecovery(value: unknown): RefundRecovery | null {
  if (!isRecord(value)) return null;
  const {
    kind: type,
    phase,
    chainId,
    asset: wireAsset,
    amountAtomic,
    requestedAt,
    suggestedAddress,
    destination,
  } = value;
  if (!isRecord(wireAsset) || !isOneOf(RECOVERY_TYPES, type) || !isOneOf(RECOVERY_PHASES, phase)) return null;
  const { type: assetType, token: wireToken, symbol, decimals: wireDecimals } = wireAsset;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || typeof symbol !== 'string') return null;
  // Only a native asset may omit its token: it is the chain's native coin. Without the token or readable decimals
  // (an integer from 0 to 255), or with an amount that is not an atomic integer, the amount is not described.
  const token =
    text(wireToken) ?? (assetType === 'native' && wireToken === null ? (nativeAsset(chainId)?.token ?? null) : null);
  const decimals = decimalsOf(wireDecimals);
  const asset: Asset | null = token !== null && decimals !== null ? { chainId, token, symbol, decimals } : null;
  return {
    type,
    phase,
    chainId,
    symbol,
    amount: amountIfReadable(asset, amountAtomic),
    requestedAt: text(requestedAt),
    suggestedAddress: text(suggestedAddress),
    destination: refundDestination(destination),
  };
}

/** Where a refund goes, or `null` when the API does not state it in a form this SDK version can read. */
function refundDestination(value: unknown): RefundRecovery['destination'] {
  if (!isRecord(value)) return null;
  const { address, source } = value;
  const readable = text(address);
  return readable !== null && isOneOf(REFUND_SOURCES, source) ? { address: readable, source } : null;
}

/**
 * The points an order earns, as decimal strings. Rewards with a status this SDK version does not know, or with a count
 * that is not a finite number, read as `null`. An absent compensation is `'0'`.
 */
function rewards(value: unknown): Rewards | null {
  if (!isRecord(value)) return null;
  const { status, wagyuEarned, wagyuBonusEarned, wagyuTotalEarned, wagyuCompensation = 0 } = value;
  if (
    !isOneOf(REWARD_STATUSES, status) ||
    !isFiniteNumber(wagyuEarned) ||
    !isFiniteNumber(wagyuBonusEarned) ||
    !isFiniteNumber(wagyuTotalEarned) ||
    !isFiniteNumber(wagyuCompensation)
  ) {
    return null;
  }
  return {
    status,
    points: {
      base: numberToDecimal(wagyuEarned),
      bonus: numberToDecimal(wagyuBonusEarned),
      compensation: numberToDecimal(wagyuCompensation),
      total: numberToDecimal(wagyuTotalEarned),
    },
  };
}

/** The fields every order read states besides its lifecycle and its product's details. */
function orderDetails(
  order: WireOrder,
  status: OrderStatus,
): Pick<OrderBase, 'failureReason' | 'refundAddress' | 'refundRecovery' | 'rewards' | 'createdAt' | 'updatedAt'> {
  const { errorMessage, refundAddress, refundRecovery: recovery, rewards: earned }: WireRecord = order;
  return {
    // The API's message is stated only for a failed order: on other states it may be stale.
    failureReason: status === 'failed' ? text(errorMessage) : null,
    refundAddress: text(refundAddress),
    refundRecovery: refundRecovery(recovery),
    rewards: rewards(earned),
    createdAt: order.createdAt ?? null,
    updatedAt: order.updatedAt ?? null,
  };
}

function transaction(
  type: Transaction['type'],
  chainId: number | null,
  hash: unknown,
  amount: Amount | null = null,
): Transaction[] {
  const readable = text(hash);
  if (readable === null) return [];
  return [
    {
      type,
      chainId,
      hash: readable,
      explorerUrl: (chainId === null ? undefined : transactionUrl(chainId, readable)) ?? null,
      amount,
    },
  ];
}

/** A transaction, or `null` without a readable hash. */
function transactionOrNull(
  type: Transaction['type'],
  chainId: number | null,
  hash: unknown,
  amount: Amount | null = null,
): Transaction | null {
  return transaction(type, chainId, hash, amount)[0] ?? null;
}

/** What an order's payout states, to describe the payee of an order that pays one address. */
interface Payout {
  /** The chain the payout is made on. */
  readonly chainId: number | null;
  /** The asset paid out, to read a payee's delivered amount: `null` when its decimals are unknown. */
  readonly asset: Asset | null;
  /** What the whole payout paid, once completed. */
  readonly received: Amount | null;
  /** The order's payout transaction. */
  readonly transaction: Transaction | null;
}

/**
 * The addresses an order pays. An order split between addresses states each one (`payees`, more than one; or one, at
 * a payee's own read), with its share, what it was paid and the transaction that paid it; any other order pays its one
 * recipient at the whole, as its payout states. An entry without an address fails the read: positions would shift,
 * and a new address is asked for by position. A share, amount or hash that cannot be read is `null` on its own.
 */
function payeesOf(wire: unknown, address: string | null, payout: Payout): Payee[] {
  if (Array.isArray(wire) && wire.length > 0) {
    return wire.map((entry: unknown, position): Payee => {
      const { address: wireAddress, shareBps, deliveredAtomic, txHash }: WireRecord = isRecord(entry) ? entry : {};
      const payee = text(wireAddress);
      if (payee === null) throw new TypeError(`payee ${position} states no address`);
      const share = integer(shareBps);
      const received = amountIfReadable(payout.asset, deliveredAtomic);
      return {
        chainId: payout.chainId,
        address: payee,
        shareBps: share !== null && share >= 1 && share <= WHOLE_BPS ? share : null,
        received,
        payout: transactionOrNull('payout', payout.chainId, txHash, received),
      };
    });
  }
  if (address === null) return [];
  return [
    { chainId: payout.chainId, address, shareBps: WHOLE_BPS, received: payout.received, payout: payout.transaction },
  ];
}

/**
 * The payout transactions of an order, each hash once: the order's own payout first, then each payee's that is not it,
 * in payee order. A transaction that paid one payee alone carries that payee's amount; one that paid several (a split
 * paid at once) carries the order's received amount when it is the order's own payout, no amount otherwise.
 */
function payoutTransactions(payees: readonly Payee[], own: Transaction | null): Transaction[] {
  const byHash = new Map<string, Payee[]>();
  for (const payee of payees) {
    if (payee.payout !== null) byHash.set(payee.payout.hash, [...(byHash.get(payee.payout.hash) ?? []), payee]);
  }
  const hashes = [...new Set([...(own === null ? [] : [own.hash]), ...byHash.keys()])];
  return hashes.flatMap((hash): Transaction[] => {
    const paid = byHash.get(hash) ?? [];
    const [first] = paid;
    if (paid.length === 1 && first?.payout) return [first.payout];
    if (hash === own?.hash) return [own];
    return first?.payout ? [{ ...first.payout, amount: null }] : [];
  });
}

/**
 * The delivery window an order was created with, or `null` without a window that is a positive integer. Its start is
 * `null` unless it is an integer from 0 to below the window's end.
 */
function orderDelivery(value: unknown): OrderDelivery | null {
  if (!isRecord(value)) return null;
  const { windowSeconds, startSeconds, sendBy } = value;
  const window = integer(windowSeconds);
  if (window === null || window <= 0) return null;
  const start = integer(startSeconds);
  return {
    windowSeconds: window,
    startSeconds: start !== null && start >= 0 && start < window ? start : null,
    sendBy: text(sendBy),
  };
}

/** Whether an order was created with `autoDelete`, or `null` when the read does not state it as a boolean. */
function autoDeleteOf(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** The fees' total in US dollars, when every fee has a dollar value. */
function feeTotal(fees: readonly Fee[]): string | null {
  const dollars = fees.map((fee) => fee.usd);
  if (dollars.length === 0 || dollars.some((value) => value === null)) return null;
  return addDecimals(dollars.filter((value): value is string => value !== null));
}

/**
 * Where and what to send. A deposit address form without a readable kind and address is left out; confirmations are
 * stated only when both counts are integers.
 */
function deposit(order: WireRecord, address: unknown, amount: Amount | null, arrived: Amount | null = null): Deposit {
  const { depositAddressForms: forms, expiresAt, depositObserved, confirmations, requiredConfirmations } = order;
  const received = integer(confirmations);
  const required = integer(requiredConfirmations);
  return {
    address: text(address),
    addressForms: (Array.isArray(forms) ? forms : []).flatMap((form: unknown) => {
      const { kind, address: formAddress }: WireRecord = isRecord(form) ? form : {};
      const readableKind = text(kind);
      const readableAddress = text(formAddress);
      return readableKind !== null && readableAddress !== null
        ? [{ kind: readableKind, address: readableAddress }]
        : [];
    }),
    amount,
    expiresAt: text(expiresAt),
    observed: depositObserved === true,
    arrived,
    confirmations: received !== null && required !== null ? { received, required } : null,
  };
}

function leg(route: WireRouteLeg | NonNullable<WireSwapOrder['route']>): RouteLeg {
  const { fromChainId, toChainId, txHash, status, statusMessage, trackerUrl }: WireRecord = route;
  return {
    provider: route.provider,
    tool: route.tool,
    fromChainId: integer(fromChainId),
    toChainId: integer(toChainId),
    hash: text(txHash),
    status: oneOf(ROUTE_STATUSES, status),
    message: text(statusMessage),
    trackerUrl: text(trackerUrl),
  };
}

function twap(value: WireTwap | null | undefined): Twap | null {
  if (!value) return null;
  return {
    status: oneOf(TWAP_STATUSES, value.status),
    side: oneOf(SIDES, value.side),
    filledPercent: value.filledPercent,
    slicesCompleted: value.chunksCompleted,
    slicesTotal: value.chunksTotal,
    startedAt: value.startedAt,
    expectedCompleteAt: value.expectedCompleteAt ?? null,
    completedAt: value.completedAt ?? null,
  };
}

/** One trade, with its numbers as decimal strings. */
function toFill(fill: WireFill): Fill {
  return {
    id: fill.tradeId ?? null,
    hash: fill.txHash ?? null,
    time: new Date(fill.time).toISOString(),
    side: FILL_SIDES.get(fill.side) ?? null,
    price: numberToDecimal(fill.price),
    size: numberToDecimal(fill.size),
    value: numberToDecimal(fill.value),
    fee: numberToDecimal(fill.fee),
    feeSymbol: fill.feeToken,
  };
}

/** A page of an order's trades. */
export function toFillPage(page: WireFillPage): Page<Fill> {
  return { data: page.fills.map(toFill), nextCursor: page.nextCursor ?? null };
}

/** The asset a swap paid out in, when it differs from the quoted one: `null` when its chain, token or decimals are unclear. */
function deliveredTokenAsset(value: unknown): Asset | null {
  if (!isRecord(value)) return null;
  const { chainId, token, symbol, decimals } = value;
  return assetOf(
    integer(chainId),
    text(token) ?? undefined,
    text(symbol) ?? undefined,
    decimalsOf(decimals) ?? undefined,
  );
}

function swapOrder(order: WireSwapOrder): SwapOrder {
  const { toAddress, observedDepositAmount, fundedExpectedOutput, payees, delivery, autoDelete }: WireRecord = order;
  const depositAsset = assetOf(
    order.depositChainId,
    order.depositToken,
    order.depositTokenSymbol,
    order.depositTokenDecimals,
  );
  // Without a stated asset, the deposit asset or the chain's native asset; when neither is known, no amount.
  const fromAsset =
    assetOf(order.fromChainId, order.fromToken, order.fromTokenSymbol, order.fromTokenDecimals) ??
    depositAsset ??
    nativeAsset(order.fromChainId);
  const { ref: toRef, asset: toAsset } = outputAssetOf(order);
  const delivered: unknown = order.deliveredToken;
  // A delivered token that does not state its chain, token and decimals describes no amount: never the quoted asset's.
  const deliveredAsset = delivered === null || delivered === undefined ? toAsset : deliveredTokenAsset(delivered);
  const received = order.actualOutput && deliveredAsset ? amountOf(deliveredAsset, order.actualOutput) : null;
  const fees: Fee[] =
    order.integratorFeeUsd === null || order.integratorFeeUsd === undefined
      ? []
      : [{ type: 'integrator', amount: null, usd: usd(order.integratorFeeUsd) }];
  const fills = order.hlFills ?? null;
  const execution: Execution | null =
    fills !== null || (order.hlFillsStatus ?? null) !== null || (order.twap ?? null) !== null
      ? {
          venue: 'hyperliquid',
          status: oneOf(EXECUTION_STATUSES, order.hlFillsStatus),
          fills: (fills ?? []).map(toFill),
          nextCursor: order.hlFillsNextCursor ?? null,
          twap: twap(order.twap),
        }
      : null;
  const legs = order.routing?.routes.length ? order.routing.routes.map(leg) : order.route ? [leg(order.route)] : [];
  const depositHash = order.depositTxHash ?? order.observedDepositTxHash ?? null;
  const quoted = toAsset && order.expectedOutput ? amountOf(toAsset, order.expectedOutput) : null;
  const life = lifecycle(order.customerState, depositAsset);
  const toChainId = order.toChainId ?? null;
  const recipient = text(toAddress);
  const ownPayout = transactionOrNull('payout', toChainId, order.receivingTxHash, received);
  const paid = payeesOf(payees, recipient, {
    chainId: toChainId,
    asset: deliveredAsset,
    received,
    transaction: ownPayout,
  });
  // A payee's own read of a split order states no amount asked or sent: those would give away the order's total.
  const { depositAmount: asked, fromAmount: sent }: WireRecord = order;
  const depositAmount =
    depositAsset && typeof asked === 'string' ? amountOf(depositAsset, asked, order.amountUsd) : null;
  const fromAmount = fromAsset && typeof sent === 'string' ? amountOf(fromAsset, sent, order.amountUsd) : null;
  return {
    id: order.orderId,
    type: 'swap',
    ...life,
    ...orderDetails(order, life.status),
    recipient: recipient === null ? null : { chainId: toChainId, address: recipient },
    payees: paid,
    delivery: orderDelivery(delivery),
    autoDelete: autoDeleteOf(autoDelete),
    deposit: deposit(order, order.depositAddress, depositAmount, amountIfReadable(depositAsset, observedDepositAmount)),
    transactions: [
      ...transaction('deposit', order.depositChainId ?? null, depositHash),
      ...payoutTransactions(paid, ownPayout),
      ...transaction('refund', order.refund?.chainId ?? null, order.refund?.txHash),
    ],
    fees,
    feeTotalUsd: feeTotal(fees),
    swap: {
      from: fromAmount,
      // Once a deposit of another amount than asked arrives, the API revises the estimate to what arrived.
      to: amountIfReadable(toAsset, fundedExpectedOutput) ?? quoted,
      toAsset: toRef,
      quotedTo: quoted,
      received,
      route: legs,
      execution,
    },
  };
}

/**
 * A bridge order's asset key: lower-case when this SDK version knows it (`XMR` reads as `xmr`, as `bridges.terms` and
 * `bridges.assets` state it), otherwise as the API sent it. An order that states no key as a string fails the read: its
 * `bridge.asset` is a string.
 */
function bridgeKeyOf(asset: unknown): string {
  if (typeof asset !== 'string') throw new TypeError(`the bridge order states no asset key: ${JSON.stringify(asset)}`);
  return knownBridgeKey(asset) ?? asset;
}

/** The asset sent and the asset paid out by a bridge order, or `null`s for a bridge asset the SDK does not know. */
function bridgeSides(
  key: unknown,
  direction: BridgeOrder['bridge']['direction'],
  wrappedSymbol?: string | null,
): { sent: Asset | null; paid: Asset | null } {
  const assets = bridgeAssets(key, wrappedSymbol);
  if (!assets) return { sent: null, paid: null };
  return direction === 'withdraw'
    ? { sent: assets.wrapped, paid: assets.native }
    : { sent: assets.native, paid: assets.wrapped };
}

function bridgeOrder(order: WireBridgeOrder): BridgeOrder {
  const direction = bridgeDirection(order.direction);
  const withdraw = direction === 'withdraw';
  const settlement = order.bridgeSettlement ?? null;
  const wrappedSymbol = text(withdraw ? settlement?.input?.asset : settlement?.output?.asset);
  // A bridge asset this SDK version does not know has no amounts: its decimals are never guessed.
  const { sent, paid } = bridgeSides(order.asset, direction, wrappedSymbol);
  const from = !sent
    ? null
    : settlement?.input
      ? amountOf({ ...sent, decimals: settlement.input.decimals }, settlement.input.amountAtomic)
      : order.amount !== undefined
        ? amountOf(sent, decimalToAtomic(order.amount, sent.decimals))
        : null;
  const to =
    paid && settlement?.output
      ? amountOf({ ...paid, decimals: settlement.output.decimals }, settlement.output.amountAtomic)
      : null;
  const fee = settlement?.fee;
  const feeAsset = fee ? (fee.asset === sent?.symbol ? sent : paid) : null;
  const fees: Fee[] = fee
    ? [
        {
          type: 'wagyu',
          amount: feeAsset ? amountOf({ ...feeAsset, decimals: fee.decimals }, fee.amountAtomic, fee.amountUsd) : null,
          usd: usd(fee.amountUsd),
        },
      ]
    : [];
  const address = order.direction === 'withdraw' ? order.xmr1DepositAddress : order.depositAddress;
  const payee = text(order.toAddress) ?? text(order.destination);
  const recipient: Recipient | null = payee === null ? null : { chainId: paid?.chainId ?? null, address: payee };
  const life = lifecycle(order.customerState, sent);
  const ownPayout = transactionOrNull('payout', paid?.chainId ?? null, order.txOut ?? order.receivingTxHash, to);
  const { payees: wirePayees }: WireRecord = order;
  const payees = payeesOf(wirePayees, payee, {
    chainId: paid?.chainId ?? null,
    asset: paid,
    received: to,
    transaction: ownPayout,
  });
  return {
    id: order.orderId,
    type: 'bridge',
    ...life,
    ...orderDetails(order, life.status),
    recipient,
    payees,
    delivery: null,
    autoDelete: null,
    deposit: deposit(order, address, null),
    transactions: [
      ...transaction('deposit', sent?.chainId ?? null, order.txIn ?? order.depositTxHash, from),
      ...payoutTransactions(payees, ownPayout),
    ],
    fees,
    feeTotalUsd: feeTotal(fees),
    bridge: { asset: bridgeKeyOf(order.asset), direction, from, to },
  };
}

function coinflipOrder(order: WireCoinflipOrder): CoinflipOrder {
  const chainId = order.depositChainId ?? order.chainId ?? null;
  const address = text(order.toAddress ?? order.destination);
  const life = lifecycle(order.customerState, null);
  const ownPayout = transactionOrNull('payout', chainId, order.receivingTxHash);
  const { payees: wirePayees }: WireRecord = order;
  const payees = payeesOf(wirePayees, address, {
    chainId,
    asset: null,
    received: null,
    transaction: ownPayout,
  });
  return {
    id: order.orderId,
    type: 'coinflip',
    ...life,
    ...orderDetails(order, life.status),
    recipient: address === null ? null : { chainId, address },
    payees,
    delivery: null,
    autoDelete: null,
    deposit: deposit(order, order.depositAddress, null),
    transactions: [...transaction('deposit', chainId, order.depositTxHash), ...payoutTransactions(payees, ownPayout)],
    fees: [],
    feeTotalUsd: null,
    coinflip: { asset: order.asset, maxPayoutUsd: usd(order.maxPayoutUsd) },
  };
}

/** An order of any product. A product this SDK version does not know fails the read. */
export function toOrder(order: WireOrder): Order {
  const product: string = order.product;
  switch (order.product) {
    case 'swap':
      return swapOrder(order);
    case 'bridge':
      return bridgeOrder(order);
    case 'coinflip':
      return coinflipOrder(order);
    default:
      throw new TypeError(`unknown order type ${product}`);
  }
}

const EMPTY = {
  failureReason: null,
  refundRecovery: null,
  rewards: null,
  transactions: [],
  fees: [],
  feeTotalUsd: null,
  createdAt: null,
  updatedAt: null,
} as const;

/**
 * A new swap order, as returned by its creation. The response does not echo the delivery window: `deliveryWindow` is
 * the one the create asked for, which the API accepted (it refuses a create with a window it does not offer); where
 * the window starts is not stated. Nor does it echo `autoDelete`: `autoDelete` is what the create asked for (the
 * API's default is `false`).
 */
export function toCreatedSwap(
  order: WireCreatedSwapOrder,
  refundAddress: string | null = null,
  deliveryWindow: number | null = null,
  autoDelete = false,
): CreatedOrder {
  // A create that answers another product made an order this method cannot describe: never type it as a swap.
  const product: unknown = order.product;
  if (product !== 'swap') throw new TypeError(`the create answered a ${JSON.stringify(product)} order, not a swap`);
  const depositAsset: Asset = {
    chainId: order.depositChainId,
    token: order.depositToken,
    symbol: order.depositTokenSymbol,
    decimals: order.depositTokenDecimals,
  };
  // The output asset describes amounts only with readable decimals; without them, `swap.toAsset` still names it. A
  // created order is about to be paid: an expected output it cannot format fails the read rather than reading as none.
  const { ref: toRef, asset: toAsset } = outputAssetOf(order);
  if (order.expectedOutput && !toAsset) {
    throw new TypeError('the created swap states an expected output without readable decimals for its asset');
  }
  const depositAmount = amountOf(depositAsset, order.depositAmount, order.amountUsd);
  const quoted = toAsset && order.expectedOutput ? amountOf(toAsset, order.expectedOutput) : null;
  const { payees }: WireRecord = order;
  return {
    id: order.orderId,
    sessionId: order.sessionId,
    type: 'swap',
    ...lifecycle(order.customerState, depositAsset),
    recipient: { chainId: order.toChainId, address: order.toAddress },
    payees: payeesOf(payees, order.toAddress, {
      chainId: order.toChainId,
      asset: toAsset,
      received: null,
      transaction: null,
    }),
    delivery: deliveryWindow === null ? null : { windowSeconds: deliveryWindow, startSeconds: null, sendBy: null },
    autoDelete,
    refundAddress,
    deposit: deposit(order, order.depositAddress, depositAmount),
    ...EMPTY,
    swap: {
      from: depositAmount,
      to: quoted,
      toAsset: toRef,
      quotedTo: quoted,
      received: null,
      route: [],
      execution: null,
    },
  };
}

/** A new bridge order, as returned by its creation. */
export function toCreatedBridge(order: WireCreatedBridgeOrder, refundAddress: string | null = null): CreatedOrder {
  // A create that answers another product (or none) made an order this method cannot describe: never type it as a
  // bridge order, whose deposit address the caller would pay.
  const product: unknown = order.product;
  if (product !== 'bridge') {
    throw new TypeError(`the create answered a ${JSON.stringify(product)} order, not a bridge order`);
  }
  const direction = bridgeDirection(order.direction);
  const { sent, paid } = bridgeSides(order.asset, direction);
  return {
    id: order.orderId,
    sessionId: order.sessionId,
    type: 'bridge',
    ...lifecycle(order.customerState, sent),
    recipient: { chainId: paid?.chainId ?? null, address: order.destination },
    payees: payeesOf(undefined, order.destination, {
      chainId: paid?.chainId ?? null,
      asset: paid,
      received: null,
      transaction: null,
    }),
    delivery: null,
    autoDelete: null,
    refundAddress,
    deposit: deposit(order, order.direction === 'withdraw' ? order.xmr1DepositAddress : order.depositAddress, null),
    ...EMPTY,
    bridge: { asset: bridgeKeyOf(order.asset), direction, from: null, to: null },
  };
}

/**
 * @internal A new coinflip table, as returned by its creation. The SDK has no method that creates one; the shared
 * fixture (tools/codegen/fixtures.ts) and the tests use this to cover the shape.
 */
export function toCreatedCoinflip(order: WireCreatedCoinflipOrder): CreatedOrder {
  const destination = text(order.destination);
  return {
    id: order.orderId,
    sessionId: order.sessionId,
    type: 'coinflip',
    ...lifecycle(order.customerState, null),
    recipient: destination === null ? null : { chainId: null, address: destination },
    payees: payeesOf(undefined, destination, {
      chainId: null,
      asset: null,
      received: null,
      transaction: null,
    }),
    delivery: null,
    autoDelete: null,
    refundAddress: null,
    deposit: deposit(order, order.depositAddress, null),
    ...EMPTY,
    coinflip: { asset: order.asset, maxPayoutUsd: usd(order.maxPayoutUsd) },
  };
}

/**
 * The id and owner session of a created order, from a create response the model cannot read, or `null` when the
 * response does not state both as strings.
 */
export function toCreatedRef(body: unknown): { readonly id: string; readonly sessionId: string } | null {
  const { orderId, sessionId }: WireRecord = isRecord(body) ? body : {};
  const id = text(orderId);
  const session = text(sessionId);
  return id !== null && session !== null ? { id, sessionId: session } : null;
}

/**
 * The asset and chain a listed order is paid into, and the chain it pays out on, as an order read states them. A bridge
 * direction this SDK version does not know states no chain.
 */
function summarySides(order: WireOrderSummary): {
  depositAsset: Asset | null;
  depositChainId: number | null;
  payoutChainId: number | null;
} {
  switch (order.product) {
    case 'swap':
      return {
        depositAsset: assetOf(
          order.depositChainId,
          order.depositToken,
          order.depositTokenSymbol,
          order.depositTokenDecimals,
        ),
        depositChainId: order.depositChainId ?? null,
        payoutChainId: order.toChainId ?? null,
      };
    case 'bridge': {
      const { sent, paid } =
        order.asset !== undefined && isOneOf(DIRECTIONS, order.direction)
          ? bridgeSides(order.asset, order.direction)
          : { sent: null, paid: null };
      return { depositAsset: sent, depositChainId: sent?.chainId ?? null, payoutChainId: paid?.chainId ?? null };
    }
    default: {
      const chainId = order.depositChainId ?? order.chainId ?? null;
      return { depositAsset: null, depositChainId: chainId, payoutChainId: chainId };
    }
  }
}

/**
 * An order in a session's list, or `null` for an order of a product this SDK version does not know: the list leaves it
 * out. A row with a customer state reads its lifecycle from it, as an order read does; a row without one (or with one
 * that is not an object) reads its status from the wire status, with no stage, action or notice.
 */
export function toSummary(order: WireOrderSummary): OrderSummary | null {
  const type: unknown = order.product;
  if (!isOneOf(PRODUCTS, type)) return null;
  const fromAsset = assetOf(order.fromChainId, order.fromToken, order.fromTokenSymbol, order.fromTokenDecimals);
  const { ref: toRef, asset: toAsset } = outputAssetOf(order);
  const { depositAsset, depositChainId, payoutChainId } = summarySides(order);
  const { customerState: state } = order;
  const { depositObserved }: WireRecord = order;
  const status = statusFromWire(order.status);
  const life: Lifecycle = isRecord(state)
    ? lifecycle(state, depositAsset)
    : { status, stage: null, nextAction: null, notice: null, final: FINAL.has(status), payoutAddressPosition: null };
  const recipient = text(order.toAddress);
  const recipientChainId = order.toChainId ?? order.chainId ?? null;
  const ownPayout = transactionOrNull('payout', payoutChainId, order.receivingTxHash);
  const { payees: wirePayees }: WireRecord = order;
  // A list states no payout amount: a payee's delivered amount is read in the quoted output asset.
  const payees = payeesOf(wirePayees, recipient, {
    chainId: recipientChainId,
    asset: toAsset,
    received: null,
    transaction: ownPayout,
  });
  return {
    id: order.orderId,
    type,
    ...life,
    depositObserved: typeof depositObserved === 'boolean' ? depositObserved : null,
    recipient: recipient === null ? null : { chainId: recipientChainId, address: recipient },
    payees,
    from: fromAsset && order.fromAmount ? amountOf(fromAsset, order.fromAmount, order.amountUsd) : null,
    // The quote's output: lists don't state the revision an order read makes once another amount arrives.
    to: toAsset && order.expectedOutput ? amountOf(toAsset, order.expectedOutput) : null,
    toAsset: toRef,
    transactions: [
      ...transaction('deposit', depositChainId, order.depositTxHash),
      ...payoutTransactions(payees, ownPayout),
    ],
    expiresAt: text(order.expiresAt),
    createdAt: order.createdAt ?? null,
    updatedAt: order.updatedAt ?? null,
  };
}

/**
 * A page of a session's orders, read from `offset` with the page size asked (`limit`, or the contract's default). A
 * page as long as that size may have a next one; a shorter page is the last. Orders of a product this SDK version does
 * not know are left out, but still counted to find the next page.
 */
export function toOrderPage(page: WireOrderList, offset: number, limit: number | undefined): Page<OrderSummary> {
  const orders = page.orders;
  const data = orders.flatMap((order) => toSummary(order) ?? []);
  const more = orders.length > 0 && orders.length >= (limit ?? DEFAULT_ORDER_LIST_LIMIT);
  return { data, nextCursor: more ? String(offset + orders.length) : null };
}

/** What a quote of a route that pays one address states about payees: the API leaves the field out there. */
const ONE_PAYEE: QuotePayees = { maxCount: 1, expected: null };

/**
 * How many addresses a quoted route can pay, and its output split by the shares asked. Left out, or a count that is not
 * a positive integer, reads as a route that pays one address: a split is never offered on a guess. The split amounts
 * read as `null` unless every one is an atomic amount of the output asset.
 */
function quotePayees(value: unknown, to: Asset): QuotePayees {
  if (!isRecord(value)) return ONE_PAYEE;
  const { maxCount: count, expected } = value;
  const maxCount = integer(count);
  if (maxCount === null || maxCount < 1) return ONE_PAYEE;
  const amounts = Array.isArray(expected) ? expected.map((atomic: unknown) => amountIfReadable(to, atomic)) : null;
  return {
    maxCount,
    expected: amounts !== null && amounts.length > 0 && amounts.every((amount) => amount !== null) ? amounts : null,
  };
}

/** The delivery windows a quoted route offers, shortest first, or `null` when it offers none a create could choose. */
function quoteDelivery(value: unknown): QuoteDelivery | null {
  if (!isRecord(value)) return null;
  const { windowsSeconds } = value;
  const windows = deliveryWindows(windowsSeconds);
  return windows.length > 0 ? { windowsSeconds: windows } : null;
}

/** Delivery windows in seconds, shortest first: the positive integers of a list, none when it is not one. */
function deliveryWindows(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((window: unknown) => integer(window))
    .filter((window): window is number => window !== null && window > 0)
    .sort((a, b) => a - b);
}

/** A swap quote, with the assets from the request. */
export function toSwapQuote(
  quote: WireSwapQuote,
  from: Asset,
  to: Asset,
  request: { readonly fromAmount?: string | undefined; readonly toAmount?: string | undefined },
): Quote {
  const monero = nativeAsset(CHAINS.monero.id);
  const breakdown = quote.feeBreakdown;
  // Fee lines of zero are left out.
  const inMonero = (type: Fee['type'], value: string | null | undefined, dollars: string | null | undefined): Fee[] => {
    const atomic = value === null || value === undefined ? null : decimalToAtomic(value, 12);
    const zero = (atomic === null || atomic === '0') && (!dollars || compareDecimals(dollars, '0') === 0);
    if (zero) return [];
    return [{ type, amount: atomic !== null && monero ? amountOf(monero, atomic, dollars) : null, usd: usd(dollars) }];
  };
  const fees: Fee[] = breakdown
    ? [
        ...inMonero('wagyu', breakdown.platformFeeXmr, breakdown.platformFeeUsd),
        ...inMonero('wagyu', breakdown.bridgeFlatFeeXmr, breakdown.bridgeFlatFeeUsd),
        ...inMonero('venue', breakdown.hlTakerFeeXmr, breakdown.hlTakerFeeUsd),
        ...inMonero('venue', breakdown.hlSizeRoundingXmr, breakdown.hlSizeRoundingUsd),
      ]
    : [];
  if (quote.integratorFee) {
    fees.push({ type: 'integrator', amount: null, usd: usd(quote.integratorFee.feeAmountUsd) });
  }
  const fromAtomic = quote.fromAmount ?? request.fromAmount;
  if (fromAtomic === null || fromAtomic === undefined) throw new TypeError('the quote states no amount to send');
  const minimumUsd = usd(quote.minDepositUsd);
  const fromUsd = usd(quote.fromAmountUsd);
  const belowMinimum = minimumUsd !== null && fromUsd !== null && compareDecimals(fromUsd, minimumUsd) < 0;
  return {
    from: amountOf(from, fromAtomic, fromUsd),
    to: quote.toAmount && quote.toAmount !== '0' ? amountOf(to, quote.toAmount, quote.toAmountUsd) : null,
    fees,
    // The sum of the lines above, including venue fees (the API's own total leaves them out).
    feeTotalUsd: feeTotal(fees),
    // A fee fraction of 0 without a breakdown means the fee is priced into the rate: no rate is stated.
    feeBps:
      quote.feeFraction === null || quote.feeFraction === undefined || (quote.feeFraction === 0 && !breakdown)
        ? null
        : fractionToBps(quote.feeFraction),
    minimum: null,
    minimumUsd,
    belowMinimum,
    available: true,
    payees: quotePayees(quote.payees, to),
    delivery: quoteDelivery(quote.delivery),
    feeParts: null,
  };
}

/** A bridge quote's flat and percentage fees, in the asset sent: each `null` unless it is an atomic amount. */
function bridgeFeeParts(quote: WireBridgeQuote, sent: Asset): QuoteFeeParts {
  const { flatFeeAtomic, percentFeeAtomic }: WireRecord = quote;
  return { flat: amountIfReadable(sent, flatFeeAtomic), percent: amountIfReadable(sent, percentFeeAtomic) };
}

/** A bridge quote. An asset or direction this SDK version does not know fails the read. */
export function toBridgeQuote(quote: WireBridgeQuote): Quote {
  const { sent, paid } = bridgeSides(quote.asset, bridgeDirection(quote.direction));
  if (!sent || !paid) throw new TypeError(`unknown bridge asset "${quote.asset}"`);
  const fees: Fee[] = quote.feeAtomic ? [{ type: 'wagyu', amount: amountOf(sent, quote.feeAtomic), usd: null }] : [];
  return {
    from: amountOf(sent, quote.grossAtomic),
    to: quote.netAtomic ? amountOf(paid, quote.netAtomic) : null,
    fees,
    feeTotalUsd: null,
    feeBps: quote.feePercent === null || quote.feePercent === undefined ? null : percentToBps(quote.feePercent),
    minimum: amountOf(sent, quote.minimumAtomic),
    minimumUsd: null,
    belowMinimum: quote.belowMinimum,
    available: quote.available ?? true,
    payees: ONE_PAYEE,
    delivery: null,
    feeParts: bridgeFeeParts(quote, sent),
  };
}

/** The swap rules. */
export function toSwapTerms(terms: WireSwapTerms): SwapTerms {
  return {
    depositWindowMinutes: terms.depositWindowMinutes,
    chains: terms.chains.map((chain) => ({
      chainId: chain.chainId,
      depositEnabled: chain.depositEnabled,
      minimumUsd: numberToDecimal(chain.minDepositUsd),
      confirmations: { min: chain.confirmations.min, max: chain.confirmations.max },
    })),
    maxIntegratorFeeBps: percentToBps(terms.integratorFee.maxPercent),
    payoutOptions: payoutOptions(terms.payoutOptions),
  };
}

/**
 * The pairs whose payout may be split or delayed, or `null` when the terms leave them out. An entry whose chains cannot
 * be read is dropped; a count that is not a positive integer reads as one address, as in a quote (`quotePayees`).
 */
function payoutOptions(value: unknown): SwapPayoutOption[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((option: unknown): SwapPayoutOption[] => {
    if (!isRecord(option)) return [];
    const { fromChainId: from, toChainId: to, payees, delivery, toTokens } = option;
    const fromChainId = integer(from);
    const toChainId = integer(to);
    if (fromChainId === null || toChainId === null) return [];
    const { maxCount: count }: WireRecord = isRecord(payees) ? payees : {};
    const maxCount = integer(count);
    return [
      {
        fromChainId,
        toChainId,
        payees: { maxCount: maxCount !== null && maxCount >= 1 ? maxCount : 1 },
        delivery: payoutDelivery(delivery),
        toTokens: payoutTokens(toTokens),
      },
    ];
  });
}

/**
 * The delivery windows of a pair, or `null` when neither one address nor a split may choose one. Split windows left out
 * read as `null` (a split chooses from `windowsSeconds`); stated but not a list, as none.
 */
function payoutDelivery(value: unknown): SwapPayoutDelivery | null {
  if (!isRecord(value)) return null;
  const { windowsSeconds: windows, splitWindowsSeconds: split } = value;
  const windowsSeconds = deliveryWindows(windows);
  const splitWindowsSeconds = split === undefined || split === null ? null : deliveryWindows(split);
  if (windowsSeconds.length === 0 && !splitWindowsSeconds?.length) return null;
  return { windowsSeconds, splitWindowsSeconds };
}

/**
 * The output tokens a pair's split may pay, or `null` when the terms leave them out (any token splits). Stated but
 * unreadable, a field reads as splitting nothing: a split is never offered on a guess. Listed tokens are lower-cased.
 */
function payoutTokens(value: unknown): SwapPayoutTokens | null {
  if (value === undefined || value === null) return null;
  const { native, standardErc20, listed }: WireRecord = isRecord(value) ? value : {};
  return {
    native: native === true,
    standardErc20: standardErc20 === true,
    listed: Array.isArray(listed)
      ? listed.flatMap((token: unknown) => (typeof token === 'string' && token !== '' ? [token.toLowerCase()] : []))
      : [],
  };
}

/**
 * A per-asset table of the bridge terms, keyed by lower-case asset key, each value a decimal string. A value that is
 * neither a non-negative finite number nor a decimal string is left out; so is a key that repeats another in another
 * case (the first one stands).
 */
function perAsset(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const table = new Map<string, string>();
  for (const [key, amount] of Object.entries(value)) {
    const lower = key.trim().toLowerCase();
    const decimal =
      isFiniteNumber(amount) && amount >= 0
        ? numberToDecimal(amount)
        : typeof amount === 'string' && /^\d+(\.\d+)?$/.test(amount)
          ? amount
          : null;
    if (decimal !== null && !table.has(lower)) table.set(lower, decimal);
  }
  // `fromEntries` defines each key as its own property, whatever it is (even `__proto__`).
  return Object.fromEntries(table);
}

/**
 * The bridge's terms: the fee rates, the per-asset tables, and each asset row whose key this SDK version knows, in the
 * API's order, open or closed. A row whose key is not a string is left out; a flag that is not `true` reads as closed.
 * A key the API lists twice is listed twice, each row as stated: never one picked over the other.
 */
export function toBridgeTerms(terms: WireBridgeTerms): BridgeTerms {
  const minimums = perAsset(terms.minimums);
  const withdrawalFlatFees = perAsset(terms.fees.withdrawalFlat);
  const depositFeeBps = fractionToBps(terms.fees.depositFeeRate);
  const withdrawalFeeBps = fractionToBps(terms.fees.withdrawalFeeRate);
  const decimalAmount = (asset: Asset, value: string | undefined): Amount | null =>
    value === undefined ? null : amountOf(asset, decimalToAtomic(value, asset.decimals));
  const rows: unknown = terms.assets ?? [];
  if (!Array.isArray(rows)) {
    throw new TypeError(`the bridge terms state assets that are not a list: ${JSON.stringify(rows)}`);
  }
  const assets = rows.flatMap((row: unknown): BridgeAsset[] => {
    const { key: wireKey, deposit, withdraw }: WireRecord = isRecord(row) ? row : {};
    if (typeof wireKey !== 'string') return [];
    // Keys match in any case: `XMR` is `xmr`.
    const key = wireKey.trim().toLowerCase();
    const known = bridgeAssets(key);
    if (!known) return [];
    const { native, wrapped } = known;
    return [
      {
        key,
        native,
        wrapped,
        deposit: {
          enabled: deposit === true,
          feeBps: depositFeeBps,
          minimum: decimalAmount(native, minimums[key]),
        },
        withdrawal: {
          enabled: withdraw === true,
          feeBps: withdrawalFeeBps,
          flatFee: decimalAmount(native, withdrawalFlatFees[key]),
          minimum: decimalAmount(wrapped, minimums[key]),
        },
      },
    ];
  });
  return { depositFeeBps, withdrawalFeeBps, withdrawalFlatFees, minimums, assets };
}

/** The bridge's assets and their rules, for the assets this SDK version knows that are open in one direction at least. */
export function toBridgeAssets(terms: WireBridgeTerms): BridgeAsset[] {
  // A bridge closed in both directions is not an option: `toBridgeTerms` keeps it.
  return toBridgeTerms(terms).assets.filter((asset) => asset.deposit.enabled || asset.withdrawal.enabled);
}

type WireToken = WireTokenPage['tokens'][number];

/** A token the API can swap. */
function toToken(token: WireToken): Token {
  return {
    chainId: token.chainId,
    token: token.address,
    symbol: token.symbol,
    decimals: token.decimals,
    name: token.name,
    logoUrl: token.logoURI || null,
    priceUsd: token.priceUSD || null,
  };
}

/** A page of tokens; the cursor is the offset of the next page. */
export function toTokenPage(page: WireTokenPage): Page<Token> {
  const next: unknown = page.nextOffset;
  return {
    data: page.tokens.map(toToken),
    nextCursor: typeof next !== 'number' || page.tokens.length === 0 ? null : String(next),
  };
}

/** The chains available for swaps, and the featured tokens. */
export function toSwapAssets(assets: WireSwapAssets): { chains: SwapChain[]; featured: Token[] } {
  const sources = new Set(assets.sourceChainIds);
  const destinations = new Set(assets.destinationChainIds);
  return {
    chains: assets.chains.map((chain) => ({
      chainId: chain.id,
      key: chain.key,
      name: chain.name,
      logoUrl: chain.logoURI || null,
      source: sources.has(chain.id),
      destination: destinations.has(chain.id),
    })),
    featured: assets.featuredTokens.map(toToken),
  };
}

/** A dollar amount rounded to the cent, as a decimal string. */
function cents(value: number): string {
  return roundDecimal(numberToDecimal(value), 2);
}

/** A count the model types as an integer: a wire value that is not one fails the read. */
function count(value: number, name: string): number {
  if (!Number.isSafeInteger(value)) throw new TypeError(`the ${name} is not an integer`);
  return value;
}

/**
 * An address's points: points as exact decimal strings, dollar volumes rounded to the cent. A rank that is not an
 * integer reads as `null`; an order count that is not one fails the read.
 */
export function toPointsBalance(points: WirePoints): PointsBalance {
  return {
    address: points.address,
    total: numberToDecimal(points.wagyu),
    rank: integer(points.rank),
    orderCount: count(points.tradeCount, 'order count'),
    volumeUsd: cents(points.volumeUsd),
    eligibleVolumeUsd: cents(points.eligibleOrderVolumeUsd),
    bonusVolumeUsd: cents(points.bonusVolumeUsd),
    pointsPerUsd: numberToDecimal(points.formula.pointsPerUsd),
    formulaLabel: formulaLabelOf(points.formula),
    lastOrderAt: points.lastOrderAt ?? null,
  };
}

/** The points formula's label, or `null` when it is not a non-empty string. */
function formulaLabelOf(formula: WireRecord): string | null {
  const { label } = formula;
  return text(label);
}

/** The points leaderboard, read like {@link toPointsBalance}. A rank or order count that is not an integer fails it. */
export function toLeaderboard(leaderboard: WireLeaderboard): LeaderboardEntry[] {
  return leaderboard.data.map((entry) => ({
    rank: count(entry.rank, 'rank'),
    address: entry.address,
    total: numberToDecimal(entry.wagyu),
    orderCount: count(entry.tradeCount, 'order count'),
    volumeUsd: cents(entry.volumeUsd),
    eligibleVolumeUsd: cents(entry.eligibleOrderVolumeUsd),
    bonusVolumeUsd: cents(entry.bonusVolumeUsd),
    totalVolume: totalVolumeOf(entry),
    lastOrderAt: entry.lastOrderAt ?? null,
  }));
}

/** A leaderboard row's `totalVolume` as a decimal string, not rounded to the cent; `null` when not a finite number. */
function totalVolumeOf(entry: WireRecord): string | null {
  const { totalVolume } = entry;
  return isFiniteNumber(totalVolume) ? numberToDecimal(totalVolume) : null;
}

/** One side of a recent order. An amount without readable decimals, or not an atomic integer, reads as `null`. */
function recentSide(symbol: string, chainId: unknown, atomic: unknown, decimals: unknown): RecentSide {
  const places = decimalsOf(decimals);
  return {
    symbol,
    chainId: integer(chainId),
    amount: places !== null && isAtomic(atomic) ? { atomic, formatted: formatUnits(atomic, places) } : null,
  };
}

/** Recently completed orders of a public feed. The wire `orderId` is a row key, not an order id: it becomes `key`. */
export function toRecentOrders(list: WireRecentOrderList): RecentOrder[] {
  return list.map((row) => {
    const { status, fromChainId, fromAmount, fromTokenDecimals, toChainId, toAmount, toTokenDecimals }: WireRecord =
      row;
    return {
      key: row.orderId,
      status: oneOf(STATUSES, status),
      from: recentSide(row.from, fromChainId, fromAmount, fromTokenDecimals),
      to: recentSide(row.to, toChainId, toAmount, toTokenDecimals),
      createdAt: row.createdAt ?? null,
      completedAt: row.completedAt ?? null,
    };
  });
}

/**
 * The Monero nodes the API recommends, in its order of priority. A response without a list fails the read; an entry
 * that is not a non-empty string is left out.
 */
export function toNodes(response: WireNodes): string[] {
  const { nodes }: WireRecord = response;
  if (!Array.isArray(nodes)) throw new TypeError('the response states no list of nodes');
  return nodes.flatMap((node: unknown) => {
    const readable = text(node);
    return readable === null ? [] : [readable];
  });
}

/** The refund address the API's answer to `submitRefundAddress` echoes, or `null` when it states none as a string. */
export function toSavedRefundAddress(response: WireRefundAddressAccepted): string | null {
  const { refundAddress }: WireRecord = isRecord(response) ? response : {};
  return text(refundAddress);
}

/** The measured execution times of swap routes, each side as an asset `swaps.quote` takes. */
export function toRouteStats(stats: WireRouteStats): RouteStats {
  return {
    asOf: stats.asOf,
    windowStart: stats.windowStart,
    windowDays: stats.windowDays,
    minimumSamples: stats.minimumSamples,
    routes: stats.routes.map((route) => ({
      from: { chainId: route.fromChainId, token: route.fromToken },
      to: { chainId: route.toChainId, token: route.toToken },
      samples: route.sampleCount,
      medianSeconds: route.medianSeconds ?? null,
    })),
  };
}

type WirePeriod = WireProtocolStats['totals'];

function statsPeriod(period: WirePeriod): StatsPeriod {
  return {
    orders: period.orders,
    completed: period.completed,
    failed: period.failed,
    swaps: period.swaps,
    bridges: period.bridge,
    volumeUsd: cents(period.volumeUsd),
  };
}

/** The protocol's daily statistics, dollar volumes rounded to the cent. Only the freshness of the metadata is read. */
export function toDailyStats(stats: WireProtocolStats): DailyStats {
  return {
    asOf: stats.metadata?.asOf ?? null,
    last24h: statsPeriod(stats.stats24h),
    total: statsPeriod(stats.totals),
    days: stats.daily.map((day) => ({ date: day.date, ...statsPeriod(day) })),
  };
}

/** An order's review, or `null` when the order has none. */
export function toOrderReview(response: WireOrderReview): OrderReview | null {
  const { review } = response;
  return review
    ? {
        speed: review.ratingSpeed,
        rate: review.ratingRate,
        experience: review.ratingExperience,
        comment: review.comment ?? null,
        createdAt: review.createdAt,
      }
    : null;
}

/** The site-wide notice, or `null`. A level this SDK version does not know reads as `null`. */
export function toSiteNotice(response: {
  readonly notice: {
    readonly message: string;
    readonly level: string;
    readonly updatedAt?: string | null;
  } | null;
}): SiteNotice | null {
  const { notice } = response;
  return notice
    ? { message: notice.message, level: oneOf(SITE_NOTICE_LEVELS, notice.level), updatedAt: notice.updatedAt ?? null }
    : null;
}

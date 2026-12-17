// The SDK's public model: one shape for every product, money as exact atomic strings with their asset, rates in basis
// points. adapt.ts converts the API's wire format into these types.

import type { ChainName } from './chains.ts';

/** A token on a chain. `token` identifies it in requests: a contract address, or the chain's native token id. */
export interface Asset {
  /** The chain's id (see `CHAINS`). */
  readonly chainId: number;
  /** The token's contract address, or the chain's native token id. */
  readonly token: string;
  /** The token's symbol, such as `'USDC'`. */
  readonly symbol: string;
  /** How many decimal places the token has: an integer from 0 to 255. */
  readonly decimals: number;
}

/** An exact amount of an asset. */
export interface Amount {
  /** The asset the amount is in. */
  readonly asset: Asset;
  /** In the asset's smallest unit, as an integer string: `'1000000'` for 0.01 BTC. */
  readonly atomic: string;
  /** Human-readable, as a decimal string: `'0.01'`. */
  readonly formatted: string;
  /** The value in US dollars, as a decimal string, when known. */
  readonly usd: string | null;
}

/**
 * An asset as a response names it: its chain and token always, its symbol and decimals when the response states them
 * (`null` otherwise). It names the asset without an amount, so it is there even when no amount is: pass it as `from`
 * or `to` to `wagyu.swaps.quote` (it is an {@link AssetInput}).
 */
export interface AssetRef {
  /** The chain's id (see `CHAINS`). */
  readonly chainId: number;
  /** The token's contract address, or the chain's native token id. */
  readonly token: string;
  /** The token's symbol, such as `'USDC'`, or `null` when the response does not state it. */
  readonly symbol: string | null;
  /** How many decimal places the token has (an integer from 0 to 36), or `null` when not stated or not one. */
  readonly decimals: number | null;
}

/**
 * An asset in a request:
 *
 * - a coin, by its symbol: `'BTC'`, `'XMR'`, `'ETH'` (on Ethereum), `'SOL'`, `'TRX'`, `'BNB'`, `'HYPE'`;
 * - a token on a chain, by symbol or address: `{ chain: 'arbitrum', token: 'USDC' }`, `{ chain: 'ethereum', token: '0x…' }`;
 *   without `token`, the chain's native coin (`{ chain: 'base' }` is ETH on Base). `chain` is a key of `CHAINS` in
 *   either spelling (`'hyperEvm'`, `'hyper_evm'`), the API's chain key (`'hyp'`), or a chain id;
 * - `{ chainId, token }`, so any {@link Asset} or {@link Token} the SDK returned works as is.
 */
export type AssetInput =
  | string
  | { readonly chain: ChainName | (string & {}) | number; readonly token?: string | undefined }
  | { readonly chainId: number; readonly token: string };

/**
 * An amount in a request: a decimal string such as `'0.01'`, or a `bigint` in the asset's smallest unit
 * (`parseUnits('0.01', 8)`, as in viem). Never a `number`: floating point loses precision.
 */
export type AmountInput = string | bigint;

/** The product an order belongs to. */
export type OrderType = 'swap' | 'bridge' | 'coinflip';

/**
 * The order's status. Only `completed` and `refunded` are final: a `failed` or `expired` order can still change when a
 * recovery or a late deposit completes or refunds it.
 */
export type OrderStatus = 'awaiting_deposit' | 'processing' | 'completed' | 'refunded' | 'failed' | 'expired';

/** The step a `processing` order is at: confirming the deposit, routing, trading, sending, refunding, or `paused`. */
export type OrderStage = 'processing' | 'confirming' | 'routing' | 'trading' | 'sending' | 'refunding' | 'paused';

/**
 * What the customer must do for the order to continue:
 *
 * - `refund_address`: give an address for a refund with `wagyu.orders.setRefundAddress` (see `refundRecovery`);
 * - `payout_address`: give a new payout address with `wagyu.orders.setPayoutAddress`;
 * - `coinflip_decision`: a choice about a coinflip offered for the order. No SDK method answers it (not
 *   `setRefundAddress`, not `setPayoutAddress`), and orders created through the SDK never ask for it: send the
 *   customer to the order's page on wagyu.xyz;
 * - `unknown`: an action this SDK version does not know yet. The customer still has to act: show them the order on
 *   wagyu.xyz, or have them contact Wagyu support.
 *
 * A minor release may add actions.
 */
export type NextAction = 'refund_address' | 'payout_address' | 'coinflip_decision' | 'unknown';

/** Something the customer should know about their deposit. */
export interface Notice {
  /**
   * - `below_expected`: less than the quoted amount arrived; `wagyu.orders.continueWithDeposit` continues the order
   *   with the amount that arrived (only for this type).
   * - `below_minimum`: the amount that arrived is under `minimum`: top it up, or it is refunded.
   * - `checking`: the deposit is being checked.
   * - `preparing_refund`: the order is preparing a refund.
   * - `unknown`: a notice this SDK version does not know. Show the customer the order's page on wagyu.xyz, or point
   *   them to Wagyu support; don't act on it.
   *
   * A minor release may add types.
   */
  readonly type: 'below_expected' | 'below_minimum' | 'checking' | 'preparing_refund' | 'unknown';
  /** With `below_minimum`: the smallest deposit accepted, when stated; `null` otherwise. */
  readonly minimum: Amount | null;
}

/** A form of a deposit address (for example a shielded and a transparent form of the same account). */
export interface AddressForm {
  /** The form, such as `shielded` or `transparent`. */
  readonly kind: string;
  /** The address in this form. */
  readonly address: string;
}

/** Where and what to send to start the order. */
export interface Deposit {
  /**
   * The address to send to, or `null` until it is ready (see `wagyu.orders.deposit`). Always `null` on a payee's own
   * read of an order split between several addresses (read with `{ id, recipient }`): the deposit is the payer's.
   */
  readonly address: string | null;
  /** The deposit address in each of its forms, when it has several (for example shielded and transparent). */
  readonly addressForms: readonly AddressForm[];
  /** What to send, or `null` when any amount is accepted (bridge orders) or the read does not show it (a payee's own). */
  readonly amount: Amount | null;
  /** When the deposit window closes. */
  readonly expiresAt: string | null;
  /** Whether a deposit has been seen. */
  readonly observed: boolean;
  /**
   * What has arrived so far, in the deposit asset: `null` until a deposit is seen, or when the asset's decimals are
   * unknown. Less than `amount` means a short deposit: see `notice.type === 'below_expected'`. Always `null` for bridge
   * and coinflip orders, whose reads do not state it.
   */
  readonly arrived: Amount | null;
  /** Confirmations received and required, once the deposit is seen. */
  readonly confirmations: { readonly received: number; readonly required: number } | null;
}

/** The payout recipient. */
export interface Recipient {
  /** The chain the payout is made on, or `null` when this SDK version cannot tell. */
  readonly chainId: number | null;
  /** The payout address. */
  readonly address: string;
}

/**
 * An address an order pays, and what it is paid. Every order pays a list of them: one at the whole of the output
 * (`shareBps` 10,000), or several, each with its share, for an order split between addresses.
 */
export interface Payee extends Recipient {
  /**
   * Its share of the output, in basis points (10,000 is all of it), or `null` when the read does not state it: a
   * payee's own read of a split order shows its own payment, never the order's total, which its share would give away.
   */
  readonly shareBps: number | null;
  /** What the payout paid this address, once it settled; `null` before, or when the asset's decimals are unknown. */
  readonly received: Amount | null;
  /**
   * The transaction that paid this address, once it did: its own when the order pays each address at its own time
   * (a delivery window), otherwise the one that paid them all. `null` until then.
   */
  readonly payout: Transaction | null;
}

/**
 * An order created with a delivery window: its output is paid at a random time between `startSeconds` and
 * `windowSeconds` once the swap has run.
 */
export interface OrderDelivery {
  /** The window the order was created with, in seconds: when it ends. */
  readonly windowSeconds: number;
  /**
   * Where the window starts, in seconds after the swap has run. The windows a route offers do not overlap: each starts
   * where the next-shorter one offered ends, the shortest at 0, so on a route offering `[900, 1800]` the 1800 window
   * starts at 900. `null` when the read does not state it, and on a created order (the create response does not
   * echo it): read the order to see it.
   */
  readonly startSeconds: number | null;
  /**
   * While the payout waits for its time: when it will have been sent by (the end of its window, ISO 8601). `null`
   * before the swap has run and after the payout is sent.
   */
  readonly sendBy: string | null;
}

/** A transaction of an order. */
export interface Transaction {
  /** What the transaction did: the customer's deposit, the payout, or a refund. */
  readonly type: 'deposit' | 'payout' | 'refund';
  /** The chain it is on, or `null` when this SDK version cannot tell. */
  readonly chainId: number | null;
  /** The transaction hash. */
  readonly hash: string;
  /** The transaction on a block explorer, when the SDK knows one for the chain. */
  readonly explorerUrl: string | null;
  /** What it moved, when the order states it. */
  readonly amount: Amount | null;
}

/** A fee charged by Wagyu, an integrator, a network or a trading venue. */
export interface Fee {
  /** Who charges it: Wagyu, the integrator, a network or a trading venue. */
  readonly type: 'wagyu' | 'integrator' | 'network' | 'venue';
  /** The fee in its asset, when known. */
  readonly amount: Amount | null;
  /** The fee in US dollars, as a decimal string, when known. */
  readonly usd: string | null;
}

/**
 * One trade executed for an order on a trading venue. Prices and sizes are decimal strings. A value of a descriptive
 * field (`side`) that this SDK version does not know reads as `null`.
 */
export interface Fill {
  /** The venue's trade id, when stated. */
  readonly id: string | null;
  /** The trade's transaction hash, when stated. */
  readonly hash: string | null;
  /** When the trade happened (ISO 8601). */
  readonly time: string;
  /** Whether the order bought or sold, or `null` for a side this SDK version does not know. */
  readonly side: 'buy' | 'sell' | null;
  /** The price, as a decimal string. */
  readonly price: string;
  /** The size traded, as a decimal string. */
  readonly size: string;
  /** The trade's value (price times size), as a decimal string. */
  readonly value: string;
  /** The venue's fee, as a decimal string, in `feeSymbol`. */
  readonly fee: string;
  /** The asset the fee is paid in. */
  readonly feeSymbol: string;
}

/** A large trade split into timed slices. A `status` or `side` this SDK version does not know reads as `null`. */
export interface Twap {
  /** `running`, `completed` or `failed`, or `null` for a status this SDK version does not know. */
  readonly status: 'running' | 'completed' | 'failed' | null;
  /** Whether the slices buy or sell, or `null` when not stated or unknown to this SDK version. */
  readonly side: 'buy' | 'sell' | null;
  /** How much of the trade is filled, in percent. */
  readonly filledPercent: number;
  /** How many slices have run. */
  readonly slicesCompleted: number;
  /** How many slices the trade is split into. */
  readonly slicesTotal: number;
  /** When the first slice started (ISO 8601). */
  readonly startedAt: string;
  /** When the last slice is expected to complete, when stated. */
  readonly expectedCompleteAt: string | null;
  /** When the last slice completed, once it has. */
  readonly completedAt: string | null;
}

/** How an order was executed on a trading venue. */
export interface Execution {
  /** The trading venue. */
  readonly venue: string;
  /** Whether the fills are all in: `pending`, `complete`, `incomplete`, or `null` when not stated or unknown. */
  readonly status: 'pending' | 'complete' | 'incomplete' | null;
  /** The trades executed so far, newest first: the first page; `wagyu.orders.fills` pages through the rest. */
  readonly fills: readonly Fill[];
  /** Pass to `wagyu.orders.fills` for the next page of fills. */
  readonly nextCursor: string | null;
  /** The trade's timed slices, when it is split. */
  readonly twap: Twap | null;
}

/** One leg of a route through a swap provider. */
export interface RouteLeg {
  /** The swap provider. */
  readonly provider: string;
  /** The provider's tool or bridge for this leg. */
  readonly tool: string;
  /** The chain the leg starts on, when stated. */
  readonly fromChainId: number | null;
  /** The chain the leg ends on, when stated. */
  readonly toChainId: number | null;
  /** The leg's transaction hash, once sent. */
  readonly hash: string | null;
  /**
   * `pending`, `done`, `refunded`, `failed`, `partial` or `unavailable`, or `null` for a status this SDK version does
   * not know.
   */
  readonly status: 'pending' | 'done' | 'refunded' | 'failed' | 'partial' | 'unavailable' | null;
  /** The provider's message about the leg, when stated. */
  readonly message: string | null;
  /** The provider's page for the leg, when stated. */
  readonly trackerUrl: string | null;
}

/**
 * A refund the order needs or is making: the funds the customer sent go back on `chainId`. While `phase` is
 * `address_required`, the order's `nextAction` is `refund_address`: ask the customer for an address on that chain
 * (`suggestedAddress` can prefill the form) and submit it with `wagyu.orders.setRefundAddress`. A minor release may add
 * values to `type` and `phase`; a recovery whose `type` or `phase` this SDK version does not know, or whose asset it
 * cannot read, reads as `null`.
 */
export interface RefundRecovery {
  /**
   * - `wrong_chain`: the deposit arrived on a chain the order does not take; it is returned on that chain.
   * - `source`: the deposit is returned to the customer on the chain it came from.
   * - `table_deposit`: a coinflip table's balance is returned.
   */
  readonly type: 'wrong_chain' | 'source' | 'table_deposit';
  /**
   * - `address_required`: the refund waits for an address (`nextAction === 'refund_address'`).
   * - `requested`: the refund is decided (see `destination`) and waits to be sent.
   * - `in_progress`: the refund is being sent.
   */
  readonly phase: 'address_required' | 'requested' | 'in_progress';
  /** The chain the refund is paid on. A refund address must be an address on this chain. */
  readonly chainId: number;
  /** The symbol of the asset refunded. */
  readonly symbol: string;
  /** The amount refunded, or `null` when the asset's token or decimals are unknown or the amount is malformed. */
  readonly amount: Amount | null;
  /** When the refund was requested, or `null` before. */
  readonly requestedAt: string | null;
  /**
   * An address the order already has on this chain, offered as the prefill while `phase` is `address_required` (for
   * `table_deposit`, the table's payout address), or `null`. An offer only: nothing is sent to it until it is submitted
   * with `wagyu.orders.setRefundAddress`. Never submit it without the customer confirming it.
   */
  readonly suggestedAddress: string | null;
  /**
   * Where the refund goes once that is decided (`requested` or `in_progress`), or `null` before. `source` is
   * `customer` when someone submitted the address, `sender` when the refund returns to the wallet the deposit came
   * from without anyone having to submit one. `null` also when the API states it in a form this version cannot read.
   */
  readonly destination: { readonly address: string; readonly source: 'customer' | 'sender' } | null;
}

/**
 * The Wagyu points an order earns. Each count is a decimal string. A minor release may add statuses; rewards whose
 * status this SDK version does not know, or with a count that is not a number, read as `null`.
 */
export interface Rewards {
  /** `pending` until the order settles, then `earned`, or `not_eligible` when the order earns no points. */
  readonly status: 'pending' | 'earned' | 'not_eligible';
  /** The points, by where they come from. */
  readonly points: {
    /** Points for the order's volume. */
    readonly base: string;
    /** Points from a bonus. */
    readonly bonus: string;
    /** Points granted as compensation, `'0'` when none. */
    readonly compensation: string;
    /** All the points the order earns. */
    readonly total: string;
  };
}

/** Fields shared by orders of every type. */
export interface OrderBase {
  /** The order's id. Not a credential: reading it also needs `sessionId` or `recipient`. */
  readonly id: string;
  /** The product: narrow the order with it to reach `swap`, `bridge` or `coinflip`. */
  readonly type: OrderType;
  /**
   * The order's status, from the state the API shows the customer. A state this SDK version does not know reads as
   * `processing` (with `final: false` and no stage, action or notice): pass `maxWait` to bound a watch.
   */
  readonly status: OrderStatus;
  /** The step a `processing` order is at, or `null` for other statuses and for a state this version does not know. */
  readonly stage: OrderStage | null;
  /** What the customer must do for the order to continue, or `null` when nothing. */
  readonly nextAction: NextAction | null;
  /** Something the customer should know about their deposit, or `null`. */
  readonly notice: Notice | null;
  /**
   * Why the order failed, as the API states it, when `status` is `failed`; `null` otherwise. Show it as a detail, not
   * as the headline: `status`, `stage` and `nextAction` say what the customer sees.
   */
  readonly failureReason: string | null;
  /** `true` only for `completed` and `refunded`: the order will not change again. */
  readonly final: boolean;
  /** Who gets paid: the first of `payees`, or `null` when the order does not state it. */
  readonly recipient: Recipient | null;
  /**
   * Every address the order pays, in order (a position is an index in this list): one for most orders, several for an
   * order split between addresses, none while a coinflip table names no payout address. A payee's own read of a split
   * order lists that payee alone, with `shareBps: null`.
   */
  readonly payees: readonly Payee[];
  /**
   * With `nextAction === 'payout_address'` on an order split between addresses: the position in `payees` of the
   * address that cannot be paid and needs a new one (pass it to `wagyu.orders.setPayoutAddress`). `null` otherwise.
   */
  readonly payoutAddressPosition: number | null;
  /** The delivery window the order was created with, or `null` for an order paid as soon as it can be. */
  readonly delivery: OrderDelivery | null;
  /**
   * Whether the swap order was created with `autoDelete`: if `true`, it is deleted about 10 minutes after it is
   * finished, as `wagyu.orders.delete` would, and reads of it are then refused. Stated only on a read with the order's
   * owner session: `null` on a read with `recipient` (a payee's included), on an archived order, on bridge and coinflip
   * orders, and when the read does not state it.
   */
  readonly autoDelete: boolean | null;
  /** Where a refund goes, when an address was given. */
  readonly refundAddress: string | null;
  /** The refund the order needs or is making, or `null` when none. */
  readonly refundRecovery: RefundRecovery | null;
  /** The Wagyu points the order earns, or `null` when the order does not state them. */
  readonly rewards: Rewards | null;
  /** Where and what to send to start the order. */
  readonly deposit: Deposit;
  /** The order's deposit, payout and refund transactions. */
  readonly transactions: readonly Transaction[];
  /** The fees the order states. */
  readonly fees: readonly Fee[];
  /** The total of `fees` in US dollars, when every fee's dollar value is known. */
  readonly feeTotalUsd: string | null;
  /** When the order was created (ISO 8601), when stated. */
  readonly createdAt: string | null;
  /** When the order last changed (ISO 8601), when stated. */
  readonly updatedAt: string | null;
}

/** A swap of one asset for another, across chains. */
export interface SwapOrder extends OrderBase {
  /** Always `swap`. */
  readonly type: 'swap';
  /** The swap's details. */
  readonly swap: {
    /**
     * What the customer sends, or `null` when the order does not state the asset sent, or the read does not show the
     * amount (a payee's own read of a split order).
     */
    readonly from: Amount | null;
    /**
     * What the customer is expected to receive (on a payee's own read of a split order: what that payee is expected
     * to receive; `quotedTo` and `received` are its own too). Until a deposit arrives, the quote's output for the amount asked; once
     * a deposit of another amount arrives (more or less than asked), the API's estimate for what actually arrived. An
     * estimate until the order completes: then `received` is what was paid.
     */
    readonly to: Amount | null;
    /**
     * The asset the order pays out, as it names it: there even when `to` is `null` because the order states no
     * expected output yet, so check it before paying. `null` only when the order does not name the asset's chain and
     * token. On a payout in another token than quoted, `received` names the token actually paid.
     */
    readonly toAsset: AssetRef | null;
    /**
     * What the original quote promised for the amount asked. Differs from `to` only once a deposit of another amount
     * has arrived: compare `deposit.amount` (asked) with `deposit.arrived`.
     */
    readonly quotedTo: Amount | null;
    /** What the customer received, once completed. */
    readonly received: Amount | null;
    /** The legs of the route through swap providers, when the order took one. */
    readonly route: readonly RouteLeg[];
    /** How the order was executed on a trading venue, when it was. */
    readonly execution: Execution | null;
  };
}

/** A native bridge order: a coin to its wrapped token (`deposit`) or back (`withdraw`). */
export interface BridgeOrder extends OrderBase {
  /** Always `bridge`. */
  readonly type: 'bridge';
  /** The bridge order's details. */
  readonly bridge: {
    /**
     * The bridge asset's key, as listed by `wagyu.bridges.assets()`: lower-case when this SDK version knows it, whatever
     * case the API answers in, so it indexes `BridgeTerms.minimums`; otherwise as the API sent it.
     */
    readonly asset: string;
    /**
     * `deposit`: the coin to its wrapped token; `withdraw`: back. A read with a direction this SDK version does not
     * know fails with `WagyuResponseValidationError`.
     */
    readonly direction: 'deposit' | 'withdraw';
    /** What was sent, once known (`null` for a bridge asset this SDK version does not know). */
    readonly from: Amount | null;
    /** What was paid out, once known (`null` for a bridge asset this SDK version does not know). */
    readonly to: Amount | null;
  };
}

/** A coinflip table. */
export interface CoinflipOrder extends OrderBase {
  /** Always `coinflip`. */
  readonly type: 'coinflip';
  /** The table's details. */
  readonly coinflip: {
    /** The table's asset key. */
    readonly asset: string;
    /** The largest payout the table allows, in US dollars, when stated. */
    readonly maxPayoutUsd: string | null;
  };
}

/** An order of any product. Narrow it with `type`. */
export type Order = SwapOrder | BridgeOrder | CoinflipOrder;

/** An order as returned by `create`, with `sessionId`: the only credential that can act on it. Keep it private. */
export type CreatedOrder = Order & { readonly sessionId: string };

/**
 * An order as `wagyu.orders.setRefundAddress` returns it: the order read back after the write, with the address the
 * API's answer to the write echoed.
 */
export type RefundAddressSetOrder = Order & {
  /**
   * The refund address as the API's answer to the write echoed it: what it saved. `null` when the answer does not state
   * it as a string. `refundAddress` is the order's own, as read back after the write.
   */
  readonly savedRefundAddress: string | null;
};

/**
 * An order in a list, with the fields lists include. Read the order with `wagyu.orders.get` for the rest. A list leaves
 * out an order of a product this SDK version does not know.
 */
export interface OrderSummary {
  /** The order's id. */
  readonly id: string;
  /** The product. */
  readonly type: OrderType;
  /**
   * The order's status: from the row's customer state when the list states it (it can lag `wagyu.orders.get` by about
   * two minutes), otherwise from the list's own status. Act only on an order read with `wagyu.orders.get`.
   */
  readonly status: OrderStatus;
  /** The step a `processing` order is at, or `null` for other statuses and when the list states no customer state. */
  readonly stage: OrderStage | null;
  /** What the customer must do, or `null` when nothing or not stated. Read the order before acting. */
  readonly nextAction: NextAction | null;
  /** Something the customer should know about their deposit, or `null` when nothing or not stated. */
  readonly notice: Notice | null;
  /**
   * Whether money was seen at the deposit address (the list's counterpart of `Order.deposit.observed`), or `null` when
   * the list does not state it. It can turn `false` again if the chain takes an unconfirmed deposit back.
   */
  readonly depositObserved: boolean | null;
  /** `true` only for `completed` and `refunded`. */
  readonly final: boolean;
  /** Who gets paid, when the list states it: the first of `payees`. */
  readonly recipient: Recipient | null;
  /**
   * Every address the order pays, as in {@link OrderBase.payees}. A list states no payout amount for an order paying
   * one address: its payee's `received` is `null` there; `wagyu.orders.get` has it.
   */
  readonly payees: readonly Payee[];
  /** As {@link OrderBase.payoutAddressPosition}, when the list states the customer state. */
  readonly payoutAddressPosition: number | null;
  /** What the customer sends, when the list states its asset. */
  readonly from: Amount | null;
  /**
   * The quote's output for the amount asked, when the list states its asset. Lists don't state revisions: once a
   * deposit of another amount arrives, `wagyu.orders.get` has the revised `swap.to`.
   */
  readonly to: Amount | null;
  /**
   * The asset the order pays out, when the list names its chain and token: there even when `to` is `null` because
   * the row states no expected output.
   */
  readonly toAsset: AssetRef | null;
  /** The deposit and payout transactions the list states, with their explorer links. */
  readonly transactions: readonly Transaction[];
  /** When the deposit window closes, when stated. */
  readonly expiresAt: string | null;
  /** When the order was created (ISO 8601), when stated. */
  readonly createdAt: string | null;
  /** When the order last changed (ISO 8601), when stated. */
  readonly updatedAt: string | null;
}

/** How many addresses an order on a quoted route can split its output between, and the quoted output split. */
export interface QuotePayees {
  /**
   * The most addresses an order on this route may pay now: 1 where it pays one. Offer a split only when it is more
   * than 1, and read it from each quote: it can change.
   */
  readonly maxCount: number;
  /**
   * `to` split by the shares asked (`payeeSharesBps`), in their order: what each address is expected to receive (an
   * estimate, like `to`). `null` when no shares were asked or the output is too small to split.
   */
  readonly expected: readonly Amount[] | null;
}

/** The payout delays a create on a quoted route may choose. */
export interface QuoteDelivery {
  /**
   * The delivery windows, in seconds, shortest first: pass one as `deliveryWindowSeconds` to `wagyu.swaps.create`.
   * They do not overlap: each pays between the one before it and itself, the first from 0, so `[900, 1800]` means
   * 0-15 min and 15-30 min.
   */
  readonly windowsSeconds: readonly number[];
}

/** A price for a swap or a bridge amount, before any funds move. */
export interface Quote {
  /** What is sent. */
  readonly from: Amount;
  /**
   * What arrives, when the quote prices it. Check `belowMinimum` before creating an order: a swap quote under the
   * minimum still prices `to`, but an order for that amount is refunded.
   */
  readonly to: Amount | null;
  /** The fees the quote states. */
  readonly fees: readonly Fee[];
  /** The total of `fees` in US dollars, when every fee has a dollar value. */
  readonly feeTotalUsd: string | null;
  /** The fee rate in basis points (200 is 2%), or `null` when the fee is priced into the rate. */
  readonly feeBps: number | null;
  /** The minimum amount, in the asset sent, when the quote includes it. */
  readonly minimum: Amount | null;
  /** The minimum amount in US dollars, when the quote includes it. */
  readonly minimumUsd: string | null;
  /**
   * Whether the amount is under the minimum. An order for it would be refunded, so raise the amount first. A quote with
   * shares (`payeeSharesBps`) under the split's minimum is refused instead (`amount_below_minimum`, `minAmountUsd`).
   */
  readonly belowMinimum: boolean;
  /**
   * Whether the bridge can take an order of this size right now (its inventory allows it). Always `true` on a swap
   * quote.
   */
  readonly available: boolean;
  /**
   * How many addresses an order on this route can pay, and `to` split by the shares asked. `{ maxCount: 1, expected:
   * null }` on a route that pays one address (and on every bridge quote). With shares asked, `minimumUsd` is the
   * split's minimum: the source chain's minimum divided by the smallest share. A split the route refuses throws (see
   * `WagyuApiError.maxPayees`): no quote without shares is needed first.
   */
  readonly payees: QuotePayees;
  /**
   * The payout delays a create on this route may choose, or `null` when it pays as soon as it can. Toward a token, only
   * on a quote with shares (see {@link SwapPayoutDelivery.splitWindowsSeconds}).
   */
  readonly delivery: QuoteDelivery | null;
  /**
   * A bridge quote's fee in its two parts, as the API states them: the flat fee and the part at the percentage rate
   * (`feeBps`), next to the whole fee in `fees`. `null` on a swap quote, whose fees are in `fees`.
   */
  readonly feeParts: QuoteFeeParts | null;
}

/** A bridge quote's fee in its two parts, each in the asset sent. */
export interface QuoteFeeParts {
  /** The flat fee (a withdrawal's), or `null` when the quote does not state it as an atomic amount. */
  readonly flat: Amount | null;
  /** The fee at the percentage rate (`feeBps`), or `null` when the quote does not state it as an atomic amount. */
  readonly percent: Amount | null;
}

/** A token the API can swap. */
export interface Token extends Asset {
  /** The token's name. */
  readonly name: string;
  /** The token's logo, when the API has one. */
  readonly logoUrl: string | null;
  /** The token's price in US dollars, as a decimal string, when known. */
  readonly priceUsd: string | null;
}

/** A page of a list. Pass `nextCursor` back to get the next page; `null` means this is the last page. */
export interface Page<Item> {
  /** The page's items. */
  readonly data: readonly Item[];
  /** Where the next page starts, or `null` on the last page. */
  readonly nextCursor: string | null;
}

/** A chain available for swaps. */
export interface SwapChain {
  /** The chain's id. */
  readonly chainId: number;
  /** The API's key for the chain, such as `'arb'`. */
  readonly key: string;
  /** The chain's name. */
  readonly name: string;
  /** The chain's logo, when the API has one. */
  readonly logoUrl: string | null;
  /** Whether swaps can send from this chain. */
  readonly source: boolean;
  /** Whether swaps can pay out on this chain. */
  readonly destination: boolean;
}

/** The swap rules that apply before an order is created. */
export interface SwapTerms {
  /** How long a deposit address takes deposits, in minutes. */
  readonly depositWindowMinutes: number;
  /** The rules of each chain. */
  readonly chains: readonly {
    /** The chain's id. */
    readonly chainId: number;
    /** Whether the chain takes deposits now. */
    readonly depositEnabled: boolean;
    /** The smallest deposit, in US dollars. */
    readonly minimumUsd: string;
    /** How many confirmations a deposit needs, depending on its size. */
    readonly confirmations: { readonly min: number; readonly max: number };
  }[];
  /** The maximum integrator fee, in basis points. */
  readonly maxIntegratorFeeBps: number;
  /**
   * Each pair (source chain to output chain) whose payout may be split between several addresses or delayed now,
   * whatever the source token: read it to show those options before any amount is quoted. A pair not listed pays one
   * address as soon as it can. `null` when the API does not state it. On a pair with `toTokens` (XMR to a token), the
   * split and its delay hold only for the tokens named there. The quote on a pair is the one an order is held to: when
   * it says otherwise (the options changed since this read), it wins.
   *
   * @example
   * ```ts
   * const terms = await wagyu.swaps.terms();
   * const option = terms.payoutOptions?.find(
   *   (o) => o.fromChainId === CHAINS.bitcoin.id && o.toChainId === CHAINS.monero.id,
   * );
   * const maxPayees = option?.payees.maxCount ?? 1;
   * ```
   */
  readonly payoutOptions: readonly SwapPayoutOption[] | null;
}

/** What a swap pair may ask of its payout now, as {@link SwapTerms.payoutOptions} states it. */
export interface SwapPayoutOption {
  /** The source chain's id (`CHAINS.<name>.id`). */
  readonly fromChainId: number;
  /** The output chain's id. */
  readonly toChainId: number;
  /**
   * How many addresses an order on this pair may pay now: what a quote on it answers in `payees.maxCount`. With
   * `toTokens`, only for the output tokens it names.
   */
  readonly payees: { readonly maxCount: number };
  /** The delivery windows a create on this pair may choose, or `null` when it pays as soon as it can. */
  readonly delivery: SwapPayoutDelivery | null;
  /**
   * The output tokens a split on this pair may pay, on a pair whose split depends on its output token (today XMR to a
   * token): `payees.maxCount` and `delivery.splitWindowsSeconds` hold for them alone, and any other token of the output
   * chain is paid to one address (a split in it is refused with `reason: 'split_token_unsupported'`). `null`: they hold
   * whatever the output token.
   *
   * @example
   * ```ts
   * const t = option.toTokens; // `to` is the output Asset, on option.toChainId
   * const splits =
   *   !t || (isNativeToken(to.chainId, to.token) ? t.native : t.standardErc20 || t.listed.includes(to.token.toLowerCase()));
   * ```
   */
  readonly toTokens: SwapPayoutTokens | null;
}

/** The payout delays a create on a swap pair may choose, as {@link SwapPayoutOption.delivery} states them. */
export interface SwapPayoutDelivery {
  /**
   * The delivery windows, in seconds, a create paying one address may choose, shortest first: what a quote on the pair
   * answers in `delivery.windowsSeconds`. They do not overlap: each pays between the one before it and itself, the
   * first from 0. Empty when only a split may choose one (see `splitWindowsSeconds`).
   */
  readonly windowsSeconds: readonly number[];
  /**
   * The delivery windows, in seconds, a create may choose only when it splits its output between two addresses or more
   * (each paid at its own time within the window), shortest first, each starting where the one before it ends (the
   * first at 0). Toward a token, a delay exists only with a split:
   * `windowsSeconds` is empty there, and a quote offers `delivery` only with two `payeeSharesBps` or more in a token
   * the route splits. `null` when the API states none: a split then chooses from `windowsSeconds`. Empty: a split may
   * choose none.
   */
  readonly splitWindowsSeconds: readonly number[] | null;
}

/**
 * The output tokens a split on a swap pair may pay, as {@link SwapPayoutOption.toTokens} states them. A token none of
 * these fields names is paid to one address.
 */
export interface SwapPayoutTokens {
  /** Whether the output chain's own coin may be split. */
  readonly native: boolean;
  /**
   * Whether any token of the output chain that answers as a plain ERC-20 may be split, the `listed` ones included. A
   * token that keeps part of each transfer pays its payees short.
   */
  readonly standardErc20: boolean;
  /** Tokens of the output chain known to split, as lower-case contract addresses, whatever `standardErc20` says. */
  readonly listed: readonly string[];
}

/** A bridge asset: its coin, its wrapped token, and the rules in each direction. */
export interface BridgeAsset {
  /** The bridge asset's key, as `wagyu.bridges.quote` and `create` take it. */
  readonly key: string;
  /** The coin. */
  readonly native: Asset;
  /** Its wrapped token on Hyperliquid. */
  readonly wrapped: Asset;
  /** The coin to its wrapped token: whether it is open, its fee in basis points and its minimum, when stated. */
  readonly deposit: { readonly enabled: boolean; readonly feeBps: number; readonly minimum: Amount | null };
  /** The wrapped token back to the coin: whether it is open, its fee in basis points, flat fee and minimum. */
  readonly withdrawal: {
    readonly enabled: boolean;
    readonly feeBps: number;
    readonly flatFee: Amount | null;
    readonly minimum: Amount | null;
  };
}

/**
 * The bridge's terms, as `wagyu.bridges.terms` returns them: the fee rates and minimums the API states, and each asset
 * row it lists whose key this SDK version knows, open or closed. Asset keys are lower-case, as `wagyu.bridges.quote` and
 * `create` take them.
 */
export interface BridgeTerms {
  /** The deposit fee rate, in basis points: the coin to its wrapped token. */
  readonly depositFeeBps: number;
  /** The withdrawal fee rate, in basis points: the wrapped token back to the coin. */
  readonly withdrawalFeeBps: number;
  /**
   * The flat fee on a withdrawal, per asset key, as a decimal string in the coin's units. Lists every key the API
   * states, including assets this SDK version does not know. A key it does not state is absent: check before use.
   */
  readonly withdrawalFlatFees: Readonly<Partial<Record<string, string>>>;
  /**
   * The smallest amount sent, per asset key, as a decimal string in the coin's units: a floor on the gross amount, from
   * which the fees are taken. Lists every key the API states, including assets this SDK version does not know. Empty
   * when the API states no minimums; a key it does not state is absent: check before use.
   */
  readonly minimums: Readonly<Partial<Record<string, string>>>;
  /**
   * Every bridge asset row the API lists whose key this SDK version knows, in its order, including those closed in
   * both directions: read `deposit.enabled` and `withdrawal.enabled` before offering one. Empty when the API lists
   * none. A key the API lists twice is listed twice, as stated. `wagyu.bridges.assets()` lists the open ones only.
   */
  readonly assets: readonly BridgeAsset[];
}

/**
 * An address's Wagyu points balance, as `wagyu.points.get` returns it. Points are decimal strings, exact; dollar
 * amounts are decimal strings rounded to the cent.
 */
export interface PointsBalance {
  /** The address, as the API stores it. */
  readonly address: string;
  /** The points the address has earned. */
  readonly total: string;
  /** The address's place on the leaderboard (1 is first), or `null` when it is not ranked. */
  readonly rank: number | null;
  /** How many orders the address made. */
  readonly orderCount: number;
  /** The volume of those orders, in US dollars, rounded to the cent. */
  readonly volumeUsd: string;
  /** The part of `volumeUsd` that earns points, rounded to the cent. */
  readonly eligibleVolumeUsd: string;
  /** Volume credited by a bonus, in US dollars, rounded to the cent. */
  readonly bonusVolumeUsd: string;
  /** Points earned per US dollar of eligible volume. */
  readonly pointsPerUsd: string;
  /** The points formula's label, as the API words it, or `null` when the response does not state it. */
  readonly formulaLabel: string | null;
  /** When the address's last order was made, or `null`. */
  readonly lastOrderAt: string | null;
}

/**
 * A row of the points leaderboard, as `wagyu.points.leaderboard` returns it. Its fields read as in
 * {@link PointsBalance}: points are exact decimal strings, dollar amounts are decimal strings rounded to the cent.
 */
export interface LeaderboardEntry {
  /** The address's place on the leaderboard (1 is first). */
  readonly rank: number;
  /** The address, as the API stores it. */
  readonly address: string;
  /** The points the address has earned. */
  readonly total: string;
  /** How many orders the address made. */
  readonly orderCount: number;
  /** The volume of those orders, in US dollars, rounded to the cent. */
  readonly volumeUsd: string;
  /** The part of `volumeUsd` that earns points, rounded to the cent. */
  readonly eligibleVolumeUsd: string;
  /** Volume credited by a bonus, in US dollars, rounded to the cent. */
  readonly bonusVolumeUsd: string;
  /**
   * The row's `totalVolume` as a decimal string, not rounded to the cent, or `null` when the row does not state a
   * number. It is read as a JavaScript number, so a value beyond 2^53 or with more than about 15 significant digits may
   * lose precision. The API does not document its unit: do not take it for `volumeUsd`.
   */
  readonly totalVolume: string | null;
  /** When the address's last order was made, or `null`. */
  readonly lastOrderAt: string | null;
}

/** One side of a {@link RecentOrder}: the asset by its symbol, with its chain and amount when the row states them. */
export interface RecentSide {
  /** The asset's symbol, such as `'BTC'`. Rows state no token address, so this is not an {@link Asset}. */
  readonly symbol: string;
  /** The chain, or `null` when the row does not state it. */
  readonly chainId: number | null;
  /** The amount, or `null` when the row states no amount or no decimals. */
  readonly amount: {
    /** In the asset's smallest unit, as an integer string. */
    readonly atomic: string;
    /** Human-readable, as a decimal string. */
    readonly formatted: string;
  } | null;
}

/** A recently completed swap or bridge order, as the public feeds list it. It names no customer and opens no order. */
export interface RecentOrder {
  /** Opaque row key, stable across polls: use it to tell rows apart. Not an order id: it opens no order. */
  readonly key: string;
  /**
   * The row's status, as the feed states it: `completed` today, the only status the feeds list. `null` for a status
   * this SDK version does not know.
   */
  readonly status: OrderStatus | null;
  /** What was sent. */
  readonly from: RecentSide;
  /** What was paid out. */
  readonly to: RecentSide;
  /** When the order was created (ISO 8601), when stated. */
  readonly createdAt: string | null;
  /** When the order completed (ISO 8601), when stated. */
  readonly completedAt: string | null;
}

/** How long one swap route took over the window of {@link RouteStats}. */
export interface RouteStat {
  /** The asset sent. Pass it as `from` to `wagyu.swaps.quote`. */
  readonly from: { readonly chainId: number; readonly token: string };
  /** The asset paid out. Pass it as `to` to `wagyu.swaps.quote`. */
  readonly to: { readonly chainId: number; readonly token: string };
  /** How many completed orders the median is taken over. */
  readonly samples: number;
  /**
   * The median seconds from the detected deposit to the order's last processing step, or `null` with fewer than
   * `minimumSamples` orders. It leaves out the time before the deposit is detected and the time until the payout is
   * spendable in a wallet.
   */
  readonly medianSeconds: number | null;
}

/** Measured execution times of swap routes, as `wagyu.swaps.routeStats` returns them. */
export interface RouteStats {
  /** When the statistics were computed (ISO 8601). */
  readonly asOf: string;
  /** The start of the window (ISO 8601): orders completed since then count. */
  readonly windowStart: string;
  /** How many days the window spans. */
  readonly windowDays: number;
  /** The fewest orders a route needs for a median. */
  readonly minimumSamples: number;
  /** Each route with orders in the window. */
  readonly routes: readonly RouteStat[];
}

/** Order counts and volume over a period. Orders count on the UTC day they were created. */
export interface StatsPeriod {
  /** Orders created. */
  readonly orders: number;
  /** Of those, the orders that completed. */
  readonly completed: number;
  /** Of those, the orders that failed. */
  readonly failed: number;
  /** Swap orders. */
  readonly swaps: number;
  /** Bridge orders. */
  readonly bridges: number;
  /** The volume in US dollars, as a decimal string rounded to the cent. */
  readonly volumeUsd: string;
}

/** The protocol's daily statistics, as `wagyu.stats.daily` returns them. */
export interface DailyStats {
  /** When the statistics were computed (ISO 8601), when stated. */
  readonly asOf: string | null;
  /** The last 24 hours. */
  readonly last24h: StatsPeriod;
  /** Every order since the start. */
  readonly total: StatsPeriod;
  /** One entry per day of the window asked for, each with its UTC date (`YYYY-MM-DD`). */
  readonly days: readonly (StatsPeriod & { readonly date: string })[];
}

/** The customer's review of an order, as `wagyu.orders.review` returns it. Ratings run from 1 (worst) to 5 (best). */
export interface OrderReview {
  /** How fast the order settled. */
  readonly speed: number;
  /** How good the rate felt. */
  readonly rate: number;
  /** The overall experience. */
  readonly experience: number;
  /** The customer's own words, or `null`. */
  readonly comment: string | null;
  /** When the review was submitted (ISO 8601). */
  readonly createdAt: string;
}

/** A site-wide notice to display in an interface. */
export interface SiteNotice {
  /** One line to show, as written by Wagyu. */
  readonly message: string;
  /** `info`, `warning` (degraded) or `outage`, or `null` for a level this SDK version does not know. */
  readonly level: 'info' | 'warning' | 'outage' | null;
  /** When the message last changed (ISO 8601), when stated. */
  readonly updatedAt: string | null;
}

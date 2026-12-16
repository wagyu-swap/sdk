/**
 * The TypeScript SDK for the Wagyu API: cross-chain swaps and the native bridge, with one order model for every
 * product, exact amounts, typed errors and the API's own address validation.
 *
 * @packageDocumentation
 */

export type { OrderAccess, OrderRef, OwnedOrderRef, OwnerAccess } from './access.ts';
export {
  addressExposure,
  detectAddressFamily,
  isAddress,
  isAddressForChain,
  isBitcoinAddress,
  isEvmAddress,
  isMoneroAddress,
  isSolanaAddress,
  isSuiAddress,
  isTronAddress,
  isZcashAddress,
  type MoneroAddressKind,
  moneroAddressKind,
  normalizeAddress,
  sameAddress,
  type ZcashAddressKind,
  zcashAddressKind,
} from './addresses/index.ts';
export {
  type AddressFamily,
  CHAINS,
  type Chain,
  type ChainName,
  chainById,
  isNativeToken,
  transactionUrl,
} from './chains.ts';
export { type RawClient, Wagyu } from './client.ts';
export {
  docsUrl,
  isApiErrorCode,
  isWagyuApiError,
  WagyuApiError,
  WagyuConnectionError,
  WagyuDepositAddressError,
  WagyuError,
  WagyuReadBackError,
  WagyuResponseValidationError,
  WagyuTimeoutError,
  WagyuTokenError,
} from './errors.ts';
export { API_ERROR_CODES, type ApiErrorCode, DEFAULT_BASE_URL } from './generated/operations.ts';
export type * from './model.ts';
export { equalShares } from './payees.ts';
export type {
  BridgeCreateRequest,
  BridgeQuoteRequest,
  Bridges,
  ListQuery,
  Nodes,
  OrderListQuery,
  OrderReviewInput,
  Orders,
  PagePromise,
  PayeeShare,
  PayoutAddressOptions,
  Points,
  SplitSwapCreateRequest,
  Stats,
  SwapCreateRequest,
  SwapQuoteRequest,
  Swaps,
  TokenQuery,
} from './resources.ts';
export type { Call, Logger, LogLevel, OperationId, RequestOptions, WagyuOptions } from './transport.ts';
export { formatUnits, parseUnits } from './units.ts';
export { MIN_POLL_INTERVAL, type WaitOptions, type WatchOptions } from './watch.ts';

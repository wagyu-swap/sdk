import type { Call } from './transport.ts';

/**
 * Proof that the caller may read an order: the owner `sessionId` returned when the order was created, or the order's
 * exact `recipient` address (read-only). An order id alone is not a credential.
 */
export type OrderAccess = { readonly sessionId: string } | { readonly recipient: string };

/** The owner session returned when the order was created: the only credential that can act on the order. */
export interface OwnerAccess {
  readonly sessionId: string;
}

/**
 * An order and the proof to read it: the order returned by `create` (it carries `sessionId`), `{ id, sessionId }`, or
 * `{ id, recipient }` (read-only).
 */
export type OrderRef = { readonly id: string } & OrderAccess;

/** An order and its owner session: the order returned by `create`, or `{ id, sessionId }`. */
export interface OwnedOrderRef extends OwnerAccess {
  readonly id: string;
}

/** The header or query parameter that carries the proof of access. */
export function accessCall(access: OrderAccess): Pick<Call, 'sessionId' | 'query'> {
  if ('sessionId' in access && typeof access.sessionId === 'string') return { sessionId: access.sessionId };
  if ('recipient' in access && typeof access.recipient === 'string') return { query: { verify: access.recipient } };
  throw new TypeError(
    'pass the order returned by create (it carries sessionId), { id, sessionId }, or { id, recipient } to read it',
  );
}

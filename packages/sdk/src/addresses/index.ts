// Address validation: the same checks the API runs on a destination or refund address, checksums included, for every
// chain it supports.

import { findChain } from '../assets.ts';
import type { AddressFamily, ChainName } from '../chains.ts';
import {
  canonicalTronAddress,
  isBitcoinAddress,
  isEvmAddress,
  isSolanaAddress,
  isSuiAddress,
  isTronAddress,
} from './families.ts';
import { isMoneroAddress } from './monero.ts';
import { canonicalZcashAddress, sameZcashAddress, zcashAddressKind, zcashExposure } from './zcash.ts';

export { isBitcoinAddress, isEvmAddress, isSolanaAddress, isSuiAddress, isTronAddress } from './families.ts';
export { isMoneroAddress, type MoneroAddressKind, moneroAddressKind } from './monero.ts';
export { type ZcashAddressKind, zcashAddressKind } from './zcash.ts';

/**
 * Whether the API can pay this Zcash address: unified, Sapling or transparent. A TEX address (`tex1…`, ZIP 320) is
 * valid Zcash but refused as a destination, because it only accepts funds from transparent sources.
 */
export function isZcashAddress(address: string): boolean {
  const kind = zcashAddressKind(address);
  return kind !== undefined && kind !== 'tex';
}

/**
 * Addresses nobody can be paid at, which the API refuses as a payout or refund address even though their format is
 * valid: burn addresses, and the addresses of private key 1, which sweeper bots empty as soon as funds land. Written as
 * {@link normalizeAddress} spells them.
 */
const UNPAYABLE: Readonly<Partial<Record<AddressFamily, ReadonlySet<string>>>> = {
  evm: new Set([
    '0x0000000000000000000000000000000000000000',
    '0x000000000000000000000000000000000000dead',
    '0xdead000000000000000042069420694206942069',
    '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
  ]),
  bitcoin: new Set([
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH',
    '1EHNa6Q4Jz2uvNExL497mE43ikXhwF6kZm',
  ]),
  solana: new Set(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']),
  tron: new Set(['T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb']),
};

/**
 * Whether the API accepts this address as a payout or refund address on a chain of this family: the format and
 * checksum, and not an address nobody can be paid at (a burn address, for example). The address is checked exactly as
 * given: trim user input first.
 *
 * @example
 * ```ts
 * isAddress('monero', '4…'); // checksum and keys checked
 * isAddress('evm', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'); // true
 * isAddress('evm', '0x000000000000000000000000000000000000dEaD'); // false: a burn address
 * ```
 */
export function isAddress(family: AddressFamily, address: string): boolean {
  return hasFormat(family, address) && !UNPAYABLE[family]?.has(normalizeAddress(family, address));
}

/** Whether the address has this family's format, checksum included. `false` for a family this SDK does not know. */
function hasFormat(family: AddressFamily, address: string): boolean {
  switch (family) {
    case 'monero':
      return isMoneroAddress(address);
    case 'zcash':
      return isZcashAddress(address);
    case 'bitcoin':
      return isBitcoinAddress(address);
    case 'evm':
      return isEvmAddress(address);
    case 'solana':
      return isSolanaAddress(address);
    case 'tron':
      return isTronAddress(address);
    case 'sui':
      return isSuiAddress(address);
    default:
      return false;
  }
}

/**
 * Whether the API accepts this address as a payout or refund address on this chain. The chain is named as in a
 * request: a key of `CHAINS`, the API's key, or a chain id. `false` for a chain this SDK version does not know.
 *
 * @example
 * ```ts
 * if (!isAddressForChain('monero', input)) throw new Error('Not a Monero address');
 * isAddressForChain(order.refundRecovery.chainId, address); // the refund address an order asks for
 * ```
 */
export function isAddressForChain(chain: ChainName | (string & {}) | number, address: string): boolean {
  const family = findChain(chain)?.addressFamily;
  return family !== undefined && isAddress(family, address);
}

/**
 * The family whose format a pasted address has, or `undefined` when it matches none. Useful for forms that accept an
 * address before the chain is chosen. Like {@link isAddress}, it reads the address exactly as given.
 *
 * @example
 * ```ts
 * detectAddressFamily('bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'); // 'bitcoin'
 * ```
 */
export function detectAddressFamily(address: string): AddressFamily | undefined {
  const order: readonly AddressFamily[] = ['evm', 'sui', 'tron', 'bitcoin', 'zcash', 'monero', 'solana'];
  // Order matters: a Solana address is any 32-byte base58 string, so it is tried last.
  return order.find((family) => hasFormat(family, address));
}

/**
 * A canonical spelling of an address, for comparing and storing: trimmed, EVM, Sui and SegWit Bitcoin addresses in
 * lowercase, Tron in base58, Zcash bech32 kinds in lowercase. Base58 addresses are case-sensitive and keep their case.
 */
export function normalizeAddress(family: AddressFamily, address: string): string {
  const value = address.trim();
  if (family === 'evm' || family === 'sui' || (family === 'bitcoin' && /^bc1/i.test(value))) return value.toLowerCase();
  if (family === 'tron') return canonicalTronAddress(value);
  if (family === 'zcash') return canonicalZcashAddress(value);
  return value;
}

/**
 * Whether two addresses of a family are the same destination. Zcash compares receivers, not strings: a unified address
 * matches the bare spelling of any receiver it contains.
 */
export function sameAddress(family: AddressFamily, left: string, right: string): boolean {
  if (family === 'zcash') return sameZcashAddress(left, right);
  return normalizeAddress(family, left) === normalizeAddress(family, right);
}

/**
 * What paying this address reveals on chain, where the chain offers a choice: Zcash's `shielded` (unified, Sapling) or
 * `transparent` (`t1…`, `t3…`). `undefined` for every other family, and for a string that is not a payable address.
 */
export function addressExposure(family: AddressFamily, address: string): 'shielded' | 'transparent' | undefined {
  return family === 'zcash' ? zcashExposure(address) : undefined;
}

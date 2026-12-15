// Bitcoin, EVM, Solana, Tron and Sui mainnet addresses.
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58, base58check, bech32, bech32m, hex } from '@scure/base';

const P2PKH_VERSION = 0x00;
const P2SH_VERSION = 0x05;

/**
 * A Bitcoin mainnet address: legacy `1…` (P2PKH), `3…` (P2SH), `bc1q…` (SegWit v0, P2WPKH or P2WSH) or `bc1p…`
 * (Taproot). Future witness versions are refused: no wallet can pay them yet.
 */
export function isBitcoinAddress(address: string): boolean {
  if (/^bc1/i.test(address)) {
    const v0 = bech32.decodeUnsafe(address);
    if (v0) {
      const program = v0.words[0] === 0 ? bech32.fromWordsUnsafe(v0.words.slice(1)) : undefined;
      return v0.prefix === 'bc' && (program?.length === 20 || program?.length === 32);
    }
    const v1 = bech32m.decodeUnsafe(address);
    const program = v1?.words[0] === 1 ? bech32m.fromWordsUnsafe(v1.words.slice(1)) : undefined;
    return v1?.prefix === 'bc' && program?.length === 32;
  }
  try {
    const payload = base58check(sha256).decode(address);
    return payload.length === 21 && (payload[0] === P2PKH_VERSION || payload[0] === P2SH_VERSION);
  } catch {
    return false;
  }
}

/**
 * An EVM address: `0x` and 40 hex digits. A mixed-case address must carry a valid EIP-55 checksum; an all-lowercase or
 * all-uppercase one carries none and is accepted. The zero address is refused: whatever is sent to it is lost.
 */
export function isEvmAddress(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || /^0x0{40}$/.test(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  const digest = hex.encode(keccak_256(new TextEncoder().encode(body.toLowerCase())));
  return [...body].every((char, index) =>
    /\d/.test(char) ? true : Number.parseInt(digest.charAt(index), 16) >= 8 === (char === char.toUpperCase()),
  );
}

/** A Solana address: a base58 32-byte public key. */
export function isSolanaAddress(address: string): boolean {
  try {
    return base58.decode(address).length === 32;
  } catch {
    return false;
  }
}

/** A Tron address: base58check of the `0x41` network byte and a 20-byte account (`T…`). */
export function isTronAddress(address: string): boolean {
  try {
    const payload = base58check(sha256).decode(address);
    return payload.length === 21 && payload[0] === 0x41;
  } catch {
    return false;
  }
}

/**
 * Tron's node API writes an address as 21-byte hex (`41…`); wallets write it in base58 (`T…`). Converts the hex form to
 * base58 and returns anything else unchanged.
 */
export function canonicalTronAddress(address: string): string {
  const value = address.trim();
  return /^41[0-9a-fA-F]{40}$/.test(value) ? base58check(sha256).encode(hex.decode(value.toLowerCase())) : value;
}

/**
 * A Sui address: `0x` and 64 hex digits. The short forms Sui itself expands (`0x2` is `0x00…02`) are refused, because a
 * truncated paste would be someone else's valid address. The zero address is refused too.
 */
export function isSuiAddress(address: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(address) && !/^0x0{64}$/.test(address);
}

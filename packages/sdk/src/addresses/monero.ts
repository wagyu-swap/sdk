// Monero mainnet addresses: standard (`4…`), subaddress (`8…`) and integrated (`4…`, 106 characters).
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DIGITS: ReadonlyMap<string, bigint> = new Map([...ALPHABET].map((char, index) => [char, BigInt(index)]));

/** Monero base58 encodes 8-byte blocks as 11 characters; the last block is shorter. Characters → bytes. */
const BLOCK_BYTES: ReadonlyMap<number, number> = new Map([
  [2, 1],
  [3, 2],
  [5, 3],
  [6, 4],
  [7, 5],
  [9, 6],
  [10, 7],
  [11, 8],
]);

const STANDARD = 18;
const INTEGRATED = 19;
const SUBADDRESS = 42;

/**
 * One block is a base-58 number written into a fixed byte width. This is not Bitcoin's base58, which turns each leading
 * `1` into a zero byte and so reads a block that starts with `1` one byte too long.
 */
function decodeBlock(block: string, size: number): Uint8Array {
  let value = 0n;
  for (const char of block) {
    const digit = DIGITS.get(char);
    if (digit === undefined) throw new Error('not a Monero base58 character');
    value = value * 58n + digit;
  }
  if (value >> BigInt(8 * size) !== 0n) throw new Error('Monero base58 block overflows its width');
  const bytes = new Uint8Array(size);
  for (let index = size - 1; index >= 0; index -= 1) {
    bytes[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

function decode(address: string): Uint8Array {
  const length = address.length === 95 ? 69 : address.length === 106 ? 77 : 0;
  if (length === 0) throw new Error('not a Monero address length');
  const bytes = new Uint8Array(length);
  let read = 0;
  let written = 0;
  while (read < address.length) {
    const characters = Math.min(11, address.length - read);
    const size = BLOCK_BYTES.get(characters);
    if (size === undefined) throw new Error('not a Monero base58 block');
    bytes.set(decodeBlock(address.slice(read, read + characters), size), written);
    read += characters;
    written += size;
  }
  return bytes;
}

/**
 * What a Monero address is: a `standard` address, a `subaddress`, or an `integrated` address (a standard address with
 * a payment id, which can only be paid alone: an order split between addresses refuses it).
 */
export type MoneroAddressKind = 'standard' | 'subaddress' | 'integrated';

const KINDS: ReadonlyMap<number, MoneroAddressKind> = new Map([
  [STANDARD, 'standard'],
  [SUBADDRESS, 'subaddress'],
  [INTEGRATED, 'integrated'],
]);

/**
 * The kind of a Monero mainnet address, or `undefined` when it is not one. Valid means the network byte, both public
 * keys as valid ed25519 points, and the keccak checksum: the checksum catches a typo; the point checks catch a string
 * built by hand to carry a valid checksum.
 *
 * @example
 * ```ts
 * if (moneroAddressKind(address) === 'integrated') throw new Error('an integrated address can only be paid alone');
 * ```
 */
export function moneroAddressKind(address: string): MoneroAddressKind | undefined {
  try {
    const bytes = decode(address);
    const prefix = bytes[0];
    if (bytes.length === 69 ? prefix !== STANDARD && prefix !== SUBADDRESS : prefix !== INTEGRATED) return undefined;
    for (const key of [bytes.subarray(1, 33), bytes.subarray(33, 65)]) {
      const point = ed25519.Point.fromBytes(key);
      if (point.isSmallOrder() || !point.isTorsionFree()) return undefined;
    }
    const checksum = keccak_256(bytes.subarray(0, -4));
    const valid = bytes.subarray(-4).every((byte, index) => byte === checksum[index]);
    return valid && prefix !== undefined ? KINDS.get(prefix) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this is a Monero mainnet address of any kind (see {@link moneroAddressKind}). */
export function isMoneroAddress(address: string): boolean {
  return moneroAddressKind(address) !== undefined;
}

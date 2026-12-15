// Zcash mainnet addresses (ZIP 316, ZIP 320): unified `u1…`, Sapling `zs1…`, transparent `t1…`/`t3…` and TEX `tex1…`.
//
// Everything the protocol lets a decoder check from the string is checked: checksums, the F4Jumble padding, canonical
// compactSize, ascending distinct typecodes, receiver widths, at least one shielded receiver, and the MUST-understand
// metadata range. Curve membership of a shielded receiver is not: the wallet that builds the payment checks it.
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58check, bech32, bech32m } from '@scure/base';

/** The kinds of Zcash mainnet address. */
export type ZcashAddressKind = 'unified' | 'sapling' | 'transparent' | 'tex';

type Receiver = 'p2pkh' | 'p2sh' | 'sapling' | 'orchard';

type Decoded =
  | { readonly kind: 'unified'; readonly receivers: Partial<Record<Receiver, Uint8Array>> }
  | { readonly kind: 'sapling'; readonly raw: Uint8Array }
  | { readonly kind: 'transparent'; readonly receiver: 'p2pkh' | 'p2sh'; readonly hash: Uint8Array }
  | { readonly kind: 'tex'; readonly hash: Uint8Array };

const P2PKH_PREFIX: readonly [number, number] = [0x1c, 0xb8];
const P2SH_PREFIX: readonly [number, number] = [0x1c, 0xbd];
const SHIELDED_RECEIVER_BYTES = 43;
const TRANSPARENT_HASH_BYTES = 20;
const RECEIVER_BY_TYPECODE: ReadonlyMap<number, readonly [Receiver, number]> = new Map([
  [0x00, ['p2pkh', TRANSPARENT_HASH_BYTES]],
  [0x01, ['p2sh', TRANSPARENT_HASH_BYTES]],
  [0x02, ['sapling', SHIELDED_RECEIVER_BYTES]],
  [0x03, ['orchard', SHIELDED_RECEIVER_BYTES]],
]);
const MUST_UNDERSTAND_MIN = 0xe0;
const MUST_UNDERSTAND_MAX = 0xfc;
const MAX_COMPACT_FIELD = 0x0200_0000;

// F4Jumble (ZIP 316): a four-round Feistel over BLAKE2b. Any changed character scrambles the whole payload, so a typo
// never lands on a sibling address.
const HASH_BYTES = 64;
const F4JUMBLE_MIN = 38;
const F4JUMBLE_MAX = (2 ** 16 + 1) * HASH_BYTES;

function personalization(prefix: string, round: number, block: number): Uint8Array {
  const out = new Uint8Array(16);
  out.set(new TextEncoder().encode(prefix), 0);
  out[13] = round;
  out[14] = block & 0xff;
  out[15] = (block >>> 8) & 0xff;
  return out;
}

function xorInto(target: Uint8Array, mask: Uint8Array): Uint8Array {
  for (const [index, byte] of target.entries()) target[index] = byte ^ (mask[index] ?? 0);
  return target;
}

function roundH(round: number, input: Uint8Array, length: number): Uint8Array {
  return blake2b(input, { dkLen: length, personalization: personalization('UA_F4Jumble_H', round, 0) });
}

function roundG(round: number, input: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let block = 0; block * HASH_BYTES < length; block += 1) {
    const digest = blake2b(input, {
      dkLen: HASH_BYTES,
      personalization: personalization('UA_F4Jumble_G', round, block),
    });
    out.set(digest.subarray(0, Math.min(HASH_BYTES, length - block * HASH_BYTES)), block * HASH_BYTES);
  }
  return out;
}

function split(message: Uint8Array): readonly [left: number, right: number] {
  if (message.length < F4JUMBLE_MIN || message.length > F4JUMBLE_MAX) {
    throw new RangeError(`F4Jumble input of ${message.length} bytes is outside [${F4JUMBLE_MIN}, ${F4JUMBLE_MAX}]`);
  }
  const left = Math.min(HASH_BYTES, Math.floor(message.length / 2));
  return [left, message.length - left];
}

/** ZIP 316 F4Jumble. Exported for the reference-vector tests. */
export function f4jumble(message: Uint8Array): Uint8Array {
  const [left, right] = split(message);
  const x = xorInto(message.slice(left), roundG(0, message.slice(0, left), right));
  const y = xorInto(message.slice(0, left), roundH(0, x, left));
  const d = xorInto(x, roundG(1, y, right));
  const c = xorInto(y, roundH(1, d, left));
  const out = new Uint8Array(message.length);
  out.set(c, 0);
  out.set(d, left);
  return out;
}

/** The inverse of {@link f4jumble}. */
function f4jumbleInverse(jumbled: Uint8Array): Uint8Array {
  const [left, right] = split(jumbled);
  const y = xorInto(jumbled.slice(0, left), roundH(1, jumbled.slice(left), left));
  const x = xorInto(jumbled.slice(left), roundG(1, y, right));
  const a = xorInto(y, roundH(0, x, left));
  const b = xorInto(x, roundG(0, a, right));
  const out = new Uint8Array(jumbled.length);
  out.set(a, 0);
  out.set(b, left);
  return out;
}

/** Bitcoin compactSize, canonical form only. */
function readCompactSize(bytes: Uint8Array, offset: number): readonly [value: number, next: number] {
  const first = bytes[offset];
  if (first === undefined) throw new Error('unified address item truncated');
  if (first < 253) return [first, offset + 1];
  const width = first === 253 ? 2 : first === 254 ? 4 : 8;
  if (offset + 1 + width > bytes.length) throw new Error('unified address item truncated');
  let value = 0n;
  for (const byte of bytes.slice(offset + 1, offset + 1 + width).reverse()) value = (value << 8n) | BigInt(byte);
  const minimum = width === 2 ? 253n : width === 4 ? 0x1_0000n : 0x1_0000_0000n;
  if (value < minimum) throw new Error('unified address item uses a non-canonical compactSize');
  if (value > BigInt(MAX_COMPACT_FIELD)) throw new Error('unified address field exceeds the ZIP 316 bound');
  return [Number(value), offset + 1 + width];
}

function parseItems(raw: Uint8Array): Partial<Record<Receiver, Uint8Array>> {
  const receivers: Partial<Record<Receiver, Uint8Array>> = {};
  let offset = 0;
  let previous = -1;
  while (offset < raw.length) {
    const [typecode, afterTypecode] = readCompactSize(raw, offset);
    const [length, start] = readCompactSize(raw, afterTypecode);
    const end = start + length;
    if (end > raw.length) throw new Error('unified address item truncated');
    if (typecode <= previous) throw new Error('unified address items are not in ascending, distinct typecode order');
    previous = typecode;
    const receiver = RECEIVER_BY_TYPECODE.get(typecode);
    if (receiver) {
      const [name, width] = receiver;
      if (length !== width) throw new Error(`unified address ${name} receiver has the wrong width`);
      receivers[name] = raw.slice(start, end);
    } else if (typecode >= MUST_UNDERSTAND_MIN && typecode <= MUST_UNDERSTAND_MAX) {
      throw new Error('unified address carries MUST-understand metadata this decoder does not implement');
    }
    // Any other typecode is a receiver or metadata newer than this decoder: ZIP 316 says to ignore it.
    offset = end;
  }
  if (receivers.p2pkh && receivers.p2sh) throw new Error('unified address carries both transparent receiver types');
  if (!receivers.sapling && !receivers.orchard) throw new Error('unified address carries no shielded receiver');
  return receivers;
}

function bech32Payload(codec: typeof bech32, address: string, hrp: string): Uint8Array {
  // No length limit: a unified address with every receiver is far longer than bech32's usual 90 characters.
  const decoded = codec.decode(address, false);
  if (decoded.prefix !== hrp) throw new Error(`human-readable part ${decoded.prefix} is not mainnet ${hrp}`);
  return codec.fromWords(decoded.words);
}

function decodeZcash(address: string): Decoded {
  if (address.startsWith('u1')) {
    const raw = f4jumbleInverse(bech32Payload(bech32m, address, 'u'));
    const padding = raw.slice(-16);
    if (padding[0] !== 0x75 || padding.subarray(1).some((byte) => byte !== 0)) {
      throw new Error('unified address padding does not match its human-readable part');
    }
    return { kind: 'unified', receivers: parseItems(raw.slice(0, -16)) };
  }
  if (address.startsWith('zs1')) {
    const raw = bech32Payload(bech32, address, 'zs');
    if (raw.length !== SHIELDED_RECEIVER_BYTES) throw new Error('Sapling address has the wrong width');
    return { kind: 'sapling', raw };
  }
  if (address.startsWith('tex1')) {
    const hash = bech32Payload(bech32m, address, 'tex');
    if (hash.length !== TRANSPARENT_HASH_BYTES) throw new Error('TEX address has the wrong width');
    return { kind: 'tex', hash };
  }
  const payload = base58check(sha256).decode(address);
  if (payload.length !== 2 + TRANSPARENT_HASH_BYTES) throw new Error('transparent address has the wrong width');
  const [first, second] = payload;
  const p2pkh = first === P2PKH_PREFIX[0] && second === P2PKH_PREFIX[1];
  const p2sh = first === P2SH_PREFIX[0] && second === P2SH_PREFIX[1];
  if (!p2pkh && !p2sh) throw new Error('transparent address prefix is not mainnet');
  return { kind: 'transparent', receiver: p2pkh ? 'p2pkh' : 'p2sh', hash: payload.slice(2) };
}

/**
 * The canonical form: bech32 kinds in lowercase (an all-uppercase spelling is the same address), transparent addresses
 * as written. Anything else is returned trimmed, for the validator to reject.
 */
export function canonicalZcashAddress(address: string): string {
  const value = address.trim();
  const lower = value.toLowerCase();
  const bech32Kind = lower.startsWith('u1') || lower.startsWith('zs1') || lower.startsWith('tex1');
  return bech32Kind && (value === lower || value === value.toUpperCase()) ? lower : value;
}

function parse(address: string): Decoded | undefined {
  try {
    return decodeZcash(canonicalZcashAddress(address));
  } catch {
    return undefined;
  }
}

/** The kind of a Zcash mainnet address, or `undefined` when the string is not one, exactly as given. */
export function zcashAddressKind(address: string): ZcashAddressKind | undefined {
  return address === address.trim() ? parse(address)?.kind : undefined;
}

/**
 * What paying this Zcash address reveals on chain: `shielded` for a unified or Sapling address, `transparent` for a
 * `t1…`/`t3…` one. `undefined` when the string is not a Zcash address the API pays (TEX included).
 */
export function zcashExposure(address: string): 'shielded' | 'transparent' | undefined {
  const kind = zcashAddressKind(address);
  if (kind === 'unified' || kind === 'sapling') return 'shielded';
  return kind === 'transparent' ? 'transparent' : undefined;
}

/** Every receiver an address pays, with its type: a P2PKH and a P2SH receiver of the same hash are different. */
function receivers(decoded: Decoded): [Receiver, Uint8Array][] {
  switch (decoded.kind) {
    case 'unified':
      return Object.entries(decoded.receivers).flatMap(([type, bytes]) =>
        bytes === undefined ? [] : [[type as Receiver, bytes] as [Receiver, Uint8Array]],
      );
    case 'sapling':
      return [['sapling', decoded.raw]];
    case 'transparent':
      return [[decoded.receiver, decoded.hash]];
    case 'tex':
      // A TEX address is the P2PKH receiver it encodes, restricted to transparent senders (ZIP 320).
      return [['p2pkh', decoded.hash]];
  }
}

const sameReceiver = ([leftType, left]: [Receiver, Uint8Array], [rightType, right]: [Receiver, Uint8Array]): boolean =>
  leftType === rightType && left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * Whether paying `left` reaches `right`. A unified address contains several receivers, so it is the same destination
 * as the bare Sapling or transparent form of any of them.
 */
export function sameZcashAddress(left: string, right: string): boolean {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return false;
  return receivers(a).some((x) => receivers(b).some((y) => sameReceiver(x, y)));
}

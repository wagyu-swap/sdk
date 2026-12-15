import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58, base58check, bech32, bech32m, hex } from '@scure/base';
import { Address } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { f4jumble } from '../src/addresses/zcash.ts';
import {
  type AddressFamily,
  addressExposure,
  CHAINS,
  type Chain,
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
  moneroAddressKind,
  normalizeAddress,
  sameAddress,
  zcashAddressKind,
} from '../src/index.ts';

/** Deterministic bytes, so every generated address is the same on every run. */
const bytes = (length: number, seed: number): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => (index * 7 + seed * 13) & 0xff);

// Monero: a test-side encoder, so the vectors are generated keys rather than anyone's wallet.
const MONERO_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MONERO_BLOCK_CHARS = [0, 2, 3, 5, 6, 7, 9, 10, 11];

function moneroBase58(data: Uint8Array): string {
  let out = '';
  for (let offset = 0; offset < data.length; offset += 8) {
    const block = data.subarray(offset, offset + 8);
    let value = block.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
    let chars = '';
    for (let index = 0; index < (MONERO_BLOCK_CHARS[block.length] ?? 0); index += 1) {
      chars = (MONERO_ALPHABET[Number(value % 58n)] ?? '') + chars;
      value /= 58n;
    }
    out += chars;
  }
  return out;
}

function moneroAddress(prefix: number, seed: number, paymentId?: Uint8Array): string {
  const key = (n: number) => ed25519.Point.BASE.multiply(BigInt(n)).toBytes();
  const body = new Uint8Array([prefix, ...key(seed * 2 + 1), ...key(seed * 2 + 2), ...(paymentId ?? [])]);
  return moneroBase58(new Uint8Array([...body, ...keccak_256(body).subarray(0, 4)]));
}

const monero = Array.from({ length: 60 }, (_, seed) => moneroAddress(seed % 2 ? 42 : 18, seed + 1));

describe('Monero', () => {
  it('accepts standard, subaddress and integrated addresses', () => {
    expect(monero.every(isMoneroAddress)).toBe(true);
    const integrated = moneroAddress(19, 99, bytes(8, 1));
    expect(integrated).toHaveLength(106);
    expect(isMoneroAddress(integrated)).toBe(true);
  });

  it('decodes blocks that start with "1", which Bitcoin base58 reads one byte too long', () => {
    const blocks = (address: string) => address.slice(0, 88).match(/.{11}/g) ?? [];
    const leadingOne = monero.filter((address) => blocks(address).some((block) => block.startsWith('1')));
    expect(leadingOne.length).toBeGreaterThan(0);
    for (const address of leadingOne) expect(isMoneroAddress(address)).toBe(true);
  });

  it('refuses a changed character, a wrong network byte and a key that is not a valid point', () => {
    const [address = ''] = monero;
    const changed = `${address.slice(0, 50)}${address[50] === 'a' ? 'b' : 'a'}${address.slice(51)}`;
    expect(isMoneroAddress(changed)).toBe(false);
    expect(isMoneroAddress(moneroAddress(24, 3))).toBe(false); // testnet
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const body = new Uint8Array([18, ...identity, ...ed25519.Point.BASE.toBytes()]);
    expect(isMoneroAddress(moneroBase58(new Uint8Array([...body, ...keccak_256(body).subarray(0, 4)])))).toBe(false);
    expect(isMoneroAddress(`8${'0'.repeat(94)}`)).toBe(false);
    expect(isMoneroAddress('')).toBe(false);
  });
});

describe('moneroAddressKind', () => {
  it('tells a standard address, a subaddress and an integrated one apart, which a split order needs', () => {
    expect(moneroAddressKind(moneroAddress(18, 7))).toBe('standard');
    expect(moneroAddressKind(moneroAddress(42, 8))).toBe('subaddress');
    expect(moneroAddressKind(moneroAddress(19, 9, bytes(8, 2)))).toBe('integrated');
  });

  it('is undefined exactly when isMoneroAddress is false', () => {
    const [address = ''] = monero;
    for (const candidate of [
      ...monero,
      `${address.slice(0, 50)}${address[50] === 'a' ? 'b' : 'a'}${address.slice(51)}`,
      moneroAddress(24, 3),
      '',
    ]) {
      expect(moneroAddressKind(candidate) !== undefined).toBe(isMoneroAddress(candidate));
    }
    expect(moneroAddressKind(moneroAddress(24, 3))).toBeUndefined();
  });
});

describe('Bitcoin', () => {
  // BIP 173 / BIP 350 examples, the classic P2PKH and P2SH examples, and their corruptions.
  const corpus = [
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4',
    'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
    '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
    '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5',
    'bc1qW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    'bc1zw508d6qejxtdg4y5r3zarvary0c5xw7kvsjg5w',
    'bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx',
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh',
    '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3',
    '',
  ];

  const reference = (address: string): boolean => {
    try {
      Address().decode(address);
      return true;
    } catch {
      return false;
    }
  };

  it('agrees with @scure/btc-signer on every address', () => {
    for (const address of corpus)
      expect({ address, valid: isBitcoinAddress(address) }).toEqual({ address, valid: reference(address) });
    expect(corpus.filter(isBitcoinAddress)).toHaveLength(6);
  });
});

describe('EVM', () => {
  it('accepts the EIP-55 examples and unchecksummed spellings', () => {
    for (const address of [
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
      '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
      '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
      '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
      '0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED',
    ]) {
      expect(isEvmAddress(address)).toBe(true);
    }
  });

  it('refuses a broken checksum, the wrong width, no 0x and the zero address', () => {
    for (const address of [
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD',
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeA',
      '5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      `0x${'0'.repeat(40)}`,
      `0x${'g'.repeat(40)}`,
    ]) {
      expect(isEvmAddress(address)).toBe(false);
    }
  });
});

describe('Solana, Tron and Sui', () => {
  it('Solana: any 32-byte base58 key', () => {
    expect(isSolanaAddress('So11111111111111111111111111111111111111112')).toBe(true);
    expect(isSolanaAddress(base58.encode(bytes(32, 1)))).toBe(true);
    expect(isSolanaAddress(base58.encode(bytes(31, 1)))).toBe(false);
    expect(isSolanaAddress('0OIl')).toBe(false);
  });

  it('Tron: base58check with the 0x41 network byte, and its hex spelling normalised', () => {
    const account = new Uint8Array([0x41, ...bytes(20, 2)]);
    const address = base58check(sha256).encode(account);
    expect(isTronAddress(address)).toBe(true);
    expect(isTronAddress('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')).toBe(true);
    expect(isTronAddress(base58check(sha256).encode(new Uint8Array([0x42, ...bytes(20, 2)])))).toBe(false);
    expect(isTronAddress(`${address.slice(0, -1)}${address.endsWith('A') ? 'B' : 'A'}`)).toBe(false);
    expect(normalizeAddress('tron', hex.encode(account).toUpperCase())).toBe(address);
    expect(sameAddress('tron', hex.encode(account), address)).toBe(true);
  });

  it('Sui: 64 hex digits, never a short or zero form', () => {
    expect(isSuiAddress(`0x${hex.encode(bytes(32, 3))}`)).toBe(true);
    expect(isSuiAddress('0x2')).toBe(false);
    expect(isSuiAddress(`0x${'0'.repeat(64)}`)).toBe(false);
    expect(isSuiAddress(`0x${'a'.repeat(63)}`)).toBe(false);
  });
});

// Zcash: the official zcash-test-vectors, plus addresses built here for each rule the vectors do not exercise.
/** A vector file's rows, past the first two (its source and its column names). */
function vectorRows(name: string): unknown[][] {
  const parsed: unknown = JSON.parse(readFileSync(new URL(`./vectors/${name}.json`, import.meta.url), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${name} is not a list of rows`);
  return parsed.slice(2).map((row: unknown) => {
    if (!Array.isArray(row)) throw new Error(`${name} has a row that is not a list`);
    return row;
  });
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('expected a string in the vector');
  return value;
};

const f4jumbleRows = vectorRows('zcash-f4jumble').map(([normal, jumbled]) => [text(normal), text(jumbled)] as const);
// Column 6 of the unified address vectors is the encoded address.
const unifiedAddresses = vectorRows('zcash-unified-address').map((row) => text(row[6]));

function encodeUnified(items: ReadonlyArray<readonly [typecode: number, body: Uint8Array]>, hrp = 'u'): string {
  const raw = items.flatMap(([typecode, body]) => [typecode, body.length, ...body]);
  const padding = new Uint8Array(16);
  padding.set(new TextEncoder().encode(hrp));
  return bech32m.encode(hrp, bech32m.toWords(f4jumble(new Uint8Array([...raw, ...padding]))), false);
}

const transparent = (prefix: number, hash: Uint8Array) =>
  base58check(sha256).encode(new Uint8Array([0x1c, prefix, ...hash]));

describe('Zcash', () => {
  const p2pkhHash = bytes(20, 1);
  const t1 = transparent(0xb8, p2pkhHash);
  const t3 = transparent(0xbd, bytes(20, 2));
  const sapling = bech32.encode('zs', bech32.toWords(bytes(43, 4)), false);
  const tex = bech32m.encode('tex', bech32m.toWords(bytes(20, 6)), false);

  it('F4Jumble matches every reference vector', () => {
    expect(f4jumbleRows.length).toBeGreaterThanOrEqual(8);
    for (const [normal, jumbled] of f4jumbleRows) expect(hex.encode(f4jumble(hex.decode(normal)))).toBe(jumbled);
  });

  it('accepts every reference unified address, in either case', () => {
    expect(unifiedAddresses.length).toBeGreaterThanOrEqual(50);
    for (const address of unifiedAddresses) {
      expect(zcashAddressKind(address)).toBe('unified');
      expect(addressExposure('zcash', address)).toBe('shielded');
    }
    const [first = ''] = unifiedAddresses;
    expect(isZcashAddress(first.toUpperCase())).toBe(true);
    expect(normalizeAddress('zcash', first.toUpperCase())).toBe(first);
    const mixed = `${first.slice(0, 10).toUpperCase()}${first.slice(10)}`;
    expect(isZcashAddress(mixed)).toBe(false);
  });

  it('refuses a changed character anywhere in a unified address', () => {
    const [address = ''] = unifiedAddresses;
    for (const at of [5, Math.floor(address.length / 2), address.length - 3]) {
      const changed = `${address.slice(0, at)}${address[at] === 'q' ? 'p' : 'q'}${address.slice(at + 1)}`;
      expect(isZcashAddress(changed)).toBe(false);
    }
  });

  it('applies the ZIP 316 rules to unified addresses', () => {
    const orchard: readonly [number, Uint8Array] = [0x03, bytes(43, 3)];
    expect(isZcashAddress(encodeUnified([orchard]))).toBe(true);
    expect(isZcashAddress(encodeUnified([[0x00, bytes(20, 1)]]))).toBe(false); // no shielded receiver
    expect(isZcashAddress(encodeUnified([[0x00, bytes(20, 1)], [0x01, bytes(20, 2)], orchard]))).toBe(false);
    expect(isZcashAddress(encodeUnified([orchard, [0x02, bytes(43, 2)]]))).toBe(false); // out of order
    expect(isZcashAddress(encodeUnified([orchard, orchard]))).toBe(false); // duplicate
    expect(isZcashAddress(encodeUnified([[0x03, bytes(42, 3)]]))).toBe(false); // wrong width
    expect(isZcashAddress(encodeUnified([orchard, [0xe0, bytes(4, 9)]]))).toBe(false); // MUST-understand metadata
    expect(isZcashAddress(encodeUnified([orchard, [0x04, bytes(30, 5)]]))).toBe(true); // unknown receiver: ignored
    expect(isZcashAddress(encodeUnified([orchard], 'utest'))).toBe(false); // testnet
  });

  it('accepts transparent and Sapling addresses, and refuses TEX as a destination', () => {
    expect([t1, t3, sapling].every(isZcashAddress)).toBe(true);
    expect(addressExposure('zcash', t1)).toBe('transparent');
    expect(addressExposure('zcash', sapling)).toBe('shielded');
    expect(zcashAddressKind(tex)).toBe('tex');
    expect(isZcashAddress(tex)).toBe(false);
    expect(addressExposure('zcash', tex)).toBeUndefined();
    expect(isZcashAddress(base58check(sha256).encode(new Uint8Array([0x1d, 0x25, ...p2pkhHash])))).toBe(false);
    expect(isZcashAddress(bech32.encode('zs', bech32.toWords(bytes(42, 4)), false))).toBe(false);
  });

  it('treats a unified address and the bare spelling of one of its receivers as one destination', () => {
    const unified = encodeUnified([
      [0x00, p2pkhHash],
      [0x03, bytes(43, 3)],
    ]);
    expect(sameAddress('zcash', unified, t1)).toBe(true);
    expect(sameAddress('zcash', unified, t3)).toBe(false);
    expect(sameAddress('zcash', 'not an address', 'not an address')).toBe(false);
  });

  it('tells a P2PKH and a P2SH address of the same hash apart', () => {
    expect(sameAddress('zcash', t1, transparent(0xbd, p2pkhHash))).toBe(false);
    expect(sameAddress('zcash', t1, ` ${t1} `)).toBe(true);
  });
});

const FAMILIES: readonly AddressFamily[] = ['evm', 'sui', 'tron', 'bitcoin', 'zcash', 'monero', 'solana'];

describe('by family and by chain', () => {
  const samples: Record<AddressFamily, string> = {
    evm: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    sui: `0x${hex.encode(bytes(32, 3))}`,
    tron: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    bitcoin: 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
    zcash: transparent(0xb8, bytes(20, 1)),
    monero: moneroAddress(18, 7),
    solana: 'So11111111111111111111111111111111111111112',
  };

  it('detects the family of an address of each family, and of nothing else', () => {
    for (const [family, address] of Object.entries(samples)) expect(detectAddressFamily(address)).toBe(family);
    expect(detectAddressFamily('hello')).toBeUndefined();
    expect(detectAddressFamily('')).toBeUndefined();
  });

  it('reads every address exactly as given, as the API does: whitespace makes it invalid', () => {
    for (const [family, address] of Object.entries(samples)) {
      expect({ family, valid: isAddress(family as AddressFamily, ` ${address} `) }).toEqual({ family, valid: false });
      expect(detectAddressFamily(`${address}\n`)).toBeUndefined();
    }
  });

  it('refuses the addresses the API will not pay, whose format is valid', () => {
    const unpayable: [AddressFamily, string][] = [
      ['evm', '0x000000000000000000000000000000000000dEaD'],
      ['evm', '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf'],
      ['bitcoin', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
      ['bitcoin', 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4'],
      ['bitcoin', '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH'],
      ['solana', '11111111111111111111111111111111'],
      ['solana', '1nc1nerator11111111111111111111111111111111'],
      ['tron', 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'],
    ];
    for (const [family, address] of unpayable) {
      expect({ address, format: detectAddressFamily(address), payable: isAddress(family, address) }).toEqual({
        address,
        format: family,
        payable: false,
      });
    }
    expect(isAddressForChain('ethereum', '0x000000000000000000000000000000000000dEaD')).toBe(false);
  });

  it('compares Sui addresses whatever their case', () => {
    expect(sameAddress('sui', samples.sui, samples.sui.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(normalizeAddress('sui', samples.sui.toUpperCase().replace('0X', '0x'))).toBe(samples.sui.toLowerCase());
  });

  it('validates an address against each family, accepting it only for its own', () => {
    for (const [family, address] of Object.entries(samples)) {
      for (const other of FAMILIES) {
        expect({ family, other, valid: isAddress(other, address) }).toEqual({ family, other, valid: other === family });
      }
    }
  });

  it('knows the address family of every chain in CHAINS, and no other chain', () => {
    for (const chain of Object.values<Chain>(CHAINS)) {
      expect({ chain: chain.key, valid: isAddressForChain(chain.id, samples[chain.addressFamily]) }).toEqual({
        chain: chain.key,
        valid: true,
      });
    }
    expect(isAddressForChain(10, samples.evm)).toBe(false);
  });

  it('validates by chain id', () => {
    expect(isAddressForChain(CHAINS.base.id, samples.evm)).toBe(true);
    expect(isAddressForChain(CHAINS.hyperliquid.id, samples.evm)).toBe(true);
    expect(isAddressForChain(CHAINS.monero.id, samples.evm)).toBe(false);
    expect(isAddressForChain(CHAINS.monero.id, samples.monero)).toBe(true);
    expect(isAddressForChain(-1, samples.evm)).toBe(false);
  });

  it('validates by chain name, as a request names a chain', () => {
    expect(isAddressForChain('monero', samples.monero)).toBe(true);
    expect(isAddressForChain('hyper_evm', samples.evm)).toBe(true);
    expect(isAddressForChain('arb', samples.evm)).toBe(true);
    expect(isAddressForChain('bitcoin', samples.evm)).toBe(false);
  });

  it('answers false, never throws, for a chain this SDK version does not know', () => {
    expect(isAddressForChain('optimism', samples.evm)).toBe(false);
    expect(isAddressForChain('1', samples.evm)).toBe(false);
    expect(isAddressForChain(10, samples.evm)).toBe(false);
    expect(isAddress('litecoin' as AddressFamily, samples.bitcoin)).toBe(false);
  });

  it('compares EVM and SegWit addresses whatever their case, and others exactly', () => {
    expect(sameAddress('evm', samples.evm, samples.evm.toLowerCase())).toBe(true);
    expect(sameAddress('bitcoin', samples.bitcoin, samples.bitcoin.toUpperCase())).toBe(true);
    expect(sameAddress('solana', samples.solana, samples.solana.toLowerCase())).toBe(false);
  });
});

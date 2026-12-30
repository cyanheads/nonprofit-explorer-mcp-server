/**
 * @fileoverview Unit tests for IEEE 802.3 CRC-32 and Stored / Deflate / pure-TS Deflate64
 * decompression, including Deflate64-only code 285 (16 extra bits) and distance codes 30–31
 * (64 KiB sliding window), output caps, and corrupt-stream rejection.
 * @module tests/services/irs-efile/deflate64.test
 */

import { deflateRawSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  crc32,
  decompressMember,
  inflateDeflate64,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_DEFLATE64,
  ZIP_METHOD_STORED,
} from '@/services/irs-efile/deflate64.js';

const encoder = new TextEncoder();

/** Minimal LSB-first bit writer to craft exact Deflate64 test streams. */
class BitWriter {
  readonly #bytes: number[] = [];
  #bitBuf = 0;
  #bitCount = 0;

  writeBits(value: number, count: number): void {
    this.#bitBuf |= (value & ((1 << count) - 1)) << this.#bitCount;
    this.#bitCount += count;
    while (this.#bitCount >= 8) {
      this.#bytes.push(this.#bitBuf & 0xff);
      this.#bitBuf >>>= 8;
      this.#bitCount -= 8;
    }
  }

  /** Write `count` bits in MSB-first order (for canonical Huffman codes). */
  writeBitsMsbFirst(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.writeBits((value >>> i) & 1, 1);
    }
  }

  alignToByte(): void {
    if (this.#bitCount > 0) {
      this.#bytes.push(this.#bitBuf & 0xff);
      this.#bitBuf = 0;
      this.#bitCount = 0;
    }
  }

  writeUint16LE(value: number): void {
    this.alignToByte();
    this.#bytes.push(value & 0xff, (value >>> 8) & 0xff);
  }

  writeBytes(data: Uint8Array): void {
    this.alignToByte();
    for (const byte of data) {
      this.#bytes.push(byte);
    }
  }

  /** Emit a symbol encoded with the RFC 1951 / Deflate64 fixed lit/len Huffman code. */
  writeFixedLitLen(sym: number): void {
    if (sym <= 143) {
      this.writeBitsMsbFirst(0b00110000 + sym, 8);
    } else if (sym <= 255) {
      this.writeBitsMsbFirst(0b110010000 + (sym - 144), 9);
    } else if (sym <= 279) {
      this.writeBitsMsbFirst(sym - 256, 7);
    } else {
      this.writeBitsMsbFirst(0b11000000 + (sym - 280), 8);
    }
  }

  /** Emit a 5-bit fixed distance symbol (0..31 in Deflate64). */
  writeFixedDist(sym: number): void {
    this.writeBitsMsbFirst(sym, 5);
  }

  finish(): Uint8Array {
    this.alignToByte();
    return Uint8Array.from(this.#bytes);
  }
}

describe('crc32', () => {
  it('matches IEEE 802.3 standard test vectors', () => {
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(encoder.encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(encoder.encode('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });
});

describe('decompressMember — Stored (0) and Deflate (8)', () => {
  it('round-trips Stored members including empty payloads', () => {
    const payload = encoder.encode('<Return><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt></Return>');
    const decoded = decompressMember(
      payload,
      ZIP_METHOD_STORED,
      payload.byteLength,
      crc32(payload),
    );
    expect(decoded).toEqual(payload);

    const empty = new Uint8Array(0);
    expect(decompressMember(empty, ZIP_METHOD_STORED, 0, crc32(empty))).toEqual(empty);
  });

  it('round-trips Deflate (method 8) members including empty payloads and verifies CRC-32 and byte length', () => {
    const payload = encoder.encode('<Return>'.repeat(500) + '</Return>'.repeat(500));
    const compressed = new Uint8Array(deflateRawSync(payload));
    const decoded = decompressMember(
      compressed,
      ZIP_METHOD_DEFLATE,
      payload.byteLength,
      crc32(payload),
    );
    expect(decoded).toEqual(payload);

    const empty = new Uint8Array(0);
    const emptyCompressed = new Uint8Array(deflateRawSync(empty));
    expect(decompressMember(emptyCompressed, ZIP_METHOD_DEFLATE, 0, crc32(empty))).toEqual(empty);

    // Non-empty Deflate payload with 0 declared uncompressed size is still rejected.
    const oneByte = encoder.encode('x');
    const oneByteCompressed = new Uint8Array(deflateRawSync(oneByte));
    expect(() => decompressMember(oneByteCompressed, ZIP_METHOD_DEFLATE, 0, crc32(empty))).toThrow(
      McpError,
    );
  });

  it('rejects CRC-32 mismatch, size mismatch, unsupported method, and output cap overflow', () => {
    const payload = encoder.encode('hello world'.repeat(100));
    const compressed = new Uint8Array(deflateRawSync(payload));
    const validCrc = crc32(payload);

    expect(() =>
      decompressMember(compressed, ZIP_METHOD_DEFLATE, payload.byteLength, validCrc ^ 1),
    ).toThrow(McpError);

    try {
      decompressMember(compressed, ZIP_METHOD_DEFLATE, payload.byteLength + 1, validCrc);
      expect.unreachable('should throw on length mismatch');
    } catch (err) {
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryable: true },
      });
    }

    // Declared uncompressed size exceeding cap rejects upfront.
    expect(() => decompressMember(compressed, ZIP_METHOD_DEFLATE, 1024, validCrc, 512)).toThrow(
      /exceeds limit/,
    );

    // Sneaky Deflate bomb whose actual output exceeds cap even with small declared size.
    const bigPayload = new Uint8Array(16_384).fill(65);
    const bigCompressed = new Uint8Array(deflateRawSync(bigPayload));
    expect(() =>
      decompressMember(bigCompressed, ZIP_METHOD_DEFLATE, 100, crc32(bigPayload), 512),
    ).toThrow(McpError);

    // Unsupported method (e.g. LZMA = 14).
    expect(() => decompressMember(payload, 14, payload.byteLength, validCrc)).toThrow(
      /Unsupported ZIP compression method 14/,
    );
  });
});

describe('inflateDeflate64 / decompressMember — Deflate64 (method 9)', () => {
  it('decodes multi-block streams mixing stored, fixed Huffman, and dynamic Huffman blocks', () => {
    const wFinal = new BitWriter();

    // Block 1: non-final stored block ("ABC")
    wFinal.writeBits(0, 1); // BFINAL=0
    wFinal.writeBits(0, 2); // BTYPE=00 (stored)
    wFinal.writeUint16LE(3);
    wFinal.writeUint16LE(3 ^ 0xffff);
    wFinal.writeBytes(encoder.encode('ABC'));

    // Block 2: non-final fixed Huffman block ("DEF" + back-ref length 3 distance 6 -> "ABC")
    wFinal.writeBits(0, 1); // BFINAL=0
    wFinal.writeBits(1, 2); // BTYPE=01 (fixed)
    for (const ch of 'DEF') wFinal.writeFixedLitLen(ch.charCodeAt(0));
    wFinal.writeFixedLitLen(257); // length 3, 0 extra bits
    wFinal.writeFixedDist(4); // dist base 5, 1 extra bit -> 5 + 1 = 6
    wFinal.writeBits(1, 1);
    wFinal.writeFixedLitLen(256); // EOB

    // Block 3: final dynamic Huffman block emitting 'Z' (90) x 4 then EOB (256)
    wFinal.writeBits(1, 1); // BFINAL=1
    wFinal.writeBits(2, 2); // BTYPE=10 (dynamic)
    wFinal.writeBits(0, 5); // HLIT=257
    wFinal.writeBits(0, 5); // HDIST=1
    wFinal.writeBits(19 - 4, 4); // HCLEN=19
    // Code lengths for CL alphabet: sym 1 -> 1 (code 0), sym 0 -> 2 (code 10), sym 18 -> 2 (code 11).
    // Indices in CODE_LENGTH_ORDER: sym 18 is idx 2, sym 0 is idx 3, sym 1 is idx 17.
    for (let i = 0; i < 19; i++) {
      const len = i === 17 ? 1 : i === 2 || i === 3 ? 2 : 0;
      wFinal.writeBits(len, 3);
    }
    // 90 zeros (sym 18 -> MSB code 11 -> 2 bits)
    wFinal.writeBitsMsbFirst(0b11, 2);
    wFinal.writeBits(90 - 11, 7);
    // sym 90 ('Z') -> len 1 (sym 1 -> code 0)
    wFinal.writeBitsMsbFirst(0b0, 1);
    // 165 zeros = 120 + 45
    wFinal.writeBitsMsbFirst(0b11, 2);
    wFinal.writeBits(120 - 11, 7);
    wFinal.writeBitsMsbFirst(0b11, 2);
    wFinal.writeBits(45 - 11, 7);
    // sym 256 (EOB) -> len 1 (sym 1 -> code 0)
    wFinal.writeBitsMsbFirst(0b0, 1);
    // HDIST[0] -> len 0 (sym 0 -> MSB code 10)
    wFinal.writeBitsMsbFirst(0b10, 2);

    // Block body: 4x 'Z' (sym 90 -> code 0) + EOB (sym 256 -> code 1)
    for (let i = 0; i < 4; i++) wFinal.writeBitsMsbFirst(0, 1);
    wFinal.writeBitsMsbFirst(1, 1);

    const stream = wFinal.finish();
    const expected = encoder.encode('ABCDEFABCZZZZ');
    const decoded = decompressMember(
      stream,
      ZIP_METHOD_DEFLATE64,
      expected.byteLength,
      crc32(expected),
    );
    expect(decoded).toEqual(expected);
  });

  it('decodes Deflate64-only length symbol 285 (16 extra bits) and overlapping RLE copy', () => {
    const w = new BitWriter();
    w.writeBits(1, 1); // BFINAL=1
    w.writeBits(1, 2); // BTYPE=01 (fixed)

    // Emit 'A' then code 285 with extra=497 -> length = 3 + 497 = 500 at distance 1 (overlapping RLE).
    w.writeFixedLitLen('A'.charCodeAt(0));
    w.writeFixedLitLen(285);
    w.writeBits(497, 16);
    w.writeFixedDist(0); // distance 1
    w.writeFixedLitLen(256); // EOB

    const stream = w.finish();
    const expected = new Uint8Array(501).fill('A'.charCodeAt(0));
    const decoded = decompressMember(
      stream,
      ZIP_METHOD_DEFLATE64,
      expected.byteLength,
      crc32(expected),
    );
    expect(decoded).toEqual(expected);
  });

  it('decodes Deflate64-only 64 KiB sliding-window distance codes 30 and 31 (14 extra bits)', () => {
    const w = new BitWriter();

    // Stored block of 65,535 bytes with distinctive markers at index 0 ("HELLO") and index 25,535 ("WORLD").
    const seed = new Uint8Array(65_535).fill(0x2e); // '.'
    seed.set(encoder.encode('HELLO'), 0);
    seed.set(encoder.encode('WORLD'), 25_535);

    w.writeBits(0, 1); // BFINAL=0
    w.writeBits(0, 2); // BTYPE=00 (stored)
    w.writeUint16LE(seed.byteLength);
    w.writeUint16LE(seed.byteLength ^ 0xffff);
    w.writeBytes(seed);

    // Fixed Huffman block referencing index 0 ("HELLO", dist 65,535 via code 31) then index 25,535 ("WORLD", dist 40,005 via code 30).
    w.writeBits(1, 1); // BFINAL=1
    w.writeBits(1, 2); // BTYPE=01 (fixed)

    // First copy "HELLO" from distance 65,535 (code 31: base 49153 + 16382, length 5 -> sym 259)
    w.writeFixedLitLen(259); // length 5
    w.writeFixedDist(31);
    w.writeBits(65_535 - 49_153, 14);

    // Now outPos is 65,540; "WORLD" is at index 25,535 -> distance = 40,005 (code 30: base 32769 + 7236)
    w.writeFixedLitLen(259); // length 5
    w.writeFixedDist(30);
    w.writeBits(40_005 - 32_769, 14);

    w.writeFixedLitLen(256); // EOB

    const stream = w.finish();
    const expected = new Uint8Array(65_545);
    expected.set(seed, 0);
    expected.set(encoder.encode('HELLOWORLD'), 65_535);

    const decoded = decompressMember(
      stream,
      ZIP_METHOD_DEFLATE64,
      expected.byteLength,
      crc32(expected),
    );
    expect(decoded.byteLength).toBe(65_545);
    expect(new TextDecoder().decode(decoded.subarray(65_535))).toBe('HELLOWORLD');
    expect(crc32(decoded)).toBe(crc32(expected));
  });

  it('rejects corrupt Deflate64 streams and enforces maxOutputBytes before runaway growth', () => {
    // Reserved block type 3
    expect(() => inflateDeflate64(new Uint8Array([0b111]))).toThrow(/Reserved Deflate64/);

    // Stored block LEN/NLEN mismatch
    const badStored = new BitWriter();
    badStored.writeBits(1, 1);
    badStored.writeBits(0, 2);
    badStored.writeUint16LE(5);
    badStored.writeUint16LE(0); // wrong NLEN
    expect(() => inflateDeflate64(badStored.finish())).toThrow(/complement mismatch/);

    // Back-reference distance exceeding output position
    const badDist = new BitWriter();
    badDist.writeBits(1, 1);
    badDist.writeBits(1, 2);
    badDist.writeFixedLitLen('X'.charCodeAt(0));
    badDist.writeFixedLitLen(257); // length 3
    badDist.writeFixedDist(1); // distance 2, but outPos is only 1
    badDist.writeFixedLitLen(256);
    expect(() => inflateDeflate64(badDist.finish())).toThrow(/precedes output start/);

    // Output cap overflow via code 285 RLE bomb
    const bomb = new BitWriter();
    bomb.writeBits(1, 1);
    bomb.writeBits(1, 2);
    bomb.writeFixedLitLen('A'.charCodeAt(0));
    bomb.writeFixedLitLen(285);
    bomb.writeBits(10_000, 16); // tries to expand to 10,004 bytes
    bomb.writeFixedDist(0);
    bomb.writeFixedLitLen(256);
    expect(() => inflateDeflate64(bomb.finish(), 256)).toThrow(/exceeds limit of 256 bytes/);
  });
});

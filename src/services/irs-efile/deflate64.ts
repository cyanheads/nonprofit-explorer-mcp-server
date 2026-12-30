/**
 * @fileoverview IEEE 802.3 CRC-32 and ZIP member decompression supporting Stored (0),
 * Deflate (8, via `node:zlib`), and pure-TypeScript Deflate64 / Enhanced Deflate (9).
 * @module services/irs-efile/deflate64
 */

import { inflateRawSync } from 'node:zlib';
import { type McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { MAX_UNCOMPRESSED_XML_BYTES } from './types.js';

/** ZIP compression method numbers supported for IRS Form 990 XML archives. */
export const ZIP_METHOD_STORED = 0;
export const ZIP_METHOD_DEFLATE = 8;
export const ZIP_METHOD_DEFLATE64 = 9;

/** Maximum Huffman code bit length in Deflate and Deflate64 streams. */
const MAX_CODE_BITS = 15;

/** Order of code-length alphabet symbols in dynamic Huffman block headers. */
const CODE_LENGTH_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

/**
 * Deflate64 length bases for symbols 257..285 (PKWARE APPNOTE.TXT § 4.4.5).
 * Symbol 285 uses base 3 with 16 extra bits (lengths 3..65538), differing from
 * standard Deflate's fixed length 258.
 */
const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 3,
]);

/** Deflate64 extra-bit counts for length symbols 257..285. */
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 16,
]);

/** Deflate64 distance bases for symbols 0..31 (64 KiB sliding window). */
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577, 32769, 49153,
]);

/** Deflate64 extra-bit counts for distance symbols 0..31 (codes 30–31 use 14 extra bits). */
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
  14, 14,
]);

/** Precomputed IEEE 802.3 CRC-32 table (reflected polynomial 0xedb88320). */
const CRC32_TABLE = buildCrc32Table();

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

/** Compute the unsigned 32-bit IEEE 802.3 CRC-32 checksum of `data`. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = (entry ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface HuffmanTable {
  mask: number;
  maxBits: number;
  /** Packed entries: `(symbol << 5) | bitLength`; 0 means invalid code. */
  table: Int32Array;
}

function corruptStreamError(detail: string, cause?: unknown): McpError {
  return serviceUnavailable(
    `IRS archive member decompression failed: ${detail}`,
    { reason: 'upstream_error', retryable: true },
    cause !== undefined ? { cause } : undefined,
  );
}

/** Reverse the lowest `bits` bits of `code` for LSB-first Deflate/Deflate64 lookup. */
function reverseBits(code: number, bits: number): number {
  let out = 0;
  let value = code;
  for (let i = 0; i < bits; i++) {
    out = (out << 1) | (value & 1);
    value >>>= 1;
  }
  return out;
}

/**
 * Build a flat LSB-first canonical Huffman lookup table from symbol code lengths.
 * Rejects oversubscribed trees; permits empty trees (e.g. a distance tree when a block
 * emits only literals) and single-symbol trees.
 */
function buildHuffmanTable(lengths: Uint8Array, numSymbols: number): HuffmanTable {
  const blCount = new Uint16Array(MAX_CODE_BITS + 1);
  let maxBits = 0;
  let activeSymbols = 0;

  for (let sym = 0; sym < numSymbols; sym++) {
    const len = lengths[sym] ?? 0;
    if (len > MAX_CODE_BITS) {
      throw corruptStreamError('Huffman code length exceeds 15 bits.');
    }
    if (len > 0) {
      blCount[len] = (blCount[len] ?? 0) + 1;
      if (len > maxBits) maxBits = len;
      activeSymbols++;
    }
  }

  if (activeSymbols === 0) {
    return { mask: 0, maxBits: 0, table: new Int32Array(1) };
  }

  // Verify the code space is not oversubscribed.
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    left <<= 1;
    left -= blCount[bits] ?? 0;
    if (left < 0) {
      throw corruptStreamError('Oversubscribed Huffman tree.');
    }
  }

  const nextCode = new Uint16Array(MAX_CODE_BITS + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + (blCount[bits - 1] ?? 0)) << 1;
    nextCode[bits] = code;
  }

  const tableSize = 1 << maxBits;
  const table = new Int32Array(tableSize);

  for (let sym = 0; sym < numSymbols; sym++) {
    const len = lengths[sym] ?? 0;
    if (len === 0) continue;

    const assigned = nextCode[len] ?? 0;
    nextCode[len] = assigned + 1;

    const reversed = reverseBits(assigned, len);
    const step = 1 << len;
    const packed = (sym << 5) | len;
    for (let idx = reversed; idx < tableSize; idx += step) {
      table[idx] = packed;
    }
  }

  return { mask: tableSize - 1, maxBits, table };
}

/** Prebuilt fixed Huffman tables for Deflate64 BTYPE=1 blocks. */
const FIXED_LIT_LEN_TABLE = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffmanTable(lengths, 288);
})();

const FIXED_DIST_TABLE = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5);
  return buildHuffmanTable(lengths, 32);
})();

/** LSB-first bit reader over a `Uint8Array` for Deflate64 streams. */
class BitReader {
  readonly #input: Uint8Array;
  #bytePos = 0;
  #bitBuf = 0;
  #bitCount = 0;

  constructor(input: Uint8Array) {
    this.#input = input;
  }

  /** Top up `#bitBuf` to at least `needed` bits (up to 24) when input bytes remain. */
  #ensureBits(needed: number): void {
    while (this.#bitCount < needed && this.#bytePos < this.#input.length) {
      const byte = this.#input[this.#bytePos++] ?? 0;
      this.#bitBuf = (this.#bitBuf | (byte << this.#bitCount)) >>> 0;
      this.#bitCount += 8;
    }
  }

  /** Read `count` (0..16) unsigned bits LSB-first; throws on truncated stream. */
  readBits(count: number): number {
    if (count === 0) return 0;
    this.#ensureBits(count);
    if (this.#bitCount < count) {
      throw corruptStreamError('Unexpected end of Deflate64 bitstream.');
    }
    const value = this.#bitBuf & ((1 << count) - 1);
    this.#bitBuf >>>= count;
    this.#bitCount -= count;
    return value;
  }

  /** Decode one symbol from `huff`; throws on invalid code or premature EOF. */
  decodeSymbol(huff: HuffmanTable): number {
    if (huff.maxBits === 0) {
      throw corruptStreamError('Encountered symbol with empty Huffman table.');
    }
    this.#ensureBits(huff.maxBits);
    const packed = huff.table[this.#bitBuf & huff.mask] ?? 0;
    const len = packed & 0x1f;
    if (len === 0 || len > this.#bitCount) {
      throw corruptStreamError('Invalid or truncated Huffman code in Deflate64 stream.');
    }
    this.#bitBuf >>>= len;
    this.#bitCount -= len;
    return packed >>> 5;
  }

  /** Discard remaining partial bits in the current byte before a stored block. */
  alignToByte(): void {
    const drop = this.#bitCount & 7;
    if (drop > 0) {
      this.#bitBuf >>>= drop;
      this.#bitCount -= drop;
    }
  }

  /** Read a 16-bit little-endian unsigned integer from the byte-aligned stream. */
  readUint16Aligned(): number {
    const lo = this.readByteAligned();
    const hi = this.readByteAligned();
    return lo | (hi << 8);
  }

  /** Read one byte from the byte-aligned stream, draining any buffered whole bytes first. */
  readByteAligned(): number {
    if (this.#bitCount >= 8) {
      const value = this.#bitBuf & 0xff;
      this.#bitBuf >>>= 8;
      this.#bitCount -= 8;
      return value;
    }
    if (this.#bytePos >= this.#input.length) {
      throw corruptStreamError('Unexpected end of stored Deflate64 block.');
    }
    return this.#input[this.#bytePos++] ?? 0;
  }

  /** Copy `length` byte-aligned literal bytes directly into `target` starting at `targetOffset`. */
  copyAlignedBytes(target: Uint8Array, targetOffset: number, length: number): void {
    let remaining = length;
    let dst = targetOffset;

    while (remaining > 0 && this.#bitCount >= 8) {
      target[dst++] = this.#bitBuf & 0xff;
      this.#bitBuf >>>= 8;
      this.#bitCount -= 8;
      remaining--;
    }

    if (remaining === 0) return;

    if (this.#bytePos + remaining > this.#input.length) {
      throw corruptStreamError('Truncated stored Deflate64 block.');
    }
    target.set(this.#input.subarray(this.#bytePos, this.#bytePos + remaining), dst);
    this.#bytePos += remaining;
  }
}

/**
 * Decompress a raw Deflate64 (ZIP method 9) byte stream into a `Uint8Array`.
 *
 * Enforces `maxOutputBytes` before every write and buffer growth so oversized or corrupt
 * streams cannot trigger unbounded allocation. Uses `new Uint8Array` + `.set()` rather than
 * `Uint8Array.from()` to avoid Bun's slow copy path.
 *
 * @throws {McpError} `ServiceUnavailable` (`reason: 'upstream_error'`) on corrupt input or cap overflow.
 */
export function inflateDeflate64(
  compressed: Uint8Array,
  maxOutputBytes: number = MAX_UNCOMPRESSED_XML_BYTES,
  initialCapacity?: number,
): Uint8Array {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw corruptStreamError('Invalid maximum output byte limit.');
  }

  const startCapacity =
    initialCapacity !== undefined && Number.isSafeInteger(initialCapacity) && initialCapacity >= 0
      ? Math.min(initialCapacity, maxOutputBytes)
      : Math.min(Math.max(compressed.byteLength * 4, 4096), maxOutputBytes);

  let out = new Uint8Array(startCapacity);
  let outPos = 0;

  const ensureOutputCapacity = (neededAdditional: number): void => {
    const required = outPos + neededAdditional;
    if (required > maxOutputBytes) {
      throw corruptStreamError(`Decompressed output exceeds limit of ${maxOutputBytes} bytes.`);
    }
    if (required <= out.length) return;

    let nextSize = Math.max(out.length, 4096);
    while (nextSize < required) {
      nextSize = Math.min(nextSize * 2, maxOutputBytes);
    }
    const grown = new Uint8Array(nextSize);
    grown.set(out.subarray(0, outPos));
    out = grown;
  };

  const reader = new BitReader(compressed);
  let isFinal = false;

  while (!isFinal) {
    isFinal = reader.readBits(1) === 1;
    const blockType = reader.readBits(2);

    if (blockType === 0) {
      reader.alignToByte();
      const len = reader.readUint16Aligned();
      const nlen = reader.readUint16Aligned();
      if ((len ^ 0xffff) !== nlen) {
        throw corruptStreamError('Stored Deflate64 block length complement mismatch.');
      }
      ensureOutputCapacity(len);
      reader.copyAlignedBytes(out, outPos, len);
      outPos += len;
      continue;
    }

    let litLenTable: HuffmanTable;
    let distTable: HuffmanTable;

    if (blockType === 1) {
      litLenTable = FIXED_LIT_LEN_TABLE;
      distTable = FIXED_DIST_TABLE;
    } else if (blockType === 2) {
      const hlit = reader.readBits(5) + 257;
      const hdist = reader.readBits(5) + 1;
      const hclen = reader.readBits(4) + 4;
      if (hlit > 286 || hdist > 32) {
        throw corruptStreamError('Dynamic Huffman header symbol count out of range.');
      }

      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        const idx = CODE_LENGTH_ORDER[i] ?? 0;
        codeLengths[idx] = reader.readBits(3);
      }
      const codeLenTable = buildHuffmanTable(codeLengths, 19);

      const totalCodes = hlit + hdist;
      const combined = new Uint8Array(totalCodes);
      let idx = 0;
      while (idx < totalCodes) {
        const sym = reader.decodeSymbol(codeLenTable);
        if (sym < 16) {
          combined[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) {
            throw corruptStreamError('Repeat-previous code length without prior length.');
          }
          const repeat = reader.readBits(2) + 3;
          if (idx + repeat > totalCodes) {
            throw corruptStreamError('Code length repeat exceeds dynamic Huffman table size.');
          }
          const prev = combined[idx - 1] ?? 0;
          combined.fill(prev, idx, idx + repeat);
          idx += repeat;
        } else if (sym === 17) {
          const repeat = reader.readBits(3) + 3;
          if (idx + repeat > totalCodes) {
            throw corruptStreamError('Zero code length repeat exceeds dynamic Huffman table size.');
          }
          idx += repeat;
        } else if (sym === 18) {
          const repeat = reader.readBits(7) + 11;
          if (idx + repeat > totalCodes) {
            throw corruptStreamError('Long zero code length repeat exceeds dynamic table size.');
          }
          idx += repeat;
        } else {
          throw corruptStreamError('Invalid code-length alphabet symbol.');
        }
      }

      litLenTable = buildHuffmanTable(combined.subarray(0, hlit), hlit);
      distTable = buildHuffmanTable(combined.subarray(hlit, totalCodes), hdist);
    } else {
      throw corruptStreamError(`Reserved Deflate64 block type ${blockType}.`);
    }

    for (;;) {
      const symbol = reader.decodeSymbol(litLenTable);
      if (symbol < 256) {
        ensureOutputCapacity(1);
        out[outPos++] = symbol;
      } else if (symbol === 256) {
        break;
      } else {
        const lengthIdx = symbol - 257;
        if (lengthIdx < 0 || lengthIdx >= LENGTH_BASE.length) {
          throw corruptStreamError(`Invalid Deflate64 length symbol ${symbol}.`);
        }
        const lengthBase = LENGTH_BASE[lengthIdx] ?? 0;
        const lengthExtra = LENGTH_EXTRA[lengthIdx] ?? 0;
        const length = lengthBase + reader.readBits(lengthExtra);

        const distSym = reader.decodeSymbol(distTable);
        if (distSym >= DIST_BASE.length) {
          throw corruptStreamError(`Invalid Deflate64 distance symbol ${distSym}.`);
        }
        const distBase = DIST_BASE[distSym] ?? 0;
        const distExtra = DIST_EXTRA[distSym] ?? 0;
        const distance = distBase + reader.readBits(distExtra);

        if (distance > outPos) {
          throw corruptStreamError('Deflate64 back-reference distance precedes output start.');
        }

        ensureOutputCapacity(length);
        const srcStart = outPos - distance;
        if (distance >= length) {
          out.copyWithin(outPos, srcStart, srcStart + length);
          outPos += length;
        } else {
          // Overlapping copy (RLE): must proceed byte-by-byte so newly written bytes feed forward.
          for (let i = 0; i < length; i++) {
            out[outPos + i] = out[srcStart + i] ?? 0;
          }
          outPos += length;
        }
      }
    }
  }

  return outPos === out.length ? out : out.subarray(0, outPos);
}

/**
 * Decompress a ZIP member payload using Stored (0), Deflate (8), or Deflate64 (9), enforcing
 * `maxOutputBytes`, exact uncompressed byte length, and IEEE 802.3 CRC-32 verification.
 *
 * @throws {McpError} `ServiceUnavailable` (`reason: 'upstream_error'`) on size/cap/CRC/method failure.
 */
export function decompressMember(
  compressed: Uint8Array,
  method: number,
  expectedUncompressedSize: number,
  expectedCrc32: number,
  maxOutputBytes: number = MAX_UNCOMPRESSED_XML_BYTES,
): Uint8Array {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw corruptStreamError('Invalid maximum output byte limit.');
  }
  if (!Number.isSafeInteger(expectedUncompressedSize) || expectedUncompressedSize < 0) {
    throw corruptStreamError('Invalid declared uncompressed member size.');
  }
  if (expectedUncompressedSize > maxOutputBytes) {
    throw corruptStreamError(
      `Declared uncompressed size (${expectedUncompressedSize} bytes) exceeds limit of ${maxOutputBytes} bytes.`,
    );
  }

  let decoded: Uint8Array;
  const hardCap = Math.min(expectedUncompressedSize, maxOutputBytes);

  if (method === ZIP_METHOD_STORED) {
    if (compressed.byteLength !== expectedUncompressedSize) {
      throw corruptStreamError(
        `Stored member length mismatch (got ${compressed.byteLength}, expected ${expectedUncompressedSize}).`,
      );
    }
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    decoded = copy;
  } else if (method === ZIP_METHOD_DEFLATE) {
    try {
      const buf = inflateRawSync(compressed, { maxOutputLength: Math.max(1, hardCap) });
      decoded = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      throw corruptStreamError('Deflate decompression failed or exceeded output cap.', err);
    }
  } else if (method === ZIP_METHOD_DEFLATE64) {
    decoded = inflateDeflate64(compressed, hardCap, expectedUncompressedSize);
  } else {
    throw corruptStreamError(`Unsupported ZIP compression method ${method}.`);
  }

  if (decoded.byteLength !== expectedUncompressedSize) {
    throw corruptStreamError(
      `Decompressed length mismatch (got ${decoded.byteLength}, expected ${expectedUncompressedSize}).`,
    );
  }

  const actualCrc = crc32(decoded);
  const targetCrc = expectedCrc32 >>> 0;
  if (actualCrc !== targetCrc) {
    throw corruptStreamError(
      `CRC-32 mismatch (got 0x${actualCrc.toString(16)}, expected 0x${targetCrc.toString(16)}).`,
    );
  }

  return decoded;
}

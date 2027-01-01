/**
 * @fileoverview Seam tests for IRS catalog parsing, candidate archive selection, strict HTTP 206
 * Range fetching (unread non-206 body cancellation, ETag checks, abort propagation), ZIP32/ZIP64
 * EOCD and Central Directory binary search, directory prefixes, and local-header extra-field slack.
 * @module tests/services/irs-efile/zip-range-reader.test
 */

import { deflateRawSync } from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, type FetchMockHarness } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { crc32, ZIP_METHOD_DEFLATE, ZIP_METHOD_STORED } from '@/services/irs-efile/deflate64.js';
import {
  ArchiveEtagMismatchError,
  extractObjectIdFromMemberName,
  fetchAndDecompressMember,
  fetchByteRange,
  findMemberInCentralDirectory,
  isValidObjectId,
  parseContentRange,
  parseIrsDownloadsHtml,
  type RangeFetchContext,
  readArchiveTail,
  selectCandidateArchives,
} from '@/services/irs-efile/zip-range-reader.js';

const encoder = new TextEncoder();

interface SyntheticZipMember {
  /** Optional local extra field byte length (e.g. > 256 to exercise two-step LFH read). */
  localExtraBytes?: number;
  /** Compression method (0 = Stored, 8 = Deflate). */
  method?: number;
  /** Member path inside ZIP (may include directory prefix). */
  name: string;
  /** Uncompressed payload bytes. */
  payload: Uint8Array;
}

/**
 * Build a valid ZIP32 or ZIP64 archive buffer in memory for deterministic Range tests.
 */
function buildSyntheticZip(
  members: SyntheticZipMember[],
  options: {
    commentBytes?: number;
    forceZip64?: boolean;
    forceZip64EntryExtra?: boolean;
  } = {},
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const m of members) {
    const method = m.method ?? ZIP_METHOD_DEFLATE;
    const nameBytes = encoder.encode(m.name);
    const compressed =
      method === ZIP_METHOD_STORED ? m.payload : new Uint8Array(deflateRawSync(m.payload));
    const crc = crc32(m.payload);
    const localExtraLen = m.localExtraBytes ?? 0;

    // Local File Header (30 bytes + name + extra)
    const lfh = new Uint8Array(30 + nameBytes.length + localExtraLen);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(8, method, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, compressed.byteLength, true);
    lfhView.setUint32(22, m.payload.byteLength, true);
    lfhView.setUint16(26, nameBytes.length, true);
    lfhView.setUint16(28, localExtraLen, true);
    lfh.set(nameBytes, 30);

    const localHeaderOffset = offset;
    localParts.push(lfh, compressed);
    offset += lfh.byteLength + compressed.byteLength;

    // Central Directory Header (46 bytes + name + optional ZIP64 extra field)
    const useZip64Extra = options.forceZip64EntryExtra === true;
    const cdExtraLen = useZip64Extra ? 4 + 24 : 0;
    const cdh = new Uint8Array(46 + nameBytes.length + cdExtraLen);
    const cdView = new DataView(cdh.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, 45, true);
    cdView.setUint16(6, 45, true);
    cdView.setUint16(10, method, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, useZip64Extra ? 0xffffffff : compressed.byteLength, true);
    cdView.setUint32(24, useZip64Extra ? 0xffffffff : m.payload.byteLength, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint16(30, cdExtraLen, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint32(42, useZip64Extra ? 0xffffffff : localHeaderOffset, true);
    cdh.set(nameBytes, 46);

    if (useZip64Extra) {
      const exPos = 46 + nameBytes.length;
      cdView.setUint16(exPos, 0x0001, true);
      cdView.setUint16(exPos + 2, 24, true);
      cdView.setBigUint64(exPos + 4, BigInt(m.payload.byteLength), true);
      cdView.setBigUint64(exPos + 12, BigInt(compressed.byteLength), true);
      cdView.setBigUint64(exPos + 20, BigInt(localHeaderOffset), true);
    }

    cdParts.push(cdh);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of cdParts) cdSize += part.byteLength;

  const extraTailParts: Uint8Array[] = [];
  const forceZip64 = options.forceZip64 === true || members.length >= 0xffff;

  if (forceZip64) {
    const zip64EocdOffset = cdOffset + cdSize;
    const z64 = new Uint8Array(56);
    const z64View = new DataView(z64.buffer);
    z64View.setUint32(0, 0x06064b50, true);
    z64View.setBigUint64(4, 44n, true);
    z64View.setUint16(12, 45, true);
    z64View.setUint16(14, 45, true);
    z64View.setBigUint64(24, BigInt(members.length), true);
    z64View.setBigUint64(32, BigInt(members.length), true);
    z64View.setBigUint64(40, BigInt(cdSize), true);
    z64View.setBigUint64(48, BigInt(cdOffset), true);

    const locator = new Uint8Array(20);
    const locView = new DataView(locator.buffer);
    locView.setUint32(0, 0x07064b50, true);
    locView.setUint32(4, 0, true);
    locView.setBigUint64(8, BigInt(zip64EocdOffset), true);
    locView.setUint32(16, 1, true);

    extraTailParts.push(z64, locator);
  }

  const commentLen = options.commentBytes ?? 0;
  const eocd = new Uint8Array(22 + commentLen);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, forceZip64 ? 0xffff : members.length, true);
  eocdView.setUint16(10, forceZip64 ? 0xffff : members.length, true);
  eocdView.setUint32(12, forceZip64 ? 0xffffffff : cdSize, true);
  eocdView.setUint32(16, forceZip64 ? 0xffffffff : cdOffset, true);
  eocdView.setUint16(20, commentLen, true);
  extraTailParts.push(eocd);

  const allParts = [...localParts, ...cdParts, ...extraTailParts];
  let totalLen = 0;
  for (const p of allParts) totalLen += p.byteLength;
  const combined = new Uint8Array(totalLen);
  let cursor = 0;
  for (const p of allParts) {
    combined.set(p, cursor);
    cursor += p.byteLength;
  }
  return combined;
}

/** Create an HTTP Range responder backed by an in-memory archive buffer. */
function makeRangeResponder(getArchive: () => { bytes: Uint8Array; etag: string }) {
  return (req: Request): Response => {
    const { bytes, etag } = getArchive();
    const range = req.headers.get('range');
    if (!range) return new Response(bytes, { status: 200 });

    const suffix = /^bytes=-(\d+)$/.exec(range);
    let start: number;
    let end: number;
    if (suffix) {
      const n = Number(suffix[1]);
      start = Math.max(0, bytes.byteLength - n);
      end = bytes.byteLength - 1;
    } else {
      const explicit = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!explicit) return new Response('Bad Range', { status: 416 });
      start = Number(explicit[1]);
      end = Math.min(bytes.byteLength - 1, Number(explicit[2]));
    }

    const slice = bytes.subarray(start, end + 1);
    return new Response(slice, {
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
        ETag: etag,
      },
      status: 206,
    });
  };
}

function makeFetchCtx(signal?: AbortSignal): RangeFetchContext {
  const sig = signal ?? new AbortController().signal;
  return {
    combinedSignal: sig,
    fetchImpl: globalThis.fetch,
    isTimeout: () => false,
    loadSignal: sig,
  };
}

let http: FetchMockHarness;

beforeEach(() => {
  http = createFetchMock();
  http.install();
});

afterEach(() => {
  http.restore();
});

describe('catalog discovery & candidate selection', () => {
  it('parses IRS downloads HTML, ignores CSVs, and deduplicates ZIP URLs', () => {
    const html = `
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/index_2026.csv">CSV</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip">May A</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip">Dup</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05B.zip">May B</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_11A.zip">Nov A</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_11D.zip">Nov D</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2022/2022_TEOS_XML_01A.zip">2022</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2020/2020_TEOS_XML_CT1.zip">CT1</a>
      <a href="https://apps.irs.gov/pub/epostcard/990/xml/2020/download990xml_2020_1.zip">2020 1</a>
    `;
    const catalog = parseIrsDownloadsHtml(html);
    expect(catalog.archives.map((a) => a.filename)).toEqual([
      '2026_TEOS_XML_05A.zip',
      '2026_TEOS_XML_05B.zip',
      '2026_TEOS_XML_11A.zip',
      '2026_TEOS_XML_11D.zip',
      '2022_TEOS_XML_01A.zip',
      '2020_TEOS_XML_CT1.zip',
      'download990xml_2020_1.zip',
    ]);
    expect(catalog.archives[0]).toMatchObject({ month: 5, part: 'A', year: 2026 });
    expect(catalog.archives[5]).toMatchObject({ month: null, part: null, year: 2020 });
  });

  it('orders M, M+1 (including Dec -> next-year Jan), M-1, and caps candidates across large catalogs', () => {
    const links: string[] = [];
    for (const year of [2023, 2024, 2025, 2026]) {
      for (let m = 1; m <= 12; m++) {
        const mm = String(m).padStart(2, '0');
        links.push(
          `https://apps.irs.gov/pub/epostcard/990/xml/${year}/${year}_TEOS_XML_${mm}A.zip`,
        );
        if (m === 11 && year === 2025) {
          for (const p of ['B', 'C', 'D']) {
            links.push(`https://apps.irs.gov/pub/epostcard/990/xml/2025/2025_TEOS_XML_11${p}.zip`);
          }
        }
      }
    }
    links.push('https://apps.irs.gov/pub/epostcard/990/xml/2021/2021_TEOS_XML_01A.zip');
    for (let i = 1; i <= 8; i++) {
      links.push(`https://apps.irs.gov/pub/epostcard/990/xml/2020/download990xml_2020_${i}.zip`);
    }
    const catalog = parseIrsDownloadsHtml(links.join('\n'));

    // Multi-part November 2025 (day 317 = Nov 13): all 4 parts of month 11 first, then 12A, then 10A, capped at 12.
    const nov = selectCandidateArchives('202513179349103631', catalog);
    expect(nov.slice(0, 6).map((a) => a.filename)).toEqual([
      '2025_TEOS_XML_11A.zip',
      '2025_TEOS_XML_11B.zip',
      '2025_TEOS_XML_11C.zip',
      '2025_TEOS_XML_11D.zip',
      '2025_TEOS_XML_12A.zip',
      '2025_TEOS_XML_10A.zip',
    ]);
    expect(nov.length).toBeLessThanOrEqual(12);

    // December 2025 (day 355 = Dec 21): 2025_12A, then 2026_01A, then 2025_11A..11D.
    const dec = selectCandidateArchives('202513559349100001', catalog);
    expect(dec.slice(0, 3).map((a) => a.filename)).toEqual([
      '2025_TEOS_XML_12A.zip',
      '2026_TEOS_XML_01A.zip',
      '2025_TEOS_XML_11A.zip',
    ]);

    // Annual 2021 returns single archive regardless of dayOfYear (day 360).
    const annual = selectCandidateArchives('202143609349300304', catalog);
    expect(annual.map((a) => a.filename)).toEqual(['2021_TEOS_XML_01A.zip']);

    // Legacy 2020 returns all 8 legacy archives.
    const legacy = selectCandidateArchives('202002929349300105', catalog);
    expect(legacy).toHaveLength(8);

    // Leap year boundary: 2024 day 60 = Feb 29 (month 2), 2025 day 60 = Mar 1 (month 3).
    expect(selectCandidateArchives('202400609349300001', catalog)[0]?.filename).toBe(
      '2024_TEOS_XML_02A.zip',
    );
    expect(selectCandidateArchives('202500609349300001', catalog)[0]?.filename).toBe(
      '2025_TEOS_XML_03A.zip',
    );

    expect(selectCandidateArchives('not-an-id', catalog)).toEqual([]);
  });

  it('falls back to next-year annual and CT1 archives for late-Nov 2021, 2019, and 2018 while returning empty for 2016', () => {
    const links = [
      'https://apps.irs.gov/pub/epostcard/990/xml/2023/2023_TEOS_XML_01A.zip',
      'https://apps.irs.gov/pub/epostcard/990/xml/2023/2023_TEOS_XML_02A.zip',
      'https://apps.irs.gov/pub/epostcard/990/xml/2022/2022_TEOS_XML_01A.zip',
      'https://apps.irs.gov/pub/epostcard/990/xml/2021/2021_TEOS_XML_01A.zip',
      'https://apps.irs.gov/pub/epostcard/990/xml/2020/2020_TEOS_XML_CT1.zip',
      ...Array.from(
        { length: 8 },
        (_, i) =>
          `https://apps.irs.gov/pub/epostcard/990/xml/2020/download990xml_2020_${i + 1}.zip`,
      ),
      'https://apps.irs.gov/pub/epostcard/990/xml/2019/2019_TEOS_XML_CT1.zip',
      ...Array.from(
        { length: 8 },
        (_, i) =>
          `https://apps.irs.gov/pub/epostcard/990/xml/2019/download990xml_2019_${i + 1}.zip`,
      ),
    ];
    const catalog = parseIrsDownloadsHtml(links.join('\n'));

    // Late-Nov 2021 (day 321 = Nov 17) falls back to annual 2022_TEOS_XML_01A.zip after 2021.
    const lateNov2021 = selectCandidateArchives('202103219349100800', catalog);
    expect(lateNov2021.map((a) => a.filename)).toEqual([
      '2021_TEOS_XML_01A.zip',
      '2022_TEOS_XML_01A.zip',
    ]);

    // 2019 return (both mid-year and late-Nov) checks 2019 archives first, then includes 2020_TEOS_XML_CT1.zip.
    const mid2019 = selectCandidateArchives('201901029349100000', catalog);
    expect(mid2019.slice(0, 9).every((a) => a.year === 2019)).toBe(true);
    expect(mid2019[9]?.filename).toBe('2020_TEOS_XML_CT1.zip');
    expect(mid2019.length).toBeLessThanOrEqual(12);

    const lateNov2019 = selectCandidateArchives('201903259349100001', catalog);
    expect(lateNov2019[9]?.filename).toBe('2020_TEOS_XML_CT1.zip');

    // 2018 return (no 2018 archives listed) falls back to 2019_TEOS_XML_CT1.zip first.
    const y2018 = selectCandidateArchives('201812509349300101', catalog);
    expect(y2018[0]?.filename).toBe('2019_TEOS_XML_CT1.zip');
    expect(y2018.length).toBeLessThanOrEqual(12);

    // 2016 has neither 2016 nor 2017 archives listed -> returns empty cleanly.
    expect(selectCandidateArchives('201611009349300001', catalog)).toEqual([]);
  });

  it('extracts 18-digit object IDs across bare and directory-prefixed member names', () => {
    expect(isValidObjectId('202611339349306831')).toBe(true);
    expect(isValidObjectId('20261133934930683')).toBe(false);
    expect(isValidObjectId('20261133934930683a')).toBe(false);

    expect(extractObjectIdFromMemberName('202611339349306831_public.xml')).toBe(
      '202611339349306831',
    );
    expect(extractObjectIdFromMemberName('2023_TEOS_XML_05A/202341459349301609_public.xml')).toBe(
      '202341459349301609',
    );
    expect(extractObjectIdFromMemberName('2022Redo_cycle01_41/202242869349302204_public.xml')).toBe(
      '202242869349302204',
    );
    expect(extractObjectIdFromMemberName('2021Redo_allCycles/202143609349300304_public.xml')).toBe(
      '202143609349300304',
    );
    expect(extractObjectIdFromMemberName('2023_TEOS_XML_05A/')).toBeNull();
    expect(extractObjectIdFromMemberName('readme.txt')).toBeNull();
  });

  it('parses valid Content-Range headers and rejects malformed ones', () => {
    expect(parseContentRange('bytes 0-63/1024')).toEqual({ end: 63, start: 0, totalSize: 1024 });
    expect(parseContentRange('bytes 100-99/1024')).toBeNull();
    expect(parseContentRange('bytes 0-1024/1024')).toBeNull();
    expect(parseContentRange('items 0-10/20')).toBeNull();
    expect(parseContentRange(null)).toBeNull();
  });
});

describe('fetchByteRange safety invariants', () => {
  it('cancels an HTTP 200 body unread without draining it and omits raw URLs from errors', async () => {
    let cancelCalled = false;
    let chunksPulled = 0;

    http.route({
      match: (req) => new URL(req.url).origin === 'https://apps.irs.gov',
      respond: () => {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelCalled = true;
          },
          pull(controller) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(65_536));
            if (chunksPulled >= 16) controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    const url = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    let caught: unknown;
    try {
      await fetchByteRange(url, 'bytes=-65536', makeFetchCtx());
    } catch (err) {
      caught = err;
    }

    expect(cancelCalled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(1);
    expect(caught).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: true, statusCode: 200 },
    });
    expect(JSON.stringify(caught)).not.toContain('apps.irs.gov');
    expect(JSON.stringify(caught)).not.toContain('2026_TEOS_XML_05A.zip');
  });

  it('throws ArchiveEtagMismatchError and cancels body unread when ETag changes', async () => {
    let cancelCalled = false;
    http.route({
      match: (req) => new URL(req.url).origin === 'https://apps.irs.gov',
      respond: () => {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelCalled = true;
          },
          pull(controller) {
            controller.enqueue(new Uint8Array(10));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { 'Content-Range': 'bytes 0-9/100', ETag: '"v2"' },
          status: 206,
        });
      },
    });

    await expect(
      fetchByteRange(
        'https://apps.irs.gov/pub/epostcard/990/xml/2026/test.zip',
        'bytes=0-9',
        makeFetchCtx(),
        '"v1"',
      ),
    ).rejects.toThrow(ArchiveEtagMismatchError);
    expect(cancelCalled).toBe(true);
  });

  it('propagates caller abort reason untouched', async () => {
    const controller = new AbortController();
    controller.abort('caller-aborted');

    await expect(
      fetchByteRange(
        'https://apps.irs.gov/pub/epostcard/990/xml/2026/test.zip',
        'bytes=-65536',
        makeFetchCtx(controller.signal),
      ),
    ).rejects.toBe('caller-aborted');
    expect(http.calls).toHaveLength(0);
  });

  it('keeps the default range ceiling independent of the XML limit', async () => {
    const url = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/test.zip';
    http.route({
      match: url,
      respond: () =>
        new Response(null, {
          headers: { 'Content-Range': 'bytes 0-34603008/34603009' },
          status: 206,
        }),
    });
    await expect(fetchByteRange(url, 'bytes=0-34603008', makeFetchCtx())).rejects.toThrow(
      'exceeds limit of 34603008 bytes',
    );
  });

  it('cancels an HTTP 206 response unread when Content-Range exceeds maxBytes', async () => {
    let cancelCalled = false;
    let chunksPulled = 0;

    http.route({
      match: (req) => new URL(req.url).origin === 'https://apps.irs.gov',
      respond: () => {
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelCalled = true;
          },
          pull(controller) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(65_536));
            if (chunksPulled >= 16) controller.close();
          },
        });
        return new Response(stream, {
          headers: { 'Content-Range': 'bytes 0-999999/1000000', ETag: '"v1"' },
          status: 206,
        });
      },
    });

    await expect(
      fetchByteRange(
        'https://apps.irs.gov/pub/epostcard/990/xml/2026/test.zip',
        'bytes=0-1023',
        makeFetchCtx(),
        '"v1"',
        1024,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: true },
    });
    expect(cancelCalled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(1);
  });

  it.each([
    { compressedSize: 2_000_000, uncompressedSize: 1_000, max: 4_096 },
    { compressedSize: 34_603_009, uncompressedSize: 50_000_000 },
    { compressedSize: 18_009_119, uncompressedSize: 314_572_801 },
    { compressedSize: 34_603_008, uncompressedSize: 314_572_800, accepted: true },
  ])('checks declared sizes before issuing any Range request (%o)', async (sizes) => {
    const { compressedSize, uncompressedSize, max, accepted } = sizes;
    const meta = {
      cdOffset: 100,
      cdSize: 100,
      etag: '"v1"',
      firstObjectId: '202611009349300001',
      isZip64: false,
      lastObjectId: '202611009349300001',
      totalEntries: 1,
      totalSize: 50_000_000,
      url: 'https://apps.irs.gov/pub/epostcard/990/xml/2026/test.zip',
    };
    const entry = {
      compressedSize,
      crc32: 0,
      filename: '202611009349300001_public.xml',
      localHeaderOffset: 0,
      method: ZIP_METHOD_DEFLATE,
      nameLen: 29,
      objectId: '202611009349300001',
      uncompressedSize,
      windowEnd: 75,
      windowOffset: 0,
    };

    if (accepted) {
      http.route({ match: meta.url, respond: () => new Response(null, { status: 503 }) });
      await expect(fetchAndDecompressMember(meta, entry, makeFetchCtx())).rejects.toMatchObject({
        data: { reason: 'upstream_error', retryable: true },
      });
      expect(http.calls).toHaveLength(1);
      return;
    }
    await expect(fetchAndDecompressMember(meta, entry, makeFetchCtx(), max)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'efile_too_large', retryable: false },
    });
    expect(http.calls).toHaveLength(0);
  });
});

describe('ZIP32 / ZIP64 Range parsing and Central Directory binary search', () => {
  it('reads a small ZIP32 archive in 2 requests (tail covers full CD + member fetch)', async () => {
    const xmlA = '<Return><A>first</A></Return>';
    const xmlB = '<Return><B>second</B></Return>';
    const zipBytes = buildSyntheticZip([
      { name: '202611009349300001_public.xml', payload: encoder.encode(xmlA) },
      { name: '202611009349300002_public.xml', payload: encoder.encode(xmlB) },
    ]);

    const url = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_04A.zip';
    http.route({
      match: url,
      respond: makeRangeResponder(() => ({ bytes: zipBytes, etag: '"zip32-v1"' })),
    });

    const ctx = makeFetchCtx();
    const tail = await readArchiveTail(url, ctx);
    expect(tail.meta.isZip64).toBe(false);
    expect(tail.meta.firstObjectId).toBe('202611009349300001');
    expect(tail.meta.lastObjectId).toBe('202611009349300002');
    expect(tail.tailCdCoveredAll).toBe(true);

    const { entry } = await findMemberInCentralDirectory(
      tail.meta,
      '202611009349300001',
      ctx,
      tail,
    );
    expect(entry?.objectId).toBe('202611009349300001');

    const extracted = await fetchAndDecompressMember(tail.meta, entry!, ctx);
    expect(new TextDecoder().decode(extracted)).toBe(xmlA);
    expect(http.calls).toHaveLength(2);
  });

  it('binary-searches a large ZIP64 archive with directory prefixes, ZIP64 extra fields, and oversized local extra field', async () => {
    // Generate 3,500 directory-prefixed entries (~390 KB Central Directory -> multiple 128 KiB bisections).
    const members: SyntheticZipMember[] = [
      // Directory entry with no object_id at index 0 — must be skipped gracefully.
      { method: ZIP_METHOD_STORED, name: '2023_TEOS_XML_05A/', payload: new Uint8Array(0) },
    ];

    const targetIdx = 1111;
    let targetObjectId = '';
    for (let i = 0; i < 3500; i++) {
      // Introduce a sparse 5th-digit gap halfway through (mimicking IRS 20230.. / 20234.. jump).
      const fifth = i < 1750 ? '1' : '4';
      const id = `2023${fifth}140${String(1000000000 + i * 7).padStart(10, '0')}`;
      if (i === targetIdx) targetObjectId = id;
      members.push({
        localExtraBytes: i === targetIdx ? 400 : 0, // > 256-byte slack -> exercises remainder Range read
        method: i === targetIdx ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORED,
        name: `2023_TEOS_XML_05A/${id}_public.xml`,
        payload: encoder.encode(i === targetIdx ? `<Return id="${id}"/>` : '<R/>'),
      });
    }

    const zipBytes = buildSyntheticZip(members, {
      forceZip64: true,
      forceZip64EntryExtra: true,
    });

    const url = 'https://apps.irs.gov/pub/epostcard/990/xml/2023/2023_TEOS_XML_05A.zip';
    http.route({
      match: url,
      respond: makeRangeResponder(() => ({ bytes: zipBytes, etag: '"zip64-v1"' })),
    });

    const ctx = makeFetchCtx();
    const tail = await readArchiveTail(url, ctx);
    expect(tail.meta.isZip64).toBe(true);
    expect(tail.meta.totalEntries).toBe(3501);
    expect(tail.meta.firstObjectId).toBeNull(); // CD is ~410 KB > 64 KB tail
    expect(tail.meta.lastObjectId).toBe(
      `20234140${String(1000000000 + 3499 * 7).padStart(10, '0')}`,
    );

    const { entry, updatedMeta } = await findMemberInCentralDirectory(
      tail.meta,
      targetObjectId,
      ctx,
      tail,
    );
    expect(updatedMeta.firstObjectId).toBe('202311401000000000');
    expect(entry?.objectId).toBe(targetObjectId);
    // Tail (1) + head (1) + <= 4 binary search windows = <= 6 Range requests before member fetch!
    expect(http.calls.length).toBeLessThanOrEqual(6);

    const callsBeforeMember = http.calls.length;
    const xmlBytes = await fetchAndDecompressMember(updatedMeta, entry!, ctx);
    expect(new TextDecoder().decode(xmlBytes)).toBe(`<Return id="${targetObjectId}"/>`);
    // 400-byte local extra field exceeded 256-byte slack -> exactly 2 Range requests for member.
    expect(http.calls.length - callsBeforeMember).toBe(2);

    // Missing ID strictly between two existing IDs returns null cleanly without throwing.
    const gapId = `${targetObjectId.slice(0, -1)}${Number(targetObjectId.slice(-1)) + 1}`;
    const miss = await findMemberInCentralDirectory(updatedMeta, gapId, ctx);
    expect(miss.entry).toBeNull();

    // Missing ID outside cached [firstObjectId, lastObjectId] prunes with 0 HTTP requests.
    const callsBeforePrune = http.calls.length;
    expect(
      (await findMemberInCentralDirectory(updatedMeta, '202300000000000001', ctx)).entry,
    ).toBeNull();
    expect(
      (await findMemberInCentralDirectory(updatedMeta, '202399999999999999', ctx)).entry,
    ).toBeNull();
    expect(http.calls.length).toBe(callsBeforePrune);
  });

  it('fetches ZIP64 Locator and ZIP64 EOCD separately when a large archive comment pushes them outside the 64 KiB tail', async () => {
    const xml = '<Return><Ok>true</Ok></Return>';

    // Case 1: Locator inline (20 B before EOCD), ZIP64 EOCD (56 B) outside the 64 KiB tail -> 2 requests.
    const zipInlineLoc = buildSyntheticZip(
      [{ name: '202611009349300001_public.xml', payload: encoder.encode(xml) }],
      { commentBytes: 65_480, forceZip64: true },
    );
    const url1 = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/commented-1.zip';
    http.route({
      match: url1,
      respond: makeRangeResponder(() => ({ bytes: zipInlineLoc, etag: '"commented-1"' })),
    });

    const ctx = makeFetchCtx();
    const tail1 = await readArchiveTail(url1, ctx);
    expect(tail1.meta.isZip64).toBe(true);
    expect(tail1.meta.totalEntries).toBe(1);
    expect(http.calls).toHaveLength(2); // tail + fallback ZIP64 EOCD read

    // Case 2: Both Locator and ZIP64 EOCD outside the 64 KiB tail -> 3 requests.
    const zipExternalLoc = buildSyntheticZip(
      [{ name: '202611009349300001_public.xml', payload: encoder.encode(xml) }],
      { commentBytes: 65_500, forceZip64: true },
    );
    const url2 = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/commented-2.zip';
    http.route({
      match: url2,
      respond: makeRangeResponder(() => ({ bytes: zipExternalLoc, etag: '"commented-2"' })),
    });

    const callsBefore2 = http.calls.length;
    const tail2 = await readArchiveTail(url2, ctx);
    expect(tail2.meta.isZip64).toBe(true);
    expect(tail2.meta.totalEntries).toBe(1);
    expect(http.calls.length - callsBefore2).toBe(3); // tail + locator + ZIP64 EOCD

    const { entry } = await findMemberInCentralDirectory(tail2.meta, '202611009349300001', ctx);
    expect(entry?.objectId).toBe('202611009349300001');
  });

  it('extracts a 0-byte stored member with a 300-byte local extra field in a single Range read', async () => {
    const zipBytes = buildSyntheticZip([
      {
        localExtraBytes: 300,
        method: ZIP_METHOD_STORED,
        name: '202611009349300001_public.xml',
        payload: new Uint8Array(0),
      },
    ]);
    const url = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/empty-large-extra.zip';
    http.route({
      match: url,
      respond: makeRangeResponder(() => ({ bytes: zipBytes, etag: '"empty-extra"' })),
    });

    const ctx = makeFetchCtx();
    const tail = await readArchiveTail(url, ctx);
    const { entry } = await findMemberInCentralDirectory(
      tail.meta,
      '202611009349300001',
      ctx,
      tail,
    );
    expect(entry?.compressedSize).toBe(0);

    const callsBeforeMember = http.calls.length;
    const extracted = await fetchAndDecompressMember(tail.meta, entry!, ctx);
    expect(extracted).toEqual(new Uint8Array(0));
    expect(http.calls.length - callsBeforeMember).toBe(1);
  });
});

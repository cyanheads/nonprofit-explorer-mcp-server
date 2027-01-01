/**
 * @fileoverview HTTP byte-range ZIP32/ZIP64 reader and IRS Form 990 archive catalog selector.
 * Fetches only archive tails, Central Directory midpoint windows, and the single target member
 * while enforcing HTTP 206 status, unread cancellation of non-206 bodies, and ETag consistency.
 * @module services/irs-efile/zip-range-reader
 */

import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { decompressMember } from './deflate64.js';
import {
  type IrsArchiveCatalog,
  type IrsArchiveEntry,
  MAX_UNCOMPRESSED_XML_BYTES,
  type ZipArchiveMeta,
  type ZipCentralDirEntry,
} from './types.js';

/** Canonical IRS page listing Form 990-series XML bulk ZIP archives (2019–present). */
export const IRS_DOWNLOADS_PAGE_URL =
  'https://www.irs.gov/charities-non-profits/form-990-series-downloads';

/** Origin and path prefix shared by all IRS bulk XML ZIP downloads. */
const IRS_XML_ARCHIVE_PREFIX = 'https://apps.irs.gov/pub/epostcard/990/xml/';

/** Tail read window covering EOCD, ZIP64 EOCD, and ~700–873 trailing Central Directory entries. */
const TAIL_READ_BYTES = 65_536;

/** Head read window used to lazily establish `firstObjectId` on large multi-MB Central Directories. */
const HEAD_READ_BYTES = 4_096;

/** Midpoint binary-search window width over the Central Directory (128 KiB). */
const CD_SEARCH_WINDOW_BYTES = 131_072;

/** Extra bytes read alongside Local File Header + compressed payload to absorb local extra fields. */
const LOCAL_HEADER_SLACK_BYTES = 256;

/** Additional byte headroom above `maxOutputBytes` permitted for compressed member payloads (1 MiB). */
const COMPRESSED_SIZE_HEADROOM_BYTES = 1_048_576;

/** Bound the range download independently of the decompressed XML allowance. */
const MAX_COMPRESSED_BYTES = 33 * 1024 * 1024;

/** Upper bound on candidate archives probed for one lookup so a miss never scans the full catalog. */
const MAX_CANDIDATE_ARCHIVES = 12;

/** Maximum binary-search iterations over a single archive's Central Directory. */
const MAX_BINARY_SEARCH_ITERS = 32;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EXTRA_HEADER_ID = 0x0001;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

const utf8Decoder = new TextDecoder('utf-8');

/** Internal marker thrown when an archive's `ETag` changes between Range reads. */
export class ArchiveEtagMismatchError extends Error {
  constructor() {
    super('IRS archive ETag changed during byte-range lookup.');
    this.name = 'ArchiveEtagMismatchError';
  }
}

/** Shared context passed into HTTP Range operations. */
export interface RangeFetchContext {
  /** Combined abort signal carrying both caller cancellation and shared deadline expiry. */
  readonly combinedSignal: AbortSignal;
  /** `fetch` implementation to invoke. */
  readonly fetchImpl: typeof fetch;
  /** Returns `true` when the shared deadline (not caller cancellation) fired. */
  readonly isTimeout: () => boolean;
  /** External caller/load signal; if aborted, its reason propagates untouched. */
  readonly loadSignal: AbortSignal;
}

/** Result of a validated HTTP 206 Range request. */
export interface ByteRangeResponse {
  readonly bytes: Uint8Array;
  readonly end: number;
  readonly etag: string | null;
  readonly start: number;
  readonly totalSize: number;
}

/** Result of parsing an archive's tail Range response (metadata plus tail CD entries). */
export interface ParsedArchiveTail {
  readonly meta: ZipArchiveMeta;
  readonly tailCdCoveredAll: boolean;
  readonly tailCdStart: number;
  readonly tailEntries: ZipCentralDirEntry[];
}

function toSafeNumber(value: bigint, field: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw serviceUnavailable(`IRS archive ${field} exceeds JavaScript safe integer range.`, {
      reason: 'upstream_error',
      retryable: true,
    });
  }
  return Number(value);
}

/** Return `true` when `value` is strictly 18 ASCII digits. */
export function isValidObjectId(value: string): boolean {
  if (value.length !== 18) return false;
  for (let i = 0; i < 18; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/**
 * Extract the 18-digit IRS `object_id` from a ZIP member path such as
 * `202611339349306831_public.xml` or `2023_TEOS_XML_05A/202341459349301609_public.xml`.
 */
export function extractObjectIdFromMemberName(filename: string): string | null {
  const slashIdx = filename.lastIndexOf('/');
  const basename = slashIdx >= 0 ? filename.slice(slashIdx + 1) : filename;
  if (basename.length !== 29) return null;
  if (!basename.toLowerCase().endsWith('_public.xml')) return null;
  const candidate = basename.slice(0, 18);
  return isValidObjectId(candidate) ? candidate : null;
}

/**
 * Parse all IRS Form 990 XML ZIP archive URLs from the IRS downloads HTML page.
 * Linear O(n) scan; deduplicates by URL while preserving page order.
 */
export function parseIrsDownloadsHtml(html: string): IrsArchiveCatalog {
  const seen = new Set<string>();
  const archives: IrsArchiveEntry[] = [];
  const prefix = IRS_XML_ARCHIVE_PREFIX;
  let searchFrom = 0;

  while (searchFrom < html.length) {
    const start = html.indexOf(prefix, searchFrom);
    if (start === -1) break;

    let end = start + prefix.length;
    while (end < html.length) {
      const ch = html.charCodeAt(end);
      // Stop at quotes, whitespace, angle brackets, or fragment/query delimiters.
      if (ch <= 32 || ch === 34 || ch === 39 || ch === 60 || ch === 62 || ch === 35 || ch === 63) {
        break;
      }
      end++;
    }
    searchFrom = end;

    const url = html.slice(start, end);
    if (!url.toLowerCase().endsWith('.zip')) continue;
    if (seen.has(url)) continue;

    const rest = url.slice(prefix.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx !== 4) continue;
    const yearStr = rest.slice(0, 4);
    const filename = rest.slice(5);
    if (!/^\d{4}$/.test(yearStr) || filename.length === 0 || filename.includes('/')) continue;

    const year = Number(yearStr);
    const monthlyMatch = /^\d{4}_TEOS_XML_(\d{2})([A-Z]+)\.zip$/i.exec(filename);
    let month: number | null = null;
    let part: string | null = null;
    if (monthlyMatch) {
      const parsedMonth = Number(monthlyMatch[1]);
      if (parsedMonth >= 1 && parsedMonth <= 12) {
        month = parsedMonth;
        part = (monthlyMatch[2] ?? '').toUpperCase();
      }
    }

    seen.add(url);
    archives.push({ filename, month, part, url, year });
  }

  return { archives };
}

/** Derive calendar month (1–12) from a year and 1-based day-of-year, accounting for leap years. */
function monthFromDayOfYear(year: number, dayOfYear: number): number | null {
  if (dayOfYear < 1 || dayOfYear > 366) return null;
  const date = new Date(Date.UTC(year, 0, dayOfYear));
  if (date.getUTCFullYear() !== year) return null;
  return date.getUTCMonth() + 1;
}

/** Deduplicate archive entries by URL while preserving order. */
function uniqueArchivesByUrl(entries: readonly IrsArchiveEntry[]): IrsArchiveEntry[] {
  const seen = new Set<string>();
  const out: IrsArchiveEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    out.push(entry);
  }
  return out;
}

/**
 * Select and prioritize candidate IRS ZIP archives for an 18-digit `objectId`.
 *
 * For monthly years, prioritizes all parts of derived month `M` (regardless of suffix letter),
 * then month `M + 1` (including `(year + 1)` month 1 / annual / CT1 fallback when `M === 12`),
 * then month `M - 1`, then remaining archives of `year` by month proximity, with next-year
 * fallback appended as the final tier when `M === 11`, capped at `MAX_CANDIDATE_ARCHIVES`.
 * For annual (2021–2022) or legacy (2018–2020) years, includes all archives for `year` followed
 * by eligible `year + 1` annual/CT1 fallback archives.
 */
export function selectCandidateArchives(
  objectId: string,
  catalog: IrsArchiveCatalog,
): IrsArchiveEntry[] {
  if (!isValidObjectId(objectId)) return [];
  const year = Number(objectId.slice(0, 4));
  const dayOfYear = Number(objectId.slice(5, 8));
  const derivedMonth = monthFromDayOfYear(year, dayOfYear);

  const yearArchives = catalog.archives.filter((a) => a.year === year);
  const distinctMonths = new Set(yearArchives.map((a) => a.month).filter((m) => m !== null));

  const nextYearArchives = catalog.archives.filter((a) => a.year === year + 1);
  const nextYearJanOrSingle =
    nextYearArchives.length === 1
      ? nextYearArchives
      : nextYearArchives.filter((a) => a.month === 1);
  // Prioritize TEOS_XML (e.g. CT1 catch-up) archives ahead of numbered legacy archives.
  const nextYearNonMonthly = [
    ...nextYearArchives.filter((a) => a.month === null && /^\d{4}_TEOS_XML_/i.test(a.filename)),
    ...nextYearArchives.filter((a) => a.month === null && !/^\d{4}_TEOS_XML_/i.test(a.filename)),
  ];

  let nextYearFallback: IrsArchiveEntry[] = [];
  if (yearArchives.length <= 1 || (derivedMonth !== null && derivedMonth >= 11)) {
    nextYearFallback = uniqueArchivesByUrl([...nextYearJanOrSingle, ...nextYearNonMonthly]);
  } else if (distinctMonths.size === 0) {
    nextYearFallback = nextYearNonMonthly;
  }

  if (yearArchives.length === 0 && nextYearFallback.length === 0) {
    return [];
  }

  // Annual (1 ZIP), missing prior year with next-year fallback (e.g. 2018 -> 2019 CT1),
  // or legacy non-monthly years (2019–2020): check year's archives first, then next-year fallback.
  if (yearArchives.length <= 1 || distinctMonths.size <= 1 || derivedMonth === null) {
    return uniqueArchivesByUrl([...yearArchives, ...nextYearFallback]).slice(
      0,
      MAX_CANDIDATE_ARCHIVES,
    );
  }

  const ordered: IrsArchiveEntry[] = [];
  const added = new Set<string>();
  const pushUnique = (entries: readonly IrsArchiveEntry[], cap = MAX_CANDIDATE_ARCHIVES): void => {
    for (const entry of entries) {
      if (ordered.length >= cap) return;
      if (added.has(entry.url)) continue;
      added.add(entry.url);
      ordered.push(entry);
    }
  };

  // 1. All parts of derived month M.
  pushUnique(yearArchives.filter((a) => a.month === derivedMonth));

  // 2. All parts of month M + 1 (or next year's January / annual / CT1 fallback when M === 12).
  if (derivedMonth < 12) {
    pushUnique(yearArchives.filter((a) => a.month === derivedMonth + 1));
  } else {
    pushUnique(nextYearFallback);
  }

  // 3. All parts of month M - 1 for month-boundary safety.
  if (derivedMonth > 1) {
    pushUnique(yearArchives.filter((a) => a.month === derivedMonth - 1));
  }

  // 4. Non-monthly archives in the same year, if any.
  pushUnique(yearArchives.filter((a) => a.month === null));

  // 5. Fallback to remaining archives of the same year ordered by proximity to M,
  // preserving tail capacity for late-November next-year fallback archives.
  const remaining = yearArchives
    .filter((a) => !added.has(a.url))
    .sort((a, b) => {
      const da = a.month === null ? 99 : Math.abs(a.month - derivedMonth);
      const db = b.month === null ? 99 : Math.abs(b.month - derivedMonth);
      return da - db;
    });
  const reservedNextYear = derivedMonth === 11 ? Math.min(nextYearFallback.length, 2) : 0;
  const yearCap = Math.max(ordered.length, MAX_CANDIDATE_ARCHIVES - reservedNextYear);
  pushUnique(remaining, yearCap);

  // 6. Final fallback tier for late-November returns carried into next year's opening archive.
  if (derivedMonth === 11) {
    pushUnique(nextYearFallback);
  }

  return ordered;
}

/** Parse and validate an HTTP `Content-Range: bytes <start>-<end>/<total>` header. */
export function parseContentRange(
  header: string | null,
): { readonly end: number; readonly start: number; readonly totalSize: number } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const totalSize = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(totalSize) ||
    start < 0 ||
    end < start ||
    end >= totalSize
  ) {
    return null;
  }
  return { end, start, totalSize };
}

/** Cancel a response body unread without propagating cleanup errors. */
async function cancelBodyUnread(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream-cancel errors on rejected responses.
  }
}

/**
 * Issue a single HTTP `Range` request and strictly require `206 Partial Content`.
 * Enforces an upper ceiling of `maxBytes` on both the `Content-Range` span and decoded body;
 * any non-206 or oversized response has its body cancelled unread immediately.
 */
export async function fetchByteRange(
  url: string,
  rangeHeader: string,
  fetchCtx: RangeFetchContext,
  expectedEtag?: string | null,
  maxBytes: number = MAX_COMPRESSED_BYTES,
): Promise<ByteRangeResponse> {
  fetchCtx.loadSignal.throwIfAborted();
  if (fetchCtx.combinedSignal.aborted) {
    if (fetchCtx.isTimeout()) {
      throw timeout('IRS Form 990 archive request timed out.', {
        reason: 'timeout',
        retryable: true,
      });
    }
    fetchCtx.combinedSignal.throwIfAborted();
  }

  let response: Response;
  try {
    response = await fetchCtx.fetchImpl(url, {
      headers: { Range: rangeHeader },
      signal: fetchCtx.combinedSignal,
    });
  } catch (err) {
    if (fetchCtx.loadSignal.aborted) fetchCtx.loadSignal.throwIfAborted();
    if (fetchCtx.isTimeout()) {
      throw timeout(
        'IRS Form 990 archive request timed out.',
        { reason: 'timeout', retryable: true },
        { cause: err },
      );
    }
    throw serviceUnavailable(
      'Network error reaching IRS Form 990 archive.',
      { reason: 'upstream_error', retryable: true },
      { cause: err },
    );
  }

  if (response.status !== 206) {
    await cancelBodyUnread(response);
    if (response.status === 200) {
      throw serviceUnavailable('IRS archive server ignored byte-range request.', {
        reason: 'upstream_error',
        retryable: true,
        statusCode: 200,
      });
    }
    throw serviceUnavailable(
      `IRS Form 990 archive returned unexpected HTTP status ${response.status}.`,
      {
        reason: 'upstream_error',
        retryable: true,
        statusCode: response.status,
      },
    );
  }

  const etag = response.headers.get('etag');
  if (expectedEtag != null && etag !== null && etag !== expectedEtag) {
    await cancelBodyUnread(response);
    throw new ArchiveEtagMismatchError();
  }

  const parsedRange = parseContentRange(response.headers.get('content-range'));
  if (!parsedRange) {
    await cancelBodyUnread(response);
    throw serviceUnavailable('IRS Form 990 archive returned invalid Content-Range header.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const rangeLen = parsedRange.end - parsedRange.start + 1;
  if (rangeLen > maxBytes) {
    await cancelBodyUnread(response);
    throw serviceUnavailable(
      `IRS Form 990 archive byte-range length (${rangeLen} bytes) exceeds limit of ${maxBytes} bytes.`,
      { reason: 'upstream_error', retryable: true },
    );
  }

  let rawBuffer: ArrayBuffer;
  try {
    rawBuffer = await response.arrayBuffer();
  } catch (err) {
    if (fetchCtx.loadSignal.aborted) fetchCtx.loadSignal.throwIfAborted();
    if (fetchCtx.isTimeout()) {
      throw timeout(
        'IRS Form 990 archive read timed out.',
        { reason: 'timeout', retryable: true },
        { cause: err },
      );
    }
    throw serviceUnavailable(
      'Failed reading IRS Form 990 archive byte range.',
      { reason: 'upstream_error', retryable: true },
      { cause: err },
    );
  }

  fetchCtx.loadSignal.throwIfAborted();

  const bytes = new Uint8Array(rawBuffer);
  if (bytes.byteLength > maxBytes) {
    throw serviceUnavailable(
      `IRS Form 990 archive response length (${bytes.byteLength} bytes) exceeds limit of ${maxBytes} bytes.`,
      { reason: 'upstream_error', retryable: true },
    );
  }
  if (bytes.byteLength !== rangeLen) {
    throw serviceUnavailable(
      `IRS archive byte-range length mismatch (got ${bytes.byteLength}, expected ${rangeLen}).`,
      { reason: 'upstream_error', retryable: true },
    );
  }

  return {
    bytes,
    end: parsedRange.end,
    etag,
    start: parsedRange.start,
    totalSize: parsedRange.totalSize,
  };
}

/**
 * Parse a single Central Directory header at `offset` within `buf`, applying ZIP64 extra-field
 * overrides (`0x0001`) when any 32-bit field holds `0xffffffff`.
 */
function parseCentralDirHeaderAt(
  buf: Uint8Array,
  view: DataView,
  offset: number,
): { readonly entry: ZipCentralDirEntry | null; readonly nextOffset: number } | null {
  if (offset + 46 > buf.byteLength) return null;
  if (view.getUint32(offset, true) !== SIG_CENTRAL_DIR_HEADER) return null;

  const method = view.getUint16(offset + 10, true);
  const crc = view.getUint32(offset + 16, true);
  const compressedSize32 = view.getUint32(offset + 20, true);
  const uncompressedSize32 = view.getUint32(offset + 24, true);
  const nameLen = view.getUint16(offset + 28, true);
  const extraLen = view.getUint16(offset + 30, true);
  const commentLen = view.getUint16(offset + 32, true);
  const localHeaderOffset32 = view.getUint32(offset + 42, true);

  const nextOffset = offset + 46 + nameLen + extraLen + commentLen;
  if (nameLen === 0 || nextOffset > buf.byteLength) return null;

  let uncompressedSize = uncompressedSize32;
  let compressedSize = compressedSize32;
  let localHeaderOffset = localHeaderOffset32;

  if (
    uncompressedSize32 === UINT32_MAX ||
    compressedSize32 === UINT32_MAX ||
    localHeaderOffset32 === UINT32_MAX
  ) {
    let extraPos = offset + 46 + nameLen;
    const extraEnd = extraPos + extraLen;
    let foundZip64 = false;

    while (extraPos + 4 <= extraEnd) {
      const headerId = view.getUint16(extraPos, true);
      const dataSize = view.getUint16(extraPos + 2, true);
      const fieldStart = extraPos + 4;
      const fieldEnd = fieldStart + dataSize;
      if (fieldEnd > extraEnd) break;

      if (headerId === ZIP64_EXTRA_HEADER_ID) {
        let p = fieldStart;
        if (uncompressedSize32 === UINT32_MAX) {
          if (p + 8 > fieldEnd) return null;
          uncompressedSize = toSafeNumber(view.getBigUint64(p, true), 'uncompressedSize');
          p += 8;
        }
        if (compressedSize32 === UINT32_MAX) {
          if (p + 8 > fieldEnd) return null;
          compressedSize = toSafeNumber(view.getBigUint64(p, true), 'compressedSize');
          p += 8;
        }
        if (localHeaderOffset32 === UINT32_MAX) {
          if (p + 8 > fieldEnd) return null;
          localHeaderOffset = toSafeNumber(view.getBigUint64(p, true), 'localHeaderOffset');
        }
        foundZip64 = true;
        break;
      }

      extraPos = fieldEnd;
    }

    if (!foundZip64) return null;
  }

  const filename = utf8Decoder.decode(buf.subarray(offset + 46, offset + 46 + nameLen));
  const objectId = extractObjectIdFromMemberName(filename);

  return {
    entry: objectId
      ? {
          compressedSize,
          crc32: crc,
          filename,
          localHeaderOffset,
          method,
          nameLen,
          objectId,
          uncompressedSize,
          windowEnd: nextOffset,
          windowOffset: offset,
        }
      : null,
    nextOffset,
  };
}

/** Check whether `sig` is a valid ZIP record signature immediately following a CD entry. */
function isValidNextRecordSignature(sig: number): boolean {
  return (
    sig === SIG_CENTRAL_DIR_HEADER ||
    sig === SIG_ZIP64_EOCD ||
    sig === SIG_ZIP64_LOCATOR ||
    sig === SIG_EOCD
  );
}

/**
 * Scan all complete IRS XML Central Directory entries inside a byte window `[windowStart, windowStart + buf.length)`.
 * Locates the first aligned `PK\x01\x02` header (validating chaining to the next record signature or
 * Central Directory end to reject false-positive signature bytes) and walks entry-by-entry.
 */
export function scanCentralDirectoryWindow(
  buf: Uint8Array,
  windowStart: number,
  cdEnd: number,
): ZipCentralDirEntry[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = -1;

  for (let i = 0; i <= buf.byteLength - 46; i++) {
    if (view.getUint32(i, true) !== SIG_CENTRAL_DIR_HEADER) continue;
    const method = view.getUint16(i + 10, true);
    const nameLen = view.getUint16(i + 28, true);
    const extraLen = view.getUint16(i + 30, true);
    const commentLen = view.getUint16(i + 32, true);
    if (method > 99 || nameLen === 0 || nameLen > 1024) continue;

    const entryEnd = i + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > buf.byteLength) continue;

    const absEnd = windowStart + entryEnd;
    if (absEnd === cdEnd || entryEnd === buf.byteLength) {
      pos = i;
      break;
    }
    if (entryEnd + 4 <= buf.byteLength) {
      const nextSig = view.getUint32(entryEnd, true);
      if (isValidNextRecordSignature(nextSig)) {
        pos = i;
        break;
      }
    }
  }

  if (pos < 0) return [];

  const entries: ZipCentralDirEntry[] = [];
  while (pos + 46 <= buf.byteLength && windowStart + pos < cdEnd) {
    const parsed = parseCentralDirHeaderAt(buf, view, pos);
    if (!parsed) break;
    if (parsed.entry) {
      entries.push(parsed.entry);
    }
    pos = parsed.nextOffset;
  }

  return entries;
}

/**
 * Fetch and parse an archive's tail (`Range: bytes=-65536`) for EOCD / ZIP64 EOCD,
 * Central Directory bounds, `ETag`, and any trailing Central Directory entries already in the tail.
 */
export async function readArchiveTail(
  url: string,
  fetchCtx: RangeFetchContext,
): Promise<ParsedArchiveTail> {
  const tailResp = await fetchByteRange(
    url,
    `bytes=-${TAIL_READ_BYTES}`,
    fetchCtx,
    undefined,
    TAIL_READ_BYTES,
  );
  const { bytes: tail, start: tailStart, totalSize, etag } = tailResp;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocdPos = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) !== SIG_EOCD) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + 22 + commentLen === tail.byteLength) {
      eocdPos = i;
      break;
    }
  }

  if (eocdPos < 0) {
    throw serviceUnavailable('IRS archive tail is missing ZIP End of Central Directory record.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const totalEntries32 = view.getUint16(eocdPos + 10, true);
  const cdSize32 = view.getUint32(eocdPos + 12, true);
  const cdOffset32 = view.getUint32(eocdPos + 16, true);

  let totalEntries = totalEntries32;
  let cdSize = cdSize32;
  let cdOffset = cdOffset32;
  let isZip64 = false;

  const hasInlineZip64Locator =
    eocdPos >= 20 && view.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR;
  const needsZip64 =
    hasInlineZip64Locator ||
    totalEntries32 === UINT16_MAX ||
    cdSize32 === UINT32_MAX ||
    cdOffset32 === UINT32_MAX;

  if (needsZip64) {
    let zip64EocdAbsOffset: number;
    if (hasInlineZip64Locator) {
      zip64EocdAbsOffset = toSafeNumber(view.getBigUint64(eocdPos - 12, true), 'zip64EocdOffset');
    } else if (eocdPos < 20 && tailStart + eocdPos >= 20) {
      const locatorAbsOffset = tailStart + eocdPos - 20;
      const locResp = await fetchByteRange(
        url,
        `bytes=${locatorAbsOffset}-${locatorAbsOffset + 19}`,
        fetchCtx,
        etag,
        20,
      );
      const locView = new DataView(
        locResp.bytes.buffer,
        locResp.bytes.byteOffset,
        locResp.bytes.byteLength,
      );
      if (locView.getUint32(0, true) !== SIG_ZIP64_LOCATOR) {
        throw serviceUnavailable('IRS ZIP64 archive is missing its ZIP64 EOCD Locator.', {
          reason: 'upstream_error',
          retryable: true,
        });
      }
      zip64EocdAbsOffset = toSafeNumber(locView.getBigUint64(8, true), 'zip64EocdOffset');
    } else {
      throw serviceUnavailable('IRS ZIP64 archive is missing its ZIP64 EOCD Locator.', {
        reason: 'upstream_error',
        retryable: true,
      });
    }
    let z64View: DataView;
    let z64Offset: number;

    const localZ64Offset = zip64EocdAbsOffset - tailStart;
    if (localZ64Offset >= 0 && localZ64Offset + 56 <= tail.byteLength) {
      z64View = view;
      z64Offset = localZ64Offset;
    } else {
      const z64Resp = await fetchByteRange(
        url,
        `bytes=${zip64EocdAbsOffset}-${zip64EocdAbsOffset + 55}`,
        fetchCtx,
        etag,
        56,
      );
      z64View = new DataView(
        z64Resp.bytes.buffer,
        z64Resp.bytes.byteOffset,
        z64Resp.bytes.byteLength,
      );
      z64Offset = 0;
    }

    if (z64View.getUint32(z64Offset, true) !== SIG_ZIP64_EOCD) {
      throw serviceUnavailable('IRS archive ZIP64 EOCD record has invalid signature.', {
        reason: 'upstream_error',
        retryable: true,
      });
    }

    totalEntries = toSafeNumber(z64View.getBigUint64(z64Offset + 32, true), 'totalEntries');
    cdSize = toSafeNumber(z64View.getBigUint64(z64Offset + 40, true), 'cdSize');
    cdOffset = toSafeNumber(z64View.getBigUint64(z64Offset + 48, true), 'cdOffset');
    isZip64 = true;
  }

  const cdEnd = cdOffset + cdSize;
  if (cdOffset < 0 || cdSize < 0 || cdEnd > totalSize) {
    throw serviceUnavailable('IRS archive Central Directory bounds exceed archive size.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const tailCdStart = Math.max(tailStart, cdOffset);
  const tailCdCoveredAll = tailStart <= cdOffset;
  let tailEntries: ZipCentralDirEntry[] = [];

  if (cdSize > 0 && tailCdStart < cdEnd) {
    const sliceStart = tailCdStart - tailStart;
    const sliceEnd = Math.min(tail.byteLength, cdEnd - tailStart);
    if (sliceEnd > sliceStart) {
      tailEntries = scanCentralDirectoryWindow(
        tail.subarray(sliceStart, sliceEnd),
        tailCdStart,
        cdEnd,
      );
    }
  }

  const firstTail = tailEntries[0];
  const lastTail = tailEntries.at(-1);

  const meta: ZipArchiveMeta = {
    cdOffset,
    cdSize,
    etag,
    firstObjectId: tailCdCoveredAll ? (firstTail?.objectId ?? null) : null,
    isZip64,
    lastObjectId: lastTail?.objectId ?? null,
    totalEntries,
    totalSize,
    url,
  };

  return { meta, tailCdCoveredAll, tailCdStart, tailEntries };
}

/**
 * Binary-search an archive's Central Directory byte range `[cdOffset, cdOffset + cdSize)` for
 * `targetObjectId` using midpoint 128 KiB byte windows aligned on exact entry boundaries.
 *
 * Also lazily populates `meta.firstObjectId` via a small 4 KiB head read when unknown so
 * multi-part months prune non-matching archives in O(1) on subsequent lookups.
 */
export async function findMemberInCentralDirectory(
  meta: ZipArchiveMeta,
  targetObjectId: string,
  fetchCtx: RangeFetchContext,
  initialTail?: {
    readonly tailCdCoveredAll: boolean;
    readonly tailCdStart: number;
    readonly tailEntries: ZipCentralDirEntry[];
  },
): Promise<{ readonly entry: ZipCentralDirEntry | null; readonly updatedMeta: ZipArchiveMeta }> {
  if (meta.cdSize === 0 || meta.totalEntries === 0) {
    return { entry: null, updatedMeta: meta };
  }

  let currentMeta = meta;
  const cdEnd = meta.cdOffset + meta.cdSize;

  // Check entries already parsed from the tail read before making any extra Range requests.
  if (initialTail && initialTail.tailEntries.length > 0) {
    const hit = initialTail.tailEntries.find((e) => e.objectId === targetObjectId);
    if (hit) return { entry: hit, updatedMeta: currentMeta };
    if (initialTail.tailCdCoveredAll) {
      return { entry: null, updatedMeta: currentMeta };
    }
  }

  // Prune using known upper/lower archive bounds when bounds are ordered.
  const boundsOrdered =
    currentMeta.firstObjectId === null ||
    currentMeta.lastObjectId === null ||
    currentMeta.firstObjectId <= currentMeta.lastObjectId;

  if (
    boundsOrdered &&
    currentMeta.lastObjectId !== null &&
    targetObjectId > currentMeta.lastObjectId
  ) {
    return { entry: null, updatedMeta: currentMeta };
  }
  if (
    boundsOrdered &&
    currentMeta.firstObjectId !== null &&
    targetObjectId < currentMeta.firstObjectId
  ) {
    return { entry: null, updatedMeta: currentMeta };
  }

  let lo = currentMeta.cdOffset;
  let hi = cdEnd;

  // Narrow upper bound if this call already scanned the trailing CD window.
  const firstTailEntry = initialTail?.tailEntries[0];
  if (initialTail && firstTailEntry) {
    const firstTailAbsOffset = initialTail.tailCdStart + firstTailEntry.windowOffset;
    if (targetObjectId > firstTailEntry.objectId) {
      // Target falls inside the tail window we already searched and missed.
      return { entry: null, updatedMeta: currentMeta };
    }
    if (firstTailAbsOffset < hi) {
      hi = firstTailAbsOffset;
    }
  }

  // Lazily establish `firstObjectId` with a single small head window so wrong multi-part archives prune fast.
  if (currentMeta.firstObjectId === null && hi - lo > CD_SEARCH_WINDOW_BYTES) {
    const headEnd = Math.min(hi, lo + HEAD_READ_BYTES);
    const headResp = await fetchByteRange(
      currentMeta.url,
      `bytes=${lo}-${headEnd - 1}`,
      fetchCtx,
      currentMeta.etag,
      HEAD_READ_BYTES,
    );
    const headEntries = scanCentralDirectoryWindow(headResp.bytes, lo, cdEnd);
    const firstHead = headEntries[0];
    if (firstHead) {
      currentMeta = { ...currentMeta, firstObjectId: firstHead.objectId };
      const hit = headEntries.find((e) => e.objectId === targetObjectId);
      if (hit) return { entry: hit, updatedMeta: currentMeta };
      if (
        (currentMeta.lastObjectId === null || firstHead.objectId <= currentMeta.lastObjectId) &&
        targetObjectId < firstHead.objectId
      ) {
        return { entry: null, updatedMeta: currentMeta };
      }
      const lastHead = headEntries.at(-1);
      if (lastHead) {
        if (targetObjectId < lastHead.objectId) {
          // Fell between two consecutive entries inside the head window.
          return { entry: null, updatedMeta: currentMeta };
        }
        lo = lo + lastHead.windowEnd;
      }
    }
  }

  for (let iter = 0; iter < MAX_BINARY_SEARCH_ITERS && lo < hi; iter++) {
    const span = hi - lo;
    const isFinalWindow = span <= CD_SEARCH_WINDOW_BYTES;

    const winStart = isFinalWindow
      ? lo
      : Math.max(lo, Math.floor((lo + hi) / 2) - Math.floor(CD_SEARCH_WINDOW_BYTES / 2));
    const winEnd = isFinalWindow ? hi : Math.min(hi, winStart + CD_SEARCH_WINDOW_BYTES);

    const resp = await fetchByteRange(
      currentMeta.url,
      `bytes=${winStart}-${winEnd - 1}`,
      fetchCtx,
      currentMeta.etag,
      CD_SEARCH_WINDOW_BYTES,
    );

    const entries = scanCentralDirectoryWindow(resp.bytes, winStart, cdEnd);
    if (entries.length === 0) {
      return { entry: null, updatedMeta: currentMeta };
    }

    if (winStart === currentMeta.cdOffset && currentMeta.firstObjectId === null) {
      currentMeta = { ...currentMeta, firstObjectId: entries[0]?.objectId ?? null };
    }

    const hit = entries.find((e) => e.objectId === targetObjectId);
    if (hit) {
      return { entry: hit, updatedMeta: currentMeta };
    }

    if (isFinalWindow) {
      return { entry: null, updatedMeta: currentMeta };
    }

    const first = entries[0];
    const last = entries.at(-1);
    if (!first || !last) {
      return { entry: null, updatedMeta: currentMeta };
    }

    const prevSpan = hi - lo;
    if (targetObjectId < first.objectId) {
      hi = winStart + first.windowOffset;
    } else if (targetObjectId > last.objectId) {
      lo = winStart + last.windowEnd;
    } else {
      // Strictly between the first and last entries of a contiguous window, yet absent.
      return { entry: null, updatedMeta: currentMeta };
    }

    if (hi - lo >= prevSpan) {
      throw serviceUnavailable('IRS archive Central Directory search failed to narrow range.', {
        reason: 'upstream_error',
        retryable: true,
      });
    }
  }

  return { entry: null, updatedMeta: currentMeta };
}

/** Check the directory entry before reserving memory or requesting the payload. */
export function memberSizeRefusal(
  entry: ZipCentralDirEntry,
  maxOutputBytes: number = MAX_UNCOMPRESSED_XML_BYTES,
): string | null {
  const maxCompressedBytes = Math.min(
    MAX_COMPRESSED_BYTES,
    maxOutputBytes + COMPRESSED_SIZE_HEADROOM_BYTES,
  );
  if (entry.compressedSize > maxCompressedBytes) {
    return `IRS XML member compressed size (${entry.compressedSize} bytes) exceeds limit of ${maxCompressedBytes} bytes.`;
  }
  if (entry.uncompressedSize > maxOutputBytes) {
    return `IRS XML member uncompressed size (${entry.uncompressedSize} bytes) exceeds limit of ${maxOutputBytes} bytes.`;
  }
  return null;
}

/**
 * Fetch, verify, and decompress a single XML member from an IRS archive.
 * Reads the Local File Header plus compressed payload in one HTTP 206 Range request using
 * a 256-byte extra-field slack window, issuing a follow-up Range read only if the local extra
 * field exceeds that slack.
 */
export async function fetchAndDecompressMember(
  meta: ZipArchiveMeta,
  entry: ZipCentralDirEntry,
  fetchCtx: RangeFetchContext,
  maxOutputBytes: number = MAX_UNCOMPRESSED_XML_BYTES,
): Promise<Uint8Array> {
  const refusal = memberSizeRefusal(entry, maxOutputBytes);
  if (refusal) {
    throw serviceUnavailable(refusal, { reason: 'efile_too_large', retryable: false });
  }

  const initialEnd = Math.min(
    meta.totalSize - 1,
    entry.localHeaderOffset +
      30 +
      entry.nameLen +
      entry.compressedSize +
      LOCAL_HEADER_SLACK_BYTES -
      1,
  );
  if (initialEnd < entry.localHeaderOffset + 29) {
    throw serviceUnavailable('IRS archive Local File Header offset exceeds archive size.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const initialRangeBytes = initialEnd - entry.localHeaderOffset + 1;
  const resp = await fetchByteRange(
    meta.url,
    `bytes=${entry.localHeaderOffset}-${initialEnd}`,
    fetchCtx,
    meta.etag,
    initialRangeBytes,
  );

  const view = new DataView(resp.bytes.buffer, resp.bytes.byteOffset, resp.bytes.byteLength);
  if (view.getUint32(0, true) !== SIG_LOCAL_FILE_HEADER) {
    throw serviceUnavailable('IRS archive Local File Header has invalid signature.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const localNameLen = view.getUint16(26, true);
  const localExtraLen = view.getUint16(28, true);
  const dataStart = 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  let compressed: Uint8Array;
  if (entry.compressedSize === 0) {
    compressed = new Uint8Array(0);
  } else if (dataEnd <= resp.bytes.byteLength) {
    compressed = resp.bytes.subarray(dataStart, dataEnd);
  } else {
    const absDataStart = entry.localHeaderOffset + dataStart;
    const absDataEnd = absDataStart + entry.compressedSize - 1;
    if (absDataEnd >= meta.totalSize) {
      throw serviceUnavailable('IRS archive compressed payload extends past end of archive.', {
        reason: 'upstream_error',
        retryable: true,
      });
    }

    const haveBytes = Math.max(0, resp.bytes.byteLength - dataStart);
    const missingStart = absDataStart + haveBytes;
    const remainderRangeBytes = absDataEnd - missingStart + 1;
    const extraResp = await fetchByteRange(
      meta.url,
      `bytes=${missingStart}-${absDataEnd}`,
      fetchCtx,
      meta.etag,
      remainderRangeBytes,
    );

    compressed = new Uint8Array(entry.compressedSize);
    if (haveBytes > 0) {
      compressed.set(resp.bytes.subarray(dataStart, dataStart + haveBytes), 0);
    }
    compressed.set(extraResp.bytes, haveBytes);
  }

  return decompressMember(
    compressed,
    entry.method,
    entry.uncompressedSize,
    entry.crc32,
    maxOutputBytes,
  );
}

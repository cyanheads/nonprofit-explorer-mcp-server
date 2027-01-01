/**
 * @fileoverview Shared IRS Form 990 e-file XML service with three-tier `BoundedCache`
 * (archive catalog, ZIP archive metadata, and parsed returns keyed by 18-digit `object_id`).
 * @module services/irs-efile/irs-efile-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { MemberLoadBudget } from './member-load-budget.js';
import {
  type EfileLookupResult,
  type IrsArchiveCatalog,
  type IrsArchiveEntry,
  type IrsEfileServiceOptions,
  MAX_UNCOMPRESSED_XML_BYTES,
  type ZipArchiveMeta,
} from './types.js';
import { parseEfileXml } from './xml-parser.js';
import {
  ArchiveEtagMismatchError,
  fetchAndDecompressMember,
  findMemberInCentralDirectory,
  IRS_DOWNLOADS_PAGE_URL,
  isValidObjectId,
  memberSizeRefusal,
  type ParsedArchiveTail,
  parseIrsDownloadsHtml,
  type RangeFetchContext,
  readArchiveTail,
  selectCandidateArchives,
} from './zip-range-reader.js';

const CATALOG_CACHE_MAX_BYTES = 1 * 1024 * 1024;
const ARCHIVE_META_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const PARSED_CACHE_MAX_BYTES = 320 * 1024 * 1024;
const PARSED_CACHE_MAX_ENTRY_BYTES = 192 * 1024 * 1024;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

/** Default total wall-clock budget for an uncached IRS e-file lookup (catalog + ranges + XML). */
const DEFAULT_LOOKUP_DEADLINE_MS = 30_000;

/** Standalone timeout for the shared IRS downloads-page catalog load. */
const CATALOG_LOAD_DEADLINE_MS = 15_000;

const CATALOG_CACHE_KEY = 'irs-downloads-catalog';

/** Deep-freeze a lookup result before storing it in the shared parsed cache. */
function freezeLookupResult(result: EfileLookupResult): EfileLookupResult {
  if (result.status === 'found') {
    const { filing } = result;
    if (filing.functional_expenses !== null) {
      Object.freeze(filing.functional_expenses);
    }
    Object.freeze(filing.grant_totals);
    for (const person of filing.people) {
      if (person.roles) Object.freeze(person.roles);
      Object.freeze(person);
    }
    Object.freeze(filing.people);
    for (const grant of filing.grants) Object.freeze(grant);
    Object.freeze(filing.grants);
    Object.freeze(filing);
  }
  return Object.freeze(result);
}

interface DeadlineHandle {
  readonly combinedSignal: AbortSignal;
  readonly dispose: () => void;
  readonly isTimeout: () => boolean;
}

/**
 * Create a combined `AbortSignal` that aborts when either `parentSignal` aborts or
 * `deadlineMs` elapses. Uses `AbortController` + `setTimeout` rather than `AbortSignal.timeout`
 * so fake timers and Bun/Node realms behave identically and no timer outlives the call.
 */
function createDeadlineSignal(parentSignal: AbortSignal, deadlineMs: number): DeadlineHandle {
  const controller = new AbortController();
  const timeoutReason = new DOMException('IRS e-file request timed out.', 'TimeoutError');
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason);
  };

  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return {
      combinedSignal: controller.signal,
      dispose: () => {},
      isTimeout: () => false,
    };
  }

  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timerId = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutReason);
  }, deadlineMs);

  return {
    combinedSignal: controller.signal,
    dispose: () => {
      clearTimeout(timerId);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
    isTimeout: () => timedOut && !parentSignal.aborted,
  };
}

/**
 * Shared service fetching and parsing individual IRS Form 990-series XML returns by `object_id`
 * over HTTP byte ranges with three fixed-name `BoundedCache` tiers.
 */
export class IrsEfileService {
  readonly #memberLoads = new MemberLoadBudget(MAX_UNCOMPRESSED_XML_BYTES);
  readonly #catalogCache: BoundedCache<IrsArchiveCatalog>;
  readonly #archiveMetaCache: BoundedCache<ZipArchiveMeta>;
  readonly #parsedCache: BoundedCache<EfileLookupResult>;
  readonly #fetchImpl: typeof fetch | undefined;
  readonly #lookupDeadlineMs: number;

  constructor(options: IrsEfileServiceOptions = {}) {
    this.#fetchImpl = options.fetchImpl;
    this.#lookupDeadlineMs = options.lookupDeadlineMs ?? DEFAULT_LOOKUP_DEADLINE_MS;

    const nowOption = options.now ? { now: options.now } : {};

    this.#catalogCache = new BoundedCache<IrsArchiveCatalog>({
      maxBytes: CATALOG_CACHE_MAX_BYTES,
      name: 'irs-efile-catalog',
      ttlMs: SIX_HOURS_MS,
      ...nowOption,
    });

    this.#archiveMetaCache = new BoundedCache<ZipArchiveMeta>({
      maxBytes: ARCHIVE_META_CACHE_MAX_BYTES,
      name: 'irs-efile-archive-meta',
      ttlMs: SIX_HOURS_MS,
      ...nowOption,
    });

    this.#parsedCache = new BoundedCache<EfileLookupResult>({
      maxBytes: PARSED_CACHE_MAX_BYTES,
      maxEntryBytes: PARSED_CACHE_MAX_ENTRY_BYTES,
      name: 'irs-efile-parsed',
      ttlMs: (value) => (value.status === 'found' ? ONE_HOUR_MS : FIVE_MINUTES_MS),
      ...nowOption,
    });
  }

  /**
   * Look up and parse a single IRS Form 990-series XML return by 18-digit `objectId`.
   *
   * Concurrent callers for the same `objectId` share one in-flight load via `BoundedCache`.
   * Caller cancellation (`ctx.signal`) propagates unchanged without cancelling sibling callers
   * waiting on the same key.
   *
   * @throws {McpError} `Timeout` (`reason: 'timeout'`, `retryable: true`) or `ServiceUnavailable`
   *   (`reason: 'upstream_error'`, `retryable: true`) on upstream/archive errors; throws
   *   `ctx.signal.reason` unchanged on caller cancellation.
   */
  async getEfileReturn(objectId: string, ctx: Context): Promise<EfileLookupResult> {
    ctx.signal.throwIfAborted();

    const trimmed = objectId.trim();
    if (!isValidObjectId(trimmed)) {
      return freezeLookupResult({
        detail: 'Invalid IRS e-file object ID format; expected an 18-digit identifier.',
        status: 'not_found',
      });
    }

    return await this.#parsedCache.getOrLoad(
      trimmed,
      (loadSignal) => this.#loadEfileReturn(trimmed, loadSignal, ctx),
      { signal: ctx.signal },
    );
  }

  /** Clear all three in-process caches (primarily for test isolation). */
  clearCaches(): void {
    this.#catalogCache.clear();
    this.#archiveMetaCache.clear();
    this.#parsedCache.clear();
  }

  /** Current estimated byte usage across the parsed-return cache (diagnostic/testing helper). */
  get parsedCacheBytes(): number {
    return this.#parsedCache.bytes;
  }

  /** Current entry count in the parsed-return cache (diagnostic/testing helper). */
  get parsedCacheSize(): number {
    return this.#parsedCache.size;
  }

  #resolveFetch(): typeof fetch {
    return this.#fetchImpl ?? globalThis.fetch;
  }

  async #getCatalog(waiterSignal: AbortSignal, ctx: Context): Promise<IrsArchiveCatalog> {
    return await this.#catalogCache.getOrLoad(
      CATALOG_CACHE_KEY,
      async (catalogSignal) => {
        const deadline = createDeadlineSignal(
          catalogSignal,
          Math.min(CATALOG_LOAD_DEADLINE_MS, this.#lookupDeadlineMs),
        );
        try {
          ctx.log.debug('Fetching IRS Form 990 downloads catalog');
          let response: Response;
          try {
            response = await this.#resolveFetch()(IRS_DOWNLOADS_PAGE_URL, {
              headers: { Accept: 'text/html' },
              signal: deadline.combinedSignal,
            });
          } catch (err) {
            if (catalogSignal.aborted) catalogSignal.throwIfAborted();
            if (deadline.isTimeout()) {
              throw timeout(
                'IRS Form 990 downloads catalog request timed out.',
                { reason: 'timeout', retryable: true },
                { cause: err },
              );
            }
            throw serviceUnavailable(
              'Network error reaching IRS Form 990 downloads catalog.',
              { reason: 'upstream_error', retryable: true },
              { cause: err },
            );
          }

          if (!response.ok) {
            try {
              await response.body?.cancel();
            } catch {
              // Ignore body-cancel errors on rejected catalog responses.
            }
            throw serviceUnavailable(
              `IRS Form 990 downloads catalog returned HTTP status ${response.status}.`,
              { reason: 'upstream_error', retryable: true, statusCode: response.status },
            );
          }

          let html: string;
          try {
            html = await response.text();
          } catch (err) {
            if (catalogSignal.aborted) catalogSignal.throwIfAborted();
            if (deadline.isTimeout()) {
              throw timeout(
                'IRS Form 990 downloads catalog read timed out.',
                { reason: 'timeout', retryable: true },
                { cause: err },
              );
            }
            throw serviceUnavailable(
              'Failed reading IRS Form 990 downloads catalog response.',
              { reason: 'upstream_error', retryable: true },
              { cause: err },
            );
          }

          catalogSignal.throwIfAborted();
          const catalog = parseIrsDownloadsHtml(html);
          if (catalog.archives.length === 0) {
            throw serviceUnavailable('IRS Form 990 downloads catalog contained no ZIP archives.', {
              reason: 'upstream_error',
              retryable: true,
            });
          }
          return structuredClone(catalog);
        } finally {
          deadline.dispose();
        }
      },
      { signal: waiterSignal },
    );
  }

  async #loadEfileReturn(
    objectId: string,
    loadSignal: AbortSignal,
    ctx: Context,
  ): Promise<EfileLookupResult> {
    const deadline = createDeadlineSignal(loadSignal, this.#lookupDeadlineMs);
    const fetchCtx: RangeFetchContext = {
      combinedSignal: deadline.combinedSignal,
      fetchImpl: this.#resolveFetch(),
      isTimeout: deadline.isTimeout,
      loadSignal,
    };

    try {
      const catalog = await this.#getCatalog(deadline.combinedSignal, ctx);
      const candidates = selectCandidateArchives(objectId, catalog);
      const year = objectId.slice(0, 4);

      if (candidates.length === 0) {
        return freezeLookupResult({
          detail: `No IRS Form 990 XML archives are listed for filing year ${year}.`,
          status: 'not_found',
        });
      }

      // Check cached candidate archives whose known bounds include `objectId` before probing uncached ones.
      const orderedCandidates = this.#orderCandidatesByCachedBounds(candidates, objectId);

      for (const archive of orderedCandidates) {
        loadSignal.throwIfAborted();
        if (deadline.isTimeout()) {
          throw timeout('IRS Form 990 e-file lookup timed out.', {
            reason: 'timeout',
            retryable: true,
          });
        }

        const result = await this.#tryExtractFromArchive(archive, objectId, fetchCtx, ctx);
        if (result) return result;
      }

      const checkedYears = [...new Set(candidates.map((c) => c.year))]
        .sort((a, b) => a - b)
        .join('/');

      return freezeLookupResult({
        detail: `No IRS Form 990 e-file XML found for object ID ${objectId} in the ${checkedYears} IRS archives.`,
        status: 'not_found',
      });
    } catch (err) {
      if (loadSignal.aborted) loadSignal.throwIfAborted();
      if (deadline.isTimeout()) {
        if (err instanceof McpError && err.data?.reason === 'timeout') throw err;
        throw timeout(
          'IRS Form 990 e-file lookup timed out.',
          { reason: 'timeout', retryable: true },
          { cause: err },
        );
      }
      throw err;
    } finally {
      deadline.dispose();
    }
  }

  /**
   * Within each `(year, month)` candidate tier, check already-cached archives whose known
   * bounds can contain `objectId` first, skip cached archives whose bounds exclude `objectId`,
   * and keep uncached archives in catalog order — without ever promoting a fallback month ahead
   * of the derived target month.
   */
  #orderCandidatesByCachedBounds(
    candidates: IrsArchiveEntry[],
    objectId: string,
  ): IrsArchiveEntry[] {
    const result: IrsArchiveEntry[] = [];
    let groupStart = 0;

    while (groupStart < candidates.length) {
      const first = candidates[groupStart];
      if (!first) break;
      let groupEnd = groupStart + 1;
      while (groupEnd < candidates.length) {
        const next = candidates[groupEnd];
        if (!next || next.year !== first.year || next.month !== first.month) break;
        groupEnd++;
      }

      const cachedMatching: IrsArchiveEntry[] = [];
      const uncached: IrsArchiveEntry[] = [];

      for (let i = groupStart; i < groupEnd; i++) {
        const candidate = candidates[i];
        if (!candidate) continue;
        const cachedMeta = this.#archiveMetaCache.get(candidate.url);
        if (!cachedMeta) {
          uncached.push(candidate);
          continue;
        }

        if (cachedMeta.cdSize === 0 || cachedMeta.totalEntries === 0) {
          continue;
        }

        const boundsOrdered =
          cachedMeta.firstObjectId === null ||
          cachedMeta.lastObjectId === null ||
          cachedMeta.firstObjectId <= cachedMeta.lastObjectId;

        if (boundsOrdered) {
          if (cachedMeta.lastObjectId !== null && objectId > cachedMeta.lastObjectId) continue;
          if (cachedMeta.firstObjectId !== null && objectId < cachedMeta.firstObjectId) continue;
        }

        cachedMatching.push(candidate);
      }

      result.push(...cachedMatching, ...uncached);
      groupStart = groupEnd;
    }

    return result;
  }

  /**
   * Search a single archive and extract `objectId` if present, refreshing cached archive
   * metadata and retrying at most once if the archive's `ETag` changes mid-lookup.
   */
  async #tryExtractFromArchive(
    archive: IrsArchiveEntry,
    objectId: string,
    fetchCtx: RangeFetchContext,
    ctx: Context,
  ): Promise<EfileLookupResult | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ctx.log.debug('Checking IRS Form 990 archive', {
          archive: archive.filename,
          attempt: attempt + 1,
        });

        let meta = this.#archiveMetaCache.get(archive.url);
        let initialTail: ParsedArchiveTail | undefined;

        if (!meta) {
          initialTail = await readArchiveTail(archive.url, fetchCtx);
          meta = initialTail.meta;
          this.#archiveMetaCache.set(archive.url, meta);
        }

        const { entry, updatedMeta } = await findMemberInCentralDirectory(
          meta,
          objectId,
          fetchCtx,
          initialTail,
        );
        if (updatedMeta !== meta) {
          this.#archiveMetaCache.set(archive.url, updatedMeta);
          meta = updatedMeta;
        }

        if (!entry) return null;

        const detail = memberSizeRefusal(entry);
        if (detail) return freezeLookupResult({ status: 'too_large', detail });

        const bytes = Math.max(entry.compressedSize, entry.uncompressedSize);
        const release = await this.#memberLoads.reserve(bytes, fetchCtx.combinedSignal);
        try {
          const xml = await fetchAndDecompressMember(meta, entry, fetchCtx);
          const filing = parseEfileXml(xml, objectId);
          return freezeLookupResult({ filing, status: 'found' });
        } finally {
          release();
        }
      } catch (err) {
        if (err instanceof ArchiveEtagMismatchError) {
          this.#archiveMetaCache.delete(archive.url);
          if (attempt === 0) continue;
          throw serviceUnavailable(
            'IRS Form 990 archive changed repeatedly during byte-range read.',
            { reason: 'upstream_error', retryable: true },
            { cause: err },
          );
        }
        throw err;
      }
    }

    return null;
  }
}

// --- Init/accessor pattern ---

let _service: IrsEfileService | undefined;

/** Initialize the process-wide `IrsEfileService` instance (called from `setup()` or tests). */
export function initIrsEfileService(options?: IrsEfileServiceOptions): void {
  _service = new IrsEfileService(options);
}

/** Return the initialized `IrsEfileService` singleton. */
export function getIrsEfileService(): IrsEfileService {
  if (!_service) {
    throw new Error('IrsEfileService not initialized — call initIrsEfileService() in setup()');
  }
  return _service;
}

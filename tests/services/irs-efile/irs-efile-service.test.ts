/**
 * @fileoverview Integration tests for IrsEfileService: three-tier BoundedCache caching,
 * multi-part non-alphabetical archive selection, cross-month cache-ordering isolation,
 * ETag mismatch single retry, concurrent coalescing with independent caller abort,
 * shared lookup deadline timeout, and URL redaction hygiene.
 * @module tests/services/irs-efile/irs-efile-service.test
 */

import { deflateRawSync } from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crc32, ZIP_METHOD_DEFLATE } from '@/services/irs-efile/deflate64.js';
import {
  getIrsEfileService,
  IrsEfileService,
  initIrsEfileService,
} from '@/services/irs-efile/irs-efile-service.js';
import { IRS_DOWNLOADS_PAGE_URL } from '@/services/irs-efile/zip-range-reader.js';

const encoder = new TextEncoder();

function buildZip(entries: Array<{ name: string; xml: string }>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const payload = encoder.encode(e.xml);
    const compressed = new Uint8Array(deflateRawSync(payload));
    const nameBytes = encoder.encode(e.name);
    const crc = crc32(payload);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(8, ZIP_METHOD_DEFLATE, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, compressed.byteLength, true);
    lfhView.setUint32(22, payload.byteLength, true);
    lfhView.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const localOffset = offset;
    localParts.push(lfh, compressed);
    offset += lfh.byteLength + compressed.byteLength;

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cdh.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, 20, true);
    cdView.setUint16(6, 20, true);
    cdView.setUint16(10, ZIP_METHOD_DEFLATE, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, compressed.byteLength, true);
    cdView.setUint32(24, payload.byteLength, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint32(42, localOffset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const p of cdParts) cdSize += p.byteLength;

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);

  const all = [...localParts, ...cdParts, eocd];
  let total = 0;
  for (const p of all) total += p.byteLength;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of all) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function serveZipRange(bytes: Uint8Array, etag: string): (req: Request) => Response {
  return (req: Request) => {
    const range = req.headers.get('range');
    if (!range) return new Response(bytes, { status: 200 });
    const suffix = /^bytes=-(\d+)$/.exec(range);
    let start: number;
    let end: number;
    if (suffix) {
      start = Math.max(0, bytes.byteLength - Number(suffix[1]));
      end = bytes.byteLength - 1;
    } else {
      const explicit = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!explicit) return new Response('Bad Range', { status: 416 });
      start = Number(explicit[1]);
      end = Math.min(bytes.byteLength - 1, Number(explicit[2]));
    }
    return new Response(bytes.subarray(start, end + 1), {
      headers: {
        'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
        ETag: etag,
      },
      status: 206,
    });
  };
}

function minimal990Xml(name: string, total: number, program: number): string {
  return `<Return>
    <ReturnHeader><ReturnTypeCd>990</ReturnTypeCd><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt></ReturnHeader>
    <ReturnData>
      <IRS990>
        <Form990PartVIISectionAGrp>
          <PersonNm>${name}</PersonNm>
          <TitleTxt>CEO</TitleTxt>
          <ReportableCompFromOrgAmt>100000</ReportableCompFromOrgAmt>
        </Form990PartVIISectionAGrp>
        <TotalFunctionalExpensesGrp>
          <TotalAmt>${total}</TotalAmt>
          <ProgramServicesAmt>${program}</ProgramServicesAmt>
        </TotalFunctionalExpensesGrp>
      </IRS990>
    </ReturnData>
  </Return>`;
}

const ARCHIVE_BASE = 'https://apps.irs.gov/pub/epostcard/990/xml/2026';

let http: FetchMockHarness;

beforeEach(() => {
  http = createFetchMock();
  http.install();
});

afterEach(() => {
  http.restore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('init / accessor and input validation', () => {
  it('initializes singleton and rejects invalid object IDs with zero HTTP requests', async () => {
    initIrsEfileService();
    const svc = getIrsEfileService();
    const res = await svc.getEfileReturn('not-18-digits', createMockContext());
    expect(res.status).toBe('not_found');
    expect(http.calls).toHaveLength(0);
  });
});

describe('multi-part caching, cross-month isolation, and TTL expiry', () => {
  it('reuses a parsed return above the former entry budget', async () => {
    const id = '202611339349306831';
    const xml = minimal990Xml('A'.repeat(4 * 1024 * 1024), 100, 80);
    const zip = buildZip([{ name: `${id}_public.xml`, xml }]);
    const url = `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`;
    http.route({ match: IRS_DOWNLOADS_PAGE_URL, respond: () => new Response(url) });
    http.route({ match: url, respond: serveZipRange(zip, '"v1"') });
    const svc = new IrsEfileService();
    const ctx = createMockContext();
    const first = await svc.getEfileReturn(id, ctx);
    expect(first.status).toBe('found');
    expect(svc.parsedCacheBytes).toBeGreaterThan(8 * 1024 * 1024);
    const requests = http.calls.length;
    expect(await svc.getEfileReturn(id, ctx)).toBe(first);
    expect(http.calls).toHaveLength(requests);
  });

  it('queues overlapping large members, dropping cancelled waiters and releasing capacity after failure', async () => {
    vi.useFakeTimers();
    const ids = ['202611339349306831', '202611339349306832', '202611339349306833'];
    const zip = buildZip(
      ids.map((id) => ({ name: `${id}_public.xml`, xml: minimal990Xml('CEO', 100, 80) })),
    );
    // Only the declared sizes matter here. Fail the payload requests before inflation.
    const view = new DataView(zip.buffer);
    let cd = view.getUint32(zip.length - 6, true);
    for (const _id of ids) {
      view.setUint32(cd + 24, 278_755_364, true);
      cd += 46 + view.getUint16(cd + 28, true);
    }
    const url = `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`;
    const serve = serveZipRange(zip, '"v1"');
    const gate = Promise.withResolvers<void>();
    let payloads = 0;
    http.route({ match: IRS_DOWNLOADS_PAGE_URL, respond: () => new Response(url) });
    http.route({
      match: url,
      respond: async (req) => {
        if (req.headers.get('range') === 'bytes=-65536') return serve(req);
        payloads++;
        await gate.promise;
        return new Response(null, { status: 503 });
      },
    });
    const svc = new IrsEfileService();
    const controller = new AbortController();
    const pending = Promise.allSettled(
      ids.map((id, index) =>
        svc.getEfileReturn(id, createMockContext(index === 1 ? { signal: controller.signal } : {})),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    const active = payloads;
    controller.abort('cancelled');
    gate.resolve();
    const results = await pending;
    expect(active).toBe(1);
    expect(payloads).toBe(2);
    expect(results).toMatchObject([
      { status: 'rejected', reason: { data: { reason: 'upstream_error' } } },
      { status: 'rejected', reason: 'cancelled' },
      { status: 'rejected', reason: { data: { reason: 'upstream_error' } } },
    ]);
  });

  it('finds returns across non-alphabetical 11A–11D, caches parsed results, and never promotes cached May ahead of November', async () => {
    const html = [
      `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      `${ARCHIVE_BASE}/2026_TEOS_XML_11A.zip`,
      `${ARCHIVE_BASE}/2026_TEOS_XML_11B.zip`,
      `${ARCHIVE_BASE}/2026_TEOS_XML_11C.zip`,
      `${ARCHIVE_BASE}/2026_TEOS_XML_11D.zip`,
    ].join('\n');

    // May spans 20260..20262 (lexicographically overlapping 20261317...!).
    const zip05A = buildZip([
      { name: '202601309349300001_public.xml', xml: minimal990Xml('MAY FIRST', 1000, 800) },
      { name: '202611339349306831_public.xml', xml: minimal990Xml('WIKI CEO', 1000, 771) },
      { name: '202621349349300009_public.xml', xml: minimal990Xml('MAY LAST', 1000, 800) },
    ]);
    // Non-alphabetical November order: 11C (20260..20261), 11D (20261..20262), 11A (20262..20263), 11B (20263..20264).
    const zip11C = buildZip([
      { name: '202603089349100001_public.xml', xml: minimal990Xml('NOV C', 100, 90) },
      { name: '202613099349201961_public.xml', xml: minimal990Xml('NOV C LAST', 100, 90) },
    ]);
    const zip11D = buildZip([
      { name: '202613109349100001_public.xml', xml: minimal990Xml('NOV D FIRST', 100, 90) },
      { name: '202613179349103631_public.xml', xml: minimal990Xml('GATES EXEC', 500, 450) },
      { name: '202623169349202887_public.xml', xml: minimal990Xml('NOV D LAST', 100, 90) },
    ]);
    const zip11A = buildZip([
      { name: '202623179349100001_public.xml', xml: minimal990Xml('NOV A FIRST', 100, 90) },
      { name: '202633209349106333_public.xml', xml: minimal990Xml('FORD EXEC', 200, 150) },
    ]);
    const zip11B = buildZip([
      { name: '202633219349100001_public.xml', xml: minimal990Xml('NOV B FIRST', 100, 90) },
      { name: '202643309349300404_public.xml', xml: minimal990Xml('NOV B LAST', 100, 90) },
    ]);

    http.route({ match: IRS_DOWNLOADS_PAGE_URL, respond: () => new Response(html) });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: serveZipRange(zip05A, '"05A"'),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_11A.zip`,
      respond: serveZipRange(zip11A, '"11A"'),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_11B.zip`,
      respond: serveZipRange(zip11B, '"11B"'),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_11C.zip`,
      respond: serveZipRange(zip11C, '"11C"'),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_11D.zip`,
      respond: serveZipRange(zip11D, '"11D"'),
    });

    const svc = new IrsEfileService();
    const ctx = createMockContext();

    // 1. Fetch May return (caches catalog + 05A archive meta + parsed Wikimedia).
    const may = await svc.getEfileReturn('202611339349306831', ctx);
    expect(may.status).toBe('found');
    if (may.status === 'found') {
      expect(may.filing.people[0]?.name).toBe('WIKI CEO');
    }

    // 2. Fetch November Gates return (202613179349103631 in 11D).
    const callsBeforeNov = http.calls.length;
    const nov = await svc.getEfileReturn('202613179349103631', ctx);
    expect(nov.status).toBe('found');
    if (nov.status === 'found') {
      expect(nov.filing.people[0]?.name).toBe('GATES EXEC');
    }

    // Critical invariant: cached May 05A MUST NOT have been touched during the November lookup!
    const novUrls = http.calls.slice(callsBeforeNov).map((c) => c.request.url);
    expect(novUrls.some((u) => u.includes('2026_TEOS_XML_05A.zip'))).toBe(false);

    // 3. Repeat lookup hits parsedCache with 0 extra HTTP requests.
    const callsBeforeRepeat = http.calls.length;
    const repeat = await svc.getEfileReturn('202613179349103631', ctx);
    expect(repeat).toBe(nov);
    expect(http.calls.length).toBe(callsBeforeRepeat);

    // 4. Subsequent lookup in 11A skips pruned 11B/11C/11D with 0 requests to them!
    const callsBeforeFord = http.calls.length;
    const ford = await svc.getEfileReturn('202633209349106333', ctx);
    expect(ford.status).toBe('found');
    if (ford.status === 'found') {
      expect(ford.filing.people[0]?.name).toBe('FORD EXEC');
    }
    const fordUrls = http.calls.slice(callsBeforeFord).map((c) => c.request.url);
    expect(fordUrls.every((u) => u.endsWith('2026_TEOS_XML_11A.zip'))).toBe(true);
  });

  it('caches not_found for 5 minutes while keeping found cached for 60 minutes', async () => {
    let nowMs = 1_700_000_000_000;
    const zip = buildZip([
      { name: '202611339349306831_public.xml', xml: minimal990Xml('FOUND FIRST', 100, 80) },
      { name: '202611339349306839_public.xml', xml: minimal990Xml('FOUND LAST', 100, 80) },
    ]);
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response(`${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: serveZipRange(zip, '"v1"'),
    });

    const svc = new IrsEfileService({ now: () => nowMs });
    const ctx = createMockContext();

    // Missing interior ID falls within [firstObjectId, lastObjectId], so an expired cache entry must re-probe the archive CD.
    expect((await svc.getEfileReturn('202611339349306831', ctx)).status).toBe('found');
    expect((await svc.getEfileReturn('202611339349306835', ctx)).status).toBe('not_found');
    const callsAfterInitial = http.calls.length;

    // 4 minutes later: both still cached (0 HTTP requests).
    nowMs += 4 * 60 * 1000;
    expect((await svc.getEfileReturn('202611339349306831', ctx)).status).toBe('found');
    expect((await svc.getEfileReturn('202611339349306835', ctx)).status).toBe('not_found');
    expect(http.calls.length).toBe(callsAfterInitial);

    // 6 minutes later: found stays cached (0 HTTP requests), while expired not_found re-probes the archive CD.
    nowMs += 2 * 60 * 1000;
    expect((await svc.getEfileReturn('202611339349306831', ctx)).status).toBe('found');
    expect(http.calls.length).toBe(callsAfterInitial);

    expect((await svc.getEfileReturn('202611339349306835', ctx)).status).toBe('not_found');
    expect(http.calls.length).toBeGreaterThan(callsAfterInitial);
    expect(svc.parsedCacheSize).toBe(2);
  });

  it('freezes cached getEfileReturn objects deeply so in-place mutation fails', async () => {
    const xml = `<Return>
      <ReturnHeader><ReturnTypeCd>990</ReturnTypeCd><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt></ReturnHeader>
      <ReturnData>
        <IRS990>
          <Form990PartVIISectionAGrp>
            <PersonNm>ALICE CEO</PersonNm>
            <TitleTxt>CEO</TitleTxt>
            <ReportableCompFromOrgAmt>150000</ReportableCompFromOrgAmt>
          </Form990PartVIISectionAGrp>
          <TotalFunctionalExpensesGrp>
            <TotalAmt>1000</TotalAmt>
            <ProgramServicesAmt>800</ProgramServicesAmt>
          </TotalFunctionalExpensesGrp>
        </IRS990>
        <IRS990ScheduleI>
          <RecipientTable>
            <RecipientBusinessName><BusinessNameLine1Txt>GRANTEE ONE</BusinessNameLine1Txt></RecipientBusinessName>
            <CashGrantAmt>50000</CashGrantAmt>
          </RecipientTable>
        </IRS990ScheduleI>
      </ReturnData>
    </Return>`;
    const zip = buildZip([{ name: '202611339349306831_public.xml', xml }]);
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response(`${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: serveZipRange(zip, '"v1"'),
    });

    const svc = new IrsEfileService();
    const res = await svc.getEfileReturn('202611339349306831', createMockContext());
    expect(res.status).toBe('found');
    expect(Object.isFrozen(res)).toBe(true);
    if (res.status !== 'found') expect.unreachable();

    const { filing } = res;
    expect(Object.isFrozen(filing)).toBe(true);
    expect(Object.isFrozen(filing.functional_expenses)).toBe(true);
    expect(Object.isFrozen(filing.grant_totals)).toBe(true);
    expect(Object.isFrozen(filing.people)).toBe(true);
    expect(Object.isFrozen(filing.people[0])).toBe(true);
    expect(Object.isFrozen(filing.grants)).toBe(true);
    expect(Object.isFrozen(filing.grants[0])).toBe(true);

    expect(() => {
      (filing.functional_expenses as { total: number | null }).total = 0;
    }).toThrow(TypeError);
    expect(() => {
      (filing.people as unknown as unknown[]).push({ name: 'INJECTED' });
    }).toThrow(TypeError);
    expect(() => {
      (filing.people[0] as { name: string }).name = 'MUTATED';
    }).toThrow(TypeError);
    expect(() => {
      (filing.grants[0] as { recipient: string }).recipient = 'MUTATED';
    }).toThrow(TypeError);
  });
});

describe('ETag invalidation, coalescing, cancellation, deadline, and error hygiene', () => {
  it('invalidates cached archive metadata and retries once when ETag changes mid-lookup', async () => {
    const zipV1 = buildZip([
      { name: '202611339349306831_public.xml', xml: minimal990Xml('V1 CEO', 100, 80) },
      { name: '202611339349306832_public.xml', xml: minimal990Xml('V1 SECOND', 100, 80) },
    ]);
    const zipV2 = buildZip([
      { name: '202611339349306831_public.xml', xml: minimal990Xml('V1 CEO', 100, 80) },
      { name: '202611339349306832_public.xml', xml: minimal990Xml('V2 REFRESHED', 200, 150) },
    ]);

    let currentZip = zipV1;
    let currentEtag = '"etag-v1"';

    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response(`${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: (req) => serveZipRange(currentZip, currentEtag)(req),
    });

    const svc = new IrsEfileService();
    const ctx = createMockContext();

    // Prime archive metadata cache with etag-v1.
    expect((await svc.getEfileReturn('202611339349306831', ctx)).status).toBe('found');

    // Archive is reissued on IRS server with a new ETag!
    currentZip = zipV2;
    currentEtag = '"etag-v2"';

    const second = await svc.getEfileReturn('202611339349306832', ctx);
    expect(second.status).toBe('found');
    if (second.status === 'found') {
      expect(second.filing.people[0]?.name).toBe('V2 REFRESHED');
    }
  });

  it('throws ServiceUnavailable if ETag keeps changing past the single retry', async () => {
    const zip = buildZip([
      { name: '202611339349306831_public.xml', xml: minimal990Xml('X', 100, 80) },
    ]);
    let seq = 0;

    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response(`${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`),
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: (req) => serveZipRange(zip, `"etag-${++seq}"`)(req),
    });

    const svc = new IrsEfileService();
    await expect(
      svc.getEfileReturn('202611339349306831', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: true },
    });
  });

  it('coalesces concurrent callers and lets one caller cancel without aborting the sibling', async () => {
    const zip = buildZip([
      { name: '202611339349306831_public.xml', xml: minimal990Xml('SHARED CEO', 100, 80) },
    ]);
    const gate = Promise.withResolvers<void>();

    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: async () => {
        await gate.promise;
        return new Response(`${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`);
      },
    });
    http.route({
      match: `${ARCHIVE_BASE}/2026_TEOS_XML_05A.zip`,
      respond: serveZipRange(zip, '"v1"'),
    });

    const svc = new IrsEfileService();
    const abortA = new AbortController();
    const ctxA = createMockContext({ signal: abortA.signal });
    const ctxB = createMockContext();

    const pA = svc.getEfileReturn('202611339349306831', ctxA);
    const pB = svc.getEfileReturn('202611339349306831', ctxB);

    abortA.abort('caller-a-gone');
    await expect(pA).rejects.toBe('caller-a-gone');

    gate.resolve();
    const resB = await pB;
    expect(resB.status).toBe('found');
    if (resB.status === 'found') {
      expect(resB.filing.people[0]?.name).toBe('SHARED CEO');
    }
    // Only ONE catalog fetch occurred across both callers.
    expect(http.calls.filter((c) => c.request.url === IRS_DOWNLOADS_PAGE_URL)).toHaveLength(1);
  });

  it('aborts the underlying fetch and propagates caller reason when the sole caller cancels mid-flight', async () => {
    let upstreamAborted = false;
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener(
            'abort',
            () => {
              upstreamAborted = true;
              reject(req.signal.reason);
            },
            { once: true },
          );
        }),
    });

    const svc = new IrsEfileService();
    const controller = new AbortController();
    const pending = svc.getEfileReturn(
      '202611339349306831',
      createMockContext({ signal: controller.signal }),
    );

    controller.abort('sole-caller-cancelled');
    await expect(pending).rejects.toBe('sole-caller-cancelled');
    expect(upstreamAborted).toBe(true);
    expect(svc.parsedCacheSize).toBe(0);
  });

  it('enforces shared lookup deadline timeout cleanly and leaves zero dangling timers', async () => {
    vi.useFakeTimers();

    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
        }),
    });

    const svc = new IrsEfileService({ lookupDeadlineMs: 500 });
    const promise = svc.getEfileReturn('202611339349306831', createMockContext());
    const caught = promise.catch((err) => err);

    await vi.advanceTimersByTimeAsync(600);
    const err = await caught;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'timeout', retryable: true },
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(svc.parsedCacheSize).toBe(0);
  });

  it('omits raw IRS URLs from thrown errors and debug logs on upstream failures', async () => {
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response('Server Error', { status: 503 }),
    });

    const ctx = createMockContext();
    const debugSpy = vi.spyOn(ctx.log, 'debug');
    const svc = new IrsEfileService();

    let err: unknown;
    try {
      await svc.getEfileReturn('202611339349306831', ctx);
    } catch (e) {
      err = e;
    }

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: true, statusCode: 503 },
    });
    expect(JSON.stringify(err)).not.toContain('irs.gov');
    expect(JSON.stringify(debugSpy.mock.calls)).not.toContain('https://');
  });
});

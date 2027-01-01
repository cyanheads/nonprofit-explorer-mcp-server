/**
 * @fileoverview Tests for the nonprofit_get_grants tool covering Form 990, 990-PF, 990-EZ,
 * unknown forms, missing e-files, filtering/pagination boundaries, composed notices,
 * cache reuse/immutability, markdown parity, and error/cancellation propagation.
 * @module tests/tools/nonprofit-get-grants.tool.test
 */

import { deflateRawSync } from 'node:zlib';
import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nonprofitGetGrants } from '@/mcp-server/tools/definitions/nonprofit-get-grants.tool.js';
import { nonprofitGetOrganization } from '@/mcp-server/tools/definitions/nonprofit-get-organization.tool.js';
import { crc32, ZIP_METHOD_DEFLATE } from '@/services/irs-efile/deflate64.js';
import { initIrsEfileService } from '@/services/irs-efile/irs-efile-service.js';
import { IRS_DOWNLOADS_PAGE_URL } from '@/services/irs-efile/zip-range-reader.js';
import { initNonprofitExplorerService } from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

const ARCHIVE_BASE = 'https://apps.irs.gov/pub/epostcard/990/xml/2026';
const PROPUBLICA_ORG_BASE = 'https://projects.propublica.org/nonprofits/api/v2/organizations';

function isIrsHost(url: string): boolean {
  const host = new URL(url).hostname;
  return host === 'www.irs.gov' || host === 'apps.irs.gov';
}

const encoder = new TextEncoder();

/** Build a valid ZIP32 archive in memory for byte-range HTTP tests. */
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

/** Serve HTTP 206 byte ranges over an in-memory ZIP buffer. */
function serveZipRange(bytes: Uint8Array, etag = '"test-etag"'): (req: Request) => Response {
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

const renderText = (result: Awaited<ReturnType<typeof runToolContract>>): string =>
  (result.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n');

const errorEnvelope = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });
}

function registerOrg(
  http: FetchMockHarness,
  ein: number,
  org: {
    data_source?: string;
    latest_object_id?: string | null;
    name: string;
    strein?: string;
  },
): void {
  http.route({
    match: `${PROPUBLICA_ORG_BASE}/${ein}.json`,
    respond: () =>
      jsonResponse({
        data_source: org.data_source ?? 'ProPublica Nonprofit Explorer API',
        filings_with_data: [],
        filings_without_data: [],
        organization: {
          ein,
          id: ein,
          latest_object_id: org.latest_object_id ?? null,
          name: org.name,
          ...(org.strein !== undefined ? { strein: org.strein } : {}),
        },
      }),
  });
}

function registerIrsArchive(
  http: FetchMockHarness,
  archiveFilename: string,
  entries: Array<{ name: string; xml: string }>,
): void {
  const archiveUrl = `${ARCHIVE_BASE}/${archiveFilename}`;
  const zipBytes = buildZip(entries);
  http.route({
    match: IRS_DOWNLOADS_PAGE_URL,
    respond: () => new Response(`<a href="${archiveUrl}">${archiveFilename}</a>`),
  });
  http.route({
    match: archiveUrl,
    respond: serveZipRange(zipBytes),
  });
}

const SAMPLE_990_PF_XML = `<?xml version="1.0" encoding="utf-8"?>
<Return xmlns="http://www.irs.gov/efile">
  <ReturnHeader>
    <TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt>
    <ReturnTypeCd>990PF</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990PF>
      <SupplementaryInformationGrp>
        <GrantOrContributionPdDurYrGrp>
          <RecipientPersonNm>JANE FELLOW</RecipientPersonNm>
          <RecipientUSAddress>
            <AddressLine1Txt>99 PRIVATE STREET</AddressLine1Txt>
            <CityNm>SEATTLE</CityNm>
            <StateAbbreviationCd>WA</StateAbbreviationCd>
            <ZIPCd>98101</ZIPCd>
          </RecipientUSAddress>
          <GrantOrContributionPurposeTxt>FELLOWSHIP AWARD</GrantOrContributionPurposeTxt>
          <Amt>25000</Amt>
        </GrantOrContributionPdDurYrGrp>
        <GrantOrContributionPdDurYrGrp>
          <RecipientBusinessName>
            <BusinessNameLine1Txt>GAVI ALLIANCE</BusinessNameLine1Txt>
          </RecipientBusinessName>
          <RecipientForeignAddress>
            <AddressLine1Txt>CHEMIN DU POMMIER 40</AddressLine1Txt>
            <CityNm>GENEVA</CityNm>
            <CountryCd>SZ</CountryCd>
            <ForeignPostalCd>1218</ForeignPostalCd>
          </RecipientForeignAddress>
          <GrantOrContributionPurposeTxt>MALARIA VACCINE DELIVERY</GrantOrContributionPurposeTxt>
          <Amt>329500000</Amt>
        </GrantOrContributionPdDurYrGrp>
        <GrantOrContributionPdDurYrGrp>
          <RecipientBusinessName>
            <BusinessNameLine1Txt>UNIVERSITY OF WASHINGTON</BusinessNameLine1Txt>
          </RecipientBusinessName>
          <RecipientUSAddress>
            <AddressLine1Txt>4333 BROOKLYN AVE NE</AddressLine1Txt>
            <CityNm>SEATTLE</CityNm>
            <StateAbbreviationCd>WA</StateAbbreviationCd>
            <ZIPCd>98195</ZIPCd>
          </RecipientUSAddress>
          <GrantOrContributionPurposeTxt>MALARIA MODELING RESEARCH</GrantOrContributionPurposeTxt>
          <Amt>500000</Amt>
        </GrantOrContributionPdDurYrGrp>
        <GrantOrContributionPdDurYrGrp>
          <RecipientBusinessName>
            <BusinessNameLine1Txt>TIED SECOND UNIVERSITY</BusinessNameLine1Txt>
          </RecipientBusinessName>
          <RecipientUSAddress>
            <CityNm>BOSTON</CityNm>
            <StateAbbreviationCd>MA</StateAbbreviationCd>
          </RecipientUSAddress>
          <GrantOrContributionPurposeTxt>GLOBAL HEALTH</GrantOrContributionPurposeTxt>
          <Amt>500000</Amt>
        </GrantOrContributionPdDurYrGrp>
        <TotalGrantOrContriPdDurYrAmt>330525000</TotalGrantOrContriPdDurYrAmt>
        <GrantOrContriApprvForFutGrp>
          <RecipientBusinessName>
            <BusinessNameLine1Txt>FUTURE EXCLUDED FOUNDATION</BusinessNameLine1Txt>
          </RecipientBusinessName>
          <Amt>999999999</Amt>
        </GrantOrContriApprvForFutGrp>
        <TotalGrantOrContriApprvFutAmt>999999999</TotalGrantOrContriApprvFutAmt>
      </SupplementaryInformationGrp>
    </IRS990PF>
  </ReturnData>
</Return>`;

const SAMPLE_990_SCHEDULE_I_XML = `<?xml version="1.0" encoding="utf-8"?>
<Return xmlns="http://www.irs.gov/efile">
  <ReturnHeader>
    <TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt>
    <ReturnTypeCd>990</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990>
      <GrantsToDomesticOrgsGrp><TotalAmt>4516868</TotalAmt></GrantsToDomesticOrgsGrp>
      <GrantsToDomesticIndividualsGrp><TotalAmt>136379</TotalAmt></GrantsToDomesticIndividualsGrp>
      <ForeignGrantsGrp><TotalAmt>24368329</TotalAmt></ForeignGrantsGrp>
    </IRS990>
    <IRS990ScheduleI>
      <RecipientTable>
        <RecipientBusinessName>
          <BusinessNameLine1Txt>GOVT UNIT &amp; CLINIC</BusinessNameLine1Txt>
        </RecipientBusinessName>
        <ForeignAddress>
          <AddressLine1Txt>998 SECRET ROAD</AddressLine1Txt>
          <CityNm>SAN JUAN</CityNm>
          <ProvinceOrStateNm>PR</ProvinceOrStateNm>
          <CountryCd>RQ</CountryCd>
          <ForeignPostalCd>00927</ForeignPostalCd>
        </ForeignAddress>
        <CashGrantAmt>100000</CashGrantAmt>
        <NonCashAssistanceAmt>250000</NonCashAssistanceAmt>
      </RecipientTable>
      <RecipientTable>
        <RecipientBusinessName>
          <BusinessNameLine1Txt>WIKI EDUCATION FOUNDATION</BusinessNameLine1Txt>
        </RecipientBusinessName>
        <USAddress>
          <AddressLine1Txt>123 HIDDEN WAY</AddressLine1Txt>
          <CityNm>SAN FRANCISCO</CityNm>
          <StateAbbreviationCd>CA</StateAbbreviationCd>
          <ZIPCd>94105</ZIPCd>
        </USAddress>
        <RecipientEIN>041564655</RecipientEIN>
        <CashGrantAmt>250000</CashGrantAmt>
        <PurposeOfGrantTxt>KNOWLEDGE EQUITY &amp; OPEN ACCESS</PurposeOfGrantTxt>
      </RecipientTable>
    </IRS990ScheduleI>
  </ReturnData>
</Return>`;

const SAMPLE_990_RED_CROSS_XML = `<?xml version="1.0" encoding="utf-8"?>
<Return xmlns="http://www.irs.gov/efile">
  <ReturnHeader>
    <TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt>
    <ReturnTypeCd>990</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990>
      <GrantsToDomesticIndividualsGrp><TotalAmt>236024647</TotalAmt></GrantsToDomesticIndividualsGrp>
      <ForeignGrantsGrp><TotalAmt>27456568</TotalAmt></ForeignGrantsGrp>
    </IRS990>
  </ReturnData>
</Return>`;

const SAMPLE_990_EZ_XML = `<?xml version="1.0" encoding="utf-8"?>
<Return xmlns="http://www.irs.gov/efile">
  <ReturnHeader>
    <TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt>
    <ReturnTypeCd>990EZ</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990EZ />
  </ReturnData>
</Return>`;

let http: FetchMockHarness;

beforeEach(() => {
  http = createFetchMock();
  http.install();
  initNonprofitExplorerService({} as AppConfig, {} as StorageService);
  initIrsEfileService();
});

afterEach(() => {
  http.restore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('nonprofitGetGrants — Form 990-PF, filtering, pagination, and caching', () => {
  it('returns sorted 990-PF grants with coarse locations, excludes future grants, and reuses the shared IRS cache across pages', async () => {
    const objectId = '202613179349103631';
    registerOrg(http, 562618866, {
      latest_object_id: objectId,
      name: 'GATES FOUNDATION',
    });
    registerIrsArchive(http, '2026_TEOS_XML_11D.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_PF_XML },
    ]);

    const page1 = await runToolContract(nonprofitGetGrants, {
      ein: '56-2618866',
      limit: 2,
      offset: 0,
    });

    expect(page1.isError).toBeFalsy();
    expect(page1.structuredContent).toEqual({
      data_source: 'ProPublica Nonprofit Explorer API IRS Form 990 XML e-file returns.',
      domestic_individual_grants_reported: null,
      ein: 562618866,
      foreign_grants_reported: null,
      form_type: '990-PF',
      grants: [
        {
          source: 'Form 990-PF grants paid',
          region: null,
          recipient_count: null,
          noncash_description: null,
          noncash_valuation: null,
          amount: 329_500_000,
          city: 'GENEVA',
          country: 'SZ',
          noncash_amount: null,
          purpose: 'MALARIA VACCINE DELIVERY',
          recipient: 'GAVI ALLIANCE',
          recipient_ein: null,
          state: null,
        },
        {
          source: 'Form 990-PF grants paid',
          region: null,
          recipient_count: null,
          noncash_description: null,
          noncash_valuation: null,
          amount: 500_000,
          city: 'SEATTLE',
          country: 'US',
          noncash_amount: null,
          purpose: 'MALARIA MODELING RESEARCH',
          recipient: 'UNIVERSITY OF WASHINGTON',
          recipient_ein: null,
          state: 'WA',
        },
      ],
      itemized_amount: 330_525_000,
      matched: 4,
      name: 'GATES FOUNDATION',
      next_offset: 2,
      object_id: objectId,
      propublica_url: 'https://projects.propublica.org/nonprofits/organizations/562618866',
      reported_amount: 330_525_000,
      strein: '56-2618866',
      tax_period_end: '2025-12-31',
      total_grants: 4,
    });
    expect(page1.structuredContent).not.toHaveProperty('notice');

    const text1 = renderText(page1);
    expect(text1).toContain('# GATES FOUNDATION — Grants');
    expect(text1).toContain('**EIN:** 56-2618866 (562618866)');
    expect(text1).toContain(`**E-File Object ID:** ${objectId}`);
    expect(text1).toContain('**Form Type:** 990-PF');
    expect(text1).toContain('**Tax Period End:** 2025-12-31');
    expect(text1).toContain('**Next Offset:** 2');
    expect(text1).toContain('**Itemized Grants Total:** $330,525,000');
    expect(text1).toContain(
      '**Reported Grants Paid (Part XIV or former Part XV line 3a):** $330,525,000',
    );
    expect(text1).toContain(
      '**Domestic Individual Grants Reported (990 Part IX line 2):** Not applicable for 990-PF',
    );
    expect(text1).toContain(
      '**Foreign Grants Reported (990 Part IX line 3):** Not applicable for 990-PF',
    );
    expect(text1).toContain('**Non-Cash Amount:** Not applicable for 990-PF');
    expect(text1).toContain('**Recipient EIN:** Not applicable for 990-PF');
    expect(text1).toContain('**City:** GENEVA | **State:** Not on record | **Country:** SZ');
    expect(text1).toContain('IRS Form 990 XML e-file returns.');
    expect(text1).not.toContain('FUTURE EXCLUDED');
    expect(text1).not.toContain('CHEMIN DU POMMIER');
    expect(text1).not.toContain('4333 BROOKLYN');

    const irsCallsBeforePage2 = http.calls.filter((c) => isIrsHost(c.request.url)).length;
    expect(irsCallsBeforePage2).toBeGreaterThan(0);

    // Page 2: tie-breaker preserves XML order, individual row keeps coarse location, 0 extra IRS calls.
    const page2 = await runToolContract(nonprofitGetGrants, {
      ein: '56-2618866',
      limit: 2,
      offset: 2,
    });
    expect(page2.isError).toBeFalsy();
    expect(page2.structuredContent).toMatchObject({
      grants: [
        {
          amount: 500_000,
          city: 'BOSTON',
          country: 'US',
          recipient: 'TIED SECOND UNIVERSITY',
          state: 'MA',
        },
        {
          amount: 25_000,
          city: 'SEATTLE',
          country: 'US',
          purpose: 'FELLOWSHIP AWARD',
          recipient: 'JANE FELLOW',
          state: 'WA',
        },
      ],
      matched: 4,
      next_offset: null,
    });

    const irsCallsAfterPage2 = http.calls.filter((c) => isIrsHost(c.request.url)).length;
    expect(irsCallsAfterPage2).toBe(irsCallsBeforePage2);

    const text2 = renderText(page2);
    expect(text2).toContain('**Next Offset:** None (end of results)');
    expect(text2).toContain('**City:** SEATTLE | **State:** WA | **Country:** US');
    expect(text2).not.toContain('99 PRIVATE STREET');
    expect(text2).not.toContain('98101');
  });

  it('filters case-insensitively by recipient, purpose, both ANDed, treats blank/whitespace as omitted, and never mutates the cached grants array', async () => {
    const objectId = '202613179349103631';
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'GATES FOUNDATION' });
    registerIrsArchive(http, '2026_TEOS_XML_11D.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_PF_XML },
    ]);

    // Blank / whitespace-only filters behave as omitted.
    const blankFiltered = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      purpose: '   ',
      recipient: '',
    });
    expect(blankFiltered.structuredContent).toMatchObject({ matched: 4, total_grants: 4 });

    // Mutating direct handler output must not poison cached array/entries for later calls.
    const directResult = await nonprofitGetGrants.handler(
      { ein: 562618866, limit: 50, offset: 0 },
      createMockContext({ errors: nonprofitGetGrants.errors }),
    );
    directResult.grants[0]!.recipient = 'CORRUPTED';
    directResult.grants.pop();

    const byRecipient = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      recipient: '  university ',
    });
    expect(byRecipient.structuredContent).toMatchObject({
      grants: [{ recipient: 'UNIVERSITY OF WASHINGTON' }, { recipient: 'TIED SECOND UNIVERSITY' }],
      matched: 2,
      next_offset: null,
      total_grants: 4,
    });

    const byPurpose = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      purpose: 'MaLaRiA',
    });
    expect(byPurpose.structuredContent).toMatchObject({
      grants: [{ recipient: 'GAVI ALLIANCE' }, { recipient: 'UNIVERSITY OF WASHINGTON' }],
      matched: 2,
      total_grants: 4,
    });

    const byBoth = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      purpose: 'malaria',
      recipient: 'university',
    });
    expect(byBoth.structuredContent).toMatchObject({
      grants: [{ recipient: 'UNIVERSITY OF WASHINGTON' }],
      matched: 1,
      next_offset: null,
      total_grants: 4,
    });
  });

  it('clamps limit above 3000 and preserves page boundaries on both surfaces', async () => {
    const objectId = '202613179349103631';
    const manyGrants = Array.from({ length: 3005 }, (_, i) => {
      const amount = 10_000 - i;
      return `<GrantOrContributionPdDurYrGrp>
        <RecipientBusinessName><BusinessNameLine1Txt>ORG ${i + 1}</BusinessNameLine1Txt></RecipientBusinessName>
        <Amt>${amount}</Amt>
      </GrantOrContributionPdDurYrGrp>`;
    }).join('');
    const total = (3005 * (10_000 + 6996)) / 2;
    const xml = `<Return>
      <ReturnHeader><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt><ReturnTypeCd>990PF</ReturnTypeCd></ReturnHeader>
      <ReturnData><IRS990PF><SupplementaryInformationGrp>
        ${manyGrants}
        <TotalGrantOrContriPdDurYrAmt>${total}</TotalGrantOrContriPdDurYrAmt>
      </SupplementaryInformationGrp></IRS990PF></ReturnData>
    </Return>`;

    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'BIG FOUNDATION' });
    registerIrsArchive(http, '2026_TEOS_XML_11D.zip', [{ name: `${objectId}_public.xml`, xml }]);

    const first = await runToolContract(nonprofitGetGrants, { ein: 562618866 });
    expect(first.structuredContent).toMatchObject({ next_offset: 50 });
    expect(renderText(first)).toContain('### ORG 50\n');
    expect(renderText(first)).not.toContain('### ORG 51\n');

    const atCap = await runToolContract(nonprofitGetGrants, { ein: 562618866, limit: 3000 });
    expect(atCap.isError).toBeFalsy();
    expect(atCap.structuredContent).toMatchObject({
      matched: 3005,
      next_offset: 3000,
      total_grants: 3005,
    });
    expect(nonprofitGetGrants.output.parse(atCap.structuredContent).grants).toHaveLength(3000);
    expect(renderText(atCap)).toContain('### ORG 3000\n');
    expect(renderText(atCap)).not.toContain('### ORG 3001\n');
    expect(atCap.structuredContent).not.toHaveProperty('notice');

    const last = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      limit: 201,
      offset: 3000,
    });
    expect(last.structuredContent).toMatchObject({ next_offset: null, matched: 3005 });
    expect(nonprofitGetGrants.output.parse(last.structuredContent).grants).toHaveLength(5);
    expect(last.structuredContent).not.toHaveProperty('notice');
    expect(renderText(last)).toContain('### ORG 3001\n');

    const overCap = await runToolContract(nonprofitGetGrants, { ein: 562618866, limit: 3001 });
    expect(overCap.isError).toBeFalsy();
    expect(overCap.structuredContent).toMatchObject({
      matched: 3005,
      next_offset: 3000,
      notice: 'Requested limit 3001 exceeds the per-call cap of 3000; applied limit 3000.',
      total_grants: 3005,
    });
    expect(nonprofitGetGrants.output.parse(overCap.structuredContent).grants).toHaveLength(3000);
    expect(renderText(overCap)).toContain(
      '> Requested limit 3001 exceeds the per-call cap of 3000; applied limit 3000.',
    );
  });

  it('emits distinct notices for zero filter matches (with markdown escaping) and offset past end', async () => {
    const objectId = '202613179349103631';
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'GATES FOUNDATION' });
    registerIrsArchive(http, '2026_TEOS_XML_11D.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_PF_XML },
    ]);

    const noMatch = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      purpose: 'quantum',
      recipient: '*nonexistent*[org](https://evil.test)',
    });
    expect(noMatch.isError).toBeFalsy();
    expect(noMatch.structuredContent).toMatchObject({
      grants: [],
      matched: 0,
      next_offset: null,
      notice: expect.stringContaining(
        'Zero of 4 itemized grants matched recipient="*nonexistent*[org](https://evil.test)" and purpose="quantum".',
      ),
      total_grants: 4,
    });
    const noMatchText = renderText(noMatch);
    expect(noMatchText).toContain('*No itemized grants returned for this request.*');
    expect(noMatchText).toContain('\\*nonexistent\\*');
    expect(noMatchText).toContain('\\[org\\]');

    // Multi-match past-end offset: valid offsets 0–3.
    const pastEndMany = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      offset: 10,
    });
    expect(pastEndMany.structuredContent).toMatchObject({
      grants: [],
      matched: 4,
      next_offset: null,
      notice: 'Offset 10 is past the end of 4 matching grants (valid offsets: 0–3).',
      total_grants: 4,
    });

    // Single-match past-end offset: valid offsets: 0 (not 0–0).
    const pastEndOne = await runToolContract(nonprofitGetGrants, {
      ein: 562618866,
      offset: 1,
      recipient: 'GAVI',
    });
    expect(pastEndOne.structuredContent).toMatchObject({
      grants: [],
      matched: 1,
      next_offset: null,
      notice: 'Offset 1 is past the end of 1 matching grant (valid offsets: 0).',
    });
  });

  it('notes itemized-vs-reported discrepancy on 990-PF when Part XIV rows do not match line 3a', async () => {
    const objectId = '202613179349103631';
    const xml = `<Return>
      <ReturnHeader><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt><ReturnTypeCd>990PF</ReturnTypeCd></ReturnHeader>
      <ReturnData><IRS990PF><SupplementaryInformationGrp>
        <TotalGrantOrContriPdDurYrAmt>500000</TotalGrantOrContriPdDurYrAmt>
      </SupplementaryInformationGrp></IRS990PF></ReturnData>
    </Return>`;
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'ATTACHED SCHEDULE FDN' });
    registerIrsArchive(http, '2026_TEOS_XML_11D.zip', [{ name: `${objectId}_public.xml`, xml }]);

    const res = await runToolContract(nonprofitGetGrants, { ein: 562618866 });
    expect(res.structuredContent).toMatchObject({
      grants: [],
      itemized_amount: 0,
      notice: expect.stringContaining(
        'No rows in Form 990-PF grants paid despite $500,000 reported on Form 990-PF Part XIV or former Part XV line 3a',
      ),
      reported_amount: 500_000,
      total_grants: 0,
    });
  });
});

describe('nonprofitGetGrants — Form 990 Schedule I & Part IX totals', () => {
  it('reconciles unfiltered totals by line and pages grouped assistance alongside named grants', async () => {
    const objectId = '202611339349306831';
    const xml = `<Return><ReturnHeader><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader>
      <IRS990>
        <GrantsToDomesticOrgsGrp><TotalAmt>30</TotalAmt></GrantsToDomesticOrgsGrp>
        <GrantsToDomesticIndividualsGrp><TotalAmt>11</TotalAmt></GrantsToDomesticIndividualsGrp>
        <ForeignGrantsGrp><TotalAmt>60</TotalAmt></ForeignGrantsGrp>
      </IRS990>
      <IRS990ScheduleF>
        <GrantsToOrgOutsideUSGrp><RegionTxt>Asia</RegionTxt><PurposeOfGrantTxt>Books</PurposeOfGrantTxt><CashGrantAmt>40</CashGrantAmt></GrantsToOrgOutsideUSGrp>
        <ForeignIndividualsGrantsGrp><RegionTxt>Europe</RegionTxt><RecipientCnt>2</RecipientCnt>
          <TypeOfAssistanceTxt>Food aid</TypeOfAssistanceTxt><CashGrantAmt>0</CashGrantAmt>
          <NonCashAssistanceAmt>20</NonCashAssistanceAmt><DescriptionOfNonCashAsstTxt>Rice &amp; beans</DescriptionOfNonCashAsstTxt>
          <ValuationMethodUsedDesc>Cost</ValuationMethodUsedDesc></ForeignIndividualsGrantsGrp>
      </IRS990ScheduleF>
      <IRS990ScheduleI>
        <RecipientTable><RecipientBusinessName><BusinessNameLine1Txt>Local Pantry</BusinessNameLine1Txt></RecipientBusinessName>
          <PurposeOfGrantTxt>Food aid</PurposeOfGrantTxt><NonCashAssistanceAmt>30</NonCashAssistanceAmt>
          <NonCashAssistanceDesc>Food</NonCashAssistanceDesc><ValuationMethodUsedDesc>APR</ValuationMethodUsedDesc></RecipientTable>
        <GrantsOtherAsstToIndivInUSGrp><GrantTypeTxt>Food aid</GrantTypeTxt><CashGrantAmt>10</CashGrantAmt></GrantsOtherAsstToIndivInUSGrp>
      </IRS990ScheduleI></Return>`;
    registerOrg(http, 200049703, { latest_object_id: objectId, name: 'Aid' });
    registerIrsArchive(http, '2026_TEOS_XML_05A.zip', [{ name: `${objectId}_public.xml`, xml }]);
    const query = { ein: '20-0049703', purpose: 'FoOd', limit: 2 };
    const page = await runToolContract(nonprofitGetGrants, query);
    expect(page.structuredContent).toMatchObject({
      total_grants: 4,
      matched: 3,
      next_offset: 2,
      itemized_amount: 30,
      reported_amount: 30,
      notice: 'Schedule I Part III rows total $10 vs. $11 reported on Form 990 Part IX line 2.',
      grants: [
        { recipient: 'Local Pantry', noncash_description: 'Food', noncash_valuation: 'APR' },
        {
          recipient: 'Recipient not named on this schedule',
          region: 'Europe',
          recipient_count: 2,
          source: 'Form 990 Schedule F Part III',
          amount: 0,
          noncash_amount: 20,
          noncash_description: 'Rice & beans',
          noncash_valuation: 'Cost',
        },
      ],
    });
    const text = renderText(page);
    for (const value of [
      'Schedule I Part III rows total $10',
      'Form 990 Schedule F Part III',
      'Europe',
      'Recipient count:** 2',
      'Rice & beans',
      'Cost',
      'APR',
      'Cash Amount:** $0',
    ]) {
      expect(text).toContain(value);
    }
    const next = await runToolContract(nonprofitGetGrants, { ...query, offset: 2 });
    expect(next.structuredContent).toMatchObject({
      grants: [
        {
          recipient_count: null,
          source: 'Form 990 Schedule I Part III',
          amount: 10,
          purpose: 'Food aid',
        },
      ],
      next_offset: null,
    });
    expect(renderText(next)).toContain('**Recipient count:** Not reported');
    const named = await runToolContract(nonprofitGetGrants, { ...query, recipient: 'pantry' });
    expect(named.structuredContent).toMatchObject({ matched: 1, total_grants: 4 });
    const label = await runToolContract(nonprofitGetGrants, { ...query, recipient: 'schedule' });
    expect(label.structuredContent).toMatchObject({ matched: 0, grants: [] });
    expect(renderText(label)).toContain('Zero of 4');
  });

  it('distinguishes unpriced rows from a missing schedule or a reported zero', async () => {
    const objectId = '202611339349306831';
    const xml = `<Return><ReturnHeader><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader>
      <IRS990><ForeignGrantsGrp><TotalAmt>10</TotalAmt></ForeignGrantsGrp></IRS990>
      <IRS990ScheduleI><RecipientTable><PurposeOfGrantTxt>Food</PurposeOfGrantTxt></RecipientTable></IRS990ScheduleI>
      <IRS990ScheduleF><GrantsToOrgOutsideUSGrp><CashGrantAmt>7</CashGrantAmt></GrantsToOrgOutsideUSGrp></IRS990ScheduleF>
    </Return>`;
    registerOrg(http, 200049703, { latest_object_id: objectId, name: 'Aid' });
    registerIrsArchive(http, '2026_TEOS_XML_05A.zip', [{ name: `${objectId}_public.xml`, xml }]);
    const result = await runToolContract(nonprofitGetGrants, { ein: 200049703 });
    expect(result.structuredContent).toMatchObject({
      itemized_amount: null,
      total_grants: 2,
      notice: expect.stringContaining('Schedule F Parts II and III rows total $7 vs. $10'),
    });
    expect(renderText(result)).toContain('Incomplete');
    expect(renderText(result)).toContain('Schedule F Parts II and III rows total $7 vs. $10');
  });

  it('renders 990 Schedule I grants with cash+noncash sorting, leading-zero EINs, foreign addresses, and composed discrepancy + Part IX notice', async () => {
    const objectId = '202611339349306831';
    registerOrg(http, 42103580, {
      data_source: 'ProPublica Line 1\nProPublica Line 2',
      latest_object_id: objectId,
      name: 'President & Fellows *Test*',
    });
    registerIrsArchive(http, '2026_TEOS_XML_05A.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_SCHEDULE_I_XML },
    ]);

    const res = await runToolContract(nonprofitGetGrants, { ein: '04-2103580' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({
      data_source: 'ProPublica Line 1\nProPublica Line 2\nIRS Form 990 XML e-file returns.',
      domestic_individual_grants_reported: 136_379,
      ein: 42103580,
      foreign_grants_reported: 24_368_329,
      form_type: '990',
      grants: [
        {
          amount: 100_000,
          source: 'Form 990 Schedule I Part II',
          region: null,
          recipient_count: null,
          noncash_description: null,
          noncash_valuation: null,
          city: 'SAN JUAN',
          country: 'RQ',
          noncash_amount: 250_000,
          purpose: null,
          recipient: 'GOVT UNIT & CLINIC',
          recipient_ein: null,
          state: 'PR',
        },
        {
          amount: 250_000,
          source: 'Form 990 Schedule I Part II',
          region: null,
          recipient_count: null,
          noncash_description: null,
          noncash_valuation: null,
          city: 'SAN FRANCISCO',
          country: 'US',
          noncash_amount: null,
          purpose: 'KNOWLEDGE EQUITY & OPEN ACCESS',
          recipient: 'WIKI EDUCATION FOUNDATION',
          recipient_ein: '04-1564655',
          state: 'CA',
        },
      ],
      itemized_amount: 600_000,
      matched: 2,
      name: 'President & Fellows *Test*',
      next_offset: null,
      notice:
        'Schedule I Part II rows total $600,000 vs. $4,516,868 reported on Form 990 Part IX line 1. No rows in Schedule I Part III despite $136,379 reported on Form 990 Part IX line 2. No rows in Schedule F Parts II and III despite $24,368,329 reported on Form 990 Part IX line 3.',
      object_id: objectId,
      propublica_url: 'https://projects.propublica.org/nonprofits/organizations/42103580',
      reported_amount: 4_516_868,
      strein: '04-2103580',
      tax_period_end: '2025-06-30',
      total_grants: 2,
    });

    const text = renderText(res);
    expect(text).toContain('# President & Fellows \\*Test\\* — Grants');
    expect(text).toContain('**EIN:** 04-2103580 (42103580)');
    expect(text).toContain('**Reported Domestic Org Grants (Part IX line 1):** $4,516,868');
    expect(text).toContain(
      '**Domestic Individual Grants Reported (990 Part IX line 2):** $136,379',
    );
    expect(text).toContain('**Foreign Grants Reported (990 Part IX line 3):** $24,368,329');
    expect(text).toContain('### GOVT UNIT & CLINIC');
    expect(text).toContain('**Cash Amount:** $100,000 | **Non-Cash Amount:** $250,000');
    expect(text).toContain('**Recipient EIN:** Not reported');
    expect(text).toContain('**Purpose:** Not reported');
    expect(text).toContain('**Recipient EIN:** 04-1564655');
    expect(text).toContain('**Cash Amount:** $250,000 | **Non-Cash Amount:** Not reported');
    expect(text).not.toContain('Not applicable for 990-PF');
    expect(text).not.toContain('998 SECRET ROAD');
    expect(text).not.toContain('123 HIDDEN WAY');
  });

  it('handles the Red Cross case (zero Schedule I rows, null Part IX line 1, nonzero individual and foreign Part IX totals)', async () => {
    const objectId = '202640829349300109';
    registerOrg(http, 530196605, {
      latest_object_id: objectId,
      name: 'American National Red Cross',
      strein: '53-0196605',
    });
    registerIrsArchive(http, '2026_TEOS_XML_03A.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_RED_CROSS_XML },
    ]);

    const res = await runToolContract(nonprofitGetGrants, { ein: '53-0196605' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      domestic_individual_grants_reported: 236_024_647,
      foreign_grants_reported: 27_456_568,
      form_type: '990',
      grants: [],
      itemized_amount: 0,
      matched: 0,
      next_offset: null,
      notice:
        'No rows in Schedule I Part III despite $236,024,647 reported on Form 990 Part IX line 2. No rows in Schedule F Parts II and III despite $27,456,568 reported on Form 990 Part IX line 3. The newest Form 990 return lists no itemized grants.',
      reported_amount: null,
      total_grants: 0,
    });

    const text = renderText(res);
    expect(text).toContain('**Reported Domestic Org Grants (Part IX line 1):** Not reported');
    expect(text).toContain(
      '**Domestic Individual Grants Reported (990 Part IX line 2):** $236,024,647',
    );
    expect(text).toContain('**Foreign Grants Reported (990 Part IX line 3):** $27,456,568');
    expect(text).toContain('Schedule I Part II');
  });

  it('handles a Form 990 with zero itemized grants and no non-zero reported totals without bogus offset ranges', async () => {
    const objectId = '202640829349300109';
    const xml = `<Return>
      <ReturnHeader><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader>
      <ReturnData><IRS990><GrantsToDomesticOrgsGrp><TotalAmt>0</TotalAmt></GrantsToDomesticOrgsGrp></IRS990></ReturnData>
    </Return>`;
    registerOrg(http, 530196605, { latest_object_id: objectId, name: 'No Grants Charity' });
    registerIrsArchive(http, '2026_TEOS_XML_03A.zip', [{ name: `${objectId}_public.xml`, xml }]);

    const res = await runToolContract(nonprofitGetGrants, {
      ein: 530196605,
      offset: 5,
      recipient: 'anything',
    });
    expect(res.structuredContent).toMatchObject({
      grants: [],
      itemized_amount: 0,
      matched: 0,
      next_offset: null,
      notice: 'The newest Form 990 return lists no itemized grants.',
      reported_amount: 0,
      total_grants: 0,
    });
  });

  it('distinguishes an absent Schedule F from a row reporting zero', async () => {
    const objectId = '202640829349300109';
    const xml = SAMPLE_990_RED_CROSS_XML.replace(
      '</ReturnData>',
      `<IRS990ScheduleF>
      <GrantsToOrgOutsideUSGrp><CashGrantAmt>0</CashGrantAmt></GrantsToOrgOutsideUSGrp>
    </IRS990ScheduleF></ReturnData>`,
    );
    registerOrg(http, 530196605, { latest_object_id: objectId, name: 'Aid' });
    registerIrsArchive(http, '2026_TEOS_XML_03A.zip', [{ name: `${objectId}_public.xml`, xml }]);
    const res = await runToolContract(nonprofitGetGrants, { ein: 530196605 });
    expect(res.structuredContent).toMatchObject({
      notice:
        'No rows in Schedule I Part III despite $236,024,647 reported on Form 990 Part IX line 2. Schedule F Parts II and III rows total $0 vs. $27,456,568 reported on Form 990 Part IX line 3.',
    });
    expect(renderText(res)).toContain('No rows in Schedule I Part III');
    expect(renderText(res)).toContain('Schedule F Parts II and III rows total $0');
  });

  it('handles sparse Form 990 with one non-zero Part IX total missing rows and omitted upstream data_source', async () => {
    const objectId = '202640829349300109';
    const xml = `<Return>
      <ReturnHeader><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader>
      <ReturnData>
        <IRS990>
          <GrantsToDomesticOrgsGrp><TotalAmt>10000</TotalAmt></GrantsToDomesticOrgsGrp>
          <ForeignGrantsGrp><TotalAmt>50000</TotalAmt></ForeignGrantsGrp>
        </IRS990>
        <IRS990ScheduleI>
          <RecipientTable>
            <RecipientBusinessName><BusinessNameLine1Txt>LOCAL PARTNER</BusinessNameLine1Txt></RecipientBusinessName>
            <CashGrantAmt>10000</CashGrantAmt>
          </RecipientTable>
        </IRS990ScheduleI>
      </ReturnData>
    </Return>`;
    http.route({
      match: `${PROPUBLICA_ORG_BASE}/530196605.json`,
      respond: () =>
        jsonResponse({
          organization: { ein: 530196605, id: 530196605, latest_object_id: objectId },
        }),
    });
    registerIrsArchive(http, '2026_TEOS_XML_03A.zip', [{ name: `${objectId}_public.xml`, xml }]);

    const res = await runToolContract(nonprofitGetGrants, { ein: 530196605 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      data_source:
        'ProPublica Nonprofit Explorer, IRS Form 990 data. IRS Form 990 XML e-file returns.',
      domestic_individual_grants_reported: null,
      foreign_grants_reported: 50_000,
      grants: [
        {
          amount: 10_000,
          city: null,
          country: null,
          noncash_amount: null,
          purpose: null,
          recipient: 'LOCAL PARTNER',
          recipient_ein: null,
          state: null,
        },
      ],
      itemized_amount: 10_000,
      name: '',
      notice:
        'No rows in Schedule F Parts II and III despite $50,000 reported on Form 990 Part IX line 3.',
      reported_amount: 10_000,
      strein: '53-0196605',
      total_grants: 1,
    });
    const text = renderText(res);
    expect(text).toContain(
      '**City:** Not on record | **State:** Not on record | **Country:** Not on record',
    );
    expect(text).toContain(
      '**Domestic Individual Grants Reported (990 Part IX line 2):** Not reported',
    );
  });
});

describe('nonprofitGetGrants — Form 990-EZ, unknown forms, and missing e-file', () => {
  it('labels the reported 990-EZ grant total independently of itemization', async () => {
    const objectId = '202611269349201811';
    const xml = SAMPLE_990_EZ_XML.replace(
      '<IRS990EZ />',
      '<IRS990EZ><GrantsAndSimilarAmountsPaidAmt>133275</GrantsAndSimilarAmountsPaidAmt></IRS990EZ>',
    );
    registerOrg(http, 203435845, { latest_object_id: objectId, name: 'Charity' });
    registerIrsArchive(http, '2026_TEOS_XML_05A.zip', [{ name: `${objectId}_public.xml`, xml }]);
    const res = await runToolContract(nonprofitGetGrants, { ein: '20-3435845' });
    expect(res.structuredContent).toMatchObject({
      reported_amount: 133275,
      itemized_amount: null,
      grants: [],
      notice: expect.stringContaining('Schedule O'),
    });
    expect(renderText(res)).toContain('Reported Grants Paid (990-EZ Part I line 10):** $133,275');
    expect(renderText(res)).toContain('Schedule O');
    expect(renderText(res)).not.toContain('vs.');
  });

  it('returns empty success with distinct 990-EZ notice and form-specific labels (composed with clamp notice)', async () => {
    const objectId = '202621869349200002';
    registerOrg(http, 931274250, {
      latest_object_id: objectId,
      name: 'South Douglas Food Bank',
      strein: '93-1274250',
    });
    registerIrsArchive(http, '2026_TEOS_XML_07A.zip', [
      { name: `${objectId}_public.xml`, xml: SAMPLE_990_EZ_XML },
    ]);

    const res = await runToolContract(nonprofitGetGrants, { ein: '93-1274250', limit: 3001 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      domestic_individual_grants_reported: null,
      foreign_grants_reported: null,
      form_type: '990-EZ',
      grants: [],
      itemized_amount: null,
      matched: 0,
      next_offset: null,
      notice:
        'Requested limit 3001 exceeds the per-call cap of 3000; applied limit 3000. Form 990-EZ has no itemized grant schedule. Filers may list recipients on Schedule O.',
      object_id: objectId,
      reported_amount: null,
      tax_period_end: '2025-12-31',
      total_grants: 0,
    });

    const text = renderText(res);
    expect(text).toContain('**Itemized Grants Total:** Not applicable for 990-EZ');
    expect(text).toContain('**Reported Grants Paid (990-EZ Part I line 10):** Not reported');
    expect(text).toContain(
      '**Domestic Individual Grants Reported (990 Part IX line 2):** Not applicable for 990-EZ',
    );
    expect(text).toContain(
      '**Foreign Grants Reported (990 Part IX line 3):** Not applicable for 990-EZ',
    );
  });

  it('preserves unknown ReturnTypeCd verbatim with explanatory notice', async () => {
    const objectId = '202621869349200002';
    const xml =
      '<Return><ReturnHeader><TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt><ReturnTypeCd>990T</ReturnTypeCd></ReturnHeader></Return>';
    registerOrg(http, 931274250, { latest_object_id: objectId, name: 'Trust 990T' });
    registerIrsArchive(http, '2026_TEOS_XML_07A.zip', [{ name: `${objectId}_public.xml`, xml }]);

    const res = await runToolContract(nonprofitGetGrants, { ein: 931274250 });
    expect(res.structuredContent).toMatchObject({
      form_type: '990T',
      grants: [],
      itemized_amount: null,
      notice: expect.stringContaining('Form 990T'),
      total_grants: 0,
    });
    expect(renderText(res)).toContain('Not applicable for 990T');
  });

  it('renders Not reported heading fallback when a grant row has an empty recipient name', () => {
    const blocks = nonprofitGetGrants.format!({
      data_source: 'ProPublica Nonprofit Explorer API IRS Form 990 XML e-file returns.',
      domestic_individual_grants_reported: null,
      ein: 562618866,
      foreign_grants_reported: null,
      form_type: '990-PF',
      grants: [
        {
          amount: 5_000,
          source: 'Form 990-PF grants paid',
          region: null,
          recipient_count: null,
          noncash_description: null,
          noncash_valuation: null,
          city: null,
          country: null,
          noncash_amount: null,
          purpose: 'GENERAL SUPPORT',
          recipient: '',
          recipient_ein: null,
          state: null,
        },
      ],
      itemized_amount: 5_000,
      matched: 1,
      name: 'GATES FOUNDATION',
      next_offset: null,
      object_id: '202613179349103631',
      propublica_url: 'https://projects.propublica.org/nonprofits/organizations/562618866',
      reported_amount: 5_000,
      strein: '56-2618866',
      tax_period_end: '2025-12-31',
      total_grants: 1,
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('### Not reported');
    expect(text).not.toMatch(/^### $/m);
  });

  it.each([null, '', 'abc-123'])(
    'returns empty success with zero IRS calls when ProPublica latest_object_id is %j',
    async (latestObjectId) => {
      registerOrg(http, 910597007, {
        latest_object_id: latestObjectId,
        name: 'Holy Family Parish Catholic Church',
      });

      const res = await runToolContract(nonprofitGetGrants, { ein: '91-0597007', limit: 3001 });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({
        data_source: 'ProPublica Nonprofit Explorer API',
        domestic_individual_grants_reported: null,
        ein: 910597007,
        foreign_grants_reported: null,
        form_type: null,
        grants: [],
        itemized_amount: null,
        matched: 0,
        name: 'Holy Family Parish Catholic Church',
        next_offset: null,
        notice:
          'Requested limit 3001 exceeds the per-call cap of 3000; applied limit 3000. ProPublica reports no newest e-file object ID (latest_object_id) for this organization, so itemized grants cannot be read from an IRS Form 990 XML return.',
        object_id: null,
        propublica_url: 'https://projects.propublica.org/nonprofits/organizations/910597007',
        reported_amount: null,
        strein: '91-0597007',
        tax_period_end: null,
        total_grants: 0,
      });

      expect(http.calls.filter((c) => isIrsHost(c.request.url))).toHaveLength(0);
      const text = renderText(res);
      expect(text).toContain('**E-File Object ID:** Not available');
      expect(text).toContain('**Itemized Grants Total:** Not available');
      expect(text).not.toContain('IRS Form 990 XML e-file returns.');
    },
  );

  it('returns empty success with detail notice when IRS archives do not contain the reported object_id', async () => {
    const missingId = '202611339349399999';
    registerOrg(http, 530196605, { latest_object_id: missingId, name: 'Missing E-File Org' });
    registerIrsArchive(http, '2026_TEOS_XML_05A.zip', [
      { name: '202611339349306831_public.xml', xml: SAMPLE_990_EZ_XML },
    ]);

    const res = await runToolContract(nonprofitGetGrants, { ein: 530196605 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      data_source: 'ProPublica Nonprofit Explorer API',
      form_type: null,
      grants: [],
      itemized_amount: null,
      notice: expect.stringContaining(missingId),
      object_id: missingId,
      tax_period_end: null,
      total_grants: 0,
    });
    expect(renderText(res)).toContain(`**E-File Object ID:** ${missingId}`);
    expect(renderText(res)).toContain('could not be retrieved');
  });
});

describe('nonprofitGetGrants — errors, cancellation, input validation, and descriptions', () => {
  it('directs callers to the filing on a permanent size refusal, preserving the profile', async () => {
    const id = '202613179349103631';
    const ein = 562618866;
    const viewer = `https://projects.propublica.org/nonprofits/organizations/${ein}/${id}/full`;
    registerOrg(http, ein, { latest_object_id: id, name: 'BIG FOUNDATION' });
    const url = `${ARCHIVE_BASE}/2026_TEOS_XML_11D.zip`;
    const zip = buildZip([{ name: `${id}_public.xml`, xml: SAMPLE_990_PF_XML }]);
    const view = new DataView(zip.buffer);
    const cd = view.getUint32(zip.length - 6, true);
    view.setUint32(cd + 24, 314_572_801, true);
    http.route({ match: IRS_DOWNLOADS_PAGE_URL, respond: () => new Response(url) });
    http.route({ match: url, respond: serveZipRange(zip) });

    const grants = await runToolContract(nonprofitGetGrants, { ein });
    expect(errorEnvelope(grants)).toMatchObject({
      message: expect.stringContaining(viewer),
      data: {
        reason: 'efile_too_large',
        retryable: false,
        recovery: { hint: expect.stringContaining('ProPublica') },
      },
    });
    expect(renderText(grants)).toContain('efile_too_large');
    expect(renderText(grants)).toContain(viewer);
    expect(renderText(grants)).not.toContain('Wait a moment');

    const profile = await runToolContract(nonprofitGetOrganization, {
      ein,
      include_return_detail: true,
    });
    expect(profile.structuredContent).toMatchObject({
      newest_efile: null,
      latest_full_text_url: viewer,
      notice: expect.stringContaining(viewer),
    });
    for (const result of [grants, profile]) {
      expect(renderText(result)).toContain('314572801');
      expect(renderText(result)).toContain('314572800');
      expect(JSON.stringify(result.structuredContent)).toContain('314572801');
    }
  });

  it('propagates unknown EIN as not_found with declared recovery on both surfaces and zero IRS calls', async () => {
    http.route({
      match: `${PROPUBLICA_ORG_BASE}/999999999.json`,
      respond: () => jsonResponse({ error: 'Not found' }, 404),
    });

    const res = await runToolContract(nonprofitGetGrants, { ein: 999999999 });
    expect(res.isError).toBe(true);
    expect(errorEnvelope(res)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('nonprofit_search_organizations') },
      },
    });
    const text = renderText(res);
    expect(text).toContain('reason not_found');
    expect(text).toContain('nonprofit_search_organizations');
    expect(http.calls.filter((c) => isIrsHost(c.request.url))).toHaveLength(0);
  });

  it('propagates transient IRS outages as retryable upstream_error instead of swallowing as empty grants', async () => {
    const objectId = '202613179349103631';
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'GATES FOUNDATION' });
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: () => new Response('Service Unavailable', { status: 503 }),
    });

    const res = await runToolContract(nonprofitGetGrants, { ein: 562618866 });
    expect(res.isError).toBe(true);
    expect(errorEnvelope(res)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_error',
        recovery: { hint: 'Wait a moment and retry the request.' },
        retryable: true,
      },
    });
    expect(res.structuredContent).not.toHaveProperty('grants');
    const text = renderText(res);
    expect(text).toContain('reason upstream_error');
    expect(text).not.toContain('irs.gov');
  });

  it('propagates IRS lookup timeout as retryable Timeout on both surfaces', async () => {
    vi.useFakeTimers();
    initIrsEfileService({ lookupDeadlineMs: 250 });

    const objectId = '202613179349103631';
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'GATES FOUNDATION' });
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
        }),
    });

    const pending = runToolContract(nonprofitGetGrants, { ein: 562618866 });
    await vi.advanceTimersByTimeAsync(300);
    const res = await pending;

    expect(res.isError).toBe(true);
    expect(errorEnvelope(res)).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: {
        reason: 'timeout',
        recovery: { hint: 'Wait a moment and retry the request.' },
        retryable: true,
      },
    });
    expect(renderText(res)).toContain('reason timeout');
  });

  it('propagates caller cancellation as RequestCancelled without swallowing as empty grants', async () => {
    const objectId = '202613179349103631';
    registerOrg(http, 562618866, { latest_object_id: objectId, name: 'GATES FOUNDATION' });

    const irsReached = Promise.withResolvers<void>();
    http.route({
      match: IRS_DOWNLOADS_PAGE_URL,
      respond: (req) =>
        new Promise<Response>((_resolve, reject) => {
          irsReached.resolve();
          req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
        }),
    });

    const controller = new AbortController();
    const pending = runToolContract(
      nonprofitGetGrants,
      { ein: 562618866 },
      { context: { signal: controller.signal } },
    );

    await irsReached.promise;
    controller.abort(new DOMException('Caller cancelled', 'AbortError'));
    const res = await pending;

    expect(res.isError).toBe(true);
    expect(errorEnvelope(res)).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    expect(res.structuredContent).not.toHaveProperty('grants');
  });

  it.each([
    { args: { ein: 'not-an-ein' }, label: 'invalid EIN string' },
    { args: { ein: 562618866, limit: 0 }, label: 'limit below 1' },
    { args: { ein: 562618866, limit: 1.5 }, label: 'non-integer limit' },
    { args: { ein: 562618866, offset: -1 }, label: 'negative offset' },
    { args: { ein: 562618866, querry: 'bad-key' }, label: 'unrecognized input key' },
  ])('rejects $label before any network request', async ({ args }) => {
    const res = await runToolContract(nonprofitGetGrants, args as never);
    expect(res.isError).toBe(true);
    expect(errorEnvelope(res)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('distinguishes the PF grant value from cash and allows reported government EINs', () => {
    expect(z.toJSONSchema(nonprofitGetGrants.output)).toMatchObject({
      properties: {
        grants: {
          items: {
            properties: {
              amount: { description: expect.stringContaining('without a cash/non-cash split') },
              recipient_ein: { description: expect.stringContaining('including government') },
            },
          },
        },
      },
    });
  });

  it('passes all cross-tool description formatting hygiene rules and omits .max() on limit', () => {
    const inputSchema = z.toJSONSchema(nonprofitGetGrants.input, {
      io: 'input',
      unrepresentable: 'any',
    }) as { properties?: Record<string, Record<string, unknown>> };
    expect(inputSchema.properties?.limit?.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(inputSchema.properties?.limit?.minimum).toBe(1);
    expect(nonprofitGetGrants.input.safeParse({ ein: 562618866, limit: 10_000 }).success).toBe(
      true,
    );

    const strings: string[] = [nonprofitGetGrants.description ?? ''];
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) collect(item);
        return;
      }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === 'description' && typeof value === 'string') strings.push(value);
          else collect(value);
        }
      }
    };
    collect(z.toJSONSchema(nonprofitGetGrants.input, { io: 'output', unrepresentable: 'any' }));
    collect(z.toJSONSchema(nonprofitGetGrants.output, { io: 'output', unrepresentable: 'any' }));
    if (nonprofitGetGrants.enrichment) {
      collect(
        z.toJSONSchema(z.object(nonprofitGetGrants.enrichment), {
          io: 'output',
          unrepresentable: 'any',
        }),
      );
    }
    for (const entry of nonprofitGetGrants.errors ?? []) strings.push(entry.when, entry.recovery);

    expect(strings.length).toBeGreaterThan(0);
    for (const pattern of [
      /[a-z]{2}\.[A-Z]/,
      /[a-z],[A-Za-z]/,
      /[a-z]:[A-Za-z]/,
      /[a-z];[A-Za-z]/,
      / {2}/,
      /^\s|\s$/,
    ]) {
      expect(strings.filter((s) => pattern.test(s))).toEqual([]);
    }
  });
});

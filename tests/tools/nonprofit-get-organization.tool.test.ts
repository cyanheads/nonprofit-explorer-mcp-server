/**
 * @fileoverview Tests for the nonprofit_get_organization tool.
 * @module tests/tools/nonprofit-get-organization.tool.test
 */

import { deflateRawSync } from 'node:zlib';
import { JsonRpcErrorCode, notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nonprofitGetOrganization } from '@/mcp-server/tools/definitions/nonprofit-get-organization.tool.js';
import { crc32, ZIP_METHOD_DEFLATE, ZIP_METHOD_STORED } from '@/services/irs-efile/deflate64.js';
import * as irsEfileModule from '@/services/irs-efile/irs-efile-service.js';
import * as svcModule from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

type OrgOutput = Parameters<NonNullable<typeof nonprofitGetOrganization.format>>[0];
type OrgBlocks = ReturnType<NonNullable<typeof nonprofitGetOrganization.format>>;

/** A fully-populated format() input; overrides drive the sparse/null cases. */
const makeFormatOutput = (overrides: Partial<OrgOutput> = {}): OrgOutput => ({
  ein: 530196605,
  strein: '53-0196605',
  name: 'The Red Cross',
  sort_name: null,
  address: '430 17th St NW',
  city: 'Washington',
  state: 'DC',
  zipcode: '20006',
  ntee_code: 'P20',
  subsection_code: 3,
  ruling_date: '1946-07-01',
  asset_amount: 5_000_000,
  income_amount: 3_000_000,
  revenue_amount: 3_000_000,
  deductible: '1 — contributions are deductible',
  exempt_status: '1 — Unconditional Exemption',
  foundation_type: '15 — Publicly supported organization 170(b)(1)(A)(vi)',
  bmf_tax_period: '2025-06-01',
  bmf_data_source: 'current_2026_12_18',
  bmf_date: '2026-12-18',
  in_current_bmf: true,
  filing_requirement: null,
  pf_filing_requirement: null,
  affiliation: null,
  group_exemption_number: null,
  latest_object_id: null,
  latest_full_text_url: null,
  latest_return: null,
  latest_filing: {
    tax_prd_yr: 2022,
    form_type: '990',
    total_revenue: 3_000_000,
    total_expenses: 2_800_000,
    total_assets: 5_000_000,
    total_liabilities: 1_000_000,
    net_assets: 4_000_000,
    pdf_url: 'https://example.com/990.pdf',
  },
  filing_count: 1,
  filing_count_pdf_only: 0,
  data_source: 'ProPublica Nonprofit Explorer',
  propublica_url: 'https://projects.propublica.org/nonprofits/organizations/530196605',
  ...overrides,
});

const renderText = (blocks: OrgBlocks): string =>
  blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

const makeRawOrgResponse = (overrides: object = {}) => ({
  organization: {
    id: 530196605,
    ein: 530196605,
    strein: '53-0196605',
    name: 'The Red Cross',
    sort_name: null,
    address: '430 17th St NW',
    city: 'Washington',
    state: 'DC',
    zipcode: '20006',
    ntee_code: 'P20',
    subsection_code: 3,
    ruling_date: '1946-07-01',
    asset_amount: 5_000_000,
    income_amount: 3_000_000,
    revenue_amount: 3_000_000,
    deductibility_code: 1,
    exempt_organization_status_code: 1,
    foundation_code: 15,
    tax_period: '2025-06-01',
    ...overrides,
  },
  filings_with_data: [
    {
      tax_prd_yr: 2022,
      formtype: 0,
      pdf_url: 'https://example.com/990.pdf',
      totrevenue: 3_000_000,
      totfuncexpns: 2_800_000,
      totassetsend: 5_000_000,
      totliabend: 1_000_000,
      totnetassetend: 4_000_000,
    },
  ],
  filings_without_data: [],
  data_source: 'ProPublica Nonprofit Explorer',
});

describe('nonprofitGetOrganization', () => {
  it('selects the latest full-period snapshot and newest return across both histories', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_with_data: [
          { tax_prd_yr: 2023, tax_prd: 202303, totrevenue: 1 },
          { tax_prd_yr: 2023, tax_prd: 202312, totrevenue: 2 },
        ],
        filings_without_data: [
          {
            tax_prd_yr: 2024,
            tax_prd: 202412,
            formtype_str: '990EZ',
            pdf_url: 'https://example.com/new.pdf',
          },
        ],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await nonprofitGetOrganization.handler(
      nonprofitGetOrganization.input.parse({ ein: 530196605 }),
      createMockContext({ errors: nonprofitGetOrganization.errors }),
    );
    expect(result.latest_filing?.total_revenue).toBe(2);
    expect(result.latest_return).toEqual({
      tax_prd_yr: 2024,
      tax_prd: 202412,
      form_type: '990-EZ',
      pdf_url: 'https://example.com/new.pdf',
    });
    const text = renderText(nonprofitGetOrganization.format!(result));
    expect(text).toContain('Latest Extracted Financial Snapshot');
    expect(text).toContain('202412');
    expect(text).toContain('https://example.com/new.pdf');
  });

  it('emits church BMF requirements and empty-history context on both surfaces', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: {
          ein: 910597007,
          name: 'Holy Family',
          filing_requirement_code: 6,
          pf_filing_requirement_code: 0,
          affiliation_code: 9,
          exemption_number: 928,
        },
        filings_with_data: [],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await runToolContract(nonprofitGetOrganization, { ein: 910597007 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      filing_requirement: '6 — Not required to file (church)',
      pf_filing_requirement: '0 — No 990-PF return',
      affiliation: '9 — Subordinate in a group ruling',
      group_exemption_number: 928,
      latest_return: null,
    });
    expect(JSON.stringify(result.structuredContent)).toContain('no Form 990');
    expect(JSON.stringify(result.content)).toContain('church');
    expect(JSON.stringify(result)).not.toMatch(/990-?N/);
  });

  it.each([
    [{}, { tax_prd_yr: null, tax_prd: null, form_type: null, pdf_url: null }],
    [
      { tax_prd_yr: 2025, tax_prd: 202512, formtype_str: '990O' },
      { tax_prd_yr: 2025, tax_prd: 202512, form_type: '990O', pdf_url: null },
    ],
    [
      { tax_prd_yr: 2024, tax_prd: 202406, formtype: 2 },
      { tax_prd_yr: 2024, tax_prd: 202406, form_type: '990-PF', pdf_url: null },
    ],
  ])('preserves sparse and unknown PDF-only return metadata %j', async (pdf, expected) => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_with_data: [],
        filings_without_data: [pdf],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      latest_filing: null,
      latest_return: expected,
      filing_count: 0,
      filing_count_pdf_only: 1,
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('no extracted financial snapshot');
    expect(text).toContain(expected.form_type ?? 'Not provided');
    expect(text).not.toContain('no Form 990 for it');
  });

  it('renders unrecorded BMF fields and zero group number distinctly', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue(makeRawOrgResponse({ exemption_number: 0 })),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await nonprofitGetOrganization.handler(
      nonprofitGetOrganization.input.parse({ ein: 530196605 }),
      createMockContext({ errors: nonprofitGetOrganization.errors }),
    );
    expect(result.group_exemption_number).toBe(0);
    expect(result.filing_requirement).toBeNull();
    const text = renderText(nonprofitGetOrganization.format!(result));
    expect(text).toContain('**Group Exemption Number:** 0 (none assigned)');
    expect(text).toContain('**Filing Requirement:** Not on record');
    expect(result.latest_return).toMatchObject({
      tax_prd_yr: 2022,
      tax_prd: null,
      form_type: '990',
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(makeRawOrgResponse()),
    } as unknown as svcModule.NonprofitExplorerService);
  });

  it('returns full org profile for a valid EIN (integer)', async () => {
    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.ein).toBe(530196605);
    expect(result.strein).toBe('53-0196605');
    expect(result.name).toBe('The Red Cross');
    expect(result.city).toBe('Washington');
    expect(result.filing_count).toBe(1);
    expect(result.propublica_url).toContain('530196605');
  });

  it('accepts EIN as hyphenated string', async () => {
    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: '53-0196605' });
    const result = await nonprofitGetOrganization.handler(input, ctx);
    expect(result.ein).toBe(530196605);
  });

  it('accepts EIN as string without hyphen', async () => {
    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: '530196605' });
    const result = await nonprofitGetOrganization.handler(input, ctx);
    expect(result.ein).toBe(530196605);
  });

  it('returns latest_filing with the most recent tax year', async () => {
    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.latest_filing).not.toBeNull();
    expect(result.latest_filing!.tax_prd_yr).toBe(2022);
    expect(result.latest_filing!.form_type).toBe('990');
    expect(result.latest_filing!.pdf_url).toBe('https://example.com/990.pdf');
  });

  it('returns null latest_filing when no filings_with_data present', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawOrgResponse(),
        filings_with_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);
    expect(result.latest_filing).toBeNull();
    expect(result.filing_count).toBe(0);
  });

  it('decodes the IRS classification codes into code-prefixed labels', async () => {
    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.deductible).toBe('1 — contributions are deductible');
    expect(result.exempt_status).toBe('1 — Unconditional Exemption');
    expect(result.foundation_type).toBe('15 — Publicly supported organization 170(b)(1)(A)(vi)');
    expect(result.bmf_tax_period).toBe('2025-06-01');
  });

  it('decodes deductibility code 4 as deductible by treaty, not a boolean collapse', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(makeRawOrgResponse({ deductibility_code: 4 })),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    // Code 4 is a distinct third state — collapsing deductibility to true/false loses it.
    expect(result.deductible).toBe(
      '4 — contributions are deductible by treaty (foreign organizations)',
    );
  });

  it('decodes a private foundation classification distinctly from a public charity', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(makeRawOrgResponse({ foundation_code: 4 })),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.foundation_type).toBe('4 — Private non-operating foundation');
  });

  it('retains an unrecognized IRS code instead of dropping it', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          deductibility_code: 7,
          exempt_organization_status_code: 99,
          foundation_code: 88,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.deductible).toBe('7 — unrecognized code');
    expect(result.exempt_status).toBe('99 — unrecognized code');
    expect(result.foundation_type).toBe('88 — unrecognized code');
  });

  it('returns null classification fields when the org record omits them', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          deductibility_code: null,
          exempt_organization_status_code: null,
          foundation_code: null,
          tax_period: null,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    expect(result.deductible).toBeNull();
    expect(result.exempt_status).toBeNull();
    expect(result.foundation_type).toBeNull();
    expect(result.bmf_tax_period).toBeNull();
  });

  it('formats strein as XX-XXXXXXX when API returns strein: null', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawOrgResponse({ strein: null }),
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    const result = await nonprofitGetOrganization.handler(input, ctx);

    // Even when the org endpoint omits strein, the handler must produce "XX-XXXXXXX" format.
    // If this fails, the code fell back to String(einNum) = "530196605" (no hyphen).
    expect(result.strein).toBe('53-0196605');
  });

  it('propagates not_found with correct code when service throws notFound', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockRejectedValue(
        notFound('No organization found for EIN 100000001.', {
          ein: 100000001,
          reason: 'not_found',
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 100000001 });
    await expect(nonprofitGetOrganization.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  it('propagates upstream_error with correct code when service throws serviceUnavailable', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockRejectedValue(
        serviceUnavailable('ProPublica API returned HTML for EIN 530196605', {
          reason: 'upstream_error',
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetOrganization.errors });
    const input = nonprofitGetOrganization.input.parse({ ein: 530196605 });
    await expect(nonprofitGetOrganization.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error' },
    });
  });

  it('keeps BMF amounts and dates independent of the filing history', async () => {
    const payload = makeRawOrgResponse({
      asset_amount: 0,
      income_amount: -50,
      revenue_amount: null,
      ruling_date: '1938-12-01',
    });
    vi.mocked(svcModule.getNonprofitExplorerService().getOrganization).mockResolvedValue({
      ...payload,
      filings_without_data: [
        { tax_prd: 202406, formtype: 0, pdf_url: 'https://example.com/2024.pdf' },
      ],
    });

    const result = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      asset_amount: 0,
      income_amount: -50,
      revenue_amount: null,
      ruling_date: '1938-12-01',
      bmf_tax_period: '2025-06-01',
      latest_filing: { tax_prd_yr: 2022, pdf_url: 'https://example.com/990.pdf' },
      latest_return: { tax_prd: 202406, pdf_url: 'https://example.com/2024.pdf' },
    });
  });

  it('links the newest rendered e-file separately from the ordered filing history', async () => {
    const objectId = '202640829349300109';
    const viewer =
      'https://projects.propublica.org/nonprofits/organizations/530196605/202640829349300109/full';
    vi.mocked(svcModule.getNonprofitExplorerService().getOrganization).mockResolvedValue({
      ...makeRawOrgResponse({ latest_object_id: objectId }),
      filings_without_data: [
        { tax_prd: 202406, formtype: 0, pdf_url: 'https://example.com/2024.pdf' },
      ],
    });

    const result = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      latest_object_id: objectId,
      latest_full_text_url: viewer,
      latest_return: { tax_prd: 202406, pdf_url: 'https://example.com/2024.pdf' },
      latest_filing: { tax_prd_yr: 2022, pdf_url: 'https://example.com/990.pdf' },
      bmf_tax_period: '2025-06-01',
    });
    const display = renderText(result.content);
    expect(display).toContain(`](<${viewer}>)`);
    expect(display).toContain(`**Latest E-file Object ID:** ${objectId}`);
  });

  it.each([undefined, null, '', '../schedules', '202640829349300109\n', 42])(
    'renders an unavailable e-file when the upstream ID is %j',
    async (objectId) => {
      const orgFields = objectId === undefined ? {} : { latest_object_id: objectId };
      vi.mocked(svcModule.getNonprofitExplorerService().getOrganization).mockResolvedValue(
        makeRawOrgResponse(orgFields),
      );

      const result = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
      expect(result.structuredContent).toMatchObject({
        latest_object_id: null,
        latest_full_text_url: null,
      });
      expect(renderText(result.content)).toContain('**Latest E-file Object ID:** Not available');
      expect(renderText(result.content)).toContain('**Latest Full-text Filing:** Not available');
    },
  );

  it('formats the BMF summary with its own period and computed gross receipts', () => {
    const text = renderText(nonprofitGetOrganization.format!(makeFormatOutput()));
    expect(text).toContain('## IRS Business Master File Summary (2025-06)');
    expect(text).toContain('**Computed Gross Receipts (BMF):** $3,000,000');
  });

  it('format renders EIN and org name', () => {
    const blocks = nonprofitGetOrganization.format!(makeFormatOutput());
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('text');
    const text = renderText(blocks);
    expect(text).toContain('The Red Cross');
    expect(text).toContain('530196605');
    expect(text).toContain('https://example.com/990.pdf');
    expect(text).toContain('2022');
  });

  it('format renders the IRS classification fields', () => {
    const blocks = nonprofitGetOrganization.format!(
      makeFormatOutput({
        deductible: '1 — contributions are deductible',
        exempt_status: '1 — Unconditional Exemption',
        foundation_type: '15 — Publicly supported organization 170(b)(1)(A)(vi)',
        bmf_tax_period: '2025-06-01',
      }),
    );
    const text = renderText(blocks);

    expect(text).toContain('contributions are deductible');
    expect(text).toContain('Unconditional Exemption');
    expect(text).toContain('Publicly supported organization 170(b)(1)(A)(vi)');
    expect(text).toContain('2025-06-01');
  });

  it('format renders a revenue-only Business Master File summary', () => {
    const blocks = nonprofitGetOrganization.format!(
      makeFormatOutput({
        asset_amount: null,
        income_amount: null,
        revenue_amount: 2_400_000,
        bmf_tax_period: null,
      }),
    );
    const text = renderText(blocks);

    // Gating the whole section on asset/income dropped a populated revenue_amount.
    expect(text).toContain('IRS Business Master File Summary (period not on record)');
    expect(text).toContain('**Total Revenue (BMF):** $2,400,000');
    // BMF figures are IRS-recorded, so their absence is "not on record", never the
    // org's own omission.
    expect(text).toContain('**Total Assets (BMF):** Not on record');
    expect(text).toContain('**Computed Gross Receipts (BMF):** Not on record');
  });

  it('format renders sparse organization metadata rather than omitting it', () => {
    const blocks = nonprofitGetOrganization.format!(
      makeFormatOutput({
        address: null,
        city: null,
        state: null,
        zipcode: null,
        ntee_code: null,
        subsection_code: null,
        ruling_date: null,
        deductible: null,
        exempt_status: null,
        foundation_type: null,
        bmf_tax_period: null,
      }),
    );
    const text = renderText(blocks);

    expect(text).toContain('**Address:** Not on record');
    expect(text).toContain('**City:** Not on record');
    expect(text).toContain('**State:** Not on record');
    expect(text).toContain('**ZIP:** Not on record');
    expect(text).toContain('**NTEE Code:** Not classified');
    expect(text).toContain('**Type:** Not classified');
    expect(text).toContain('**IRS Recognition:** Not on record');
    expect(text).toContain('**Contributions Deductible:** Not on record');
    expect(text).toContain('**IRS Exemption Status:** Not on record');
    expect(text).toContain('**Foundation Classification:** Not on record');
    expect(text).toContain('**BMF Tax Period:** Not on record');
  });

  it('format renders unextracted latest-filing financials as not extracted', () => {
    const blocks = nonprofitGetOrganization.format!(
      makeFormatOutput({
        latest_filing: {
          tax_prd_yr: 2022,
          form_type: '990-PF',
          total_revenue: 10_000_000,
          total_expenses: null,
          total_assets: null,
          total_liabilities: null,
          net_assets: null,
          pdf_url: null,
        },
      }),
    );
    const text = renderText(blocks);

    expect(text).toContain('**Revenue:** $10,000,000');
    expect(text).toContain('**Expenses:** Not extracted');
    expect(text).toContain('**Assets:** Not extracted');
    expect(text).toContain('**Liabilities:** Not extracted');
    expect(text).toContain('**Net Assets:** Not extracted');
    expect(text).toContain('**Source 990 PDF:** Not yet available for this period');
  });

  it('format labels sort_name as the BMF secondary name line, not an alternate org name', () => {
    const blocks = nonprofitGetOrganization.format!(
      makeFormatOutput({ sort_name: 'Shared Services Center' }),
    );
    const text = renderText(blocks);

    // The BMF SORT_NAME field is an internal sort key, not an alternate name — it must
    // not render as an unlabelled subtitle under the org name.
    expect(text).toContain('Shared Services Center');
    expect(text).not.toContain('\n*Shared Services Center*');
    expect(text).toMatch(/Secondary Name Line.*Shared Services Center/);
  });

  it('preserves top-level ProPublica data_source attribution and omits notice when filings exist', async () => {
    const attribution =
      'ProPublica Nonprofit Explorer API: https://projects.propublica.org/nonprofits/api/\nIRS EO BMF';
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawOrgResponse(),
        data_source: attribution,
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      data_source: attribution,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(renderText(result.content)).toContain('ProPublica Nonprofit Explorer API:');
  });
});

/** Build a valid minimal ZIP32 archive in memory for low-seam IrsEfileService tests. */
function buildTestZip(
  entries: ReadonlyArray<{ filename: string; xml: string; method?: 0 | 8 }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = encoder.encode(item.filename);
    const rawBytes = encoder.encode(item.xml);
    const method = item.method ?? ZIP_METHOD_DEFLATE;
    const compressed =
      method === ZIP_METHOD_STORED ? rawBytes : new Uint8Array(deflateRawSync(rawBytes));
    const checksum = crc32(rawBytes);

    const local = new Uint8Array(30 + nameBytes.length + compressed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(compressed, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const total = cdOffset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/** Create a Range-capable mock fetch serving an IRS catalog HTML page and in-memory ZIP archives. */
function createIrsRangeFetch(archives: Readonly<Record<string, Uint8Array>>) {
  const calls: Array<{ url: string; range: string | null }> = [];
  const catalogHtml = Object.keys(archives)
    .map((url) => `<a href="${url}">${url}</a>`)
    .join('\n');

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const range = headers.get('range');
    calls.push({ url, range });

    if (url.includes('form-990-series-downloads')) {
      return new Response(catalogHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }

    const zipBytes = archives[url];
    if (!zipBytes) {
      return new Response('Not Found', { status: 404 });
    }

    const total = zipBytes.length;
    if (!range) {
      return new Response(zipBytes, { status: 200 });
    }

    const suffixMatch = /^bytes=-(\d+)$/.exec(range);
    const explicitMatch = /^bytes=(\d+)-(\d+)$/.exec(range);
    let start = 0;
    let end = total - 1;
    if (suffixMatch) {
      const len = Number(suffixMatch[1]);
      start = Math.max(0, total - len);
    } else if (explicitMatch) {
      start = Number(explicitMatch[1]);
      end = Math.min(total - 1, Number(explicitMatch[2]));
    }
    const slice = zipBytes.slice(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        ETag: '"test-etag-v1"',
      },
    });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

describe('nonprofitGetOrganization — BMF currency (#45)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('surfaces pre_* BMF departure fields and warns on both structuredContent and content[]', async () => {
    const attribution = 'ProPublica Nonprofit Explorer API';
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawOrgResponse({
          ein: 10927168,
          strein: '01-0927168',
          name: 'Liberty On The Rocks',
          data_source: 'pre_2025_08_14',
          deductibility_code: 1,
          exempt_organization_status_code: 1,
          foundation_code: 15,
          tax_period: '2021-12-01',
        }),
        data_source: attribution,
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, { ein: '01-0927168' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      bmf_data_source: 'pre_2025_08_14',
      bmf_date: '2025-08-14',
      in_current_bmf: false,
      data_source: attribution,
      deductible: '1 — contributions are deductible',
      exempt_status: '1 — Unconditional Exemption',
    });
    const structuredNotice = (result.structuredContent as Record<string, unknown>).notice;
    expect(typeof structuredNotice).toBe('string');
    expect(structuredNotice).toContain('2025-08-14');
    expect(structuredNotice).toContain('not in the current IRS Business Master File');
    expect(structuredNotice).toMatch(/does not prove revocation/i);
    expect(structuredNotice).toMatch(/closures and mergers/i);

    const text = renderText(result.content);
    expect(text).toContain('**BMF Data Source:** pre_2025_08_14');
    expect(text).toContain('**BMF Date:** 2025-08-14');
    expect(text).toContain('**In Current BMF:** No');
    // Prominent blockquote warning must appear BEFORE the IRS exemption/deductibility lines.
    const warnIdx = text.indexOf('> ⚠️');
    const exemptIdx = text.indexOf('**IRS Exemption Status:**');
    const deductIdx = text.indexOf('**Contributions Deductible:**');
    expect(warnIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeLessThan(deductIdx);
    expect(warnIdx).toBeLessThan(exemptIdx);
  });

  it('surfaces current_* BMF currency without a departure warning', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi
        .fn()
        .mockResolvedValue(makeRawOrgResponse({ data_source: 'current_2026_12_18' })),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, { ein: '53-0196605' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      bmf_data_source: 'current_2026_12_18',
      bmf_date: '2026-12-18',
      in_current_bmf: true,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    const text = renderText(result.content);
    expect(text).toContain('**BMF Data Source:** current_2026_12_18');
    expect(text).toContain('**BMF Date:** 2026-12-18');
    expect(text).toContain('**In Current BMF:** Yes');
    expect(text).not.toContain('not in the current IRS Business Master File');
  });

  it('preserves xml_backfill with null bmf_date/in_current_bmf and no departure notice', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          ein: 942832056,
          strein: '94-2832056',
          name: 'Little League Baseball Inc Vallejo Little League',
          data_source: 'xml_backfill',
          deductibility_code: null,
          exempt_organization_status_code: null,
          foundation_code: null,
          tax_period: null,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, { ein: '94-2832056' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      bmf_data_source: 'xml_backfill',
      bmf_date: null,
      in_current_bmf: null,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    const text = renderText(result.content);
    expect(text).toContain('**BMF Data Source:** xml_backfill');
    expect(text).toContain('**In Current BMF:** Unknown');
    expect(text).not.toContain('not in the current IRS Business Master File');
  });

  it('handles invalid calendar date and absent organization.data_source safely', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi
        .fn()
        .mockResolvedValue(makeRawOrgResponse({ data_source: 'pre_2025_02_29' })),
    } as unknown as svcModule.NonprofitExplorerService);

    const invalidDate = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(invalidDate.structuredContent).toMatchObject({
      bmf_data_source: 'pre_2025_02_29',
      bmf_date: null,
      in_current_bmf: null,
    });
    expect(invalidDate.structuredContent).not.toHaveProperty('notice');

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(makeRawOrgResponse()),
    } as unknown as svcModule.NonprofitExplorerService);

    const absent = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(absent.structuredContent).toMatchObject({
      bmf_data_source: null,
      bmf_date: null,
      in_current_bmf: null,
    });
    expect(absent.structuredContent).not.toHaveProperty('notice');
  });

  it('composes BMF departure notice and empty-history notice in one enrichment.notice', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        organization: {
          ein: 10927168,
          strein: '01-0927168',
          name: 'Departed Empty Org',
          data_source: 'pre_2025_08_14',
          filing_requirement_code: 2,
          pf_filing_requirement_code: 0,
        },
        filings_with_data: [],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, { ein: '01-0927168' });
    expect(result.isError).not.toBe(true);
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('not in the current IRS Business Master File');
    expect(notice).toContain('2025-08-14');
    expect(notice).toContain('holds no Form 990 for it');
    expect(notice).toContain('Form 990-N e-Postcards');
    const text = renderText(result.content);
    expect(text).toContain('not in the current IRS Business Master File');
    expect(text).toContain('holds no Form 990 for it');
  });
});

describe('nonprofitGetOrganization — opt-in newest_efile detail (#46)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('makes zero IRS requests and omits newest_efile when include_return_detail is omitted or false', async () => {
    const efileSpy = vi.spyOn(irsEfileModule, 'getIrsEfileService');
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: '202611339349306831',
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const omitted = await runToolContract(nonprofitGetOrganization, { ein: 530196605 });
    expect(omitted.isError).not.toBe(true);
    expect(Object.hasOwn(omitted.structuredContent as object, 'newest_efile')).toBe(false);
    expect(renderText(omitted.content)).not.toContain('Newest E-file Detail');
    expect(efileSpy).not.toHaveBeenCalled();

    const explicitFalse = await runToolContract(nonprofitGetOrganization, {
      ein: 530196605,
      include_return_detail: false,
    });
    expect(explicitFalse.isError).not.toBe(true);
    expect(Object.hasOwn(explicitFalse.structuredContent as object, 'newest_efile')).toBe(false);
    expect(renderText(explicitFalse.content)).not.toContain('Newest E-file Detail');
    expect(efileSpy).not.toHaveBeenCalled();
  });

  it('parses Form 990 functional expenses, program_expense_ratio, and people via real IrsEfileService and caches hits', async () => {
    const objectId = '202611339349306831';
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<Return>
  <ReturnHeader>
    <TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt>
    <ReturnTypeCd>990</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990>
      <Form990PartVIISectionAGrp>
        <PersonNm>MARYANA ISKANDER</PersonNm>
        <TitleTxt>CHIEF EXECUTIVE OFFICER</TitleTxt>
        <AverageHoursPerWeekRt>40.00</AverageHoursPerWeekRt>
        <AverageHoursPerWeekRltdOrgRt>5.75</AverageHoursPerWeekRltdOrgRt>
        <IndividualTrusteeOrDirectorInd>X</IndividualTrusteeOrDirectorInd>
        <OfficerInd>X</OfficerInd>
        <ReportableCompFromOrgAmt>530923</ReportableCompFromOrgAmt>
        <ReportableCompFromRltdOrgAmt>0</ReportableCompFromRltdOrgAmt>
        <OtherCompensationAmt>22437</OtherCompensationAmt>
      </Form990PartVIISectionAGrp>
      <Form990PartVIISectionAGrp>
        <BusinessName>
          <BusinessNameLine1Txt>ACME *TRUST* CO</BusinessNameLine1Txt>
          <BusinessNameLine2Txt>INSTITUTIONAL [TRUSTEE]</BusinessNameLine2Txt>
        </BusinessName>
        <TitleTxt>TRUSTEE &amp; CUSTODIAN</TitleTxt>
        <ReportableCompFromOrgAmt>15000</ReportableCompFromOrgAmt>
      </Form990PartVIISectionAGrp>
      <TotalFunctionalExpensesGrp>
        <TotalAmt>189748442</TotalAmt>
        <ProgramServicesAmt>146283034</ProgramServicesAmt>
        <ManagementAndGeneralAmt>21645032</ManagementAndGeneralAmt>
        <FundraisingAmt>21820376</FundraisingAmt>
      </TotalFunctionalExpensesGrp>
    </IRS990>
  </ReturnData>
</Return>`;
    const archiveUrl = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    const { fetchImpl, calls } = createIrsRangeFetch({
      [archiveUrl]: buildTestZip([{ filename: `${objectId}_public.xml`, xml }]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          ein: 200049703,
          strein: '20-0049703',
          name: 'Wikimedia Foundation Org',
          data_source: 'current_2026_12_18',
          latest_object_id: objectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const first = await runToolContract(nonprofitGetOrganization, {
      ein: '20-0049703',
      include_return_detail: true,
    });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({
      data_source: expect.stringContaining('IRS Form 990 XML e-file data'),
      newest_efile: {
        object_id: objectId,
        tax_period_end: '2025-06-30',
        form_type: '990',
        functional_expenses: {
          total: 189748442,
          program_services: 146283034,
          management_and_general: 21645032,
          fundraising: 21820376,
        },
        program_expense_ratio: 0.771,
        people: [
          {
            name: 'MARYANA ISKANDER',
            title: 'CHIEF EXECUTIVE OFFICER',
            hours_per_week: 40,
            hours_per_week_related: 5.75,
            roles: ['Individual trustee or director', 'Officer'],
            pay_from_organization: 530923,
            pay_from_related: 0,
            other_compensation: 22437,
          },
          {
            name: 'ACME *TRUST* CO INSTITUTIONAL [TRUSTEE]',
            title: 'TRUSTEE & CUSTODIAN',
            hours_per_week: null,
            pay_from_organization: 15000,
            pay_from_related: null,
            other_compensation: null,
          },
        ],
      },
    });
    expect(first.structuredContent).not.toHaveProperty('notice');

    const text = renderText(first.content);
    expect(text).toContain('## Newest E-file Detail (990, period ending 2025-06-30)');
    expect(text).toContain(`**Object ID:** ${objectId}`);
    expect(text).toContain('$189,748,442');
    expect(text).toContain('$146,283,034');
    expect(text).toContain('$21,645,032');
    expect(text).toContain('$21,820,376');
    expect(text).toContain('**Program Expense Ratio:** 77.1% (0.771)');
    expect(text).toContain('### Reported Compensation (2)');
    expect(text).toContain('Roles: Individual trustee or director, Officer');
    expect(text).toContain('Related hours/wk: 5.75');
    expect(text).toContain('Related hours/wk: Not reported');
    expect(text).toContain('Roles: Not reported');
    expect(text).toContain('MARYANA ISKANDER');
    expect(text).toContain('$530,923');
    expect(text).toContain('$22,437');
    // Markdown characters in upstream names must be escaped on content[].
    expect(text).toContain('ACME \\*TRUST\\* CO INSTITUTIONAL \\[TRUSTEE\\]');
    expect(text).toContain('TRUSTEE & CUSTODIAN');
    expect(text).toContain('Related pay: Not reported');
    expect(text).toContain('IRS Form 990 XML e-file data');

    const irsCallsAfterFirst = calls.length;
    expect(irsCallsAfterFirst).toBeGreaterThan(0);

    // Repeat call for the same cached object_id issues zero additional IRS HTTP requests.
    const second = await runToolContract(nonprofitGetOrganization, {
      ein: '20-0049703',
      include_return_detail: true,
    });
    expect(second.isError).not.toBe(true);
    expect(calls.length).toBe(irsCallsAfterFirst);
  });

  it('renders Form 990-EZ and Form 990-PF null functional expenses and form-specific labels without addresses', async () => {
    const ezObjectId = '202621869349200002';
    const pfObjectId = '202613179349103631';
    const ezXml = `<?xml version="1.0" encoding="utf-8"?>
<Return>
  <ReturnHeader>
    <TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt>
    <ReturnTypeCd>990EZ</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990EZ>
      <OfficerDirectorTrusteeEmplGrp>
        <PersonNm>JANE DOE</PersonNm>
        <TitleTxt>PRESIDENT</TitleTxt>
        <AverageHrsPerWkDevotedToPosRt>5</AverageHrsPerWkDevotedToPosRt>
        <CompensationAmt>0</CompensationAmt>
      </OfficerDirectorTrusteeEmplGrp>
      <CompensationHighestPaidEmplGrp>
        <PersonNm>EZ Employee</PersonNm>
        <AverageHoursPerWeekRt>10</AverageHoursPerWeekRt>
        <CompensationAmt>10476</CompensationAmt>
        <EmployeeBenefitsAmt>0</EmployeeBenefitsAmt>
        <ExpenseAccountAmt>0</ExpenseAccountAmt>
      </CompensationHighestPaidEmplGrp>
    </IRS990EZ>
  </ReturnData>
</Return>`;
    const pfXml = `<?xml version="1.0" encoding="utf-8"?>
<Return>
  <ReturnHeader>
    <TaxPeriodEndDt>2025-12-31</TaxPeriodEndDt>
    <ReturnTypeCd>990PF</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990PF>
      <OfficerDirTrstKeyEmplGrp>
        <PersonNm>ALEX SMITH</PersonNm>
        <USAddress>
          <AddressLine1Txt>999 SECRET LANE</AddressLine1Txt>
          <CityNm>SEATTLE</CityNm>
        </USAddress>
        <TitleTxt>VP &amp; CHIEF INVESTMENT OFFICER</TitleTxt>
        <AverageHrsPerWkDevotedToPosRt>40</AverageHrsPerWkDevotedToPosRt>
        <CompensationAmt>400000</CompensationAmt>
        <EmployeeBenefitProgramAmt>15000</EmployeeBenefitProgramAmt>
        <ExpenseAccountOtherAllwncAmt>2500</ExpenseAccountOtherAllwncAmt>
      </OfficerDirTrstKeyEmplGrp>
      <CompensationHighestPaidEmplGrp>
        <PersonNm>PF Employee</PersonNm>
        <AverageHrsPerWkDevotedToPosRt>37.5</AverageHrsPerWkDevotedToPosRt>
        <CompensationAmt>130000</CompensationAmt>
        <EmployeeBenefitsAmt>9500</EmployeeBenefitsAmt><ExpenseAccountAmt>250</ExpenseAccountAmt>
        <ForeignAddress><AddressLine1Txt>Hidden Street</AddressLine1Txt></ForeignAddress>
      </CompensationHighestPaidEmplGrp>
    </IRS990PF>
  </ReturnData>
</Return>`;
    const ezArchive = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_07A.zip';
    const pfArchive = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_11D.zip';
    const { fetchImpl } = createIrsRangeFetch({
      [ezArchive]: buildTestZip([{ filename: `${ezObjectId}_public.xml`, xml: ezXml }]),
      [pfArchive]: buildTestZip([{ filename: `${pfObjectId}_public.xml`, xml: pfXml }]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          ein: 931274250,
          strein: '93-1274250',
          name: 'South Douglas Food Bank',
          data_source: 'current_2026_12_18',
          latest_object_id: ezObjectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ezRes = await runToolContract(nonprofitGetOrganization, {
      ein: '93-1274250',
      include_return_detail: true,
    });
    expect(ezRes.isError).not.toBe(true);
    expect(ezRes.structuredContent).toMatchObject({
      newest_efile: {
        object_id: ezObjectId,
        tax_period_end: '2025-12-31',
        form_type: '990-EZ',
        functional_expenses: null,
        program_expense_ratio: null,
        people: [
          {
            name: 'JANE DOE',
            title: 'PRESIDENT',
            roles: null,
            hours_per_week: 5,
            pay_from_organization: 0,
            pay_from_related: null,
            other_compensation: null,
          },
          {
            name: 'EZ Employee',
            roles: ['Highest compensated employee'],
            hours_per_week: 10,
            hours_per_week_related: null,
            pay_from_organization: 10476,
            pay_from_related: null,
            other_compensation: 0,
          },
        ],
      },
    });
    const ezText = renderText(ezRes.content);
    expect(ezText).toContain('## Newest E-file Detail (990-EZ, period ending 2025-12-31)');
    expect(ezText).toContain('Not applicable for 990-EZ');

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          ein: 562618866,
          strein: '56-2618866',
          name: 'Gates Foundation',
          data_source: 'current_2026_12_18',
          latest_object_id: pfObjectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const pfRes = await runToolContract(nonprofitGetOrganization, {
      ein: '56-2618866',
      include_return_detail: true,
    });
    expect(pfRes.isError).not.toBe(true);
    expect(pfRes.structuredContent).toMatchObject({
      newest_efile: {
        object_id: pfObjectId,
        tax_period_end: '2025-12-31',
        form_type: '990-PF',
        functional_expenses: null,
        program_expense_ratio: null,
        people: [
          {
            name: 'ALEX SMITH',
            title: 'VP & CHIEF INVESTMENT OFFICER',
            roles: null,
            hours_per_week: 40,
            pay_from_organization: 400000,
            pay_from_related: null,
            other_compensation: 17500,
          },
          {
            name: 'PF Employee',
            roles: ['Highest compensated employee'],
            hours_per_week: 37.5,
            hours_per_week_related: null,
            pay_from_organization: 130000,
            pay_from_related: null,
            other_compensation: 9750,
          },
        ],
      },
    });
    const pfJson = JSON.stringify(pfRes);
    expect(pfJson).not.toContain('999 SECRET LANE');
    const pfText = renderText(pfRes.content);
    expect(pfText).toContain('## Newest E-file Detail (990-PF, period ending 2025-12-31)');
    expect(pfText).toContain('VP & CHIEF INVESTMENT OFFICER');
    expect(pfText).toContain('$17,500');
    expect(pfText).toContain('PF Employee');
    expect(pfText).toContain('$9,750');
    expect(pfJson).not.toContain('Hidden Street');
    expect(ezText).toContain('EZ Employee');
    expect(ezText).toContain('Roles: No role checkboxes on 990-EZ');
    expect(pfText).toContain('Roles: No role checkboxes on 990-PF');
    for (const text of [ezText, pfText]) {
      expect(text).toContain('Roles: Highest compensated employee');
      expect(text).toContain('Related hours/wk: Not applicable for 990-');
    }
    expect(pfText).toContain('Not applicable for 990-PF');
  });

  it('composes all three notices when pre_*, empty history, and include_return_detail with null latest_object_id coincide', async () => {
    const efileSpy = vi.spyOn(irsEfileModule, 'getIrsEfileService');
    const baseAttribution = 'ProPublica Nonprofit Explorer API';
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        organization: {
          ein: 910597007,
          strein: '91-0597007',
          name: 'Holy Family Parish Catholic Church',
          data_source: 'pre_2025_08_14',
          filing_requirement_code: 6,
          pf_filing_requirement_code: 0,
          latest_object_id: null,
        },
        filings_with_data: [],
        filings_without_data: [],
        data_source: baseAttribution,
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetOrganization, {
      ein: '91-0597007',
      include_return_detail: true,
    });
    expect(result.isError).not.toBe(true);
    expect(efileSpy).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      newest_efile: null,
      data_source: baseAttribution,
    });
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('not in the current IRS Business Master File');
    expect(notice).toContain('holds no Form 990 for it');
    expect(notice).toContain('latest_object_id');
    const text = renderText(result.content);
    expect(text).toContain('## Newest E-file Detail');
    expect(text).toContain('Newest IRS e-file XML detail is unavailable for this organization.');
  });

  it('degrades to newest_efile: null with a notice on not_found and upstream IRS errors without leaking IRS URLs', async () => {
    const objectId = '202611339349309999';
    const baseAttribution = 'ProPublica Nonprofit Explorer API';
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: objectId,
        }),
        data_source: baseAttribution,
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    // Case 1: object_id not found in IRS archives
    const emptyArchiveUrl = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    const { fetchImpl: notFoundFetch } = createIrsRangeFetch({
      [emptyArchiveUrl]: buildTestZip([
        {
          filename: '202611339349300001_public.xml',
          xml: '<Return><ReturnHeader><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader></Return>',
        },
      ]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl: notFoundFetch });

    const notFoundRes = await runToolContract(nonprofitGetOrganization, {
      ein: 530196605,
      include_return_detail: true,
    });
    expect(notFoundRes.isError).not.toBe(true);
    expect(notFoundRes.structuredContent).toMatchObject({
      newest_efile: null,
      data_source: baseAttribution,
    });
    const nfNotice = (notFoundRes.structuredContent as Record<string, unknown>).notice as string;
    expect(nfNotice).toContain(objectId);
    expect(nfNotice).not.toContain('apps.irs.gov');
    expect(nfNotice).not.toContain('https://');

    // Case 2: upstream HTTP 500 from IRS catalog
    const failingFetch = vi.fn(async () => new Response('Server Error', { status: 500 }));
    irsEfileModule.initIrsEfileService({ fetchImpl: failingFetch as unknown as typeof fetch });

    const errRes = await runToolContract(nonprofitGetOrganization, {
      ein: 530196605,
      include_return_detail: true,
    });
    expect(errRes.isError).not.toBe(true);
    expect(errRes.structuredContent).toMatchObject({
      newest_efile: null,
      data_source: baseAttribution,
    });
    const errNotice = (errRes.structuredContent as Record<string, unknown>).notice as string;
    expect(errNotice).toContain(objectId);
    expect(errNotice).not.toContain('https://');
    expect(renderText(errRes.content)).toContain(
      'Newest IRS e-file XML detail is unavailable for this organization.',
    );
  });

  it('propagates caller cancellation as RequestCancelled instead of degrading to newest_efile: null', async () => {
    const objectId = '202611339349306831';
    const controller = new AbortController();

    const abortingFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () =>
            reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          queueMicrotask(() => {
            controller.abort(new DOMException('Caller cancelled', 'AbortError'));
          });
        }),
    );
    irsEfileModule.initIrsEfileService({ fetchImpl: abortingFetch as unknown as typeof fetch });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: objectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({
      errors: nonprofitGetOrganization.errors,
      signal: controller.signal,
    });
    const parsedInput = nonprofitGetOrganization.input.parse({
      ein: 530196605,
      include_return_detail: true,
    });
    await expect(nonprofitGetOrganization.handler(parsedInput, ctx)).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Also verify through the full tool contract boundary with an in-flight abort.
    const contractController = new AbortController();
    const contractAbortFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () =>
            reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          queueMicrotask(() => {
            contractController.abort(new DOMException('Cancelled by client', 'AbortError'));
          });
        }),
    );
    irsEfileModule.initIrsEfileService({
      fetchImpl: contractAbortFetch as unknown as typeof fetch,
    });
    const contractRes = await runToolContract(
      nonprofitGetOrganization,
      {
        ein: 530196605,
        include_return_detail: true,
      },
      { context: { signal: contractController.signal } },
    );
    expect(contractRes.isError).toBe(true);
    expect(contractRes.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(JSON.stringify(contractRes.content)).toMatch(/cancel/i);
  });

  it('renders sparse Form 990 e-file with empty people and zero total functional expenses as Not reported', async () => {
    const objectId = '202611339349308888';
    const sparseXml = `<?xml version="1.0" encoding="utf-8"?>
<Return>
  <ReturnHeader>
    <ReturnTypeCd>990</ReturnTypeCd>
  </ReturnHeader>
  <ReturnData>
    <IRS990>
      <TotalFunctionalExpensesGrp>
        <TotalAmt>0</TotalAmt>
      </TotalFunctionalExpensesGrp>
    </IRS990>
  </ReturnData>
</Return>`;
    const archiveUrl = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    const { fetchImpl } = createIrsRangeFetch({
      [archiveUrl]: buildTestZip([
        { filename: `${objectId}_public.xml`, xml: sparseXml, method: ZIP_METHOD_STORED },
      ]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: objectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const res = await runToolContract(nonprofitGetOrganization, {
      ein: 530196605,
      include_return_detail: true,
    });
    expect(res.isError).not.toBe(true);
    expect(res.structuredContent).toMatchObject({
      newest_efile: {
        object_id: objectId,
        tax_period_end: null,
        form_type: '990',
        functional_expenses: {
          total: 0,
          program_services: null,
          management_and_general: null,
          fundraising: null,
        },
        program_expense_ratio: null,
        people: [],
      },
    });
    const text = renderText(res.content);
    expect(text).toContain('## Newest E-file Detail (990, period ending Not on record)');
    expect(text).toContain('**Program Expense Ratio:** Not reported');
    expect(text).toContain('### Reported Compensation (0)');
    expect(text).toContain('*None reported on this return.*');
  });

  it('isolates cached newest_efile objects from caller mutations across calls', async () => {
    const objectId = '202611339349306831';
    const xml = `<Return>
      <ReturnHeader><TaxPeriodEndDt>2025-06-30</TaxPeriodEndDt><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader>
      <ReturnData>
        <IRS990>
          <Form990PartVIISectionAGrp>
            <PersonNm>ORIGINAL CEO</PersonNm>
            <OfficerInd>X</OfficerInd>
            <TitleTxt>CEO</TitleTxt>
            <ReportableCompFromOrgAmt>250000</ReportableCompFromOrgAmt>
          </Form990PartVIISectionAGrp>
          <TotalFunctionalExpensesGrp>
            <TotalAmt>1000000</TotalAmt>
            <ProgramServicesAmt>800000</ProgramServicesAmt>
          </TotalFunctionalExpensesGrp>
        </IRS990>
      </ReturnData>
    </Return>`;
    const archiveUrl = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    const { fetchImpl } = createIrsRangeFetch({
      [archiveUrl]: buildTestZip([{ filename: `${objectId}_public.xml`, xml }]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: objectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const input = nonprofitGetOrganization.input.parse({
      ein: 530196605,
      include_return_detail: true,
    });
    const callerA = await nonprofitGetOrganization.handler(
      input,
      createMockContext({ errors: nonprofitGetOrganization.errors }),
    );
    expect(callerA.newest_efile).not.toBeNull();
    callerA.newest_efile!.functional_expenses!.total = 999;
    callerA.newest_efile!.people[0]!.name = 'CORRUPTED';
    const cached = await irsEfileModule
      .getIrsEfileService()
      .getEfileReturn(objectId, createMockContext());
    if (cached.status !== 'found') expect.unreachable();
    expect(cached.filing.people[0]?.roles).toEqual(['Officer']);
    expect(Object.isFrozen(cached.filing.people[0]?.roles)).toBe(true);
    callerA.newest_efile!.people[0]!.roles!.pop();
    callerA.newest_efile!.people.pop();

    const callerB = await nonprofitGetOrganization.handler(
      input,
      createMockContext({ errors: nonprofitGetOrganization.errors }),
    );
    expect(callerB.newest_efile?.functional_expenses?.total).toBe(1_000_000);
    expect(callerB.newest_efile?.people).toHaveLength(1);
    expect(callerB.newest_efile?.people[0]?.name).toBe('ORIGINAL CEO');
    expect(callerB.newest_efile?.people[0]?.roles).toEqual(['Officer']);
  });

  it('renders Not applicable for 990T on functional expenses and program expense ratio for non-990 form types', () => {
    const text = renderText(
      nonprofitGetOrganization.format!(
        makeFormatOutput({
          newest_efile: {
            object_id: '202611339349306831',
            tax_period_end: '2025-12-31',
            form_type: '990T',
            functional_expenses: null,
            program_expense_ratio: null,
            people: [],
          },
        }),
      ),
    );
    expect(text).toContain('**Functional Expenses:** Not applicable for 990T');
    expect(text).toContain('**Program Expense Ratio:** Not applicable for 990T');
  });

  it('omits transport implementation wording from include_return_detail and avoids double punctuation in e-file unavailable notices', async () => {
    expect(nonprofitGetOrganization.input.shape.include_return_detail.description).not.toMatch(
      /HTTP byte ranges/i,
    );

    const oldObjectId = '201611009349300001';
    const archiveUrl = 'https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_05A.zip';
    const { fetchImpl } = createIrsRangeFetch({
      [archiveUrl]: buildTestZip([
        {
          filename: '202611339349306831_public.xml',
          xml: '<Return><ReturnHeader><ReturnTypeCd>990</ReturnTypeCd></ReturnHeader></Return>',
        },
      ]),
    });
    irsEfileModule.initIrsEfileService({ fetchImpl });

    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(
        makeRawOrgResponse({
          data_source: 'current_2026_12_18',
          latest_object_id: oldObjectId,
        }),
      ),
    } as unknown as svcModule.NonprofitExplorerService);

    const res = await runToolContract(nonprofitGetOrganization, {
      ein: 530196605,
      include_return_detail: true,
    });
    const notice = (res.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('(No IRS Form 990 XML archives are listed for filing year 2016);');
    expect(notice).not.toContain('.);');
  });
});

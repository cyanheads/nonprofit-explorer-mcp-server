/**
 * @fileoverview Tests for the nonprofit_get_filings tool.
 * @module tests/tools/nonprofit-get-filings.tool.test
 */

import { JsonRpcErrorCode, notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nonprofitGetFilings } from '@/mcp-server/tools/definitions/nonprofit-get-filings.tool.js';
import * as svcModule from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

type FilingsOutput = Parameters<NonNullable<typeof nonprofitGetFilings.format>>[0];
type FilingsBlocks = ReturnType<NonNullable<typeof nonprofitGetFilings.format>>;
type Filing = FilingsOutput['filings'][number];

/** A fully-populated filing; overrides drive the sparse and form-type-specific cases. */
const makeFiling = (overrides: Partial<Filing> = {}): Filing => ({
  tax_prd_yr: 2022,
  tax_prd: 202212,
  form_type: '990',
  pdf_url: 'https://example.com/990.pdf',
  updated: '2024-01-15T00:00:00Z',
  total_revenue: 3_000_000,
  total_expenses: 2_800_000,
  total_assets: 5_000_000,
  total_liabilities: 1_000_000,
  net_assets: 4_000_000,
  contributions_and_grants: 2_500_000,
  program_service_revenue: 400_000,
  investment_income: 100_000,
  tax_exempt_bond_investment_income: null,
  royalties: null,
  gross_rents: null,
  net_rental_income: null,
  net_gain_from_asset_sales: null,
  gaming_gross: null,
  gaming_direct_expenses: null,
  gaming_net: null,
  net_inventory_sales: null,
  membership_dues: null,
  other_revenue: null,
  charitable_disbursements: null,
  minimum_investment_return: null,
  undistributed_income: null,
  prior_years_undistributed_income: null,
  other_salaries_and_wages: null,
  payroll_taxes: null,
  professional_fundraising_fees: null,
  fundraising_events_gross: null,
  fundraising_events_direct_expenses: null,
  fundraising_events_net: null,
  gaming_and_fundraising_direct_expenses: null,
  gaming_and_fundraising_net: null,
  grants_paid: null,
  distributable_amount: null,
  fair_market_value_assets: null,
  net_investment_income: null,
  program_expense_ratio: null,
  executive_compensation: {
    amount: 250_000,
    field_name: 'compnsatncurrofcr',
    form_type: '990',
    note: '990/990-EZ: total compensation of current officers.',
  },
  ...overrides,
});

const makeFormatOutput = (overrides: Partial<FilingsOutput> = {}): FilingsOutput => ({
  ein: 530196605,
  strein: '53-0196605',
  name: 'The Red Cross',
  from_year: null,
  to_year: null,
  filings: [makeFiling()],
  filings_pdf_only: [],
  total_filings_with_data: 1,
  total_filings_pdf_only: 0,
  years_with_data: { earliest: 2022, latest: 2022 },
  years_pdf_only: null,
  data_source: 'ProPublica Nonprofit Explorer',
  propublica_url: 'https://projects.propublica.org/nonprofits/organizations/530196605',
  ...overrides,
});

const renderText = (blocks: FilingsBlocks): string =>
  blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

/**
 * A schema-shaped output object built from the typed fixture, then widened so a
 * deliberately-invalid filing variant can be handed to `output.safeParse`.
 */
const outputWithFilingFields = (overrides: Record<string, unknown> = {}): unknown => {
  const base = makeFormatOutput() as unknown as Record<string, unknown>;
  const [filing] = base.filings as Record<string, unknown>[];
  return { ...base, filings: [{ ...filing, ...overrides }] };
};

const makeRawFilingsResponse = (overrides: object = {}) => ({
  organization: {
    id: 530196605,
    ein: 530196605,
    strein: '53-0196605',
    name: 'The Red Cross',
    address: '430 17th St NW',
    city: 'Washington',
    state: 'DC',
    ...overrides,
  },
  filings_with_data: [
    {
      tax_prd: 202212,
      tax_prd_yr: 2022,
      formtype: 0,
      pdf_url: 'https://example.com/990-2022.pdf',
      updated: '2024-01-15T00:00:00Z',
      totrevenue: 3_000_000,
      totfuncexpns: 2_800_000,
      totassetsend: 5_000_000,
      totliabend: 1_000_000,
      totnetassetend: 4_000_000,
      totcntrbgfts: 2_500_000,
      totprgmrevnue: 400_000,
      invstmntinc: 100_000,
      compnsatncurrofcr: 250_000,
      othrsalwages: 1_200_000,
      profndraising: 50_000,
    },
    {
      tax_prd: 202112,
      tax_prd_yr: 2021,
      formtype: 0,
      pdf_url: 'https://example.com/990-2021.pdf',
      updated: '2023-01-15T00:00:00Z',
      totrevenue: 2_800_000,
      totfuncexpns: 2_600_000,
      totassetsend: 4_800_000,
      totliabend: 950_000,
      totnetassetend: 3_850_000,
      compnsatncurrofcr: 240_000,
      othrsalwages: 1_100_000,
      profndraising: 45_000,
    },
  ],
  filings_without_data: [
    // formtype is numeric (0/1/2); formtype_str is the human-readable string field
    {
      tax_prd_yr: 2018,
      formtype: 0,
      formtype_str: '990',
      pdf_url: 'https://example.com/990-2018.pdf',
    },
  ],
  data_source: 'ProPublica Nonprofit Explorer',
});

/** Install a mocked service whose org response carries exactly one raw filing. */
const mockSingleFiling = (filing: object) => {
  vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
    search: vi.fn(),
    getOrganization: vi.fn().mockResolvedValue({
      ...makeRawFilingsResponse(),
      filings_with_data: [{ tax_prd: 202212, tax_prd_yr: 2022, pdf_url: null, ...filing }],
      filings_without_data: [],
    }),
  } as unknown as svcModule.NonprofitExplorerService);
};

describe('nonprofitGetFilings', () => {
  it('retains the reported total even when extracted EZ lines do not reconcile', async () => {
    mockSingleFiling({
      formtype: 1,
      totrevenue: 47_139,
      totcntrbs: 10,
      grsincgaming: 6593,
      grsrevnuefndrsng: 13_625,
      direxpns: 14_021,
      netincfndrsng: 6197,
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          total_revenue: 47_139,
          fundraising_events_gross: 13_625,
          fundraising_events_net: null,
          gaming_and_fundraising_net: 6197,
        },
      ],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('**Revenue:** $47,139');
    expect(text).toContain('**Gaming and Fundraising Net:** $6,197');
  });

  it('preserves reported 990 revenue, investment income and net rent independently', async () => {
    mockSingleFiling({
      formtype: 0,
      totrevenue: 500,
      invstmntinc: 100,
      grsrntsreal: 30,
      grsrntsprsnl: 7,
      grsrents: 999,
      netrntlinc: -13,
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        { total_revenue: 500, investment_income: 100, gross_rents: 37, net_rental_income: -13 },
      ],
    });
    expect(renderText(result.content)).toContain('**Gross Rents:** $37');
    expect(renderText(result.content)).toContain('**Net Rental Income:** $-13');
  });

  it.each([
    { formtype: 0, grsrntsreal: 15 },
    { formtype: 0, grsrntsprsnl: 15 },
    { formtype: 0, grsrntsreal: null, grsrntsprsnl: 0 },
    { formtype: 0, grsrntsreal: 0, grsrntsprsnl: null },
    { formtype: 2, grsrents: null },
    { formtype: 2, grsrntsreal: 30, grsrntsprsnl: 7 },
  ])('leaves incomplete gross rents unextracted for %j', async (fields) => {
    mockSingleFiling({ ...fields, totrevenue: 100, netrntlinc: 50 });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({ filings: [{ gross_rents: null }] });
    expect(renderText(result.content)).toContain('**Gross Rents:** Not extracted');
  });

  it('keeps reported 990 losses and ignores misleading EZ and PF fields', async () => {
    mockSingleFiling({
      formtype: 0,
      txexmptbndsproceeds: 11,
      royaltsinc: 12,
      netrntlinc: -13,
      netgnls: 1_350_099_397,
      gnsaleofastothr: 14,
      grsincgaming: 8_595_682,
      lessdirgaming: 8_323_532,
      netincgaming: 272_150,
      netincsales: 553_205,
      grsprft: 16,
      duesassesmnts: 17,
      miscrevtot11e: 18_108,
      othrevnue: 19,
      totexcapgn: 20,
      totexcapls: -21,
      grsprofitbus: 22,
      otherincamt: 23,
      undistrinccd: 'Y',
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          total_revenue: null,
          tax_exempt_bond_investment_income: 11,
          royalties: 12,
          net_rental_income: -13,
          net_gain_from_asset_sales: 1_350_099_397,
          gaming_gross: 8_595_682,
          gaming_direct_expenses: 8_323_532,
          gaming_net: 272_150,
          net_inventory_sales: 553_205,
          membership_dues: null,
          other_revenue: 18_108,
          prior_years_undistributed_income: null,
        },
      ],
    });
    const text = JSON.stringify(result.content);
    for (const line of [
      'Tax-Exempt Bond Investment Income:** $11',
      'Royalties:** $12',
      'Net Rental Income:** $-13',
      'Net Gain from Asset Sales:** $1,350,099,397',
      'Gaming Gross:** $8,595,682',
      'Gaming Direct Expenses:** $8,323,532',
      'Gaming Net:** $272,150',
      'Net Inventory Sales:** $553,205',
      'Membership Dues:** Not applicable for 990',
      'Other Revenue:** $18,108',
      'Gaming and Fundraising Net:** Not applicable for 990',
    ])
      expect(text).toContain(`**${line}`);
  });

  it('does not borrow 990 lines or reconstruct gaming net for a sparse EZ', async () => {
    mockSingleFiling({
      formtype: 1,
      grsrents: 99,
      grsrntsreal: 30,
      grsrntsprsnl: 7,
      netgnls: 1,
      netincsales: 2,
      miscrevtot11e: 3,
      grsincgaming: 6593,
      lessdirgaming: 4,
      netincgaming: 5,
      netincfndrsng: 6197,
      duesassesmnts: null,
      totexcapgn: 20,
      totexcapls: -21,
      grsprofitbus: 22,
      otherincamt: 23,
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          gaming_gross: 6593,
          gaming_direct_expenses: null,
          gaming_net: null,
          gaming_and_fundraising_net: 6197,
          gross_rents: null,
          net_rental_income: null,
          net_gain_from_asset_sales: null,
          net_inventory_sales: null,
          other_revenue: null,
          other_salaries_and_wages: null,
          membership_dues: null,
        },
      ],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('**Gaming Net:** Not applicable for 990-EZ');
    expect(text).toContain('**Gaming Direct Expenses:** Not applicable for 990-EZ');
    expect(text).toContain('**Net Rental Income:** Not applicable for 990-EZ');
    expect(text).toContain('**Gross Rents:** Not applicable for 990-EZ');
    expect(text).toContain('**Other Salaries & Wages:** Not applicable for 990-EZ');
    expect(text).toContain('**Membership Dues:** Not extracted');
    expect(text).toContain('**Other Revenue:** Not extracted');
  });

  it('keeps genuinely inapplicable non-PF fields null and labeled Not applicable for 990-PF', async () => {
    mockSingleFiling({
      formtype: 2,
      tax_prd_yr: 2024,
      tax_prd: 202412,
      totprgmrevnue: 100,
      prgmservrev: 101,
      txexmptbndsproceeds: 102,
      royaltsinc: 103,
      duesassesmnts: 104,
      payrolltx: 105,
      profndraising: 106,
      grsincfndrsng: 107,
      grsrevnuefndrsng: 108,
      lessdirfndrsng: 109,
      netincfndrsng: 110,
      grsincgaming: 111,
      lessdirgaming: 112,
      netincgaming: 113,
      direxpns: 114,
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          program_service_revenue: null,
          tax_exempt_bond_investment_income: null,
          royalties: null,
          membership_dues: null,
          payroll_taxes: null,
          professional_fundraising_fees: null,
          fundraising_events_gross: null,
          fundraising_events_direct_expenses: null,
          fundraising_events_net: null,
          gaming_gross: null,
          gaming_direct_expenses: null,
          gaming_net: null,
          gaming_and_fundraising_direct_expenses: null,
          gaming_and_fundraising_net: null,
        },
      ],
    });
    const text = renderText(result.content);
    for (const label of [
      'Program Service Revenue',
      'Tax-Exempt Bond Investment Income',
      'Royalties',
      'Membership Dues',
      'Payroll Taxes',
      'Professional Fundraising Fees',
      'Fundraising Events Gross',
      'Fundraising Events Direct Expenses',
      'Fundraising Events Net',
      'Gaming Gross',
      'Gaming Direct Expenses',
      'Gaming Net',
      'Gaming and Fundraising Direct Expenses',
      'Gaming and Fundraising Net',
    ]) {
      expect(text).toContain(`**${label}:** Not applicable for 990-PF`);
    }
  });

  it('maps 990-PF gross rents separately from unextracted net rental income', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse({
          ein: 951790021,
          strein: '95-1790021',
          name: 'J Paul Getty Trust',
        }),
        filings_with_data: [
          // J Paul Getty Trust FY2024 shape: gain + inventory + other + nonzero grsrents
          {
            formtype: 2,
            tax_prd_yr: 2024,
            tax_prd: 202406,
            totrevenue: 505_577_525,
            grscontrgifts: 16_403_168,
            intrstrvnue: 9_398_427,
            dividndsamt: 54_124_256,
            grsrents: 739_314,
            totexcapgn: 309_983_743,
            totexcapls: 0,
            grsprofitbus: 11_389_033,
            otherincamt: 103_539_584,
            // Cross-form decoys that PF must ignore
            netrntlinc: 999,
            netgnls: 888,
            gnsaleofastothr: 777,
            netincsales: 666,
            grsprft: 555,
            miscrevtot11e: 444,
            othrevnue: 333,
            othrsalwages: 222,
          },
          // Gates Foundation FY2024 shape: capital loss + positive other revenue + zero inventory
          {
            formtype: 2,
            tax_prd_yr: 2023,
            tax_prd: 202312,
            totrevenue: 8_084_056_958,
            totexcapgn: 0,
            totexcapls: -63_045_327,
            grsprofitbus: 0,
            otherincamt: 12_131_678,
          },
          // Sanghi Family Foundation FY2024 shape + negative inventory loss
          {
            formtype: 2,
            tax_prd_yr: 2022,
            tax_prd: 202212,
            totrevenue: 563_412,
            totexcapgn: 0,
            totexcapls: 0,
            grsprofitbus: -4_200,
            otherincamt: -19,
          },
          // Reser Family Foundation FY2014 shape: positive gain + explicit zeros
          {
            formtype: 2,
            tax_prd_yr: 2014,
            tax_prd: 201412,
            totrevenue: 2_013_643,
            totexcapgn: 332_724,
            totexcapls: 0,
            grsprofitbus: 0,
            otherincamt: 0,
          },
        ],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const result = await runToolContract(nonprofitGetFilings, { ein: 951790021 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          tax_prd_yr: 2024,
          gross_rents: 739_314,
          net_rental_income: null,
          net_gain_from_asset_sales: 309_983_743,
          net_inventory_sales: 11_389_033,
          other_revenue: 103_539_584,
          other_salaries_and_wages: null,
        },
        {
          tax_prd_yr: 2023,
          net_rental_income: null,
          net_gain_from_asset_sales: -63_045_327,
          net_inventory_sales: 0,
          other_revenue: 12_131_678,
          other_salaries_and_wages: null,
        },
        {
          tax_prd_yr: 2022,
          net_rental_income: null,
          net_gain_from_asset_sales: 0,
          net_inventory_sales: -4_200,
          other_revenue: -19,
          other_salaries_and_wages: null,
        },
        {
          tax_prd_yr: 2014,
          net_rental_income: null,
          net_gain_from_asset_sales: 332_724,
          net_inventory_sales: 0,
          other_revenue: 0,
          other_salaries_and_wages: null,
        },
      ],
    });

    const text = renderText(result.content);
    expect(text).toContain('**Net Gain from Asset Sales:** $309,983,743');
    expect(text).toContain('**Net Inventory Sales:** $11,389,033');
    expect(text).toContain('**Other Revenue:** $103,539,584');
    expect(text).toContain('**Net Gain from Asset Sales:** $-63,045,327');
    expect(text).toContain('**Other Revenue:** $12,131,678');
    expect(text).toContain('**Net Gain from Asset Sales:** $0');
    expect(text).toContain('**Net Inventory Sales:** $-4,200');
    expect(text).toContain('**Other Revenue:** $-19');
    expect(text).toContain('**Net Gain from Asset Sales:** $332,724');
    expect(text).toContain('**Net Rental Income:** Not extracted');
    expect(text).toContain('**Other Salaries & Wages:** Not extracted');
    expect(text).toContain('**Gross Rents:** $739,314');
    expect(text).not.toContain('**Net Rental Income:** $739,314');
    expect(text).not.toContain('**Net Rental Income:** Not applicable for 990-PF');
    expect(text).not.toContain('**Other Salaries & Wages:** Not applicable for 990-PF');
    const pfNotes = text.slice(text.indexOf('## Notes applying to every 990-PF'));
    expect(pfNotes).toContain('net gain or loss on asset sales (6a)');
    expect(pfNotes).toContain('net inventory sales (10c)');
    expect(pfNotes).toContain('other revenue (11)');
    expect(pfNotes).toContain('Net rental income (5b)');
    expect(pfNotes).toContain('other employee salaries and wages (14)');
  });

  it.each([
    { fields: { totexcapgn: 332_724, totexcapls: 0 }, expected: 332_724, rendered: '$332,724' },
    { fields: { totexcapgn: 332_724, totexcapls: null }, expected: 332_724, rendered: '$332,724' },
    { fields: { totexcapgn: 332_724 }, expected: 332_724, rendered: '$332,724' },
    {
      fields: { totexcapgn: 0, totexcapls: -63_045_327 },
      expected: -63_045_327,
      rendered: '$-63,045,327',
    },
    {
      fields: { totexcapgn: null, totexcapls: -63_045_327 },
      expected: -63_045_327,
      rendered: '$-63,045,327',
    },
    { fields: { totexcapls: -63_045_327 }, expected: -63_045_327, rendered: '$-63,045,327' },
    { fields: { totexcapgn: 0, totexcapls: 0 }, expected: 0, rendered: '$0' },
    { fields: { totexcapgn: 0, totexcapls: null }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: 0 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: null, totexcapls: 0 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapls: 0 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: null, totexcapls: null }, expected: null, rendered: 'Not extracted' },
    { fields: {}, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: 100, totexcapls: -50 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: -100, totexcapls: 0 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: -100, totexcapls: null }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: 0, totexcapls: 50 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: null, totexcapls: 50 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: -100, totexcapls: 50 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: 100, totexcapls: 50 }, expected: null, rendered: 'Not extracted' },
    { fields: { totexcapgn: -100, totexcapls: -50 }, expected: null, rendered: 'Not extracted' },
  ])(
    'validates 990-PF totexcapgn/totexcapls combination $fields -> $expected',
    async ({ fields, expected, rendered }) => {
      mockSingleFiling({ formtype: 2, ...fields });
      const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
      expect(result.structuredContent).toMatchObject({
        filings: [{ net_gain_from_asset_sales: expected }],
      });
      expect(renderText(result.content)).toContain(`**Net Gain from Asset Sales:** ${rendered}`);
    },
  );

  it('documents 990-PF mappings and unextracted lines in output schema descriptions', () => {
    const props = nonprofitGetFilings.output.shape.filings.element.shape;
    for (const key of [
      'gross_rents',
      'net_rental_income',
      'net_gain_from_asset_sales',
      'net_inventory_sales',
      'other_revenue',
      'other_salaries_and_wages',
    ] as const) {
      expect(props[key].description).toBeDefined();
      expect(props[key].description).not.toMatch(/inapplicable to (?:EZ\/)?PF/i);
    }
    expect(props.net_gain_from_asset_sales.description).toContain('totexcapgn');
    expect(props.net_gain_from_asset_sales.description).toContain('totexcapls');
    expect(props.net_gain_from_asset_sales.description).toContain('6a');
    expect(props.net_inventory_sales.description).toContain('grsprofitbus');
    expect(props.net_inventory_sales.description).toContain('10c');
    expect(props.other_revenue.description).toContain('otherincamt');
    expect(props.other_revenue.description).toContain('11');
    expect(props.net_rental_income.description).toContain('990-PF');
    expect(props.net_rental_income.description).toContain('5b');
    expect(props.net_rental_income.description).toContain('gross rents');
    expect(props.net_rental_income.description).toContain('990-EZ');
    expect(props.other_salaries_and_wages.description).toContain('990-PF');
    expect(props.other_salaries_and_wages.description).toContain('14');
    expect(props.other_salaries_and_wages.description).toContain('990-EZ');
  });

  it('distinguishes PF disbursements, requirements and prior-year reports', async () => {
    mockSingleFiling({
      formtype: 2,
      tax_prd_yr: 2014,
      tax_prd: 201412,
      contrpdpbks: 773_790,
      distribamt: 1_046_970,
      totexpnsexempt: 808_222,
      cmpmininvstret: 1_054_645,
      undistribincyr: 998,
      undistrinccd: 'Y',
    });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [
        {
          grants_paid: 773_790,
          distributable_amount: 1_046_970,
          charitable_disbursements: 808_222,
          minimum_investment_return: 1_054_645,
          undistributed_income: 998,
          prior_years_undistributed_income: true,
        },
      ],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('**Prior Years’ Undistributed Income:** Yes');
    expect(text).toContain('**Charitable Disbursements:** $808,222');
    expect(text).toContain('**Undistributed Income:** $998');
    expect(text).toContain('**Gaming Gross:** Not applicable for 990-PF');
    expect(text).toContain('I 26(d)');
    for (const citation of ['IX 6 / X 6', 'X 7 / XI 7', 'XII 6f / XIII 6f', 'VI-B 2a / VII-B 2a'])
      expect(text).toContain(citation);
  });

  it.each([{}, { undistrinccd: null }, { undistrinccd: 'y' }, { undistrinccd: 'unknown' }])(
    'keeps sparse PF fields and unrecognized flags unknown (%j)',
    async (fields) => {
      mockSingleFiling({ formtype: 2, ...fields, distribamt: 33, totexpnsexempt: null });
      const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
      expect(result.structuredContent).toMatchObject({
        filings: [
          {
            charitable_disbursements: null,
            minimum_investment_return: null,
            undistributed_income: null,
            prior_years_undistributed_income: null,
          },
        ],
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain('**Charitable Disbursements:** Not extracted');
      expect(text).toContain('**Prior Years’ Undistributed Income:** Unknown');
    },
  );

  it.each([undefined, 99])(
    'does not source additional lines from a fallback label (%s)',
    async (formtype) => {
      mockSingleFiling({
        formtype,
        royaltsinc: 10,
        grsincgaming: 20,
        undistrinccd: 'N',
        totexcapgn: 30,
        totexcapls: -40,
        grsprofitbus: 50,
        otherincamt: 60,
        grsrntsreal: 10,
        grsrntsprsnl: 20,
        grsrents: 30,
        netrntlinc: 70,
      });
      const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
      const note =
        'Unknown form type. The 990 label is a fallback. Form-specific figures may be unavailable.';
      expect(result.structuredContent).toMatchObject({
        filings: [
          {
            form_type_note: note,
            royalties: null,
            gross_rents: null,
            net_rental_income: null,
            net_gain_from_asset_sales: null,
            net_inventory_sales: null,
            other_revenue: null,
            other_salaries_and_wages: null,
            gaming_gross: null,
            prior_years_undistributed_income: null,
          },
        ],
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain(note);
      expect(text).toContain('**Royalties:** Unknown form type');
      expect(text).toContain('**Net Rental Income:** Unknown form type');
      expect(text).toContain('**Gross Rents:** Unknown form type');
      expect(text).toContain('**Net Gain from Asset Sales:** Unknown form type');
      expect(text).toContain('**Net Inventory Sales:** Unknown form type');
      expect(text).toContain('**Other Revenue:** Unknown form type');
      expect(text).toContain('**Other Salaries & Wages:** Unknown form type');
      expect(text).toContain('Prior Years’ Undistributed Income:** Unknown form type');
      expect(text).not.toContain('## Notes applying to every 990');
      expect(text).not.toContain('see notes for this form');
      expect(text).not.toContain('Part VIII reports');
      expect(text).toContain('**Total (compnsatncurrofcr):** Unknown form type');
      expect(text).toContain('If the return is Form 990');
      expect(result.structuredContent).toMatchObject({
        filings: [
          {
            executive_compensation: { note: expect.stringContaining('If the return is Form 990') },
          },
        ],
      });
    },
  );

  it('limits 990 notes to confirmed returns in a mixed history', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_with_data: [
          { tax_prd_yr: 2023, compnsatncurrofcr: 10, royaltsinc: 13 },
          { tax_prd_yr: 2022, formtype: 0, royaltsinc: 14 },
        ],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.structuredContent).toMatchObject({
      filings: [{ royalties: null, executive_compensation: { amount: 10 } }, { royalties: 14 }],
    });
    const text = renderText(result.content);
    expect(text.split('\n')).toContain('**Total (compnsatncurrofcr):** $10');
    expect(text.match(/Part VIII reports/g)).toHaveLength(1);
    expect(text).toContain('excluding fallback labels');
  });

  it('preserves zero supported-form compensation and missing amounts', async () => {
    mockSingleFiling({ formtype: 0, compnsatncurrofcr: 0 });
    const result = await nonprofitGetFilings.handler(
      { ein: 530196605 },
      createMockContext({ errors: nonprofitGetFilings.errors }),
    );
    expect(result.filings[0]!.executive_compensation.amount).toBe(0);
    expect(result.filings[0]!.total_revenue).toBeNull();
    expect(renderText(nonprofitGetFilings.format!(result))).toContain(
      '**Total (compnsatncurrofcr):** $0',
    );
  });

  it('orders full periods and retains same-period PDF entries without calling them older', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_with_data: [
          { tax_prd_yr: 2023, tax_prd: 202303, pdf_url: 'https://example.com/202303.pdf' },
          { tax_prd_yr: 2023, tax_prd: 202312, pdf_url: 'https://example.com/202312.pdf' },
        ],
        filings_without_data: [
          { tax_prd_yr: 2024, tax_prd: 202403 },
          { tax_prd_yr: 2024, tax_prd: 202412 },
          { tax_prd_yr: 2024, tax_prd: 202412 },
        ],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await nonprofitGetFilings.handler(
      { ein: 530196605 },
      createMockContext({ errors: nonprofitGetFilings.errors }),
    );
    expect(result.filings.map((f) => f.tax_prd)).toEqual([202312, 202303]);
    expect(result.filings_pdf_only.map((f) => f.tax_prd)).toEqual([202412, 202412, 202403]);
    const text = renderText(nonprofitGetFilings.format!(result));
    expect(text).toMatch(
      /## FY 2023 — 990 \(period: 202312\)\n[^\n]+https:\/\/example\.com\/202312\.pdf/,
    );
    expect(text).toMatch(
      /## FY 2023 — 990 \(period: 202303\)\n[^\n]+https:\/\/example\.com\/202303\.pdf/,
    );
    expect(text).toContain('period: 202412');
    expect(text).not.toContain('Older Filings');
  });

  it('marks EZ compensation unextracted even if a misleading field is present', async () => {
    mockSingleFiling({ formtype: 1, compnsatncurrofcr: 123 });
    const result = await nonprofitGetFilings.handler(
      { ein: 530196605 },
      createMockContext({ errors: nonprofitGetFilings.errors }),
    );
    expect(result.filings[0]!.executive_compensation).toMatchObject({
      amount: null,
      field_name: null,
    });
    const text = renderText(nonprofitGetFilings.format!(result));
    expect(text).toContain('Part IV');
    expect(text).toContain('Not extracted');
    expect(text).not.toContain('Schedule J');
  });

  it('contextualizes a church with empty history without suggesting 990-N on both surfaces', async () => {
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
    const result = await runToolContract(nonprofitGetFilings, { ein: 910597007 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ years_with_data: null, years_pdf_only: null });
    expect(JSON.stringify(result.structuredContent)).toContain('church');
    expect(JSON.stringify(result.content)).toContain('church');
    expect(JSON.stringify(result)).not.toMatch(/990-?N/);
  });

  it.each([
    [{}, [2024, 2023, 2023, 2022], [2024, 2023, 2022]],
    [{ from_year: 2023 }, [2024, 2023, 2023], [2024, 2023]],
    [{ to_year: 2023 }, [2023, 2023, 2022], [2023, 2022]],
    [{ from_year: 2023, to_year: 2023 }, [2023, 2023], [2023]],
    [{ from_year: 1000, to_year: 9999 }, [2024, 2023, 2023, 2022], [2024, 2023, 2022]],
    [{ from_year: 2030 }, [], []],
  ])(
    'selects fiscal years with bounds %j while retaining unfiltered totals',
    async (bounds, extractedYears, pdfYears) => {
      vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
        getOrganization: vi.fn().mockResolvedValue({
          organization: { ein: 530196605 },
          filings_with_data: [2022, 2023, 2023, 2024].map((year, i) => ({
            tax_prd_yr: year,
            tax_prd: year * 100 + i + 1,
            formtype: i % 3,
          })),
          filings_without_data: [2022, 2023, 2024].map((year) => ({
            tax_prd_yr: year,
            tax_prd: year * 100 + 12,
          })),
        }),
      } as unknown as svcModule.NonprofitExplorerService);
      const result = await runToolContract(nonprofitGetFilings, { ein: 530196605, ...bounds });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        from_year: 'from_year' in bounds ? bounds.from_year : null,
        to_year: 'to_year' in bounds ? bounds.to_year : null,
        total_filings_with_data: 4,
        total_filings_pdf_only: 3,
        years_with_data: { earliest: 2022, latest: 2024 },
        years_pdf_only: { earliest: 2022, latest: 2024 },
      });
      const data = result.structuredContent as unknown as FilingsOutput;
      expect(data.filings.map((f) => f.tax_prd_yr)).toEqual(extractedYears);
      expect(data.filings_pdf_only.map((f) => f.tax_prd_yr)).toEqual(pdfYears);
      const text = JSON.stringify(result.content);
      expect(text).toContain('from_year=');
      expect(text).toContain('to_year=');
      expect(text).toContain('**Unfiltered filings with data:** 4');
      expect(text).toContain('**Unfiltered PDF-only filings:** 3');
      expect(text).toContain('**Extracted fiscal-year span:** 2022–2024');
      expect(text).toContain('**PDF-only fiscal-year span:** 2022–2024');
      if (extractedYears.length === 0) {
        expect(text).toContain('selected fiscal-year window');
        expect(text).not.toContain('no Form 990 for it');
        expect(data).toHaveProperty(
          'notice',
          'No filings in the selected fiscal-year window. Extracted fiscal-year span: 2022–2024. PDF-only fiscal-year span: 2022–2024.',
        );
      }
    },
  );

  it.each([
    { from_year: 2023.5 },
    { to_year: 'invalid' },
    { from_year: 23 },
    { from_year: 0 },
    { from_year: 202306 },
    { to_year: 202306 },
  ])('rejects invalid year input %j', async (bounds) => {
    const getOrganization = vi.fn();
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization,
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await runToolContract(nonprofitGetFilings, {
      ein: 530196605,
      ...bounds,
    } as never);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain('-32602');
    expect(JSON.stringify(result.structuredContent)).toContain('four-digit integer fiscal year');
    expect(JSON.stringify(result.content)).toContain('four-digit integer fiscal year');
    expect(getOrganization).not.toHaveBeenCalled();
  });

  it('keeps sparse rows in history without counting unknown years in coverage', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [{}, { tax_prd_yr: 2018 }, { tax_prd_yr: 2022 }],
        filings_without_data: [
          {},
          { tax_prd_yr: 2018 },
          { tax_prd_yr: 2020, pdf_url: 'https://example.com/2020.pdf' },
        ],
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const full = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(full.structuredContent).toMatchObject({
      total_filings_with_data: 3,
      total_filings_pdf_only: 3,
      years_with_data: { earliest: 2018, latest: 2022 },
      years_pdf_only: { earliest: 2018, latest: 2020 },
    });
    const selected = await runToolContract(nonprofitGetFilings, {
      ein: 530196605,
      from_year: 2020,
      to_year: 2020,
    });
    expect(selected.structuredContent).toMatchObject({
      filings: [],
      filings_pdf_only: [{ tax_prd_yr: 2020, pdf_url: 'https://example.com/2020.pdf' }],
      years_with_data: { earliest: 2018, latest: 2022 },
      years_pdf_only: { earliest: 2018, latest: 2020 },
    });
    expect(selected.structuredContent).not.toHaveProperty('notice');
    const text = JSON.stringify(selected.content);
    expect(text).toContain('No extracted filings in the selected fiscal-year window');
    expect(text).toContain('https://example.com/2020.pdf');
    expect(text).toContain('nonprofit_get_organization');
    expect(text).toContain('verify');
  });

  it('reports unknown coverage separately from a genuinely empty collection', async () => {
    mockSingleFiling({ tax_prd_yr: undefined });
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605, from_year: 9999 });
    expect(result.structuredContent).toMatchObject({
      filings: [],
      filings_pdf_only: [],
      total_filings_with_data: 1,
      total_filings_pdf_only: 0,
      years_with_data: null,
      years_pdf_only: null,
      notice:
        'No filings in the selected fiscal-year window. Extracted fiscal-year span: No known fiscal years. PDF-only fiscal-year span: No filings.',
    });
    expect(JSON.stringify(result.content)).toContain('No known fiscal years');
    expect(JSON.stringify(result.content)).toContain('No filings.');
  });

  it.each([
    [42103580, undefined, '04-2103580', [42103580, '04-2103580']],
    [530196605, '53-0196605', '53-0196605', [530196605, '53-0196605']],
  ] as const)(
    'renders numeric and formatted EIN for %i with an empty window',
    async (ein, strein, expected, inputs) => {
      const getOrganization = vi.fn().mockResolvedValue(makeRawFilingsResponse({ ein, strein }));
      vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
        getOrganization,
      } as unknown as svcModule.NonprofitExplorerService);
      for (const inputEin of inputs) {
        const result = await runToolContract(nonprofitGetFilings, {
          ein: inputEin,
          from_year: 9999,
        });
        expect(result.structuredContent).toMatchObject({
          ein,
          strein: expected,
          filings: [],
          filings_pdf_only: [],
        });
        expect(JSON.stringify(result.content)).toContain(`**EIN:** ${expected} (${ein})`);
      }
      expect(getOrganization.mock.calls.map(([key]) => key)).toEqual([ein, ein]);
    },
  );

  it('keeps Form 990 Part VII and applicable Schedule J guidance with the filing', async () => {
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605, from_year: 2022 });
    const guidance =
      'Read Part VII and, when applicable, Schedule J of the source return for per-officer compensation.';
    expect(result.structuredContent).toMatchObject({
      filings: [{ executive_compensation: { note: expect.stringContaining(guidance) } }],
    });
    expect(JSON.stringify(result.content)).toContain(guidance);
  });

  it('maps all eight financial fields per form with zero, negative and absent values on both surfaces', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_without_data: [],
        filings_with_data: [0, 1, 2].map((formtype, i) => ({
          tax_prd_yr: 2024 - i,
          tax_prd: (2024 - i) * 100 + 12,
          formtype,
          othrsalwages: 10,
          payrolltx: 0,
          profndraising: 452216,
          grsincfndrsng: 3103039,
          grsrevnuefndrsng: 0,
          lessdirfndrsng: 3952668,
          netincfndrsng: -849629,
          direxpns: 0,
        })),
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await runToolContract(nonprofitGetFilings, { ein: 530196605 });
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as unknown as FilingsOutput;
    const keys = [
      'other_salaries_and_wages',
      'payroll_taxes',
      'professional_fundraising_fees',
      'fundraising_events_gross',
      'fundraising_events_direct_expenses',
      'fundraising_events_net',
      'gaming_and_fundraising_direct_expenses',
      'gaming_and_fundraising_net',
    ] as const;
    expect(data.filings.map((f) => keys.map((key) => f[key]))).toEqual([
      [10, 0, 452216, 3103039, 3952668, -849629, null, null],
      [null, null, null, 0, null, null, 0, -849629],
      [null, null, null, null, null, null, null, null],
    ]);
    expect(data.filings.map((f) => f.program_expense_ratio)).toEqual([null, null, null]);
    const text = JSON.stringify(result.content);
    for (const label of [
      'Other Salaries & Wages',
      'Payroll Taxes',
      'Professional Fundraising Fees',
      'Fundraising Events Gross',
      'Fundraising Events Direct Expenses',
      'Fundraising Events Net',
      'Gaming and Fundraising Direct Expenses',
      'Gaming and Fundraising Net',
    ])
      expect(text).toContain(label);
    expect(text).toContain('$-849,629');
    expect(text).toContain('**Payroll Taxes:** $0');
    expect(text).toContain('combine gaming and events');
    expect(text).toContain('Not applicable for 990-PF');
    const pfBlock = renderText(result.content).slice(
      renderText(result.content).indexOf('## FY 2022 — 990-PF'),
      renderText(result.content).indexOf('## Notes applying to every'),
    );
    expect(pfBlock).toContain('**Other Salaries & Wages:** Not extracted');
    expect(pfBlock).toContain('**Payroll Taxes:** Not applicable for 990-PF');
    expect(pfBlock).toContain('**Professional Fundraising Fees:** Not applicable for 990-PF');
    mockSingleFiling({ formtype: 0 });
    const sparse = await nonprofitGetFilings.handler(
      { ein: 530196605 },
      createMockContext({ errors: nonprofitGetFilings.errors }),
    );
    expect(keys.map((key) => sparse.filings[0]![key])).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(renderText(nonprofitGetFilings.format!(sparse))).toContain(
      '**Payroll Taxes:** Not extracted',
    );
  });

  it('renders invariant explanations once per form with per-filing null fields retained', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      getOrganization: vi.fn().mockResolvedValue({
        organization: { ein: 530196605 },
        filings_without_data: [],
        filings_with_data: [0, 0, 1, 1, 2, 2].map((formtype, i) => ({
          formtype,
          tax_prd_yr: 2024 - i,
          tax_prd: (2024 - i) * 100 + 12,
        })),
      }),
    } as unknown as svcModule.NonprofitExplorerService);
    const result = await nonprofitGetFilings.handler(
      { ein: 530196605 },
      createMockContext({ errors: nonprofitGetFilings.errors }),
    );
    const text = renderText(nonprofitGetFilings.format!(result));
    expect(text.match(/## Notes applying to every /g)).toHaveLength(3);
    expect(text.match(/Read Part IV/g)).toHaveLength(1);
    expect(text.match(/Both components must be extracted/g)).toHaveLength(1);
    expect(text.match(/VI-B 2a \/ VII-B 2a/g)).toHaveLength(1);
    expect(text.match(/VIII 9a/g)).toHaveLength(1);
    expect(text.match(/I 6a/g)).toHaveLength(1);
    expect(text).not.toContain('Unknown form type');
    expect(text).toContain('**Gaming Gross:** Not extracted');
    expect(text).toContain('Prior Years’ Undistributed Income:** Not applicable for 990-EZ');
    expect(text.match(/### Program Expense Ratio/g)).toHaveLength(6);
    expect(text).toContain(
      'Grants Paid; Distributable Amount; Fair-Market-Value Assets; Net Investment Income:** Not applicable for 990-EZ',
    );
    const ezNotes = text.slice(
      text.indexOf('## Notes applying to every 990-EZ'),
      text.indexOf('## Notes applying to every 990-PF'),
    );
    const pfNotes = text.slice(text.indexOf('## Notes applying to every 990-PF'));
    for (const notes of [ezNotes, pfNotes]) {
      expect(notes).toContain('does not contain the Form 990 Part IX functional allocation');
      expect(notes).not.toContain('Read Part IX');
    }
  });
  beforeEach(() => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue(makeRawFilingsResponse()),
    } as unknown as svcModule.NonprofitExplorerService);
  });

  it('returns filings sorted by tax year descending', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings).toHaveLength(2);
    expect(result.filings[0]!.tax_prd_yr).toBe(2022);
    expect(result.filings[1]!.tax_prd_yr).toBe(2021);
  });

  /**
   * ProPublica's extract carries no Form 990 Part IX column (B) program-service total,
   * so no arithmetic over the fields it does carry can produce a program-expense ratio.
   * Neither a full input set nor a sparse one may yield one.
   */
  it('returns a null program_expense_ratio for a 990 with every former deduction input present', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    // The fixture's newest filing carries compnsatncurrofcr, othrsalwages, and
    // profndraising — the fullest shape the API returns. Still not derivable.
    const latest = result.filings[0]!;
    expect(latest.total_expenses).toBe(2_800_000);
    expect(latest.program_expense_ratio).toBeNull();
  });

  it('returns a null program_expense_ratio for a sparse 990-EZ instead of reporting 100%', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [
          {
            tax_prd: 201812,
            tax_prd_yr: 2018,
            formtype: 1, // 990-EZ — no Part IX functional-expense allocation exists
            pdf_url: 'https://example.com/990ez-2018.pdf',
            totrevenue: 90_000,
            totfuncexpns: 80_000,
            // compnsatncurrofcr / othrsalwages / profndraising absent entirely
          },
        ],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 371740468 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    // Treating the three missing inputs as zero previously reported a ratio of 1 (100%).
    expect(result.filings[0]!.form_type).toBe('990-EZ');
    expect(result.filings[0]!.program_expense_ratio).toBeNull();
  });

  it('keeps executive compensation and total expenses when the ratio is unavailable', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    const latest = result.filings[0]!;
    expect(latest.executive_compensation!.amount).toBe(250_000);
    expect(latest.total_expenses).toBe(2_800_000);
    expect(latest.pdf_url).toBe('https://example.com/990-2022.pdf');
  });

  it('advertises no derivable program-expense ratio in the tool description', () => {
    expect(nonprofitGetFilings.description).not.toMatch(/program.expense ratio/i);
  });

  it('returns executive compensation for 990 filings', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings[0]!.executive_compensation).toMatchObject({
      field_name: 'compnsatncurrofcr',
      amount: 250_000,
      form_type: '990',
    });
  });

  /**
   * The 990-PF branch and the 990/990-EZ fall-through are exhaustive: formtype 2 takes
   * the first, every other value — absent or unrecognized included — takes the second.
   * No filing shape leaves both inapplicable, so the block is always present and its
   * form type always agrees with the filing's own.
   */
  it.each([
    { formtype: 0, form_type: '990', field_name: 'compnsatncurrofcr', amount: 250_000 },
    { formtype: 1, form_type: '990-EZ', field_name: null, amount: null },
    { formtype: 2, form_type: '990-PF', field_name: 'compofficers', amount: 500_000 },
    { formtype: undefined, form_type: '990', field_name: 'compnsatncurrofcr', amount: 250_000 },
    { formtype: 99, form_type: '990', field_name: 'compnsatncurrofcr', amount: 250_000 },
  ])(
    'builds an executive-compensation block for formtype $formtype',
    async ({ formtype, form_type, field_name, amount }) => {
      mockSingleFiling({ formtype, compnsatncurrofcr: 250_000, compofficers: 500_000 });

      const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
      const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
      const result = await nonprofitGetFilings.handler(input, ctx);

      expect(result.filings[0]!.form_type).toBe(form_type);
      expect(result.filings[0]!.executive_compensation).toMatchObject({
        form_type,
        field_name,
        amount,
      });
    },
  );

  /**
   * The output contract must not advertise a state the handler cannot reach. A null
   * block would read to a model as a real upstream condition it has to branch on.
   */
  it('rejects a null executive_compensation in the output contract', () => {
    expect(nonprofitGetFilings.output.safeParse(outputWithFilingFields()).success).toBe(true);
    expect(
      nonprofitGetFilings.output.safeParse(outputWithFilingFields({ executive_compensation: null }))
        .success,
    ).toBe(false);
  });

  /**
   * The same value is described one way at the filing level and must be described the
   * same way inside the block — a bare string would let a fourth form type through.
   */
  it('constrains executive_compensation.form_type to the filing-level form-type enum', () => {
    const withFormType = (form_type: string) =>
      outputWithFilingFields({
        executive_compensation: {
          amount: 250_000,
          field_name: 'compnsatncurrofcr',
          form_type,
          note: 'note',
        },
      });

    for (const formType of ['990', '990-EZ', '990-PF']) {
      expect(nonprofitGetFilings.output.safeParse(withFormType(formType)).success).toBe(true);
    }
    expect(nonprofitGetFilings.output.safeParse(withFormType('990-N')).success).toBe(false);
  });

  /**
   * buildExecComp reads exactly one of two upstream fields, so a bare string would
   * advertise a source the tool can never name.
   */
  it('constrains executive_compensation.field_name to the two source fields', () => {
    const withFieldName = (field_name: string) =>
      outputWithFilingFields({
        executive_compensation: {
          amount: 250_000,
          field_name,
          form_type: '990',
          note: 'note',
        },
      });

    for (const fieldName of ['compnsatncurrofcr', 'compofficers']) {
      expect(nonprofitGetFilings.output.safeParse(withFieldName(fieldName)).success).toBe(true);
    }
    expect(nonprofitGetFilings.output.safeParse(withFieldName('totfuncexpns')).success).toBe(false);
  });

  it('returns null program_expense_ratio for 990-PF filings', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [
          {
            tax_prd: 202212,
            tax_prd_yr: 2022,
            formtype: 2, // 990-PF
            pdf_url: null,
            totrevenue: 10_000_000,
            totfuncexpns: 8_000_000,
            compofficers: 500_000,
          },
        ],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings[0]!.program_expense_ratio).toBeNull();
    expect(result.filings[0]!.executive_compensation!.field_name).toBe('compofficers');
    expect(result.filings[0]!.form_type).toBe('990-PF');
  });

  /**
   * A resolved org with no 990 on record is a citable fact about it — the answer, not
   * the absence of one. It returns an empty list plus a notice, never an error.
   */
  it('returns an org with zero filings as a success carrying an explanatory notice', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 472325077 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings).toEqual([]);
    expect(result.filings_pdf_only).toEqual([]);
    expect(result.total_filings_with_data).toBe(0);
    expect(result.total_filings_pdf_only).toBe(0);
    // The org resolved — its name is in hand, which is why this is not a not-found.
    expect(result.name).toBe('The Red Cross');

    const notice = String(getEnrichment(ctx).notice);
    expect(notice).toContain('not on record');
    expect(notice).not.toMatch(/990-?N/);
    expect(notice).toContain('The Red Cross');
  });

  it('declares no no_filings reason, since nothing throws it', () => {
    expect(nonprofitGetFilings.errors?.map((e) => e.reason)).not.toContain('no_filings');
    expect(nonprofitGetFilings.errors?.map((e) => e.reason)).toContain('not_found');
  });

  it('leaves a populated filing list free of a notice', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    await nonprofitGetFilings.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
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

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 100000001 });
    await expect(nonprofitGetFilings.handler(input, ctx)).rejects.toMatchObject({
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

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    await expect(nonprofitGetFilings.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error' },
    });
  });

  it('returns filings_pdf_only from filings_without_data with correct string form_type_str', async () => {
    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings_pdf_only).toHaveLength(1);
    expect(result.filings_pdf_only[0]!.tax_prd_yr).toBe(2018);
    expect(result.filings_pdf_only[0]!.pdf_url).toBe('https://example.com/990-2018.pdf');
    // form_type_str must be the API's formtype_str string field ("990"), NOT the numeric formtype (0).
    // If this fails, the code read formtype (number) instead of formtype_str (string).
    expect(typeof result.filings_pdf_only[0]!.form_type_str).toBe('string');
    expect(result.filings_pdf_only[0]!.form_type_str).toBe('990');
  });

  it('handles sparse upstream data (null pdf_url)', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [
          {
            tax_prd: 202212,
            tax_prd_yr: 2022,
            formtype: 0,
            pdf_url: null, // PDF not yet available
            totrevenue: 3_000_000,
          },
        ],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings[0]!.pdf_url).toBeNull();
  });

  /**
   * An organization can change form type between years — a foundation that files a
   * 990-PF one year and a 990 the next. Every per-filing derivation (form label,
   * compensation source field, which revenue lines exist at all) is decided from that
   * filing's own `formtype`, so a history has to be exercised past its first entry:
   * a single-form fixture would pass even if the code read the newest filing once and
   * applied its form type to the rest.
   */
  it('derives form type and compensation source per filing across a mixed history', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [
          // Deliberately oldest-first — the handler sorts newest-first before mapping.
          {
            tax_prd: 202012,
            tax_prd_yr: 2020,
            formtype: 2,
            pdf_url: 'https://example.com/990pf-2020.pdf',
            totrevenue: 9_000_000,
            totfuncexpns: 7_000_000,
            compofficers: 500_000,
          },
          {
            tax_prd: 202112,
            tax_prd_yr: 2021,
            formtype: 1,
            pdf_url: 'https://example.com/990ez-2021.pdf',
            totrevenue: 180_000,
            totfuncexpns: 160_000,
            totcntrbs: 150_000,
          },
          {
            tax_prd: 202212,
            tax_prd_yr: 2022,
            formtype: 0,
            pdf_url: 'https://example.com/990-2022.pdf',
            totrevenue: 3_000_000,
            totfuncexpns: 2_800_000,
            totcntrbgfts: 2_500_000,
            compnsatncurrofcr: 250_000,
          },
        ],
        filings_without_data: [],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(result.filings.map((f) => f.tax_prd_yr)).toEqual([2022, 2021, 2020]);
    expect(result.filings.map((f) => [f.form_type, f.executive_compensation.field_name])).toEqual([
      ['990', 'compnsatncurrofcr'],
      ['990-EZ', null],
      ['990-PF', 'compofficers'],
    ]);
    expect(result.filings.map((f) => f.executive_compensation.amount)).toEqual([
      250_000,
      null,
      500_000,
    ]);
    // The 990-PF year omits contributions; each other year uses its form's field.
    expect(result.filings.map((f) => f.contributions_and_grants)).toEqual([
      2_500_000,
      150_000,
      null,
    ]);

    /**
     * Contributions exist on each form. A missing PF contribution is unextracted;
     * program-service revenue is inapplicable on that form.
     */
    const text = renderText(nonprofitGetFilings.format!(result));
    const pfSection = text.slice(text.indexOf('## FY 2020'));
    expect(pfSection).toContain('**Contributions & Grants:** Not extracted');
    expect(pfSection).toContain('### Executive Compensation (990-PF)');
    expect(pfSection).toContain('**Total (compofficers):** $500,000');
    expect(text.slice(text.indexOf('## FY 2022'), text.indexOf('## FY 2021'))).toContain(
      '**Contributions & Grants:** $2,500,000',
    );
  });

  /**
   * ProPublica omits a field it has no value for rather than sending null, and the
   * omission reaches the period identifiers too. The mapped filing has to stay
   * schema-valid — a `tax_prd_yr` of `undefined` fails `output` parsing, which the
   * framework now records as a failed call even though the handler returned.
   */
  it('keeps a filing whose upstream record omits its period and form type schema-valid', async () => {
    mockSingleFiling({
      tax_prd: undefined,
      tax_prd_yr: undefined,
      formtype: undefined,
      updated: undefined,
      totrevenue: 1_000,
    });

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(nonprofitGetFilings.output.safeParse(result).success).toBe(true);
    expect(result.filings[0]).toMatchObject({
      tax_prd_yr: 0,
      tax_prd: 0,
      form_type: '990',
      updated: null,
    });
    expect(renderText(nonprofitGetFilings.format!(result))).toContain(
      '**Last updated:** Not provided',
    );
  });

  it('keeps a pdf-only filing whose upstream record omits formtype_str schema-valid', async () => {
    vi.spyOn(svcModule, 'getNonprofitExplorerService').mockReturnValue({
      search: vi.fn(),
      getOrganization: vi.fn().mockResolvedValue({
        ...makeRawFilingsResponse(),
        filings_with_data: [],
        filings_without_data: [{ tax_prd_yr: 2009, pdf_url: null }],
      }),
    } as unknown as svcModule.NonprofitExplorerService);

    const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
    const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
    const result = await nonprofitGetFilings.handler(input, ctx);

    expect(nonprofitGetFilings.output.safeParse(result).success).toBe(true);
    expect(result.filings_pdf_only[0]).toEqual({
      tax_prd_yr: 2009,
      tax_prd: null,
      form_type_str: '',
      pdf_url: null,
    });
    // The row still renders — dropping it would hide a filing that exists as a PDF.
    expect(renderText(nonprofitGetFilings.format!(result))).toContain(
      '- FY 2009: PDF not available',
    );
  });

  it('format renders tax year and PDF link', () => {
    const blocks = nonprofitGetFilings.format!(makeFormatOutput());
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('text');
    const text = renderText(blocks);
    expect(text).toContain('FY 2022');
    expect(text).toContain('https://example.com/990.pdf');
    expect(text).toContain('202212');
    expect(text).toContain('compnsatncurrofcr');
  });

  it('format states why the program expense ratio is absent instead of dropping the section', () => {
    const text = renderText(nonprofitGetFilings.format!(makeFormatOutput()));

    expect(text).toContain('### Program Expense Ratio');
    expect(text).toMatch(/Not derivable/);
    expect(text).toContain('Part IX');
  });

  /**
   * Contributions and investment income can be absent from the PF extract.
   */
  it('format distinguishes 990-PF inapplicable fields from unextracted ones', () => {
    const pf = renderText(
      nonprofitGetFilings.format!(
        makeFormatOutput({
          filings: [
            makeFiling({
              form_type: '990-PF',
              contributions_and_grants: null,
              program_service_revenue: null,
              investment_income: null,
              net_assets: null,
            }),
          ],
        }),
      ),
    );
    expect(pf).toContain('### Revenue Breakdown');
    expect(pf).toContain('**Contributions & Grants:** Not extracted');
    expect(pf).toContain('**Program Service Revenue:** Not applicable for 990-PF');
    expect(pf).toContain('**Investment Income:** Not extracted');
    expect(pf).toContain('**Tax-Exempt Bond Investment Income:** Not applicable for 990-PF');
    expect(pf).toContain('**Royalties:** Not applicable for 990-PF');
    expect(pf).toContain('**Net Rental Income:** Not extracted');
    expect(pf).toContain('**Net Gain from Asset Sales:** Not extracted');
    expect(pf).toContain('**Net Inventory Sales:** Not extracted');
    expect(pf).toContain('**Membership Dues:** Not applicable for 990-PF');
    expect(pf).toContain('**Other Revenue:** Not extracted');
    expect(pf).toContain('**Other Salaries & Wages:** Not extracted');
    expect(pf).toContain('**Payroll Taxes:** Not applicable for 990-PF');
    expect(pf).toContain('**Professional Fundraising Fees:** Not applicable for 990-PF');
    // net_assets is a core financial field, not form-type-specific.
    expect(pf).toContain('**Net Assets (EoY):** Not extracted');

    const full990 = renderText(
      nonprofitGetFilings.format!(
        makeFormatOutput({
          filings: [makeFiling({ form_type: '990', contributions_and_grants: null })],
        }),
      ),
    );
    expect(full990).toContain('**Contributions & Grants:** Not extracted');
  });

  it('format renders unextracted core financials rather than omitting them', () => {
    const text = renderText(
      nonprofitGetFilings.format!(
        makeFormatOutput({
          filings: [
            makeFiling({
              total_revenue: null,
              total_expenses: null,
              total_assets: null,
              total_liabilities: null,
              net_assets: null,
              pdf_url: null,
              updated: null,
            }),
          ],
        }),
      ),
    );

    expect(text).toContain('**Revenue:** Not extracted');
    expect(text).toContain('**Expenses:** Not extracted');
    expect(text).toContain('**Assets (EoY):** Not extracted');
    expect(text).toContain('**Liabilities (EoY):** Not extracted');
    expect(text).toContain('**Net Assets (EoY):** Not extracted');
    expect(text).toContain('**Source 990 PDF:** Not yet available for this period');
    expect(text).toContain('**Last updated:** Not provided');
  });

  /**
   * Both consumption surfaces, driven through the handler rather than a hand-built
   * fixture: `structuredContent` clients read the returned block, `content[]` clients
   * read the rendered section. Every form type carries one.
   */
  it.each([
    { formtype: 0, form_type: '990', field_name: 'compnsatncurrofcr', amount: 250_000 },
    { formtype: 1, form_type: '990-EZ', field_name: null, amount: null },
    { formtype: 2, form_type: '990-PF', field_name: 'compofficers', amount: 500_000 },
  ])(
    'renders executive compensation on both surfaces for a $form_type filing',
    async ({ formtype, form_type, field_name, amount }) => {
      mockSingleFiling({ formtype, compnsatncurrofcr: 250_000, compofficers: 500_000 });

      const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
      const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
      const result = await nonprofitGetFilings.handler(input, ctx);

      expect(result.filings[0]!.executive_compensation).toMatchObject({
        form_type,
        field_name,
        amount,
      });

      const text = renderText(nonprofitGetFilings.format!(result));
      expect(text).toContain(`### Executive Compensation (${form_type})`);
      expect(text).toContain(
        field_name == null
          ? '**Total (source field: null):** Not extracted'
          : `**Total (${field_name}):** $${amount!.toLocaleString()}`,
      );
      // No form type renders the block as inapplicable — the field always exists.
      expect(text).not.toContain('no compensation field exists');
    },
  );

  /**
   * `amount` is the one genuinely nullable member: the extract omits `compofficers` on
   * a 990-PF and `compnsatncurrofcr` on a 990/990-EZ often enough to matter. The block
   * still renders, naming the absence rather than dropping the line.
   */
  it.each([
    { formtype: 0, form_type: '990', field_name: 'compnsatncurrofcr' },
    { formtype: 2, form_type: '990-PF', field_name: 'compofficers' },
  ])(
    'names an unreported executive-compensation amount on both surfaces for a $form_type filing',
    async ({ formtype, form_type, field_name }) => {
      // Neither compensation field present — the shape the extract returns when the
      // organization left the line blank.
      mockSingleFiling({ formtype, totrevenue: 3_000_000 });

      const ctx = createMockContext({ errors: nonprofitGetFilings.errors });
      const input = nonprofitGetFilings.input.parse({ ein: 530196605 });
      const result = await nonprofitGetFilings.handler(input, ctx);

      expect(result.filings[0]!.executive_compensation).toMatchObject({
        form_type,
        field_name,
        amount: null,
      });

      const text = renderText(nonprofitGetFilings.format!(result));
      expect(text).toContain(`### Executive Compensation (${form_type})`);
      expect(text).toContain(`**Total (${field_name}):** Not reported`);
    },
  );

  it('format renders an empty filing list without inventing filings', () => {
    const text = renderText(
      nonprofitGetFilings.format!(
        makeFormatOutput({
          filings: [],
          filings_pdf_only: [],
          total_filings_with_data: 0,
          total_filings_pdf_only: 0,
          years_with_data: null,
        }),
      ),
    );

    expect(text).toContain('The Red Cross');
    expect(text).toContain('**Unfiltered filings with data:** 0');
    expect(text).toContain('No Form 990 with extracted financial data on record');
    expect(text).not.toContain('## FY');
  });
});

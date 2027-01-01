/**
 * @fileoverview All Form 990 filings for an org with financials, executive compensation, and PDF links.
 * @module mcp-server/tools/definitions/nonprofit-get-filings.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { einInput } from '@/mcp-server/tools/ein-input.js';
import { compareTaxPeriods } from '@/services/nonprofit-explorer/filing-history.js';
import { emptyHistoryNotice } from '@/services/nonprofit-explorer/filing-requirements.js';
import { mapFiling } from '@/services/nonprofit-explorer/map-filing.js';
import {
  formatEin,
  getNonprofitExplorerService,
  normalizeEin,
} from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

const USD = (n: number) => `$${n.toLocaleString()}`;
const PCT = (n: number) => `${(n * 100).toFixed(1)}%`;

const fiscalYearError = 'Expected a four-digit integer fiscal year (1000–9999).';
const fiscalYear = z
  .number(fiscalYearError)
  .int(fiscalYearError)
  .min(1000, fiscalYearError)
  .max(9999, fiscalYearError);

const yearSpan = z.object({
  earliest: z.number().int().describe('Earliest known fiscal year in the complete collection.'),
  latest: z.number().int().describe('Latest known fiscal year in the complete collection.'),
});
type YearSpan = z.infer<typeof yearSpan>;

function filingYearSpan(filings: readonly { tax_prd_yr?: number }[]): YearSpan | null {
  let span: YearSpan | null = null;
  for (const { tax_prd_yr: year } of filings) {
    if (year == null || !Number.isInteger(year) || year < 1000 || year > 9999) continue;
    if (span === null) {
      span = { earliest: year, latest: year };
    } else {
      span.earliest = Math.min(span.earliest, year);
      span.latest = Math.max(span.latest, year);
    }
  }
  return span;
}

function renderYearSpan(span: YearSpan | null, count: number): string {
  if (span === null) return count === 0 ? 'No filings' : 'No known fiscal years';
  return span.earliest === span.latest ? String(span.earliest) : `${span.earliest}–${span.latest}`;
}

/** A figure ProPublica did not extract from this filing. */
const NOT_EXTRACTED = 'Not extracted';
/** A figure the organization left blank on the filing. */
const NOT_REPORTED = 'Not reported';
/** A figure no field in the response can produce. */
const NOT_DERIVABLE = 'Not derivable from this data source';

/** A line item that does not exist on the given form type at all. */
const notApplicableFor = (formType: string) => `Not applicable for ${formType}`;

/** Render a nullable USD amount, naming why it is absent rather than omitting the line. */
const money = (n: number | null, absent: string = NOT_EXTRACTED) => (n == null ? absent : USD(n));

export const nonprofitGetFilings = tool('nonprofit_get_filings', {
  title: 'Get Nonprofit Filings',
  description:
    'Form 990 history by EIN with extracted financials, form-specific compensation, and PDF-only returns. Optional inclusive four-digit from_year/to_year bounds select fiscal years across both histories; omitted bounds return full history. Counts and fiscal-year spans cover the full history, including when a selected window is empty. Records are sorted by full tax period without amendment precedence. Empty dataset history succeeds with BMF context. For the newest available ProPublica HTML viewer, call nonprofit_get_organization and verify the viewer’s reporting period. Data lags 1–2 years; always cite tax_prd_yr. Data from ProPublica Nonprofit Explorer and IRS Form 990 filings.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  input: z.object({
    ein: einInput,
    from_year: fiscalYear
      .optional()
      .describe(
        'Inclusive minimum fiscal year (tax_prd_yr), a four-digit integer. Omit for no lower bound.',
      ),
    to_year: fiscalYear
      .optional()
      .describe(
        'Inclusive maximum fiscal year (tax_prd_yr), a four-digit integer. Omit for no upper bound.',
      ),
  }),

  output: z.object({
    ein: z.number().describe('Employer Identification Number as integer.'),
    strein: z.string().describe('EIN in "XX-XXXXXXX" format.'),
    name: z.string().describe('Legal org name per IRS.'),
    from_year: z
      .number()
      .int()
      .nullable()
      .describe('Applied inclusive lower fiscal-year bound. Null when omitted.'),
    to_year: z
      .number()
      .int()
      .nullable()
      .describe('Applied inclusive upper fiscal-year bound. Null when omitted.'),
    filings: z
      .array(
        z
          .object({
            tax_prd_yr: z
              .number()
              .describe(
                'Fiscal year of this filing (e.g., 2023). NOT the filing date — data lags 1–2 years. Always cite.',
              ),
            tax_prd: z
              .number()
              .describe(
                'YYYYMM month the fiscal year ended (e.g., 202306 = June 2023 fiscal year end).',
              ),
            form_type: z.enum(['990', '990-EZ', '990-PF']).describe('IRS form type filed.'),
            form_type_note: z
              .string()
              .optional()
              .describe(
                'Present only when a missing or unknown form code leaves 990 as a display fallback.',
              ),
            pdf_url: z
              .string()
              .nullable()
              .describe(
                'Source Form 990 PDF link. Null for some IRS processing batches — check filings_pdf_only.',
              ),
            updated: z
              .string()
              .nullable()
              .describe(
                'ISO datetime ProPublica last updated this record. Null when not provided.',
              ),
            total_revenue: z
              .number()
              .nullable()
              .describe('Total revenue in USD. Null when not extracted.'),
            total_expenses: z
              .number()
              .nullable()
              .describe('Total expenses in USD. Null when not extracted.'),
            total_assets: z
              .number()
              .nullable()
              .describe('Total assets (end of year) in USD. Null when not extracted.'),
            total_liabilities: z
              .number()
              .nullable()
              .describe('Total liabilities (end of year) in USD. Null when not extracted.'),
            net_assets: z
              .number()
              .nullable()
              .describe(
                'Net assets/fund balances (end of year) in USD. From totnetassetend (990), totnetassetsend (990-EZ), or tfundnworth (990-PF). Null when not extracted.',
              ),
            contributions_and_grants: z
              .number()
              .nullable()
              .describe(
                'Contributions and grants in USD: totcntrbgfts (990), totcntrbs (990-EZ), or grscontrgifts (990-PF). Null when not extracted.',
              ),
            program_service_revenue: z
              .number()
              .nullable()
              .describe(
                'Program service revenue in USD: totprgmrevnue (990) or prgmservrev (990-EZ). Not applicable for 990-PF.',
              ),
            investment_income: z
              .number()
              .nullable()
              .describe(
                'Investment income in USD: invstmntinc (990), othrinvstinc (990-EZ), or intrstrvnue plus dividndsamt (990-PF Part I column (a), lines 3–4: savings interest plus dividends and securities interest; excludes capital gains, rents, and net investment income). PF requires both components; null when not extracted.',
              ),
            tax_exempt_bond_investment_income: z
              .number()
              .nullable()
              .describe(
                'Income from investing tax-exempt bond proceeds in USD, 990 VIII 4 (txexmptbndsproceeds). Null when unextracted or inapplicable to EZ/PF.',
              ),
            royalties: z
              .number()
              .nullable()
              .describe(
                'Royalties in USD, 990 VIII 5 (royaltsinc). Null when unextracted or inapplicable to EZ/PF.',
              ),
            gross_rents: z
              .number()
              .nullable()
              .describe(
                'Gross rents in USD from 990-PF Part I line 5a column (a) (grsrents) or 990 Part VIII line 6a (grsrntsreal plus grsrntsprsnl). Both 990 components are required. Null when unextracted or inapplicable to 990-EZ.',
              ),
            net_rental_income: z
              .number()
              .nullable()
              .describe(
                'Net rental income or loss in USD, 990 VIII 6d (netrntlinc). Not extracted on 990-PF (Part I line 5b; distinct from gross rents); inapplicable to 990-EZ.',
              ),
            net_gain_from_asset_sales: z
              .number()
              .nullable()
              .describe(
                'Net gain or loss on asset sales excluding inventory in USD: 990 VIII 7d (netgnls), EZ I 5c (gnsaleofastothr), or PF I 6a column (a) (totexcapgn/totexcapls). Null when unextracted, incomplete, or conflicting.',
              ),
            gaming_gross: z
              .number()
              .nullable()
              .describe(
                'Gross gaming income in USD, 990 VIII 9a or EZ I 6a (grsincgaming). Null when unextracted or inapplicable to PF.',
              ),
            gaming_direct_expenses: z
              .number()
              .nullable()
              .describe(
                'Gaming-only direct expenses in USD, 990 VIII 9b (lessdirgaming). Null when unextracted or inapplicable to EZ/PF. EZ combines gaming and event expenses.',
              ),
            gaming_net: z
              .number()
              .nullable()
              .describe(
                'Net gaming income or loss in USD, 990 VIII 9c (netincgaming). Null when unextracted or inapplicable to EZ/PF. EZ combines gaming and event net income.',
              ),
            net_inventory_sales: z
              .number()
              .nullable()
              .describe(
                'Inventory sales less cost of goods sold in USD: 990 VIII 10c (netincsales), EZ I 7c (grsprft), or PF I 10c column (a) (grsprofitbus). Null when unextracted.',
              ),
            membership_dues: z
              .number()
              .nullable()
              .describe(
                'Membership dues and assessments in USD, EZ I 3 (duesassesmnts). Null when unextracted or inapplicable to 990/PF.',
              ),
            other_revenue: z
              .number()
              .nullable()
              .describe(
                'Other revenue in USD: 990 VIII 11e (miscrevtot11e), EZ I 8 (othrevnue), or PF I 11 column (a) (otherincamt). Null when unextracted.',
              ),
            other_salaries_and_wages: z
              .number()
              .nullable()
              .describe(
                '990 Part IX line 7A, othrsalwages, USD. Not extracted on 990-PF (Part I line 14); inapplicable to 990-EZ.',
              ),
            payroll_taxes: z
              .number()
              .nullable()
              .describe(
                '990 Part IX line 10A, payrolltx, USD. Null when unextracted or inapplicable to EZ/PF.',
              ),
            professional_fundraising_fees: z
              .number()
              .nullable()
              .describe(
                '990 Part IX line 11eA, profndraising, USD. Null when unextracted or inapplicable to EZ/PF.',
              ),
            fundraising_events_gross: z
              .number()
              .nullable()
              .describe(
                'Event gross income excluding separately reported contributions: 990 VIII 8a grsincfndrsng or EZ I 6b grsrevnuefndrsng, USD. Null when unextracted or inapplicable to PF.',
              ),
            fundraising_events_direct_expenses: z
              .number()
              .nullable()
              .describe(
                '990 VIII 8b lessdirfndrsng, USD. Null when unextracted or inapplicable to EZ/PF; EZ combines gaming and events separately.',
              ),
            fundraising_events_net: z
              .number()
              .nullable()
              .describe(
                '990 VIII 8c netincfndrsng, USD; may be negative. Null when unextracted or inapplicable to EZ/PF.',
              ),
            gaming_and_fundraising_direct_expenses: z
              .number()
              .nullable()
              .describe(
                'EZ I 6c direxpns, USD, combined gaming and fundraising expenses. Null when unextracted or inapplicable to 990/PF.',
              ),
            gaming_and_fundraising_net: z
              .number()
              .nullable()
              .describe(
                'EZ I 6d netincfndrsng, USD, combined gaming and fundraising net. Null when unextracted or inapplicable to 990/PF.',
              ),
            grants_paid: z
              .number()
              .nullable()
              .describe(
                '990-PF contributions, gifts, and grants paid in USD, Part I line 25 column (a), contrpdpbks. Null for other forms or when not extracted.',
              ),
            distributable_amount: z
              .number()
              .nullable()
              .describe(
                '990-PF required distributable amount in USD, X 7 / XI 7 (newer / older forms, distribamt). This requirement alone establishes neither payments nor compliance. Null for other forms or when not extracted.',
              ),
            charitable_disbursements: z
              .number()
              .nullable()
              .describe(
                '990-PF cash-basis disbursements for charitable purposes in USD, I 26(d) (totexpnsexempt). Null for other forms or when not extracted.',
              ),
            minimum_investment_return: z
              .number()
              .nullable()
              .describe(
                '990-PF minimum investment return in USD, IX 6 / X 6 (newer / older forms, cmpmininvstret). Null for other forms or when not extracted.',
              ),
            undistributed_income: z
              .number()
              .nullable()
              .describe(
                '990-PF undistributed income for this year in USD, due by the end of the following year, XII 6f / XIII 6f column (d) (newer / older forms, undistribincyr). Null for other forms or when not extracted.',
              ),
            prior_years_undistributed_income: z
              .boolean()
              .nullable()
              .describe(
                'Whether the 990-PF reports prior years’ undistributed income under section 4942, VI-B 2a / VII-B 2a (newer / older forms, undistrinccd). Y means true, N means false. Null for other forms or a missing or unknown response.',
              ),
            fair_market_value_assets: z
              .number()
              .nullable()
              .describe(
                '990-PF end-of-year fair-market-value assets in USD, header Item I, fairmrktvalamt. Null for other forms or when not extracted.',
              ),
            net_investment_income: z
              .number()
              .nullable()
              .describe(
                '990-PF net investment income in USD, Part I line 27b, netinvstinc. Null for other forms or when not extracted.',
              ),
            program_expense_ratio: z
              .object({
                ratio: z
                  .number()
                  .nullable()
                  .describe(
                    'Program-service expenses divided by total functional expenses, as a decimal 0.0–1.0. Always null against the current data source, which reports no program-service expense total.',
                  ),
                program_expenses: z
                  .number()
                  .nullable()
                  .describe(
                    'Program-service expenses in USD — Form 990 Part IX column (B), line 25.',
                  ),
                total_expenses: z
                  .number()
                  .nullable()
                  .describe(
                    'Total functional expenses in USD — Form 990 Part IX column (A). From totfuncexpns.',
                  ),
                management_compensation: z
                  .number()
                  .nullable()
                  .describe(
                    'Officer/director/trustee compensation (compnsatncurrofcr) in USD. Null when not reported.',
                  ),
                other_salaries: z
                  .number()
                  .nullable()
                  .describe(
                    'Other salaries and wages (othrsalwages) in USD. Null when not reported.',
                  ),
                fundraising_expenses: z
                  .number()
                  .nullable()
                  .describe(
                    'Professional fundraising fees (profndraising) in USD. Null when not reported.',
                  ),
                note: z
                  .string()
                  .describe('Methodology note naming the source of the functional allocation.'),
              })
              .nullable()
              .describe(
                'Always null on historical ProPublica extracts. ProPublica returns no Form 990 Part IX column (B) program-service expense total, and the functional allocation across program, management, and fundraising cannot be reconstructed from the fields it does return. For the newest Form 990 e-file, call nonprofit_get_organization with include_return_detail: true (after verifying its period). For earlier years, read Part IX of that period’s source return PDF.',
              ),
            executive_compensation: z
              .object({
                amount: z
                  .number()
                  .nullable()
                  .describe(
                    'Total executive compensation in USD. Null when absent on supported 990/PF forms; always null on 990-EZ because the source does not extract it.',
                  ),
                field_name: z
                  .enum(['compnsatncurrofcr', 'compofficers'])
                  .nullable()
                  .describe(
                    'Source API field: compnsatncurrofcr on 990, compofficers on 990-PF. Null on 990-EZ, which has no extracted officer-compensation field.',
                  ),
                form_type: z
                  .enum(['990', '990-EZ', '990-PF'])
                  .describe('Form type this compensation field is sourced from.'),
                note: z
                  .string()
                  .describe(
                    'Plain-English description of what this field covers and where to find per-officer detail.',
                  ),
              })
              .describe(
                'Executive compensation summary. 990-EZ is unextracted; see Part IV of its PDF. Supported-form missing amounts remain null.',
              ),
          })
          .describe('Form 990 filing with extracted financial data for one fiscal year.'),
      )
      .describe('Filings with extracted financial data, sorted newest first.'),
    filings_pdf_only: z
      .array(
        z
          .object({
            tax_prd_yr: z.number().describe('Fiscal year of this filing.'),
            tax_prd: z
              .number()
              .nullable()
              .describe('YYYYMM tax period. Null when absent from the PDF-only record.'),
            form_type_str: z
              .string()
              .describe('Form type string as returned by API ("990", "990EZ", "990PF").'),
            pdf_url: z
              .string()
              .nullable()
              .describe('Source Form 990 PDF link. Null for some batches.'),
          })
          .describe(
            'Return with a PDF link but no extracted financial data; may be newer than extracted history.',
          ),
      )
      .describe('PDF-only returns sorted by full tax period, retaining equal-period entries.'),
    total_filings_with_data: z
      .number()
      .describe('Unfiltered count of filings with extracted financial data.'),
    total_filings_pdf_only: z
      .number()
      .describe('Unfiltered count of PDF-only filings (no extracted data).'),
    years_with_data: yearSpan
      .nullable()
      .describe(
        'Unfiltered fiscal-year endpoints for extracted filings. Years may have gaps. Null when no years are known.',
      ),
    years_pdf_only: yearSpan
      .nullable()
      .describe(
        'Unfiltered fiscal-year endpoints for PDF-only filings. Years may have gaps. Null when no years are known.',
      ),
    data_source: z.string().describe('ProPublica + IRS attribution text.'),
    propublica_url: z.string().describe('ProPublica Nonprofit Explorer URL for this org.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'For an empty history, gives BMF context without inferring a cause. For a selected window with no returns, gives available fiscal-year coverage for both collections.',
      ),
  },

  enrichmentTrailer: {
    notice: {
      render: (notice) => (notice === undefined ? '' : `> ${escapeMarkdownInline(notice)}`),
    },
  },

  errors: [
    {
      reason: 'invalid_year_range',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'from_year is greater than to_year',
      recovery: 'Set from_year less than or equal to to_year, or omit either bound.',
    },
    {
      reason: 'timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'A ProPublica API attempt expires before its response body finishes',
      retryable: true,
      recovery: 'Wait a moment and retry the request.',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The complete ProPublica API retry exchange exceeds its deadline',
      retryable: true,
      recovery: 'Wait a moment and retry the request.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      thrownBy: 'service',
      when: 'The EIN does not correspond to a known organization in the Nonprofit Explorer database',
      recovery:
        'Search by name with nonprofit_search_organizations and check the legal name and location before using the returned EIN.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'ProPublica API returns a non-JSON body or network error',
      retryable: true,
      recovery: 'Wait a moment and retry.',
    },
  ],

  async handler(input, ctx) {
    if (input.from_year != null && input.to_year != null && input.from_year > input.to_year)
      throw ctx.fail('invalid_year_range');
    const ein = normalizeEin(input.ein);
    ctx.log.info('Fetching nonprofit filings', { ein });

    const svc = getNonprofitExplorerService();

    const raw = await svc.getOrganization(ein, ctx);

    // Service validates organization presence and throws notFound before returning — safe to assert.
    // biome-ignore lint/style/noNonNullAssertion: guaranteed by service not-found checks
    const org = raw.organization!;
    const filingsWithData = raw.filings_with_data ?? [];
    const filingsWithoutData = raw.filings_without_data ?? [];
    const yearsWithData = filingYearSpan(filingsWithData);
    const yearsPdfOnly = filingYearSpan(filingsWithoutData);

    const inWindow = (f: { tax_prd_yr?: number }) =>
      (input.from_year == null || (f.tax_prd_yr != null && f.tax_prd_yr >= input.from_year)) &&
      (input.to_year == null || (f.tax_prd_yr != null && f.tax_prd_yr <= input.to_year));
    const sortedFilings = filingsWithData.filter(inWindow).sort(compareTaxPeriods);

    const mappedFilings = sortedFilings.map(mapFiling);

    const mappedPdfOnly = filingsWithoutData
      .filter(inWindow)
      .sort(compareTaxPeriods)
      .map((f) => ({
        tax_prd_yr: f.tax_prd_yr ?? 0,
        tax_prd: f.tax_prd ?? null,
        form_type_str: f.formtype_str ?? '',
        pdf_url: f.pdf_url ?? null,
      }));

    const einNum = org.ein ?? ein;

    if (filingsWithData.length === 0 && filingsWithoutData.length === 0) {
      ctx.enrich.notice(emptyHistoryNotice(org, ein));
    } else if (mappedFilings.length === 0 && mappedPdfOnly.length === 0) {
      ctx.enrich.notice(
        `No filings in the selected fiscal-year window. Extracted fiscal-year span: ${renderYearSpan(yearsWithData, filingsWithData.length)}. PDF-only fiscal-year span: ${renderYearSpan(yearsPdfOnly, filingsWithoutData.length)}.`,
      );
    }

    return {
      ein: einNum,
      strein: org.strein ?? formatEin(einNum),
      name: org.name ?? '',
      from_year: input.from_year ?? null,
      to_year: input.to_year ?? null,
      filings: mappedFilings,
      filings_pdf_only: mappedPdfOnly,
      total_filings_with_data: filingsWithData.length,
      total_filings_pdf_only: filingsWithoutData.length,
      years_with_data: yearsWithData,
      years_pdf_only: yearsPdfOnly,
      data_source: raw.data_source ?? 'ProPublica Nonprofit Explorer, IRS Form 990 data.',
      propublica_url: `https://projects.propublica.org/nonprofits/organizations/${einNum}`,
    };
  },

  format: (result) => {
    const lines: string[] = [];

    lines.push(`# ${escapeMarkdownInline(result.name)} — Form 990 Filings`);
    lines.push(`**EIN:** ${escapeMarkdownInline(result.strein)} (${result.ein})`);
    lines.push(
      `**Unfiltered filings with data:** ${result.total_filings_with_data} | ` +
        `**Unfiltered PDF-only filings:** ${result.total_filings_pdf_only}`,
    );
    lines.push(
      `**Extracted fiscal-year span:** ${renderYearSpan(result.years_with_data, result.total_filings_with_data)} | **PDF-only fiscal-year span:** ${renderYearSpan(result.years_pdf_only, result.total_filings_pdf_only)}`,
    );
    lines.push(`**Profile:** ${markdownLink(result.propublica_url, result.propublica_url)}`);
    lines.push(
      `**Fiscal-year bounds (inclusive):** from_year=${result.from_year ?? 'null (unbounded)'}; to_year=${result.to_year ?? 'null (unbounded)'}`,
    );
    lines.push('');
    lines.push(
      '> ⚠️ Data lags 1–2 years. FY shown is the fiscal year, not the current year. Always cite the year.',
    );
    lines.push(
      'For the newest ProPublica HTML viewer, call nonprofit_get_organization and verify its reporting period before using it. Use each return’s PDF for its own period.',
    );

    if (result.filings.length === 0) {
      lines.push('');
      if (result.total_filings_with_data === 0) {
        lines.push('*No Form 990 with extracted financial data on record for this organization.*');
      } else if (result.filings_pdf_only.length > 0) {
        lines.push('*No extracted filings in the selected fiscal-year window.*');
      }
    }

    for (const f of result.filings) {
      lines.push('');
      lines.push(`## FY ${f.tax_prd_yr} — ${f.form_type} (period: ${f.tax_prd})`);

      lines.push(
        `**Source 990 PDF:** ${f.pdf_url ? markdownLink(f.pdf_url, f.pdf_url) : 'Not yet available for this period'}`,
      );
      lines.push(`**Last updated:** ${escapeMarkdownInline(f.updated ?? 'Not provided')}`);
      if (f.form_type_note) lines.push(f.form_type_note);

      lines.push('');
      lines.push('### Financials');
      lines.push(`**Revenue:** ${money(f.total_revenue)}`);
      lines.push(`**Expenses:** ${money(f.total_expenses)}`);
      lines.push(`**Assets (EoY):** ${money(f.total_assets)}`);
      lines.push(`**Liabilities (EoY):** ${money(f.total_liabilities)}`);
      lines.push(`**Net Assets (EoY):** ${money(f.net_assets)}`);

      const inapplicable = f.form_type_note ? 'Unknown form type' : notApplicableFor(f.form_type);
      const knownForm = f.form_type_note ? inapplicable : NOT_EXTRACTED;
      const only990 = f.form_type === '990' && !f.form_type_note ? NOT_EXTRACTED : inapplicable;
      const onlyEz = f.form_type === '990-EZ' ? NOT_EXTRACTED : inapplicable;
      const nonPf = f.form_type === '990-PF' || f.form_type_note ? inapplicable : NOT_EXTRACTED;
      const nonEz = f.form_type === '990-EZ' || f.form_type_note ? inapplicable : NOT_EXTRACTED;
      lines.push('');
      lines.push('### Revenue Breakdown');
      lines.push(`**Contributions & Grants:** ${money(f.contributions_and_grants)}`);
      lines.push(`**Program Service Revenue:** ${money(f.program_service_revenue, nonPf)}`);
      lines.push(`**Investment Income:** ${money(f.investment_income)}`);
      lines.push(
        `**Tax-Exempt Bond Investment Income:** ${money(f.tax_exempt_bond_investment_income, only990)}`,
      );
      lines.push(`**Royalties:** ${money(f.royalties, only990)}`);
      lines.push(`**Gross Rents:** ${money(f.gross_rents, nonEz)}`);
      lines.push(`**Net Rental Income:** ${money(f.net_rental_income, nonEz)}`);
      lines.push(`**Net Gain from Asset Sales:** ${money(f.net_gain_from_asset_sales, knownForm)}`);
      lines.push(`**Net Inventory Sales:** ${money(f.net_inventory_sales, knownForm)}`);
      lines.push(`**Membership Dues:** ${money(f.membership_dues, onlyEz)}`);
      lines.push(`**Other Revenue:** ${money(f.other_revenue, knownForm)}`);
      const pfAbsent = f.form_type === '990-PF' ? NOT_EXTRACTED : inapplicable;
      lines.push('');
      lines.push('### 990-PF Foundation Financials');
      if (
        f.form_type !== '990-PF' &&
        f.grants_paid == null &&
        f.distributable_amount == null &&
        f.fair_market_value_assets == null &&
        f.net_investment_income == null &&
        f.charitable_disbursements == null &&
        f.minimum_investment_return == null &&
        f.undistributed_income == null &&
        f.prior_years_undistributed_income == null
      ) {
        lines.push(
          `**Grants Paid; Distributable Amount; Fair-Market-Value Assets; Net Investment Income:** ${pfAbsent}`,
          `**Charitable Disbursements; Minimum Investment Return; Undistributed Income; Prior Years’ Undistributed Income:** ${pfAbsent}`,
        );
      } else {
        lines.push(
          `**Grants Paid (Part I line 25 column (a)):** ${money(f.grants_paid, pfAbsent)}`,
        );
        lines.push(
          `**Charitable Disbursements:** ${money(f.charitable_disbursements, pfAbsent)}`,
          `**Minimum Investment Return:** ${money(f.minimum_investment_return, pfAbsent)}`,
          `**Distributable Amount (required):** ${money(f.distributable_amount, pfAbsent)}`,
          `**Undistributed Income:** ${money(f.undistributed_income, pfAbsent)}`,
          `**Prior Years’ Undistributed Income:** ${f.prior_years_undistributed_income == null ? 'Unknown' : f.prior_years_undistributed_income ? 'Yes' : 'No'}`,
        );
        lines.push(
          `**Fair-Market-Value Assets (EoY, Item I):** ${money(f.fair_market_value_assets, pfAbsent)}`,
        );
        lines.push(
          `**Net Investment Income (Part I line 27b):** ${money(f.net_investment_income, pfAbsent)}`,
        );
      }

      lines.push('');
      lines.push('### Salaries and Fundraising');
      lines.push(`**Other Salaries & Wages:** ${money(f.other_salaries_and_wages, nonEz)}`);
      lines.push(`**Payroll Taxes:** ${money(f.payroll_taxes, only990)}`);
      lines.push(
        `**Professional Fundraising Fees:** ${money(f.professional_fundraising_fees, only990)}`,
      );
      lines.push(`**Fundraising Events Gross:** ${money(f.fundraising_events_gross, nonPf)}`);
      lines.push(
        `**Fundraising Events Direct Expenses:** ${money(f.fundraising_events_direct_expenses, only990)}`,
      );
      lines.push(`**Fundraising Events Net:** ${money(f.fundraising_events_net, only990)}`);
      lines.push(`**Gaming Gross:** ${money(f.gaming_gross, nonPf)}`);
      lines.push(`**Gaming Direct Expenses:** ${money(f.gaming_direct_expenses, only990)}`);
      lines.push(`**Gaming Net:** ${money(f.gaming_net, only990)}`);
      lines.push(
        `**Gaming and Fundraising Direct Expenses:** ${money(f.gaming_and_fundraising_direct_expenses, onlyEz)}`,
      );
      lines.push(`**Gaming and Fundraising Net:** ${money(f.gaming_and_fundraising_net, onlyEz)}`);

      const r = f.program_expense_ratio;
      lines.push('');
      lines.push('### Program Expense Ratio');
      if (r == null) {
        lines.push(
          f.form_type_note
            ? `${NOT_DERIVABLE} — verify the form and allocation on the source return.`
            : `${NOT_DERIVABLE} — see notes for this form below.`,
        );
      } else {
        lines.push(`**Ratio:** ${r.ratio != null ? PCT(r.ratio) : NOT_DERIVABLE}`);
        lines.push(`**Program Expenses:** ${money(r.program_expenses, NOT_REPORTED)}`);
        lines.push(`**Total Expenses (denominator):** ${money(r.total_expenses, NOT_REPORTED)}`);
        lines.push(`**Officer/Director Comp:** ${money(r.management_compensation, NOT_REPORTED)}`);
        lines.push(`**Other Salaries & Wages:** ${money(r.other_salaries, NOT_REPORTED)}`);
        lines.push(`**Professional Fundraising:** ${money(r.fundraising_expenses, NOT_REPORTED)}`);
        lines.push(`*${escapeMarkdownInline(r.note)}*`);
      }

      const ec = f.executive_compensation;
      lines.push('');
      lines.push(`### Executive Compensation (${ec.form_type})`);
      const absent = f.form_type_note
        ? inapplicable
        : ec.field_name == null
          ? NOT_EXTRACTED
          : NOT_REPORTED;
      lines.push(
        `**Total (${ec.field_name ?? 'source field: null'}):** ${money(ec.amount, absent)}`,
      );
      if (f.form_type_note) lines.push(`*${escapeMarkdownInline(ec.note)}*`);
    }

    const known = result.filings.filter((f) => !f.form_type_note);
    for (const form of new Set(known.map((f) => f.form_type))) {
      lines.push('');
      const scope =
        form === '990' && known.length < result.filings.length
          ? ' (excluding fallback labels)'
          : '';
      lines.push(`## Notes applying to every ${form} extracted filing above${scope}`);
      lines.push(
        form === '990'
          ? 'Program Expense Ratio: Not derivable from this data source — ProPublica returns no Form 990 Part IX program-service expense total. For the newest Form 990 e-file, call nonprofit_get_organization with include_return_detail: true (verify its reporting period); for earlier years, read Part IX of the source return for that period to find the program, management, and fundraising split.'
          : `Program Expense Ratio: Not derivable from this data source — ${form} does not contain the Form 990 Part IX functional allocation across program, management, and fundraising.`,
      );
      if (form === '990-PF') {
        lines.push(
          '990-PF investment income is Part I column (a), lines 3–4: savings interest plus dividends and securities interest; excludes capital gains, rents, and net investment income. Both components must be extracted. The distributable amount is a payout requirement, not actual payments or a compliance measure.',
          'Part I column (a) also reports gross rents (5a), net gain or loss on asset sales (6a), net inventory sales (10c), and other revenue (11). Net rental income (5b) and other employee salaries and wages (14) exist on Form 990-PF but are not extracted. Null applicable figures mean not extracted.',
          'Grants paid are per books. Charitable disbursements use the cash basis (I 26(d)). Neither figure alone establishes qualifying distributions.',
          'On newer / older forms, minimum investment return appears at IX 6 / X 6 and the distributable amount at X 7 / XI 7. This year’s undistributed income (XII 6f / XIII 6f, column (d)) is due by the end of the following year. The section 4942 question (VI-B 2a / VII-B 2a) covers prior years.',
        );
      } else {
        lines.push(
          form === '990'
            ? 'Part VIII reports income from investing tax-exempt bond proceeds (4), royalties (5), gross rents (6a, requires both real and personal property amounts), net rental income (6d), net gain or loss on asset sales (7d), gaming gross, direct expenses and net (VIII 9a/9b/9c), net inventory sales (10c) and other revenue (11e).'
            : 'Part I reports membership dues and assessments (3), net gain or loss on asset sales (5c), gross gaming income (I 6a), net inventory sales (7c) and other revenue (8).',
        );
        lines.push(
          form === '990'
            ? 'Other Salaries & Wages: Part IX 7A; Payroll Taxes: Part IX 10A; Professional Fundraising Fees: Part IX 11eA. Fundraising Events Gross/Direct Expenses/Net: Part VIII 8a/8b/8c. Null applicable figures mean not extracted.'
            : 'Fundraising Events Gross: Part I 6b. Gaming and Fundraising Direct Expenses/Net: Part I 6c/6d combine gaming and events; no event-only split is extracted. Null applicable figures mean not extracted.',
        );
        lines.push('Fundraising Events Gross excludes contributions reported separately.');
      }
      for (const note of new Set(
        known.filter((f) => f.form_type === form).map((f) => f.executive_compensation.note),
      ))
        lines.push(`*${escapeMarkdownInline(note)}*`);
    }

    if (result.filings_pdf_only.length > 0) {
      lines.push('');
      lines.push('## PDF-only Returns (no extracted data)');
      for (const f of result.filings_pdf_only) {
        const pdfLine = f.pdf_url ? markdownLink('PDF', f.pdf_url) : 'PDF not available';
        // form_type_str is '' when the upstream record omits formtype_str; omit the
        // separator rather than rendering a dangling space before the colon.
        const formLabel = f.form_type_str ? ` ${escapeMarkdownInline(f.form_type_str)}` : '';
        lines.push(
          `- FY ${f.tax_prd_yr}${formLabel}: ${pdfLine} (period: ${f.tax_prd ?? 'Not provided'})`,
        );
      }
    }

    lines.push('');
    lines.push(`*${escapeMarkdownInline(result.data_source)}*`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

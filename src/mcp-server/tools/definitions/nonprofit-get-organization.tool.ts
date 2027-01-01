/**
 * @fileoverview Full org profile by EIN: legal identity, IRS classification, and financial snapshot.
 * @module mcp-server/tools/definitions/nonprofit-get-organization.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { einInput } from '@/mcp-server/tools/ein-input.js';
import { getIrsEfileService } from '@/services/irs-efile/irs-efile-service.js';
import { COMPENSATION_ROLES } from '@/services/irs-efile/types.js';
import {
  bmfDepartureNotice,
  parseBmfDataSource,
} from '@/services/nonprofit-explorer/bmf-currency.js';
import {
  compareTaxPeriods,
  formTypeLabel,
  returnFormLabel,
} from '@/services/nonprofit-explorer/filing-history.js';
import {
  emptyHistoryNotice,
  filingRequirements,
} from '@/services/nonprofit-explorer/filing-requirements.js';
import {
  formatEin,
  getNonprofitExplorerService,
  normalizeEin,
} from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

const USD = (n: number) => `$${n.toLocaleString()}`;

/** A value the IRS Business Master File does not carry for this organization. */
const NOT_ON_RECORD = 'Not on record';
/** A figure ProPublica did not extract from the filing. */
const NOT_EXTRACTED = 'Not extracted';
/** A figure the organization did not report on the e-file XML return. */
const NOT_REPORTED = 'Not reported';
/** No IRS classification code on record for this organization. */
const NOT_CLASSIFIED = 'Not classified';

/** Render a nullable USD amount, naming why it is absent rather than omitting the line. */
const money = (n: number | null, absent: string = NOT_EXTRACTED) => (n == null ? absent : USD(n));

/**
 * IRS Exempt Organizations Business Master File code tables, per the published EO BMF
 * layout (https://www.irs.gov/pub/foia/ig/tege/eo-info.pdf). The upstream record carries
 * opaque integers; decoding them here means the caller does not have to hold the tables.
 */
const DEDUCTIBILITY_LABELS: Readonly<Record<number, string>> = {
  1: 'contributions are deductible',
  2: 'contributions are not deductible',
  4: 'contributions are deductible by treaty (foreign organizations)',
};

const EXEMPT_STATUS_LABELS: Readonly<Record<number, string>> = {
  1: 'Unconditional Exemption',
  2: 'Conditional Exemption',
  12: 'Trust described in section 4947(a)(2)',
  25: 'Organization terminating its private foundation status under section 507(b)(1)(B)',
};

const FOUNDATION_LABELS: Readonly<Record<number, string>> = {
  0: 'All organizations except 501(c)(3)',
  2: 'Private operating foundation exempt from investment-income excise tax',
  3: 'Private operating foundation (other)',
  4: 'Private non-operating foundation',
  9: 'Suspense',
  10: 'Church 170(b)(1)(A)(i)',
  11: 'School 170(b)(1)(A)(ii)',
  12: 'Hospital or medical research organization 170(b)(1)(A)(iii)',
  13: 'Organization operated for the benefit of a college or university 170(b)(1)(A)(iv)',
  14: 'Governmental unit 170(b)(1)(A)(v)',
  15: 'Publicly supported organization 170(b)(1)(A)(vi)',
  16: 'Publicly supported organization 509(a)(2)',
  17: 'Supporting organization 509(a)(3)',
  18: 'Organization operated to test for public safety 509(a)(4)',
  21: '509(a)(3) Type I supporting organization',
  22: '509(a)(3) Type II supporting organization',
  23: '509(a)(3) Type III supporting organization, functionally integrated',
  24: '509(a)(3) Type III supporting organization, not functionally integrated',
  25: 'Agriculture research organization 170(b)(1)(A)(ix)',
};

/**
 * Render an IRS code as `<code> — <label>`. The raw code is kept in the value so the
 * figure stays traceable to the upstream record, and a code outside the published table
 * is surfaced rather than dropped — the tables gain entries over time.
 */
function decodeIrsCode(
  code: number | null | undefined,
  labels: Readonly<Record<number, string>>,
): string | null {
  if (code == null) return null;
  return `${code} — ${labels[code] ?? 'unrecognized code'}`;
}

export const nonprofitGetOrganization = tool('nonprofit_get_organization', {
  title: 'Get Nonprofit Organization',
  description:
    'Retrieve the full profile for a tax-exempt organization by EIN: legal identity, IRS classification, Business Master File currency and filing requirements, latest extracted financial snapshot, newest recorded return, and newest rendered e-file link. Set include_return_detail to true to read the newest IRS Form 990-series e-file XML for Form 990 functional expenses, program_expense_ratio, and compensation including highest-paid employees, reported roles and related-organization hours. The recorded return and rendered e-file come from separate sources, which may cover different periods. Use nonprofit_search_organizations first to resolve a name to an EIN. Data from ProPublica Nonprofit Explorer and IRS Form 990 filings.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  input: z.object({
    ein: einInput,
    include_return_detail: z
      .boolean()
      .default(false)
      .describe(
        'When true, reads the newest IRS Form 990-series e-file XML for latest_object_id and populates newest_efile with Form 990 functional expenses, program_expense_ratio, and compensation entries from Form 990, 990-EZ, and 990-PF, including the separate highest-paid employee tables on EZ and PF. When false (default), makes no IRS XML requests and omits newest_efile.',
      ),
  }),

  output: z.object({
    ein: z.number().describe('Employer Identification Number as integer.'),
    strein: z.string().describe('EIN in "XX-XXXXXXX" format.'),
    name: z.string().describe('Legal org name per IRS.'),
    sort_name: z
      .string()
      .nullable()
      .describe(
        'IRS Business Master File secondary name line (SORT_NAME) — an internal sort key such as a division or service-center label, not an alternate organization name. Null for most orgs.',
      ),
    address: z.string().nullable().describe('Street address. Null when not on record.'),
    city: z.string().nullable().describe('City. Null when not on record.'),
    state: z
      .string()
      .nullable()
      .describe('Two-letter state abbreviation. Null when not on record.'),
    zipcode: z.string().nullable().describe('ZIP code. Null when not on record.'),
    ntee_code: z
      .string()
      .nullable()
      .describe('Full NTEE code (e.g., "E210" = hospital). Null when unclassified.'),
    subsection_code: z
      .number()
      .nullable()
      .describe(
        '501(c) subsection number (e.g., 3 = charitable organization, covering both public charities and private foundations — see foundation_type to tell them apart). Null when not classified.',
      ),
    ruling_date: z
      .string()
      .nullable()
      .describe(
        'Month when the IRS recognized the exemption, returned as YYYY-MM-01 (e.g., "1946-07-01"). The day is a placeholder. Null when not on record.',
      ),
    asset_amount: z
      .number()
      .nullable()
      .describe(
        'IRS BMF end-of-year book assets in USD for bmf_tax_period when known. Null when not on record.',
      ),
    income_amount: z
      .number()
      .nullable()
      .describe(
        'IRS BMF computed gross receipts (INCOME_AMT) in USD for bmf_tax_period when known. The IRS adds specified costs back to reported revenue, using form-specific calculations for 990, 990-EZ, and 990-PF. Null when not on record.',
      ),
    revenue_amount: z
      .number()
      .nullable()
      .describe(
        'IRS BMF total revenue from Form 990 or 990-EZ in USD for bmf_tax_period when known. Null when not on record.',
      ),
    deductible: z
      .string()
      .nullable()
      .describe(
        'Whether contributions to this org are tax-deductible, as "<IRS code> — <meaning>". Three states, not two: code 1 deductible, code 2 not deductible, code 4 deductible by treaty (foreign orgs). When in_current_bmf is false, this is a last known BMF value predating bmf_date rather than current status. Null when the IRS Business Master File records no deductibility code.',
      ),
    exempt_status: z
      .string()
      .nullable()
      .describe(
        'IRS exemption status as "<IRS code> — <meaning>"; code 1 is an unconditional exemption. This records what the IRS granted, not whether the exemption is still in force — check in_current_bmf as well, because the Business Master File is a lagging snapshot, pre_* records carry last known values after BMF departure, and automatic revocations are published separately. Null when the Business Master File records no status code.',
      ),
    foundation_type: z
      .string()
      .nullable()
      .describe(
        'IRS foundation classification as "<IRS code> — <meaning>", separating public charities (codes 10–25) from private foundations (codes 2–4). Codes 0 (all organizations except 501(c)(3)) and 9 (suspense) fall outside both groups. Null when the IRS Business Master File records no foundation code.',
      ),
    bmf_tax_period: z
      .string()
      .nullable()
      .describe(
        'Tax year ending month for the latest return recorded in the IRS Business Master File, returned as YYYY-MM-01 (e.g., "2025-06-01" means the year ending June 2025). The day is a placeholder. Null when not on record.',
      ),
    bmf_data_source: z
      .string()
      .nullable()
      .describe(
        'ProPublica IRS Business Master File provenance marker (e.g., "current_2026_12_18", "pre_2025_08_14", or "xml_backfill"). Distinct from top-level data_source attribution. Null when omitted or blank.',
      ),
    bmf_date: z
      .string()
      .nullable()
      .describe(
        'ISO date (YYYY-MM-DD) parsed from a valid current_YYYY_MM_DD or pre_YYYY_MM_DD bmf_data_source marker. For pre_* records this is a BMF cutoff date predating departure, not a revocation date. Null for missing, malformed, or non-BMF values such as "xml_backfill".',
      ),
    in_current_bmf: z
      .boolean()
      .nullable()
      .describe(
        'True when bmf_data_source is a valid current_YYYY_MM_DD marker, false when it is a valid pre_YYYY_MM_DD marker (the organization left the current IRS Business Master File before bmf_date and its BMF codes are last known values), and null when missing, malformed, or non-BMF such as "xml_backfill".',
      ),
    filing_requirement: z
      .string()
      .nullable()
      .describe(
        'IRS BMF filing requirement as <raw code> — <meaning>. Null when not on record; unknown codes retained.',
      ),
    pf_filing_requirement: z
      .string()
      .nullable()
      .describe(
        'IRS BMF private-foundation filing requirement as <raw code> — <meaning>. Null when not on record.',
      ),
    affiliation: z
      .string()
      .nullable()
      .describe(
        'IRS BMF affiliation as <raw code> — <meaning>. Group affiliation alone does not prove inclusion in a group return. Null when not on record.',
      ),
    group_exemption_number: z
      .number()
      .nullable()
      .describe(
        'IRS BMF group exemption number. Zero means none assigned; null means not on record. Does not prove inclusion in a group return.',
      ),
    latest_object_id: z
      .string()
      .nullable()
      .describe(
        'IRS e-file object ID of the newest rendered return reported by ProPublica for this organization. The API does not establish its period or associate it with either filing history or the BMF tax period. Null when unavailable.',
      ),
    latest_full_text_url: z
      .string()
      .nullable()
      .describe(
        'ProPublica HTML viewer for latest_object_id. The viewer identifies the period and links to rendered form and schedule sections. Verify its period before using it for a historical question. Null when unavailable.',
      ),
    latest_return: z
      .object({
        tax_prd_yr: z
          .number()
          .nullable()
          .describe('Fiscal year of the newest recorded return. Null when absent.'),
        tax_prd: z
          .number()
          .nullable()
          .describe('Full YYYYMM tax period of the newest recorded return. Null when absent.'),
        form_type: z
          .string()
          .nullable()
          .describe(
            'Normalized known IRS form label, or unchanged unknown label. Null when absent.',
          ),
        pdf_url: z.string().nullable().describe('Source return PDF link. Null when absent.'),
      })
      .nullable()
      .describe(
        'Newest return across extracted and PDF-only histories, ordered by full tax period. Null when no history exists; equal-period entries imply no amendment precedence.',
      ),
    latest_filing: z
      .object({
        tax_prd_yr: z
          .number()
          .describe(
            'Fiscal year of this filing (e.g., 2023). NOT the current year — data lags 1–2 years.',
          ),
        form_type: z.enum(['990', '990-EZ', '990-PF']).describe('IRS form type filed.'),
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
        pdf_url: z
          .string()
          .nullable()
          .describe(
            'Source Form 990 PDF link. Null for some IRS processing batches — check filings via nonprofit_get_filings.',
          ),
      })
      .nullable()
      .describe(
        'Latest extracted financial snapshot, which can predate PDF-only returns. Null if no filings_with_data are available.',
      ),
    newest_efile: z
      .object({
        object_id: z
          .string()
          .describe('18-digit IRS e-file object ID that was fetched and parsed.'),
        tax_period_end: z
          .string()
          .nullable()
          .describe(
            'Tax period ending date from the e-file ReturnHeader (YYYY-MM-DD). Null when absent from the XML.',
          ),
        form_type: z
          .string()
          .nullable()
          .describe(
            'Normalized IRS form type from the e-file ReturnHeader ("990", "990-EZ", "990-PF"), or an unrecognized ReturnTypeCd verbatim. Null when absent.',
          ),
        functional_expenses: z
          .object({
            total: z
              .number()
              .nullable()
              .describe(
                'Total functional expenses in USD (Form 990 Part IX column A). Null when absent.',
              ),
            program_services: z
              .number()
              .nullable()
              .describe(
                'Program services expenses in USD (Form 990 Part IX column B). Null when absent.',
              ),
            management_and_general: z
              .number()
              .nullable()
              .describe(
                'Management and general expenses in USD (Form 990 Part IX column C). Null when absent.',
              ),
            fundraising: z
              .number()
              .nullable()
              .describe(
                'Fundraising expenses in USD (Form 990 Part IX column D). Null when absent.',
              ),
          })
          .nullable()
          .describe(
            'Form 990 Part IX functional expense breakdown in USD. Null on Form 990-EZ and Form 990-PF (inapplicable) or when absent from Form 990 XML.',
          ),
        program_expense_ratio: z
          .number()
          .nullable()
          .describe(
            'Decimal ratio (0 to 1, rounded to 3 decimal places) of program_services divided by total functional expenses. Null when total is absent or non-positive, program_services is absent, or the form is not Form 990.',
          ),
        people: z
          .array(
            z
              .object({
                name: z
                  .string()
                  .describe(
                    'Reported name, including both business name lines for an institutional trustee.',
                  ),
                title: z
                  .string()
                  .nullable()
                  .describe('Reported position or title from the e-file XML. Null when absent.'),
                roles: z
                  .array(z.enum(COMPENSATION_ROLES).describe('Position reported on the filing.'))
                  .nullable()
                  .describe(
                    'Positions checked in Form 990 Part VII A, or Highest compensated employee for a row from the separate 990-EZ or 990-PF employee table. Null when no role is established. Titles do not determine roles.',
                  ),
                hours_per_week: z
                  .number()
                  .nullable()
                  .describe('Average hours per week devoted to the position. Null when absent.'),
                hours_per_week_related: z
                  .number()
                  .nullable()
                  .describe(
                    'Average weekly hours at related organizations in Form 990 Part VII A. Null if absent or on 990-EZ and 990-PF.',
                  ),
                pay_from_organization: z
                  .number()
                  .nullable()
                  .describe(
                    'Reportable compensation from the organization in USD (Form 990 Part VII or Form 990-EZ/990-PF CompensationAmt). Null when absent.',
                  ),
                pay_from_related: z
                  .number()
                  .nullable()
                  .describe(
                    'Reportable compensation from related organizations in USD (Form 990 Part VII). Always null on Form 990-EZ and Form 990-PF (inapplicable) or when absent.',
                  ),
                other_compensation: z
                  .number()
                  .nullable()
                  .describe(
                    'Estimated other compensation in USD (Form 990 OtherCompensationAmt, or sum of reported employee benefits and expense allowances on Form 990-EZ and Form 990-PF). Null when absent.',
                  ),
              })
              .describe('Compensation row from the e-file XML.'),
          )
          .describe(
            'Reported compensation for officers, directors, trustees, key employees, highest-paid employees and former personnel. Excludes contractor tables and addresses.',
          ),
      })
      .nullable()
      .optional()
      .describe(
        'Detail parsed from the newest IRS Form 990-series e-file XML when include_return_detail is true. Omitted when include_return_detail is false or omitted; null when requested but latest_object_id is absent, not found in IRS archives, or unreadable.',
      ),
    filing_count: z.number().describe('Total filings with extracted data on record.'),
    filing_count_pdf_only: z
      .number()
      .describe(
        'Total PDF-only filings without extracted financial data. Use nonprofit_get_filings for their PDF links.',
      ),
    data_source: z.string().describe('ProPublica + IRS attribution text.'),
    propublica_url: z.string().describe('ProPublica Nonprofit Explorer URL for this org.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when one or more profile caveats apply, composed into a single string: (1) BMF departure warning when in_current_bmf is false (codes are last known values predating bmf_date, not proof of revocation), (2) empty-history BMF context when both filing histories are empty, and (3) IRS e-file unavailability notice when include_return_detail is true and newest_efile is null.',
      ),
  },
  enrichmentTrailer: {
    notice: {
      render: (notice) => (notice === undefined ? '' : `> ${escapeMarkdownInline(notice)}`),
    },
  },

  errors: [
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
      when: 'ProPublica API returns a non-JSON body (HTML 500) or network error',
      retryable: true,
      recovery: 'Wait a moment and retry.',
    },
  ],

  async handler(input, ctx) {
    const ein = normalizeEin(input.ein);
    ctx.log.info('Fetching nonprofit organization', { ein });

    const svc = getNonprofitExplorerService();

    const raw = await svc.getOrganization(ein, ctx);

    // Service validates organization presence and throws notFound before returning — safe to assert.
    // biome-ignore lint/style/noNonNullAssertion: guaranteed by service not-found checks
    const org = raw.organization!;
    const filings = raw.filings_with_data ?? [];

    const pdfOnly = raw.filings_without_data ?? [];
    const latest = filings.toSorted(compareTaxPeriods)[0] ?? null;
    const newestReturn = [...filings, ...pdfOnly].sort(compareTaxPeriods)[0];

    const latestFiling = latest
      ? {
          tax_prd_yr: latest.tax_prd_yr ?? 0,
          form_type: formTypeLabel(latest.formtype) ?? '990',
          total_revenue: latest.totrevenue ?? null,
          total_expenses: latest.totfuncexpns ?? null,
          total_assets: latest.totassetsend ?? null,
          total_liabilities: latest.totliabend ?? null,
          net_assets:
            (latest.formtype === 2
              ? latest.tfundnworth
              : latest.formtype === 1
                ? latest.totnetassetsend
                : latest.totnetassetend) ?? null,
          pdf_url: latest.pdf_url ?? null,
        }
      : null;

    const einNum = org.ein ?? ein;
    const strein = org.strein ?? formatEin(einNum);
    const propublicaUrl = `https://projects.propublica.org/nonprofits/organizations/${einNum}`;
    const objectId = org.latest_object_id;
    const latestObjectId =
      typeof objectId === 'string' && objectId.length > 0 && !/\D/.test(objectId) ? objectId : null;

    const bmf = parseBmfDataSource(org.data_source);
    const baseDataSource = raw.data_source ?? 'ProPublica Nonprofit Explorer, IRS Form 990 data.';
    let dataSource = baseDataSource;

    const notices: string[] = [];
    if (bmf.in_current_bmf === false && bmf.bmf_date !== null) {
      notices.push(bmfDepartureNotice(org.name ?? '', strein, bmf.bmf_date));
    }
    if (filings.length === 0 && pdfOnly.length === 0) {
      notices.push(emptyHistoryNotice(org, ein));
    }

    const includeReturnDetail = input.include_return_detail;
    let newestEfile = null;

    if (includeReturnDetail) {
      if (latestObjectId === null) {
        notices.push(
          'ProPublica reports no latest_object_id for this organization, so newest IRS e-file XML detail could not be fetched.',
        );
      } else {
        try {
          const efileResult = await getIrsEfileService().getEfileReturn(latestObjectId, ctx);
          if (efileResult.status === 'found') {
            const { filing } = efileResult;
            newestEfile = {
              object_id: filing.object_id,
              tax_period_end: filing.tax_period_end,
              form_type: filing.form_type,
              functional_expenses: filing.functional_expenses
                ? { ...filing.functional_expenses }
                : null,
              program_expense_ratio: filing.program_expense_ratio,
              people: filing.people.map((p) => ({ ...p, roles: p.roles ? [...p.roles] : null })),
            };
            dataSource = `${baseDataSource.trimEnd()} Newest e-file detail from IRS Form 990 XML e-file data.`;
          } else if (efileResult.status === 'too_large') {
            notices.push(
              `${efileResult.detail} View the filing on ProPublica at ${propublicaUrl}/${latestObjectId}/full`,
            );
          } else {
            const detail = efileResult.detail.replace(/\.+$/, '');
            notices.push(
              `Newest IRS e-file XML for object ID ${latestObjectId} could not be retrieved (${detail}); returning the ProPublica profile without newest_efile detail.`,
            );
          }
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          ctx.log.warning(
            'IRS e-file XML read failed; returning profile without newest_efile detail',
            {
              ein: einNum,
              objectId: latestObjectId,
              errorCode: err instanceof McpError ? err.code : undefined,
              errorReason:
                err instanceof McpError
                  ? err.data?.reason
                  : err instanceof Error
                    ? err.name
                    : 'unknown',
            },
          );
          notices.push(
            `Newest IRS e-file XML for object ID ${latestObjectId} could not be read; returning the ProPublica profile without newest_efile detail.`,
          );
        }
      }
    }

    if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    return {
      ein: einNum,
      strein,
      name: org.name ?? '',
      sort_name: org.sort_name ?? null,
      address: org.address ?? null,
      city: org.city ?? null,
      state: org.state ?? null,
      zipcode: org.zipcode ?? null,
      ntee_code: org.ntee_code ?? null,
      subsection_code: org.subsection_code ?? null,
      ruling_date: org.ruling_date ?? null,
      asset_amount: org.asset_amount ?? null,
      income_amount: org.income_amount ?? null,
      revenue_amount: org.revenue_amount ?? null,
      deductible: decodeIrsCode(org.deductibility_code, DEDUCTIBILITY_LABELS),
      exempt_status: decodeIrsCode(org.exempt_organization_status_code, EXEMPT_STATUS_LABELS),
      foundation_type: decodeIrsCode(org.foundation_code, FOUNDATION_LABELS),
      bmf_tax_period: org.tax_period ?? null,
      ...bmf,
      ...filingRequirements(org),
      latest_object_id: latestObjectId,
      latest_full_text_url: latestObjectId ? `${propublicaUrl}/${latestObjectId}/full` : null,
      latest_return: newestReturn
        ? {
            tax_prd_yr: newestReturn.tax_prd_yr ?? null,
            tax_prd: newestReturn.tax_prd ?? null,
            form_type: returnFormLabel(newestReturn),
            pdf_url: newestReturn.pdf_url ?? null,
          }
        : null,
      latest_filing: latestFiling,
      ...(includeReturnDetail ? { newest_efile: newestEfile } : {}),
      filing_count: filings.length,
      filing_count_pdf_only: pdfOnly.length,
      data_source: dataSource,
      propublica_url: propublicaUrl,
    };
  },

  format: (result) => {
    const lines: string[] = [];

    /**
     * Every nullable field renders, null included, with a label naming *why* it is null.
     * Dropping one leaves a `content[]`-only client unable to tell a value the IRS never
     * recorded from a field the response never carried, and collapsing the labels would
     * lose the distinction between unrecorded, unclassified, and unextracted.
     */
    lines.push(`# ${escapeMarkdownInline(result.name)}`);
    lines.push('');

    lines.push(`**EIN:** ${escapeMarkdownInline(result.strein)} (${result.ein})`);
    lines.push(
      `**BMF Secondary Name Line:** ${escapeMarkdownInline(result.sort_name ?? NOT_ON_RECORD)}`,
    );
    if (result.in_current_bmf === false) {
      lines.push('');
      lines.push(
        `> ⚠️ ${escapeMarkdownInline(bmfDepartureNotice(result.name, result.strein, result.bmf_date ?? 'the recorded BMF cutoff date'))}`,
      );
      lines.push('');
    }
    lines.push(
      `**Type:** ${result.subsection_code != null ? `501(c)(${result.subsection_code})` : NOT_CLASSIFIED}`,
    );
    lines.push(`**NTEE Code:** ${escapeMarkdownInline(result.ntee_code ?? NOT_CLASSIFIED)}`);
    lines.push(`**IRS Recognition:** ${escapeMarkdownInline(result.ruling_date ?? NOT_ON_RECORD)}`);
    lines.push(
      `**Contributions Deductible:** ${escapeMarkdownInline(result.deductible ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**IRS Exemption Status:** ${escapeMarkdownInline(result.exempt_status ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**Foundation Classification:** ${escapeMarkdownInline(result.foundation_type ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**BMF Tax Period:** ${escapeMarkdownInline(result.bmf_tax_period ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**BMF Data Source:** ${escapeMarkdownInline(result.bmf_data_source ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**BMF Date:** ${escapeMarkdownInline(result.bmf_date ?? (result.bmf_data_source == null ? NOT_ON_RECORD : 'Unknown'))}`,
    );
    lines.push(
      `**In Current BMF:** ${result.in_current_bmf === null ? 'Unknown' : result.in_current_bmf ? 'Yes' : 'No'}`,
    );
    lines.push(
      `**Filing Requirement:** ${escapeMarkdownInline(result.filing_requirement ?? NOT_ON_RECORD)}`,
    );
    lines.push(
      `**PF Filing Requirement:** ${escapeMarkdownInline(result.pf_filing_requirement ?? NOT_ON_RECORD)}`,
    );
    lines.push(`**Affiliation:** ${escapeMarkdownInline(result.affiliation ?? NOT_ON_RECORD)}`);
    lines.push(
      `**Group Exemption Number:** ${result.group_exemption_number === 0 ? '0 (none assigned)' : (result.group_exemption_number ?? NOT_ON_RECORD)}`,
    );
    lines.push('');

    lines.push(`**Address:** ${escapeMarkdownInline(result.address ?? NOT_ON_RECORD)}`);
    lines.push(
      `**City:** ${escapeMarkdownInline(result.city ?? NOT_ON_RECORD)} | **State:** ${escapeMarkdownInline(result.state ?? NOT_ON_RECORD)} | ` +
        `**ZIP:** ${escapeMarkdownInline(result.zipcode ?? NOT_ON_RECORD)}`,
    );

    lines.push(`**Filings with extracted data:** ${result.filing_count}`);
    lines.push(`**PDF-only filings:** ${result.filing_count_pdf_only}`);
    lines.push('');
    lines.push(`**Profile:** ${markdownLink(result.propublica_url, result.propublica_url)}`);
    lines.push(`**Latest E-file Object ID:** ${result.latest_object_id ?? 'Not available'}`);
    lines.push(
      `**Latest Full-text Filing:** ${result.latest_full_text_url ? markdownLink('ProPublica HTML viewer', result.latest_full_text_url) : 'Not available'}`,
    );

    if (result.latest_return) {
      const r = result.latest_return;
      lines.push('');
      lines.push('## Latest Recorded Return');
      lines.push(
        `**Fiscal Year:** ${r.tax_prd_yr ?? 'Not provided'} | **Tax Period:** ${r.tax_prd ?? 'Not provided'} | **Form:** ${escapeMarkdownInline(r.form_type ?? 'Not provided')}`,
      );
      lines.push(
        `**Return PDF:** ${r.pdf_url ? markdownLink(r.pdf_url, r.pdf_url) : 'Not available'}`,
      );
    } else {
      lines.push('**Latest Recorded Return:** No filing history on record');
    }
    if (result.latest_filing) {
      const f = result.latest_filing;
      lines.push('');
      lines.push(`## Latest Extracted Financial Snapshot (${f.form_type}, FY ${f.tax_prd_yr})`);
      lines.push('> ⚠️ Data lags 1–2 years. FY shown is the fiscal year, not the current year.');
      lines.push(`**Revenue:** ${money(f.total_revenue)}`);
      lines.push(`**Expenses:** ${money(f.total_expenses)}`);
      lines.push(`**Assets:** ${money(f.total_assets)}`);
      lines.push(`**Liabilities:** ${money(f.total_liabilities)}`);
      lines.push(`**Net Assets:** ${money(f.net_assets)}`);
      lines.push(
        `**Source 990 PDF:** ${f.pdf_url ? markdownLink(f.pdf_url, f.pdf_url) : 'Not yet available for this period'}`,
      );
    } else if (result.filing_count_pdf_only > 0) {
      lines.push('');
      lines.push(
        '*Only PDF-only filings are available; no extracted financial snapshot. Use nonprofit_get_filings for PDF links.*',
      );
    } else {
      lines.push('');
      lines.push('*No extracted financial snapshot or PDF-only filing on record.*');
    }

    if (result.newest_efile === null) {
      lines.push('');
      lines.push('## Newest E-file Detail');
      lines.push('*Newest IRS e-file XML detail is unavailable for this organization.*');
    } else if (result.newest_efile !== undefined) {
      const efile = result.newest_efile;
      const formAbsentLabel =
        efile.form_type !== null && efile.form_type !== '990'
          ? `Not applicable for ${escapeMarkdownInline(efile.form_type)}`
          : NOT_REPORTED;
      lines.push('');
      lines.push(
        `## Newest E-file Detail (${escapeMarkdownInline(efile.form_type ?? 'Unknown form')}, period ending ${escapeMarkdownInline(efile.tax_period_end ?? NOT_ON_RECORD)})`,
      );
      lines.push(`**Object ID:** ${escapeMarkdownInline(efile.object_id)}`);
      if (efile.functional_expenses !== null) {
        lines.push('');
        lines.push('### Functional Expenses');
        lines.push(
          `**Total Functional Expenses:** ${money(efile.functional_expenses.total, NOT_REPORTED)}`,
        );
        lines.push(
          `**Program Services:** ${money(efile.functional_expenses.program_services, NOT_REPORTED)}`,
        );
        lines.push(
          `**Management and General:** ${money(efile.functional_expenses.management_and_general, NOT_REPORTED)}`,
        );
        lines.push(
          `**Fundraising:** ${money(efile.functional_expenses.fundraising, NOT_REPORTED)}`,
        );
      } else {
        lines.push(`**Functional Expenses:** ${formAbsentLabel}`);
      }
      lines.push(
        `**Program Expense Ratio:** ${efile.program_expense_ratio !== null ? `${(efile.program_expense_ratio * 100).toFixed(1)}% (${efile.program_expense_ratio})` : formAbsentLabel}`,
      );
      lines.push('');
      lines.push(`### Reported Compensation (${efile.people.length})`);
      if (efile.people.length === 0) {
        lines.push('*None reported on this return.*');
      } else {
        const missingRole =
          efile.form_type === '990-EZ' || efile.form_type === '990-PF'
            ? `No role checkboxes on ${efile.form_type}`
            : NOT_REPORTED;
        for (const p of efile.people) {
          const name = escapeMarkdownInline(p.name || NOT_REPORTED);
          const title = escapeMarkdownInline(p.title ?? NOT_REPORTED);
          const hours = p.hours_per_week == null ? NOT_REPORTED : `${p.hours_per_week}`;
          const relatedHours = p.hours_per_week_related ?? formAbsentLabel;
          const roles = p.roles?.join(', ') ?? missingRole;
          const orgPay = money(p.pay_from_organization, NOT_REPORTED);
          const relatedPay = money(p.pay_from_related, formAbsentLabel);
          const otherPay = money(p.other_compensation, NOT_REPORTED);
          lines.push(
            `- **${name}** (${title}) — Roles: ${roles} | Hours/wk: ${hours} | Related hours/wk: ${relatedHours} | Org pay: ${orgPay} | Related pay: ${relatedPay} | Other comp: ${otherPay}`,
          );
        }
      }
    }

    lines.push('');
    const bmfMonth = result.bmf_tax_period?.replace(/-01$/, '');
    lines.push(
      `## IRS Business Master File Summary (${escapeMarkdownInline(bmfMonth ?? 'period not on record')})`,
    );
    lines.push(`**Total Assets (BMF):** ${money(result.asset_amount, NOT_ON_RECORD)}`);
    lines.push(`**Computed Gross Receipts (BMF):** ${money(result.income_amount, NOT_ON_RECORD)}`);
    lines.push(`**Total Revenue (BMF):** ${money(result.revenue_amount, NOT_ON_RECORD)}`);

    lines.push('');
    lines.push(`*${escapeMarkdownInline(result.data_source)}*`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

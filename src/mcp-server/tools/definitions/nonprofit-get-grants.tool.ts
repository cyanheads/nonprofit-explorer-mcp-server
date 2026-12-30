/**
 * @fileoverview Itemized grants from an organization's newest IRS Form 990 or 990-PF e-filed return.
 * @module mcp-server/tools/definitions/nonprofit-get-grants.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { einInput } from '@/mcp-server/tools/ein-input.js';
import { getIrsEfileService } from '@/services/irs-efile/irs-efile-service.js';
import {
  formatEin,
  getNonprofitExplorerService,
  normalizeEin,
} from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

const DEFAULT_GRANTS_LIMIT = 50;
const MAX_GRANTS_LIMIT = 200;
const DEFAULT_DATA_SOURCE = 'ProPublica Nonprofit Explorer, IRS Form 990 data.';
const IRS_EFILE_CREDIT = 'IRS Form 990 XML e-file returns.';

const USD = (n: number) => `$${n.toLocaleString()}`;

/** A field the organization left blank or omitted on the e-file return. */
const NOT_REPORTED = 'Not reported';
/** A location field absent from the e-file record. */
const NOT_ON_RECORD = 'Not on record';
/** Location intentionally omitted on Form 990-PF individual grant rows. */
const NOT_DISCLOSED = 'Not disclosed';
/** A value unavailable because no e-file XML return was read. */
const NOT_AVAILABLE = 'Not available';

/** A field that does not exist on the given IRS form type. */
const notApplicableFor = (formType: string) => `Not applicable for ${formType}`;

/** Render a nullable USD amount, naming why it is absent rather than dropping the line. */
const money = (n: number | null, absent: string) => (n == null ? absent : USD(n));

function buildDataSource(rawDataSource: string | undefined, efileRead: boolean): string {
  const base = rawDataSource ?? DEFAULT_DATA_SOURCE;
  if (!efileRead) return base;
  return `${base}${base.includes('\n') ? '\n' : ' '}${IRS_EFILE_CREDIT}`;
}

export const nonprofitGetGrants = tool('nonprofit_get_grants', {
  title: 'Get Nonprofit Grants',
  description:
    'List itemized grants from an organization’s newest IRS Form 990 (Schedule I Part II domestic organizations) or Form 990-PF (Part XIV grants paid during the year) e-filed XML return by EIN, sorted by total grant amount descending with optional case-insensitive recipient and purpose substring filters and offset pagination. Excludes Form 990 Schedule F foreign recipient tables, Form 990-PF future-approved grants, earlier return years, and reverse donor lookups. Form 990-EZ returns and organizations without a newest e-file succeed with an empty grants list and an explanatory notice. Data from ProPublica Nonprofit Explorer and IRS Form 990 XML e-file returns.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  input: z.object({
    ein: einInput,
    recipient: z
      .string()
      .optional()
      .describe(
        'Optional case-insensitive substring filter on grant recipient name. Blank or whitespace-only values are treated as omitted.',
      ),
    purpose: z
      .string()
      .optional()
      .describe(
        'Optional case-insensitive substring filter on grant purpose text. Blank or whitespace-only values are treated as omitted.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_GRANTS_LIMIT)
      .describe(
        'Maximum grants to return per page. Default 50; values above 200 are clamped to 200 with a notice.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-indexed starting offset within the matched grants list, sorted by total grant amount descending. Default 0.',
      ),
  }),

  output: z.object({
    ein: z.number().describe('Employer Identification Number as integer.'),
    strein: z.string().describe('EIN in "XX-XXXXXXX" format.'),
    name: z.string().describe('Legal org name per IRS.'),
    object_id: z
      .string()
      .nullable()
      .describe(
        '18-digit IRS e-file object ID reported by ProPublica for the newest return. Null when ProPublica reports none.',
      ),
    tax_period_end: z
      .string()
      .nullable()
      .describe(
        'Tax period end date in YYYY-MM-DD format from the IRS e-file ReturnHeader. Null when unavailable.',
      ),
    form_type: z
      .string()
      .nullable()
      .describe(
        'Normalized IRS form type from the e-file ReturnHeader ("990", "990-EZ", "990-PF"), unknown ReturnTypeCd verbatim, or null when unavailable.',
      ),
    total_grants: z
      .number()
      .int()
      .describe(
        'Unfiltered count of itemized grant rows on the newest e-filed return. Zero on Form 990-EZ, returns with no itemized rows, or when no e-file is available.',
      ),
    itemized_amount: z
      .number()
      .nullable()
      .describe(
        'Sum in USD of cash and non-cash amounts across all unfiltered itemized grant rows. Zero for Form 990 or 990-PF with zero rows; null for Form 990-EZ, unknown form types, or missing e-file.',
      ),
    reported_amount: z
      .number()
      .nullable()
      .describe(
        'Aggregate grant total in USD reported on the return: Form 990 Part IX line 1 (domestic organizations) or Form 990-PF Part XIV line 3a (grants paid during the year). Null on Form 990-EZ or when absent.',
      ),
    domestic_individual_grants_reported: z
      .number()
      .nullable()
      .describe(
        'Form 990 Part IX line 2 total grants to domestic individuals in USD (outside Schedule I Part II). Null on Form 990-PF, Form 990-EZ, or when absent.',
      ),
    foreign_grants_reported: z
      .number()
      .nullable()
      .describe(
        'Form 990 Part IX line 3 total foreign grants in USD (Schedule F; outside Schedule I Part II). Null on Form 990-PF, Form 990-EZ, or when absent.',
      ),
    matched: z
      .number()
      .int()
      .describe(
        'Total itemized grants on the return matching the active recipient and purpose filters before pagination.',
      ),
    next_offset: z
      .number()
      .int()
      .nullable()
      .describe(
        'Zero-indexed starting offset for the next page when more matched grants remain, or null on the final or empty page.',
      ),
    grants: z
      .array(
        z
          .object({
            recipient: z.string().describe('Grant recipient organization or individual name.'),
            recipient_ein: z
              .string()
              .nullable()
              .describe(
                'Recipient EIN in "XX-XXXXXXX" format on Form 990 Schedule I when reported. Null for governmental units, omitted EINs, or Form 990-PF.',
              ),
            city: z
              .string()
              .nullable()
              .describe(
                'Recipient city for organization rows. Null when absent or on Form 990-PF individual recipient rows.',
              ),
            state: z
              .string()
              .nullable()
              .describe(
                'Recipient US state abbreviation or foreign province/state for organization rows. Null when absent or on Form 990-PF individual recipient rows.',
              ),
            country: z
              .string()
              .nullable()
              .describe(
                'Recipient country ("US" for US addresses, IRS country code for foreign addresses) for organization rows. Null when absent or on Form 990-PF individual recipient rows.',
              ),
            amount: z
              .number()
              .nullable()
              .describe(
                'Cash grant amount in USD (Form 990 CashGrantAmt or Form 990-PF Amt). Null when absent.',
              ),
            noncash_amount: z
              .number()
              .nullable()
              .describe(
                'Non-cash assistance amount in USD on Form 990 Schedule I (NonCashAssistanceAmt). Null when absent or on Form 990-PF.',
              ),
            purpose: z
              .string()
              .nullable()
              .describe('Grant purpose text from the e-file return. Null when omitted.'),
          })
          .describe('One itemized grant row from the newest IRS e-file return.'),
      )
      .describe(
        'Page of matching itemized grants sorted by total grant amount descending with XML order as tie-breaker.',
      ),
    data_source: z
      .string()
      .describe('ProPublica Nonprofit Explorer and IRS Form 990 XML e-file attribution text.'),
    propublica_url: z.string().describe('ProPublica Nonprofit Explorer URL for this organization.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Composed caveat covering limit clamping, Form 990-EZ or missing e-file returns, itemized-versus-reported amount differences, Form 990 Part IX domestic-individual or foreign totals outside Schedule I Part II, or empty filter/offset pages.',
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
      when: 'A ProPublica API or IRS Form 990 e-file lookup attempt expires before finishing',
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
      when: 'ProPublica API or IRS Form 990 XML archive retrieval returns an error or network failure',
      retryable: true,
      recovery: 'Wait a moment and retry the request.',
    },
  ],

  async handler(input, ctx) {
    const ein = normalizeEin(input.ein);
    const appliedLimit = Math.min(input.limit, MAX_GRANTS_LIMIT);
    const recipientFilter = input.recipient?.trim() || undefined;
    const purposeFilter = input.purpose?.trim() || undefined;

    ctx.log.info('Fetching nonprofit grants', {
      ein,
      hasRecipientFilter: recipientFilter !== undefined,
      hasPurposeFilter: purposeFilter !== undefined,
      limit: appliedLimit,
      offset: input.offset,
    });

    const raw = await getNonprofitExplorerService().getOrganization(ein, ctx);
    const org = raw.organization;
    const einNum = org?.ein ?? ein;
    const strein = org?.strein ?? formatEin(einNum);
    const name = org?.name ?? '';
    const propublicaUrl = `https://projects.propublica.org/nonprofits/organizations/${einNum}`;

    const rawObjectId = org?.latest_object_id;
    const latestObjectId =
      typeof rawObjectId === 'string' && rawObjectId.length > 0 && !/\D/.test(rawObjectId)
        ? rawObjectId
        : null;

    const notices: string[] = [];
    if (input.limit > MAX_GRANTS_LIMIT) {
      notices.push(
        `Requested limit ${input.limit} exceeds the per-call cap of ${MAX_GRANTS_LIMIT}; applied limit ${MAX_GRANTS_LIMIT}.`,
      );
    }

    const efileResult =
      latestObjectId === null
        ? null
        : await getIrsEfileService().getEfileReturn(latestObjectId, ctx);

    if (efileResult === null || efileResult.status === 'not_found') {
      notices.push(
        efileResult === null
          ? 'ProPublica reports no newest e-file object ID (latest_object_id) for this organization, so itemized grants cannot be read from an IRS Form 990 XML return.'
          : `IRS Form 990 e-file XML could not be retrieved for object ID ${latestObjectId}: ${efileResult.detail}`,
      );
      ctx.enrich.notice(notices.join(' '));
      return {
        ein: einNum,
        strein,
        name,
        object_id: latestObjectId,
        tax_period_end: null,
        form_type: null,
        total_grants: 0,
        itemized_amount: null,
        reported_amount: null,
        domestic_individual_grants_reported: null,
        foreign_grants_reported: null,
        matched: 0,
        next_offset: null,
        grants: [],
        data_source: buildDataSource(raw.data_source, false),
        propublica_url: propublicaUrl,
      };
    }

    const { filing } = efileResult;
    const totalGrants = filing.grants.length;
    const {
      itemized_amount: itemizedAmount,
      reported_amount: reportedAmount,
      domestic_individual_grants_reported: domIndivReported,
      foreign_grants_reported: foreignReported,
    } = filing.grant_totals;

    const recipientLower = recipientFilter?.toLowerCase();
    const purposeLower = purposeFilter?.toLowerCase();
    // Never mutate `filing.grants` — cached arrays are shared across callers.
    const filtered =
      recipientLower === undefined && purposeLower === undefined
        ? filing.grants
        : filing.grants.filter((grant) => {
            if (
              recipientLower !== undefined &&
              !grant.recipient.toLowerCase().includes(recipientLower)
            ) {
              return false;
            }
            if (
              purposeLower !== undefined &&
              !(grant.purpose ?? '').toLowerCase().includes(purposeLower)
            ) {
              return false;
            }
            return true;
          });

    const matched = filtered.length;
    const page = filtered.slice(input.offset, input.offset + appliedLimit).map((g) => ({ ...g }));
    const nextOffset = input.offset + page.length < matched ? input.offset + page.length : null;

    if (filing.form_type === '990-EZ') {
      notices.push(
        'The newest e-filed return is Form 990-EZ, which does not include an itemized grant schedule.',
      );
    } else if (itemizedAmount === null) {
      notices.push(
        filing.form_type
          ? `The newest e-filed return is Form ${filing.form_type}, which does not include Form 990 Schedule I or Form 990-PF Part XIV itemized grants.`
          : 'The newest e-filed return has no recognized Form 990 or Form 990-PF grant schedule.',
      );
    } else {
      const hasNonZeroDomIndiv = domIndivReported != null && domIndivReported !== 0;
      const hasNonZeroForeign = foreignReported != null && foreignReported !== 0;
      const hasExcluded990Totals = hasNonZeroDomIndiv || hasNonZeroForeign;

      if (reportedAmount != null && itemizedAmount !== reportedAmount) {
        if (filing.form_type === '990') {
          notices.push(
            `Itemized Schedule I Part II grants total ${USD(itemizedAmount)} vs. ${USD(reportedAmount)} reported on Form 990 Part IX line 1 (Schedule I Part II only itemizes domestic organization grants over $5,000, and filers occasionally report rounding or scope differences).`,
          );
        } else if (filing.form_type === '990-PF') {
          notices.push(
            `Itemized Part XIV grants total ${USD(itemizedAmount)} vs. ${USD(reportedAmount)} reported on Form 990-PF Part XIV line 3a (foundations occasionally attach separate schedules or summarize entries on the return).`,
          );
        } else {
          notices.push(
            `Itemized grants total ${USD(itemizedAmount)} vs. ${USD(reportedAmount)} reported on the return.`,
          );
        }
      }

      if (hasExcluded990Totals) {
        const excludedParts: string[] = [];
        if (hasNonZeroDomIndiv) {
          excludedParts.push(
            `${USD(domIndivReported)} in grants to domestic individuals (Part IX line 2)`,
          );
        }
        if (hasNonZeroForeign) {
          excludedParts.push(
            `${USD(foreignReported)} in foreign grants (Part IX line 3 / Schedule F)`,
          );
        }
        if (totalGrants === 0 && reportedAmount == null) {
          notices.push(
            `The newest Form 990 lists no itemized domestic organization grants in Schedule I Part II, while Part IX reports ${excludedParts.join(' and ')}, which are outside Schedule I Part II and not itemized here.`,
          );
        } else {
          notices.push(
            `Form 990 Part IX also reports ${excludedParts.join(' and ')}, which are outside Schedule I Part II and not itemized here.`,
          );
        }
      } else if (totalGrants === 0 && (reportedAmount == null || reportedAmount === 0)) {
        notices.push(
          `The newest ${filing.form_type ? `Form ${filing.form_type}` : 'e-filed'} return lists no itemized grants.`,
        );
      }

      if (totalGrants > 0) {
        if (matched === 0) {
          const activeFilters: string[] = [];
          if (recipientFilter !== undefined) activeFilters.push(`recipient="${recipientFilter}"`);
          if (purposeFilter !== undefined) activeFilters.push(`purpose="${purposeFilter}"`);
          notices.push(
            `Zero of ${totalGrants.toLocaleString()} itemized grants matched ${activeFilters.join(' and ')}. Broaden or omit the filter to see grants on this return.`,
          );
        } else if (page.length === 0 && input.offset >= matched) {
          const validRange = matched === 1 ? '0' : `0–${matched - 1}`;
          notices.push(
            `Offset ${input.offset} is past the end of ${matched.toLocaleString()} matching ${matched === 1 ? 'grant' : 'grants'} (valid offsets: ${validRange}).`,
          );
        }
      }
    }

    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      ein: einNum,
      strein,
      name,
      object_id: filing.object_id,
      tax_period_end: filing.tax_period_end,
      form_type: filing.form_type,
      total_grants: totalGrants,
      itemized_amount: itemizedAmount,
      reported_amount: reportedAmount,
      domestic_individual_grants_reported: domIndivReported,
      foreign_grants_reported: foreignReported,
      matched,
      next_offset: nextOffset,
      grants: page,
      data_source: buildDataSource(raw.data_source, true),
      propublica_url: propublicaUrl,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    const is990 = result.form_type === '990';
    const is990Pf = result.form_type === '990-PF';
    const safeFormLabel = result.form_type ? escapeMarkdownInline(result.form_type) : null;

    const totalsAbsent =
      safeFormLabel === null
        ? NOT_AVAILABLE
        : is990 || is990Pf
          ? NOT_REPORTED
          : notApplicableFor(safeFormLabel);
    const only990Absent =
      safeFormLabel === null
        ? NOT_AVAILABLE
        : is990
          ? NOT_REPORTED
          : notApplicableFor(safeFormLabel);
    const reportedLabel = is990
      ? 'Reported Domestic Org Grants (Part IX line 1)'
      : is990Pf
        ? 'Reported Grants Paid (Part XIV line 3a)'
        : 'Reported Grants Total';

    lines.push(`# ${escapeMarkdownInline(result.name)} — Grants`);
    lines.push(`**EIN:** ${escapeMarkdownInline(result.strein)} (${result.ein})`);
    lines.push(`**Profile:** ${markdownLink(result.propublica_url, result.propublica_url)}`);
    lines.push(
      `**E-File Object ID:** ${escapeMarkdownInline(result.object_id ?? NOT_AVAILABLE)} | **Form Type:** ${safeFormLabel ?? NOT_AVAILABLE} | **Tax Period End:** ${escapeMarkdownInline(result.tax_period_end ?? NOT_AVAILABLE)}`,
    );
    lines.push(
      `**Total Itemized Grants:** ${result.total_grants.toLocaleString()} | **Matched Grants:** ${result.matched.toLocaleString()} | **Next Offset:** ${result.next_offset != null ? result.next_offset.toLocaleString() : 'None (end of results)'}`,
    );

    lines.push('');
    lines.push('## Grant Totals');
    lines.push(`**Itemized Grants Total:** ${money(result.itemized_amount, totalsAbsent)}`);
    lines.push(`**${reportedLabel}:** ${money(result.reported_amount, totalsAbsent)}`);
    lines.push(
      `**Domestic Individual Grants Reported (990 Part IX line 2):** ${money(result.domestic_individual_grants_reported, only990Absent)}`,
    );
    lines.push(
      `**Foreign Grants Reported (990 Part IX line 3):** ${money(result.foreign_grants_reported, only990Absent)}`,
    );

    if (result.grants.length === 0) {
      lines.push('');
      lines.push('*No itemized grants returned for this request.*');
    } else {
      lines.push('');
      lines.push(
        `## Itemized Grants (${result.grants.length.toLocaleString()} shown of ${result.matched.toLocaleString()} matched)`,
      );
      for (const g of result.grants) {
        const locationAbsent =
          is990Pf && g.city == null && g.state == null && g.country == null
            ? NOT_DISCLOSED
            : NOT_ON_RECORD;
        lines.push('');
        lines.push(`### ${escapeMarkdownInline(g.recipient || NOT_REPORTED)}`);
        lines.push(
          `**${is990Pf ? 'Amount' : 'Cash Amount'}:** ${money(g.amount, NOT_REPORTED)} | **Non-Cash Amount:** ${money(g.noncash_amount, only990Absent)}`,
        );
        lines.push(
          `**Recipient EIN:** ${g.recipient_ein != null ? escapeMarkdownInline(g.recipient_ein) : only990Absent}`,
        );
        lines.push(
          `**City:** ${escapeMarkdownInline(g.city ?? locationAbsent)} | **State:** ${escapeMarkdownInline(g.state ?? locationAbsent)} | **Country:** ${escapeMarkdownInline(g.country ?? locationAbsent)}`,
        );
        lines.push(`**Purpose:** ${escapeMarkdownInline(g.purpose ?? NOT_REPORTED)}`);
      }
    }

    lines.push('');
    lines.push(`*${escapeMarkdownInline(result.data_source)}*`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

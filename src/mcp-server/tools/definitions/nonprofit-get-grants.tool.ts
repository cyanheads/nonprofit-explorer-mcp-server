/**
 * @fileoverview Grants and assistance from the newest Form 990, 990-PF or 990-EZ e-file.
 * @module mcp-server/tools/definitions/nonprofit-get-grants.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { einInput } from '@/mcp-server/tools/ein-input.js';
import { getIrsEfileService } from '@/services/irs-efile/irs-efile-service.js';
import { type EfileGrant, GRANT_SOURCES } from '@/services/irs-efile/types.js';
import {
  formatEin,
  getNonprofitExplorerService,
  normalizeEin,
} from '@/services/nonprofit-explorer/nonprofit-explorer-service.js';

const DEFAULT_GRANTS_LIMIT = 50;
const MAX_GRANTS_LIMIT = 3000;
const DEFAULT_DATA_SOURCE = 'ProPublica Nonprofit Explorer, IRS Form 990 data.';
const IRS_EFILE_CREDIT = 'IRS Form 990 XML e-file returns.';

const USD = (n: number) => `$${n.toLocaleString()}`;

/** A field the organization left blank or omitted on the e-file return. */
const NOT_REPORTED = 'Not reported';
/** A location field absent from the e-file record. */
const NOT_ON_RECORD = 'Not on record';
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
    'List grants and grouped assistance from an organization’s newest IRS e-file by EIN with recipient and purpose filters and offset pagination. Sorts Form 990 Schedules I and F Parts II and III by combined cash and non-cash value, and Form 990-PF grants paid during the year by reported amount. Form 990-EZ reports a total only. Missing e-files return an empty list with a notice. Excludes future approvals, earlier years and reverse donor lookups. Data from ProPublica Nonprofit Explorer and IRS Form 990 XML e-file returns.',
  annotations: { readOnlyHint: true, idempotentHint: true },

  input: z.object({
    ein: einInput,
    recipient: z
      .string()
      .optional()
      .describe(
        'Case-insensitive substring of an actual recipient name. Excludes grouped or unnamed rows when set. Blank values are ignored.',
      ),
    purpose: z
      .string()
      .optional()
      .describe(
        'Case-insensitive substring of the grant purpose or assistance type. Blank values are ignored.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_GRANTS_LIMIT)
      .describe(
        `Maximum grants to return per page. Default ${DEFAULT_GRANTS_LIMIT}. Values above ${MAX_GRANTS_LIMIT} are clamped to ${MAX_GRANTS_LIMIT} with a notice.`,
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
        'Unfiltered USD sum for Schedule I Part II only on Form 990, or all paid grants on Form 990-PF. Zero when there are no such rows. Null if a row has no amount, the return is unavailable or the form has no supported table.',
      ),
    reported_amount: z
      .number()
      .nullable()
      .describe(
        'Reported USD total for Form 990 Part IX line 1 (domestic organizations), Form 990-PF Part XIV or former Part XV line 3a (paid grants), or Form 990-EZ Part I line 10. Null when absent.',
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
            source: z
              .enum(Object.values(GRANT_SOURCES))
              .describe(
                'Form and table reporting this row. Form 990-PF grants paid come from Part XIV or former Part XV line 3a.',
              ),
            recipient: z
              .string()
              .describe(
                'Recipient name, empty when omitted on a named table, or an explanation for schedules that do not name recipients.',
              ),
            recipient_count: z
              .number()
              .nullable()
              .describe(
                'Number of recipients reported for an individual assistance group. Null when absent or inapplicable.',
              ),
            region: z
              .string()
              .nullable()
              .describe('Schedule F region as reported. Null when absent or inapplicable.'),
            recipient_ein: z
              .string()
              .nullable()
              .describe(
                'Recipient EIN in "XX-XXXXXXX" format when reported on Form 990 Schedule I Part II, including government recipients. Null otherwise.',
              ),
            city: z.string().nullable().describe('Recipient city. Null when absent.'),
            state: z
              .string()
              .nullable()
              .describe(
                'Recipient US state abbreviation or foreign province or state. Null when absent.',
              ),
            country: z
              .string()
              .nullable()
              .describe(
                'Recipient country, US for US addresses or the reported IRS country code for foreign addresses. Null when absent.',
              ),
            amount: z
              .number()
              .nullable()
              .describe(
                'Amount in USD. Form 990 reports cash (CashGrantAmt). Form 990-PF reports the grant value (Amt) without a cash/non-cash split. Null when absent.',
              ),
            noncash_amount: z
              .number()
              .nullable()
              .describe(
                'Non-cash assistance amount in USD on Form 990 Schedule I or F. Null when absent or on Form 990-PF.',
              ),
            noncash_description: z
              .string()
              .nullable()
              .describe('Description of non-cash assistance. Null when absent or inapplicable.'),
            noncash_valuation: z
              .string()
              .nullable()
              .describe(
                'Method used to value non-cash assistance. Null when absent or inapplicable.',
              ),
            purpose: z
              .string()
              .nullable()
              .describe(
                'Reported grant purpose or type of individual assistance. Null when omitted.',
              ),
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
        'Notice for limit clamping, unavailable schedules, incomplete amounts, differences from reported totals or empty pages.',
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
      reason: 'efile_too_large',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The IRS return exceeds the compressed or uncompressed size limit',
      retryable: false,
      recovery: 'Open the linked filing on ProPublica.',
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

    if (efileResult?.status === 'too_large') {
      throw ctx.fail(
        'efile_too_large',
        `${efileResult.detail} View the filing on ProPublica at ${propublicaUrl}/${latestObjectId}/full`,
      );
    }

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
              ((grant.source !== GRANT_SOURCES.RecipientTable &&
                grant.source !== GRANT_SOURCES.GrantOrContributionPdDurYrGrp) ||
                !grant.recipient.toLowerCase().includes(recipientLower))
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
        'Form 990-EZ has no itemized grant schedule. Filers may list recipients on Schedule O.',
      );
    } else if (filing.form_type !== '990' && filing.form_type !== '990-PF') {
      notices.push(
        filing.form_type
          ? `The newest e-filed return is Form ${filing.form_type}, which has no supported grant schedule.`
          : 'The newest e-filed return has no recognized Form 990 or Form 990-PF grant schedule.',
      );
    } else {
      const compare = (
        table: string,
        sum: number | null,
        reported: number | null,
        line: string,
        ...sources: EfileGrant['source'][]
      ) => {
        if (sum === null) {
          notices.push(`Incomplete total for ${table}. At least one row has no reported amount.`);
          return;
        }
        if (reported === null || sum === reported) return;
        // A zero sum can mean no itemization or an explicit zero on a reported row.
        if (sum === 0 && !filing.grants.some((grant) => sources.includes(grant.source))) {
          notices.push(`No rows in ${table} despite ${USD(reported)} reported on ${line}.`);
        } else {
          notices.push(`${table} rows total ${USD(sum)} vs. ${USD(reported)} reported on ${line}.`);
        }
      };
      if (filing.form_type === '990') {
        compare(
          'Schedule I Part II',
          itemizedAmount,
          reportedAmount,
          'Form 990 Part IX line 1',
          GRANT_SOURCES.RecipientTable,
        );
        compare(
          'Schedule I Part III',
          filing.grant_totals.domestic_individual_itemized,
          domIndivReported,
          'Form 990 Part IX line 2',
          GRANT_SOURCES.GrantsOtherAsstToIndivInUSGrp,
        );
        compare(
          'Schedule F Parts II and III',
          filing.grant_totals.foreign_itemized,
          foreignReported,
          'Form 990 Part IX line 3',
          GRANT_SOURCES.GrantsToOrgOutsideUSGrp,
          GRANT_SOURCES.ForeignIndividualsGrantsGrp,
        );
      } else {
        compare(
          'Form 990-PF grants paid',
          itemizedAmount,
          reportedAmount,
          'Form 990-PF Part XIV or former Part XV line 3a',
          GRANT_SOURCES.GrantOrContributionPdDurYrGrp,
        );
      }
      if (totalGrants === 0) {
        notices.push(`The newest Form ${filing.form_type} return lists no itemized grants.`);
      } else {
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
        ? 'Reported Grants Paid (Part XIV or former Part XV line 3a)'
        : result.form_type === '990-EZ'
          ? 'Reported Grants Paid (990-EZ Part I line 10)'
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
    const itemizedLabel = is990
      ? 'Itemized Domestic Org Grants (Schedule I Part II)'
      : 'Itemized Grants Total';
    lines.push(
      `**${itemizedLabel}:** ${money(result.itemized_amount, is990 || is990Pf ? 'Incomplete' : totalsAbsent)}`,
    );
    lines.push(
      `**${reportedLabel}:** ${money(result.reported_amount, result.form_type === '990-EZ' ? NOT_REPORTED : totalsAbsent)}`,
    );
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
        lines.push('');
        lines.push(`### ${escapeMarkdownInline(g.recipient || NOT_REPORTED)}`);
        lines.push(`**Source:** ${g.source}`);
        lines.push(
          `**${is990Pf ? 'Amount' : 'Cash Amount'}:** ${money(g.amount, NOT_REPORTED)} | **Non-Cash Amount:** ${money(g.noncash_amount, only990Absent)}`,
        );
        lines.push(
          `**Recipient EIN:** ${g.recipient_ein != null ? escapeMarkdownInline(g.recipient_ein) : only990Absent}`,
        );
        lines.push(
          `**City:** ${escapeMarkdownInline(g.city ?? NOT_ON_RECORD)} | **State:** ${escapeMarkdownInline(g.state ?? NOT_ON_RECORD)} | **Country:** ${escapeMarkdownInline(g.country ?? NOT_ON_RECORD)}`,
        );
        lines.push(
          `**Region:** ${escapeMarkdownInline(g.region ?? NOT_ON_RECORD)} | **Recipient count:** ${g.recipient_count ?? NOT_REPORTED}`,
        );
        lines.push(
          `**Non-cash description:** ${escapeMarkdownInline(g.noncash_description ?? only990Absent)} | **Valuation method:** ${escapeMarkdownInline(g.noncash_valuation ?? only990Absent)}`,
        );
        lines.push(`**Purpose:** ${escapeMarkdownInline(g.purpose ?? NOT_REPORTED)}`);
      }
    }

    lines.push('');
    lines.push(`*${escapeMarkdownInline(result.data_source)}*`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

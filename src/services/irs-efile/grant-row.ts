/**
 * @fileoverview Map one IRS grant table row without inferring recipient identity from its name.
 * @module services/irs-efile/grant-row
 */

import { type EfileGrant, GRANT_SOURCES } from './types.js';
import { joinBusinessName, parseNumericField } from './xml-fields.js';

type Group = keyof typeof GRANT_SOURCES;

/** Individual assistance tables report an assistance type in place of a purpose. */
const purposeTag = {
  RecipientTable: 'PurposeOfGrantTxt',
  GrantsOtherAsstToIndivInUSGrp: 'GrantTypeTxt',
  GrantsToOrgOutsideUSGrp: 'PurposeOfGrantTxt',
  ForeignIndividualsGrantsGrp: 'TypeOfAssistanceTxt',
  GrantOrContributionPdDurYrGrp: 'GrantOrContributionPurposeTxt',
} satisfies Record<Group, string>;

/** Format a 9-digit IRS EIN (preserving leading zeros) as `XX-XXXXXXX`, or `null` if invalid. */
function formatRecipientEin(raw: string | null): string | null {
  if (raw === null) return null;
  let digits = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      digits += raw[i] ?? '';
    } else if (ch !== 45 && ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) {
      return null;
    }
  }
  if (digits.length !== 9) return null;
  return `${digits.slice(0, 2)}-${digits.slice(2)}`;
}

/** Only Schedule I Part II and paid 990-PF grants identify recipients. */
export class GrantRow {
  readonly group: Group;
  readonly fields = new Map<string, string>();
  hasUsAddress = false;

  constructor(group: Group) {
    this.group = group;
  }

  /** Read only the columns applicable to this table. */
  finish(): EfileGrant {
    const { group, fields } = this;
    const field = (key: string) => fields.get(key) ?? null;
    const pf = group === 'GrantOrContributionPdDurYrGrp';
    const named = pf || group === 'RecipientTable';
    const foreign = group === 'ForeignIndividualsGrantsGrp' || group === 'GrantsToOrgOutsideUSGrp';
    const individual =
      group === 'ForeignIndividualsGrantsGrp' || group === 'GrantsOtherAsstToIndivInUSGrp';
    return {
      source: GRANT_SOURCES[group],
      amount: parseNumericField(field(pf ? 'Amt' : 'CashGrantAmt')),
      city: named ? field('CityNm') : null,
      country: named ? (this.hasUsAddress ? 'US' : field('CountryCd')) : null,
      noncash_amount: pf ? null : parseNumericField(field('NonCashAssistanceAmt')),
      noncash_description: pf
        ? null
        : field(foreign ? 'DescriptionOfNonCashAsstTxt' : 'NonCashAssistanceDesc'),
      noncash_valuation: pf ? null : field('ValuationMethodUsedDesc'),
      purpose: field(purposeTag[group]),
      recipient: named
        ? joinBusinessName(field('BusinessNameLine1Txt'), field('BusinessNameLine2Txt')) ||
          field('RecipientPersonNm') ||
          ''
        : 'Recipient not named on this schedule',
      recipient_count: individual ? parseNumericField(field('RecipientCnt')) : null,
      recipient_ein: group === 'RecipientTable' ? formatRecipientEin(field('RecipientEIN')) : null,
      region: foreign ? field('RegionTxt') : null,
      state: named ? field(this.hasUsAddress ? 'StateAbbreviationCd' : 'ProvinceOrStateNm') : null,
    };
  }
}

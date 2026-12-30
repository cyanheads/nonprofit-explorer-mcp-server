/**
 * @fileoverview Zero-dependency, strictly linear-time O(n) scoped XML parser for IRS Form 990,
 * 990-EZ, and 990-PF e-file returns. Decodes standard XML entities without DTD expansion,
 * omits sensitive address fields by construction, sorts grants deterministically, and returns
 * a `structuredClone`d record so cached fields never retain the raw multi-MB XML buffer.
 * @module services/irs-efile/xml-parser
 */

import type {
  EfileFormType,
  EfileFunctionalExpenses,
  EfileGrant,
  EfileGrantTotals,
  EfilePerson,
  ParsedEfileReturn,
} from './types.js';

/** Maximum character length of a valid standard XML entity or numeric character reference. */
const MAX_ENTITY_TOKEN_LEN = 12;

/**
 * Decode standard XML 1.0 predefined entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`)
 * and decimal/hex numeric character references in a single O(n) pass.
 *
 * Does not expand DTD entities, does not double-decode (`&amp;lt;` stays `&lt;`), and leaves
 * unrecognized or out-of-range/surrogate references intact rather than throwing.
 */
export function decodeXmlEntities(raw: string): string {
  const firstAmp = raw.indexOf('&');
  if (firstAmp === -1) return raw;

  let out = raw.slice(0, firstAmp);
  let i = firstAmp;
  const len = raw.length;

  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch !== 38) {
      // '&'
      const nextAmp = raw.indexOf('&', i);
      if (nextAmp === -1) {
        out += raw.slice(i);
        break;
      }
      out += raw.slice(i, nextAmp);
      i = nextAmp;
      continue;
    }

    // Search at most MAX_ENTITY_TOKEN_LEN characters ahead for ';' to guarantee O(n) worst case.
    const scanLimit = Math.min(len, i + MAX_ENTITY_TOKEN_LEN);
    let semi = -1;
    for (let j = i + 1; j < scanLimit; j++) {
      const c = raw.charCodeAt(j);
      if (c === 59) {
        // ';'
        semi = j;
        break;
      }
      if (c === 38) {
        // Another '&' before ';' means the first '&' is literal.
        break;
      }
    }

    if (semi === -1) {
      out += '&';
      i++;
      continue;
    }

    const token = raw.slice(i + 1, semi);
    const decoded = resolveEntityToken(token);
    if (decoded !== null) {
      out += decoded;
      i = semi + 1;
    } else {
      out += '&';
      i++;
    }
  }

  return out;
}

function resolveEntityToken(token: string): string | null {
  switch (token) {
    case 'amp':
      return '&';
    case 'lt':
      return '<';
    case 'gt':
      return '>';
    case 'quot':
      return '"';
    case 'apos':
      return "'";
    default:
      break;
  }

  if (token.length < 2 || token.charCodeAt(0) !== 35) return null; // '#'

  const second = token.charCodeAt(1);
  let codePoint = -1;

  if (second === 120 || second === 88) {
    // 'x' or 'X'
    if (token.length < 3) return null;
    let acc = 0;
    for (let k = 2; k < token.length; k++) {
      const c = token.charCodeAt(k);
      let digit = -1;
      if (c >= 48 && c <= 57) digit = c - 48;
      else if (c >= 65 && c <= 70) digit = c - 55;
      else if (c >= 97 && c <= 102) digit = c - 87;
      else return null;
      acc = acc * 16 + digit;
      if (acc > 0x10ffff) return null;
    }
    codePoint = acc;
  } else {
    let acc = 0;
    for (let k = 1; k < token.length; k++) {
      const c = token.charCodeAt(k);
      if (c < 48 || c > 57) return null;
      acc = acc * 10 + (c - 48);
      if (acc > 0x10ffff) return null;
    }
    codePoint = acc;
  }

  // Reject NUL, disallowed XML 1.0 control chars, UTF-16 surrogates, and out-of-range code points.
  if (
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
    (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d)
  ) {
    return null;
  }

  return String.fromCodePoint(codePoint);
}

/** Normalize IRS `ReturnTypeCd` into canonical form-type labels while preserving unknown codes. */
function normalizeFormType(raw: string | null): EfileFormType | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed === '990') return '990';
  if (trimmed === '990EZ' || trimmed === '990-EZ') return '990-EZ';
  if (trimmed === '990PF' || trimmed === '990-PF') return '990-PF';
  return trimmed;
}

/** Parse a trimmed XML numeric field strictly as a finite number, or `null` if absent/invalid. */
function parseNumericField(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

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

/** Join `BusinessNameLine1Txt` and optional `BusinessNameLine2Txt` with a single space. */
function joinBusinessName(line1: string | null, line2: string | null): string {
  const a = line1?.trim() ?? '';
  const b = line2?.trim() ?? '';
  if (a.length > 0 && b.length > 0) return `${a} ${b}`;
  return a.length > 0 ? a : b;
}

/** Strip an optional XML namespace prefix (`ns:TagName` -> `TagName`). */
function localTagName(raw: string): string {
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function isXmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** Mutable builder for an in-progress person row. */
interface PersonBuilder {
  bizLine1: string | null;
  bizLine2: string | null;
  empBenefitAmt: number | null;
  expAccountAmt: number | null;
  hoursPerWeek: number | null;
  kind: '990' | '990ez-pf';
  otherComp: number | null;
  payFromOrg: number | null;
  payFromRelated: number | null;
  personNm: string | null;
  title: string | null;
}

/** Mutable builder for an in-progress grant row. */
interface GrantBuilder {
  amount: number | null;
  bizLine1: string | null;
  bizLine2: string | null;
  city: string | null;
  country: string | null;
  hasForeignAddress: boolean;
  hasUsAddress: boolean;
  kind: '990' | '990pf';
  noncashAmount: number | null;
  personNm: string | null;
  purpose: string | null;
  recipientEin: string | null;
  state: string | null;
}

function createPersonBuilder(kind: '990' | '990ez-pf'): PersonBuilder {
  return {
    bizLine1: null,
    bizLine2: null,
    empBenefitAmt: null,
    expAccountAmt: null,
    hoursPerWeek: null,
    kind,
    otherComp: null,
    payFromOrg: null,
    payFromRelated: null,
    personNm: null,
    title: null,
  };
}

function createGrantBuilder(kind: '990' | '990pf'): GrantBuilder {
  return {
    amount: null,
    bizLine1: null,
    bizLine2: null,
    city: null,
    country: null,
    hasForeignAddress: false,
    hasUsAddress: false,
    kind,
    noncashAmount: null,
    personNm: null,
    purpose: null,
    recipientEin: null,
    state: null,
  };
}

function finalizePerson(b: PersonBuilder): EfilePerson {
  const personName = b.personNm?.trim() ?? '';
  const bizName = joinBusinessName(b.bizLine1, b.bizLine2);
  const name = personName.length > 0 ? personName : bizName;
  const is990 = b.kind === '990';
  const otherComp = is990
    ? b.otherComp
    : b.empBenefitAmt !== null || b.expAccountAmt !== null
      ? (b.empBenefitAmt ?? 0) + (b.expAccountAmt ?? 0)
      : null;

  return {
    hours_per_week: b.hoursPerWeek,
    name,
    other_compensation: otherComp,
    pay_from_organization: b.payFromOrg,
    pay_from_related: is990 ? b.payFromRelated : null,
    title: b.title,
  };
}

function finalizeGrant(b: GrantBuilder): EfileGrant {
  const bizName = joinBusinessName(b.bizLine1, b.bizLine2);
  const personName = b.personNm?.trim() ?? '';
  const recipient = bizName.length > 0 ? bizName : personName;
  const omitLocation = b.kind === '990pf' && personName.length > 0 && bizName.length === 0;
  const hasAddress = !omitLocation && (b.hasUsAddress || b.hasForeignAddress);

  return {
    amount: b.amount,
    city: hasAddress ? b.city : null,
    country: omitLocation ? null : b.hasUsAddress ? 'US' : b.hasForeignAddress ? b.country : null,
    noncash_amount: b.kind === '990' ? b.noncashAmount : null,
    purpose: b.purpose,
    recipient,
    recipient_ein: b.kind === '990' ? b.recipientEin : null,
    state: hasAddress ? b.state : null,
  };
}

/**
 * Parse the scoped Form 990 / 990-EZ / 990-PF return fields from raw IRS XML in linear O(n) time.
 *
 * Returns a `structuredClone`d result so cached strings never keep the multi-MB input XML pinned.
 */
export function parseEfileXml(xml: string, objectId: string): ParsedEfileReturn {
  const len = xml.length;
  let pos = len > 0 && xml.charCodeAt(0) === 0xfeff ? 1 : 0;

  // Scope depth counters (O(1) updates, bounded memory regardless of nesting depth).
  let returnHeaderDepth = 0;
  let irs990Depth = 0;
  let irs990EzDepth = 0;
  let irs990PfDepth = 0;
  let scheduleIDepth = 0;

  let feDepth = 0;
  let domOrgsDepth = 0;
  let domIndivDepth = 0;
  let foreignGrantsDepth = 0;
  let futureGrantsDepth = 0;

  let personDepth = 0;
  let personAddrDepth = 0;
  let personBizDepth = 0;
  let currentPerson: PersonBuilder | null = null;

  let grantDepth = 0;
  let grantBizDepth = 0;
  let grantUsAddrDepth = 0;
  let grantForeignAddrDepth = 0;
  let currentGrant: GrantBuilder | null = null;

  // Captured leaf state: non-null only while inside a single target leaf tag.
  let activeLeafTag: string | null = null;
  let leafChunks: string[] = [];

  // Extracted output accumulators.
  let taxPeriodEnd: string | null = null;
  let rawFormType: string | null = null;
  let sawIrs990 = false;
  let sawIrs990Pf = false;

  let hasFunctionalExpenses = false;
  let feTotal: number | null = null;
  let feProgram: number | null = null;
  let feManagement: number | null = null;
  let feFundraising: number | null = null;

  let grantsDomOrgsReported: number | null = null;
  let grantsDomIndivReported: number | null = null;
  let grantsForeignReported: number | null = null;
  let pfGrantsReported: number | null = null;

  const people: EfilePerson[] = [];
  const grants: EfileGrant[] = [];

  /** Determine if `tag` is a leaf whose text content we need in the current scope. */
  const isTargetLeaf = (tag: string): boolean => {
    if (returnHeaderDepth > 0) {
      return tag === 'TaxPeriodEndDt' || tag === 'ReturnTypeCd';
    }
    if (personDepth > 0 && currentPerson !== null) {
      if (personAddrDepth > 0) return false;
      if (personBizDepth > 0) {
        return tag === 'BusinessNameLine1Txt' || tag === 'BusinessNameLine2Txt';
      }
      if (currentPerson.kind === '990') {
        return (
          tag === 'PersonNm' ||
          tag === 'TitleTxt' ||
          tag === 'AverageHoursPerWeekRt' ||
          tag === 'ReportableCompFromOrgAmt' ||
          tag === 'ReportableCompFromRltdOrgAmt' ||
          tag === 'OtherCompensationAmt'
        );
      }
      return (
        tag === 'PersonNm' ||
        tag === 'TitleTxt' ||
        tag === 'AverageHrsPerWkDevotedToPosRt' ||
        tag === 'CompensationAmt' ||
        tag === 'EmployeeBenefitProgramAmt' ||
        tag === 'ExpenseAccountOtherAllwncAmt'
      );
    }
    if (grantDepth > 0 && currentGrant !== null) {
      if (grantBizDepth > 0) {
        return tag === 'BusinessNameLine1Txt' || tag === 'BusinessNameLine2Txt';
      }
      if (grantUsAddrDepth > 0) {
        return tag === 'CityNm' || tag === 'StateAbbreviationCd';
      }
      if (grantForeignAddrDepth > 0) {
        return tag === 'CityNm' || tag === 'ProvinceOrStateNm' || tag === 'CountryCd';
      }
      if (currentGrant.kind === '990') {
        return (
          tag === 'RecipientPersonNm' ||
          tag === 'RecipientEIN' ||
          tag === 'CashGrantAmt' ||
          tag === 'NonCashAssistanceAmt' ||
          tag === 'PurposeOfGrantTxt'
        );
      }
      return (
        tag === 'RecipientPersonNm' || tag === 'Amt' || tag === 'GrantOrContributionPurposeTxt'
      );
    }
    if (irs990Depth > 0) {
      if (feDepth > 0) {
        return (
          tag === 'TotalAmt' ||
          tag === 'ProgramServicesAmt' ||
          tag === 'ManagementAndGeneralAmt' ||
          tag === 'FundraisingAmt'
        );
      }
      if (domOrgsDepth > 0 || domIndivDepth > 0 || foreignGrantsDepth > 0) {
        return tag === 'TotalAmt';
      }
    }
    if (irs990PfDepth > 0 && futureGrantsDepth === 0) {
      return tag === 'TotalGrantOrContriPdDurYrAmt';
    }
    return false;
  };

  /** Commit captured leaf text into the active accumulator. */
  const commitLeaf = (tag: string, rawValue: string): void => {
    const trimmed = rawValue.trim();
    const nonEmpty = trimmed.length > 0 ? trimmed : null;

    if (returnHeaderDepth > 0) {
      if (tag === 'TaxPeriodEndDt' && taxPeriodEnd === null && nonEmpty !== null) {
        taxPeriodEnd = nonEmpty;
      } else if (tag === 'ReturnTypeCd' && rawFormType === null && nonEmpty !== null) {
        rawFormType = nonEmpty;
      }
      return;
    }

    if (personDepth > 0 && currentPerson !== null && personAddrDepth === 0) {
      if (personBizDepth > 0) {
        if (tag === 'BusinessNameLine1Txt' && nonEmpty !== null) currentPerson.bizLine1 = nonEmpty;
        else if (tag === 'BusinessNameLine2Txt' && nonEmpty !== null) {
          currentPerson.bizLine2 = nonEmpty;
        }
        return;
      }
      if (tag === 'PersonNm' && nonEmpty !== null) currentPerson.personNm = nonEmpty;
      else if (tag === 'TitleTxt' && nonEmpty !== null) currentPerson.title = nonEmpty;
      else if (tag === 'AverageHoursPerWeekRt' || tag === 'AverageHrsPerWkDevotedToPosRt') {
        currentPerson.hoursPerWeek = parseNumericField(nonEmpty);
      } else if (tag === 'ReportableCompFromOrgAmt' || tag === 'CompensationAmt') {
        currentPerson.payFromOrg = parseNumericField(nonEmpty);
      } else if (tag === 'ReportableCompFromRltdOrgAmt') {
        currentPerson.payFromRelated = parseNumericField(nonEmpty);
      } else if (tag === 'OtherCompensationAmt') {
        currentPerson.otherComp = parseNumericField(nonEmpty);
      } else if (tag === 'EmployeeBenefitProgramAmt') {
        currentPerson.empBenefitAmt = parseNumericField(nonEmpty);
      } else if (tag === 'ExpenseAccountOtherAllwncAmt') {
        currentPerson.expAccountAmt = parseNumericField(nonEmpty);
      }
      return;
    }

    if (grantDepth > 0 && currentGrant !== null) {
      if (grantBizDepth > 0) {
        if (tag === 'BusinessNameLine1Txt' && nonEmpty !== null) currentGrant.bizLine1 = nonEmpty;
        else if (tag === 'BusinessNameLine2Txt' && nonEmpty !== null) {
          currentGrant.bizLine2 = nonEmpty;
        }
        return;
      }
      if (grantUsAddrDepth > 0) {
        if (tag === 'CityNm' && nonEmpty !== null) currentGrant.city = nonEmpty;
        else if (tag === 'StateAbbreviationCd' && nonEmpty !== null) currentGrant.state = nonEmpty;
        return;
      }
      if (grantForeignAddrDepth > 0) {
        if (tag === 'CityNm' && nonEmpty !== null) currentGrant.city = nonEmpty;
        else if (tag === 'ProvinceOrStateNm' && nonEmpty !== null) currentGrant.state = nonEmpty;
        else if (tag === 'CountryCd' && nonEmpty !== null) currentGrant.country = nonEmpty;
        return;
      }
      if (tag === 'RecipientPersonNm' && nonEmpty !== null) currentGrant.personNm = nonEmpty;
      else if (tag === 'RecipientEIN') currentGrant.recipientEin = formatRecipientEin(nonEmpty);
      else if (tag === 'CashGrantAmt' || tag === 'Amt') {
        currentGrant.amount = parseNumericField(nonEmpty);
      } else if (tag === 'NonCashAssistanceAmt') {
        currentGrant.noncashAmount = parseNumericField(nonEmpty);
      } else if (tag === 'PurposeOfGrantTxt' || tag === 'GrantOrContributionPurposeTxt') {
        if (nonEmpty !== null) currentGrant.purpose = nonEmpty;
      }
      return;
    }

    if (irs990Depth > 0) {
      if (feDepth > 0) {
        if (tag === 'TotalAmt') feTotal = parseNumericField(nonEmpty);
        else if (tag === 'ProgramServicesAmt') feProgram = parseNumericField(nonEmpty);
        else if (tag === 'ManagementAndGeneralAmt') feManagement = parseNumericField(nonEmpty);
        else if (tag === 'FundraisingAmt') feFundraising = parseNumericField(nonEmpty);
      } else if (domOrgsDepth > 0 && tag === 'TotalAmt') {
        grantsDomOrgsReported = parseNumericField(nonEmpty);
      } else if (domIndivDepth > 0 && tag === 'TotalAmt') {
        grantsDomIndivReported = parseNumericField(nonEmpty);
      } else if (foreignGrantsDepth > 0 && tag === 'TotalAmt') {
        grantsForeignReported = parseNumericField(nonEmpty);
      }
      return;
    }

    if (irs990PfDepth > 0 && futureGrantsDepth === 0 && tag === 'TotalGrantOrContriPdDurYrAmt') {
      pfGrantsReported = parseNumericField(nonEmpty);
    }
  };

  const handleOpenTag = (tag: string, selfClosing: boolean): void => {
    // Opening a child tag cancels any unclosed leaf capture.
    if (activeLeafTag !== null) {
      activeLeafTag = null;
      leafChunks = [];
    }

    if (tag === 'ReturnHeader') {
      if (!selfClosing) returnHeaderDepth++;
      return;
    }

    if (tag === 'IRS990') {
      sawIrs990 = true;
      if (!selfClosing) irs990Depth++;
      return;
    }
    if (tag === 'IRS990EZ') {
      if (!selfClosing) irs990EzDepth++;
      return;
    }
    if (tag === 'IRS990PF') {
      sawIrs990Pf = true;
      if (!selfClosing) irs990PfDepth++;
      return;
    }
    if (tag === 'IRS990ScheduleI') {
      if (!selfClosing) scheduleIDepth++;
      return;
    }

    if (irs990Depth > 0 && personDepth === 0) {
      if (tag === 'TotalFunctionalExpensesGrp') {
        hasFunctionalExpenses = true;
        if (!selfClosing) feDepth++;
        return;
      }
      if (tag === 'GrantsToDomesticOrgsGrp') {
        if (!selfClosing) domOrgsDepth++;
        return;
      }
      if (tag === 'GrantsToDomesticIndividualsGrp') {
        if (!selfClosing) domIndivDepth++;
        return;
      }
      if (tag === 'ForeignGrantsGrp') {
        if (!selfClosing) foreignGrantsDepth++;
        return;
      }
      if (tag === 'Form990PartVIISectionAGrp') {
        if (!selfClosing) {
          personDepth = 1;
          currentPerson = createPersonBuilder('990');
        }
        return;
      }
    } else if (personDepth > 0 && tag === 'Form990PartVIISectionAGrp' && !selfClosing) {
      personDepth++;
      return;
    }

    if (irs990EzDepth > 0 && tag === 'OfficerDirectorTrusteeEmplGrp') {
      if (!selfClosing) {
        if (personDepth === 0) {
          currentPerson = createPersonBuilder('990ez-pf');
        }
        personDepth++;
      }
      return;
    }

    if (irs990PfDepth > 0) {
      if (tag === 'OfficerDirTrstKeyEmplGrp') {
        if (!selfClosing) {
          if (personDepth === 0) {
            currentPerson = createPersonBuilder('990ez-pf');
          }
          personDepth++;
        }
        return;
      }
      if (tag === 'GrantOrContriApprvForFutGrp') {
        if (!selfClosing) futureGrantsDepth++;
        return;
      }
      if (tag === 'GrantOrContributionPdDurYrGrp' && futureGrantsDepth === 0) {
        if (!selfClosing) {
          if (grantDepth === 0) {
            currentGrant = createGrantBuilder('990pf');
          }
          grantDepth++;
        }
        return;
      }
    }

    if (scheduleIDepth > 0 && tag === 'RecipientTable') {
      if (!selfClosing) {
        if (grantDepth === 0) {
          currentGrant = createGrantBuilder('990');
        }
        grantDepth++;
      }
      return;
    }

    if (personDepth > 0) {
      if (tag === 'USAddress' || tag === 'ForeignAddress') {
        if (!selfClosing) personAddrDepth++;
        return;
      }
      if (tag === 'BusinessName' && personAddrDepth === 0) {
        if (!selfClosing) personBizDepth++;
        return;
      }
    }

    if (grantDepth > 0 && currentGrant !== null) {
      if (tag === 'RecipientBusinessName') {
        if (!selfClosing) grantBizDepth++;
        return;
      }
      if (tag === 'USAddress' || tag === 'RecipientUSAddress') {
        currentGrant.hasUsAddress = true;
        if (!selfClosing) grantUsAddrDepth++;
        return;
      }
      if (tag === 'ForeignAddress' || tag === 'RecipientForeignAddress') {
        currentGrant.hasForeignAddress = true;
        if (!selfClosing) grantForeignAddrDepth++;
        return;
      }
    }

    if (!selfClosing && isTargetLeaf(tag)) {
      activeLeafTag = tag;
      leafChunks = [];
    }
  };

  const handleCloseTag = (tag: string): void => {
    if (activeLeafTag !== null) {
      if (tag === activeLeafTag) {
        const value =
          leafChunks.length === 0
            ? ''
            : leafChunks.length === 1
              ? (leafChunks[0] ?? '')
              : leafChunks.join('');
        commitLeaf(tag, value);
        activeLeafTag = null;
        leafChunks = [];
        return;
      }
      activeLeafTag = null;
      leafChunks = [];
    }

    if (tag === 'ReturnHeader' && returnHeaderDepth > 0) {
      returnHeaderDepth--;
      return;
    }
    if (tag === 'IRS990' && irs990Depth > 0) {
      irs990Depth--;
      return;
    }
    if (tag === 'IRS990EZ' && irs990EzDepth > 0) {
      irs990EzDepth--;
      return;
    }
    if (tag === 'IRS990PF' && irs990PfDepth > 0) {
      irs990PfDepth--;
      return;
    }
    if (tag === 'IRS990ScheduleI' && scheduleIDepth > 0) {
      scheduleIDepth--;
      return;
    }

    if (tag === 'TotalFunctionalExpensesGrp' && feDepth > 0) {
      feDepth--;
      return;
    }
    if (tag === 'GrantsToDomesticOrgsGrp' && domOrgsDepth > 0) {
      domOrgsDepth--;
      return;
    }
    if (tag === 'GrantsToDomesticIndividualsGrp' && domIndivDepth > 0) {
      domIndivDepth--;
      return;
    }
    if (tag === 'ForeignGrantsGrp' && foreignGrantsDepth > 0) {
      foreignGrantsDepth--;
      return;
    }
    if (tag === 'GrantOrContriApprvForFutGrp' && futureGrantsDepth > 0) {
      futureGrantsDepth--;
      return;
    }

    if (personDepth > 0) {
      if ((tag === 'USAddress' || tag === 'ForeignAddress') && personAddrDepth > 0) {
        personAddrDepth--;
        return;
      }
      if (tag === 'BusinessName' && personBizDepth > 0) {
        personBizDepth--;
        return;
      }
      if (
        tag === 'Form990PartVIISectionAGrp' ||
        tag === 'OfficerDirectorTrusteeEmplGrp' ||
        tag === 'OfficerDirTrstKeyEmplGrp'
      ) {
        personDepth--;
        if (personDepth === 0 && currentPerson !== null) {
          people.push(finalizePerson(currentPerson));
          currentPerson = null;
          personAddrDepth = 0;
          personBizDepth = 0;
        }
        return;
      }
    }

    if (grantDepth > 0) {
      if (tag === 'RecipientBusinessName' && grantBizDepth > 0) {
        grantBizDepth--;
        return;
      }
      if ((tag === 'USAddress' || tag === 'RecipientUSAddress') && grantUsAddrDepth > 0) {
        grantUsAddrDepth--;
        return;
      }
      if (
        (tag === 'ForeignAddress' || tag === 'RecipientForeignAddress') &&
        grantForeignAddrDepth > 0
      ) {
        grantForeignAddrDepth--;
        return;
      }
      if (tag === 'RecipientTable' || tag === 'GrantOrContributionPdDurYrGrp') {
        grantDepth--;
        if (grantDepth === 0 && currentGrant !== null) {
          grants.push(finalizeGrant(currentGrant));
          currentGrant = null;
          grantBizDepth = 0;
          grantUsAddrDepth = 0;
          grantForeignAddrDepth = 0;
        }
      }
    }
  };

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;

    if (lt > pos && activeLeafTag !== null) {
      leafChunks.push(decodeXmlEntities(xml.slice(pos, lt)));
    }

    if (lt + 1 >= len) break;

    const nextChar = xml.charCodeAt(lt + 1);

    // Comment <!-- ... --> or CDATA <![CDATA[ ... ]]> or Declaration <!DOCTYPE ...>
    if (nextChar === 33) {
      // '!'
      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4);
        if (end === -1) break;
        pos = end + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9);
        if (end === -1) break;
        if (activeLeafTag !== null) {
          // CDATA content is literal — never entity-decode.
          leafChunks.push(xml.slice(lt + 9, end));
        }
        pos = end + 3;
        continue;
      }
      // Declaration (e.g. <!DOCTYPE ... [ ... ]>) — skip monotonically without entity expansion.
      let i = lt + 2;
      let inBracket = false;
      let quote = 0;
      while (i < len) {
        const c = xml.charCodeAt(i);
        if (quote !== 0) {
          if (c === quote) quote = 0;
        } else if (c === 34 || c === 39) {
          quote = c;
        } else if (c === 91) {
          // '['
          inBracket = true;
        } else if (c === 93) {
          // ']'
          inBracket = false;
        } else if (c === 62 && !inBracket) {
          // '>'
          i++;
          break;
        }
        i++;
      }
      pos = i;
      continue;
    }

    // Processing instruction <? ... ?>
    if (nextChar === 63) {
      // '?'
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) break;
      pos = end + 2;
      continue;
    }

    // Closing tag </name>
    if (nextChar === 47) {
      // '/'
      let i = lt + 2;
      let closed = false;
      while (i < len) {
        const c = xml.charCodeAt(i);
        if (c === 62) {
          // '>'
          closed = true;
          break;
        }
        if (c === 60) {
          // Malformed unclosed closing tag followed by another '<' — resume there monotonically.
          break;
        }
        i++;
      }
      if (!closed) {
        pos = i;
        continue;
      }
      const rawName = xml.slice(lt + 2, i).trim();
      if (rawName.length > 0) {
        handleCloseTag(localTagName(rawName));
      }
      pos = i + 1;
      continue;
    }

    // Opening or self-closing tag <name ...> / <name .../>
    let nameEnd = lt + 1;
    while (nameEnd < len) {
      const c = xml.charCodeAt(nameEnd);
      if (isXmlWhitespace(c) || c === 62 || c === 47 || c === 60) break;
      nameEnd++;
    }

    if (nameEnd === lt + 1) {
      // Stray '<' with no tag name — advance past it monotonically.
      pos = lt + 1;
      continue;
    }

    let i = nameEnd;
    let quote = 0;
    let closed = false;
    while (i < len) {
      const c = xml.charCodeAt(i);
      if (quote !== 0) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 62) {
        // '>'
        closed = true;
        break;
      } else if (c === 60) {
        // Malformed unclosed opening tag followed by another '<' — advance monotonically.
        break;
      }
      i++;
    }

    if (!closed) {
      pos = i;
      continue;
    }

    const selfClosing = i > nameEnd && xml.charCodeAt(i - 1) === 47; // '/'
    const rawName = xml.slice(lt + 1, nameEnd);
    handleOpenTag(localTagName(rawName), selfClosing);
    pos = i + 1;
  }

  const formType = normalizeFormType(rawFormType);
  const isForm990 = formType === '990' || (formType === null && sawIrs990);
  const isForm990Pf = formType === '990-PF' || (formType === null && sawIrs990Pf);

  const functionalExpenses: EfileFunctionalExpenses | null =
    isForm990 && hasFunctionalExpenses
      ? {
          fundraising: feFundraising,
          management_and_general: feManagement,
          program_services: feProgram,
          total: feTotal,
        }
      : null;

  const programExpenseRatio =
    functionalExpenses !== null &&
    functionalExpenses.total !== null &&
    functionalExpenses.total > 0 &&
    functionalExpenses.program_services !== null
      ? Math.round((functionalExpenses.program_services / functionalExpenses.total) * 1000) / 1000
      : null;

  // Deterministic sort: largest total grant first; ES2019+ stable sort preserves XML order on ties.
  grants.sort(
    (a, b) =>
      (b.amount ?? 0) + (b.noncash_amount ?? 0) - ((a.amount ?? 0) + (a.noncash_amount ?? 0)),
  );

  let grantTotals: EfileGrantTotals;
  if (isForm990) {
    let itemizedSum = 0;
    for (const grant of grants) {
      itemizedSum += (grant.amount ?? 0) + (grant.noncash_amount ?? 0);
    }
    grantTotals = {
      domestic_individual_grants_reported: grantsDomIndivReported,
      foreign_grants_reported: grantsForeignReported,
      itemized_amount: itemizedSum,
      reported_amount: grantsDomOrgsReported,
    };
  } else if (isForm990Pf) {
    let itemizedSum = 0;
    for (const grant of grants) {
      itemizedSum += grant.amount ?? 0;
    }
    grantTotals = {
      domestic_individual_grants_reported: null,
      foreign_grants_reported: null,
      itemized_amount: itemizedSum,
      reported_amount: pfGrantsReported,
    };
  } else {
    grantTotals = {
      domestic_individual_grants_reported: null,
      foreign_grants_reported: null,
      itemized_amount: null,
      reported_amount: null,
    };
  }

  const parsed: ParsedEfileReturn = {
    form_type: formType,
    functional_expenses: functionalExpenses,
    grant_totals: grantTotals,
    grants: isForm990 || isForm990Pf ? grants : [],
    object_id: objectId,
    people,
    program_expense_ratio: programExpenseRatio,
    tax_period_end: taxPeriodEnd,
  };

  // Detach all sliced substrings from the multi-MB input XML before caching.
  return structuredClone(parsed);
}

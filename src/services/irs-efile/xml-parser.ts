/**
 * @fileoverview Scoped IRS 990, 990-EZ and 990-PF parser. Read UTF-8 fields directly from the
 * decompressed member so neither a second copy of the XML nor a clone of every row is needed.
 * @module services/irs-efile/xml-parser
 */

import { Buffer } from 'node:buffer';

import { CompensationRow } from './compensation-row.js';
import { GrantRow } from './grant-row.js';
import type {
  EfileFormType,
  EfileFunctionalExpenses,
  EfileGrant,
  EfileGrantTotals,
  EfilePerson,
  ParsedEfileReturn,
} from './types.js';
import { GRANT_SOURCES } from './types.js';
import { parseNumericField } from './xml-fields.js';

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

/** Strip an optional XML namespace prefix (`ns:TagName` -> `TagName`). */
function localTagName(raw: string): string {
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

function isXmlWhitespace(code: number | undefined): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** Missing cash or noncash alone is valid. When both are missing the sum is unknown. */
function addGrant(total: number | null, grant: EfileGrant): number | null {
  if (total === null || (grant.amount === null && grant.noncash_amount === null)) return null;
  return total + (grant.amount ?? 0) + (grant.noncash_amount ?? 0);
}

/**
 * XML delimiters are ASCII and cannot occur inside a UTF-8 continuation sequence. Decode
 * only tag names and selected values, which gives cached strings their own backing storage.
 */
export function parseEfileXml(input: Uint8Array | string, objectId: string): ParsedEfileReturn {
  const xml =
    typeof input === 'string'
      ? Buffer.from(input)
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const len = xml.length;
  let pos = 0;

  // Scope depth counters (O(1) updates, bounded memory regardless of nesting depth).
  let returnHeaderDepth = 0;
  let irs990Depth = 0;
  let irs990EzDepth = 0;
  let irs990PfDepth = 0;
  let scheduleIDepth = 0;
  let scheduleFDepth = 0;

  let feDepth = 0;
  let domOrgsDepth = 0;
  let domIndivDepth = 0;
  let foreignGrantsDepth = 0;
  let futureGrantsDepth = 0;

  let personDepth = 0;
  let personAddrDepth = 0;
  let personBizDepth = 0;
  let currentPerson: CompensationRow | null = null;

  let grantDepth = 0;
  let grantBizDepth = 0;
  let grantUsAddrDepth = 0;
  let grantForeignAddrDepth = 0;
  let currentGrant: GrantRow | null = null;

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
  let ezGrantsReported: number | null = null;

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
      return tag !== 'BusinessNameLine1Txt' && tag !== 'BusinessNameLine2Txt';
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
      return (
        tag === 'RecipientPersonNm' ||
        tag === 'RecipientEIN' ||
        tag === 'Amt' ||
        tag === 'CashGrantAmt' ||
        tag === 'NonCashAssistanceAmt' ||
        tag === 'NonCashAssistanceDesc' ||
        tag === 'DescriptionOfNonCashAsstTxt' ||
        tag === 'ValuationMethodUsedDesc' ||
        tag === 'RegionTxt' ||
        tag === 'RecipientCnt' ||
        tag === 'PurposeOfGrantTxt' ||
        tag === 'GrantOrContributionPurposeTxt' ||
        tag === 'GrantTypeTxt' ||
        tag === 'TypeOfAssistanceTxt'
      );
    }
    if (irs990EzDepth > 0) return tag === 'GrantsAndSimilarAmountsPaidAmt';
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
      if (nonEmpty !== null) currentPerson.fields.set(tag, nonEmpty);
      return;
    }

    if (grantDepth > 0 && currentGrant !== null) {
      if (nonEmpty !== null) currentGrant.fields.set(tag, nonEmpty);
      return;
    }

    if (irs990EzDepth > 0 && tag === 'GrantsAndSimilarAmountsPaidAmt') {
      ezGrantsReported = parseNumericField(nonEmpty);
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
    if (tag === 'IRS990ScheduleF') {
      if (!selfClosing) scheduleFDepth++;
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
    }

    if (
      (irs990Depth > 0 && tag === 'Form990PartVIISectionAGrp') ||
      (irs990EzDepth > 0 && tag === 'OfficerDirectorTrusteeEmplGrp') ||
      (irs990PfDepth > 0 && tag === 'OfficerDirTrstKeyEmplGrp') ||
      ((irs990EzDepth > 0 || irs990PfDepth > 0) && tag === 'CompensationHighestPaidEmplGrp')
    ) {
      if (!selfClosing) {
        currentPerson ??= new CompensationRow(tag);
        personDepth++;
      }
      return;
    }

    if (irs990PfDepth > 0 && tag === 'GrantOrContriApprvForFutGrp') {
      if (!selfClosing) futureGrantsDepth++;
      return;
    }

    if (
      (irs990PfDepth > 0 && futureGrantsDepth === 0 && tag === 'GrantOrContributionPdDurYrGrp') ||
      (scheduleIDepth > 0 &&
        (tag === 'RecipientTable' || tag === 'GrantsOtherAsstToIndivInUSGrp')) ||
      (scheduleFDepth > 0 &&
        (tag === 'GrantsToOrgOutsideUSGrp' || tag === 'ForeignIndividualsGrantsGrp'))
    ) {
      if (!selfClosing) {
        currentGrant ??= new GrantRow(tag);
        if (currentGrant.group === tag) grantDepth++;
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
    if (tag === 'IRS990ScheduleF' && scheduleFDepth > 0) {
      scheduleFDepth--;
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
      if (tag === currentPerson?.group) {
        personDepth--;
        if (personDepth === 0) {
          people.push(currentPerson.finish());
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
      if (tag === currentGrant?.group) {
        grantDepth--;
        if (grantDepth === 0) {
          grants.push(currentGrant.finish());
          currentGrant = null;
          grantBizDepth = 0;
          grantUsAddrDepth = 0;
          grantForeignAddrDepth = 0;
        }
      }
    }
  };

  while (pos < len) {
    const lt = xml.indexOf(60, pos);
    if (lt === -1) break;

    if (lt > pos && activeLeafTag !== null) {
      leafChunks.push(decodeXmlEntities(xml.toString('utf8', pos, lt)));
    }

    if (lt + 1 >= len) break;

    const nextChar = xml[lt + 1];

    // Comment <!-- ... --> or CDATA <![CDATA[ ... ]]> or Declaration <!DOCTYPE ...>
    if (nextChar === 33) {
      // '!'
      if (xml[lt + 2] === 45 && xml[lt + 3] === 45) {
        const end = xml.indexOf('-->', lt + 4);
        if (end === -1) break;
        pos = end + 3;
        continue;
      }
      if (xml.toString('utf8', lt, lt + 9) === '<![CDATA[') {
        const end = xml.indexOf(']]>', lt + 9);
        if (end === -1) break;
        if (activeLeafTag !== null) {
          // CDATA content is literal — never entity-decode.
          leafChunks.push(xml.toString('utf8', lt + 9, end));
        }
        pos = end + 3;
        continue;
      }
      // Declaration (e.g. <!DOCTYPE ... [ ... ]>) — skip monotonically without entity expansion.
      let i = lt + 2;
      let inBracket = false;
      let quote = 0;
      while (i < len) {
        const c = xml[i];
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
        const c = xml[i];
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
      const rawName = xml.toString('utf8', lt + 2, i).trim();
      if (rawName.length > 0) {
        handleCloseTag(localTagName(rawName));
      }
      pos = i + 1;
      continue;
    }

    // Opening or self-closing tag <name ...> / <name .../>
    let nameEnd = lt + 1;
    while (nameEnd < len) {
      const c = xml[nameEnd];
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
      const c = xml[i];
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

    const selfClosing = i > nameEnd && xml[i - 1] === 47; // '/'
    const rawName = xml.toString('utf8', lt + 1, nameEnd);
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

  let itemized: number | null = 0;
  let foreign: number | null = 0;
  let individuals: number | null = 0;
  for (const grant of grants) {
    switch (grant.source) {
      case GRANT_SOURCES.GrantsOtherAsstToIndivInUSGrp:
        individuals = addGrant(individuals, grant);
        break;
      case GRANT_SOURCES.ForeignIndividualsGrantsGrp:
      case GRANT_SOURCES.GrantsToOrgOutsideUSGrp:
        foreign = addGrant(foreign, grant);
        break;
      default:
        itemized = addGrant(itemized, grant);
    }
  }

  const grantTotals: EfileGrantTotals = {
    domestic_individual_grants_reported: isForm990 ? grantsDomIndivReported : null,
    domestic_individual_itemized: isForm990 ? individuals : null,
    foreign_grants_reported: isForm990 ? grantsForeignReported : null,
    foreign_itemized: isForm990 ? foreign : null,
    itemized_amount: isForm990 || isForm990Pf ? itemized : null,
    reported_amount: isForm990
      ? grantsDomOrgsReported
      : isForm990Pf
        ? pfGrantsReported
        : formType === '990-EZ'
          ? ezGrantsReported
          : null,
  };

  return {
    form_type: formType,
    functional_expenses: functionalExpenses,
    grant_totals: grantTotals,
    grants: isForm990 || isForm990Pf ? grants : [],
    object_id: objectId,
    people,
    program_expense_ratio: programExpenseRatio,
    tax_period_end: taxPeriodEnd,
  };
}

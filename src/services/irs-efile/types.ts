/**
 * @fileoverview Shared domain types and constants for the IRS Form 990 e-file XML data layer.
 * @module services/irs-efile/types
 */

/** Allows large itemized 990-PF schedules without raising the compressed range limit. */
export const MAX_UNCOMPRESSED_XML_BYTES = 300 * 1024 * 1024;

/** Normalized IRS Form 990-series type, or an unknown `ReturnTypeCd` value verbatim. */
export type EfileFormType = '990' | '990-EZ' | '990-PF' | (string & {});

/** Form 990 Part IX functional expense totals (`IRS990/TotalFunctionalExpensesGrp`). */
export interface EfileFunctionalExpenses {
  readonly fundraising: number | null;
  readonly management_and_general: number | null;
  readonly program_services: number | null;
  readonly total: number | null;
}

/** Part VII A checkbox names and their display values, in return order. */
export const COMPENSATION_ROLES = {
  IndividualTrusteeOrDirectorInd: 'Individual trustee or director',
  InstitutionalTrusteeInd: 'Institutional trustee',
  OfficerInd: 'Officer',
  KeyEmployeeInd: 'Key employee',
  HighestCompensatedEmployeeInd: 'Highest compensated employee',
  FormerOfcrDirectorTrusteeInd: 'Former',
} as const;

/** Compensation as reported for a person or institutional trustee, without addresses. */
export interface EfilePerson {
  readonly hours_per_week: number | null;
  readonly hours_per_week_related: number | null;
  readonly name: string;
  readonly other_compensation: number | null;
  readonly pay_from_organization: number | null;
  readonly pay_from_related: number | null;
  readonly roles: readonly (typeof COMPENSATION_ROLES)[keyof typeof COMPENSATION_ROLES][] | null;
  readonly title: string | null;
}

/** Reporting table for each grant or grouped assistance row. */
export const GRANT_SOURCES = {
  RecipientTable: 'Form 990 Schedule I Part II',
  GrantsOtherAsstToIndivInUSGrp: 'Form 990 Schedule I Part III',
  GrantsToOrgOutsideUSGrp: 'Form 990 Schedule F Part II',
  ForeignIndividualsGrantsGrp: 'Form 990 Schedule F Part III',
  GrantOrContributionPdDurYrGrp: 'Form 990-PF grants paid',
} as const;

/** No street addresses or postal codes are extracted. */
export interface EfileGrant {
  readonly amount: number | null;
  readonly city: string | null;
  readonly country: string | null;
  readonly noncash_amount: number | null;
  readonly noncash_description: string | null;
  readonly noncash_valuation: string | null;
  readonly purpose: string | null;
  readonly recipient: string;
  readonly recipient_count: number | null;
  readonly recipient_ein: string | null;
  readonly region: string | null;
  readonly source: (typeof GRANT_SOURCES)[keyof typeof GRANT_SOURCES];
  readonly state: string | null;
}

/** Unfiltered totals. A schedule with an unpriced row has no known sum. */
export interface EfileGrantTotals {
  readonly domestic_individual_grants_reported: number | null;
  readonly domestic_individual_itemized: number | null;
  readonly foreign_grants_reported: number | null;
  readonly foreign_itemized: number | null;
  readonly itemized_amount: number | null;
  readonly reported_amount: number | null;
}

/**
 * Parsed subset of a single IRS Form 990-series XML return, cached by `object_id`.
 * Treat cached instances returned by `IrsEfileService` as read-only.
 */
export interface ParsedEfileReturn {
  readonly form_type: EfileFormType | null;
  readonly functional_expenses: EfileFunctionalExpenses | null;
  readonly grant_totals: EfileGrantTotals;
  readonly grants: readonly EfileGrant[];
  readonly object_id: string;
  readonly people: readonly EfilePerson[];
  readonly program_expense_ratio: number | null;
  readonly tax_period_end: string | null;
}

/** Discriminated lookup result returned by `IrsEfileService.getEfileReturn()`. */
export type EfileLookupResult =
  | { readonly filing: ParsedEfileReturn; readonly status: 'found' }
  | { readonly detail: string; readonly status: 'too_large' }
  | { readonly detail: string; readonly status: 'not_found' };

/** A single `.zip` archive discovered on the IRS Form 990 series downloads page. */
export interface IrsArchiveEntry {
  filename: string;
  month: number | null;
  part: string | null;
  url: string;
  year: number;
}

/** Catalog of IRS Form 990 XML ZIP archives parsed from the IRS downloads page. */
export interface IrsArchiveCatalog {
  archives: IrsArchiveEntry[];
}

/** Cached ZIP32/ZIP64 directory metadata for one IRS archive. */
export interface ZipArchiveMeta {
  cdOffset: number;
  cdSize: number;
  etag: string | null;
  firstObjectId: string | null;
  isZip64: boolean;
  lastObjectId: string | null;
  totalEntries: number;
  totalSize: number;
  url: string;
}

/** Parsed Central Directory entry for a single XML member inside an IRS ZIP archive. */
export interface ZipCentralDirEntry {
  compressedSize: number;
  crc32: number;
  filename: string;
  localHeaderOffset: number;
  method: number;
  nameLen: number;
  objectId: string;
  uncompressedSize: number;
  windowEnd: number;
  windowOffset: number;
}

/** Optional dependencies and timing overrides for `IrsEfileService` (primarily for tests). */
export interface IrsEfileServiceOptions {
  /** Custom `fetch` implementation; defaults to `globalThis.fetch` resolved lazily at call time. */
  fetchImpl?: typeof fetch;
  /** Shared wall-clock deadline in milliseconds per uncached lookup; defaults to 30,000. */
  lookupDeadlineMs?: number;
  /** Clock override in epoch milliseconds for deterministic cache TTL testing. */
  now?: () => number;
}

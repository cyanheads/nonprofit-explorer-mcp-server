/**
 * @fileoverview Shared domain types and constants for the IRS Form 990 e-file XML data layer.
 * @module services/irs-efile/types
 */

/** Maximum uncompressed XML size accepted from an IRS archive member (32 MiB). */
export const MAX_UNCOMPRESSED_XML_BYTES = 32 * 1024 * 1024;

/** Normalized IRS Form 990-series type, or an unknown `ReturnTypeCd` value verbatim. */
export type EfileFormType = '990' | '990-EZ' | '990-PF' | (string & {});

/** Form 990 Part IX functional expense totals (`IRS990/TotalFunctionalExpensesGrp`). */
export interface EfileFunctionalExpenses {
  readonly fundraising: number | null;
  readonly management_and_general: number | null;
  readonly program_services: number | null;
  readonly total: number | null;
}

/** Officer, director, trustee, or key employee compensation row from the e-file XML. */
export interface EfilePerson {
  readonly hours_per_week: number | null;
  readonly name: string;
  readonly other_compensation: number | null;
  readonly pay_from_organization: number | null;
  readonly pay_from_related: number | null;
  readonly title: string | null;
}

/**
 * Grant row from Form 990 Schedule I (`RecipientTable`) or Form 990-PF
 * (`GrantOrContributionPdDurYrGrp`). Street addresses and postal codes are never extracted,
 * and individual 990-PF rows omit city, state, and country as well.
 */
export interface EfileGrant {
  readonly amount: number | null;
  readonly city: string | null;
  readonly country: string | null;
  readonly noncash_amount: number | null;
  readonly purpose: string | null;
  readonly recipient: string;
  readonly recipient_ein: string | null;
  readonly state: string | null;
}

/** Summary grant totals extracted from Form 990 Part IX / Schedule I or Form 990-PF Part XIV. */
export interface EfileGrantTotals {
  readonly domestic_individual_grants_reported: number | null;
  readonly foreign_grants_reported: number | null;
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

/**
 * @fileoverview Domain types for the ProPublica Nonprofit Explorer API v2.
 * @module services/nonprofit-explorer/types
 */

// ---------------------------------------------------------------------------
// Raw upstream types — may have absent fields; all optional unless guaranteed
// ---------------------------------------------------------------------------

/** Raw org record from the search results array. */
export interface RawSearchOrg {
  city?: string | null;
  ein: number;
  name?: string;
  ntee_code?: string | null;
  score?: number;
  state?: string | null;
  strein?: string;
  sub_name?: string | null;
  subseccd?: number | null;
}

/**
 * Raw search response envelope.
 *
 * Pagination metadata is present on every shape except the HTTP 400 offset-ceiling
 * response, which carries only `data_source`, `api_version`, and `error`.
 */
export interface RawSearchResponse {
  cur_page?: number;
  data_source?: string;
  /** Upstream failure text — the offset-ceiling response's "Pagination out of range". */
  error?: string;
  num_pages?: number;
  organizations?: RawSearchOrg[];
  /** Zero-indexed offset of the first result on this page. */
  page_offset?: number;
  /** Results per page as applied by the API. */
  per_page?: number;
  total_results?: number;
}

/** Raw filing with extracted financial data. */
export interface RawFiling {
  cmpmininvstret?: number | null;
  compnsatncurrofcr?: number | null;
  compofficers?: number | null;
  contrpdpbks?: number | null;
  direxpns?: number | null;
  distribamt?: number | null;
  dividndsamt?: number | null;
  duesassesmnts?: number | null;
  fairmrktvalamt?: number | null;
  form_type?: string;
  formtype?: number; // 0=990, 1=990-EZ, 2=990-PF
  gnsaleofastothr?: number | null;
  grscontrgifts?: number | null;
  grsincfndrsng?: number | null;
  grsincgaming?: number | null;
  grsprft?: number | null;
  grsprofitbus?: number | null;
  grsrents?: number | null;
  grsrevnuefndrsng?: number | null;
  grsrntsprsnl?: number | null;
  grsrntsreal?: number | null;
  intrstrvnue?: number | null;
  invstmntinc?: number | null;
  lessdirfndrsng?: number | null;
  lessdirgaming?: number | null;
  miscrevtot11e?: number | null;
  netgnls?: number | null;
  netincfndrsng?: number | null;
  netincgaming?: number | null;
  netincsales?: number | null;
  netinvstinc?: number | null;
  netrntlinc?: number | null;
  otherincamt?: number | null;
  othrevnue?: number | null;
  othrinvstinc?: number | null;
  othrsalwages?: number | null;
  payrolltx?: number | null;
  pdf_url?: string | null;
  prgmservrev?: number | null;
  profndraising?: number | null;
  royaltsinc?: number | null;
  tax_prd?: number;
  tax_prd_yr?: number;
  tfundnworth?: number | null;
  totassetsend?: number | null;
  totcntrbgfts?: number | null;
  totcntrbs?: number | null;
  totexcapgn?: number | null;
  totexcapls?: number | null;
  totexpnsexempt?: number | null;
  totfuncexpns?: number | null;
  totliabend?: number | null;
  totnetassetend?: number | null;
  totnetassetsend?: number | null;
  totprgmrevnue?: number | null;
  totrevenue?: number | null;
  txexmptbndsproceeds?: number | null;
  undistribincyr?: number | null;
  undistrinccd?: string | null;
  updated?: string | null;
}

/** Raw PDF-only filing (filings_without_data). */
export interface RawPdfOnlyFiling {
  formtype?: number; // 0=990, 1=990-EZ, 2=990-PF (numeric — same as filings_with_data)
  formtype_str?: string; // "990", "990EZ", "990PF" (human-readable string field)
  pdf_url?: string | null;
  tax_prd?: number;
  tax_prd_yr?: number;
}

/**
 * Raw organization profile from the org endpoint.
 *
 * The `deductibility_code`, `exempt_organization_status_code`, `foundation_code`, and
 * `tax_period` fields come from the IRS Exempt Organizations Business Master File, not
 * from an extracted Form 990 — their code tables are documented in the IRS EO BMF
 * layout (https://www.irs.gov/pub/foia/ig/tege/eo-info.pdf).
 */
export interface RawOrganization {
  address?: string | null;
  affiliation_code?: number | null;
  asset_amount?: number | null;
  city?: string | null;
  /**
   * ProPublica's BMF provenance marker (e.g., `"current_2026_12_18"`, `"pre_2025_08_14"`, or
   * `"xml_backfill"`). Distinct from top-level `RawOrgResponse.data_source` attribution text.
   */
  data_source?: string | null;
  /** IRS BMF deductibility of contributions: 1 = yes, 2 = no, 4 = yes by treaty. */
  deductibility_code?: number | null;
  ein?: number;
  /** IRS BMF exemption status: 1 = unconditional, 2 = conditional, 12 and 25 are trusts/terminations. */
  exempt_organization_status_code?: number | null;
  exemption_number?: number | null;
  filing_requirement_code?: number | null;
  filings_with_data?: RawFiling[];
  filings_without_data?: RawPdfOnlyFiling[];
  /** IRS BMF foundation classification: 2–4 are private foundations, 10–25 are public charities. */
  foundation_code?: number | null;
  id?: number;
  income_amount?: number | null;
  /** Organization-level handle for ProPublica’s newest rendered e-file. */
  latest_object_id?: string | null;
  name?: string;
  ntee_code?: string | null;
  pf_filing_requirement_code?: number | null;
  revenue_amount?: number | null;
  ruling_date?: string | null;
  /** IRS BMF secondary name line (SORT_NAME) — an internal sort key, not an alternate org name. */
  sort_name?: string | null;
  state?: string | null;
  strein?: string;
  subsection_code?: number | null;
  /** Tax period of the latest return recorded in the BMF; often newer than the latest extracted 990. */
  tax_period?: string | null;
  zipcode?: string | null;
}

/** Raw org endpoint response envelope. */
export interface RawOrgResponse {
  data_source?: string;
  filings_with_data?: RawFiling[];
  filings_without_data?: RawPdfOnlyFiling[];
  organization?: RawOrganization;
}

// ---------------------------------------------------------------------------
// Search params
// ---------------------------------------------------------------------------

export interface SearchParams {
  ntee_category?: string | undefined;
  page: number;
  query: string;
  state?: string | undefined;
  subsection_code?: string | undefined;
}

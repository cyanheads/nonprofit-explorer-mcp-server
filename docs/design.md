# Nonprofit Explorer MCP Server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `nonprofit_search_organizations` | Search 1.8M+ tax-exempt orgs by name/keyword with optional state, NTEE sector, and 501(c) type filters. Returns EINs for use with other tools. | `query`, `state`, `ntee_category`, `subsection_code`, `page` | `readOnlyHint: true` |
| `nonprofit_get_organization` | Profile by EIN: legal identity, IRS classification and BMF currency, filing requirements, newest-return metadata, latest extracted snapshot, and opt-in newest e-file functional expenses and compensation, roles and hours. | `ein`, `include_return_detail` | `readOnlyHint: true, idempotentHint: true` |
| `nonprofit_get_filings` | Form 990 history with financials, fundraising figures, executive compensation, and source PDF links. | `ein`, `from_year`, `to_year` | `readOnlyHint: true, idempotentHint: true` |
| `nonprofit_get_grants` | Grants and grouped assistance from the newest Form 990 or 990-PF, or the 990-EZ grant total. | `ein`, `recipient`, `purpose`, `limit`, `offset` | `readOnlyHint: true, idempotentHint: true` |

### Resources

The published `nonprofit-explorer-guide` supplies diligence and comparison gates through the framework's skill resources. Organization and filing data remain on the tool surface.

### Prompts

None. The tool surface is data-oriented; no recurring interaction pattern warrants a prompt template.

---

## Overview

Wraps the [ProPublica Nonprofit Explorer API](https://projects.propublica.org/nonprofits/api/v2/) (keyless, read-only REST) to expose IRS Form 990 financial data on 1.8M+ tax-exempt organizations. Targets journalists, donors, grant-seekers, researchers, and watchdogs running due-diligence queries like "is this org still tax-exempt and are donations deductible?", "how has its revenue moved over the last five years?", or "what does the CEO earn?"

Two upstream endpoints:
- `GET /search.json` — full-text org search with state/NTEE/subsection filters
- `GET /organizations/{ein}.json` — full org profile + all filings

The profile and filing history link to source PDFs where available. Figures come from the extract. For 990-PF investment income, the server adds interest and dividends only when both components exist. Missing figures remain null. For current exemption and deductibility questions, [check the IRS record](./current-eligibility-verification.md).

---

## Requirements

- Keyless — no API key, no auth header required
- Read-only throughout; no mutations exist in the API
- Rate-limit: ProPublica asks for courtesy limits (no documented ceiling); the service retries transient failures with exponential backoff
- Data lags 1–2 years (990s are filed annually, IRS processing takes additional time) — filing year surfaces prominently in every financial figure
- EIN is the primary key; search is the discovery path (no bulk listing)
- Pagination: 25 results per page, zero-indexed `page` parameter, up to `num_pages` pages

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `nonprofit-explorer-service` | ProPublica Nonprofit Explorer API v2 | All four tools |
| `irs-efile-service` | IRS Form 990 XML e-file downloads (`apps.irs.gov`) via HTTP byte ranges + three-tier `BoundedCache` | `nonprofit_get_organization` (`include_return_detail: true`), `nonprofit_get_grants` |

Two services: all four tools share `nonprofit-explorer-service`'s single HTTP client and retry boundary, while `nonprofit_get_organization` (`include_return_detail: true`) and `nonprofit_get_grants` also share `irs-efile-service`'s byte-range ZIP reader and three-tier `BoundedCache`. No auth state to manage.

The parsed-return cache holds up to 320 MiB by estimated size, at most 192 MiB per entry. A separate 300 MiB budget covers concurrent member reads through parsing. Each reservation uses the larger of the compressed and uncompressed sizes. Admission follows arrival order so a large filing cannot starve. The 33 MiB compressed limit bounds downloads independently of the 300 MiB XML limit. Both checks precede member download. An oversized return gives grants callers a non-retryable `efile_too_large` and profile callers a notice. Both point to the filing.

**Service methods:**
- `search(params)` → raw search response
- `getOrganization(ein)` → raw org + filings response

**Resilience:**
- Retry boundary: full fetch + parse pipeline
- Backoff: 500ms base, exponential, 3 retries (API is stable; 500s are rare transient errors)
- Each attempt covers fetch and body reading within 15 seconds. A total deadline retains the existing maximum retry envelope: four attempts plus all three maximum jittered backoffs (64,375 ms). Caller cancellation propagates unchanged; attempt expiry is `timeout`, and total expiry is `retry_deadline_exceeded`, both with code `Timeout` and recovery to retry later
- Service-authored error data and debug metadata omit request URLs. Network failures expose a stable message and retain the original exception only as the internal cause. Search handler query echo remains intentional
- HTML 500 responses (the API returns `text/html` for server errors) → classify as transient `ServiceUnavailable`, not `SerializationError`
- `pdf_url: null` is valid (not a fetch error); the field is simply absent for some IRS batches
- Deterministic failures carry `retryable: false` so `withRetry` fails fast instead of burning the budget on a request that can never succeed
- Every service throw sets `data.reason` and nothing else recovery-related. The framework fills `data.recovery.hint` from the calling tool's own `errors[]` entry for that reason, so one shared service method (`getOrganization`) returns each caller's own `not_found` wording on both surfaces.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| _(none)_ | — | API is keyless; no env vars needed |

The framework's `OTEL_*` and transport vars still apply as always.

---

## Implementation Order

1. Service: `src/services/nonprofit-explorer/nonprofit-explorer-service.ts`
2. `nonprofit_search_organizations` tool (no deps beyond service)
3. `nonprofit_get_organization` tool
4. `nonprofit_get_filings` tool (needs org profile for formtype context)
5. Service: `src/services/irs-efile/irs-efile-service.ts` (shared byte-range ZIP reader, Deflate64 decoder, linear XML parser, and three-tier `BoundedCache`)
6. `nonprofit_get_organization` opt-in `include_return_detail` and `nonprofit_get_grants` tool

Each step is independently testable.

---

## Tool Specifications

### `nonprofit_search_organizations`

**Purpose:** Find tax-exempt orgs by name/keyword, optionally filtered by US state, NTEE major sector, or 501(c) subsection type. Always the first step — other tools require an EIN, which this produces.

**Upstream call:** `GET /search.json?q=...&state%5Bid%5D=...&ntee%5Bid%5D=...&c_code%5Bid%5D=...&page=...`

**Input schema:**

```ts
z.object({
  query: z.string().describe(
    'Keyword search string. Searched against org name, the secondary name line, and city in order of relevance. ' +
    'Use +opera +seattle for terms across name and city. For a statewide search, use the quoted phrase "food bank" with state WA. Use -dental to exclude a term. ' +
    'Empty string returns all orgs within the active filters.'
  ),
  state: z.string().optional().describe(
    'US state or territory name or postal code, including military codes and ZZ for foreign entities. Blank leaves the filter unset. Nonblank values are normalized to a postal code or rejected. Filters headquarters.'
  ),
  ntee_category: z.string().regex(/^(?:10|[1-9]|[A-Za-z](?:[0-9][A-Za-z0-9]{1,2})?)$/).optional(),
  subsection_code: z.enum([
    '2','3','4','5','6','7','8','9','10','11','12','13','14','15',
    '16','17','18','19','21','22','23','25','26','27','28','92',
  ]).optional().describe(
    '501(c) subsection code. "3" = charitable/religious/educational organization (most common — includes both public charities and private foundations; nonprofit_get_organization returns foundation_type to tell them apart), ' +
    '"4" = social welfare org, "6" = business league/trade association, ' +
    '"92" = 4947(a)(1) nonexempt charitable trust. Filters by tax status, not sector.'
  ),
  page: z.number().int().min(0).default(0).describe(
    'Zero-indexed page number. 25 results per page. Total pages is in the response. ' +
    'Increment to paginate large result sets.'
  ),
})
```

**Output shape:**

```ts
{
  total_results: number;          // Total matching orgs (up to 10000 per API)
  num_pages: number;              // Total pages (total_results / 25, ceiling); last valid page is num_pages - 1
  cur_page: number;               // Current page (zero-indexed)
  per_page: number;               // Results per page applied by the API (25)
  page_offset: number;            // Zero-indexed offset of the first result on this page
  organizations: Array<{
    ein: number;                  // Employer Identification Number — use with other tools
    strein: string;               // EIN in "XX-XXXXXXX" format (preserves leading zeros)
    name: string;                 // Legal org name per IRS
    sub_name: string | null;      // Upstream legal name with an optional secondary line; can repeat name
    city: string | null;
    state: string | null;         // Two-letter abbreviation
    ntee_code: string | null;     // Full NTEE code (e.g. "E210") — more specific than the filter
    subseccd: number | null;      // 501(c) subsection code
    score: number;                // Relevance score (higher = better match)
  }>;
  // Active filters echoed back — state names and NTEE letters use the upstream codes actually sent
  active_filters: {
    query: string;
    state: string | null;
    ntee_category: string | null;
    subsection_code: string | null;
  };
  data_source: string;            // ProPublica attribution text
}
```

**Enrichment:**

```ts
enrichment: {
  notice: z.string().optional().describe(
    'Present when the response needs a caveat the domain fields cannot carry: a page that ' +
    'returned no organizations, a total_results sitting on the API result ceiling, or both.'
  ),
}
```

An empty page is a *successful* search, never an error, and `total_results` (not the HTTP status) says which kind: zero means nothing matched, nonzero means the requested page is past `num_pages`. The two cases route the agent differently — relax the query vs. re-request an in-range page — so each gets its own notice text.

A third condition rides the same notice: `total_results === 10000` is ProPublica's ceiling, not a count (Decision 7). Carrying that only in `format()` left it invisible to `structuredContent` clients, which saw a bare `10000` with nothing marking it as saturated. It co-occurs with either empty-page cause, and `ctx.enrich.notice` is last-wins, so all applicable segments compose into one string emitted by one call — a second call would silently drop everything before it. `format()` does not repeat the cap caveat (the trailer already carries it) but does mark a past-the-end page inline, so a client reading `content[]` top to bottom does not hit `Page 245 of 245 pages` as an unexplained contradiction before reaching the trailer.

**Error contract:**

```ts
errors: [
  {
    reason: 'invalid_state',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A nonblank state filter is not a recognized state or territory name, postal code, military postal code, or ZZ for foreign entities',
    recovery: 'Pass a state or territory name such as Washington or Puerto Rico, or a postal code such as WA, NY, or PR; use ZZ for foreign-address organizations, or omit state to search nationally.',
  },
  {
    reason: 'pagination_ceiling',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The requested page is at or beyond ProPublica\'s 10,000-result offset ceiling',
    retryable: false,
    recovery: 'Narrow the result set with the state, ntee_category, or subsection_code filters or a more specific query, then request a page below 400.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'ProPublica API returns a 500 or network error',
    retryable: true,
    recovery: 'Wait a moment and retry. ProPublica\'s API is keyless and generally stable.',
  },
]
```

**Annotations:** `readOnlyHint: true`

---

### `nonprofit_get_organization`

**Purpose:** Full profile by EIN: legal identity, IRS classification and filing requirements, newest-return metadata, the latest extracted financial snapshot, and optional functional expenses and compensation from the newest e-file. Requires an EIN — use `nonprofit_search_organizations` first if you only have a name.

**Upstream call:** `GET /organizations/{ein}.json`

All three EIN lookups (`nonprofit_get_organization`, `nonprofit_get_filings`, and `nonprofit_get_grants`) share [einInput](../src/mcp-server/tools/ein-input.ts). Positive integers pass through. Nine-digit strings accept one optional hyphen or whitespace character after the first two digits and surrounding whitespace. Validation precedes conversion so an extra separator fails before any lookup. ProPublica uses the integer as its key. The formatted `strein` retains leading zeros.

```ts
z.object({
  ein: einInput,
  include_return_detail: z.boolean().default(false),
})
```

**Output shape:**

```ts
{
  ein: number;
  strein: string;                 // "XX-XXXXXXX" format
  name: string;
  sort_name: string | null;       // IRS BMF secondary name line (SORT_NAME) — an internal sort key, not an alternate org name
  address: string | null;
  city: string | null;
  state: string | null;
  zipcode: string | null;
  ntee_code: string | null;       // e.g., "E210" — health hospital
  subsection_code: number | null; // 501(c) subsection
  ruling_date: string | null;     // IRS recognition month, represented as YYYY-MM-01
  asset_amount: number | null;    // End-of-year book assets for bmf_tax_period
  income_amount: number | null;   // Computed gross receipts for bmf_tax_period, using the IRS calculation for the form
  revenue_amount: number | null;  // BMF total revenue for Form 990 or 990-EZ
  // IRS BMF classification, decoded as "<code> — <meaning>" (see Decision 11)
  deductible: string | null;      // deductibility_code — 1 deductible, 2 not, 4 by treaty
  exempt_status: string | null;   // exempt_organization_status_code — 1 is unconditional exemption
  foundation_type: string | null; // foundation_code — public charity (10–25) vs private foundation (2–4); 0 and 9 are neither
  filing_requirement: string | null; // IRS filing_requirement_code, raw code and decoded meaning
  pf_filing_requirement: string | null; // IRS pf_filing_requirement_code
  affiliation: string | null;    // IRS affiliation_code; does not establish group-return inclusion
  group_exemption_number: number | null; // exemption_number; zero means none assigned
  bmf_tax_period: string | null;  // Month ending the BMF return period, represented as YYYY-MM-01
  bmf_data_source: string | null; // Raw organization.data_source tag ("current_YYYY_MM_DD", "pre_YYYY_MM_DD", "xml_backfill", etc.)
  bmf_date: string | null;        // Calendar-validated YYYY-MM-DD parsed from current_* or pre_* (cutoff date for pre_*)
  in_current_bmf: boolean | null; // true for current_*, false for pre_* (departure caveat on both surfaces), null for xml_backfill/unknown/missing
  latest_object_id: string | null; // Exact IRS e-file object identifier supplied by ProPublica
  latest_full_text_url: string | null; // Check the period in this viewer before using it for a historical return
  latest_return: {
    tax_prd_yr: number | null;
    tax_prd: number | null;
    form_type: string | null;    // Known labels normalized; unknown labels preserved
    pdf_url: string | null;
  } | null;                     // Newest across extracted and PDF-only histories
  // Latest extracted snapshot (null if no filings_with_data)
  latest_filing: {
    tax_prd_yr: number;           // Fiscal year (e.g., 2023) — NOT the current year; data lags 1-2 years
    form_type: '990' | '990-EZ' | '990-PF';
    total_revenue: number | null;
    total_expenses: number | null;
    total_assets: number | null;
    total_liabilities: number | null;
    net_assets: number | null;    // totnetassetend (990), totnetassetsend (990-EZ), tfundnworth (990-PF)
    pdf_url: string | null;       // Source Form 990 PDF (may be null for some IRS batches)
  } | null;
  newest_efile?: {                // Present only when include_return_detail: true; null with composed notice if unavailable
    object_id: string;
    tax_period_end: string | null;
    form_type: string | null;
    functional_expenses: {
      total: number | null;
      program_services: number | null;
      management_and_general: number | null;
      fundraising: number | null;
    } | null;                     // Form 990 TotalFunctionalExpensesGrp; null on 990-EZ / 990-PF
    program_expense_ratio: number | null; // 3-decimal ratio when total > 0 and program_services present
    people: Array<{
      name: string;
      title: string | null;
      roles: string[] | null;          // Checked 990 Part VII A positions or an explicit highest-paid employee table
      hours_per_week: number | null;
      hours_per_week_related: number | null; // Form 990 only, independent of related pay
      pay_from_organization: number | null;
      pay_from_related: number | null;    // Form 990 only; null on 990-EZ and 990-PF
      other_compensation: number | null;
    }>;
  } | null;
  filing_count: number;           // Total filings_with_data count (for context)
  filing_count_pdf_only: number;  // Total filings_without_data count; no financial snapshot inferred
  data_source: string;            // Top-level response.data_source attribution (plus IRS Form 990 e-file XML credit when newest_efile is populated); distinct from organization.data_source (surfaced in bmf_data_source)
  propublica_url: string;         // Constructed link: https://projects.propublica.org/nonprofits/organizations/{ein}
}
```

Use the checkboxes in Form 990 Part VII A, never the title, to identify roles. A director in a job title need not serve on the board. The separate `CompensationHighestPaidEmplGrp` on 990-EZ and 990-PF identifies highest-paid employees without assigning a role to the other rows. Keep each table's hours and benefits columns distinct. Addresses and independent contractors stay out of `people`.

**Error contract:**

```ts
errors: [
  {
    reason: 'not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'HTTP 404 with error body, or HTTP 200 with id=0, or HTTP 200 with "Unknown Organization" and all fields null — EIN has no real record',
    recovery: 'Search by name with nonprofit_search_organizations and check the legal name and location before using the returned EIN.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'ProPublica API returns a non-JSON body (HTML 500) or network error',
    retryable: true,
    recovery: 'Wait a moment and retry.',
  },
]
```

**Implementation note:** The API has three not-found patterns — all must be classified as `not_found`:
1. **HTTP 404 + `{"error": "Organization not found"}`** — EIN is a valid numeric format but not in the database (e.g., EIN 100000001). This is the primary not-found case.
2. **HTTP 200 + `id: 0, name: "Unknown Organization"`, all org fields null** — non-numeric or malformed EIN path segment (e.g., `/organizations/abc.json`).
3. **HTTP 200 + `id: <requested_ein>, name: "Unknown Organization"`, all org fields null, `filings_with_data: []`** — the EIN is recognized as a placeholder/dummy EIN (e.g., 999999999) or exists only as an artifact in the system. Detect by: `organization.name === "Unknown Organization"` AND all address/classification fields null. Note: a real sparse org (EIN in BMF but no 990 data) will have `name` set to the org name, not "Unknown Organization" — that is a successful lookup with an empty filing list, not `not_found`.

**Annotations:** `readOnlyHint: true, idempotentHint: true`

---

### `nonprofit_get_filings`

**Purpose:** Form 990 history, optionally restricted by inclusive fiscal-year bounds, for trend analysis, diligence, and access to source documents. Both arrays are ordered by full tax period descending; same-period returns remain present without implying amendment precedence.

**Upstream call:** `GET /organizations/{ein}.json` (same as `nonprofit_get_organization`; reuses the org endpoint; both arrays are in the same response)

**Input schema:**

```ts
z.object({
  ein: einInput,
  from_year: z.number().int().min(1000).max(9999).optional(),
  to_year: z.number().int().min(1000).max(9999).optional(),
})
```

**Output shape:**

```ts
{
  ein: number;
  name: string;
  strein: string;           // Formatted EIN, including leading zeros
  from_year: number | null; // Applied inclusive bound; null means unbounded
  to_year: number | null;   // Applied inclusive bound; null means unbounded
  filings: Array<{
    tax_prd_yr: number;           // Fiscal year — NOT the filing date; always show this prominently
    tax_prd: number;              // YYYYMM (month fiscal year ended, e.g., 202306 = June 2023 FY)
    form_type: '990' | '990-EZ' | '990-PF';
    form_type_note?: string;      // Missing or unrecognized form code. The legacy 990 label is a fallback.
    pdf_url: string | null;       // Source Form 990 PDF — null for some IRS processing batches
    updated: string | null;       // ISO datetime ProPublica last updated this record
    // Core financials
    total_revenue: number | null;
    total_expenses: number | null;
    total_assets: number | null;
    total_liabilities: number | null;
    net_assets: number | null;    // totnetassetend (990), totnetassetsend (990-EZ), tfundnworth (990-PF)
    contributions_and_grants: number | null;  // totcntrbgfts (990), totcntrbs (990-EZ), grscontrgifts (990-PF)
    program_service_revenue: number | null;   // totprgmrevnue (990), prgmservrev (990-EZ), null (990-PF)
    investment_income: number | null;         // invstmntinc (990), othrinvstinc (990-EZ), intrstrvnue + dividndsamt (990-PF, both required)
    tax_exempt_bond_investment_income: number | null; // 990 txexmptbndsproceeds, VIII 4
    royalties: number | null;                // 990 royaltsinc, VIII 5
    gross_rents: number | null;             // 990 VIII 6a grsrntsreal + grsrntsprsnl (both required) or PF I 5a grsrents
    net_rental_income: number | null;        // 990 netrntlinc VIII 6d; unextracted on 990-PF (Part I 5b; distinct from gross grsrents); inapplicable to 990-EZ
    net_gain_from_asset_sales: number | null; // 990 netgnls VIII 7d, EZ gnsaleofastothr I 5c, PF totexcapgn/totexcapls I 6a col (a)
    gaming_gross: number | null;             // grsincgaming, 990 VIII 9a or EZ I 6a
    gaming_direct_expenses: number | null;   // 990 lessdirgaming, VIII 9b
    gaming_net: number | null;               // 990 netincgaming, VIII 9c
    net_inventory_sales: number | null;      // 990 netincsales VIII 10c, EZ grsprft I 7c, PF grsprofitbus I 10c col (a)
    membership_dues: number | null;          // EZ duesassesmnts, I 3
    other_revenue: number | null;            // 990 miscrevtot11e VIII 11e, EZ othrevnue I 8, PF otherincamt I 11 col (a)
    other_salaries_and_wages: number | null;  // 990 othrsalwages IX 7A; unextracted on 990-PF (Part I 14); inapplicable to 990-EZ
    payroll_taxes: number | null;             // 990 payrolltx, IX 10A
    professional_fundraising_fees: number | null; // 990 profndraising, IX 11eA
    fundraising_events_gross: number | null;  // 990 grsincfndrsng VIII 8a; EZ grsrevnuefndrsng I 6b
    fundraising_events_direct_expenses: number | null; // 990 lessdirfndrsng, VIII 8b
    fundraising_events_net: number | null;    // 990 netincfndrsng, VIII 8c
    gaming_and_fundraising_direct_expenses: number | null; // EZ direxpns, I 6c
    gaming_and_fundraising_net: number | null; // EZ netincfndrsng, I 6d
    grants_paid: number | null;               // 990-PF contrpdpbks, Part I line 25 column (a)
    charitable_disbursements: number | null;  // 990-PF totexpnsexempt, I 26(d), cash basis
    minimum_investment_return: number | null; // 990-PF cmpmininvstret, IX 6 / X 6 (older)
    distributable_amount: number | null;      // 990-PF distribamt, X 7 / XI 7 (older), required amount
    undistributed_income: number | null;      // 990-PF undistribincyr, XII 6f / XIII 6f (older)
    prior_years_undistributed_income: boolean | null; // 990-PF undistrinccd, VI-B 2a / VII-B 2a (older)
    fair_market_value_assets: number | null;   // 990-PF fairmrktvalamt, header Item I
    net_investment_income: number | null;      // 990-PF netinvstinc, Part I line 27b
    // Program expense ratio — always null against ProPublica (see Decision 3)
    // The shape is retained for a future source that reports the Part IX allocation
    program_expense_ratio: {
      ratio: number | null;              // 0.0–1.0
      program_expenses: number | null;   // Part IX column (B), line 25
      total_expenses: number | null;     // Part IX column (A) (= totfuncexpns)
      management_compensation: number | null;  // compnsatncurrofcr (officer/director comp)
      other_salaries: number | null;           // othrsalwages
      fundraising_expenses: number | null;     // profndraising (professional fundraising fees)
      note: string;  // Source of the functional allocation
    } | null;
    // Executive compensation — always present; 990-EZ has no extracted source
    executive_compensation: {
      amount: number | null;
      field_name: string | null; // compnsatncurrofcr (990), compofficers (PF), null (EZ)
      form_type: '990' | '990-EZ' | '990-PF';  // Which form this came from
      note: string;        // e.g., "990: total compensation of current officers, directors, trustees, key employees"
    };
  }>;
  // Filings with PDF links only (no extracted financial data)
  filings_pdf_only: Array<{
    tax_prd_yr: number;
    tax_prd: number | null; // Full period, retained to distinguish same-year returns
    form_type_str: string;  // "990", "990EZ", "990PF"
    pdf_url: string | null;
  }>;
  total_filings_with_data: number; // Unfiltered count
  total_filings_pdf_only: number;  // Unfiltered count
  years_with_data: { earliest: number; latest: number } | null;
  years_pdf_only: { earliest: number; latest: number } | null;
  data_source: string;            // Top-level response.data_source (ProPublica + IRS attribution text)
  propublica_url: string;
}
```

**Selection and enrichment:**

Year bounds apply to `tax_prd_yr` in both collections and are echoed with null for omitted bounds. Reversed bounds are a validation error with recovery guidance. Counts describe the complete upstream history; selected arrays describe the requested interval. A selected interval with no returns succeeds and is distinguished from an entirely absent history.

For a real organization with no returns in either upstream array, both tools share a notice derived from IRS BMF filing requirements. Code 02 supports a 990-N explanation; code 06 identifies the church exemption, and code 13 retains the published religious-organization exemption. Unknown codes and missing values remain distinct. Affiliation and group exemption alone do not establish inclusion in a group return. The notice contextualizes availability without asserting why a particular filing is missing, noncompliance, or that the organization never filed.

Per-form notes render once with explicit scope. Each filing retains its financial values, source fields, null meanings and links. The server preserves reported totals even when extracted lines do not reconcile. Form 990-EZ lines 6a and 6b give separate gross amounts for gaming and events. Lines 6c and 6d combine them, so neither activity’s net can be isolated.

The [2021 Form 990-PF](https://www.irs.gov/pub/irs-prior/f990pf--2021.pdf) uses the newer numbering while the [2021 SOI dictionary](https://www.irs.gov/pub/irs-soi/21eofinextractdoc.xlsx) still uses the [older layout](https://www.irs.gov/pub/irs-prior/f990pf--2020.pdf). Cite both layouts because the tax period alone cannot establish which applies. Only `Y` and `N` establish the prior-years flag. Keep grants per books separate from cash disbursements and the required amount. The extract cannot establish payout compliance.

**Error contract:**

```ts
errors: [
  {
    reason: 'not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'No organization exists for the given EIN',
    recovery: 'Search by name with nonprofit_search_organizations and check the legal name and location before using the returned EIN.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'ProPublica API returns a non-JSON body or network error',
    retryable: true,
    recovery: 'Wait a moment and retry.',
  },
]
```

`not_found` stays an error: an EIN that resolves to no organization at all is a genuine failure to answer.

**Program expense ratio:**

`program_expense_ratio` stays null on every historical filing extract. For the newest Form 990 e-file, call `nonprofit_get_organization` with `include_return_detail: true` (after verifying its period); for earlier years, read Part IX of that period's Form 990 PDF. Each filing keeps its own PDF link. The organization-level viewer identifies its own reporting period.

**Executive compensation field mapping:**
- `formtype: 0` (990): `compnsatncurrofcr` — total compensation of current officers, directors, trustees, and key employees
- `formtype: 1` (990-EZ): amount and field name are null; compensation is not extracted. Read Part IV of the PDF
- `formtype: 2` (990-PF): `compofficers` — compensation of officers, directors, trustees

Both `field_name` and a plain-English `note` are included in the output so downstream consumers (and the source PDF) can verify the figure.

**Annotations:** `readOnlyHint: true, idempotentHint: true`

---

### `nonprofit_get_grants`

Each call resolves `latest_object_id` with ProPublica. While that return is cached, subsequent pages and profile detail need no new IRS requests. The cache key is the object ID because an EIN can acquire a new filing between calls.

| Form | Rows | Reconciliation |
|---|---|---|
| 990 | Domestic organizations and governments on Schedule I Part II | Compare `itemized_amount` for these rows alone to Part IX line 1. |
| 990 | Domestic individuals on Schedule I Part III | Compare grouped assistance to Part IX line 2. |
| 990 | Foreign assistance on Schedule F Parts II and III | Compare the combined amount to Part IX line 3. |
| 990-PF | `GrantOrContributionPdDurYrGrp` | Compare paid grants to line 3a (Part XIV, formerly XV). Exclude future approvals. |
| 990-EZ | None | Read `GrantsAndSimilarAmountsPaidAmt` (Part I line 10) as `reported_amount`. Schedule O is narrative and may name recipients. |

Each row identifies its `source`. Individual assistance tables map the assistance type to `purpose` and carry `recipient_count` when available. A group is one row regardless of headcount. Preserve `region`, `noncash_description` and `noncash_valuation` where reported. A row missing both amounts makes its table's sum unknown. Compare totals before filtering.

Sort by combined amount descending in stable XML order. Match `recipient` against actual names and `purpose` against purposes or assistance types. Both filters ignore case and blanks. Slice the matches by zero-based `offset` and positive `limit` (default 50, clamp above 3,000 with notice). The next offset advances by the returned row count.

Keep the reported city, state or province, and country on 990-PF rows. The `RecipientPersonNm` element can hold a charity or an individual. Neither name field determines whether to omit the locality. Never read street addresses or postal codes.

**Annotations:** `readOnlyHint: true, idempotentHint: true`

---

## Domain Mapping

| Noun | Operations | Endpoint |
|:-----|:-----------|:---------|
| Organization | search by keyword/filters | `GET /search.json` |
| Organization | get profile by EIN (+ optional newest e-file detail) | `GET /organizations/{ein}.json` (+ IRS byte-range XML) |
| Filing | list all filings for org | `GET /organizations/{ein}.json` (nested) |
| Grant | list itemized grants from newest e-file | `GET /organizations/{ein}.json` + IRS byte-range XML |

ProPublica has two endpoints. Each call to `nonprofit_get_organization`, `nonprofit_get_filings` or `nonprofit_get_grants` makes its own lookup against the same organization endpoint and reads the part it needs.

---

## Design Decisions

**1. Separate profile, history and grant lookups**
Callers can request current profile data, historical extracts or itemized grants independently. Only grant queries and opt-in profile detail need the IRS XML service.

**2. Normalize NTEE letters to upstream groups**
The upstream `ntee[id]` accepts numbered groups. A full code such as `K31` selects the same group as its initial letter. The request and echoed filter use A→1, B→2, C–D→3, E–H→4, I–P→5, Q→6, R–W→7, X→8, Y→9, Z→10. Compare individual `ntee_code` values for narrower peer sets.

**3. Program expense ratio: not derivable, so not derived**
`program_expense_ratio` is `null` on every filing. `totfuncexpns` is Form 990 Part IX column (A); the program-service total is column (B), line 25 — a separately allocated column ProPublica does not return. Part IX allocates *every* expense line (occupancy, professional fees, travel, IT, insurance, depreciation, …) across program, management, and fundraising, so subtracting officer compensation, other wages, and professional fundraising fees from the column (A) total cannot reconstruct it. A live pull of the fullest filing shape the API returns (67 fields) has all three subtrahends populated and still carries no program-service figure, so the gap is structural rather than a sparse-input problem — and on a 990-EZ, which has no Part IX allocation at all, the three fields are absent entirely and the residual reported a 100% program ratio.

The field and its nested shape are retained (nullable) so a future multi-year source that reports the real allocation can populate them without a schema change. The independently sourced figures — total expenses, revenue breakdown, executive compensation, PDF link — are unaffected. For the newest Form 990 e-file only, `nonprofit_get_organization({ include_return_detail: true })` parses Part IX from the IRS e-file XML via `irs-efile-service` and populates `newest_efile.functional_expenses` and `newest_efile.program_expense_ratio`; historical multi-year XML/PDF parsing in `nonprofit_get_filings` remains out of scope.

**4. Form type differences handled explicitly**
990 (`formtype: 0`), 990-EZ (`formtype: 1`), and 990-PF (`formtype: 2`) have different field sets, selected independently for each filing. Net assets use `totnetassetend` / `totnetassetsend` / `tfundnworth`; contributions use `totcntrbgfts` / `totcntrbs` / `grscontrgifts`; program revenue uses `totprgmrevnue` / `prgmservrev` / null. Investment income uses `invstmntinc` / `othrinvstinc` / the sum of `intrstrvnue` and `dividndsamt`. The PF sum is Part I column (a) lines 3–4, savings interest plus dividends and securities interest, excluding capital gains, rents, and net investment income; both operands must exist. On 990-PF, `net_gain_from_asset_sales` maps from mutually exclusive signed `totexcapgn` / `totexcapls` (Part I 6a col (a)), `net_inventory_sales` from `grsprofitbus` (Part I 10c col (a)), and `other_revenue` from `otherincamt` (Part I 11 col (a)), while `net_rental_income` (Part I 5b; distinct from gross `grsrents`) and `other_salaries_and_wages` (Part I 14) stay null and render `"Not extracted"`. PF grants paid and required distributable amount remain distinct, with no compliance inference. Executive compensation uses `compnsatncurrofcr` for 990 and `compofficers` for 990-PF; 990-EZ has no extracted compensation source. Missing amounts stay null; reported zero and negative net income remain intact.

**5. EIN not-found detection requires three checks**
Live probing reveals three distinct patterns — all must be treated as `not_found`:
- HTTP 404 + `{"error": "Organization not found"}` — EIN is a valid numeric format but not in the database
- HTTP 200 + `{"id": 0, "name": "Unknown Organization"}` — non-numeric or malformed EIN path segment (e.g., `/organizations/abc.json`)
- HTTP 200 + `{"id": <requested_ein>, "name": "Unknown Organization"}` with all org fields null — placeholder/dummy EIN (e.g., 999999999) that exists as an artifact but is not a real organization

Detection order in the service layer: (1) non-2xx → check for `{"error": ...}` JSON → `not_found`; (2) 200 with `id === 0` → `not_found`; (3) 200 with `organization.name === "Unknown Organization"` AND `organization.address === null` → `not_found`. Note: a real sparse org (in the IRS BMF but no 990 filings) has a real org name — that is a successful lookup with an empty filing list, not `not_found`.

**6. `pdf_url` can be null in filings_with_data**
The API marks `pdf_url` as nullable in the response schema; IRS PDF processing batches occasionally lag behind the extracted financial data, leaving `pdf_url: null` temporarily. The output schema marks `pdf_url` as `string | null`. The format function renders "PDF not yet available for this period" when null rather than omitting the field silently. The `filings_pdf_only` array (from `filings_without_data`) surfaces returns without extracts, including returns newer than the latest extracted snapshot. `latest_return` compares both collections by tax period; unknown form labels remain visible.

**7. Search total_results caps at 10000, and pagination has four distinguishable end states**
Verified: when filters return more than 10000 results, the API reports `total_results: 10000` and `num_pages: 400`. This is an API ceiling, not the actual count. The output schema documents the field's ceiling as static prose; the runtime signal that *this* response hit it rides the enrichment notice, so it reaches `structuredContent` and `content[]` alike.

The boundary itself has four shapes, and the HTTP status alone does not separate them:

| Case | HTTP | Discriminator | Classification |
|:-----|:-----|:--------------|:---------------|
| Zero-match query | 404 | `total_results: 0` | Success, empty list, zero-match notice |
| First exhausted page (`cur_page === num_pages`) | 200 | `total_results` nonzero | Success, empty list, past-the-end notice |
| Well past the last page, under the offset ceiling | 404 | `total_results` nonzero | Success, empty list, past-the-end notice |
| Offset at/beyond 10,000 (`page * per_page >= 10000`) | 400 | body has `error`, no pagination fields | `pagination_ceiling`, non-retryable |

`total_results` — not the status code — is what separates a zero-match query from an exhausted page, since 404 covers both. Only the 400 shape is an error: it is a deterministic input problem the caller must correct by narrowing the query or lowering `page`, so it is non-retryable rather than the `upstream_error` a tolerated-status list of `[404]` alone produced. A 400 whose body is not a pagination failure stays `upstream_error` — silently reading it as an empty result set would reintroduce the wrong-answer failure mode.

**8. Skill resources carry interpretation gates**
Search → profile → filings supplies the data, but diligence also requires identity, coverage, and cross-form comparability checks. One published guide carries these shared gates without repeating tool schemas. No recurring message template warrants a prompt.

**9. Attribution in every response**
The `data_source` field from the API carries ProPublica + IRS attribution text. Every tool passes it through in the output and renders it in `format()`. ProPublica asks for courtesy credit; surfacing it in `format()` text ensures it reaches both `structuredContent` (Claude Code) and `content[]` (Claude Desktop) clients.

**10. The state filter is validated before the request, not after**
ProPublica honors `state[id]` only on an exact match against a real postal code. Lowercase (`wa`), title-case (`Wa`), and a syntactically valid but nonexistent code (`XX`) are all answered with HTTP 200 and the **unfiltered national result set** — a plausible-looking wrong answer, not an error. An empty or whitespace-only state leaves the headquarters filter unset. The server trims and normalizes state/territory names and postal codes before requesting, retaining military codes, freely associated states, and `ZZ`. Unrecognized values fail before an upstream request.

The rejection lives in the handler rather than the input schema deliberately. The MCP SDK validates tool arguments against the Zod input schema *before* the registered handler runs, so a `.regex()` / `.refine()` / `z.enum()` rejection surfaces as a raw JSON-RPC `-32602` carrying the SDK's generic message — never reaching `ctx.fail`, the tool's `errors[]` contract, or its recovery hint. Validating in the handler keeps the failure inside the typed error path, where the caller gets `invalid_state` plus an actionable next step.

**11. IRS Business Master File codes are decoded, and the raw code is kept**
`deductibility_code`, `exempt_organization_status_code`, and `foundation_code` arrive as opaque integers. Each is rendered as `"<code> — <meaning>"` against the tables in the [IRS EO BMF layout](https://www.irs.gov/pub/foia/ig/tege/eo-info.pdf), so the caller neither has to hold the code tables nor loses the ability to trace the value back to the upstream record. Deductibility decodes to a label rather than a boolean: `4` (deductible by treaty, foreign organizations) is a third state that `true`/`false` would silently fold into one of the other two. A code outside the published table renders as `"<code> — unrecognized code"` rather than `null` — the tables gain entries over time, and dropping an unmapped code would report "not on record" for a value the IRS did record.

`sort_name` is the BMF secondary name line (`SORT_NAME`), an internal sort key — a division or service-center label — not an alternate organization name. It is surfaced under that name so it is not read as one.

**12. `format()` renders nulls, and names why each one is null**
Every nullable terminal field in `output` renders in `format()`, null included. Omitting the line when a value is null diverges the two response surfaces: `structuredContent` keeps the explicit `null`, while a `content[]`-only client cannot tell an absent value from a field the response never carried. The same reasoning applies to a section gated on a subset of its contents — the Business Master File summary was gated on `asset_amount`/`income_amount`, which dropped a populated `revenue_amount` whenever the other two were null.

The labels stay distinct per condition, because the nulls mean different things and collapsing them to one generic marker discards information the agent needs. The set below is the whole vocabulary — one label per condition, no synonyms. Reuse one of these rather than coining a new spelling:

| Label | Meaning |
|:------|:--------|
| `Not applied` | A filter the caller did not supply |
| `Not on record` | Missing BMF data or a missing recipient location |
| `Not classified` | No IRS classification code on record — an absent NTEE code or 501(c) subsection |
| `Not extracted` | A figure ProPublica did not pull from a filing that carries it |
| `Not reported` | A figure the organization left blank on the filing |
| `Not applicable for <form type>` | A line item that does not exist on the form type filed |
| `Not derivable from this data source` | A figure no field in the response can produce (the program-expense ratio, Decision 3) |
| `Not provided` | A ProPublica record field the API left empty (`updated`) |
| `Not yet available for this period` | A `pdf_url` the IRS has not published yet (Decision 6) |
| `Not available` | A value or link unavailable because ProPublica or IRS e-file XML did not provide it (e.g., `latest_object_id`, `latest_full_text_url`, or unavailable e-file fields) |
| `Unknown` | A state that cannot be determined from the upstream marker (e.g., `in_current_bmf` / `bmf_date` for non-BMF backfills such as `xml_backfill`, or `prior_years_undistributed_income` when the upstream flag is absent or unrecognized) |

`Not on record` and `Not reported` are the pair most easily conflated, so the boundary is the source: anything read from the Business Master File that the IRS never recorded is `Not on record`, and `Not reported` is reserved for a figure an organization left blank on a *filing*, where the enclosing section header already names which filing. Naming an org's own omission on a due-diligence surface is a claim about the org, so it is not applied to values the IRS simply never captured.

The form type picks the label where it decides the meaning: null `program_service_revenue` on a 990-PF is inapplicable, the same null on a 990 is unextracted. Missing PF contributions and interest/dividend components are unextracted. Profiles render separate extracted/PDF-only counts; an empty-history notice mentions 990-N only when supported by filing requirement code 02, while PDF-only histories direct callers to the source returns.

---

## Known Limitations

- **Data lag:** 990 filings are annual and IRS processing adds further delay. The most recent `tax_prd_yr` is typically 1–2 years behind the current year. The tools surface `tax_prd_yr` or `tax_period_end` prominently; agents must not present these figures as current.
- **Historical e-file detail stays with the source return:** Opt-in `nonprofit_get_organization({ include_return_detail: true })` and `nonprofit_get_grants` read the **newest** IRS e-file XML (`latest_object_id`) for Form 990 functional expenses (`program_expense_ratio`), reported compensation (990/990-EZ/990-PF), grants (990 Schedules I and F, 990-PF paid grants) and the 990-EZ grant total. Earlier return years in `nonprofit_get_filings` still rely on ProPublica's extracts (where `program_expense_ratio` stays null, officer pay is aggregate or omitted on 990-EZ, and grants are not itemized) and period-specific PDFs.
- **Incomplete filing coverage:** Form 990-N e-Postcards are outside this filing history. Other filing exemptions and coverage gaps can also leave an organization with no returns here. BMF codes and `in_current_bmf` contextualize the result without establishing current exemption or the cause of an absent return; an unknown EIN remains `not_found`.
- **No reverse donor lookup or bulk EIN list:** `nonprofit_get_grants` lists grants *made by* an organization on its newest return ("who funds this organization?" requires indexing all filings). Neither upstream exposes a batch EIN endpoint.
- **Search results beyond 10,000 are unreachable:** ProPublica refuses any page whose result offset reaches 10,000, so pages above 399 cannot be fetched at all (see Decision 7). `nonprofit_search_organizations` reports this as `pagination_ceiling` and directs the caller to narrow the query; there is no workaround that walks past the ceiling.
- **NTEE filter is coarse:** Digit strings `1`–`10`, major letters and full codes select major groups. To isolate an exact code such as `E210`, compare `ntee_code` on each returned organization.

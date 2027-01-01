---
name: nonprofit-explorer-guide
description: Use with nonprofit_* tools for nonprofit diligence, financial trends, peer comparisons, and fundraising or compensation research. Resolve entity identity, distinguish extracted financials from newer returns, and decide when the source Form 990 is required before drawing conclusions.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use Nonprofit Explorer for historical IRS organization records, Form 990 financial trends, and newest e-file detail (functional expenses, named officer pay, and itemized grants). It cannot establish current exemption from its lagging Business Master File snapshot — check `in_current_bmf` and `bmf_date`, and treat `pre_*` records as departed from the BMF rather than currently exempt. Historical Form 990 extracts still omit functional program splits, individual officer pay, and grant lists; obtain the relevant current IRS record or earlier-year source return when a decision depends on those facts.

## Identifiers

For a name-only request, obtain the EIN from nonprofit_search_organizations. Match the legal name, location, and secondary name line before following the EIN: a chapter or service center can differ from the national organization. A repeated legal name in the secondary name field is not evidence of a separate entity. Use the formatted EIN when presenting identity; numeric EINs can omit leading zeros.

## Gates

1. For the newest available financial evidence, compare the extracted snapshot, the PDF-only history, and the newest e-file period — either via `nonprofit_get_organization({ include_return_detail: true })` (`newest_efile.tax_period_end` and `form_type`) or the ProPublica HTML viewer. The newest e-file can cover a later return than either ProPublica history. Use a historical row’s own PDF for earlier periods.
2. Align fiscal periods, form types, and financial concepts before comparing organizations. Read `income_amount` as computed gross receipts for the BMF period. The BMF dates identify a month even though the API supplies day `01`. Keep distinct returns from the same period until you establish amendment precedence.
3. Before calculating a change or ratio, require the actual inputs. Null is not zero: retain the response's distinction between an unextracted figure, an inapplicable line, and a supported figure reported as zero. Mark gaps rather than filling them.
4. Before concluding that an organization has no filing history, check both extracted and PDF-only records and whether the response was narrowed to a year window. An empty selected window says nothing about other years. Even an entirely empty history establishes only that this dataset holds no return, not noncompliance or a reason for absence.
5. Use decoded BMF filing requirements to contextualize missing history without treating them as proof of why a return is absent. A group exemption number or subordinate affiliation alone does not prove inclusion in a group return. Do not infer Form 990-N solely from missing filings.
6. Before reporting a program-spending ratio, obtain the actual functional allocation. Subtracting officer compensation, other wages, payroll taxes, or professional fundraising fees from total expenses cannot reconstruct program spending. In `nonprofit_get_filings`, `program_expense_ratio` remains null across historical extracts. For the newest e-filed Form 990, pass `include_return_detail: true` to `nonprofit_get_organization` to obtain `newest_efile.functional_expenses` and `program_expense_ratio`; Form 990-EZ and Form 990-PF carry no functional split, and earlier Form 990 years still require Part IX of that period’s return.
7. For compensation, request `include_return_detail: true` and use `newest_efile.people`. Check `roles` before calling someone an officer or board member. A job title alone cannot establish either. Compare pay with hours at the same organization, including `hours_per_week_related` for related pay. On 990-EZ and 990-PF the separate highest-paid table identifies employees, but other roles, related hours and `pay_from_related` are unknown. Check the original return for earlier years or Schedule J detail. The historical 990-EZ extract omits compensation.
8. For name and city, require both terms, for example `+opera +seattle`. State filters describe headquarters. Feeding a full NTEE code into a peer search selects its entire major group. Check the returned full code and foundation type for each peer and resolve any search-ceiling notice before claiming completeness.
9. For grants made, check the newest filing's form and period. On Form 990, compare `itemized_amount` with `reported_amount` for domestic organizations only (Schedule I Part II). Compare domestic individual assistance separately with Part IX line 2, and both foreign tables with line 3. On 990-PF compare paid grants only, excluding future approvals. On 990-EZ check line 10 and look in Schedule O for possible recipients. Earlier years require the source filing.

## Workflows

### Donation or grant diligence

Resolve the intended entity, then use `nonprofit_get_organization` to separate IRS classifications, BMF currency (`in_current_bmf`, `bmf_date`, `bmf_data_source`), and extracted financials. When `in_current_bmf` is `false` (`pre_*`), the organization left the IRS BMF before `bmf_date` and its exemption/deductibility codes are last known values — leaving the BMF does not prove revocation (closures and mergers also remove organizations). When `in_current_bmf` is `null` (such as `xml_backfill`), BMF membership is unknown. Distinguish public charities from private foundations within 501(c)(3). For current exemption or donation deductibility, [check the IRS record](https://github.com/cyanheads/nonprofit-explorer-mcp-server/blob/main/docs/current-eligibility-verification.md) even when a profile resolves. Follow `nonprofit_get_filings` for multi-year history, `nonprofit_get_organization({ include_return_detail: true })` for newest functional expenses and officer pay, and `nonprofit_get_grants` for newest itemized grants before drawing conclusions about activity or financial health.

### Financial trends and peer comparisons

Select the requested fiscal-year interval across both filing collections. Compare the unfiltered counts and year spans before interpreting an empty interval. A year between the endpoints can still have no return. Label financial comparisons with the period and form.

Read `gross_rents` separately from net rent. Form 990 combines real and personal property rents only when both components are known. Form 990-PF reports gross rents on Part I line 5a. Do not add gross and net rent together.

For 990-PF, `investment_income` covers savings interest plus dividends and securities interest, excluding capital gains, rents, and net investment income. Do not treat it as total investment performance or interchange it with `net_investment_income`. `net_gain_from_asset_sales` (Part I 6a), `net_inventory_sales` (10c), and `other_revenue` (11) map from ProPublica’s 990-PF extract, while `net_rental_income` (5b, distinct from gross rents) and `other_salaries_and_wages` (14) remain unextracted (`null`) rather than inapplicable. Keep grants per books, cash-basis charitable disbursements, the required distributable amount and fair-market-value assets distinct. Check the return for qualifying distributions before assessing payout compliance. Read the prior-years flag separately from the current year’s undistributed income.

### Fundraising and compensation research

Keep professional fundraising fees distinct from total fundraising expense. Form 990 separates gaming and fundraising events. Form 990-EZ separates gross receipts but combines direct expenses and net income. Count the combined net once when comparing revenue. It cannot establish either activity’s net on its own. Preserve negative net amounts as reported.

For compensation, use the form-specific source and note returned with the historical amount in `nonprofit_get_filings`, or pass `include_return_detail: true` to `nonprofit_get_organization` for individual compensation on the newest e-filed return (990/990-EZ/990-PF). Check earlier returns and Schedule J directly when historical or supplemental detail is required. ProPublica’s `pct_compnsatncurrofcr` cannot establish a governance ratio.

### Tracing grants

Start without a recipient filter when researching assistance abroad or to individuals. A filter on a name misses rows that report a region or a type of assistance without naming recipients. One row can cover many people. Read `source` and `recipient_count` before reporting a count.

On Form 990, separate cash from non-cash assistance and use the stated valuation method. On 990-PF, report `amount` as the grant value. A property donation can appear there even when `noncash_amount` is null. Check the purpose and source filing before describing a grant as cash.

Follow `next_offset` with the same filters until it is null. Restart if the filing ID changes. Check notices before calling the list complete. If a filing exceeds the server's size limits, follow the ProPublica link to inspect it directly.

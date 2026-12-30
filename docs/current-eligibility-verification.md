# Checking current exemption and donation eligibility

An EIN can resolve even when [ProPublica](https://projects.propublica.org/nonprofits/api/) has no returns for that organization or after the organization has left the IRS Business Master File (BMF). In `nonprofit_get_organization`, check `in_current_bmf` and `bmf_date`: a `pre_*` source tag (`in_current_bmf: false`) means the organization left the BMF before `bmf_date` and its exemption/deductibility codes are last known values (though leaving the BMF does not prove revocation), while non-BMF backfills (`xml_backfill`) leave `in_current_bmf` null. In `nonprofit_get_filings`, check `total_filings_with_data` and `total_filings_pdf_only` before treating an empty year range as a gap in coverage. If both counts are zero, the reason is unknown. The filing requirement in `nonprofit_get_organization` gives historical context.

## Check the IRS record

1. Match the nine-digit EIN, legal name and location to the intended recipient. Use `strein` to preserve leading zeros. A local chapter and its parent may have different EINs.
2. Search [IRS Tax Exempt Organization Search](https://www.irs.gov/charities-non-profits/tax-exempt-organization-search) by EIN. For donation deductibility, record the Publication 78 listing and any limitations. For recognition of exemption, check available determination letters and subsequent status changes. An absent listing alone cannot settle eligibility.
3. Check the automatic revocation list for both revocation and reinstatement dates. [The IRS retains past revocations after reinstatement](https://www.irs.gov/charities-non-profits/automatic-exemption-revocation-for-nonfiling-organization-remains-on-list-of-revoked-organizations-after-reinstatement). Compare the effective dates with the date in question.
4. For a filing question, search the IRS returns and Form 990-N e-Postcards separately. A 990-N can explain why a full return is unavailable for a particular year.

Save each source link, its publication or effective date when available, and the time you checked it. If the identities disagree, a lookup fails or the sources leave a gap, report which fact remains unknown. Record any grant decision separately under the grantmaker’s policy.

## If you already use a verification provider

[Candid Charity Check](https://developer.candid.org/docs/verification-using-charity-check) brings together IRS Business Master File (BMF), Publication 78 and automatic revocation data. [Pactman Nonprofit Check Plus](https://pactman.org/nonprofitcheckplus-api/docs) exposes separate fields for these sources. Neither service is called by this server.

For a Pactman REST response, keep the [BMF record](https://pactman.org/artifacts/check-a-nonprofit-in-the-irs-business-master-file/) and [revocation history](https://pactman.org/artifacts/verify-whether-a-revoked-nonprofit-has-been-reinstated/) alongside the provider’s organization record. Leave missing fields unknown.

| Question | Fields to retain |
|---|---|
| Is this the intended entity? | Compare `ein` and `organization_name` with `bmf_ein` and `bmf_organization_name`. |
| What does the BMF show? | Keep file membership (`bmf_status`) separate from the exemption code (`exempt_status_code`). |
| Is there a Publication 78 match? | Record `pub78_verified` independently. Resolve any conflict against IRS records. |
| How current is the evidence? | Keep `most_recent_bmf` and `most_recent_pub78` separate from the provider’s `organization_info_last_modified` and your retrieval time. |
| Was exemption revoked or reinstated? | Preserve `revocation_code`, `revocation_date` and `reinstatement_date` together. |

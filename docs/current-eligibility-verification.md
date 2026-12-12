# Current-status checks after filing research

Not having Form 990 on Nonprofit Explorer after a successful EIN lookup does not guarantee its absence and, therefore, cannot be used as an indication of grant program eligibility.

### Filing lookup

| Check | What it means |
|---|---|
| Extracted returns, PDF-only history, fiscal-year filter | The lack of results when running a check using Nonprofit Explorer cannot indicate the reason behind the missing filing or determine grant program eligibility. |

### Sources

All available options provide limited information and cannot guarantee grant eligibility due to differences in their coverage and agreements.

| Source | Use and limitations |
|---|---|
| [IRS search](https://www.irs.gov/charities-non-profits/tax-exempt-organization-search) and [downloadable datasets](https://www.irs.gov/charities-non-profits/public-disclosure-datasets-and-downloads) | Provides direct evidence of the organization identity and classification, automatic revocation status and Publication 78. Consider the scope and date covered by the available datasets including when you ingest them yourself. |
| [Candid Charity Check](https://developer.candid.org/docs/verification-using-charity-check) | Documents BMF, Publication 78, and automatic revocation sources. Consider endpoint availability, possible response interpretation and licensing issues. |
| [Pactman Nonprofit Check Plus API](https://pactman.org/nonprofitcheckplus-api/docs) | Provides identity, IRS-source and date fields. Review current documentation and account requirements. |
| [ProPublica](https://projects.propublica.org/nonprofits/api/) | Helpful in filing lookup process and provides identity information. A response alone does not mean a completion of the current status review. |

### Optional Pactman REST endpoint mapping

This is an optional example based on the public documentation. No direct connection has been established. The following request should include one EIN and bearer header, according to the [BMF guide](https://pactman.org/artifacts/check-a-nonprofit-in-the-irs-business-master-file/):

```text
GET https://entities.pactman.org/api/entities/nonprofitcheck/v1/us/ein/YOUR_EIN
Authorization: Bearer YOUR_API_KEY
```

Keep real credentials on the server and placeholders in shared examples.

Make sure that the EIN from the response is correct for the intended organization. The identity fields are `ein`, `organization_name`, `bmf_ein`, `bmf_organization_name`. Merge data only after confirming the identity.

Consider `bmf_status` and `exempt_status_code` as BMF results. Presence of BMF data itself proves neither deductibility nor general eligibility of an organization. As concerns `pub78_verified`, take into account that Publication 78 covers certain categories, and its absence does not necessarily indicate ineligibility in all cases.

Dates of `most_recent_bmf`, `most_recent_pub78` and `organization_info_last_modified` fields are dates of source information.

Pactman's [reinstatement guide](https://pactman.org/artifacts/verify-whether-a-revoked-nonprofit-has-been-reinstated/) mentions `revocation_code`, `revocation_date` and `reinstatement_date`.

The retrieval date should be kept separate from those provided by the source. The events of revocation and reinstatement are distinct events in the history of an organization and should both be considered for comparison with other sources if available. An empty reinstatement field does not indicate anything about its occurrence at all. It is possible to remain on the [IRS historical revocation list](https://www.irs.gov/charities-non-profits/automatic-exemption-revocation-for-nonfiling-organization-remains-on-list-of-revoked-organizations-after-reinstatement) after reinstatement.

Further verification will require additional authorized procedures beyond the historical BMF check. The existing guidelines for checking unknown information are relevant.

### Application review

A person checking the result at a later date should be able to trace the verification. In the case of the application, the EINs requested and received by the application, the provider name, source results and dates, retrieval time and any explanatory notes regarding any errors or missing information are suggested application records, rather than new fields promised by a provider.

A separate process for review is also needed. A service failure is different from an explicit source finding and any missing, outdated, conflicting or inconclusive evidence will be reviewed. Check grant requirements separately from tax status and involve a person in the review when the source information is insufficient. The explanatory note must include the source and date.

Before applying this to live environments, check out the type of responses, null and missing fields, date meaning, identity conflicts, empty filing history, revocation and reinstatement chronology, and provider failures.

This is made by a Pactman-affiliated contributor. The contribution adds no tools or provider connection. It is documentation only.

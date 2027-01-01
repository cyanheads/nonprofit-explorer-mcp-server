# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-12-31

Form 990 grants now include foreign and individual assistance, and compensation detail shows reported roles and hours at related organizations.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-30

Adds nonprofit_get_grants for itemized IRS Form 990 and 990-PF e-file grants, opt-in newest e-file functional expenses and officer pay plus EO BMF currency on nonprofit_get_organization, and Form 990-PF revenue line fixes on nonprofit_get_filings.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-14

Filing histories now show more revenue sources on Forms 990 and 990-EZ and distinguish foundation disbursements from required distributions on Form 990-PF.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-11-20 · ⚠️ Breaking

Find nonprofit e-files, see the fiscal years on record, and search by full NTEE code.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-11-03 · ⚠️ Breaking

Distinguish filing coverage and form-specific financials for nonprofit diligence.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-21 · ⚠️ Breaking

Form-aware nonprofit financials and separate PDF-only filing counts.

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-10-08

Adopts @cyanheads/mcp-ts-core ^0.13.14: an integer sent for query, a numeric-string page, and null optional filters are now repaired instead of rejected, and every tool error carries a request ID. The Docker image installs dependencies in a build-platform stage, and the MCP Registry HTTP entry now starts the HTTP transport.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-09-20

Adopts @cyanheads/mcp-ts-core ^0.13.6 — a rejected tool call now names the reason and carries a schema-derived recovery hint, tool error text states the reason and retryability, unknown and misspelled argument keys are repaired before a call fails, and a mid-flight cancellation classifies RequestCancelled.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-08-25

Adopts @cyanheads/mcp-ts-core 0.12.3 and MCP SDK v2: an argument key no tool schema declares is now rejected by name instead of silently dropped, and every tool's outputSchema declares the error envelope.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-08-12

Narrows nonprofit_get_filings' executive_compensation to a non-nullable, tightly-typed shape and removes +-concatenation from every tool description string.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-08-12

Removes nonprofit_get_filings' non-derivable program-expense ratio, adds IRS Business Master File classification fields to nonprofit_get_organization, and renders null values consistently across all three tools' output.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-08-13

Fixes nonprofit_search state-filter case handling and pagination-boundary misclassification, wires recovery hints into service-originated errors, and adopts mcp-ts-core ^0.11.5.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-20

Maintenance — mcp-ts-core ^0.10.9 adoption; devcheck gains dependency-specifier and plugin-manifest guards, fresh-scaffold script hardening, and re-synced vendored skills. No tool-surface changes.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-15

Public hosted endpoint at https://nonprofit-explorer.caseyjhand.com/mcp — server.json remotes, README hosted block and install section.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-12

Maintenance — mcp-ts-core ^0.10.6 adoption, explicit machine-name identity, MCPB bundle hardening, and a HEALTHCHECK + version-stamped Docker image.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-01

Public launch — nonprofit search, organization lookup, and Form 990 filing history over the ProPublica Nonprofit Explorer API.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-31

Initial scaffold from @cyanheads/mcp-ts-core.

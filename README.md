<div align="center">
  <h1>@cyanheads/nonprofit-explorer-mcp-server</h1>
  <p><b>Search 1.8M+ US nonprofits, fetch Form 990 financials, officer pay, and itemized grants via MCP. STDIO or Streamable HTTP.</b>
  <div>4 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.5.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/nonprofit-explorer-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/nonprofit-explorer-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/nonprofit-explorer-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/nonprofit-explorer-mcp-server/releases/latest/download/nonprofit-explorer-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22nonprofit-explorer-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fnonprofit-explorer-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://nonprofit-explorer.caseyjhand.com/mcp](https://nonprofit-explorer.caseyjhand.com/mcp)

</div>

---

## Overview

IRS Form 990 data for 1.8M+ tax-exempt organizations via the ProPublica Nonprofit Explorer API and direct IRS Form 990 XML e-file returns. Search by name, inspect BMF currency and newest e-file compensation and functional expenses, pull multi-year filing history, and list itemized grants.

### Tools

| Tool | Description |
|:---|:---|
| `nonprofit_search_organizations` | Search 1.8M+ IRS-recognized tax-exempt organizations by name, keyword, city, or phrase with optional state, NTEE sector, and 501(c) filters |
| `nonprofit_get_organization` | Full profile by EIN: legal identity, IRS classification and BMF currency, filing requirements, newest-return metadata, latest extracted snapshot, and optional newest e-file functional expenses and compensation, roles and hours |
| `nonprofit_get_filings` | Form 990 history by EIN, optionally filtered by fiscal year: financials, fundraising figures, executive compensation, and source PDF links |
| `nonprofit_get_grants` | Grants and grouped assistance from the newest 990 or 990-PF, or the 990-EZ grant total |

## Capability reference

### `nonprofit_search_organizations` <sub>tool</sub>

- For a name and city, require each term (`+opera +seattle`). For a statewide phrase search, combine `"food bank"` (including the quotes) with `state: "WA"`. A leading minus excludes a term.
- Filter by state or territory name or postal code (including military codes and `ZZ` for foreign entities), NTEE sector, and 501(c) subsection. An empty or whitespace-only `state` leaves the search unrestricted by location. An unrecognized nonblank state returns `invalid_state`. `ntee_category` accepts groups `1`–`10`, major letters, and full codes such as `K31`. All three forms select a major group. For narrower peers, compare each result’s `ntee_code`. `active_filters` shows the upstream codes used. Subsection `3` includes both public charities and private foundations. Use the profile’s `foundation_type` to distinguish them.
- `sub_name` is the upstream legal name with an optional secondary line; it can repeat `name` or be null
- Paginated at 25 per page (`page`, zero-indexed); `num_pages`, `per_page`, and `page_offset` track position
- API caps total results at 10,000 — `total_results === 10000` means the actual count may be higher, and a page whose offset reaches that ceiling is refused (`pagination_ceiling`)
- Zero matches and a page past the last one both succeed with an empty `organizations` array and a `notice` explaining which case it is
- Returns EINs — pass to `nonprofit_get_organization`, `nonprofit_get_filings`, or `nonprofit_get_grants` for details

---

### `nonprofit_get_organization` <sub>tool</sub>

- All three EIN lookups (`nonprofit_get_organization`, `nonprofit_get_filings`, and `nonprofit_get_grants`) accept an integer (`530196605`) or a nine-digit string (`"530196605"`, `"53-0196605"` or `"53 0196605"`). Strings can have surrounding whitespace and one hyphen or whitespace character after the first two digits. Use `nonprofit_search_organizations` first if you only have a name.
- Returns legal identity, address, NTEE code, 501(c) type, and IRS ruling date
- IRS Business Master File standing: deductibility (including the deductible-by-treaty case), exemption status, and public-charity vs. private-foundation classification — each decoded from its IRS code with the raw code retained — plus BMF currency (`bmf_data_source`, `bmf_date`, `in_current_bmf`). When `in_current_bmf` is `false` (`pre_*`), both surfaces warn that the organization left the BMF before `bmf_date` and its codes are last known values to verify against IRS records (leaving the BMF does not prove revocation); non-BMF backfills (`xml_backfill`) leave `bmf_date` and `in_current_bmf` null
- Set `include_return_detail: true` to read the newest IRS XML filing for `latest_object_id`. Form 990 provides `functional_expenses` and `program_expense_ratio` when reported. Both are null for 990-EZ and 990-PF. By default the tool makes no IRS XML request and omits `newest_efile`. Missing or unreadable filings leave the profile intact with `newest_efile: null` and a notice.
- `newest_efile.people` includes officer and employee compensation. Form 990 reports checked `roles` and separates `hours_per_week_related` from hours at the filer. On 990-EZ and 990-PF, the separate highest-paid employee table identifies those employees. Other roles, related hours and `pay_from_related` stay null on those forms. Addresses and contractor tables are excluded.
- `latest_filing` is the latest extracted financial snapshot: revenue, expenses, assets, liabilities, net assets, and source PDF link. `latest_return` separately identifies the newest return across extracted and PDF-only histories; a newer return need not have extracted figures
- `latest_object_id` and `latest_full_text_url` identify the newest rendered e-file when available. Read the reporting period in the viewer before using it for a historical question.
- BMF amounts use `bmf_tax_period`. `income_amount` is the IRS computed gross-receipts measure. The BMF period and ruling date identify months, with day `01` as a placeholder.
- Filing requirements, private-foundation filing requirements, affiliation, and group exemption number come from the IRS Business Master File. Empty-history guidance uses these codes without claiming why a particular filing is absent
- `filing_count` counts filings with extracted data; `filing_count_pdf_only` separately counts PDFs without financial extracts. Use `nonprofit_get_filings` for those links; PDF-only histories have no financial snapshot
- Data lags 1–2 years — `tax_prd_yr` in the snapshot is the fiscal year of the filing, not the current year

---

### `nonprofit_get_filings` <sub>tool</sub>

- Extracted filings appear newest first by full tax period. Each row includes revenue, expenses, assets, liabilities, net assets, a form-specific revenue breakdown and the source PDF link when available.
- Form 990, 990-EZ, and 990-PF report net asset-sale gains or losses (`netgnls` / `gnsaleofastothr` / `totexcapgn` & `totexcapls`), net inventory sales (`netincsales` / `grsprft` / `grsprofitbus`), and other revenue (`miscrevtot11e` / `othrevnue` / `otherincamt`) alongside contributions and investment income. Form 990 and 990-EZ report program service revenue and gross gaming receipts; Form 990 separates tax-exempt bond investment income, royalties, net rent, gaming expenses and gaming net; Form 990-EZ separately reports dues and assessments.
- `gross_rents` uses Form 990 Part VIII line 6a (real and personal property, both required) or Form 990-PF Part I line 5a column (a). Form 990-EZ has no separate gross rent line. On 990-PF, `net_rental_income` (Part I 5b, distinct from gross rents) and `other_salaries_and_wages` (Part I 14) remain unextracted (`null`) rather than inapplicable. Missing amounts stay null.
- Optional inclusive `from_year` and `to_year` take four-digit fiscal years. Omit either end for an open interval. `years_with_data` and `years_pdf_only` give the earliest and latest known years across each complete collection, even when the selected window is empty. Counts also cover the full history.
- Financial fields follow each return's form type. For 990-PF, investment income is savings interest plus dividends and securities interest (Part I column (a), lines 3–4); both components must be extracted. It excludes capital gains, rents, and net investment income
- 990-PF filings distinguish `grants_paid` per books, cash-basis `charitable_disbursements`, `minimum_investment_return` and the required `distributable_amount`. The current year’s `undistributed_income` is a dollar amount. `prior_years_undistributed_income` is a yes/no flag that stays null if unknown. The extract also includes `fair_market_value_assets` and `net_investment_income`. These figures alone cannot establish payout compliance.
- `program_expense_ratio` is always `null` on historical ProPublica extracts. For the newest Form 990 e-file, call `nonprofit_get_organization` with `include_return_detail: true`; for earlier years, read Part IX of that period's Form 990.
- Form 990 includes other salaries and wages, payroll taxes, professional fundraising fees, and fundraising event gross, direct expenses, and net income. For 990-EZ, event gross is separate from combined gaming/fundraising expenses and net income; the combined figures cannot establish event-only results
- Executive compensation includes the source field for 990 and 990-PF. The 990-EZ extract has no compensation source: amount and field name are null, with guidance to Part IV of the PDF
- `filings_pdf_only` retains fiscal years and tax periods for returns without extracted data, including returns newer than the financial snapshots
- An EIN that resolves to a real org with no 990 on record returns an empty `filings` array plus a `notice`, not an error
- Data lags 1–2 years — always cite `tax_prd_yr` (fiscal year) when presenting figures

---

### `nonprofit_get_grants` <sub>tool</sub>

Reads the newest IRS XML filing and shares the parsed return with `nonprofit_get_organization`. Each page checks ProPublica for the latest filing ID. Keep the same filters and follow `next_offset` until it is null. If `object_id` changes, restart from the first page.

| Source | What a row represents | Reported total |
|---|---|---|
| 990 Schedule I Part II | Domestic organization or government | Part IX line 1 (`reported_amount`) |
| 990 Schedule I Part III | Assistance to domestic individuals, grouped by type | Part IX line 2 (`domestic_individual_grants_reported`) |
| 990 Schedule F Parts II and III | Foreign organization grant or grouped assistance to individuals, with region when supplied | Part IX line 3 (`foreign_grants_reported`) |
| 990-PF | Grant paid during the year, excluding future approvals | Part XIV (formerly XV) line 3a (`reported_amount`) |
| 990-EZ | No itemized schedule. Check Schedule O for possible recipient detail. | Part I line 10 (`reported_amount`) |

- `source` identifies the table. A row can cover multiple recipients. `recipient_count` stays null when missing. Schedule I Part II can report an EIN even for a government recipient.
- Form 990 rows sort by cash (`amount`) plus `noncash_amount`. Non-cash assistance can include a description and valuation method. On 990-PF, `amount` is the reported grant value and determines the sort order. It can include property, with no separate non-cash amount.
- On Form 990, `itemized_amount` covers only Schedule I Part II. On 990-PF it covers all paid rows. Check the notice for incomplete amounts and differences from the reported totals. These comparisons use the full return before filtering.
- Rows sort from largest to smallest, keeping XML order for ties. `recipient` searches actual names and `purpose` includes assistance types. Both use case-insensitive substring matching and ignore blanks. `offset` starts at zero. `limit` defaults to 50 and clamps to 3,000 with a notice.
- Reported city, state or province, and country are available for named recipients, including individuals on 990-PF. Street addresses and postal codes are excluded. The tool does not search earlier filings or look up donors by grantee.
- A missing e-file or a 990-EZ returns `grants: []` and a notice. Unknown EINs return `not_found`. For `efile_too_large`, open the linked filing on ProPublica. Transient failures can return `upstream_error` or `timeout`.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

ProPublica Nonprofit Explorer / IRS-specific:

- Keyless access — ProPublica Nonprofit Explorer API requires no API key
- Covers 1.8M+ IRS-recognized tax-exempt organizations
- IRS Form 990 data: annual filings for public charities (990), small orgs (990-EZ), and private foundations (990-PF)
- Source filing PDF link on every filing record, except where IRS PDF processing lags the extracted data and `pdf_url` is still null
- Data sourced from ProPublica Nonprofit Explorer, derived from IRS Form 990 filings; data lags 1–2 years

Agent-friendly output:

- Provenance on every response — `data_source` attribution on all tool outputs, ProPublica URL for direct verification
- Filing-year clarity — `tax_prd_yr` prominently labeled as fiscal year with explicit lag caveat in every financial response
- Null values are rendered, not dropped — the formatted text names why a value is absent (never recorded by the IRS, not extracted from the filing, not carried by that form type), and `structuredContent` keeps an explicit `null` rather than omitting the key
- Field-name transparency on compensation — `field_name` and `form_type` exposed so agents know exactly which IRS field was read

The published [nonprofit-explorer-guide](./skills/nonprofit-explorer-guide/SKILL.md) covers diligence, financial comparisons, and when to inspect the source return. It is included in npm, Docker, and desktop bundles and served through MCP skill resources.

## Getting started

### Public Hosted Instance

A public instance is available at `https://nonprofit-explorer.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP, with this client config:

```json
{
  "mcpServers": {
    "nonprofit-explorer-mcp-server": {
      "type": "streamable-http",
      "url": "https://nonprofit-explorer.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "nonprofit-explorer-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/nonprofit-explorer-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "nonprofit-explorer-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/nonprofit-explorer-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "nonprofit-explorer-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "MCP_TRANSPORT_TYPE=stdio",
        "ghcr.io/cyanheads/nonprofit-explorer-mcp-server:latest"
      ]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API key required — ProPublica Nonprofit Explorer is a keyless public API.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/nonprofit-explorer-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd nonprofit-explorer-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env as needed (no required vars — server works out of the box)
```

## Configuration

All configuration is validated at startup. Key environment variables:

| Variable | Description | Default |
|:---------|:------------|:--------|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_HTTP_HOST` | HTTP server hostname | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. A missing leading slash is supplied automatically. | `/mcp` |
| `MCP_PUBLIC_URL` | HTTP or HTTPS origin for TLS-terminating reverse proxies | — |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth` | `none` |
| `MCP_JWT_EXPECTED_AUDIENCE` | Required `aud` claim in JWT mode. An unset value accepts any audience and logs a startup warning. | — |
| `MCP_JWT_EXPECTED_ISSUER` | Required `iss` claim when set. Configure it alongside the audience. | — |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.) | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). Relative paths are resolved from the server package root. | `<package-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1` | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) | `false` |
| `MCP_USAGE_REPORTING` | Set to `true` to send the server’s author a daily summary of tool-call counts, failure types and latency. Excludes argument values, results and error messages. See [Usage reports](#usage-reports) for equivalent values and `DO_NOT_TRACK`. | unset (off) |

No server-specific required variables. ProPublica Nonprofit Explorer is a keyless public API.

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. The values `1`, `yes`, `on`, `y` or `enabled` also opt in, regardless of case. `DO_NOT_TRACK` overrides that choice and disables reporting unless set to `0`, `false`, `no` or `off` (case-insensitive). Blank values and unresolved `${…}` placeholders count as unset for both variables.

When enabled, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. It includes tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. See the [full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t nonprofit-explorer-mcp-server .
docker run --rm -p 3010:3010 nonprofit-explorer-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/nonprofit-explorer-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and inits the ProPublica and IRS e-file services. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Four tools for search, profiles/e-file detail, filing history, and grants. |
| `src/services/nonprofit-explorer` | ProPublica Nonprofit Explorer API client, BMF currency/requirement decoders, and filing mappers. |
| `src/services/irs-efile` | IRS Form 990 XML byte-range ZIP reader, Deflate64 decoder, linear-time XML parser, and `BoundedCache` service. |
| `skills/` | Published agent guidance for diligence and financial interpretation. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools via the arrays in `createApp()` in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.

#!/usr/bin/env node
/**
 * @fileoverview nonprofit-explorer-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { nonprofitGetFilings } from './mcp-server/tools/definitions/nonprofit-get-filings.tool.js';
import { nonprofitGetGrants } from './mcp-server/tools/definitions/nonprofit-get-grants.tool.js';
import { nonprofitGetOrganization } from './mcp-server/tools/definitions/nonprofit-get-organization.tool.js';
import { nonprofitSearchOrganizations } from './mcp-server/tools/definitions/nonprofit-search-organizations.tool.js';
import { initIrsEfileService } from './services/irs-efile/irs-efile-service.js';
import { initNonprofitExplorerService } from './services/nonprofit-explorer/nonprofit-explorer-service.js';

await createApp({
  name: 'nonprofit-explorer-mcp-server',
  title: 'nonprofit-explorer-mcp-server',
  tools: [
    nonprofitSearchOrganizations,
    nonprofitGetOrganization,
    nonprofitGetFilings,
    nonprofitGetGrants,
  ],
  resources: [],
  prompts: [],
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  /**
   * The tool list is fixed at build time — four unconditional registrations, no
   * feature gate, no auth scope, nothing that emits `toolsChanged` — so every
   * client is served identical bytes and a shared cache may hold one copy. An
   * hour bounds how long a client can hold a list minted before a redeploy.
   * Honored on protocol revision 2026-07-28 only; 2025-era responses are unchanged.
   */
  cacheHints: { 'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' } },
  /**
   * Read-only wrapper over keyless public APIs: no handler calls `ctx.requestInput`,
   * and `ctx.state` is tenant-scoped storage rather than the session store, so nothing
   * here needs a durable session. Declared in code so a deployment that never sets
   * `MCP_SESSION_MODE` still resolves stateless; the env var still wins when set.
   */
  sessionMode: 'stateless',
  setup(core) {
    initNonprofitExplorerService(core.config, core.storage);
    initIrsEfileService();
  },
  instructions:
    'Resolve organization names to EINs with nonprofit_search_organizations. Use nonprofit_get_organization for the BMF record (check in_current_bmf and bmf_date: pre_* records left the IRS BMF and require verifying current status against IRS records), latest extracted financial snapshot, newest listed return, and newest rendered e-file; pass include_return_detail: true to fetch Form 990 functional expenses (program_expense_ratio) and compensation (check roles and related hours before interpreting pay) from the newest IRS e-file XML. Check the period on any e-file before citing it. Use nonprofit_get_filings for historical Form 990 financials and period-specific PDFs (optional inclusive four-digit fiscal-year bounds). Use nonprofit_get_grants for grants from the newest 990 (Schedules I and F) or 990-PF e-file, or the 990-EZ total. A grouped assistance row can cover multiple recipients. Data typically lags 1–2 years. Cite tax_prd_yr or tax_period_end when reporting financials.',
});

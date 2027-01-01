/**
 * @fileoverview Map one extracted ProPublica return using its own IRS form code.
 * @module services/nonprofit-explorer/map-filing
 */
import { formTypeLabel } from './filing-history.js';
import type { RawFiling } from './types.js';

/**
 * Build the executive-compensation summary. The form type picks the source field;
 * `amount` is null when the extract omits it.
 */
function buildExecComp(filing: RawFiling): {
  amount: number | null;
  field_name: 'compnsatncurrofcr' | 'compofficers' | null;
  form_type: '990' | '990-EZ' | '990-PF';
  note: string;
} {
  if (filing.formtype === 2) {
    // 990-PF: compofficers (may be null/absent in the extract)
    return {
      amount: filing.compofficers ?? null,
      field_name: 'compofficers',
      form_type: '990-PF',
      note: '990-PF: compensation of officers, directors, trustees.',
    };
  }

  if (filing.formtype === 1) {
    return {
      amount: null,
      field_name: null,
      form_type: '990-EZ',
      note: '990-EZ officer compensation is not extracted by this data source. Read Part IV of the source PDF for officer detail.',
    };
  }

  // Form 990: compnsatncurrofcr
  return {
    amount: filing.compnsatncurrofcr ?? null,
    field_name: 'compnsatncurrofcr',
    form_type: '990',
    note:
      filing.formtype === 0
        ? '990: total compensation of current officers, directors, trustees, and key employees. Read Part VII and, when applicable, Schedule J of the source return for per-officer compensation.'
        : 'Verify the form before interpreting compensation. If the return is Form 990, this field covers current officers, directors, trustees, and key employees. See Part VII and, when applicable, Schedule J for per-officer compensation.',
  };
}

/**
 * Combine 990-PF Part I line 6a column (a) gain (`totexcapgn >= 0`) and loss (`totexcapls <= 0`).
 * A single `0` with the opposite side absent cannot rule out a nonzero value on the missing side.
 */
function pfNetAssetSaleGain(filing: RawFiling): number | null {
  const gain = filing.totexcapgn ?? null;
  const loss = filing.totexcapls ?? null;
  if (gain !== null && gain > 0) return loss === null || loss === 0 ? gain : null;
  if (loss !== null && loss < 0) return gain === null || gain === 0 ? loss : null;
  if (gain === 0 && loss === 0) return 0;
  return null;
}

/** A partial extract cannot establish the combined amount, even when one line is zero. */
function sumBoth(a: number | null | undefined, b: number | null | undefined): number | null {
  return a != null && b != null ? a + b : null;
}

/** Preserve the historical 990 display fallback without using it to select additional lines. */
export function mapFiling(f: RawFiling) {
  const form = formTypeLabel(f.formtype);
  const full = form === '990';
  const ez = form === '990-EZ';
  const pf = form === '990-PF';
  const priorYears = pf ? f.undistrinccd : null;
  return {
    tax_prd_yr: f.tax_prd_yr ?? 0,
    tax_prd: f.tax_prd ?? 0,
    form_type: form ?? '990',
    ...(form === null && {
      form_type_note:
        'Unknown form type. The 990 label is a fallback. Form-specific figures may be unavailable.',
    }),
    pdf_url: f.pdf_url ?? null,
    updated: f.updated ?? null,
    total_revenue: f.totrevenue ?? null,
    total_expenses: f.totfuncexpns ?? null,
    total_assets: f.totassetsend ?? null,
    total_liabilities: f.totliabend ?? null,
    net_assets: (pf ? f.tfundnworth : ez ? f.totnetassetsend : f.totnetassetend) ?? null,
    contributions_and_grants: (pf ? f.grscontrgifts : ez ? f.totcntrbs : f.totcntrbgfts) ?? null,
    program_service_revenue: (pf ? null : ez ? f.prgmservrev : f.totprgmrevnue) ?? null,
    investment_income: pf
      ? sumBoth(f.intrstrvnue, f.dividndsamt)
      : ((ez ? f.othrinvstinc : f.invstmntinc) ?? null),
    tax_exempt_bond_investment_income: full ? (f.txexmptbndsproceeds ?? null) : null,
    royalties: full ? (f.royaltsinc ?? null) : null,
    gross_rents: full ? sumBoth(f.grsrntsreal, f.grsrntsprsnl) : pf ? (f.grsrents ?? null) : null,
    net_rental_income: full ? (f.netrntlinc ?? null) : null,
    net_gain_from_asset_sales:
      (full ? f.netgnls : ez ? f.gnsaleofastothr : pf ? pfNetAssetSaleGain(f) : null) ?? null,
    gaming_gross: full || ez ? (f.grsincgaming ?? null) : null,
    gaming_direct_expenses: full ? (f.lessdirgaming ?? null) : null,
    gaming_net: full ? (f.netincgaming ?? null) : null,
    net_inventory_sales:
      (full ? f.netincsales : ez ? f.grsprft : pf ? f.grsprofitbus : null) ?? null,
    membership_dues: ez ? (f.duesassesmnts ?? null) : null,
    other_revenue: (full ? f.miscrevtot11e : ez ? f.othrevnue : pf ? f.otherincamt : null) ?? null,
    grants_paid: pf ? (f.contrpdpbks ?? null) : null,
    distributable_amount: pf ? (f.distribamt ?? null) : null,
    charitable_disbursements: pf ? (f.totexpnsexempt ?? null) : null,
    minimum_investment_return: pf ? (f.cmpmininvstret ?? null) : null,
    undistributed_income: pf ? (f.undistribincyr ?? null) : null,
    prior_years_undistributed_income:
      priorYears === 'Y' || priorYears === 'N' ? priorYears === 'Y' : null,
    fair_market_value_assets: pf ? (f.fairmrktvalamt ?? null) : null,
    net_investment_income: pf ? (f.netinvstinc ?? null) : null,
    other_salaries_and_wages: ez || pf ? null : (f.othrsalwages ?? null),
    payroll_taxes: ez || pf ? null : (f.payrolltx ?? null),
    professional_fundraising_fees: ez || pf ? null : (f.profndraising ?? null),
    fundraising_events_gross: (pf ? null : ez ? f.grsrevnuefndrsng : f.grsincfndrsng) ?? null,
    fundraising_events_direct_expenses: ez || pf ? null : (f.lessdirfndrsng ?? null),
    fundraising_events_net: ez || pf ? null : (f.netincfndrsng ?? null),
    gaming_and_fundraising_direct_expenses: ez ? (f.direxpns ?? null) : null,
    gaming_and_fundraising_net: ez ? (f.netincfndrsng ?? null) : null,
    /** Part IX column (A) includes all functions. The extract lacks column (B). */
    program_expense_ratio: null,
    executive_compensation: buildExecComp(f),
  };
}

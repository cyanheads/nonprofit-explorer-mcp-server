/**
 * @fileoverview Parser for ProPublica's `organization.data_source` IRS BMF currency marker and
 * neutral departure notice builder for organizations removed from the current BMF.
 * @module services/nonprofit-explorer/bmf-currency
 */

/** Parsed IRS Business Master File currency fields derived from `organization.data_source`. */
export interface BmfCurrency {
  bmf_data_source: string | null;
  bmf_date: string | null;
  in_current_bmf: boolean | null;
}

const BMF_DATA_SOURCE_RE = /^(current|pre)_(\d{4})_(\d{2})_(\d{2})$/;

/** Verify that `(year, month, day)` is a real Gregorian calendar date in UTC. */
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Parse ProPublica's `organization.data_source` BMF provenance marker (`current_YYYY_MM_DD`,
 * `pre_YYYY_MM_DD`, `"xml_backfill"`, or unknown/missing values) without inferring currency
 * from unrecognized strings or impossible calendar dates.
 */
export function parseBmfDataSource(raw: string | null | undefined): BmfCurrency {
  if (raw == null) {
    return { bmf_data_source: null, bmf_date: null, in_current_bmf: null };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { bmf_data_source: null, bmf_date: null, in_current_bmf: null };
  }

  const match = BMF_DATA_SOURCE_RE.exec(trimmed);
  if (!match) {
    return { bmf_data_source: trimmed, bmf_date: null, in_current_bmf: null };
  }

  const [, prefix, yearStr, monthStr, dayStr] = match;
  if (!prefix || !yearStr || !monthStr || !dayStr) {
    return { bmf_data_source: trimmed, bmf_date: null, in_current_bmf: null };
  }

  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!isValidCalendarDate(year, month, day)) {
    return { bmf_data_source: trimmed, bmf_date: null, in_current_bmf: null };
  }

  return {
    bmf_data_source: trimmed,
    bmf_date: `${yearStr}-${monthStr}-${dayStr}`,
    in_current_bmf: prefix === 'current',
  };
}

/**
 * Build a neutral warning for organizations carrying a `pre_YYYY_MM_DD` BMF marker: their
 * BMF codes are last known values predating `bmfDate`, leaving the BMF does not prove
 * revocation, and current eligibility must be verified against IRS records.
 */
export function bmfDepartureNotice(orgName: string, strein: string, bmfDate: string): string {
  const trimmedName = orgName.trim();
  const subject = trimmedName.length > 0 ? `"${trimmedName}" (EIN ${strein})` : `EIN ${strein}`;
  return `${subject} is not in the current IRS Business Master File (left before ${bmfDate}). Its BMF exemption and deductibility codes are last known values predating ${bmfDate}, not current status. Leaving the BMF does not prove revocation, as closures and mergers also remove organizations; verify current eligibility against IRS records.`;
}

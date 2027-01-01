/**
 * @fileoverview Scalar fields shared by IRS compensation and grant records.
 * @module services/irs-efile/xml-fields
 */

/** Parse a trimmed XML numeric field strictly as a finite number, or `null` if absent/invalid. */
export function parseNumericField(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** Join `BusinessNameLine1Txt` and optional `BusinessNameLine2Txt` with a single space. */
export function joinBusinessName(line1: string | null, line2: string | null): string {
  const a = line1?.trim() ?? '';
  const b = line2?.trim() ?? '';
  if (a.length > 0 && b.length > 0) return `${a} ${b}`;
  return a.length > 0 ? a : b;
}

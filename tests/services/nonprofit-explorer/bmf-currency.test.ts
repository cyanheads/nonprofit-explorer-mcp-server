/**
 * @fileoverview Unit tests for IRS BMF data_source currency parsing and departure notices.
 * @module tests/services/nonprofit-explorer/bmf-currency.test
 */

import { describe, expect, it } from 'vitest';
import {
  bmfDepartureNotice,
  parseBmfDataSource,
} from '@/services/nonprofit-explorer/bmf-currency.js';

describe('parseBmfDataSource', () => {
  it.each([
    [
      'current_2026_12_18',
      { bmf_data_source: 'current_2026_12_18', bmf_date: '2026-12-18', in_current_bmf: true },
    ],
    [
      'current_2024_02_29',
      { bmf_data_source: 'current_2024_02_29', bmf_date: '2024-02-29', in_current_bmf: true },
    ],
    [
      'pre_2025_08_14',
      { bmf_data_source: 'pre_2025_08_14', bmf_date: '2025-08-14', in_current_bmf: false },
    ],
    [
      'pre_2024_02_29',
      { bmf_data_source: 'pre_2024_02_29', bmf_date: '2024-02-29', in_current_bmf: false },
    ],
    [
      '  pre_2025_08_14  ',
      { bmf_data_source: 'pre_2025_08_14', bmf_date: '2025-08-14', in_current_bmf: false },
    ],
    [
      '\tcurrent_2026_01_05\n',
      { bmf_data_source: 'current_2026_01_05', bmf_date: '2026-01-05', in_current_bmf: true },
    ],
  ])('parses valid BMF marker %j', (raw, expected) => {
    expect(parseBmfDataSource(raw)).toEqual(expected);
  });

  it.each([undefined, null, '', '   ', '\t\n'])(
    'returns all-null currency fields for blank or missing input %j',
    (raw) => {
      expect(parseBmfDataSource(raw)).toEqual({
        bmf_data_source: null,
        bmf_date: null,
        in_current_bmf: null,
      });
    },
  );

  it.each([
    ['xml_backfill', 'xml_backfill'],
    ['  xml_backfill  ', 'xml_backfill'],
    ['CURRENT_2026_12_18', 'CURRENT_2026_12_18'],
    ['PRE_2025_08_14', 'PRE_2025_08_14'],
    ['current_2026-12-18', 'current_2026-12-18'],
    ['current_2026_12_18_extra', 'current_2026_12_18_extra'],
    ['current_2026_1_5', 'current_2026_1_5'],
    ['current_', 'current_'],
    ['pre_', 'pre_'],
    ['post_2025_08_14', 'post_2025_08_14'],
    ['manual_override', 'manual_override'],
  ])('preserves raw non-BMF or malformed marker %j without inferring currency', (raw, trimmed) => {
    expect(parseBmfDataSource(raw)).toEqual({
      bmf_data_source: trimmed,
      bmf_date: null,
      in_current_bmf: null,
    });
  });

  it.each([
    'current_2025_02_29',
    'pre_2025_02_29',
    'pre_2025_02_30',
    'current_2025_13_01',
    'pre_2025_00_15',
    'current_2025_04_31',
    'pre_2025_01_00',
    'current_2100_02_29',
  ])('rejects impossible calendar date in %j while retaining bmf_data_source', (raw) => {
    expect(parseBmfDataSource(raw)).toEqual({
      bmf_data_source: raw,
      bmf_date: null,
      in_current_bmf: null,
    });
  });
});

describe('bmfDepartureNotice', () => {
  it('builds a neutral departure caveat citing org, EIN, cutoff date, and non-revocation causes', () => {
    const notice = bmfDepartureNotice('Liberty On The Rocks', '01-0927168', '2025-08-14');
    expect(notice).toContain('Liberty On The Rocks');
    expect(notice).toContain('01-0927168');
    expect(notice).toContain('2025-08-14');
    expect(notice).toContain('not in the current IRS Business Master File');
    expect(notice).toContain('last known');
    expect(notice).toMatch(/does not prove revocation/i);
    expect(notice).toMatch(/closures and mergers/i);
    expect(notice).toMatch(/IRS records/i);
  });

  it('omits empty quotes when orgName is blank', () => {
    const notice = bmfDepartureNotice('   ', '01-0927168', '2025-08-14');
    expect(notice).not.toContain('""');
    expect(notice).toContain('EIN 01-0927168');
    expect(notice).toContain('2025-08-14');
  });
});

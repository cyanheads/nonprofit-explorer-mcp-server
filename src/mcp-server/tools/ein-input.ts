/**
 * @fileoverview EIN input shared by the organization, filing, and grant lookups.
 * @module mcp-server/tools/ein-input
 */

import { z } from '@cyanheads/mcp-ts-core';

/** Keep the complete string grammar visible to clients that validate before calling. */
export const einInput = z
  .union([
    z.number().int().positive().describe('Integer EIN (530196605). Omit leading zeros.'),
    z
      .string()
      .regex(
        /^\s*\d{2}[-\s]?\d{7}\s*$/,
        'EIN must be 9 digits, e.g. 13-3433452, 133433452, or 13 3433452',
      )
      .describe(
        'Nine digits, optionally separated after the first two by one hyphen or whitespace character. Surrounding whitespace is accepted.',
      ),
  ])
  .describe(
    'Employer Identification Number from nonprofit_search_organizations. Supply an integer or a string such as "53-0196605", "530196605" or "53 0196605".',
  );

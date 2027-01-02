/// <reference types="vitest/globals" />
/**
 * formatLastUpdated() — the "Last updated on …" label of the partner dashboard, as an IST day.
 * (The clock is faked, so the fixed dates below never go stale.)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { formatLastUpdated } from '@/lib/sales-upload-utils';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-07T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('formatLastUpdated()', () => {
  it('A1: nothing to show for null, undefined or an invalid date', () => {
    expect(formatLastUpdated(null)).toBe('');
    expect(formatLastUpdated(undefined)).toBe('');
    expect(formatLastUpdated('not a date')).toBe('');
  });

  it('A2: day without zero-padding + month, for a Date or an ISO string', () => {
    expect(formatLastUpdated(new Date('2026-06-03T14:22:00Z'))).toBe('Last updated on 3 Jun');
    expect(formatLastUpdated('2026-06-03T14:22:00Z')).toBe('Last updated on 3 Jun');
  });

  it('A3: adds the year when it is not the current one', () => {
    expect(formatLastUpdated('2025-12-01T10:00:00Z')).toBe('Last updated on 1 Dec 2025');
  });

  it('A4: the day changes at midnight IST (18:30 UTC), not at midnight UTC', () => {
    expect(formatLastUpdated('2026-06-03T18:29:00Z')).toBe('Last updated on 3 Jun'); // 11:59 pm IST
    expect(formatLastUpdated('2026-06-03T18:31:00Z')).toBe('Last updated on 4 Jun'); // 12:01 am IST
  });

  it('A5: the year is the IST year, for the date and for "now"', () => {
    vi.setSystemTime(new Date('2025-12-31T19:00:00Z')); // 12:30 am IST, 1 Jan 2026
    expect(formatLastUpdated('2025-12-31T18:45:00Z')).toBe('Last updated on 1 Jan');
    expect(formatLastUpdated('2025-12-31T18:00:00Z')).toBe('Last updated on 31 Dec 2025');
  });
});

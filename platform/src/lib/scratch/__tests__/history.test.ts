// @vitest-environment node
/// <reference types="vitest/globals" />
/** lib/scratch/history (1b B3/B4) — URLs, file name + error parsing, labels. */
import { describe, it, expect } from 'vitest';
import { errorMessageOf, filenameFrom, historyXlsxUrl, managersLabel, unclaimedXlsxUrl, waitingLabel } from '../history';

describe('lib/scratch/history', () => {
  it('URLs carry only the non-blank filters', () => {
    expect(historyXlsxUrl('c 1', { scope: 'team', clubId: '', from: '2026-11-01' })).toBe('/api/scratch/campaigns/c%201/reports/redemption-history.xlsx?scope=team&from=2026-11-01');
    expect(unclaimedXlsxUrl('c1', {})).toBe('/api/scratch/campaigns/c1/unclaimed.xlsx');
  });
  it('filenameFrom reads Content-Disposition, else the fallback', () => {
    expect(filenameFrom('attachment; filename="scratch-history-DIW-2026-12-02.xlsx"', 'x.xlsx')).toBe('scratch-history-DIW-2026-12-02.xlsx');
    expect(filenameFrom(null, 'x.xlsx')).toBe('x.xlsx');
  });
  it('errorMessageOf: the server message, else plain words by status', () => {
    expect(errorMessageOf({ success: false, error: 'Not for you' }, 403)).toBe('Not for you');
    expect(errorMessageOf({ message: ['a', 'b'] }, 400)).toBe('a b');
    expect(errorMessageOf(null, 403)).toBe("You don't have access to this download.");
    expect(errorMessageOf(null, 500)).toMatch(/error 500/);
  });
  it('labels', () => {
    expect(waitingLabel(0)).toBe('Redeemed today');
    expect(waitingLabel(1)).toBe('Waiting 1 day since redeemed');
    expect(waitingLabel(4)).toBe('Waiting 4 days since redeemed');
    expect(waitingLabel('')).toBe('');
    expect(managersLabel('')).toBe('—');
  });
});

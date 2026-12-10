// @vitest-environment node
/// <reference types="vitest/globals" />
/** lib/scratch/outlets — URL building, campaign-list tolerance, formula-injection-safe "not applied" workbook. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';
import { buildNotAppliedWorkbook, outletIdLabel, outletIdLine, outletListLabel, scratchOutletsApi } from '../outlets';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
const reply = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data }) });

describe('scratchOutletsApi', () => {
  it('lookup encodes the trimmed code under the campaign', async () => {
    fetchMock.mockReturnValue(reply({ exists: false }));
    await scratchOutletsApi.lookup('c 1', ' ab/1 ');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/c%201/outlets/lookup?code=ab%2F1');
  });

  it('search (mapping switch): trimmed q + limit, passes the abort signal; lookupById by internal id', async () => {
    fetchMock.mockReturnValue(reply({ q: 'x', rows: [], hasMore: false }));
    const ctrl = new AbortController();
    await scratchOutletsApi.search('c1', '  sharma & sons ', { limit: 20, signal: ctrl.signal });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/c1/outlets/search?q=sharma+%26+sons&limit=20');
    expect(fetchMock.mock.calls[0][1]).toEqual({ signal: ctrl.signal });
    await scratchOutletsApi.search('c1', '');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/scratch/campaigns/c1/outlets/search');
    await scratchOutletsApi.lookupById('c1', 'clx 1');
    expect(fetchMock.mock.calls[2][0]).toBe('/api/scratch/campaigns/c1/outlets/lookup?outletId=clx%201');
  });

  it('outletIdLabel: blank ID shows "— (new, no ID yet)"', () => {
    expect(outletIdLabel('')).toBe('— (new, no ID yet)');
    expect(outletIdLabel(null)).toBe('— (new, no ID yet)');
    expect(outletIdLabel('A1')).toBe('A1');
  });

  it('outletIdLine (one outlet card): "ID A1" or "New outlet — ID to be added by head office" (server text mapped too)', () => {
    expect(outletIdLine('A1')).toBe('ID A1');
    expect(outletIdLine(null)).toBe('New outlet — ID to be added by head office');
    expect(outletIdLine('')).toBe('New outlet — ID to be added by head office');
    expect(outletIdLine('  ')).toBe('New outlet — ID to be added by head office');
    expect(outletIdLine('— (new, no ID yet)')).toBe('New outlet — ID to be added by head office');
  });

  it('outletListLabel (lists / sentences): "Name (A1)" or "Name (new outlet, no ID yet)", extras in the same brackets', () => {
    expect(outletListLabel('Ravi Kirana', 'A1')).toBe('Ravi Kirana (A1)');
    expect(outletListLabel('Ravi Kirana', null)).toBe('Ravi Kirana (new outlet, no ID yet)');
    expect(outletListLabel('Ravi Kirana', '')).toBe('Ravi Kirana (new outlet, no ID yet)');
    expect(outletListLabel(null, 'A1')).toBe('A1');
    expect(outletListLabel(null, null)).toBe('New outlet, no ID yet');
    expect(outletListLabel('Ravi Kirana', 'A1', 'ref R1')).toBe('Ravi Kirana (A1, ref R1)');
    expect(outletListLabel('Ravi Kirana', null, 'ref R1')).toBe('Ravi Kirana (new outlet, no ID yet, ref R1)');
    expect(outletListLabel(null, 'A1', 'ref R1')).toBe('A1 (ref R1)');
    expect(outletListLabel(null, null, 'ref R1')).toBe('New outlet, no ID yet (ref R1)');
    expect(outletListLabel('Ravi', 'A1', null, false, undefined)).toBe('Ravi (A1)');
    // the server's own no-ID text (e.g. a public page's outletCode) is mapped, never shown raw
    expect(outletListLabel('Ravi Kirana', '— (new, no ID yet)')).toBe('Ravi Kirana (new outlet, no ID yet)');
    expect(outletListLabel('— (new, no ID yet)', '')).toBe('New outlet, no ID yet');
  });

  it('confirm posts the same file to upload/:previewId/confirm', async () => {
    fetchMock.mockReturnValue(reply({ repeat: false }));
    const f = new File(['x'], 'o.xlsx');
    await scratchOutletsApi.confirm('c1', 'pv9', f);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/setup/campaigns/c1/outlets/upload/pv9/confirm');
    expect((fetchMock.mock.calls[0][1].body as FormData).get('file')).toBeInstanceOf(File);
  });

  it('campaigns accepts an array or { campaigns }', async () => {
    fetchMock.mockReturnValueOnce(reply([{ id: 'a', code: 'A', name: 'Alpha' }])).mockReturnValueOnce(reply({ campaigns: [{ id: 'b', code: 'B', name: 'Beta' }] }));
    expect(await scratchOutletsApi.campaigns()).toEqual({ ok: true, data: [{ id: 'a', code: 'A', name: 'Alpha' }] });
    expect(await scratchOutletsApi.campaigns()).toEqual({ ok: true, data: [{ id: 'b', code: 'B', name: 'Beta' }] });
  });
});

describe('buildNotAppliedWorkbook', () => {
  it('neutralises a formula-looking outlet ID', () => {
    const buf = buildNotAppliedWorkbook([{ rowNumber: 2, outletCode: '=HYPERLINK("http://x")', kind: 'REJECTED', reasons: ['bad'] }]);
    const wb = XLSX.read(buf, { type: 'array' });
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1 });
    expect(String(rows[1][1]).startsWith('=')).toBe(false);
    expect(rows[1][2]).toBe('Rejected');
  });
});

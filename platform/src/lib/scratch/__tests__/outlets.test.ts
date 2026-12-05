// @vitest-environment node
/// <reference types="vitest/globals" />
/** lib/scratch/outlets — URL building, campaign-list tolerance, formula-injection-safe "not applied" workbook. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';
import { buildNotAppliedWorkbook, scratchOutletsApi } from '../outlets';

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

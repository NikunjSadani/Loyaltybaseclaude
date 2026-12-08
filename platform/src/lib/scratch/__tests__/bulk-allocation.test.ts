// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * lib/scratch/allocation — bulk allocation by Excel: URLs, multipart / JSON bodies, file check, confirm-failure copy,
 * a server refusal never saved as a file.
 * Run: npx vitest run src/lib/scratch --maxWorkers=1 --minWorkers=1
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { bulkFileProblem, confirmFailure, scratchBulkAllocationApi } from '../allocation';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => 'application/json' } });
const file = () => new File(['x'], 'a.xlsx');

describe('scratchBulkAllocationApi', () => {
  it('preview posts the file to the campaign’s bulk-allocations/preview', async () => {
    fetchMock.mockResolvedValue(json({ success: true, data: { previewId: 'p' } }));
    const r = await scratchBulkAllocationApi.preview('c 1', file());
    expect(r).toEqual({ ok: true, data: { previewId: 'p' } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/scratch/campaigns/c%201/bulk-allocations/preview');
    expect(init.method).toBe('POST');
    expect((init.body as FormData).get('file')).toBeInstanceOf(File);
  });

  it('confirm sends JSON {previewId, fileSha256, acceptRepeatToken?}; 202 is ok', async () => {
    fetchMock.mockResolvedValue(json({ success: true, data: { runId: 'r' } }, 202));
    const r = await scratchBulkAllocationApi.confirm('c1', { previewId: 'pv1', fileSha256: 'abc', acceptRepeatToken: 'g1.x' });
    expect(r.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/scratch/campaigns/c1/bulk-allocations/confirm');
    expect(JSON.parse(init.body)).toEqual({ previewId: 'pv1', fileSha256: 'abc', acceptRepeatToken: 'g1.x' });
  });

  it('progress + latest URLs', async () => {
    fetchMock.mockResolvedValue(json({ success: true, data: { run: null } }));
    await scratchBulkAllocationApi.latest('c1');
    await scratchBulkAllocationApi.run('c1', 'r/1');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/scratch/campaigns/c1/bulk-allocations/runs/latest', '/api/scratch/campaigns/c1/bulk-allocations/runs/r%2F1']);
  });

  it('downloads: blob + file name; a JSON refusal comes back as the server message; network failure never throws', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'application/vnd.openxmlformats' : 'attachment; filename="t.xlsx"') },
      blob: async () => new Blob(['x']),
    });
    const ok = await scratchBulkAllocationApi.template('c1');
    expect(ok.ok && ok.data.fileName).toBe('t.xlsx');
    fetchMock.mockResolvedValueOnce(json({ success: false, error: 'This campaign has no clubs yet.' }, 422));
    expect(await scratchBulkAllocationApi.template('c1')).toMatchObject({ ok: false, message: 'This campaign has no clubs yet.' });
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await scratchBulkAllocationApi.previewRejectedXlsx('c1', file())).toMatchObject({ ok: false });
  });
});

describe('bulkFileProblem', () => {
  it('needs an .xlsx file of at most 10 MB', () => {
    expect(bulkFileProblem(null)).toMatch(/Choose/);
    expect(bulkFileProblem(new File(['x'], 'a.csv'))).toMatch(/\.xlsx/);
    expect(bulkFileProblem(new File(['x'], 'A.XLSX'))).toBeNull();
  });
});

describe('confirmFailure (S8)', () => {
  it.each([
    [{ status: 409, message: 'The preview is more than an hour old — x' }, 'EXPIRED', true],
    [{ status: 409, message: 'This file was not previewed here (or it changed since).' }, 'EXPIRED', true],
    [{ status: 409, message: 'A bulk allocation for this campaign is in progress (f) — it may already have allocated rows.' }, 'RUNNING', false],
    [{ status: 409, message: 'Gold needs 8, the pool has 6 (short by 2).' }, 'SHORTAGE', true],
    [{ status: 409, message: 'Allocation and retrieval are closed: This campaign has ended.' }, 'CLOSED', true],
    [{ status: 409, message: 'This file was allocated again (or continued) by someone since your preview.' }, 'CHANGED', true],
    [{ status: 503, message: 'Server busy.' }, 'NETWORK', false],
    [{ message: "Couldn't reach the server." }, 'NETWORK', false],
  ])('%o ⇒ %s', (r, kind, clear) => {
    const f = confirmFailure(r as { status?: number; message: string });
    expect(f.kind).toBe(kind);
    expect(f.clearPreview).toBe(clear);
    // The "retry is safe" suffix only for network / 5xx.
    expect(/never doubled/.test(f.message)).toBe(kind === 'NETWORK');
  });
});

/// <reference types="vitest/globals" />
/**
 * Payout Download History — "Download again" (owner 2026-12-22).
 *
 * DA1: the button fetches the copy PREVIEW first and shows the counts before any download
 * DA2: rows that have since changed → amber "copy of the original file … do not send it to the bank again" notice
 * DA3: "Download copy" GETs …/:id/file (never POSTs a new download) and saves it as "<code> (copy).xlsx"
 * DA4: a REBUILT copy lists its notes; an INCOMPLETE copy says so with both totals
 * DA5: a failed copy shows the server's error, never a success line
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach } from 'vitest';

const downloadBlob = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));

import DownloadAgain, { changedSummary } from '../_components/DownloadAgain';

const PREVIEW = {
  downloadId: 'd1', downloadCode: 'PD-2026-11-003', source: 'EXACT', fileName: 'payout-PD-2026-11-003 (copy).xlsx',
  rowCount: 12, totalPaise: 1234500, originalTotalPaise: 1234500, incomplete: false,
  changed: { total: 3, byState: { PAID: 2, FAILED: 1 } }, rebuildNotes: [],
};

function json(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, headers: new Headers({ 'Content-Type': 'application/json' }), json: () => Promise.resolve(body) });
}

function install(preview: unknown, file?: { ok: boolean; body?: unknown }) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/copy-preview')) return json({ success: true, data: preview });
    if (url.endsWith('/file')) {
      if (file && !file.ok) return json(file.body ?? { success: false, error: 'Nope' }, 400);
      return Promise.resolve({
        ok: true, status: 200,
        headers: new Headers({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        blob: () => Promise.resolve(new Blob(['xlsx'])),
      });
    }
    return json({ success: true, data: {} });
  }));
  return calls;
}

afterEach(() => { vi.unstubAllGlobals(); downloadBlob.mockReset(); });

describe('Download again', () => {
  it('DA1+DA2: shows the counts and the "do not send again" notice BEFORE downloading', async () => {
    const calls = install(PREVIEW);
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await userEvent.click(screen.getByRole('button', { name: 'Download again PD-2026-11-003' }));
    const alert = await screen.findByText(/This is a copy of the original file/);
    expect(alert.textContent).toContain('3 rows have since been marked PAID (2) / marked FAILED (1)');
    expect(alert.textContent).toContain('Do not send it to the bank again without checking');
    expect(screen.getByText(/12 rows · ₹12,345\.00/)).toBeInTheDocument();
    // Only the preview was read — nothing downloaded yet.
    expect(calls.map((c) => c.url)).toEqual(['/api/admin/credits/payout-downloads/d1/copy-preview']);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('DA3: "Download copy" GETs the file endpoint and saves it with the (copy) filename', async () => {
    const calls = install({ ...PREVIEW, changed: { total: 0, byState: {} } });
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await userEvent.click(screen.getByRole('button', { name: 'Download again PD-2026-11-003' }));
    expect(await screen.findByText(/No row has changed since/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(downloadBlob.mock.calls[0][1]).toBe('payout-PD-2026-11-003 (copy).xlsx');
    expect(calls.at(-1)).toEqual({ url: '/api/admin/credits/payout-downloads/d1/file', method: 'GET' });
    // Never a POST (a POST would generate a NEW download and claim payouts).
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(await screen.findByText(/Copy downloaded/)).toBeInTheDocument();
  });

  it('DA4: a rebuilt, incomplete copy shows its notes and both totals', async () => {
    install({
      ...PREVIEW, source: 'REBUILT', incomplete: true, totalPaise: 1000000, originalTotalPaise: 1234500,
      changed: { total: 1, byState: { MOVED: 1 } },
      rebuildNotes: ['This file was made before exact copies were kept, so it was rebuilt from the payout records.'],
    });
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await userEvent.click(screen.getByRole('button', { name: 'Download again PD-2026-11-003' }));
    const alert = await screen.findByText(/This copy is INCOMPLETE/);
    expect(alert.textContent).toContain('₹10,000.00');
    expect(alert.textContent).toContain('₹12,345.00');
    expect(alert.textContent).toContain('re-sent in a later file (1)');
    expect(screen.getByText(/rebuilt from the payout records/)).toBeInTheDocument();
  });

  it('DA5: a refused copy shows the server error and no success line', async () => {
    install(PREVIEW, { ok: false, body: { success: false, error: 'PD-2026-11-003 has no bank file to copy' } });
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await userEvent.click(screen.getByRole('button', { name: 'Download again PD-2026-11-003' }));
    await userEvent.click(await screen.findByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/has no bank file to copy/)).toBeInTheDocument();
    expect(screen.queryByText(/Copy downloaded/)).not.toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('changedSummary: singular wording', () => {
    expect(changedSummary({ total: 1, byState: { CANCELLED: 1 } })).toBe('1 row has since been cancelled (1)');
  });
});

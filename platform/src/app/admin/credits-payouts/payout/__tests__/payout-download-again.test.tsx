/// <reference types="vitest/globals" />
/**
 * Payout Download History — "Download again" (owner 2026-12-22; marking decision "mark it only if rows changed").
 *
 * DA1: opening fetches the PREVIEW only, focuses the panel heading; counts + "do not send again" notice are shown
 * DA2: rows changed → the confirm box is the "must NOT be uploaded as-is" one; download sends acknowledgeChanged=true
 * DA3: nothing changed → still a warning (original likely already at the bank) + "checked with finance" box;
 *      download sends acknowledgeSent=true; GET only (never a POST); saved as "<code> (copy).xlsx"
 * DA4: rebuilt + incomplete → notes and both totals; blocked (higher total) → no Download button
 * DA5: rowCount 0 → no Download button
 * DA6: X-Copy-Changed-Rows differs from the preview → not saved, new counts shown, must confirm again
 * DA7: a 409 with a fresh preview → new counts + re-confirm; other errors show the server text, never "Nothing was saved"
 * DA8: Close is labelled with the code and returns focus to the trigger
 * DA9: unmarked REBUILT copy (owner 2027-01-01) → case note + double-payment warning + notes; record-only confirm →
 *      acknowledgeRecordOnly=true; next step shown after saving; a 409 with a now-marked preview → re-confirm
 * DA10: a 409 with an UNCHANGED fresh preview (ack refused, e.g. ACK_MISMATCH) → the server's message, not RECHECK_NOTE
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
  rowCount: 12, totalPaise: 1234500, originalTotalPaise: 1234500, incomplete: false, blocked: false,
  marked: true, requiredAck: 'acknowledgeChanged',
  changed: { total: 3, byState: { PAID: 2, FAILED: 1 } }, rebuildNotes: [],
};
const UNCHANGED = { ...PREVIEW, marked: false, requiredAck: 'acknowledgeSent', changed: { total: 0, byState: {} } };

function json(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, headers: new Headers({ 'Content-Type': 'application/json' }), json: () => Promise.resolve(body) });
}
const xlsx = (changedRows: string) => Promise.resolve({
  ok: true, status: 200,
  headers: new Headers({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'X-Copy-Changed-Rows': changedRows }),
  blob: () => Promise.resolve(new Blob(['xlsx'])),
});

function install(previews: unknown[], file: () => Promise<unknown> = () => xlsx('3')) {
  const calls: Array<{ url: string; method: string }> = [];
  let i = 0;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/copy-preview')) return json({ success: true, data: previews[Math.min(i++, previews.length - 1)] });
    if (url.includes('/file')) return file();
    return json({ success: true, data: {} });
  }));
  return calls;
}

async function openIt() {
  await userEvent.click(screen.getByRole('button', { name: 'Download again PD-2026-11-003' }));
}

afterEach(() => { vi.unstubAllGlobals(); downloadBlob.mockReset(); });

describe('Download again', () => {
  it('DA1+DA2: preview first (focus on heading); changed rows → "must NOT be uploaded" confirm → acknowledgeChanged', async () => {
    const calls = install([PREVIEW]);
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    const alert = await screen.findByText(/This is a copy of the original file/);
    expect(alert.textContent).toContain('3 rows have since been marked PAID (2) / marked FAILED (1)');
    expect(alert.textContent).toContain('Do not send it to the bank again without checking');
    expect(screen.getByText(/12 rows · ₹12,345\.00/)).toBeInTheDocument();
    expect(screen.getByText('Copy of the original file — PD-2026-11-003')).toHaveFocus();
    expect(calls.map((c) => c.url)).toEqual(['/api/admin/credits/payout-downloads/d1/copy-preview']);

    const btn = screen.getByRole('button', { name: /Download copy/ });
    expect(btn).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /must NOT be uploaded to the bank as-is/ }));
    await userEvent.click(btn);
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(calls.at(-1)).toEqual({ url: '/api/admin/credits/payout-downloads/d1/file?acknowledgeChanged=true', method: 'GET' });
  });

  it('DA3: nothing changed → warning + "checked with finance" confirm → acknowledgeSent; GET only; (copy) filename', async () => {
    const calls = install([UNCHANGED], () => xlsx('0'));
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    expect(await screen.findByText(/original\s+file was already handed to the bank/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: /checked with finance that the original file was NOT uploaded/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(downloadBlob.mock.calls[0][1]).toBe('payout-PD-2026-11-003 (copy).xlsx');
    expect(calls.at(-1)!.url).toBe('/api/admin/credits/payout-downloads/d1/file?acknowledgeSent=true');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(await screen.findByText(/Copy downloaded/)).toBeInTheDocument();
  });

  it('DA4: rebuilt + incomplete shows notes and both totals; a BLOCKED copy has no Download button', async () => {
    install([{
      ...PREVIEW, source: 'REBUILT', incomplete: true, totalPaise: 1000000, originalTotalPaise: 1234500,
      changed: { total: 1, byState: { MOVED: 1 } },
      rebuildNotes: ['This file was made before exact copies were kept, so it was rebuilt from the payout records.'],
    }]);
    const { unmount } = render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    const alert = await screen.findByText(/This copy is INCOMPLETE/);
    expect(alert.textContent).toContain('₹10,000.00');
    expect(alert.textContent).toContain('₹12,345.00');
    expect(alert.textContent).toContain('re-sent in a later file (1)');
    expect(screen.getByText(/rebuilt from the payout records/)).toBeInTheDocument();
    unmount();
    vi.unstubAllGlobals();

    install([{ ...PREVIEW, source: 'REBUILT', incomplete: true, blocked: true, totalPaise: 2000000 }]);
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    expect(await screen.findByText(/This copy cannot be downloaded/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Download copy/ })).not.toBeInTheDocument();
  });

  it('DA5: a copy with no rows offers no Download button', async () => {
    install([{ ...PREVIEW, rowCount: 0, totalPaise: 0 }]);
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await screen.findByText(/0 rows/);
    expect(screen.queryByRole('button', { name: /Download copy/ })).not.toBeInTheDocument();
  });

  it('DA6: changed-row count differs on download → not saved; new counts; must confirm again', async () => {
    install([UNCHANGED, PREVIEW], () => xlsx('3'));
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('checkbox', { name: /checked with finance/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/statuses changed while the copy was being prepared/)).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(screen.getByText(/3 rows have since been/)).toBeInTheDocument();
    // Fresh confirmation needed (now the "must NOT be uploaded" box, unticked).
    expect(screen.getByRole('checkbox', { name: /must NOT be uploaded/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: /Download copy/ })).toBeDisabled();
  });

  it('DA7: a 409 with a fresh preview → new counts + re-confirm; other errors show the server text (no "Nothing was saved")', async () => {
    install([UNCHANGED], () => json({ success: false, error: 'No copy was made', details: { preview: PREVIEW } }, 409));
    const { unmount } = render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('checkbox', { name: /checked with finance/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/statuses changed while the copy was being prepared/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /must NOT be uploaded/ })).not.toBeChecked();
    unmount();
    vi.unstubAllGlobals();

    install([PREVIEW], () => json({ success: false, error: 'PD-2026-11-003 has no bank file to copy' }, 400));
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('checkbox', { name: /must NOT be uploaded/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/has no bank file to copy/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was saved/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Copy downloaded/)).not.toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('DA8: Close is labelled with the code and returns focus to the trigger', async () => {
    install([PREVIEW]);
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('button', { name: 'Close copy of PD-2026-11-003' }));
    expect(screen.queryByRole('region', { name: /Copy of PD-2026-11-003/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download again PD-2026-11-003' })).toHaveFocus());
  });

  it('DA9 (owner 2027-01-01, Option B): unmarked REBUILT copy → case note + double-payment warning + rebuild notes; record-only confirm → acknowledgeRecordOnly', async () => {
    const REBUILT_OK = {
      ...UNCHANGED, source: 'REBUILT', rebuiltUnmarked: true, requiredAck: 'acknowledgeRecordOnly', originalRowCount: null,
      caseNote: 'Rebuilt copy — every row is still awaiting the bank result and the total matches the original exactly (12 rows, ₹12345.00), so it is not marked and can be used to upload UTRs.',
      rebuildNotes: ["This file was made before exact copies were kept, so it was rebuilt from the payout records. Bank details are the ones frozen with the original file; the Phone and Deactivated columns show TODAY's values, and the row order may differ from the original."],
    };
    const calls = install([REBUILT_OK], () => xlsx('0'));
    const { unmount } = render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    expect(await screen.findByText(/so it is not marked and can be used to upload UTRs/)).toBeInTheDocument();
    // The double-payment warning stays visible, and so do the rebuild notes.
    expect(screen.getByText(/Sending this copy as well could pay these outlets twice/)).toBeInTheDocument();
    expect(screen.getByText(/row order may differ from the original/)).toBeInTheDocument();
    // Never the "checked with finance … NOT uploaded" box — the bank already has the original.
    expect(screen.queryByRole('checkbox', { name: /checked with finance/ })).not.toBeInTheDocument();
    const box = screen.getByRole('checkbox', {
      name: "I'll use this copy only to record bank results (UTRs). I will NOT send it to the bank — the original was already sent.",
    });
    expect(screen.getByRole('button', { name: /Download copy/ })).toBeDisabled();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(calls.at(-1)).toEqual({ url: '/api/admin/credits/payout-downloads/d1/file?acknowledgeRecordOnly=true', method: 'GET' });
    // The next step is spelled out after the record-only copy is saved.
    expect(await screen.findByText(/Fill in UTR \/ Success\/Failure and upload it on this download's UTR upload\. Do NOT send it to the bank\./)).toBeInTheDocument();
    unmount();
    vi.unstubAllGlobals();
    downloadBlob.mockReset();

    // A row settles between preview and download → the server refuses (409) with a MARKED preview → re-confirm.
    const NOW_MARKED = {
      ...PREVIEW, source: 'REBUILT', rebuiltUnmarked: false, changed: { total: 1, byState: { PAID: 1 } },
      caseNote: 'Rebuilt copy — marked as a COPY because 1 row has changed since. It cannot be used to upload UTRs.',
    };
    install([REBUILT_OK], () => json({ success: false, error: 'No copy was made', details: { preview: NOW_MARKED } }, 409));
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('checkbox', { name: /only to record bank results/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/statuses changed while the copy was being prepared/)).toBeInTheDocument();
    expect(screen.getByText(/It cannot be used to upload UTRs\./)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /must NOT be uploaded/ })).not.toBeChecked();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('DA10: a 409 whose fresh preview is the SAME state (ack refused, e.g. ACK_MISMATCH) shows the server message, not the "statuses changed" note', async () => {
    const serverMsg = 'No copy was made — a confirmation that does not apply to this copy was also sent. Reload the page and confirm again.';
    install([UNCHANGED], () => json({ success: false, error: serverMsg, details: { code: 'ACK_MISMATCH', preview: UNCHANGED } }, 409));
    render(<DownloadAgain downloadId="d1" downloadCode="PD-2026-11-003" />);
    await openIt();
    await userEvent.click(await screen.findByRole('checkbox', { name: /checked with finance/ }));
    await userEvent.click(screen.getByRole('button', { name: /Download copy/ }));
    expect(await screen.findByText(/a confirmation that does not apply to this copy was also sent/)).toBeInTheDocument();
    expect(screen.queryByText(/statuses changed while the copy was being prepared/)).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /checked with finance/ })).not.toBeChecked();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('changedSummary: singular wording', () => {
    expect(changedSummary({ total: 1, byState: { CANCELLED: 1 } })).toBe('1 row has since been cancelled (1)');
  });
});

/// <reference types="vitest/globals" />
/**
 * /scratch/setup/outlets — outlet-list upload (WP-W2, design §5.1/§7.1): template link per campaign, preview with
 * every rejected / conflict row and its reason (loud), confirm with the SAME file + previewId, stale preview handled,
 * result lists what was not applied.
 * Run: npx vitest run src/app/scratch/setup/outlets/__tests__/outlets-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  templateUrl: (id: string) => `/api/scratch/setup/campaigns/${id}/outlets/template`,
  campaigns: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  list: vi.fn(),
  uploads: vi.fn(),
  lookup: vi.fn(),
  buildNotApplied: vi.fn((_rows: unknown[]) => new ArrayBuffer(1)),
}));
vi.mock('@/lib/scratch/outlets', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/outlets')>();
  return { ...actual, scratchOutletsApi: api, buildNotAppliedWorkbook: (rows: unknown[]) => api.buildNotApplied(rows) };
});

import ScratchOutletsPage from '../page';

const PREVIEW = {
  previewId: 'pv1',
  uploadId: 'up1',
  fileName: 'outlets.xlsx',
  fileSha256: 'a'.repeat(64),
  campaign: { id: 'c1', code: 'DIW', name: 'Diwali' },
  formatHint: '5–10 digits', // the server's human description (walkthrough #2 F-c) — never the raw pattern
  rowsInFile: 6,
  blankRows: 0,
  counts: { new: 1, update: 1, unchanged: 0, rejected: 3, conflict: 1, warnings: 1, kept: 0, kycLinked: 1 },
  rejected: [
    { rowNumber: 4, outletCode: 'AB1', reasons: ['Outlet ID "AB1" does not match the campaign\'s outlet-ID format'] },
    // shared list mobile (owner 2026-11-30): EVERY row of that mobile is rejected, naming the other rows
    { rowNumber: 6, outletCode: '66666', name: 'P', reasons: ['Mobile ••••7777 is used on row 7 (outlet 77777) of this file — a list mobile can belong to only one outlet.'] },
    { rowNumber: 7, outletCode: '77777', name: 'Q', reasons: ['Mobile ••••7777 is used on row 6 (outlet 66666) of this file — a list mobile can belong to only one outlet.'] },
  ],
  conflicts: [{ rowNumber: 5, outletCode: '33333', kind: 'CONFLICT', name: null, mobileMasked: '••••0000', zone: null, changes: [], kept: [], warnings: [], reasons: ['Mobile ••••0000 is already bound to outlet 99999'], kycLinkedTo: null }],
  warnings: [{ rowNumber: 2, outletCode: '12345', kind: 'NEW', name: 'Sharma', mobileMasked: '••••3210', zone: null, changes: [], kept: [], warnings: ['Matches 2 portal outlets that differ only in upper / lower case (12345, 12345a)'], reasons: [], kycLinkedTo: '12345' }],
  newRows: { rows: [{ rowNumber: 2, outletCode: '12345', kind: 'NEW', name: 'Sharma', mobileMasked: '••••3210', mobile: '9876543210', zone: null, changes: [], kept: [], warnings: [], reasons: [], kycLinkedTo: '12345' }], total: 1, truncated: false },
  updateRows: { rows: [{ rowNumber: 3, outletCode: '22222', kind: 'UPDATE', name: 'X', mobileMasked: null, zone: null, changes: ['Name set to "X" (locked for reps)'], kept: [], warnings: [], reasons: [], kycLinkedTo: null }], total: 1, truncated: false },
  unchangedRows: { rows: [], total: 0, truncated: false },
};

const file = new File(['x'], 'outlets.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

beforeEach(() => {
  vi.clearAllMocks();
  api.campaigns.mockResolvedValue({ ok: true, data: [{ id: 'c1', code: 'DIW', name: 'Diwali' }] });
  api.list.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [] } });
  api.uploads.mockResolvedValue({ ok: true, data: [] });
});

async function choose() {
  render(<ScratchOutletsPage />);
  await screen.findByRole('link', { name: /download template/i });
  const input = screen.getByLabelText(/outlet list file/i) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

describe('Scratch outlet list page', () => {
  it('auto-selects the only campaign and links its template', async () => {
    render(<ScratchOutletsPage />);
    const link = await screen.findByRole('link', { name: /download template/i });
    expect(link.getAttribute('href')).toBe('/api/scratch/setup/campaigns/c1/outlets/template');
  });

  it('a failed campaign read is shown loudly', async () => {
    api.campaigns.mockResolvedValue({ ok: false, message: 'Not found', status: 404 });
    render(<ScratchOutletsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Not found/);
  });

  it('preview lists counts, every rejected row and every conflict with its reason', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await screen.findByText(/does not match the campaign's outlet-ID format/);
    expect(api.preview).toHaveBeenCalledWith('c1', file);
    expect(screen.getByText(/already bound to outlet 99999/)).toBeInTheDocument();
    expect(screen.getByText(/Matches 2 portal outlets/)).toBeInTheDocument();
    // shared-mobile rows are listed as not applied (Rejected), each naming the other row
    expect(screen.getByText(/used on row 7 \(outlet 77777\)/)).toBeInTheDocument();
    expect(screen.getByText(/used on row 6 \(outlet 66666\)/)).toBeInTheDocument();
    expect(screen.getByText('4 rows will NOT be applied')).toBeInTheDocument();
    expect(screen.getByTestId('count-rejected')).toHaveTextContent('3');
    // the page says up front that a shared mobile is rejected
    expect(screen.getByText(/rows that share a mobile/)).toBeInTheDocument();
    expect(screen.getByTestId('count-conflict')).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: /confirm 2 outlets/i })).toBeInTheDocument();
    // staff see the outlet mobile in full in the preview too (owner 2026-11-30) — same as the outlet list
    expect(screen.getAllByText('9876543210').length).toBeGreaterThan(0);
  });

  it('confirm sends the previewId + same file and shows the result incl. what was not applied', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    api.confirm.mockResolvedValue({
      ok: true,
      data: { repeat: false, uploadId: 'up1', created: 1, updated: 1, unchanged: 0, notApplied: 4, rejected: PREVIEW.rejected, conflicts: PREVIEW.conflicts, warnings: [] },
    });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    fireEvent.click(await screen.findByRole('button', { name: /confirm 2 outlets/i }));
    await screen.findByText(/1 added, 1 updated/);
    expect(api.confirm).toHaveBeenCalledWith('c1', 'pv1', file);
    // 1 bad ID + 2 shared-mobile rows + 1 conflict
    expect(screen.getByText(/4 rows were not applied/)).toBeInTheDocument();
    expect(screen.getByText(/used on row 7 \(outlet 77777\)/)).toBeInTheDocument();
  });

  it('a 10,000-row bad file: only the first 200 not-applied rows are drawn, with a loud note; Download has ALL rows', async () => {
    const rejected = Array.from({ length: 10_000 }, (_, i) => ({ rowNumber: i + 2, outletCode: `X${i}`, reasons: [`Bad row ${i}`] }));
    api.preview.mockResolvedValue({ ok: true, data: { ...PREVIEW, rejected, conflicts: [], counts: { ...PREVIEW.counts, rejected: 10_000, conflict: 0 } } });
    const createObjectURL = vi.fn(() => 'blob:x');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined); // jsdom can't navigate
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    expect(await screen.findByText('10000 rows will NOT be applied')).toBeInTheDocument();
    expect(screen.getByTestId('row-cap-note')).toHaveTextContent('Showing the first 200 of 10,000 rows not applied — use Download for the full list.');
    expect(screen.getByText('Bad row 199')).toBeInTheDocument();
    expect(screen.queryByText('Bad row 200')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(api.buildNotApplied).toHaveBeenCalledTimes(1);
    expect((api.buildNotApplied.mock.calls[0][0] as unknown[]).length).toBe(10_000);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });

  it('a small file shows every not-applied row and no cap note', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await screen.findByText('4 rows will NOT be applied');
    expect(screen.queryByTestId('row-cap-note')).not.toBeInTheDocument();
  });

  it('a stale preview (409) tells the admin to preview again and drops the old preview', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    api.confirm.mockResolvedValue({ ok: false, status: 409, message: 'This preview is no longer current — preview the file again.' });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    fireEvent.click(await screen.findByRole('button', { name: /confirm 2 outlets/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer current/);
    await waitFor(() => expect(screen.queryByRole('button', { name: /confirm 2 outlets/i })).toBeNull());
  });

  it('search is debounced and an older, slower answer never replaces the newer one (UI/UX audit)', async () => {
    const row = (code: string) => ({ id: code, outletCode: code, name: null, nameLocked: false, inList: true, listMobile: null, boundMobileMasked: null, kycLinked: false, redeemed: false, cardsIssued: 0 });
    let releaseOld!: () => void;
    api.list.mockImplementation(async (_c: string, o: { q: string }) => {
      if (o.q === '11') return new Promise((res) => (releaseOld = () => res({ ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [row('OLD11')] } })));
      if (o.q === '111') return { ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [row('NEW111')] } };
      return { ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [] } };
    });
    render(<ScratchOutletsPage />);
    const search = await screen.findByLabelText('Search outlets');
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1));
    fireEvent.change(search, { target: { value: '1' } });
    fireEvent.change(search, { target: { value: '11' } });
    await waitFor(() => expect(api.list).toHaveBeenCalledWith('c1', expect.objectContaining({ q: '11' })));
    expect(api.list).not.toHaveBeenCalledWith('c1', expect.objectContaining({ q: '1' })); // debounced
    fireEvent.change(search, { target: { value: '111' } });
    expect(await screen.findByText('NEW111')).toBeInTheDocument();
    releaseOld();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('OLD11')).toBeNull();
    expect(screen.getByText('NEW111')).toBeInTheDocument();
  });
});

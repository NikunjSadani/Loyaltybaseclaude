/// <reference types="vitest/globals" />
/**
 * /scratch/setup/outlets — outlet-list upload (WP-W2, design §5.1/§7.1): template link per campaign, preview with
 * every rejected / conflict row and its reason (loud), confirm with the SAME file + previewId, stale preview handled,
 * result lists what was not applied.
 * Run: npx vitest run src/app/scratch/setup/outlets/__tests__/outlets-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  templateUrl: (id: string) => `/api/scratch/setup/campaigns/${id}/outlets/template`,
  campaigns: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  list: vi.fn(),
  uploads: vi.fn(),
  lookup: vi.fn(),
  duplicates: vi.fn(),
  sameShop: vi.fn(),
  undoId: vi.fn(),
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

/** Open one closed line of the page by its title. */
const openLine = async (name: RegExp) => fireEvent.click(await screen.findByRole('button', { name, expanded: false }));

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
    await openLine(/4 rows will NOT be applied/);
    await screen.findByText(/does not match the campaign's outlet-ID format/);
    expect(api.preview).toHaveBeenCalledWith('c1', file);
    expect(screen.getByText(/already bound to outlet 99999/)).toBeInTheDocument();
    await openLine(/1 row to check/);
    expect(screen.getByText(/Matches 2 portal outlets/)).toBeInTheDocument();
    // shared-mobile rows are listed as not applied (Rejected), each naming the other row
    expect(screen.getByText(/used on row 7 \(outlet 77777\)/)).toBeInTheDocument();
    expect(screen.getByText(/used on row 6 \(outlet 66666\)/)).toBeInTheDocument();
    expect(screen.getByText('4 rows will NOT be applied')).toBeInTheDocument();
    expect(screen.getByTestId('not-applied')).toHaveTextContent('3 rejected · 1 conflict');
    // the page says up front that a shared mobile is rejected
    expect(screen.getByText(/rows that share a mobile/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm 2 outlets/i })).toBeInTheDocument();
    await openLine(/1 new outlet/);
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
    // 1 bad ID + 2 shared-mobile rows + 1 conflict — the count shows while closed
    expect(screen.getByText(/4 rows were not applied/)).toBeInTheDocument();
    expect(screen.queryByText(/used on row 7/)).toBeNull();
    await openLine(/4 rows were not applied/);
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
    await openLine(/10000 rows will NOT be applied/);
    expect(screen.getByTestId('row-cap-note')).toHaveTextContent('Showing the first 200 of 10,000 rows not applied — use Download for the full list.');
    expect(screen.getByText('Bad row 199')).toBeInTheDocument();
    expect(screen.queryByText('Bad row 200')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download rows not applied' }));
    expect(api.buildNotApplied).toHaveBeenCalledTimes(1);
    expect((api.buildNotApplied.mock.calls[0][0] as unknown[]).length).toBe(10_000);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });

  it('a small file shows every not-applied row and no cap note', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await openLine(/4 rows will NOT be applied/);
    expect(screen.getByText(/used on row 7/)).toBeInTheDocument();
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

describe('Scratch outlet list page — "Outlet beats + ISR mapping" switch (owner 2026-12-07)', () => {
  const listRow = {
    id: 'clnew0000000001', outletCode: '', name: 'Ravi Kirana', nameLocked: false, inList: false, listMobile: null, boundMobileMasked: '••••0001',
    zone: null, kycLinked: false, hasUpi: false, redeemed: true, cardsIssued: 1, cumulativeCases: '4', updatedAt: '2026-12-07T00:00:00Z',
    noIdYet: true, newOutletRef: 'clnew0000000001', beatId: null, beatName: 'Andheri Mon', isr: 'ISR1 · Ravi',
  };

  it('switch ON: list shows Beat + ISR, and a no-ID outlet shows "— (new, no ID yet)" with its New outlet ref', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [listRow], mappingEnabled: true } });
    render(<ScratchOutletsPage />);
    const cell = await screen.findByTestId('no-id-yet');
    expect(cell).toHaveTextContent('— (new, no ID yet)');
    expect(cell).toHaveTextContent('New outlet ref: clnew0000000001');
    expect(screen.getByRole('columnheader', { name: 'Beat' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'ISR' })).toBeInTheDocument();
    expect(screen.getByText('ISR1 · Ravi')).toBeInTheDocument();
  });

  it('switch OFF: no Beat / ISR columns (as before)', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [{ ...listRow, outletCode: 'A1', noIdYet: undefined, isr: undefined }] } });
    render(<ScratchOutletsPage />);
    await screen.findByText('A1');
    expect(screen.queryByRole('columnheader', { name: 'Beat' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'ISR' })).toBeNull();
  });

  it('preview with the switch ON shows the Beat and ISR of each row (unmapped said plainly)', async () => {
    api.preview.mockResolvedValue({
      ok: true,
      data: {
        ...PREVIEW,
        mappingEnabled: true,
        newRows: { rows: [{ ...PREVIEW.newRows.rows[0], beatId: 'B1', beatName: 'Mon', isr: null, newOutletRef: null }], total: 1, truncated: false },
      },
    });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await openLine(/1 new outlet/);
    expect(await screen.findByText('B1 · Mon')).toBeInTheDocument();
    expect(screen.getAllByText('Unmapped (anyone)').length).toBeGreaterThan(0);
  });
});

describe('Scratch outlet list page — audit fixes 2026-12-08', () => {
  const listRow = {
    id: 'clnew0000000001', outletCode: '', name: 'Ravi Kirana', nameLocked: false, inList: false, listMobile: null, boundMobileMasked: null,
    zone: null, kycLinked: false, hasUpi: false, redeemed: false, cardsIssued: 0, cumulativeCases: '0', updatedAt: '2026-12-07T00:00:00Z',
    noIdYet: true, newOutletRef: 'clnew0000000001', beatId: null, beatName: 'Mon', isr: null, sameShopAs: null, undo: null,
  };
  const coded = { ...listRow, id: 'o2', outletCode: '55555', noIdYet: false, newOutletRef: null, undo: { id: 'a1', kind: 'ID_GIVEN' } };
  const asGifsy = () => localStorage.setItem('user', JSON.stringify({ role: 'GIFSY_ADMIN' }));

  it('possible duplicates: "Check now" lists same-beat look-alikes (non-blocking)', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [listRow], mappingEnabled: true } });
    api.duplicates.mockResolvedValue({ ok: true, data: { checkedOutlets: 2, truncated: false, beatsNotChecked: [], pairs: [{ beat: 'Mon', why: 'SAME_NAME', a: { id: 'a', outletCode: '111', noIdYet: false, newOutletRef: null, name: 'Ravi Kirana' }, b: { id: 'b', outletCode: null, noIdYet: true, newOutletRef: 'b', name: 'ravi kirana' } }] } });
    render(<ScratchOutletsPage />);
    await openLine(/Possible duplicate outlets/);
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByTestId('possible-duplicates')).toHaveTextContent('Beat Mon · Same name: Ravi Kirana (111) ↔ ravi kirana (new outlet, no ID yet, ref b)');
  });

  it('switch OFF: no duplicates card', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [] } });
    render(<ScratchOutletsPage />);
    await screen.findByRole('link', { name: /download template/i });
    expect(screen.queryByText('Possible duplicate outlets')).toBeNull();
  });

  it('Gifsy: "Same shop as…" (needs ID + reason) and "Undo wrong ID"; head office never sees them', async () => {
    asGifsy();
    api.list.mockResolvedValue({ ok: true, data: { total: 2, page: 1, pageSize: 50, rows: [listRow, coded], mappingEnabled: true } });
    api.sameShop.mockResolvedValue({ ok: true, data: { outletId: listRow.id, sameShopAs: { outletCode: '111', name: 'X' }, tds: { registerRows: 2 } } });
    api.undoId.mockResolvedValue({ ok: true, data: { outletId: 'o2', kind: 'ID_GIVEN', removedOutletId: '55555', tds: { restoredRows: 1, notRestored: [], laterRows: 0, payee: 'LEFT_ALONE', notes: ["The payee under Outlet ID 55555 is not provably this outlet's — it was left alone."] } } });
    render(<ScratchOutletsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Same shop as…' }));
    const go = screen.getByRole('button', { name: 'Move to that outlet' });
    expect(go).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Outlet ID of that shop'), { target: { value: '111' } });
    expect(screen.getByLabelText('Reason')).toHaveAttribute('aria-describedby', 'gifsy-action-reason-hint');
    expect(screen.getByText(/At least 5 characters/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'owner confirmed same shop' } });
    fireEvent.click(go);
    await waitFor(() => expect(api.sameShop).toHaveBeenCalledWith('c1', listRow.id, { outletCode: '111', reason: 'owner confirmed same shop' }));
    expect(await screen.findByTestId('gifsy-action-done')).toHaveTextContent('same shop as 111 — 2 194R row(s) moved');
    fireEvent.click(screen.getByRole('button', { name: 'Undo wrong ID' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'wrong ID typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.undoId).toHaveBeenCalledWith('c1', 'o2', { reason: 'wrong ID typed' }));
    expect(await screen.findByTestId('gifsy-action-done')).toHaveTextContent('Outlet ID 55555 removed');
    expect(screen.getByTestId('gifsy-action-done')).toHaveTextContent("⚠ The payee under Outlet ID 55555 is not provably this outlet's — it was left alone.");
    localStorage.clear();
  });

  it('head office: no Gifsy column', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 1, page: 1, pageSize: 50, rows: [listRow], mappingEnabled: true } });
    render(<ScratchOutletsPage />);
    await screen.findByTestId('no-id-yet');
    expect(screen.queryByRole('button', { name: 'Same shop as…' })).toBeNull();
  });

  it('confirm result: 194R rows moved, PAN linkage, FY / quarters, and a LOUD line when no PAN could be linked', async () => {
    api.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    api.confirm.mockResolvedValue({
      ok: true,
      data: {
        repeat: false, uploadId: 'up1', created: 0, updated: 2, unchanged: 0, notApplied: 0, rejected: [], conflicts: [], warnings: [],
        tdsCarriedOver: [
          { outletCode: '55555', registerRows: 2, movedAmountPaise: '150000', payee: 'DROPPED_ON_PORTAL', pan: 'PORTAL_PAN', onPortal: true, fys: [{ fy: '2026-27', quarters: ['Q3'], rows: 2, amountPaise: '150000', panReChecked: true }], alreadyWorkedOut: { rows: 1, amountPaise: '50000' } },
          { outletCode: '66666', registerRows: 1, movedAmountPaise: '100', payee: 'KEPT_NOID', pan: 'AMBIGUOUS', onPortal: false, fys: [], ambiguous: 'Outlet ID "66666" matches 2 portal outlets' },
        ],
      },
    });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Confirm/ }));
    const box = await screen.findByTestId('tds-carried-over');
    // the closed line already counts what needs checking
    expect(within(box).getByRole('button', { expanded: false })).toHaveTextContent('1 with NO PAN linked');
    fireEvent.click(within(box).getByRole('button', { expanded: false }));
    expect(box).toHaveTextContent("55555: 2 rows (₹1,500.00) moved · linked to the portal outlet's PAN · FY 2026-27 Q3");
    expect(box).toHaveTextContent('PAN NOT linked');
    expect(box).toHaveTextContent('1 row (₹500.00) already had TDS worked out — they now count under the portal PAN; the TDS already worked out is not redone.');
    expect(within(box).getAllByRole('alert')[1]).toHaveTextContent('matches 2 portal outlets — the rows were moved but NO PAN was linked');
  });
});

describe('Scratch outlet list page — duplicates card notes (audit 2026-12-08)', () => {
  it('says how many outlets have no beat and which big beats were not compared', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [], mappingEnabled: true } });
    api.duplicates.mockResolvedValue({ ok: true, data: { checkedOutlets: 900, truncated: false, beatsNotChecked: [{ beat: 'Huge', outlets: 700 }], outletsWithoutBeat: 3, beatMax: 500, pairs: [] } });
    render(<ScratchOutletsPage />);
    await openLine(/Possible duplicate outlets/);
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByTestId('beats-not-checked')).toHaveTextContent('more than 500 outlets in one beat');
    expect(screen.getByTestId('outlets-without-beat')).toHaveTextContent('3 outlets have no beat');
  });
});

describe('Scratch outlet list page — closed lines (owner 2026-12-23)', () => {
  const many = {
    ...PREVIEW,
    warnings: [{ ...PREVIEW.newRows.rows[0], warnings: ['Check this one'] }],
    mobileChanges: [{ rowNumber: 2, outletCode: '22222', name: 'A', from: '9111111111', to: '9222222222' }],
  };

  it('everything starts closed: counts, Confirm and Download show, no row is drawn; a line opens and closes again', async () => {
    api.preview.mockResolvedValue({ ok: true, data: many });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    const confirm = await screen.findByRole('button', { name: /confirm 2 outlets/i });
    const line = screen.getByRole('button', { name: /4 rows will NOT be applied/, expanded: false });
    // Confirm comes before the lines, so nobody scrolls past rows to reach it
    expect(confirm.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: /1 row to check/, expanded: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /1 outlet gets a new mobile/, expanded: false })).toBeInTheDocument();
    for (const what of ['rows not applied', 'rows to check', 'new mobiles']) expect(screen.getByRole('button', { name: `Download ${what}` })).toBeEnabled();
    expect(screen.queryByText('Check this one')).toBeNull();
    expect(screen.queryByText(/used on row 7/)).toBeNull();

    fireEvent.click(line);
    expect(screen.getByText(/used on row 7/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Rows not applied' })).toHaveAttribute('tabindex', '0');
    expect(screen.queryByText('Check this one')).toBeNull(); // the others stay closed
    fireEvent.click(line);
    expect(screen.queryByText(/used on row 7/)).toBeNull();
  });

  it('a new preview starts closed again', async () => {
    api.preview.mockResolvedValueOnce({ ok: true, data: many }).mockResolvedValueOnce({ ok: true, data: { ...many, previewId: 'pv2' } });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await openLine(/4 rows will NOT be applied/);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('button', { name: /4 rows will NOT be applied/, expanded: false })).toBeInTheDocument();
  });

  it('a clean file shows no "not applied" line', async () => {
    api.preview.mockResolvedValue({ ok: true, data: { ...PREVIEW, rejected: [], conflicts: [] } });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await screen.findByRole('button', { name: /confirm 2 outlets/i });
    expect(screen.queryByTestId('not-applied')).toBeNull();
  });

  it('real warnings are counted apart from routine "mobile kept" notes and listed first', async () => {
    const note = (i: number) => ({ ...PREVIEW.newRows.rows[0], rowNumber: i + 10, outletCode: `K${i}`, kept: ['Already redeemed — its bound mobile is kept'], warnings: [] });
    api.preview.mockResolvedValue({ ok: true, data: { ...PREVIEW, warnings: [...Array.from({ length: 300 }, (_, i) => note(i)), { ...PREVIEW.newRows.rows[0], rowNumber: 999, warnings: ['Really check this'] }] } });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const box = await screen.findByTestId('preview-warnings');
    expect(box).toHaveTextContent('301 rows to check');
    expect(box).toHaveTextContent('1 with a warning · 300 already redeemed, mobile kept');
    await openLine(/301 rows to check/);
    expect(within(box).getAllByRole('row')[1]).toHaveTextContent('Really check this');
  });

  it('a clean file says "0 rows not applied", keeps the unchanged / KYC counts, and the outcome is announced', async () => {
    api.preview.mockResolvedValue({ ok: true, data: { ...PREVIEW, rejected: [], conflicts: [], counts: { ...PREVIEW.counts, unchanged: 7 } } });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByTestId('preview-other-counts')).toHaveTextContent('0 rows not applied · 7 unchanged · 1 KYC-linked');
    expect(screen.getByTestId('upload-announcement')).toHaveTextContent('Preview ready: 2 to apply, 0 not applied');
  });

  it('50 uploads (the API cap) is never stated as the total', async () => {
    const up = (i: number) => ({ id: `u${i}`, fileName: `f${i}.xlsx`, rowsInFile: 1, createdCount: 1, updatedCount: 0, rejectedCount: 0, rejectedRows: [], confirmedAt: '2026-12-07T10:00:00Z', uploadedBy: null });
    api.uploads.mockResolvedValue({ ok: true, data: Array.from({ length: 50 }, (_, i) => up(i)) });
    render(<ScratchOutletsPage />);
    expect(await screen.findByRole('button', { name: /Upload history.*Latest 50 confirmed uploads/ })).toBeInTheDocument();
  });

  it('a failed duplicate check is shown even with the line closed', async () => {
    api.list.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [], mappingEnabled: true } });
    api.duplicates.mockResolvedValue({ ok: false, status: 500, message: 'Server error' });
    render(<ScratchOutletsPage />);
    await openLine(/Possible duplicate outlets/);
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    await screen.findByText(/Couldn.t check for duplicates: Server error/);
    fireEvent.click(screen.getByRole('button', { name: /Possible duplicate outlets.*The check failed/, expanded: true }));
    expect(screen.getByText(/Couldn.t check for duplicates: Server error/)).toBeInTheDocument();
  });
});

/// <reference types="vitest/globals" />
/**
 * "Bulk allocate with Excel" card (pool operators): template download, preview (counts, blockers, rejected rows,
 * per-club totals, name warnings, rows to allocate, 1-hour validity), confirm dialog → BACKGROUND run polled to its end
 * (+ balances refreshed once, result → Downloads), "allocate this file again" token, confirm-error copy per cause,
 * the latest run picked up after a reload, campaign-switch guard.
 * Run: npx vitest run src/app/scratch/allocate --maxWorkers=1 --minWorkers=1
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

const api = vi.hoisted(() => ({ template: vi.fn(), preview: vi.fn(), previewRejectedXlsx: vi.fn(), confirm: vi.fn(), latest: vi.fn(), run: vi.fn() }));
const dl = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock('@/lib/scratch/allocation', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/allocation')>();
  return { ...actual, scratchBulkAllocationApi: api };
});
vi.mock('@/lib/download', () => dl);

import { BulkAllocateCard } from '../bulk-allocate';
import type { ScratchTeamView } from '@/lib/scratch/allocation';

const viewFor = (id: string) =>
  ({
    campaign: { id, name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
    clubs: [{ id: 'g', name: 'Gold', sortOrder: 1 }],
    actor: { kind: 'POOL', canMove: true, me: null },
    pool: { g: { inPool: 100, allocatedFromPool: 0 } },
    members: [],
    removedHolders: [],
    removedHeldTotal: 0,
  }) as unknown as ScratchTeamView;
const VIEW = viewFor('camp1');

const PREVIEW = {
  campaign: { id: 'camp1', code: 'DIW', name: 'Diwali', live: true },
  previewId: 'pv1',
  previewValidMinutes: 60,
  fileName: 'alloc.xlsx',
  fileSha256: 'a'.repeat(64),
  rowsInFile: 3,
  blankRows: 0,
  counts: { ok: 2, rejected: 1, warnings: 1, cards: 8, toAllocate: 2, alreadyDone: 0 },
  clubTotals: [{ clubId: 'g', clubName: 'Gold', requested: 8, inPool: 100, short: 0 }],
  canConfirm: true,
  blockers: [] as string[],
  earlierRunsWarning: null as string | null,
  priorBulk: { rows: [] as unknown[], total: 0, truncated: false, cards: 0 },
  priorBulkWarning: null as string | null,
  repeat: null as null | { token: string; clubTotals: unknown[]; canConfirm: boolean; blockers: string[]; cards: number },
  toApply: [
    { rowNumber: 2, employeeCode: 'E1', employeeName: 'Asha', clubName: 'Gold', count: 5 },
    { rowNumber: 3, employeeCode: 'E2', employeeName: 'Bala', clubName: 'Gold', count: 3 },
  ],
  toApplyTotal: 2,
  toApplyTruncated: false,
  rejected: [{ rowNumber: 4, employeeCode: 'NOPE', employeeName: null, clubName: 'Gold', count: 1, reason: 'No one with Employee ID "NOPE" is in this brand’s sales team.' }],
  rejectedTotal: 1,
  rejectedTruncated: false,
  warnings: [{ rowNumber: 2, employeeCode: 'E1', warning: 'The name in the file ("A") differs from the name on record ("Asha") — check the Employee ID.' }],
  warningsTotal: 1,
  warningsTruncated: false,
};

const RUN = (over: Record<string, unknown> = {}) => ({
  runId: 'run1',
  fileName: 'alloc.xlsx',
  confirmedAt: new Date().toISOString(),
  confirmedBy: 'Head Office',
  mine: true,
  state: 'RUNNING',
  interrupted: false,
  repeat: false,
  rowsToAllocate: 2,
  rowsDone: 1,
  allocatedNow: 1,
  cardsAllocatedNow: 5,
  alreadyDone: 0,
  notAppliedTotal: 0,
  notApplied: [],
  byClub: [],
  stoppedReason: null,
  error: null,
  exportRequestId: 'exp1',
  downloadReady: false,
  ...over,
});

const file = () => new File(['x'], 'alloc.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
const choose = (f: File) => fireEvent.change(screen.getByTestId('bulk-file'), { target: { files: [f] } });

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  dl.downloadBlob.mockReset();
  api.latest.mockResolvedValue({ ok: true, data: { run: null } });
});
afterEach(() => vi.useRealTimers());

async function previewed(onMoved = vi.fn(), data: Record<string, unknown> = {}) {
  api.preview.mockResolvedValue({ ok: true, data: { ...PREVIEW, ...data } });
  render(<BulkAllocateCard view={VIEW} onMoved={onMoved} />);
  await waitFor(() => expect(api.latest).toHaveBeenCalledWith('camp1'));
  const f = file();
  choose(f);
  fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
  await screen.findByTestId('bulk-preview');
  return { onMoved, f };
}

describe('BulkAllocateCard', () => {
  it('downloads the template; a server refusal is shown, not saved as a file', async () => {
    const blob = new Blob(['x']);
    api.template.mockResolvedValueOnce({ ok: true, data: { blob, fileName: 't.xlsx' } }).mockResolvedValueOnce({ ok: false, message: 'This campaign has no clubs yet.' });
    render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Download template/ }));
    await waitFor(() => expect(dl.downloadBlob).toHaveBeenCalledWith(blob, 't.xlsx'));
    fireEvent.click(screen.getByRole('button', { name: /Download template/ }));
    expect(await screen.findByTestId('bulk-error')).toHaveTextContent('This campaign has no clubs yet.');
    expect(dl.downloadBlob).toHaveBeenCalledTimes(1);
  });

  it('Preview is disabled until a file is chosen; a non-.xlsx file is refused before upload', async () => {
    render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Preview/ })).toBeDisabled();
    choose(new File(['x'], 'alloc.csv'));
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    expect(await screen.findByTestId('bulk-error')).toHaveTextContent(/\.xlsx/);
    expect(api.preview).not.toHaveBeenCalled();
  });

  it('preview shows counts, 1-hour validity, rejected rows, warnings, per-club totals and the rows to allocate', async () => {
    await previewed();
    const pv = screen.getByTestId('bulk-preview');
    expect(pv).toHaveTextContent('2 rows to allocate (8 cards)');
    expect(pv).toHaveTextContent('1 row rejected');
    expect(pv).toHaveTextContent('Nothing has moved yet. This preview can be confirmed for 60 minutes.');
    expect(within(screen.getByTestId('bulk-rejected')).getByText(/No one with Employee ID "NOPE"/)).toBeInTheDocument();
    expect(screen.getByTestId('bulk-warnings')).toHaveTextContent(/Row 2: The name in the file/);
    expect(within(screen.getByTestId('bulk-club-totals')).getByText('Gold')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-to-apply')).toHaveTextContent('Rows that will be allocated (2)');
    expect(api.confirm).not.toHaveBeenCalled();
  });

  it('confirm → background run polled to DONE; balances refreshed ONCE; result points to Downloads', async () => {
    const { onMoved } = await previewed();
    api.confirm.mockResolvedValue({ ok: true, data: { runId: 'run1', exportRequestId: 'exp1', rowsToAllocate: 2, background: true, message: 'x' } });
    api.run.mockResolvedValueOnce({ ok: true, data: RUN() }).mockResolvedValue({ ok: true, data: RUN({ state: 'DONE', rowsDone: 2, allocatedNow: 2, cardsAllocatedNow: 8, byClub: [{ clubId: 'g', clubName: 'Gold', cards: 8, rows: 2 }] }) });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Gold: 8 of 100 in the pool');
    expect(dialog).toHaveTextContent('1 rejected row will not be allocated.');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(dialog).getByTestId('bulk-confirm'));
    await waitFor(() => expect(api.confirm).toHaveBeenCalledWith('camp1', { previewId: 'pv1', fileSha256: PREVIEW.fileSha256 }));
    expect(await screen.findByTestId('bulk-run')).toHaveAttribute('data-state', 'QUEUED');
    expect(screen.queryByTestId('bulk-preview')).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await waitFor(() => expect(screen.getByTestId('bulk-run')).toHaveAttribute('data-state', 'RUNNING'));
    expect(screen.getByTestId('bulk-run')).toHaveTextContent('1 of 2 rows done (50%)');
    expect(onMoved).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await waitFor(() => expect(screen.getByTestId('bulk-run')).toHaveAttribute('data-state', 'DONE'));
    expect(screen.getByTestId('bulk-run')).toHaveTextContent('Done: 8 cards allocated on 2 rows.');
    expect(within(screen.getByTestId('bulk-run')).getByRole('link', { name: 'Downloads' })).toHaveAttribute('href', '/admin/downloads?from=scratch');
    expect(onMoved).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.run).toHaveBeenCalledTimes(2); // polling stopped
  });

  it('owner "only warn": rows already given cards by a bulk file are listed loudly and the dialog repeats the count — confirm still allowed', async () => {
    await previewed(vi.fn(), {
      priorBulk: { rows: [{ rowNumber: 2, employeeCode: 'E1', employeeName: 'Asha', clubName: 'Gold', count: 5, cardsBefore: 4, lastAt: '2026-12-08T05:00:00.000Z', lastBy: 'Ravi' }], total: 1, truncated: false, cards: 4 },
      priorBulkWarning: '1 row of this file name someone who ALREADY received cards of that club from a bulk file in this campaign (4 cards given before — listed below). They WILL be allocated again if you confirm.',
    });
    const w = screen.getByTestId('bulk-prior');
    expect(w).toHaveTextContent('WILL be allocated again');
    expect(w).toHaveTextContent('E1 – Asha');
    expect(w).toHaveTextContent('by Ravi');
    expect(screen.getByTestId('bulk-confirm-open')).toBeEnabled();
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    expect(await screen.findByTestId('bulk-confirm-prior')).toHaveTextContent('1 row name someone who already received cards');
  });

  it('blockers disable confirm', async () => {
    await previewed(vi.fn(), { canConfirm: false, blockers: ['The campaign pool does not have enough cards — Gold short by 2.'] });
    expect(screen.getByTestId('bulk-blocker')).toHaveTextContent('short by 2');
    expect(screen.getByTestId('bulk-confirm-open')).toBeDisabled();
  });

  it('a file allocated before: warning; "Allocate this file again" sends the preview’s token and switches the totals', async () => {
    await previewed(vi.fn(), {
      canConfirm: false,
      blockers: ['No row of this file is left to allocate.'],
      counts: { ...PREVIEW.counts, toAllocate: 0, cards: 0, alreadyDone: 2 },
      earlierRunsWarning: 'This exact file was already allocated to this campaign. Confirming allocates nothing more.',
      repeat: { token: 'g1.0123456789abcdef', clubTotals: [{ clubId: 'g', clubName: 'Gold', requested: 8, inPool: 92, short: 0 }], canConfirm: true, blockers: [], cards: 8 },
    });
    expect(screen.getByTestId('bulk-earlier-runs')).toHaveTextContent(/already allocated/);
    expect(screen.getByTestId('bulk-confirm-open')).toBeDisabled();
    fireEvent.click(screen.getByTestId('bulk-again'));
    expect(screen.getByTestId('bulk-confirm-open')).toBeEnabled();
    api.confirm.mockResolvedValue({ ok: true, data: { runId: 'run2', exportRequestId: 'e', rowsToAllocate: 2, background: true, message: 'x' } });
    api.run.mockResolvedValue({ ok: true, data: RUN({ runId: 'run2' }) });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Allocate this file AGAIN?');
    fireEvent.click(within(dialog).getByTestId('bulk-confirm'));
    await waitFor(() => expect(api.confirm).toHaveBeenCalledWith('camp1', { previewId: 'pv1', fileSha256: PREVIEW.fileSha256, acceptRepeatToken: 'g1.0123456789abcdef' }));
  });

  it('confirm errors per cause: expired preview clears it ("preview again"); network keeps it with the safe-retry note', async () => {
    await previewed();
    api.latest.mockResolvedValue({ ok: true, data: { run: null } });
    api.confirm.mockResolvedValueOnce({ ok: false, status: 0, message: "Couldn't reach the server." });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('bulk-confirm'));
    expect(await screen.findByTestId('bulk-error')).toHaveTextContent(/never doubled/);
    expect(screen.getByTestId('bulk-preview')).toBeInTheDocument();
    api.confirm.mockResolvedValueOnce({ ok: false, status: 409, message: 'The preview is more than an hour old — the pool and the team may have changed.' });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('bulk-confirm'));
    await waitFor(() => expect(screen.getByTestId('bulk-error')).toHaveTextContent(/more than an hour old.*preview it again/));
    expect(screen.queryByTestId('bulk-preview')).not.toBeInTheDocument();
    expect(screen.getByTestId('bulk-error')).not.toHaveTextContent(/never doubled/);
  });

  it('"in progress" refusal shows the running run', async () => {
    await previewed();
    api.confirm.mockResolvedValueOnce({ ok: false, status: 409, message: 'A bulk allocation for this campaign is in progress (x) — it may already have allocated rows.' });
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ runId: 'other' }) } });
    api.run.mockResolvedValue({ ok: true, data: RUN({ runId: 'other' }) });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('bulk-confirm'));
    expect(await screen.findByTestId('bulk-run')).toHaveAttribute('data-state', 'RUNNING');
    expect(screen.getByTestId('bulk-error')).toHaveTextContent(/in progress/);
  });

  it('after a reload the latest run shows; a STOPPED run is amber with the reason, and an already-finished run does not re-refresh balances', async () => {
    const onMoved = vi.fn();
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ confirmedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), state: 'STOPPED', stoppedReason: 'Not allocated — the background run stopped (the worker is shutting down).', notAppliedTotal: 1, notApplied: [{ rowNumber: 3, employeeCode: 'E2', employeeName: 'Bala', clubName: 'Gold', count: 3, reason: 'stopped' }] }) } });
    render(<BulkAllocateCard view={VIEW} onMoved={onMoved} />);
    const panel = await screen.findByTestId('bulk-run');
    expect(panel).toHaveAttribute('data-state', 'STOPPED');
    expect(panel.className).toMatch(/amber/);
    expect(panel).toHaveTextContent(/Stopped part-way/);
    expect(panel).toHaveTextContent(/shutting down/);
    expect(onMoved).not.toHaveBeenCalled();
  });

  it('load race: a run confirmed within the last hour and already finished when the page loads refreshes the balances ONCE', async () => {
    const onMoved = vi.fn();
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ state: 'DONE', rowsDone: 2, allocatedNow: 2, cardsAllocatedNow: 8 }) } });
    render(<BulkAllocateCard view={VIEW} onMoved={onMoved} />);
    expect(await screen.findByTestId('bulk-run')).toHaveAttribute('data-state', 'DONE');
    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
    expect(api.run).not.toHaveBeenCalled();
  });

  it('choosing a new file collapses a FINISHED run to one "last run" line; a running run stays in full view', async () => {
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ state: 'DONE', rowsDone: 2, allocatedNow: 2, cardsAllocatedNow: 8 }) } });
    const { unmount } = render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    await screen.findByTestId('bulk-run');
    choose(file());
    expect(screen.queryByTestId('bulk-run')).not.toBeInTheDocument();
    const line = screen.getByTestId('bulk-last-run');
    expect(line).toHaveTextContent('Last bulk run (alloc.xlsx): done — 8 cards allocated. Full result on Downloads.');
    expect(within(line).getByRole('link', { name: 'Downloads' })).toHaveAttribute('href', '/admin/downloads?from=scratch');
    unmount();
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN() } });
    api.run.mockResolvedValue({ ok: true, data: RUN() });
    render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    await screen.findByTestId('bulk-run');
    choose(file());
    expect(screen.getByTestId('bulk-run')).toHaveAttribute('data-state', 'RUNNING');
    expect(screen.queryByTestId('bulk-last-run')).not.toBeInTheDocument();
  });

  it('S4: after a network error the latest run is looked up — a run that DID start is shown', async () => {
    await previewed();
    api.confirm.mockResolvedValueOnce({ ok: false, status: 502, message: 'Bad gateway.' });
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ state: 'QUEUED', rowsDone: 0 }) } });
    api.run.mockResolvedValue({ ok: true, data: RUN() });
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('bulk-confirm'));
    expect(await screen.findByTestId('bulk-run')).toHaveAttribute('data-state', 'QUEUED');
    expect(screen.getByTestId('bulk-error')).toHaveTextContent(/never doubled/);
  });

  it('S3: someone else’s run says whose Downloads holds the result', async () => {
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN({ state: 'DONE', mine: false, confirmedBy: 'Priya', rowsDone: 2, allocatedNow: 2, cardsAllocatedNow: 8 }) } });
    render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    expect(await screen.findByTestId('bulk-run-other')).toHaveTextContent('Confirmed by Priya — the full result is on Priya’s Downloads.');
    expect(within(screen.getByTestId('bulk-run')).queryByRole('link', { name: 'Downloads' })).not.toBeInTheDocument();
  });

  it('N5: polling stops on a 404 (run gone) and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.latest.mockResolvedValue({ ok: true, data: { run: RUN() } });
    api.run.mockResolvedValue({ ok: false, status: 404, message: 'That bulk allocation was not found for this campaign.' });
    render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    await screen.findByTestId('bulk-run');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await waitFor(() => expect(screen.getByTestId('bulk-error')).toHaveTextContent('not found'));
    expect(screen.queryByTestId('bulk-run')).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.run).toHaveBeenCalledTimes(1);
  });

  it('a campaign switch drops the other campaign’s preview and late answers', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    api.preview.mockReturnValue(new Promise((r) => (resolve = r)));
    const { rerender } = render(<BulkAllocateCard view={VIEW} onMoved={vi.fn()} />);
    choose(file());
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    rerender(<BulkAllocateCard view={viewFor('camp2')} onMoved={vi.fn()} />);
    await waitFor(() => expect(api.latest).toHaveBeenCalledWith('camp2'));
    await act(async () => resolve({ ok: true, data: PREVIEW }));
    expect(screen.queryByTestId('bulk-preview')).not.toBeInTheDocument();
  });
});

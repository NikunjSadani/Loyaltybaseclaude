/// <reference types="vitest/globals" />
/**
 * /scratch/allocate — a bulk run reaching its end refreshes Card Balance + the Card Distribution Overview in place
 * (same as a single allocation), and a new file's preview hides the previous run's result box (training-video UAT 2026-12-10).
 * Run: npx vitest run src/app/scratch/allocate --maxWorkers=2
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

const api = vi.hoisted(() => ({ campaigns: vi.fn(), team: vi.fn(), removedHolders: vi.fn(), allocate: vi.fn(), previewRetrieval: vi.fn(), retrieve: vi.fn() }));
const bulk = vi.hoisted(() => ({ template: vi.fn(), preview: vi.fn(), previewRejectedXlsx: vi.fn(), confirm: vi.fn(), latest: vi.fn(), run: vi.fn() }));
vi.mock('@/lib/scratch/allocation', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/allocation')>();
  return { ...actual, scratchAllocationApi: api, scratchBulkAllocationApi: bulk };
});
const treeProps = vi.hoisted(() => ({ last: null as unknown }));
vi.mock('../_components/distribution-tree', () => ({
  CardDistributionTree: ({ view }: { view: unknown }) => {
    treeProps.last = view;
    return <div data-testid="distribution-tree-stub" />;
  },
}));

import ScratchAllocatePage from '../page';

const viewWith = (inPool: number, allocatedFromPool: number) => ({
  campaign: { id: 'c1', name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
  clubs: [{ id: 'g', name: 'Gold', sortOrder: 1 }],
  actor: { kind: 'POOL', canMove: true, me: null },
  pool: { g: { inPool, allocatedFromPool } },
  members: [],
  removedHolders: [],
  removedHeldTotal: 0,
});
const PREVIEW = {
  campaign: { id: 'c1', code: 'DIW', name: 'Diwali', live: true },
  previewId: 'pv1', previewValidMinutes: 60, fileName: 'alloc.xlsx', fileSha256: 'a'.repeat(64), rowsInFile: 1, blankRows: 0,
  counts: { ok: 1, rejected: 0, warnings: 0, cards: 8, toAllocate: 1, alreadyDone: 0 },
  clubTotals: [{ clubId: 'g', clubName: 'Gold', requested: 8, inPool: 100, short: 0 }],
  canConfirm: true, blockers: [], earlierRunsWarning: null, priorBulk: { rows: [], total: 0, truncated: false, cards: 0 }, priorBulkWarning: null, repeat: null,
  toApply: [{ rowNumber: 2, employeeCode: 'E1', employeeName: 'Asha', clubName: 'Gold', count: 8 }], toApplyTotal: 1, toApplyTruncated: false,
  rejected: [], rejectedTotal: 0, rejectedTruncated: false, warnings: [], warningsTotal: 0, warningsTruncated: false,
};
const RUN = (over: Record<string, unknown> = {}) => ({
  runId: 'run1', fileName: 'alloc.xlsx', confirmedAt: new Date().toISOString(), confirmedBy: 'Head Office', mine: true, state: 'DONE', interrupted: false,
  repeat: false, rowsToAllocate: 1, rowsDone: 1, allocatedNow: 1, cardsAllocatedNow: 8, alreadyDone: 0, notAppliedTotal: 0, notApplied: [], byClub: [],
  stoppedReason: null, error: null, exportRequestId: 'exp1', downloadReady: true, ...over,
});
const file = (name = 'alloc.xlsx') => new File(['x'], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  for (const f of Object.values(bulk)) f.mockReset();
  api.campaigns.mockResolvedValue({ ok: true, data: [{ id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true }] });
  bulk.latest.mockResolvedValue({ ok: true, data: { run: null } });
});
afterEach(() => vi.useRealTimers());

describe('/scratch/allocate — bulk run end + next file', () => {
  it('a bulk run reaching Done reloads the team view: Card Balance and the overview show the new figures without a reload', async () => {
    api.team.mockResolvedValueOnce({ ok: true, data: viewWith(100, 0) }).mockResolvedValue({ ok: true, data: viewWith(92, 8) });
    bulk.preview.mockResolvedValue({ ok: true, data: PREVIEW });
    bulk.confirm.mockResolvedValue({ ok: true, data: { runId: 'run1', exportRequestId: 'exp1', rowsToAllocate: 1, background: true, message: 'x' } });
    bulk.run.mockResolvedValue({ ok: true, data: RUN() });
    render(<ScratchAllocatePage />);
    await screen.findByTestId('bulk-allocate');
    expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['100', '0', '0', '100']);
    fireEvent.change(screen.getByTestId('bulk-file'), { target: { files: [file()] } });
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await screen.findByTestId('bulk-preview');
    fireEvent.click(screen.getByTestId('bulk-confirm-open'));
    const dialog = await screen.findByRole('dialog');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(dialog).getByTestId('bulk-confirm'));
    await screen.findByTestId('bulk-run');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await waitFor(() => expect(screen.getByTestId('bulk-run')).toHaveAttribute('data-state', 'DONE'));
    await waitFor(() => expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['100', '8', '8', '92']));
    expect(api.team).toHaveBeenCalledTimes(2);
    expect((treeProps.last as { pool: { g: { inPool: number } } }).pool.g.inPool).toBe(92);
  });
});

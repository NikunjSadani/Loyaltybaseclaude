/// <reference types="vitest/globals" />
/**
 * Outlet list for the brand's CLIENT_ADMIN (owner 2026-12-07): /scratch/outlets renders the SAME page as Gifsy's
 * /scratch/setup/outlets; a client admin takes its campaigns from /scratch/me (the Setup campaign list is Gifsy-only —
 * never called), is never pointed at Gifsy's Setup, and uses the same outlet endpoints (the API scopes them to its tenant).
 * Run: npx vitest run src/app/scratch/setup/outlets/__tests__/outlets-page-client-admin.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ScratchMeContext, type ScratchMe, type ScratchMeHandle } from '@/lib/scratch/me';

const api = vi.hoisted(() => ({
  templateUrl: (id: string) => `/api/scratch/setup/campaigns/${id}/outlets/template`,
  campaigns: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  list: vi.fn(),
  uploads: vi.fn(),
  lookup: vi.fn(),
}));
vi.mock('@/lib/scratch/outlets', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/outlets')>();
  return { ...actual, scratchOutletsApi: api };
});
const roleRef = { current: 'CLIENT_ADMIN' };
vi.mock('@/lib/auth-client', async (orig) => {
  const actual = await orig<typeof import('@/lib/auth-client')>();
  return { ...actual, getStoredUser: () => ({ role: roleRef.current }) };
});

import SetupOutletsPage from '../page';
import ClientOutletsPage from '../../../outlets/page';

const campaign = (id: string, name: string, code: string) => ({
  id, name, code, startsAt: '2026-01-01', endsAt: '2027-01-01', liveState: 'LIVE', live: true, closedReason: null, clubs: [],
});
const meOf = (campaigns: ReturnType<typeof campaign>[]): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null,
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, unclaimed: true, reports: true, setup: false, approvals: true, cardHistory: true },
  campaigns: campaigns as unknown as ScratchMe['campaigns'],
});
const withMe = (handle: ScratchMeHandle, node: React.ReactNode) => (
  <ScratchMeContext.Provider value={handle}>{node}</ScratchMeContext.Provider>
);

beforeEach(() => {
  vi.clearAllMocks();
  roleRef.current = 'CLIENT_ADMIN';
  api.campaigns.mockResolvedValue({ ok: true, data: [{ id: 'cX', code: 'X', name: 'Setup list' }] });
  api.list.mockResolvedValue({ ok: true, data: { total: 0, page: 1, pageSize: 50, rows: [] } });
  api.uploads.mockResolvedValue({ ok: true, data: [] });
});

describe('Outlet list — CLIENT_ADMIN', () => {
  it('/scratch/outlets is the same page component as /scratch/setup/outlets', () => {
    expect(ClientOutletsPage).toBe(SetupOutletsPage);
  });

  it('campaigns come from /scratch/me (the Gifsy-only Setup list is never read); the only one is picked + its outlets load', async () => {
    render(withMe({ status: 'ready', me: meOf([campaign('c1', 'Diwali', 'DIW')]), retry: vi.fn() }, <ClientOutletsPage />));
    const link = await screen.findByRole('link', { name: /download template/i });
    expect(link.getAttribute('href')).toBe('/api/scratch/setup/campaigns/c1/outlets/template');
    expect(api.campaigns).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledWith('c1', expect.objectContaining({ page: 1 }));
    expect(await screen.findByText('Outlets in Diwali')).toBeInTheDocument();
  });

  it('no campaigns → no pointer to Gifsy Setup ("your Gifsy account manager sets campaigns up")', async () => {
    render(withMe({ status: 'ready', me: meOf([]), retry: vi.fn() }, <ClientOutletsPage />));
    expect(await screen.findByText(/your Gifsy account manager sets campaigns up/)).toBeInTheDocument();
    expect(screen.queryByText(/Setup/)).not.toBeInTheDocument();
    expect(api.campaigns).not.toHaveBeenCalled();
  });

  it('/scratch/me failed → a loud error (never an empty, silent page)', async () => {
    render(withMe({ status: 'error', message: 'Bad Gateway', retry: vi.fn() }, <ClientOutletsPage />));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn.t load the campaigns: Bad Gateway/);
  });

  it('a Gifsy admin on the same page keeps the Setup campaign list (unchanged)', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    render(withMe({ status: 'ready', me: meOf([campaign('c1', 'Diwali', 'DIW')]), retry: vi.fn() }, <SetupOutletsPage />));
    const link = await screen.findByRole('link', { name: /download template/i });
    expect(link.getAttribute('href')).toBe('/api/scratch/setup/campaigns/cX/outlets/template');
    expect(api.campaigns).toHaveBeenCalledTimes(1);
  });

  it('upload history names the uploader with "Head office" / "Gifsy"', async () => {
    api.uploads.mockResolvedValue({
      ok: true,
      data: [
        { id: 'u1', fileName: 'a.xlsx', rowsInFile: 3, createdCount: 2, updatedCount: 1, rejectedCount: 0, rejectedRows: [], confirmedAt: '2026-12-07T10:00:00Z', uploadedBy: { name: 'Meera', role: 'CLIENT_ADMIN', label: 'Head office' } },
        { id: 'u2', fileName: 'b.xlsx', rowsInFile: 1, createdCount: 1, updatedCount: 0, rejectedCount: 0, rejectedRows: [], confirmedAt: '2026-12-06T10:00:00Z', uploadedBy: { name: 'Ops', role: 'GIFSY_ADMIN', label: 'Gifsy' } },
      ],
    });
    render(withMe({ status: 'ready', me: meOf([campaign('c1', 'Diwali', 'DIW')]), retry: vi.fn() }, <ClientOutletsPage />));
    fireEvent.click(await screen.findByRole('button', { name: /Upload history.*2 confirmed uploads/ }));
    await screen.findByTestId('upload-history');
    expect(screen.getAllByTestId('upload-by').map((e) => e.textContent)).toEqual(['Meera (Head office)', 'Ops (Gifsy)']);
    expect(api.uploads).toHaveBeenCalledWith('c1');
  });

  it('a failed upload-history read is shown loudly', async () => {
    api.uploads.mockResolvedValue({ ok: false, message: 'Server error', status: 500 });
    render(withMe({ status: 'ready', me: meOf([campaign('c1', 'Diwali', 'DIW')]), retry: vi.fn() }, <ClientOutletsPage />));
    expect(await screen.findByText(/Couldn.t load the upload history: Server error/)).toBeInTheDocument();
  });

  it('preview lists list-mobile changes loudly: "N outlets get a new mobile — the OTP for their next redemption goes to the new number"', async () => {
    api.preview.mockResolvedValue({
      ok: true,
      data: {
        previewId: 'pv1', uploadId: 'up1', fileName: 'o.xlsx', fileSha256: 'a', campaign: { id: 'c1', code: 'DIW', name: 'Diwali' },
        formatHint: null, rowsInFile: 2, blankRows: 0,
        counts: { new: 0, update: 2, unchanged: 0, rejected: 0, conflict: 0, warnings: 0, kept: 0, kycLinked: 0, mobileChanges: 2 },
        rejected: [], conflicts: [], warnings: [],
        newRows: { rows: [], total: 0, truncated: false }, updateRows: { rows: [], total: 2, truncated: false }, unchangedRows: { rows: [], total: 0, truncated: false },
        mobileChanges: [
          { rowNumber: 2, outletCode: '22222', name: 'A', from: '9111111111', to: '9222222222' },
          { rowNumber: 3, outletCode: '33333', name: null, from: null, to: '9333333333' },
        ],
      },
    });
    render(withMe({ status: 'ready', me: meOf([campaign('c1', 'Diwali', 'DIW')]), retry: vi.fn() }, <ClientOutletsPage />));
    await screen.findByRole('link', { name: /download template/i });
    fireEvent.change(screen.getByLabelText(/outlet list file/i), { target: { files: [new File(['x'], 'o.xlsx')] } });
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    const box = await screen.findByTestId('preview-mobile-changes');
    // both visible while closed
    expect(box).toHaveTextContent('2 outlets get a new mobile');
    expect(box).toHaveTextContent('The OTP for their next redemption goes to the new number.');
    fireEvent.click(screen.getByRole('button', { name: /2 outlets get a new mobile/ }));
    expect(box).toHaveTextContent('9111111111');
    expect(box).toHaveTextContent('9222222222');
    expect(box).toHaveTextContent('none');
  });
});

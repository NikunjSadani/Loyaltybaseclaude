/// <reference types="vitest/globals" />
/**
 * /admin/credits-payouts/status — "Discard batch" (dual audit 2026-12-21).
 *   SD-1 a waiting MANUAL batch shows "Discard batch"; a points-engine waiting batch and a confirmed batch do not.
 *   SD-2 confirm step (reason required) → POST …/discard { reason } → success notice + the list reloads (shows Discarded
 *        with its reason); clicking the button never toggles the row.
 *   SD-3 an API refusal (4xx) shows its message + "Nothing was changed".
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/admin/credits-payouts/status',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-session')>();
  return { ...actual, useAdminSession: vi.fn() };
});

import { useAdminSession } from '@/lib/admin-session';
import PayoutStatusPage from '../page';

/**
 * EXACTLY the fields GET /v1/admin/credits/batches selects (CreditsService.listBatches — pinned by the API spec
 * "listBatches selects sourceKind + discard fields"), so this page test sees the real API shape.
 */
const batch = (id: string, over: Record<string, unknown> = {}) => ({
  id, batchCode: `CB-${id}`, period: '2026-09', status: 'PENDING_CONFIRM',
  uploadedBy: 'ops', uploadedAt: '2026-10-01T00:00:00.000Z', confirmedBy: null, confirmedAt: null,
  totalOutlets: 1, totalPoints: 0, totalPayoutPaise: 10000,
  sourceKind: null, discardedAt: null, discardedBy: null, discardReason: null, ...over,
});
const reply = (payload: unknown, status = 200) =>
  Promise.resolve({ ok: status < 300, status, statusText: '', json: async () => payload, text: async () => JSON.stringify(payload) });

let discarded = false;
let discardStatus = 200;
let discardBodies: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  discarded = false;
  discardStatus = 200;
  discardBodies = [];
  vi.mocked(useAdminSession).mockReturnValue({
    role: 'CLIENT_ADMIN', clientId: 'bajaj', name: 'Admin', userId: 'u1', canManageSchemes: true,
  } as ReturnType<typeof useAdminSession>);
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/discard') && init?.method === 'POST') {
      discardBodies.push(String(init.body));
      if (discardStatus !== 200) return reply({ success: false, error: 'Batch CB-b1 is already CONFIRMED — only a waiting (unconfirmed) batch can be discarded.' }, discardStatus);
      discarded = true;
      return reply({ success: true, data: { id: 'b1', status: 'DISCARDED' } });
    }
    if (url.startsWith('/api/admin/credits/batches?')) {
      return reply({
        success: true,
        data: {
          batches: [
            discarded ? batch('b1', { status: 'DISCARDED', discardReason: 'Wrong file', discardedBy: 'u1', discardedAt: '2026-12-21T09:30:00.000Z' }) : batch('b1'),
            batch('b2', { sourceKind: 'POINTS_ENGINE_MONTH' }),
            batch('b3', { status: 'CONFIRMED' }),
          ],
          pagination: { page: 1, limit: 50, total: 3, pages: 1 },
        },
      });
    }
    if (/\/api\/admin\/credits\/batches\/b1$/.test(url)) {
      // A batch with a credit AND a deduction row — a discarded one must NOT show the To credit / To deduct totals.
      return reply({ success: true, data: { ...batch('b1', discarded ? { status: 'DISCARDED' } : {}), rows: [
        { rowNum: 3, outletId: 'O1', outletName: 'A', fieldId: 'f1', fieldName: 'T', amount: 50, narration: '', awardType: 'POINTS', status: 'OK' },
        { rowNum: 4, outletId: 'O1', outletName: 'A', fieldId: 'f2', fieldName: 'U', amount: -20, narration: '', awardType: 'POINTS', status: 'OK' },
      ] } });
    }
    return reply({ success: true, data: null });
  }) as unknown as typeof fetch;
});

describe('Payout Status — Discard batch', () => {
  it('SD-1: only a waiting manual batch offers "Discard batch"', async () => {
    render(<PayoutStatusPage />);
    expect(await screen.findByRole('button', { name: 'Discard batch CB-b1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discard batch CB-b2' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard batch CB-b3' })).toBeNull();
  });

  it('SD-2: confirm with a reason → POST discard → notice + list shows Discarded with the reason; the row never toggles', async () => {
    render(<PayoutStatusPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard batch CB-b1' }));
    expect(screen.getByTestId('batch-header-b1').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('discard-batch-confirm')).toHaveTextContent(/Discard batch CB-b1\? .*will ever be credited or paid/);
    expect(screen.getByLabelText('Reason (required)')).toHaveFocus();
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'Wrong file' } });
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard CB-b1' }));
    expect(await screen.findByTestId('discard-notice')).toHaveTextContent('Batch CB-b1 was discarded — it will never be credited.');
    expect(discardBodies).toEqual([JSON.stringify({ reason: 'Wrong file' })]);
    expect(await screen.findByTestId('discard-reason-b1')).toHaveTextContent('Discarded: Wrong file');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard batch CB-b1' })).toBeNull());
    expect(screen.getByTestId('batch-header-b1').getAttribute('aria-expanded')).toBe('false');
    // Expanded: who / when / why, and no "To credit / To deduct" line.
    fireEvent.click(screen.getByTestId('batch-header-b1'));
    expect(await screen.findByTestId('batch-discarded-b1')).toHaveTextContent(/^Discarded by u1 on .* — Wrong file\. Nothing in this batch was credited, deducted or paid\.$/);
    expect(screen.queryByTestId('batch-credit-deduct-totals')).toBeNull();
  });

  it('SD-3: a refusal (4xx) shows the API message + "Nothing was changed"', async () => {
    discardStatus = 400;
    render(<PayoutStatusPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard batch CB-b1' }));
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'Wrong file' } });
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard CB-b1' }));
    expect(await screen.findByTestId('discard-batch-error')).toHaveTextContent(/only a waiting \(unconfirmed\) batch can be discarded.*Nothing was changed\./);
  });
});

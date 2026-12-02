/// <reference types="vitest/globals" />
/**
 * Operations dashboard — the ONE page Month picker (owner decision 2026-12-02).
 *  - M1: the picker is in the header; the first request sends the CURRENT IST month; labels come from the response
 *  - M2: changing the month refetches /operations?month= (dashboard stays on screen with "Updating…" meanwhile)
 *  - M3: All time → month=all; period cards say "all time"; the PHOTO funnel shows the current month + MonthlyCardNote
 *  - M4: `?month=` in the URL is used for the first request
 *  - M5: snapshot cards carry the "As of today" tag; Pending Payouts shows `pendingNow` (today's queue), not the cohort
 *  - M6: AMOUNT_UPLOAD legacy funnel shows its period (`visibility.month` null = All time)
 *  - M7: a failed refetch shows the error with the picker still there (switch back works); initial loading state
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import OperationsDashboardPage from '../page';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';

const CUR = currentIstMonth();
const PREV = monthOptions(3)[1].value;

const BASE = {
  scope: { tenant: 'Bajaj', generatedAt: new Date().toISOString() },
  payouts: {
    total: 200, success: 168, failed: 12, pending: 20, successRatePct: 84, failureRatePct: 6,
    pendingNow: 57, pendingValueRupees: 45000,
    latencyByMode: [{ mode: 'UPI', avgHours: 2.5, sampleSize: 120 }],
  },
  tickets: {
    open: 37, byStatus: [{ status: 'OPEN', count: 25 }], byPriority: [{ priority: 'HIGH', count: 8 }],
    byCategory: [{ category: 'PAYOUT', count: 14 }], mttrHours: 18.4, firstResponseHours: null,
    slaCompliancePct: 92.5, sampleSize: 80, ageBuckets: [{ bucket: '<4h', count: 5 }],
  },
  settlement: { avgLatencyHours: 9.2, sampleSize: 60 },
};

const PHOTO = {
  enabled: true, mode: 'PHOTO_APPROVAL', submitted: 40, approved: 20, waiting: 10, needsRetake: 6, rejected: 4,
  approvalRatePct: 66.7, flagged: 0, duplicate: 0, outsideFence: 0, fraudFlagPct: 0, flagDetailsAvailable: true,
  participatingOutlets: 40, inScopeOutlets: 50, participationPct: 80,
};

/** The server's answer for a requested month: monthly blocks use the current month under All time. */
function body(month: string, visibility: 'photo' | 'legacy' | 'none' = 'photo') {
  const vis = visibility === 'photo'
    ? { ...PHOTO, month: month === 'all' ? CUR : month }
    : visibility === 'legacy'
      ? { enabled: true, month: month === 'all' ? null : month, submitted: 9, approved: 5, rejected: 2, flagged: 1, approvalRatePct: 71.4, fraudFlagPct: 11.1, participationPct: 30 }
      : null;
  return { ...BASE, monthFilter: { month, currentMonth: CUR }, visibility: vis };
}

const monthOf = (u: string) => new URL(u, 'http://x').searchParams.get('month');

function routeFetch(visibility: 'photo' | 'legacy' | 'none' = 'photo') {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) return { ok: true, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    return { ok: true, json: async () => ({ success: true, data: body(monthOf(u) ?? '', visibility) }) };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const opsUrls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/dashboard/operations'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

describe('Operations — page Month picker', () => {
  it('M1: picker in the header; first request = current IST month; period labels from the response', async () => {
    const fn = routeFetch();
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-dashboard');
    const picker = screen.getByTestId('operations-month-filter') as HTMLSelectElement;
    expect(picker.value).toBe(CUR);
    expect(picker.options[0].textContent).toBe('All time');
    expect(opsUrls(fn)).toEqual([`/api/admin/dashboard/operations?month=${CUR}`]);
    expect(screen.getByTestId('operations-period')).toHaveTextContent(monthLabel(CUR));
    expect(within(screen.getByTestId('ops-payout-success')).getByTestId('period-label'))
      .toHaveTextContent(`Payouts raised in ${monthLabel(CUR)}`);
    expect(within(screen.getByTestId('ops-mttr')).getByTestId('period-label'))
      .toHaveTextContent(`Tickets raised in ${monthLabel(CUR)}`);
    expect(screen.getByTestId('ops-tickets-by-priority')).toHaveTextContent(`Tickets raised in ${monthLabel(CUR)}`);
    expect(screen.getByTestId('ops-latency-card')).toHaveTextContent(`Payouts raised in ${monthLabel(CUR)}`);
    // the funnel follows the page month; no monthly note for a real month
    expect(screen.getByTestId('operations-visibility-period')).toHaveTextContent(monthLabel(CUR));
    expect(screen.queryByTestId('operations-visibility-monthly-note')).not.toBeInTheDocument();
  });

  it('M2: changing the month refetches with it; old numbers stay dimmed with "Updating…" until it lands', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return { ok: true, json: async () => ({ data: { id: 'u1', clientId: 'bajaj' } }) };
      const m = monthOf(u) ?? '';
      if (m === PREV) await gate;
      return { ok: true, json: async () => body(m) };
    });
    vi.stubGlobal('fetch', fn);
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-dashboard');
    fireEvent.change(screen.getByTestId('operations-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(opsUrls(fn)).toContain(`/api/admin/dashboard/operations?month=${PREV}`));
    expect(await screen.findByTestId('operations-refetching')).toHaveTextContent('Updating…');
    // still labelled with the month those numbers are for — never the newly picked one
    expect(screen.getByTestId('operations-period')).toHaveTextContent(monthLabel(CUR));
    release();
    await waitFor(() => expect(screen.getByTestId('operations-period')).toHaveTextContent(monthLabel(PREV)));
    expect(screen.queryByTestId('operations-refetching')).not.toBeInTheDocument();
    expect(screen.getByTestId('operations-visibility-period')).toHaveTextContent(monthLabel(PREV));
    expect(window.location.search).toContain(`month=${PREV}`);
  });

  it('M3: All time → month=all; lifetime labels; the monthly funnel shows the current month with a note', async () => {
    const fn = routeFetch();
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-dashboard');
    fireEvent.change(screen.getByTestId('operations-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(opsUrls(fn)).toContain('/api/admin/dashboard/operations?month=all'));
    await waitFor(() => expect(screen.getByTestId('operations-period')).toHaveTextContent('All time'));
    expect(within(screen.getByTestId('ops-payout-success')).getByTestId('period-label')).toHaveTextContent('All payouts · all time');
    expect(within(screen.getByTestId('ops-sla')).getByTestId('period-label')).toHaveTextContent('All tickets · all time');
    expect(screen.getByTestId('operations-visibility-period')).toHaveTextContent(monthLabel(CUR));
    expect(screen.getByTestId('operations-visibility-monthly-note')).toHaveTextContent(
      `Showing ${monthLabel(CUR)} — this card is monthly`,
    );
  });

  it('M4: ?month= in the URL is used for the first request', async () => {
    window.history.replaceState(null, '', `/admin/dashboards/operations?month=${PREV}`);
    const fn = routeFetch();
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-dashboard');
    expect(opsUrls(fn)[0]).toBe(`/api/admin/dashboard/operations?month=${PREV}`);
    expect((screen.getByTestId('operations-month-filter') as HTMLSelectElement).value).toBe(PREV);
  });

  it('M5: snapshot cards are tagged; Pending Payouts = pendingNow (today\'s queue), not the month cohort', async () => {
    routeFetch();
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-dashboard');
    for (const id of ['ops-pending-payouts', 'ops-open-tickets', 'ops-tickets-by-status', 'ops-ticket-age']) {
      expect(within(screen.getByTestId(id)).getByTestId('snapshot-tag')).toHaveTextContent('As of today — not affected by the month');
    }
    for (const id of ['ops-payout-success', 'ops-payout-failure', 'ops-settlement', 'ops-mttr', 'ops-first-response', 'ops-sla', 'ops-tickets-by-priority', 'ops-tickets-by-category', 'ops-latency-card']) {
      expect(within(screen.getByTestId(id)).queryByTestId('snapshot-tag')).not.toBeInTheDocument();
    }
    const pending = screen.getByTestId('ops-pending-payouts');
    expect(pending).toHaveTextContent('57');
    expect(pending).not.toHaveTextContent(/\b20\b/);
    expect(pending).toHaveTextContent('₹45,000 awaiting disbursal');
  });

  it('M6: AMOUNT_UPLOAD legacy funnel says its period (null month = All time)', async () => {
    const fn = routeFetch('legacy');
    render(<OperationsDashboardPage />);
    await screen.findByTestId('operations-visibility-card');
    expect(screen.getByTestId('operations-visibility-period')).toHaveTextContent(monthLabel(CUR));
    fireEvent.change(screen.getByTestId('operations-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(opsUrls(fn)).toContain('/api/admin/dashboard/operations?month=all'));
    await waitFor(() => expect(screen.getByTestId('operations-visibility-period')).toHaveTextContent('All time'));
    expect(screen.queryByTestId('operations-visibility-monthly-note')).not.toBeInTheDocument();
  });

  it('M7: initial loading state, then a failed refetch shows the error with the picker still usable', async () => {
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return { ok: true, json: async () => ({ data: { id: 'u1', clientId: 'bajaj' } }) };
      const m = monthOf(u) ?? '';
      if (m === PREV) return { ok: false, status: 400, json: async () => ({ message: 'month must be YYYY-MM or all' }) };
      return { ok: true, json: async () => body(m) };
    });
    vi.stubGlobal('fetch', fn);
    render(<OperationsDashboardPage />);
    expect(screen.getByTestId('operations-dashboard-loading')).toBeInTheDocument();
    await screen.findByTestId('operations-dashboard');
    fireEvent.change(screen.getByTestId('operations-month-filter'), { target: { value: PREV } });
    const err = await screen.findByTestId('operations-dashboard-error');
    expect(err).toHaveTextContent('month must be YYYY-MM or all.');
    expect(screen.queryByTestId('ops-payout-success')).not.toBeInTheDocument();
    // switch back from the error screen
    fireEvent.change(screen.getByTestId('operations-month-filter'), { target: { value: CUR } });
    expect(await screen.findByTestId('operations-dashboard')).toBeInTheDocument();
    expect(screen.getByTestId('operations-period')).toHaveTextContent(monthLabel(CUR));
  });
});

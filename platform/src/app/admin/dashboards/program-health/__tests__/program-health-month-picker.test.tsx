/// <reference types="vitest/globals" />
/**
 * Program Health — the ONE page Month picker (owner decision 2026-12-02), next to the Program filter.
 *  - M1: the picker shows ALWAYS (even with no Program filter); the first request sends the current IST month
 *  - M2: changing the month refetches (with the program kept); old numbers stay labelled with THEIR month meanwhile
 *  - M3: All time → month=all; issued / redeemed / breakage / redemptions say "All time"; participation, trend and
 *        target achievement show the current month with MonthlyCardNote
 *  - M4: `?month=` in the URL is used for the first request
 *  - M5: snapshot tags on activation funnel, time to activate, liability (pts + ₹) and expiring ≤30d — never on the
 *        period cards
 *  - M6: loading state, then a failed refetch shows the error with BOTH filters still there
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import ProgramHealthPage from '../page';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';

vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div style={{ width: 600, height: 220 }}>{children}</div>
    ),
  };
});

const CUR = currentIstMonth();
const PREV = monthOptions(3)[1].value;

/** The server's answer: monthly blocks use the current month under All time; period sums echo 'all'. */
function body(month: string, programs: string[] = ['Only']) {
  const monthly = month === 'all' ? CUR : month;
  return {
    scope: { tenant: 'Bajaj', generatedAt: new Date().toISOString(), period: monthly },
    monthFilter: { month, currentMonth: CUR },
    availablePrograms: programs,
    notProgramScoped: [],
    activation: { registered: 1000, kycApproved: 734, firstEarn: 600, firstRedeem: 220, medianTimeToActivateDays: 4.5 },
    participation: { month: monthly, addressable: 1000, activeEarnersThisMonth: 420, activeRatePct: 42, trend: [] },
    pointsEconomy: {
      period: month, issued: month === 'all' ? 9_000_000 : 1_250_000, redeemed: 480000, outstandingLiabilityPoints: 3400000,
      outstandingLiabilityRupees: 340000, breakagePct: 3.2, expiringIn30dPoints: 95000,
    },
    targetAchievement: { period: monthly, primary: null, kpis: [] },
    redemptions: { period: month, byMode: [], fulfilment: [] },
  };
}

const monthOf = (u: string) => new URL(u, 'http://x').searchParams.get('month');
const session = { ok: true, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };

function routeFetch(programs?: string[]) {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) return session;
    return { ok: true, json: async () => ({ success: true, data: body(monthOf(u) ?? '', programs) }) };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const phUrls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/dashboard/program-health'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

describe('Program Health — page Month picker', () => {
  it('M1: picker shows even without a Program filter; first request = current IST month', async () => {
    const fn = routeFetch(['Only']);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.queryByTestId('program-health-program-filter')).not.toBeInTheDocument();
    const picker = screen.getByTestId('program-health-month-filter') as HTMLSelectElement;
    expect(picker.value).toBe(CUR);
    expect(phUrls(fn)).toEqual([`/api/admin/dashboard/program-health?month=${CUR}`]);
    expect(screen.getByTestId('program-health-period')).toHaveTextContent(monthLabel(CUR));
    expect(screen.getByTestId('pe-issued')).toHaveTextContent(`Issued · ${monthLabel(CUR)}`);
    expect(screen.getByTestId('redemptions-by-mode-card')).toHaveTextContent(`Redemptions by Mode · ${monthLabel(CUR)}`);
    expect(screen.getByTestId('participation-card')).toHaveTextContent(`earning in ${monthLabel(CUR)}`);
    expect(screen.queryByTestId('monthly-card-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('participation-monthly-note')).not.toBeInTheDocument();
  });

  it('M2: picking a month refetches with the program kept; old numbers keep THEIR label until it lands', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return session;
      const m = monthOf(u) ?? '';
      if (m === PREV) await gate;
      return { ok: true, json: async () => body(m, ['Gold', 'Silver']) };
    });
    vi.stubGlobal('fetch', fn);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    fireEvent.change(screen.getByTestId('program-health-program-filter'), { target: { value: 'Gold' } });
    await waitFor(() => expect(phUrls(fn)).toContain(`/api/admin/dashboard/program-health?program=Gold&month=${CUR}`));
    await waitFor(() => expect(screen.queryByTestId('program-health-refetching')).not.toBeInTheDocument());
    fireEvent.change(screen.getByTestId('program-health-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(phUrls(fn)).toContain(`/api/admin/dashboard/program-health?program=Gold&month=${PREV}`));
    expect(await screen.findByTestId('program-health-refetching')).toHaveTextContent('Updating…');
    expect(screen.getByTestId('program-health-period')).toHaveTextContent(monthLabel(CUR));
    release();
    await waitFor(() => expect(screen.getByTestId('program-health-period')).toHaveTextContent(monthLabel(PREV)));
    expect(screen.getByTestId('pe-issued')).toHaveTextContent(`Issued · ${monthLabel(PREV)}`);
    expect(window.location.search).toContain(`month=${PREV}`);
  });

  it('M3: All time → lifetime labels on period cards; monthly cards show the current month + note', async () => {
    const fn = routeFetch();
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    fireEvent.change(screen.getByTestId('program-health-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(phUrls(fn)).toContain('/api/admin/dashboard/program-health?month=all'));
    await waitFor(() => expect(screen.getByTestId('program-health-period')).toHaveTextContent('All time'));
    expect(screen.getByTestId('pe-issued')).toHaveTextContent('Issued · All time');
    expect(screen.getByTestId('pe-issued')).toHaveTextContent('90,00,000');
    expect(screen.getByTestId('pe-redeemed')).toHaveTextContent('Redeemed · All time');
    expect(screen.getByTestId('pe-breakage')).toHaveTextContent('Breakage · All time');
    expect(screen.getByTestId('redemptions-by-mode-card')).toHaveTextContent('Redemptions by Mode · All time');
    expect(screen.getByTestId('fulfilment-card')).toHaveTextContent('Fulfilment Status · All time');
    const note = `Showing ${monthLabel(CUR)} — this card is monthly`;
    expect(screen.getByTestId('participation-monthly-note')).toHaveTextContent(note);
    expect(screen.getByTestId('trend-monthly-note')).toHaveTextContent(note);
    expect(screen.getByTestId('target-achievement-monthly-note')).toHaveTextContent(note);
    expect(screen.getByTestId('participation-card')).toHaveTextContent(`earning in ${monthLabel(CUR)}`);
    // period-sum cards never carry the monthly note
    expect(within(screen.getByTestId('pe-issued')).queryByRole('note')).not.toBeInTheDocument();
  });

  it('M4: ?month= in the URL is used for the first request', async () => {
    window.history.replaceState(null, '', `/admin/dashboards/program-health?month=${PREV}`);
    const fn = routeFetch();
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(phUrls(fn)[0]).toBe(`/api/admin/dashboard/program-health?month=${PREV}`);
    expect((screen.getByTestId('program-health-month-filter') as HTMLSelectElement).value).toBe(PREV);
  });

  it('M5: snapshot tags on activation, time to activate, liability and expiring — not on period cards', async () => {
    routeFetch();
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.getByTestId('activation-funnel-snapshot')).toHaveTextContent('As of today — not affected by the month');
    expect(screen.getByTestId('time-to-activate-snapshot')).toBeInTheDocument();
    for (const id of ['pe-liability', 'pe-liability-rupees', 'pe-expiring']) {
      expect(within(screen.getByTestId(id)).getByTestId('snapshot-tag')).toBeInTheDocument();
    }
    for (const id of ['pe-issued', 'pe-redeemed', 'pe-breakage', 'redemptions-by-mode-card', 'fulfilment-card', 'participation-card', 'trend-card']) {
      expect(within(screen.getByTestId(id)).queryByTestId('snapshot-tag')).not.toBeInTheDocument();
    }
  });

  it('M6: loading state, then a failed refetch shows the error with both filters still there', async () => {
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return session;
      const m = monthOf(u) ?? '';
      if (m === PREV) return { ok: false, status: 400, json: async () => ({ message: 'month must not be in the future' }) };
      return { ok: true, json: async () => body(m, ['Gold', 'Silver']) };
    });
    vi.stubGlobal('fetch', fn);
    render(<ProgramHealthPage />);
    expect(screen.getByTestId('program-health-loading')).toBeInTheDocument();
    await screen.findByTestId('program-health-dashboard');
    fireEvent.change(screen.getByTestId('program-health-month-filter'), { target: { value: PREV } });
    expect(await screen.findByTestId('program-health-error')).toHaveTextContent('month must not be in the future.');
    expect(screen.queryByTestId('participation-rate')).not.toBeInTheDocument();
    expect(screen.getByTestId('program-health-program-filter')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('program-health-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('program-health-dashboard')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('program-health-period')).toHaveTextContent('All time'));
  });
});

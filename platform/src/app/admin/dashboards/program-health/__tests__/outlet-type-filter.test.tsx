/// <reference types="vitest/globals" />
/**
 * Program Health + KYC — the "Outlet type" filter (next to the Program filter + Month picker).
 *  - shown only when availableOutletTypes is non-empty (or a type is selected); default "All outlet types"
 *  - a selection refetches with `outletType=` (URL-encoded), ANDed with the program; none → request unchanged
 *  - notOutletTypeScoped → the "not split by outlet type" label, only while a type is selected
 *  - a stale ?outletType= link the tenant doesn't have → dropped to All outlet types with a notice
 *  - a failed refetch keeps the last-known options + the selection and never shows the old numbers
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import ProgramHealthPage from '../page';
import KycDashboardPage from '../../kyc/page';
import { currentIstMonth } from '@/lib/visibility-report';
import { OUTLET_TYPES_URL } from '@/lib/cached-reads';
import { invalidateCached } from '@/lib/session-cache';

const M = `month=${currentIstMonth()}`;

vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div style={{ width: 600, height: 220 }}>{children}</div>
    ),
  };
});

const TYPES = ['Super Stockist & Co', 'WHOLESALER'];

const PH = {
  scope: { tenant: 'Bajaj', generatedAt: '2026-06-27T08:30:00.000Z', period: '2026-06' },
  activation: { registered: 1000, kycApproved: 734, firstEarn: 600, firstRedeem: 220, medianTimeToActivateDays: 4.5 },
  participation: { addressable: 1000, activeEarnersThisMonth: 420, activeRatePct: 42, trend: [] },
  pointsEconomy: {
    issued: 1250000, redeemed: 480000, outstandingLiabilityPoints: 3400000,
    outstandingLiabilityRupees: 340000, breakagePct: 3.2, expiringIn30dPoints: 95000,
  },
  targetAchievement: { period: '2026-06', primary: null, kpis: [] },
  redemptions: { period: '2026-06', byMode: [], fulfilment: [] },
  availablePrograms: ['Gold', 'Silver'],
  notProgramScoped: [],
  availableOutletTypes: TYPES,
  notOutletTypeScoped: [],
};

const KYC = {
  scope: { tenant: 'Bajaj', generatedAt: '2026-06-27T08:30:00.000Z' },
  availablePrograms: ['Gold', 'Silver'],
  availableOutletTypes: TYPES,
  notOutletTypeScoped: [],
  universe: { addressableOutlets: 10, notInterested: 0, inactive: 0 },
  headline: {
    coveragePct: 50, approved: 5, inPipeline: 1, pendingField: 1, awaitingGifsy: 0,
    rejectedOrReupload: 0, notStarted: 4, approvalRatePct: 80,
  },
  funnel: [],
  buckets: {
    pendingFieldApproval: { count: 0, withinSla: 0, breached: 0, slaHours: 24 },
    pendingGifsyApproval: { count: 0, withinSla: 0, breached: 0, slaHours: 96 },
  },
  sla: { endToEndAvgHours: 1, fieldChainAvgHours: 1, gifsyReviewAvgHours: 1, fieldCompliancePct: 100, gifsyCompliancePct: 100, sampleSize: 1 },
  quality: { topRejectionReasons: [], reUploadRatePct: 0 },
  coverageBy: { state: [], outletType: [], program: [] },
};

/** Dashboard GETs → `body(url)`; /api/auth/me → a session. */
function mockFetch(body: (url: string) => { ok: boolean; status?: number; json: unknown }) {
  const fn = vi.fn(async (url: string) => {
    if (String(url).startsWith('/api/auth/me')) {
      return { ok: true, json: () => Promise.resolve({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    }
    const r = body(String(url));
    return { ok: r.ok, status: r.status ?? 200, json: () => Promise.resolve(r.json) };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const mockOk = (json: unknown) => mockFetch(() => ({ ok: true, json }));
const urls = (fn: ReturnType<typeof vi.fn>) =>
  // /api/settings/outlet-types = the OutletTypeFilter's per-tenant display-name read (useOutletTypeLabels), not a dashboard request.
  fn.mock.calls.map((c) => String(c[0])).filter((u) => !u.startsWith('/api/auth/me') && !u.startsWith('/api/settings/outlet-types'));

const ENC = encodeURIComponent('Super Stockist & Co'); // Super%20Stockist%20%26%20Co

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

describe('Program Health — outlet type filter', () => {
  it('OT1: hidden when the tenant has no outlet types; request carries no outletType', async () => {
    const fn = mockOk({ ...PH, availableOutletTypes: [] });
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.queryByTestId('ph-outlet-type-filter')).not.toBeInTheDocument();
    expect(urls(fn)).toEqual([`/api/admin/dashboard/program-health?${M}`]);
  });

  it('OT1b: older API without availableOutletTypes → hidden, no crash', async () => {
    const { availableOutletTypes: _a, notOutletTypeScoped: _n, ...older } = PH;
    mockOk(older);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.queryByTestId('ph-outlet-type-filter')).not.toBeInTheDocument();
  });

  it('OT2: shown next to the program filter with "All outlet types" default; a selection refetches URL-encoded', async () => {
    const fn = mockOk(PH);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    const sel = (await screen.findByTestId('ph-outlet-type-filter')) as HTMLSelectElement;
    expect(sel.value).toBe('');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['All outlet types', ...TYPES]);
    // Same filter row as the Program filter.
    expect(sel.closest('div.flex-wrap')).toContainElement(screen.getByTestId('program-health-program-filter'));
    fireEvent.change(sel, { target: { value: 'Super Stockist & Co' } });
    await waitFor(() => expect(urls(fn)).toContain(`/api/admin/dashboard/program-health?${M}&outletType=${ENC}`));
    expect(new URLSearchParams(window.location.search).get('outletType')).toBe('Super Stockist & Co');
    await waitFor(() => expect(screen.queryByTestId('program-health-refetching')).not.toBeInTheDocument());
  });

  it('OT3: combined with a program → both params (AND)', async () => {
    const fn = mockOk(PH);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    fireEvent.change(await screen.findByTestId('program-health-program-filter'), { target: { value: 'Gold' } });
    await waitFor(() => expect(urls(fn)).toContain(`/api/admin/dashboard/program-health?program=Gold&${M}`));
    await waitFor(() => expect(screen.queryByTestId('program-health-refetching')).not.toBeInTheDocument());
    fireEvent.change(await screen.findByTestId('ph-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    await waitFor(() =>
      expect(urls(fn)).toContain(`/api/admin/dashboard/program-health?program=Gold&${M}&outletType=WHOLESALER`),
    );
  });

  it('OT4: notOutletTypeScoped section → labelled only while a type is selected', async () => {
    mockOk({ ...PH, notOutletTypeScoped: ['pointsEconomy'] });
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.queryByTestId('not-outlet-type-scoped-note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('ph-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    // the six points-economy tiles carry the label
    await waitFor(() => expect(screen.getAllByTestId('not-outlet-type-scoped-note')).toHaveLength(6));
  });

  it('OT8: partner-totals note only while a type is selected (audit 2026-12-04)', async () => {
    mockOk(PH);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(screen.queryByTestId('partner-totals-note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('ph-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByTestId('partner-totals-note')).toHaveTextContent(/counts under each type/);
  });

  it('OT5: a ?outletType= link is sent on the FIRST load', async () => {
    window.history.replaceState(null, '', '/admin/dashboards/program-health?outletType=WHOLESALER');
    const fn = mockOk(PH);
    render(<ProgramHealthPage />);
    await screen.findByTestId('program-health-dashboard');
    expect(urls(fn)[0]).toBe(`/api/admin/dashboard/program-health?${M}&outletType=WHOLESALER`);
    expect(((await screen.findByTestId('ph-outlet-type-filter')) as HTMLSelectElement).value).toBe('WHOLESALER');
  });

  it('OT6: a stale ?outletType= the tenant does not have → All outlet types + notice (never a silent zero page)', async () => {
    window.history.replaceState(null, '', '/admin/dashboards/program-health?outletType=PLATINUM');
    const fn = mockOk(PH);
    render(<ProgramHealthPage />);
    expect(await screen.findByTestId('outlet-type-filter-dropped')).toHaveTextContent('Outlet type “PLATINUM” isn\'t available here');
    await waitFor(() => expect(urls(fn)).toContain(`/api/admin/dashboard/program-health?${M}`));
    expect(await screen.findByTestId('program-health-dashboard')).toBeInTheDocument();
    expect(((await screen.findByTestId('ph-outlet-type-filter')) as HTMLSelectElement).value).toBe('');
    expect(new URLSearchParams(window.location.search).has('outletType')).toBe(false);
  });

  it('OT7: a failed refetch keeps the options + selection and never shows the previous numbers', async () => {
    mockFetch((url) => (url.includes('outletType=') ? { ok: false, status: 500, json: {} } : { ok: true, json: PH }));
    render(<ProgramHealthPage />);
    expect(await screen.findByTestId('participation-rate')).toHaveTextContent('42.0%');
    fireEvent.change(await screen.findByTestId('ph-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByTestId('program-health-error')).toBeInTheDocument();
    expect(screen.queryByTestId('participation-rate')).not.toBeInTheDocument();
    const sel = (await screen.findByTestId('ph-outlet-type-filter')) as HTMLSelectElement;
    expect(sel.value).toBe('WHOLESALER');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['All outlet types', ...TYPES]);
  });
});

describe('KYC — outlet type filter', () => {
  it('KOT1: hidden with no outlet types; request unchanged', async () => {
    const fn = mockOk({ ...KYC, availableOutletTypes: [] });
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    expect(screen.queryByTestId('kyc-outlet-type-filter')).not.toBeInTheDocument();
    expect(urls(fn)).toEqual([`/api/admin/dashboard/kyc?${M}`]);
  });

  it('KOT2: shown next to Program + Month; selection refetches with outletType (URL-encoded), ANDed with programName', async () => {
    const fn = mockOk(KYC);
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    const sel = (await screen.findByTestId('kyc-outlet-type-filter')) as HTMLSelectElement;
    expect([...sel.options].map((o) => o.textContent)).toEqual(['All outlet types', ...TYPES]);
    const row = sel.closest('div.flex-wrap')!;
    expect(row).toContainElement(screen.getByTestId('kyc-program-filter'));
    expect(row).toContainElement(screen.getByTestId('kyc-month-filter'));
    fireEvent.change(sel, { target: { value: 'Super Stockist & Co' } });
    await waitFor(() => expect(urls(fn)).toContain(`/api/admin/dashboard/kyc?${M}&outletType=${ENC}`));
    await waitFor(() => expect(screen.queryByTestId('kyc-dashboard-refetching')).not.toBeInTheDocument());
    fireEvent.change(await screen.findByTestId('kyc-program-filter'), { target: { value: 'Gold' } });
    await waitFor(() => expect(urls(fn)).toContain(`/api/admin/dashboard/kyc?programName=Gold&${M}&outletType=${ENC}`));
  });

  it('KOT3: notOutletTypeScoped "quality" → both quality cards labelled, only while a type is selected', async () => {
    mockOk({ ...KYC, notOutletTypeScoped: ['quality'] });
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    expect(screen.queryByTestId('not-outlet-type-scoped-note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('kyc-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    await waitFor(() => expect(screen.getAllByTestId('not-outlet-type-scoped-note')).toHaveLength(2));
  });

  it('KOT5: partner-totals note (re-upload rate + rejection reasons) only while a type is selected', async () => {
    mockOk(KYC);
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    expect(screen.queryByTestId('partner-totals-note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('kyc-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByTestId('partner-totals-note')).toHaveTextContent(/Re-upload rate and rejection reasons/);
  });

  it('KOT4: a type with no addressable outlets → the empty note names the outlet type', async () => {
    mockFetch((url) => ({
      ok: true,
      json: url.includes('outletType=') ? { ...KYC, universe: { addressableOutlets: 0, notInterested: 0, inactive: 0 } } : KYC,
    }));
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    fireEvent.change(await screen.findByTestId('kyc-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByTestId('kyc-dashboard-empty')).toHaveTextContent('outlet type “WHOLESALER”');
  });

  it('KOT4b: tenant label override (Bajaj WHOLESALER → BSC) → the empty note names the LABEL, not the code', async () => {
    mockFetch((url) => {
      if (url.startsWith(OUTLET_TYPES_URL)) {
        return { ok: true, json: { success: true, data: [{ code: 'WHOLESALER', label: 'BSC', name: 'Wholesaler', displayName: 'BSC' }] } };
      }
      return { ok: true, json: url.includes('outletType=') ? { ...KYC, universe: { addressableOutlets: 0, notInterested: 0, inactive: 0 } } : KYC };
    });
    try {
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      fireEvent.change(await screen.findByTestId('kyc-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
      const empty = await screen.findByTestId('kyc-dashboard-empty');
      await waitFor(() => expect(empty).toHaveTextContent('outlet type “BSC”'));
      expect(empty).not.toHaveTextContent('WHOLESALER');
    } finally {
      invalidateCached(OUTLET_TYPES_URL); // the success response is session-cached — never leak it into other tests
    }
  });

  it('KOT5: a failed refetch clears the numbers but keeps the outlet-type options + selection', async () => {
    mockFetch((url) => (url.includes('outletType=') ? { ok: false, status: 500, json: {} } : { ok: true, json: KYC }));
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    fireEvent.change(await screen.findByTestId('kyc-outlet-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByTestId('kyc-dashboard-error')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-dashboard')).not.toBeInTheDocument();
    const sel = (await screen.findByTestId('kyc-outlet-type-filter')) as HTMLSelectElement;
    expect(sel.value).toBe('WHOLESALER');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['All outlet types', ...TYPES]);
  });
});

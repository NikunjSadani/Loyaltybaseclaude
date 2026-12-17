/// <reference types="vitest/globals" />
/**
 * Admin KYC Dashboard — REAL data wiring.
 *
 * The page was 100% fabricated (value: 248, SLA_COMPLIANCE = 85.5, hardcoded state/
 * rejection arrays). It is now wired to GET /api/admin/dashboard/kyc. These tests prove:
 *  - RD1: headline coverage % renders from the fetched payload
 *  - RD2: both bottleneck buckets render their count + breached count
 *  - RD3: an SLA compliance % renders
 *  - RD4: at least one coverageBy.state row renders
 *  - RD5: NO fabricated fallback — when the fetch rejects, an error state shows and the
 *         old demo numbers ("248", "85.5") are NOT in the document.
 *  - KM*: the ONE page Month picker (owner 2026-12-02) — next to the Program filter, default the current IST month,
 *         ?month= / session restore, refetch on change (incl. All time), SLA + rejection reasons say their period,
 *         "Approved in <month>" (hidden under All time), snapshot tags, loading + error on a month refetch.
 */

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import KycDashboardPage from '../page';
import { dashboardProgramStorageKey } from '@/lib/dashboard-program';
import { dashboardMonthStorageKey } from '@/lib/dashboard-month';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';
// Outlet-type display labels: test double (empty map = no overrides ⇒ every existing case stays Deoleo-identical).
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);
import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';

const CUR = currentIstMonth();
const PREV = monthOptions(2)[1].value;
const MONTH_KEY = dashboardMonthStorageKey(dashboardProgramStorageKey('bajaj', 'u1'));

const PAYLOAD = {
  scope: { tenant: 'Deoleo', generatedAt: '2026-06-27T08:30:00.000Z' },
  // Program list comes from the ENDPOINT (real distinct outlet.programName values). These are
  // deliberately NOT the old static Gifsy-settings defaults ('Trade Loyalty'/'Gold Programme') so a
  // passing test proves the options are sourced from the response, not a hardcoded allow-list.
  availablePrograms: ['Deoleo Trade Loyalty', 'Silver Scheme'],
  universe: { addressableOutlets: 1000, notInterested: 60, inactive: 40 },
  headline: {
    coveragePct: 73.4,
    approved: 734,
    inPipeline: 520,
    pendingField: 470,
    awaitingGifsy: 50,
    rejectedOrReupload: 30,
    notStarted: 200,
    approvalRatePct: 88.2,
  },
  funnel: [
    { stage: 'Started', count: 900 },
    { stage: 'Submitted', count: 800 },
    { stage: 'Field Approved', count: 760 },
    { stage: 'Approved', count: 734 },
  ],
  buckets: {
    pendingFieldApproval: { count: 470, withinSla: 300, breached: 170, slaHours: 24 },
    pendingGifsyApproval: { count: 50, withinSla: 45, breached: 5, slaHours: 96 },
  },
  sla: {
    endToEndAvgHours: 60.2,
    fieldChainAvgHours: 18.5,
    gifsyReviewAvgHours: 72.0,
    fieldCompliancePct: 91.3,
    gifsyCompliancePct: 84.0,
    sampleSize: 612,
  },
  quality: {
    topRejectionReasons: [
      { reason: 'Blurry documents', count: 22 },
      { reason: 'GST mismatch', count: 14 },
    ],
    reUploadRatePct: 12.7,
  },
  coverageBy: {
    state: [
      { key: 'Maharashtra', addressable: 300, approved: 240, coveragePct: 80.0 },
      { key: 'Karnataka', addressable: 200, approved: 130, coveragePct: 65.0 },
    ],
    outletType: [
      { key: 'SSS', addressable: 500, approved: 400, coveragePct: 80.0 },
    ],
    program: [
      { key: 'Trade Loyalty', addressable: 1000, approved: 734, coveragePct: 73.4 },
    ],
  },
};

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve(PAYLOAD),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetOutletTypeOverrides();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

const monthOf = (u: string) => new URL(u, 'http://x').searchParams.get('month') ?? CUR;

/** Routes by URL: /api/auth/me → the session; the KYC endpoint echoes the month like the real API. */
function mockFetchByMonth(opts: { fail?: (month: string) => boolean; hold?: (month: string) => Promise<void> | null } = {}) {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    }
    const m = monthOf(u);
    const wait = opts.hold?.(m);
    if (wait) await wait;
    if (opts.fail?.(m)) return { ok: false, status: 400, json: async () => ({}) };
    return {
      ok: true, status: 200,
      json: async () => ({
        success: true,
        data: {
          ...PAYLOAD,
          monthFilter: { month: m, currentMonth: CUR },
          approvedInMonth: m === 'all' ? null : 42,
          sla: { ...PAYLOAD.sla, sampleSize: m === PREV ? 33 : PAYLOAD.sla.sampleSize },
        },
      }),
    };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const kycUrls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/dashboard/kyc'));

describe('Admin KYC Dashboard — real data', () => {
  it('RD1: renders the headline coverage % from the payload', async () => {
    mockFetchOk();
    render(<KycDashboardPage />);
    // coverage % appears on the headline card (and, by definition, as the Approved
    // pipeline bar's share of addressable) — assert ≥1 occurrence
    expect((await screen.findAllByText('73.4%')).length).toBeGreaterThan(0);
    // subtitle proves approved/addressable came from the payload (unique to the card)
    expect(await screen.findByText('734 / 1,000 approved')).toBeInTheDocument();
  });

  it('RD2: renders both bottleneck bucket counts and breached counts', async () => {
    mockFetchOk();
    render(<KycDashboardPage />);
    // bucket counts (also shown on the headline cards → expect ≥1 occurrence each)
    expect((await screen.findAllByText('470')).length).toBeGreaterThan(0); // pending field
    expect((await screen.findAllByText('50')).length).toBeGreaterThan(0);           // awaiting gifsy
    // breached counts (unique to the bucket stacked bars)
    expect(await screen.findByText('170 breached')).toBeInTheDocument();
    expect(await screen.findByText('5 breached')).toBeInTheDocument();
  });

  it('RD3: renders an SLA compliance %', async () => {
    mockFetchOk();
    render(<KycDashboardPage />);
    expect(await screen.findByText('91.3% within SLA')).toBeInTheDocument();
  });

  it('RD4-OTL (Bajaj): the "By Outlet Type" coverage row shows the tenant label (RLP), not the code', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    mockFetchOk();
    render(<KycDashboardPage />);
    await screen.findByText('Maharashtra');
    fireEvent.click(screen.getByRole('tab', { name: 'By Outlet Type' }));
    expect(await screen.findByText('RLP')).toBeInTheDocument();
    expect(screen.getByText('400 / 500')).toBeInTheDocument();
  });

  it('RD4-OTL (no overrides): the "By Outlet Type" row keeps the code (unchanged)', async () => {
    mockFetchOk();
    render(<KycDashboardPage />);
    await screen.findByText('Maharashtra');
    fireEvent.click(screen.getByRole('tab', { name: 'By Outlet Type' }));
    expect(await screen.findByText('400 / 500')).toBeInTheDocument();
    expect(screen.getByText('400 / 500').closest('tr')).toHaveTextContent('SSS');
  });

  it('RD4: renders at least one coverageBy.state row', async () => {
    mockFetchOk();
    render(<KycDashboardPage />);
    expect(await screen.findByText('Maharashtra')).toBeInTheDocument();
    expect(await screen.findByText('240 / 300')).toBeInTheDocument();
  });

  it('RD5: on fetch failure shows an error state and NO fabricated demo numbers', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    render(<KycDashboardPage />);

    // explicit error state appears
    expect(await screen.findByTestId('kyc-dashboard-error')).toBeInTheDocument();

    // the old fabricated literals must NOT be present anywhere
    expect(screen.queryByText('248')).not.toBeInTheDocument();
    expect(screen.queryByText(/85\.5/)).not.toBeInTheDocument();
    expect(screen.queryByText('221')).not.toBeInTheDocument();
    // and no real data either (we never got a payload)
    expect(screen.queryByText('73.4%')).not.toBeInTheDocument();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('RD6: Program filter defaults to All programs, first-loads with NO param, options come from the response', async () => {
    const fetchMock = mockFetchOk();
    render(<KycDashboardPage />);
    // Wait for the loaded dashboard so we query the CONTENT-branch select (the loading-branch
    // header renders one too, then detaches on load).
    await screen.findByTestId('kyc-dashboard');
    const select = await screen.findByTestId('kyc-program-filter') as HTMLSelectElement;
    expect(select).toBeInTheDocument();
    expect(select.value).toBe(''); // '' sentinel = All programs = no filter
    // Options are sourced from the endpoint's availablePrograms (NOT a static allow-list): a
    // program name that only exists in the response must render as an option.
    expect(await screen.findByRole('option', { name: 'Deoleo Trade Loyalty' })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Silver Scheme' })).toBeInTheDocument();
    // The default (All programs) load hits the endpoint WITHOUT a programName query param.
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]) === `/api/admin/dashboard/kyc?month=${CUR}`),
      ).toBe(true),
    );
    // No call carried a programName param on the default view.
    expect(
      fetchMock.mock.calls.some((c) => String(c[0]).includes('programName=')),
    ).toBe(false);
  });

  it('RD7: changing the Program filter refetches the dashboard scoped to that program', async () => {
    const fetchMock = mockFetchOk();
    render(<KycDashboardPage />);
    // Query the CONTENT-branch select (stable) after the first load resolves.
    await screen.findByTestId('kyc-dashboard');
    const select = await screen.findByTestId('kyc-program-filter') as HTMLSelectElement;
    // Options come from the response — pick one that is NOT an old static default.
    fireEvent.change(select, { target: { value: 'Deoleo Trade Loyalty' } });
    expect(select.value).toBe('Deoleo Trade Loyalty');
    // A scoped refetch is issued with the encoded programName param.
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) =>
          String(c[0]).includes('/api/admin/dashboard/kyc?programName=Deoleo%20Trade%20Loyalty'),
        ),
      ).toBe(true),
    );
    // The dashboard stays rendered across the scoped refetch (no full-page spinner blank).
    expect(await screen.findByTestId('kyc-dashboard')).toBeInTheDocument();
  });
});


describe('Admin KYC Dashboard — page month', () => {
  it('KM1: the Month picker sits next to the Program filter; default = current IST month (sent as month=)', async () => {
    const fn = mockFetchByMonth();
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    const picker = screen.getByTestId('kyc-month-filter') as HTMLSelectElement;
    expect(picker.value).toBe(CUR);
    expect(screen.getByTestId('kyc-program-filter')).toBeInTheDocument();
    expect(kycUrls(fn)).toEqual([`/api/admin/dashboard/kyc?month=${CUR}`]);
    expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent(`Processing SLA · ${monthLabel(CUR)}`);
    expect(screen.getByTestId('kyc-rejections-title')).toHaveTextContent(`Top Rejection Reasons · ${monthLabel(CUR)}`);
    expect(screen.getByTestId('kyc-approved-in-month')).toHaveTextContent(`Approved in ${monthLabel(CUR)}: 42`);
    expect(screen.getByText(new RegExp(`612 KYCs approved in ${monthLabel(CUR)}`))).toBeInTheDocument();
  });

  it('KM2: snapshot cards say they are not affected by the month', async () => {
    mockFetchByMonth();
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    for (const id of ['headline', 'pipeline', 'bottlenecks', 'reupload', 'coverage']) {
      expect(screen.getByTestId(`snapshot-tag-${id}`)).toHaveTextContent('As of today — not affected by the month');
    }
  });

  it('KM3: changing the month refetches (program kept); All time → month=all, titles say "All time", Approved-in hidden', async () => {
    const fn = mockFetchByMonth();
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    fireEvent.change(screen.getByTestId('kyc-program-filter'), { target: { value: 'Silver Scheme' } });
    await waitFor(() => expect(kycUrls(fn)).toContain(`/api/admin/dashboard/kyc?programName=Silver%20Scheme&month=${CUR}`));
    fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(kycUrls(fn)).toContain(`/api/admin/dashboard/kyc?programName=Silver%20Scheme&month=${PREV}`));
    await waitFor(() => expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent(`Processing SLA · ${monthLabel(PREV)}`));
    expect(screen.getByText(new RegExp(`33 KYCs approved in ${monthLabel(PREV)}`))).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('month')).toBe(PREV);

    fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(kycUrls(fn)).toContain('/api/admin/dashboard/kyc?programName=Silver%20Scheme&month=all'));
    await waitFor(() => expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent('Processing SLA · All time'));
    expect(screen.getByTestId('kyc-rejections-title')).toHaveTextContent('Top Rejection Reasons · All time');
    expect(screen.queryByTestId('kyc-approved-in-month')).not.toBeInTheDocument();
    expect(screen.getByText(/KYCs approved at any time/)).toBeInTheDocument();
  });

  it('KM4: ?month= in the URL is used on the first fetch', async () => {
    window.history.replaceState(null, '', '/admin/dashboards/kyc?month=all');
    const fn = mockFetchByMonth();
    render(<KycDashboardPage />);
    await screen.findByTestId('kyc-dashboard');
    expect(kycUrls(fn)).toEqual(['/api/admin/dashboard/kyc?month=all']);
    expect((screen.getByTestId('kyc-month-filter') as HTMLSelectElement).value).toBe('all');
  });

  it('KM5: a month picked on another dashboard (sessionStorage) is restored', async () => {
    window.sessionStorage.setItem(MONTH_KEY, PREV);
    const fn = mockFetchByMonth();
    render(<KycDashboardPage />);
    await waitFor(() => expect(kycUrls(fn)).toContain(`/api/admin/dashboard/kyc?month=${PREV}`));
    await waitFor(() => expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent(monthLabel(PREV)));
    expect((screen.getByTestId('kyc-month-filter') as HTMLSelectElement).value).toBe(PREV);
  });

  it('KM6: loading shows the picker; a refetch keeps the old labels + "Updating…"; a failed month refetch shows the error, no numbers, picker still usable', async () => {
    let release: (() => void) | null = null;
    const fn = mockFetchByMonth({
      hold: (m) => (m === PREV ? new Promise<void>((r) => { release = r; }) : null),
      fail: (m) => m === 'all',
    });
    render(<KycDashboardPage />);
    expect(screen.getByTestId('kyc-dashboard-loading')).toBeInTheDocument();
    expect(screen.getByTestId('kyc-month-filter')).toBeInTheDocument();
    await screen.findByTestId('kyc-dashboard');
    fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: PREV } });
    expect(await screen.findByTestId('kyc-dashboard-refetching')).toHaveTextContent('Updating…');
    expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent(monthLabel(CUR)); // not relabelled early
    release!();
    await waitFor(() => expect(screen.getByTestId('kyc-sla-title')).toHaveTextContent(monthLabel(PREV)));

    fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('kyc-dashboard-error')).toBeInTheDocument();
    expect(screen.queryByText('734 / 1,000 approved')).not.toBeInTheDocument();
    const picker = screen.getByTestId('kyc-month-filter') as HTMLSelectElement;
    expect(picker.value).toBe('all');
    fireEvent.change(picker, { target: { value: CUR } });
    expect(await screen.findByTestId('kyc-dashboard')).toBeInTheDocument();
    expect(kycUrls(fn).filter((u) => u === `/api/admin/dashboard/kyc?month=${CUR}`)).toHaveLength(2);
  });
});

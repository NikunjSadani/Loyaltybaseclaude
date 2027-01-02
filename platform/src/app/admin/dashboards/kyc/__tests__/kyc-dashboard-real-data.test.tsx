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

  describe('"Approved in <month>" card', () => {
    const row = (n: number, o: Record<string, unknown> = {}) => ({
      outletCode: `OC-${n}`, outletName: `Shop ${n}`, outletType: 'SSS', kind: 'FIRST_TIME', note: null,
      // 00:01 IST on the 1st = still the day before in UTC.
      approvedAt: new Date(`${PREV}-01T00:01:00+05:30`).toISOString(), ...o,
    });
    /** CUR: 28 approvals (20 + 7 + 1 not known); PREV: 0. The list endpoint pages 25 at a time. */
    function mockApproved(list: { fail?: () => boolean; total?: number; hold?: Promise<void> } = {}) {
      const fn = vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('/api/auth/me')) return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
        const sp = new URL(u, 'http://x').searchParams;
        if (u.startsWith('/api/admin/dashboard/kyc/approved-outlets')) {
          if (list.hold) await list.hold;
          if (list.fail?.()) return { ok: false, status: 500, json: async () => ({}) };
          const all = [row(1, { kind: 'RE_KYC' }), row(2, { kind: 'UNKNOWN', note: 'No earlier approval is on record' }), ...Array.from({ length: 26 }, (_, i) => row(i + 3))];
          const page = Number(sp.get('page'));
          return { ok: true, status: 200, json: async () => ({ success: true, data: { total: list.total ?? all.length, page, pageSize: 25, rows: all.slice((page - 1) * 25, page * 25) } }) };
        }
        const m = monthOf(u);
        const cur = m === CUR;
        return { ok: true, status: 200, json: async () => ({ success: true, data: {
          ...PAYLOAD,
          monthFilter: { month: m, currentMonth: CUR },
          approvedInMonth: m === 'all' ? null : cur ? 28 : 0,
          approvedInMonthSplit: m === 'all' ? null : cur ? { firstTime: 20, reKyc: 7, unknown: 1 } : { firstTime: 0, reKyc: 0, unknown: 0 },
        } }) };
      });
      vi.stubGlobal('fetch', fn);
      return fn;
    }
    const card = () => screen.getByTestId('kyc-approved-card');
    const listUrls = (fn: ReturnType<typeof vi.fn>) => kycUrls(fn).filter((u) => u.includes('/approved-outlets'));

    it('replaces "In Pipeline"; shows the SLA box figure, the split, and that it follows the month', async () => {
      const fn = mockApproved();
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      expect(screen.queryByText('In Pipeline')).not.toBeInTheDocument();
      expect(card()).toHaveTextContent(`Approved in ${monthLabel(CUR)}`);
      expect(screen.getByTestId('kyc-approved-card-value')).toHaveTextContent(/^28$/);
      expect(screen.getByTestId('kyc-approved-in-month')).toHaveTextContent(`Approved in ${monthLabel(CUR)}: 28`);
      expect(screen.getByTestId('kyc-approved-card-split')).toHaveTextContent('20 first-time · 7 re-KYC · 1 not known');
      expect(card()).toHaveTextContent('Follows the Month filter');
      expect(screen.getByTestId('kyc-headline-exception')).toHaveTextContent(`except “Approved in ${monthLabel(CUR)}”, which follows the Month filter`);
      expect(listUrls(fn)).toEqual([]); // the list is only read when opened
    });

    it('changing the month changes this card, not the "today" cards; zero and All time are said plainly and do not open', async () => {
      mockApproved();
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: PREV } });
      await waitFor(() => expect(card()).toHaveTextContent(`No KYC approved in ${monthLabel(PREV)}`));
      expect(screen.getByTestId('kyc-approved-card-value')).toHaveTextContent(/^0$/);
      expect(card().tagName).toBe('DIV');
      expect(screen.getByText('734 / 1,000 approved')).toBeInTheDocument();
      expect(screen.getByText('pending field approval').parentElement).toHaveTextContent('470');

      fireEvent.change(screen.getByTestId('kyc-month-filter'), { target: { value: 'all' } });
      await waitFor(() => expect(card()).toHaveTextContent('Pick a month above to see its approvals'));
      expect(screen.getByTestId('kyc-approved-card-value')).toHaveTextContent('—');
      expect(card().tagName).toBe('DIV');
      expect(screen.getByText('734 / 1,000 approved')).toBeInTheDocument();
    });

    it('an older API without the fields → "Not available right now", never a made-up 0', async () => {
      mockFetchOk();
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      expect(card()).toHaveTextContent('—');
      expect(card()).toHaveTextContent('Not available right now');
    });

    it('opens the outlets with the same filters, loading first; the count equals the card; pages through all of them', async () => {
      setOutletTypeOverrides(BAJAJ_OVERRIDES);
      let release!: () => void;
      const fn = mockApproved({ hold: new Promise<void>((r) => { release = r; }) });
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      fireEvent.change(screen.getByTestId('kyc-program-filter'), { target: { value: 'Silver Scheme' } });
      await waitFor(() => expect(kycUrls(fn)).toContain(`/api/admin/dashboard/kyc?programName=Silver%20Scheme&month=${CUR}`));
      await waitFor(() => expect(card()).toBeEnabled());
      await waitFor(() => expect(screen.queryByTestId('kyc-dashboard-refetching')).not.toBeInTheDocument());
      fireEvent.click(card());
      expect(await screen.findByRole('dialog', { name: `KYC approved in ${monthLabel(CUR)}` })).toBeInTheDocument();
      expect(screen.getByTestId('kyc-approved-list-loading')).toBeInTheDocument();
      release();
      await waitFor(() => expect(screen.getByTestId('kyc-approved-list-count')).toHaveTextContent('Showing 1–25 of 28 outlets'));
      const q = new URL(listUrls(fn)[0], 'http://x').searchParams;
      expect(Object.fromEntries(q)).toEqual({ month: CUR, page: '1', pageSize: '25', programName: 'Silver Scheme' });
      const first = screen.getByText('OC-1').closest('tr')!;
      for (const t of ['Shop 1', 'RLP', 'Re-KYC']) expect(first).toHaveTextContent(t);
      expect(first).toHaveTextContent(/0?1 \w+ \d{4}/); // the IST day, not the UTC day before
      expect(screen.getByText('OC-2').closest('tr')).toHaveTextContent('Not knownNo earlier approval is on record');
      expect(screen.getByText('OC-3').closest('tr')).toHaveTextContent('First-time');
      expect(screen.queryByTestId('kyc-approved-list-changed')).not.toBeInTheDocument();

      // What happens to an outlet sent for re-KYC after its approval — both ways of asking for it.
      expect(screen.getByRole('dialog')).toHaveTextContent('If a KYC is sent back for re-KYC, its outlet is not counted until it is approved again.');
      expect(screen.getByRole('dialog')).toHaveTextContent('only flagged in a bulk re-KYC upload stays counted until its KYC is filed again');

      const next = screen.getByRole('button', { name: 'Next' });
      next.focus();
      fireEvent.click(next);
      await waitFor(() => expect(screen.getByTestId('kyc-approved-list-count')).toHaveTextContent('Showing 26–28 of 28 outlets'));
      expect(screen.getByText('OC-28')).toBeInTheDocument();
      // Last page: Next keeps keyboard focus (aria-disabled, not disabled) and a click does nothing.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Previous' })).toHaveAttribute('aria-disabled', 'false'));
      expect(next).toHaveAttribute('aria-disabled', 'true');
      expect(next).not.toBeDisabled();
      expect(next).toHaveFocus();
      const calls = listUrls(fn).length;
      fireEvent.click(next);
      expect(listUrls(fn)).toHaveLength(calls);
      expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
    });

    it('a failed list says so and can be retried; a total that moved since the card loaded is called out', async () => {
      let fail = true;
      mockApproved({ fail: () => fail, total: 29 });
      render(<KycDashboardPage />);
      await screen.findByTestId('kyc-dashboard');
      fireEvent.click(card());
      expect(await screen.findByTestId('kyc-approved-list-error')).toHaveTextContent('Request failed (500)');
      expect(screen.queryByText('OC-1')).not.toBeInTheDocument();
      fail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('OC-1')).toBeInTheDocument();
      expect(screen.getByTestId('kyc-approved-list-changed')).toHaveTextContent('the card shows 28');
    });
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

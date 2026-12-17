/**
 * Per-tenant outlet-type DISPLAY labels on every sales / tenant-admin surface that shows an outlet type
 * (owner 2026-12-16, Bajaj: My Team showed "SSS"/"Wholesaler" instead of the renamed "RLP"/"BSC").
 *
 * Each surface is rendered twice:
 *   • BAJAJ-like overrides (SSS→RLP, WHOLESALER→BSC) → the tenant label shows; the CODE stays the option value.
 *   • NO overrides (Deoleo) → byte-identical to before (the API name / the raw code / the old literal).
 *
 * The hook is replaced by its test double (same `label(code, fallback)` contract — see outlet-type-labels-test-double);
 * the hook's own fetch/fallback behaviour is covered in use-outlet-type-labels.test.tsx.
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);

let currentSearch = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/sales/team',
  useSearchParams: () => new URLSearchParams(currentSearch),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from './outlet-type-labels-test-double';
import { TeamViewScreen } from '@/components/sales/team-view-screen';
import { OutletTypeFilter } from '@/components/admin/dashboard/OutletTypeFilter';
import { BillingScopeFilters } from '@/components/admin/dashboard/BillingProgressCard';
import { PaceView } from '@/app/admin/sales/page';

const KPIS = [{ code: 'PRIMARY_SALES', label: 'Primary Sales' }];

/** The team-view API returns the GLOBAL OutletType.name per code (sales.service buildOutletScope). */
const TEAM_PAYLOAD = {
  mode: 'OVERVIEW' as const,
  member: null,
  kpis: KPIS,
  summary: { outlets: 3, kycDone: 2, kycPending: 1, avgScore: 50 },
  members: [],
  filterOptions: {
    outletTypes: [
      { code: 'SSS', name: 'SSS' },
      { code: 'SUB_STOCKIST', name: 'Sub-Stockist' },
      { code: 'WHOLESALER', name: 'Wholesaler' },
    ],
    programs: [],
    kpis: KPIS,
  },
};

function stubFetch(byUrl: (url: string) => unknown) {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: byUrl(url) }) });
  }));
}

const optionTexts = (select: HTMLElement) =>
  within(select).getAllByRole('option').map((o) => [(o as HTMLOptionElement).value, o.textContent]);

beforeEach(() => { currentSearch = ''; resetOutletTypeOverrides(); });
afterEach(() => { vi.unstubAllGlobals(); });

/** Finds the My Team outlet-type <select> (the one carrying the "ALL" + type codes). */
async function teamTypeSelect(): Promise<HTMLElement> {
  await screen.findByRole('option', { name: /Sub-Stockist/ });
  const sel = screen.getAllByRole('combobox').find((s) =>
    within(s).queryAllByRole('option').some((o) => (o as HTMLOptionElement).value === 'SUB_STOCKIST'));
  if (!sel) throw new Error('outlet-type select not found');
  return sel;
}

describe('My Team — outlet-type filter', () => {
  it('OTL1 (Bajaj): options show RLP / BSC; values stay the codes; un-renamed type keeps its name', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    stubFetch(() => TEAM_PAYLOAD);
    render(<TeamViewScreen />);
    const opts = optionTexts(await teamTypeSelect()).filter(([v]) => v !== 'ALL');
    expect(opts).toEqual([['SSS', 'RLP'], ['SUB_STOCKIST', 'Sub-Stockist'], ['WHOLESALER', 'BSC']]);
  });

  it('OTL2 (no overrides / Deoleo): options are the API names exactly as before', async () => {
    stubFetch(() => TEAM_PAYLOAD);
    render(<TeamViewScreen />);
    const opts = optionTexts(await teamTypeSelect()).filter(([v]) => v !== 'ALL');
    expect(opts).toEqual([['SSS', 'SSS'], ['SUB_STOCKIST', 'Sub-Stockist'], ['WHOLESALER', 'Wholesaler']]);
  });
});

describe('Admin dashboards — OutletTypeFilter (KYC + Program Health)', () => {
  const renderFilter = (value = '', dropped: string | null = null) => render(
    <OutletTypeFilter id="f" testId="f" outletTypes={['SSS', 'WHOLESALER', 'SUB_STOCKIST']} value={value}
      onChange={() => {}} droppedOutletType={dropped} />,
  );

  it('OTL3 (Bajaj): option labels + the dropped-type notice use the tenant label; values stay codes', () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    renderFilter('', 'WHOLESALER');
    expect(optionTexts(screen.getByTestId('f'))).toEqual([
      ['', 'All outlet types'], ['SSS', 'RLP'], ['WHOLESALER', 'BSC'], ['SUB_STOCKIST', 'SUB_STOCKIST'],
    ]);
    expect(screen.getByTestId('outlet-type-filter-dropped')).toHaveTextContent('Outlet type “BSC” isn');
  });

  it('OTL4 (no overrides): raw codes, unchanged', () => {
    renderFilter('', 'WHOLESALER');
    expect(optionTexts(screen.getByTestId('f'))).toEqual([
      ['', 'All outlet types'], ['SSS', 'SSS'], ['WHOLESALER', 'WHOLESALER'], ['SUB_STOCKIST', 'SUB_STOCKIST'],
    ]);
    expect(screen.getByTestId('outlet-type-filter-dropped')).toHaveTextContent('Outlet type “WHOLESALER” isn');
  });
});

describe('Overview — billing / same-store outlet-type select (BillingScopeFilters)', () => {
  const renderScope = (value = '') => render(
    <BillingScopeFilters options={{ outletTypes: ['SSS', 'WHOLESALER'], managers: [] }} outletType={value}
      managerId="" onOutletTypeChange={() => {}} onManagerChange={() => {}} />,
  );

  it('OTL5 (Bajaj): RLP / BSC; a stale selected code is labelled too', () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    renderScope('SSS');
    expect(optionTexts(screen.getByTestId('billing-outlet-type'))).toEqual([
      ['', 'All outlet types'], ['SSS', 'RLP'], ['WHOLESALER', 'BSC'],
    ]);
  });

  it('OTL6 (no overrides): raw codes, unchanged', () => {
    renderScope();
    expect(optionTexts(screen.getByTestId('billing-outlet-type'))).toEqual([
      ['', 'All outlet types'], ['SSS', 'SSS'], ['WHOLESALER', 'WHOLESALER'],
    ]);
  });
});

describe('Admin Sales — pace table outlet-type column (PaceView)', () => {
  const PACE = {
    month: '2026-12',
    outlets: [
      { outletCode: 'O1', outletName: 'Shop One', outletType: 'SSS', month: '2026-12', kpis: [{ code: 'PRIMARY_SALES', target: 10, achieved: 5, pace: 50 }] },
      { outletCode: 'O2', outletName: 'Shop Two', outletType: 'WHOLESALER', month: '2026-12', kpis: [{ code: 'PRIMARY_SALES', target: 10, achieved: 5, pace: 50 }] },
    ],
  };

  it('OTL7 (Bajaj): the Type cell shows RLP / BSC', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    stubFetch(() => PACE);
    render(<PaceView month="2026-12" />);
    const row1 = (await screen.findByText('Shop One')).closest('tr')!;
    const row2 = screen.getByText('Shop Two').closest('tr')!;
    expect(within(row1).getByText('RLP')).toBeInTheDocument();
    expect(within(row2).getByText('BSC')).toBeInTheDocument();
  });

  it('OTL8 (no overrides): the raw code, unchanged', async () => {
    stubFetch(() => PACE);
    render(<PaceView month="2026-12" />);
    const row1 = (await screen.findByText('Shop One')).closest('tr')!;
    expect(within(row1).getByText('SSS')).toBeInTheDocument();
    expect(within(screen.getByText('Shop Two').closest('tr')!).getByText('WHOLESALER')).toBeInTheDocument();
  });
});

/// <reference types="vitest/globals" />
/**
 * PTN — Partner Targets page: KPIs with NO target + multi-outlet aggregation (owner 2026-11-15).
 *
 * Every new behaviour is gated on the tenant flag `partnerDashboardV2` (Bajaj), read from the
 * authenticated /partner/me features. Flag OFF (Deoleo) must render exactly as before.
 *
 * Flag ON:
 *   PTN1: target-less KPI with sales → "₹2.8K so far"; null achieved → "—"; negative → "-₹1.5K so far";
 *         non-INR → "12.3 cases so far"; no % on those cards; targeted card unchanged.
 *   PTN2: "targets hit" counts ONLY targeted KPIs.
 *   PTN3: only target-less KPIs → neutral note + "so far" card, no scored hero.
 *   PTN4: multi-outlet table formats a target-less cell like the card (₹2.8K); targeted cells unchanged.
 *   PTN5: sales at an outlet WITHOUT the target do not inflate the % (separate "+₹2K so far" line).
 *   PTN6: negative untargeted amount (returns) → no "+X" line.
 *   PTN7: a PAST month never says "this month" / "so far".
 * Flag OFF (Deoleo byte-identical):
 *   PTN-OFF1: number rules for every tenant (owner 2026-11-28) — targeted-only (50%) + untargeted line.
 *   PTN-OFF2: only target-less KPIs → the neutral "so far" note + card (every tenant, round-5 #8).
 * All tenants:
 *   PTN-TBL: multi-outlet table columns = union of KPI codes, cells looked up by code ("—" when absent).
 *   PTN-INR: ParamCard "Achieved/Target" shows ₹ + Indian grouping + whole rupees for INR; other units unchanged.
 */

import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { istDateKey } from '@/lib/ist-date';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import PartnerTargetsPage from '../page';

type Kpi = { code: string; name?: string; target: number | null; achieved: number | null; pace: number | null; unit?: string; isPrimary?: boolean };
type Outlet = { outletCode: string; outletName: string; outletType: string; kpis: Kpi[] };

// Date-relative: the current IST month (live, "so far") and the previous one (closed).
const CUR = istDateKey(new Date()).slice(0, 7);
const PREV = (() => {
  const [y, m] = CUR.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
})();

function stub(outlets: Outlet[], opts: { v2?: boolean; period?: string } = {}) {
  const v2 = opts.v2 ?? true;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (String(url).includes('/api/partner/me')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { features: { partnerDashboardV2: v2 } } }) });
    }
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { period: opts.period ?? CUR, outlets } }),
    });
  }));
}

const outlet = (kpis: Kpi[], code = 'OUT-001', name = 'Kumar General Store') =>
  ({ outletCode: code, outletName: name, outletType: 'RETAILER', kpis });

// Outlet A: SALES target ₹1,000 / sales ₹500. Outlet B: NO SALES target, sales ₹2,000. LINES targeted at both.
const MIXED: Outlet[] = [
  outlet([
    { code: 'SALES', name: 'Monthly Sales', target: 1000, achieved: 500, pace: 0.5, unit: 'INR', isPrimary: true },
    { code: 'LINES', name: 'Lines',         target: 4,    achieved: 4,   pace: 1,   unit: 'SKU' },
  ], 'OUT-A', 'Shah Stores A'),
  outlet([
    { code: 'SALES', name: 'Monthly Sales', target: null, achieved: 2000, pace: null, unit: 'INR', isPrimary: true },
    { code: 'LINES', name: 'Lines',         target: 4,    achieved: 1,    pace: 0.25, unit: 'SKU' },
  ], 'OUT-B', 'Shah Stores B'),
];

afterEach(() => { vi.unstubAllGlobals(); });

describe('PTN — partnerDashboardV2 ON', () => {
  it('PTN1: target-less KPIs render a neutral "so far" figure; targeted KPI unchanged', async () => {
    stub([outlet([
      { code: 'MONTH',   name: 'Month Target', target: 800,  achieved: 400,     pace: 0.5, unit: 'cases', isPrimary: true },
      { code: 'NONADHO', name: 'NON ADHO',     target: null, achieved: 2755.12, pace: null, unit: 'INR' },
      { code: 'FB',      name: 'Focus Brand',  target: 0,    achieved: null,    pace: null, unit: 'INR' },
      { code: 'NEG',     name: 'Returns',      target: null, achieved: -1500,   pace: null, unit: 'INR' },
      { code: 'VOL',     name: 'Volume',       target: 0,    achieved: 12.34,   pace: null, unit: 'cases' },
    ])]);
    render(<PartnerTargetsPage />);

    const nonAdho = await screen.findByTestId('kpi-no-target-NONADHO', {}, { timeout: 15000 });
    expect(await within(nonAdho).findByText('NON ADHO')).toBeInTheDocument();
    expect(await within(nonAdho).findByText('No target this month')).toHaveClass('text-gray-500');
    expect(await within(nonAdho).findByText('₹2,755 so far')).toBeInTheDocument();
    expect(within(nonAdho).queryByText(/%/)).not.toBeInTheDocument();
    expect(await within(screen.getByTestId('kpi-no-target-FB')).findByText('—')).toBeInTheDocument();
    expect(await within(screen.getByTestId('kpi-no-target-NEG')).findByText('-₹1,500 so far')).toBeInTheDocument();
    expect(await within(screen.getByTestId('kpi-no-target-VOL')).findByText('12.3 cases so far')).toBeInTheDocument();
    for (const id of ['NONADHO', 'FB', 'NEG', 'VOL']) {
      const c = screen.getByTestId(`kpi-no-target-${id}`);
      expect(c.textContent).not.toMatch(/%|On track|to go|Target achieved|NaN|Infinity/);
    }

    // Targeted card exactly as before: 50% pill + "Achieved: 400 cases / Target: 800 cases".
    expect((await screen.findAllByText('50%')).length).toBeGreaterThan(0);
    expect(await screen.findByText('400 cases')).toBeInTheDocument();
    expect(await screen.findByText('800 cases')).toBeInTheDocument();
    // Hero "0/1 targets hit" — the four target-less KPIs are not in the denominator.
    expect(await screen.findByText('/1')).toBeInTheDocument();
    expect(screen.queryByText('/5')).not.toBeInTheDocument();
    expect(await screen.findByText('targets hit this month')).toBeInTheDocument();
  }, 20000);

  it('PTN2: "targets hit" counts only targeted KPIs', async () => {
    stub([outlet([
      { code: 'MONTH',   name: 'Month Target', target: 100,  achieved: 150, pace: 1.5, unit: 'cases', isPrimary: true },
      { code: 'NONADHO', name: 'NON ADHO',     target: null, achieved: 400, pace: null, unit: 'INR' },
    ])]);
    render(<PartnerTargetsPage />);

    await screen.findByTestId('kpi-no-target-NONADHO', {}, { timeout: 15000 });
    expect(await screen.findByText('/1')).toBeInTheDocument();
    expect(screen.queryByText('/2')).not.toBeInTheDocument();
    expect(await screen.findByText(/All targets achieved!/)).toBeInTheDocument();
    expect(await screen.findByText('₹400 so far')).toBeInTheDocument();
  }, 20000);

  it('PTN3: only target-less KPIs → neutral note + "so far" card, no scored hero', async () => {
    stub([outlet([
      { code: 'NONADHO', name: 'NON ADHO', target: null, achieved: 2755.12, pace: null, unit: 'INR', isPrimary: true },
    ])]);
    render(<PartnerTargetsPage />);

    const note = await screen.findByTestId('no-targets-note', {}, { timeout: 15000 });
    expect(note).toHaveTextContent(/No targets set for .*Your sales so far are shown below\./);
    expect(await screen.findByText('₹2,755 so far')).toBeInTheDocument();
    expect(screen.queryByText('targets hit this month')).not.toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  }, 20000);

  it('PTN4: multi-outlet table formats a target-less cell like the card; targeted cells unchanged', async () => {
    stub([
      outlet([
        { code: 'MONTH',   name: 'Month Target', target: 400,  achieved: 200,     pace: 0.5, unit: 'cases', isPrimary: true },
        { code: 'NONADHO', name: 'NON ADHO',     target: null, achieved: 2755.12, pace: null, unit: 'INR' },
      ]),
      outlet([
        { code: 'MONTH',   name: 'Month Target', target: 400,  achieved: 300,  pace: 0.75, unit: 'cases', isPrimary: true },
        { code: 'NONADHO', name: 'NON ADHO',     target: null, achieved: null, pace: null, unit: 'INR' },
      ], 'OUT-002', 'Singh Traders'),
    ]);
    render(<PartnerTargetsPage />);

    const row1 = (await screen.findByText('Kumar General Store', {}, { timeout: 15000 })).closest('tr')!;
    expect(await within(row1).findByText('₹2,755')).toBeInTheDocument();
    // round-9 #4: a targeted cell shows the shared pair ("200/400 cases") + its floored %.
    expect(await within(row1).findByText('200/400 cases')).toBeInTheDocument();
    expect(await within(row1).findByText('(50%)')).toBeInTheDocument();
    const row2 = (await screen.findByText('Singh Traders')).closest('tr')!;
    expect(await within(row2).findByText('—')).toBeInTheDocument();
    expect(await within(row2).findByText('300/400 cases')).toBeInTheDocument();
    expect(await within(screen.getByTestId('kpi-no-target-NONADHO')).findByText('₹2,755 so far')).toBeInTheDocument();
    // Both outlets have the MONTH target → plain sum exactly as before (500/800 = 63%), no extra line.
    expect(await screen.findByText('500 cases')).toBeInTheDocument();
    expect(screen.queryByTestId('kpi-untargeted-extra-MONTH')).not.toBeInTheDocument();
  }, 20000);

  it('PTN5 (Mr Shah): sales at an outlet WITHOUT the target do not inflate the % — shown as a separate neutral line', async () => {
    stub(MIXED);
    render(<PartnerTargetsPage />);

    const extra = await screen.findByTestId('kpi-untargeted-extra-SALES', {}, { timeout: 15000 });
    expect(extra).toHaveTextContent('+₹2,000 so far at outlets without this target');
    // Scored figure = Outlet A only: ₹500 / ₹1,000 = 50% (NOT 2,500 / 1,000 = 250%).
    // (₹500 also appears in the outlet table now that its cells are whole ₹ figures — owner 2026-11-27.)
    expect((await screen.findAllByText('₹500')).length).toBeGreaterThan(0);
    expect(await screen.findByText('₹1,000')).toBeInTheDocument();
    expect((await screen.findAllByText('50%')).length).toBeGreaterThan(0);
    expect(screen.queryByText('250%')).not.toBeInTheDocument();
    expect(screen.queryByTestId('kpi-untargeted-extra-LINES')).not.toBeInTheDocument();
    // "targets hit" uses targeted-only figures: SALES 50%, LINES 63% → 0/2.
    expect((await screen.findByText('targets hit this month')).previousElementSibling?.textContent).toBe('0/2');
    expect(screen.queryByTestId('kpi-no-target-SALES')).not.toBeInTheDocument();
  }, 20000);

  it('PTN6: a NEGATIVE untargeted amount (net returns) shows no "+X" line', async () => {
    stub([
      outlet([{ code: 'SALES', name: 'Monthly Sales', target: 1000, achieved: 500, pace: 0.5, unit: 'INR', isPrimary: true }], 'OUT-A', 'A'),
      outlet([{ code: 'SALES', name: 'Monthly Sales', target: null, achieved: -800, pace: null, unit: 'INR', isPrimary: true }], 'OUT-B', 'B'),
    ]);
    render(<PartnerTargetsPage />);

    await screen.findAllByText('₹500', {}, { timeout: 15000 });
    expect(screen.queryByTestId('kpi-untargeted-extra-SALES')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/outlets without this target/);
  }, 20000);

  it('PTN7: a PAST month never says "this month" / "so far" on the no-target pieces', async () => {
    stub([
      ...MIXED,
      outlet([{ code: 'NONADHO', name: 'NON ADHO', target: null, achieved: 2755.12, pace: null, unit: 'INR' }], 'OUT-C', 'C'),
    ], { period: PREV });
    render(<PartnerTargetsPage />);

    const card = await screen.findByTestId('kpi-no-target-NONADHO', {}, { timeout: 15000 });
    expect(card).toHaveTextContent(/No target for /);
    expect(await within(card).findByText('₹2,755')).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/this month|so far/);
    expect(await screen.findByTestId('kpi-untargeted-extra-SALES')).toHaveTextContent(/^\+₹2,000 at outlets without this target$/);
  }, 20000);
});

describe('PTN-OFF — partnerDashboardV2 OFF (Deoleo: unchanged)', () => {
  it('PTN-OFF1: number rules for every tenant — targeted-only figure (50%) + untargeted line; target-less KPI hidden (v2 layout)', async () => {
    stub([
      ...MIXED.map((o, i) => i === 0
        ? { ...o, kpis: [...o.kpis, { code: 'NONADHO', name: 'NON ADHO', target: null, achieved: 2755.12, pace: null, unit: 'INR' }] }
        : o),
    ], { v2: false });
    render(<PartnerTargetsPage />);

    await screen.findByText('Shah Stores A', {}, { timeout: 15000 });
    // Owner 2026-11-28: Deoleo too — Outlet A only: ₹500 of ₹1,000 = 50% (never the 250% plain sum).
    expect((await screen.findAllByText('₹500')).length).toBeGreaterThan(0);
    expect(await screen.findByText('₹1,000')).toBeInTheDocument();
    expect((await screen.findAllByText('50%')).length).toBeGreaterThan(0);
    expect(screen.queryByText('250%')).not.toBeInTheDocument();
    expect(await screen.findByTestId('kpi-untargeted-extra-SALES')).toHaveTextContent('+₹2,000 so far at outlets without this target');
    // round-5 #8: the neutral "so far" cards show for EVERY tenant (matches the dashboard hero).
    expect(await screen.findByTestId('kpi-no-target-NONADHO')).toHaveTextContent('₹2,755 so far');
    // Table: a cell with no target uses the neutral "so far" formatting (every tenant).
    const rowB = (await screen.findByText('Shah Stores B')).closest('tr')!;
    expect(await within(rowB).findByText('₹2,000')).toBeInTheDocument();
    expect((await screen.findByText('targets hit this month')).previousElementSibling?.textContent).toBe('0/2');
  }, 20000);

  it('PTN-OFF2: only target-less KPIs → the neutral "so far" note + card for EVERY tenant (round-5 #8)', async () => {
    stub([outlet([
      { code: 'NONADHO', name: 'NON ADHO', target: null, achieved: 2755.12, pace: null, unit: 'INR', isPrimary: true },
    ])], { v2: false });
    render(<PartnerTargetsPage />);

    expect(await screen.findByTestId('no-targets-note', {}, { timeout: 15000 })).toBeInTheDocument();
    expect(await screen.findByTestId('kpi-no-target-NONADHO')).toHaveTextContent('₹2,755 so far');
    expect(screen.queryByText(/No targets configured for/)).not.toBeInTheDocument();
  }, 20000);
});

describe('PTN-DISP — whole numbers, floored %, "to go" / "✓ Achieved" (owner 2026-11-27, all tenants)', () => {
  it('ParamCards: target up / achievement down, % never 100 while short, status line per card', async () => {
    stub([outlet([
      { code: 'TOTAL', name: 'Total', target: 66782.04, achieved: 65999.1, pace: null, unit: 'INR', isPrimary: true },
      { code: 'NEAR',  name: 'Near',  target: 10000,    achieved: 9999.5,  pace: null, unit: 'INR' },
      { code: 'OVER',  name: 'Over',  target: 100,      achieved: 250.9,   pace: null, unit: 'INR' },
      { code: 'EQ',    name: 'Exact', target: 8,        achieved: 8,       pace: null, unit: 'lines' },
    ])], { v2: false });
    render(<PartnerTargetsPage />);

    expect(await screen.findByText('₹65,999', {}, { timeout: 15000 })).toBeInTheDocument();
    expect(await screen.findByText('₹66,783')).toBeInTheDocument();
    expect((await screen.findAllByText('98%')).length).toBeGreaterThan(0);
    expect(await screen.findByText('99%')).toBeInTheDocument();
    // "to go" shows once per short card — either the status line (on pace) or the pace strip (behind).
    expect(document.body.textContent).toMatch(/₹783 to go/);
    expect(document.body.textContent).toMatch(/₹1 to go/);
    expect((await screen.findByTestId('kpi-status-OVER')).textContent).toBe('✓ Achieved · +₹150 over');
    expect((await screen.findByTestId('kpi-status-EQ')).textContent).toBe('✓ Achieved');
    expect(screen.getAllByText('100%')).toHaveLength(1);
    // Met cards show EXACT figures (owner #3): Over ₹250.9 / ₹100; short cards never show decimals.
    expect(await screen.findByText('₹250.9')).toBeInTheDocument();
    expect(document.body.textContent?.replace('₹250.9', '')).not.toMatch(/\d\.\d/);
  }, 20000);
});

describe('PTN-NODATA — a targeted KPI with NO sales data (audit #3)', () => {
  for (const v2 of [false, true]) {
    it(`shows "—" + "No sales yet", never a stated 0 or a full "to go" (${v2 ? 'v2' : 'flag OFF'})`, async () => {
      stub([outlet([
        { code: 'MONTH', name: 'Month Target', target: 800, achieved: null, pace: null, unit: 'cases', isPrimary: true },
      ])], { v2 });
      render(<PartnerTargetsPage />);
      // round-9 #3/#7: the card states "No sales yet · target X" ONCE (the pair line) — no "Achieved: —".
      const pair = await screen.findByTestId('kpi-pair-MONTH', {}, { timeout: 15000 });
      expect(pair.textContent).toBe('No sales yet · target 800 cases');
      expect(pair.className).toContain('text-gray-500');
      expect(screen.queryByTestId('kpi-achieved-MONTH')).not.toBeInTheDocument();
      // round-4 #3: no red 0% pill / bar.
      expect(screen.queryByTestId('kpi-pct-MONTH')).not.toBeInTheDocument();
      // round-5 #1 + round-9 #7: the hero is neutral — no big "—" % (every KPI has no data → nothing), no Urgent.
      expect(screen.queryByTestId('hero-primary-pct')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/Urgent|Needs Push/);
      // "No sales yet" is said once per place — the card pace line gives only the days left.
      expect(document.body.textContent).not.toMatch(/No sales yet · \d+ days? left/);
      // round-3 #2: neutral grey pace line (never amber "near done" / red).
      const pace = screen.getAllByText(/^\d+ days? left$/)
        .map((el) => el.closest('div')!)
        .find((d) => d.className.includes('text-[10px]'))!;
      expect(pace.className).toContain('text-gray-600');
      expect(pace.className).not.toMatch(/amber|red/);
      expect(document.body.textContent).not.toMatch(/800 cases to go|Achieved: 0/);
    }, 20000);
  }
});

describe('round-5 #3 — outlet table', () => {
  it('a targeted cell with NO sales record shows "No sales yet · target X" with no "(0%)" (round-9 #4)', async () => {
    stub([
      outlet([{ code: 'SALES', name: 'Sales', target: 1000, achieved: 500, pace: 0.5, unit: 'INR', isPrimary: true }], 'OA', 'Shop A'),
      outlet([{ code: 'SALES', name: 'Sales', target: 1000, achieved: null, pace: null, unit: 'INR', isPrimary: true }], 'OB', 'Shop B'),
    ]);
    render(<PartnerTargetsPage />);
    const rowB = (await screen.findByText('Shop B', {}, { timeout: 15000 })).closest('tr')!;
    const cells = Array.from(rowB.querySelectorAll('td')).slice(2).map((td) => td.textContent);
    expect(cells).toEqual(['No sales yet · target ₹1,000']);
  }, 20000);
});

describe('round-7 #4 — empty unit = the count rule', () => {
  it('a KPI with NO unit shows whole numbers and never a fake "cases" suffix', async () => {
    stub([outlet([{ code: 'NEW', name: 'New outlets', target: 10.2, achieved: 7.9, pace: null, isPrimary: true }])], { v2: false });
    render(<PartnerTargetsPage />);
    expect(await screen.findByText('7', {}, { timeout: 15000 })).toBeInTheDocument();
    expect(screen.getByText('11')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/cases/);
  }, 20000);
});

describe('PTN — all tenants (flag-independent)', () => {
  for (const v2 of [false, true]) {
    it(`PTN-TBL (${v2 ? 'v2' : 'flag OFF'}): table header = union of KPI codes; each cell under its own header; "—" when absent`, async () => {
      // Outlet 1 has A, B; outlet 2 has B, C (different order + a KPI the first lacks).
      stub([
        outlet([
          { code: 'A', name: 'Alpha', target: 10, achieved: 5, pace: 0.5, unit: 'cases', isPrimary: true },
          { code: 'B', name: 'Beta',  target: 20, achieved: 7, pace: 0.3, unit: 'cases' },
        ], 'O1', 'First Shop'),
        outlet([
          { code: 'C', name: 'Gamma', target: 30, achieved: 9,  pace: 0.3, unit: 'cases' },
          { code: 'B', name: 'Beta',  target: 20, achieved: 11, pace: 0.5, unit: 'cases' },
        ], 'O2', 'Second Shop'),
      ], { v2 });
      render(<PartnerTargetsPage />);

      const row1 = (await screen.findByText('First Shop', {}, { timeout: 15000 })).closest('tr')!;
      const table = row1.closest('table')!;
      const headers = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent);
      expect(headers).toEqual(['Outlet', 'Type', 'Alpha', 'Beta', 'Gamma']);
      const cells = (tr: Element) => Array.from(tr.querySelectorAll('td')).slice(2).map(td => td.textContent);
      // round-9 #4: targeted cells show the shared pair + floored %; an absent KPI is "—".
      expect(cells(row1)).toEqual(['5/10 cases(50%)', '7/20 cases(35%)', '—']);
      const row2 = (await screen.findByText('Second Shop')).closest('tr')!;
      expect(cells(row2)).toEqual(['—', '11/20 cases(55%)', '9/30 cases(30%)']);
    }, 20000);
  }

  it('PTN-INR: INR ParamCard shows ₹ + Indian grouping + whole rupees; non-INR card unchanged (flag OFF)', async () => {
    stub([outlet([
      { code: 'SALES', name: 'Monthly Sales', target: 10000,  achieved: 10414.4, pace: 1,   unit: 'INR', isPrimary: true },
      { code: 'BIG',   name: 'Big Sales',     target: 250000, achieved: -1500.2, pace: 0,   unit: 'INR' },
      { code: 'LINES', name: 'Lines',         target: 8,      achieved: 4,       pace: 0.5, unit: 'SKU' },
    ])], { v2: false });
    render(<PartnerTargetsPage />);

    // SALES is MET (10,414.4 ≥ 10,000) → exact figures (owner #3).
    expect(await screen.findByText('₹10,414.4', {}, { timeout: 15000 })).toBeInTheDocument();
    expect(await screen.findByText('₹10,000')).toBeInTheDocument();
    expect(await screen.findByText('₹2,50,000')).toBeInTheDocument();
    expect(await screen.findByText('-₹1,500')).toBeInTheDocument(); // −1,500.2 rounded toward zero (re-audit #6)
    expect(screen.queryByText('10414.4 INR')).not.toBeInTheDocument();
    expect(screen.queryByText('10000 INR')).not.toBeInTheDocument();
    // Non-INR unit: raw "<n> <unit>" exactly as before.
    expect(await screen.findByText('4 SKU')).toBeInTheDocument();
    expect(await screen.findByText('8 SKU')).toBeInTheDocument();
  }, 20000);
});

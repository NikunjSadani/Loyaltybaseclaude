/// <reference types="vitest/globals" />
/**
 * TAN — Sales outlet-detail Target Achievement card: KPIs with NO target this month (owner 2026-11-15).
 *
 * A KPI with sales but no target (Bajaj SAMT's NON ADHO eligibility gate) used to render "2,755.12 /–"
 * with a red "0%" pill (and a red 0% bar when it was the primary). It now renders a neutral grey
 * "₹2.8K so far" — no "/–", no pill, no bar; no sales data → "—". Targeted KPIs render exactly as before.
 *
 * TAN1: target-less grid KPIs → "so far" / "—" / negative; targeted primary + grid KPIs unchanged.
 * TAN2: a target-less PRIMARY KPI → neutral "so far" row, no red 0% pill or bar.
 * TAN-OFF: partnerDashboardV2 OFF (Deoleo) → the SAME number rules (owner 2026-11-28).
 *
 * Gated on the tenant flag `partnerDashboardV2`, read from the authenticated /sales/me features.
 */

import React, { Suspense, act } from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import type { GifsySettings } from '@/types';
import { DEFAULT_SETTINGS } from '@/lib/gifsy-settings';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@/lib/sales-role', () => ({ getRole: () => 'XSR', hasTeamView: () => false }));

let mockSettings: GifsySettings = DEFAULT_SETTINGS;
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('@/lib/gifsy-settings');
  return { ...actual, useGifsySettings: () => mockSettings };
});

import SalesKYCDetailPage from '../page';

const SUBMISSION = {
  id: 'KYC42',
  status: 'APPROVED',
  submittedAt: '2026-05-01T00:00:00.000Z',
  rejectionReason: null,
  user: { id: 'u1', name: 'Anil XSR', phone: '9900000011', role: 'SALES_XSR' },
  partner: {
    id: 'p1', businessName: 'Mehta Distributors', ownerName: 'Mehta',
    address: '12 Market Rd', city: 'Pune', state: 'Maharashtra',
    outlets: [{ id: 'OUT9', name: 'Mehta Distributors', outletCode: 'W123', phone: '9900000011',
      city: 'Pune', state: 'Maharashtra', pincode: '411001', outletType: { code: 'SSS' } }],
  },
  documents: [],
  statusHistory: [],
};

type Col = { code: string; name: string; unit: string; isPrimary: boolean };
type Val = { target: number | null; achieved: number | null; pace: number | null };

function stubFetch(kpiColumns: Col[], kpis: Record<string, Val>, v2 = true) {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/sales/me')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { features: { partnerDashboardV2: v2 } } }) });
    }
    if (url.startsWith('/api/kyc/')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { submission: SUBMISSION } }) });
    }
    if (url.includes('/api/sales/outlet-targets')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({
        success: true,
        data: { kpiColumns, rows: [{ outletCode: 'W123', kpis }] },
      }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
  }));
}

async function renderPage() {
  const params = Promise.resolve({ id: 'KYC42' });
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading…</div>}>
        <SalesKYCDetailPage params={params} />
      </Suspense>,
    );
    await params;
  });
}

beforeEach(() => { mockSettings = DEFAULT_SETTINGS; });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('TAN — Target Achievement card, target-less KPIs', () => {
  it('TAN1: target-less grid KPIs show "so far" / "—"; targeted KPIs unchanged', async () => {
    stubFetch(
      [
        { code: 'MONTH',   name: 'Month Target', unit: 'cases', isPrimary: true },
        { code: 'NONADHO', name: 'NON ADHO',     unit: 'INR',   isPrimary: false },
        { code: 'FB',      name: 'Focus Brand',  unit: 'INR',   isPrimary: false },
        { code: 'NEG',     name: 'Returns',      unit: 'INR',   isPrimary: false },
        { code: 'LINES',   name: 'Lines',        unit: 'SKU',   isPrimary: false },
      ],
      {
        MONTH:   { target: 1000, achieved: 500,     pace: 0.5 },
        NONADHO: { target: null, achieved: 2755.12, pace: null },
        FB:      { target: 0,    achieved: null,    pace: null },
        NEG:     { target: null, achieved: -1500,   pace: null },
        LINES:   { target: 8,    achieved: 7,       pace: 0.875 },
      },
    );
    await renderPage();

    const card = await screen.findByTestId('target-achievement-card', {}, { timeout: 15000 });
    const inCard = within(card);

    const nonAdho = inCard.getByTestId('kpi-no-target-NONADHO');
    expect(await within(nonAdho).findByText('₹2,755 so far')).toBeInTheDocument();
    expect(nonAdho.textContent).not.toMatch(/%|\/–|2,755\.12/);
    expect(await within(inCard.getByTestId('kpi-no-target-FB')).findByText('—')).toBeInTheDocument();
    expect(inCard.getByTestId('kpi-no-target-FB').textContent).not.toMatch(/%/);
    expect(await within(inCard.getByTestId('kpi-no-target-NEG')).findByText('-₹1,500 so far')).toBeInTheDocument();

    // Targeted primary + grid KPI exactly as before.
    expect(inCard.getByText('50%')).toBeInTheDocument();
    expect(inCard.getByText('/1,000 cases', { exact: false })).toBeInTheDocument();
    expect(inCard.getByText('87%')).toBeInTheDocument(); // 7/8 = 87.5% → floored (owner 2026-11-27)
    expect(inCard.getByText('/8', { exact: false })).toBeInTheDocument();
    // Exactly two % pills: the two targeted KPIs. No red "0%" for the target-less ones.
    expect(inCard.getAllByText(/^\d+%$/)).toHaveLength(2);
    expect(inCard.queryByText('0%')).not.toBeInTheDocument();
    expect(card.textContent).not.toMatch(/NaN|Infinity/);
  }, 20000);

  it('TAN2: a target-less flagged-primary KPI → headline is the first TARGETED KPI (same as the partner side); NON ADHO shows as neutral "so far"', async () => {
    stubFetch(
      [
        { code: 'NONADHO', name: 'NON ADHO', unit: 'INR', isPrimary: true },
        { code: 'LINES',   name: 'Lines',    unit: 'SKU', isPrimary: false },
      ],
      {
        NONADHO: { target: 0, achieved: 2755.12, pace: null },
        LINES:   { target: 8, achieved: 4,       pace: 0.5 },
      },
    );
    await renderPage();

    const card = await screen.findByTestId('target-achievement-card', {}, { timeout: 15000 });
    const inCard = within(card);
    // NON ADHO (flagged primary but no target) is shown neutrally, never as a red 0%.
    expect(inCard.getByText('NON ADHO')).toBeInTheDocument();
    expect(inCard.getByText('₹2,755 so far')).toBeInTheDocument();
    expect(inCard.queryByText('0%')).not.toBeInTheDocument();
    // The headline is the targeted Lines KPI with its percentage.
    expect(inCard.getByText('Lines')).toBeInTheDocument();
    expect(inCard.getAllByText(/50%/).length).toBeGreaterThan(0);
  }, 20000);

  it('TAN-DISP: whole numbers (target up / achievement down), floored %, "to go" / "✓ Achieved" lines (owner 2026-11-27)', async () => {
    stubFetch(
      [
        { code: 'TOTAL', name: 'Total',       unit: 'INR',   isPrimary: true },
        { code: 'FB',    name: 'Focus Brand', unit: 'INR',   isPrimary: false },
        { code: 'LINES', name: 'Lines',       unit: 'lines', isPrimary: false },
        { code: 'OVER',  name: 'Over',        unit: 'INR',   isPrimary: false },
        { code: 'EQ',    name: 'Exact',       unit: 'INR',   isPrimary: false },
      ],
      {
        TOTAL: { target: 66782.04, achieved: 65999.1, pace: null },
        FB:    { target: 10000,    achieved: 9999.5,  pace: null },
        LINES: { target: 10,       achieved: 7,       pace: null },
        OVER:  { target: 100,      achieved: 250.9,   pace: null },
        EQ:    { target: 500,      achieved: 500,     pace: null },
      },
    );
    await renderPage();
    const card = await screen.findByTestId('target-achievement-card', {}, { timeout: 15000 });
    const inCard = within(card);

    expect(inCard.getByText('₹65,999', { exact: false })).toBeInTheDocument();
    expect(inCard.getByText('/₹66,783', { exact: false })).toBeInTheDocument();
    expect(inCard.getByText('98%')).toBeInTheDocument();
    expect(inCard.getByTestId('kpi-status-TOTAL').textContent).toBe('₹783 to go');
    // 99.995% short → 99%, never 100; ₹1 to go.
    expect(inCard.getByText('99%')).toBeInTheDocument();
    expect(inCard.getByTestId('kpi-status-FB').textContent).toBe('₹1 to go');
    expect(inCard.getByTestId('kpi-status-LINES').textContent).toBe('3 lines to go');
    expect(inCard.getByTestId('kpi-status-OVER').textContent).toBe('✓ Achieved · +₹150 over');
    expect(inCard.getByTestId('kpi-status-EQ').textContent).toBe('✓ Achieved');
    expect(inCard.getAllByText('100%')).toHaveLength(1); // only the exactly-met KPI
    // Met KPIs show EXACT figures (owner #3): ₹250.9 /₹100; short KPIs never show decimals.
    expect(inCard.getByText('₹250.9', { exact: false })).toBeInTheDocument();
    expect(card.textContent?.replace('₹250.9', '')).not.toMatch(/\d\.\d/);
    // 360 px: the primary row + tiles wrap instead of squeezing the KPI name (audit #5).
    expect(inCard.getByTestId('kpi-primary-row').className).toContain('flex-wrap');
    expect(inCard.getByTestId('kpi-tile-figures-FB').className).toContain('flex-wrap');
  }, 20000);

  it('round-4 #3: a targeted KPI with NO sales data → "No sales yet", no red 0% pill or bar', async () => {
    stubFetch(
      [
        { code: 'TOTAL', name: 'Total', unit: 'INR', isPrimary: true },
        { code: 'LINES', name: 'Lines', unit: 'lines', isPrimary: false },
      ],
      {
        TOTAL: { target: 1000, achieved: null, pace: null },
        LINES: { target: 10,   achieved: null, pace: null },
      },
    );
    await renderPage();
    const card = await screen.findByTestId('target-achievement-card', {}, { timeout: 15000 });
    const inCard = within(card);
    // round-9 #7: "No sales yet" stated ONCE per KPI (the pair line) — the status lines add nothing.
    expect(inCard.queryByTestId('kpi-status-TOTAL')).toBeNull();
    expect(inCard.queryByTestId('kpi-status-LINES')).toBeNull();
    expect(inCard.getAllByText(/No sales yet/)).toHaveLength(2);
    // round-8 #6: the figures use the shared pair line — never "—/₹1,000".
    expect(inCard.getByText('No sales yet · target ₹1,000')).toBeInTheDocument();
    expect(inCard.getByText('No sales yet · target 10 lines')).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/—\s*\//);
    expect(card.textContent).not.toMatch(/%/);
    expect(card.querySelector('[class~="h-1.5"]')).toBeNull(); // no progress bar
  }, 20000);

  it('TAN-OFF: flag OFF (Deoleo) gets the SAME number rules (owner 2026-11-28) — neutral "so far", targeted headline', async () => {
    stubFetch(
      [
        { code: 'NONADHO', name: 'NON ADHO', unit: 'INR', isPrimary: true },
        { code: 'FB',      name: 'Focus',    unit: 'INR', isPrimary: false },
        { code: 'LINES',   name: 'Lines',    unit: 'SKU', isPrimary: false },
      ],
      {
        NONADHO: { target: null, achieved: 2755.12, pace: null },
        FB:      { target: 0,    achieved: 400,     pace: null },
        LINES:   { target: 8,    achieved: 4,       pace: 0.5 },
      },
      false,
    );
    await renderPage();

    const card = await screen.findByTestId('target-achievement-card', {}, { timeout: 15000 });
    const inCard = within(card);
    // Same as v2: target-less KPIs are neutral "so far" — never "x /— · 0%".
    expect(await within(inCard.getByTestId('kpi-no-target-NONADHO')).findByText('₹2,755 so far')).toBeInTheDocument();
    expect(await within(inCard.getByTestId('kpi-no-target-FB')).findByText('₹400 so far')).toBeInTheDocument();
    expect(inCard.queryByText('0%')).not.toBeInTheDocument();
    // Headline = the first TARGETED KPI (Lines 4/8 → 50%).
    expect(inCard.getAllByText(/50%/).length).toBeGreaterThan(0);
  }, 20000);
});

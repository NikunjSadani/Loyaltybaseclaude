/// <reference types="vitest/globals" />
/** round-5 #10 — admin Sales Pace uses the SAME floored, snapped % + target/achievement rounding as the sales screens. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import { PaceView } from '../page';

afterEach(() => vi.unstubAllGlobals());

describe('admin PaceView', () => {
  it('99.6 of 100 → 99% (never the rounded 100%); target ↑ / achievement ↓; no data → "—"', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {
      month: '2026-11',
      kpiCodes: ['SALES'],
      outlets: [
        { outletCode: 'O1', outletName: 'One', outletType: 'SSS', kpis: [{ code: 'SALES', target: 100, achieved: 99.6, pace: 0.996 }] },
        { outletCode: 'O2', outletName: 'Two', outletType: 'SSS', kpis: [{ code: 'SALES', target: 66782.04, achieved: null, pace: null }] },
      ],
    } }) })));
    render(<PaceView month="2026-11" />);
    const row1 = (await screen.findByText('One')).closest('tr') as HTMLElement;
    expect(row1.textContent).toContain('99%');
    expect(row1.textContent).not.toContain('100%');
    const row2 = (await screen.findByText('Two')).closest('tr') as HTMLElement;
    expect(row2.textContent).toContain('66,783');
    expect(row2.textContent).not.toMatch(/%/);
  });
  it('round-6 #3: the KPI unit is passed through — a volume KPI shows 1 dp (target ↑ 150.3, achievement ↓ 12.5)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {
      month: '2026-11',
      outlets: [{ outletCode: 'O1', outletName: 'One', outletType: 'SSS', month: '2026-11', kpis: [{ code: 'VOL', target: 150.25, achieved: 12.57, pace: 0.08 }] }],
    } }) })));
    render(<PaceView month="2026-11" unitByCode={{ VOL: 'Litre' }} />);
    const row = (await screen.findByText('One')).closest('tr') as HTMLElement;
    expect(row.textContent).toContain('150.3');
    expect(row.textContent).toContain('12.5');
  });
});

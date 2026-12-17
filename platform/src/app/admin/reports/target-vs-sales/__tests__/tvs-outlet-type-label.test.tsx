/**
 * Target vs Sales report page — the Outlet type filter + the "For:" line show the tenant's outlet-type display name
 * (owner 2026-12-16, Bajaj SSS→"RLP"); option VALUES stay the codes. No overrides (Deoleo) → the codes, unchanged.
 * (The preview rows / Excel "Outlet Type" column are labelled server-side in runTargetVsSales — api spec.)
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);

import TargetVsSalesPage from '../page';
import { TVS_FILTERS_URL } from '@/lib/target-vs-sales';
import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';

beforeEach(() => {
  resetOutletTypeOverrides();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).startsWith(TVS_FILTERS_URL)) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { programs: [], outletTypes: ['SSS', 'WHOLESALER'], managers: [], buckets: [] } }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function pick(code: string) {
  const sel = await screen.findByTestId('tvs-filter-outlet-type');
  await waitFor(() => expect(within(sel).getAllByRole('option').length).toBeGreaterThan(1));
  fireEvent.change(sel, { target: { value: code } });
  return sel;
}
const opts = (sel: HTMLElement) =>
  within(sel).getAllByRole('option').map((o) => [(o as HTMLOptionElement).value, o.textContent]);

describe('Target vs Sales — outlet-type labels', () => {
  it('TVS-OTL1 (Bajaj): options RLP / BSC; "For:" says Outlet type: RLP', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    render(<TargetVsSalesPage />);
    const sel = await pick('SSS');
    expect(opts(sel)).toEqual([['', 'All outlet types'], ['SSS', 'RLP'], ['WHOLESALER', 'BSC']]);
    expect(screen.getByTestId('tvs-download-for')).toHaveTextContent('Outlet type: RLP');
  });

  it('TVS-OTL2 (no overrides): the codes, unchanged', async () => {
    render(<TargetVsSalesPage />);
    const sel = await pick('SSS');
    expect(opts(sel)).toEqual([['', 'All outlet types'], ['SSS', 'SSS'], ['WHOLESALER', 'WHOLESALER']]);
    expect(screen.getByTestId('tvs-download-for')).toHaveTextContent('Outlet type: SSS');
  });
});

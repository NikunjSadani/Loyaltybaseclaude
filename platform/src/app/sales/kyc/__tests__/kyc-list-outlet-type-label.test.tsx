/**
 * Sales KYC list — the "Outlet Types" filter shows the tenant's outlet-type display name (owner 2026-12-16, Bajaj
 * SSS→"RLP", WHOLESALER→"BSC"); the option VALUE stays the code (filtering unchanged). No overrides (Deoleo) → codes.
 *
 * Same fetch harness as kyc-list-filters-and-code.test.tsx.
 */
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import KYCListPage from '../page';
import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';

function submission(id: string, name: string, outletCode: string, typeCode: string, day: number) {
  const ts = `2026-06-${String(day).padStart(2, '0')}T00:00:00Z`;
  return {
    id, status: 'APPROVED', createdAt: ts, updatedAt: ts, userId: 'u1',
    user: { id: 'u1', name: 'Rep One', phone: '9000000001' },
    partner: {
      id: `p-${id}`, businessName: name, ownerName: `${name} Owner`, phone: `98765000${day}0`,
      outlets: [{ name, outletCode, phone: `98765000${day}0`, outletType: { code: typeCode } }],
    },
  };
}

const KYC_SUBMISSIONS = {
  success: true,
  data: {
    submissions: [
      submission('k1', 'Sharma Kirana', 'OUT-A1', 'SSS', 1),
      submission('k2', 'Verma Traders', 'OUT-B2', 'WHOLESALER', 2),
    ],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetOutletTypeOverrides();
  localStorage.setItem('loyaltybase_sales_role', 'SO');
  fetchMock.mockImplementation((url: string) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
    }
    if (u.includes('/api/sales/team')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { members: [] } }) });
    }
    if (u.includes('/api/kyc')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(KYC_SUBMISSIONS) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
  });
});

const typeOptions = () =>
  within(screen.getByTestId('kyc-type-filter')).getAllByRole('option')
    .map((o) => [(o as HTMLOptionElement).value, o.textContent]);

describe('Sales KYC list — outlet-type filter labels', () => {
  it('KOTL1 (Bajaj): options read RLP / BSC; picking BSC still filters by the WHOLESALER code', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    render(<KYCListPage />);
    await screen.findByText('Verma Traders');
    expect(typeOptions()).toEqual([['', 'Outlet Types'], ['SSS', 'RLP'], ['WHOLESALER', 'BSC']]);
    fireEvent.change(screen.getByTestId('kyc-type-filter'), { target: { value: 'WHOLESALER' } });
    expect(await screen.findByText('Verma Traders')).toBeInTheDocument();
    expect(screen.queryByText('Sharma Kirana')).toBeNull();
  });

  it('KOTL2 (no overrides / Deoleo): options are the codes, unchanged', async () => {
    render(<KYCListPage />);
    await screen.findByText('Verma Traders');
    expect(typeOptions()).toEqual([['', 'Outlet Types'], ['SSS', 'SSS'], ['WHOLESALER', 'WHOLESALER']]);
  });
});

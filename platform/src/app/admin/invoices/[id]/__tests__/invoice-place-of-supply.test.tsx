/// <reference types="vitest/globals" />
/**
 * APOS — D3 place of supply on the admin invoice detail page (SERVICE and TDS invoices render here): shown only when
 * the snapshot has `placeOfSupply`; the outlet state is unchanged.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({ role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Admin', userId: 'u1', canManageSchemes: true }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('react');
  return {
    ...actual,
    use: vi.fn((val: unknown) => (val && typeof val === 'object' && 'then' in val ? { id: 'inv001' } : actual.use(val as React.Context<unknown>))),
  };
});

import AdminInvoiceDetailPage from '../page';

const INVOICE = {
  id: 'inv001', invoiceNumber: 'TGSL-TDS-1', invoiceNumberEdited: false, partnerId: 'p1', outletCode: 'BJ1',
  period: '2026-10', invoiceDate: '2026-10-31T00:00:00.000Z', status: 'GENERATED', invoiceKind: 'TDS',
  subtotalPaise: 100000, gstPaise: 18000, gstType: 'CGST_SGST', totalPaise: 118000, createdAt: '2026-10-31T00:00:00.000Z',
  snapshot: {
    outletCode: 'BJ1', outletName: 'Child Shop', firmName: 'Child Firm', partnerName: 'Owner',
    retailerState: 'Maharashtra', retailerGstin: '19ABCPS1234D1Z5', panNumber: 'ABCPS1234D', sacCode: '998361',
    description: 'TDS — October 2026',
    recipient: { legalName: 'Tech Gifsy Solutions Limited', gstin: '19AABCT1234F1ZA', pan: 'AABCT1234F', state: 'West Bengal', address: 'Kolkata', sacCode: '998361' },
  },
};

function stub(snapshotExtra: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ success: true, data: { ...INVOICE, snapshot: { ...INVOICE.snapshot, ...snapshotExtra } } }),
  }));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('APOS — admin invoice place of supply', () => {
  it('APOS1: GROUP-GSTIN invoice → "Place of supply: West Bengal (19)"; outlet state unchanged', async () => {
    stub({ placeOfSupply: 'West Bengal', placeOfSupplyStateCode: '19' });
    render(<AdminInvoiceDetailPage params={Promise.resolve({ id: 'inv001' })} />);
    expect(await screen.findByTestId('invoice-place-of-supply')).toHaveTextContent('Place of supply: West Bengal (19)');
    expect(screen.getByText('Maharashtra')).toBeInTheDocument();
  });

  it('APOS2: absent → no line', async () => {
    stub({});
    render(<AdminInvoiceDetailPage params={Promise.resolve({ id: 'inv001' })} />);
    expect(await screen.findByText('Maharashtra')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-place-of-supply')).toBeNull();
  });
});

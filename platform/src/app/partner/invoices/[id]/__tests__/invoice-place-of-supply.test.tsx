/// <reference types="vitest/globals" />
/**
 * PPOS — D3 place of supply on the partner invoice detail page + its PDF download: shown / passed only when the
 * snapshot has `placeOfSupply`; the outlet state is unchanged.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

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
const pdf = vi.fn().mockResolvedValue(undefined);
vi.mock('@/components/invoice/VisibilityInvoicePDF', () => ({ generateVisibilityInvoicePDF: (...a: unknown[]) => pdf(...a) }));

import PartnerInvoiceDetailPage from '../page';

const INVOICE = {
  id: 'inv001', invoiceNumber: 'TGSL-VIS-BJ1-202610-001', invoiceNumberEdited: false, partnerId: 'p1', outletCode: 'BJ1',
  period: '2026-10', invoiceDate: '2026-10-31T00:00:00.000Z', status: 'GENERATED', subtotalPaise: 100000, gstPaise: 18000,
  gstType: 'CGST_SGST', totalPaise: 118000, createdAt: '2026-10-31T00:00:00.000Z',
  snapshot: {
    outletCode: 'BJ1', outletName: 'Child Shop', firmName: 'Child Firm', partnerName: 'Owner', mobile: '9876543210',
    retailerState: 'Maharashtra', retailerGstin: '19ABCPS1234D1Z5', panNumber: 'ABCPS1234D', entityType: 'INDIVIDUAL',
    gstRegistrationType: 'REGULAR', bankName: 'SBI', accountNumber: '1', ifscCode: 'SBIN0001234', sacCode: '998361',
    description: 'Visibility services — October 2026',
    recipient: { legalName: 'Tech Gifsy Solutions Limited', gstin: '19AABCT1234F1ZA', pan: 'AABCT1234F', state: 'West Bengal', address: 'Kolkata', sacCode: '998361' },
  },
};

function stub(snapshotExtra: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ success: true, data: { ...INVOICE, snapshot: { ...INVOICE.snapshot, ...snapshotExtra } } }),
  }));
}

afterEach(() => { vi.unstubAllGlobals(); pdf.mockClear(); });

describe('PPOS — partner invoice place of supply', () => {
  it('PPOS1: GROUP-GSTIN invoice → line shown + passed to the PDF; outlet state unchanged', async () => {
    stub({ placeOfSupply: 'West Bengal', placeOfSupplyStateCode: '19' });
    render(<PartnerInvoiceDetailPage params={Promise.resolve({ id: 'inv001' })} />);
    expect(await screen.findByTestId('invoice-place-of-supply')).toHaveTextContent('Place of supply: West Bengal (19)');
    expect(screen.getByText('Maharashtra')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    await waitFor(() => expect(pdf).toHaveBeenCalledTimes(1));
    expect(pdf.mock.calls[0][0]).toMatchObject({ placeOfSupply: 'West Bengal', placeOfSupplyStateCode: '19', retailerState: 'Maharashtra' });
  });

  it('PPOS2: no place of supply in the snapshot → no line; PDF gets null', async () => {
    stub({});
    render(<PartnerInvoiceDetailPage params={Promise.resolve({ id: 'inv001' })} />);
    await screen.findAllByText('TGSL-VIS-BJ1-202610-001');
    expect(screen.queryByTestId('invoice-place-of-supply')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /download pdf/i }));
    await waitFor(() => expect(pdf).toHaveBeenCalledTimes(1));
    expect(pdf.mock.calls[0][0]).toMatchObject({ placeOfSupply: null, placeOfSupplyStateCode: null });
  });
});

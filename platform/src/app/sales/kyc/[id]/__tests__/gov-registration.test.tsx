/// <reference types="vitest/globals" />
/**
 * GRS — Government Registration Document on the sales KYC detail (KYC-GOV-REGISTRATION-DESIGN.md §8.2).
 *  GRS1: flag-ON submission → "Government Registration Document" row (label · number) + the GOVREG doc labelled
 *        "FSSAI License"; a gstCertificate re-KYC flag badges that FSSAI doc row ("Needs re-capture").
 *  GRS2: key absent (flag OFF) → no registration row; the GST doc row reads exactly as before.
 */
import React, { Suspense, act } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import SalesKYCDetailPage from '../page';

const BASE = {
  id: 'kyc-1',
  status: 'APPROVED',
  submittedAt: '2026-06-01T00:00:00.000Z',
  rejectionReason: null,
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: {
    id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', panNumber: 'ABCDE1234F',
    outlets: [{ id: 'o1', name: 'Verma Traders', outletCode: 'OUT-2026-001', phone: '7766554433' }],
  },
  statusHistory: [],
};

async function renderWith(submission: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ success: true, data: { submission } }),
  }));
  const params = Promise.resolve({ id: 'kyc-1' });
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading…</div>}>
        <SalesKYCDetailPage params={params} />
      </Suspense>,
    );
    await params;
  });
  fireEvent.click(await screen.findByText(/store information/i));
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { localStorage.clear(); localStorage.setItem('loyaltybase_sales_role', 'XSR'); });

describe('GRS — sales KYC detail Government Registration Document', () => {
  it('GRS1: flag ON → registration row + FSSAI doc label + re-KYC badge on the flagged FSSAI doc', async () => {
    await renderWith({
      ...BASE,
      reKycFlags: { gstCertificate: true, remarks: 'FSSAI licence expired' },
      govRegistration: {
        type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '****1234', name: null, isGst: false,
        inherited: false, invoiceGstinSource: 'NONE',
      },
      documents: [
        { id: 'dF', documentType: 'GOVREG_FSSAI_LICENSE', status: 'SUBMITTED', viewUrl: 'data:application/pdf;base64,JVBERi0=',
          metadata: { govRegistrationNumber: '****1234' } },
      ],
    });
    const row = await screen.findByTestId('kyc-store-govreg');
    expect(row).toHaveTextContent('Government Registration Document');
    expect(row).toHaveTextContent('FSSAI License · ****1234');
    // Re-KYC banner names the flagged field with the Government Registration Document label.
    expect(screen.getByTestId('rekyc-banner')).toHaveTextContent('Government Registration Document');
    expect(screen.getByTestId('rekyc-banner')).not.toHaveTextContent('GST Certificate');
    const flagged = await screen.findByTestId('rekyc-flagged-doc-row');
    expect(flagged).toHaveTextContent('FSSAI License');
    expect(flagged).toHaveTextContent(/needs re-capture/i);
    expect(screen.queryByText(/Govreg/i)).toBeNull();
  });

  it('GRS2: key absent (flag OFF) → no registration row; GST Certificate doc label unchanged', async () => {
    await renderWith({
      ...BASE,
      documents: [
        { id: 'dG', documentType: 'GST_CERTIFICATE', status: 'SUBMITTED', viewUrl: 'data:application/pdf;base64,JVBERi0=' },
      ],
    });
    expect(await screen.findByText('GST Certificate')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-store-govreg')).toBeNull();
    expect(screen.queryByText('Government Registration Document')).toBeNull();
  });
});

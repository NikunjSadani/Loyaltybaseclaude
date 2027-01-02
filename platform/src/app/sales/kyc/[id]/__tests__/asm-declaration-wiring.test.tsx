/// <reference types="vitest/globals" />
/**
 * Bajaj Sub-D ASM declaration on the sales KYC detail (SUBSTOCKIST-KYC.md §5.7):
 * AW1 the live approver at the declaration step → the declaration panel REPLACES the plain Approve card
 * AW2 a signed declaration → the record with the PDF link, for anyone who can open the KYC
 * AW3 a KYC without the key (every other tenant / policy) → neither
 */
import React, { Suspense, act } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/components/kyc/approver-declaration-panel', () => ({
  ApproverDeclarationPanel: () => <div data-testid="approver-declaration-panel-stub" />,
}));

import SalesKYCDetailPage from '../page';

const base = {
  id: 'kyc-1',
  submittedAt: '2026-12-01T00:00:00.000Z',
  rejectionReason: null,
  reKycFlags: null,
  kycPolicy: 'SUBSTOCKIST',
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: { id: 'p1', businessName: 'Verma Traders', ownerName: 'Suresh', outlets: [{ id: 'o1', name: 'Verma Traders', outletCode: 'OUT-1', phone: '7766554433' }] },
  documents: [],
  statusHistory: [],
};
const declBlock = (over: Record<string, unknown> = {}) => ({
  required: true, signed: false, requiredAtThisStep: false, passedWithoutDeclaration: false, signedAt: null,
  approverName: null, approverDesignation: null, approverEmployeeCode: null, place: null, placeSource: null,
  otpVerifiedAt: null, textHash: null, document: null, pdfDocumentId: null, ...over,
});

async function renderDetail(submission: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: { submission } }) }));
  const params = Promise.resolve({ id: 'kyc-1' });
  await act(async () => {
    render(<Suspense fallback={<div>Loading…</div>}><SalesKYCDetailPage params={params} /></Suspense>);
    await params;
  });
  await screen.findByText('Verma Traders');
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { localStorage.clear(); localStorage.setItem('loyaltybase_sales_role', 'ASM'); });

describe('sales KYC detail — Sub-D ASM declaration wiring', () => {
  it('AW1: live approver at the declaration step → the panel, not the plain Approve card', async () => {
    await renderDetail({ ...base, status: 'PENDING_ASM_APPROVAL', canAct: true, approverDeclaration: declBlock({ requiredAtThisStep: true }) });
    expect(await screen.findByTestId('approver-declaration-panel-stub')).toBeInTheDocument();
    expect(screen.queryByText(/requires your review/i)).not.toBeInTheDocument();
  });

  it('AW2: signed → the record; "View signed PDF" opens the snapshot’s PDF (by pdfDocumentId) as a blob: URL', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const createUrl = vi.fn((_b: Blob) => 'blob:asm-pdf');
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = createUrl as unknown as typeof URL.createObjectURL;
    await renderDetail({
      ...base, status: 'PENDING_GIFSY', canAct: false,
      documents: [
        // An older ASM_DECLARATION row must NOT be picked — the snapshot names d2.
        { id: 'd1', documentType: 'ASM_DECLARATION', status: 'PENDING', viewUrl: 'data:application/pdf;base64,T0xE' },
        { id: 'd2', documentType: 'ASM_DECLARATION', status: 'PENDING', viewUrl: 'data:application/pdf;base64,JVBERi0=' },
      ],
      approverDeclaration: declBlock({
        signed: true, signedAt: '2027-01-02T05:35:00.000Z', approverName: 'Ravi Kumar', approverDesignation: 'Area Sales Manager',
        place: 'Pune', placeSource: 'GPS', pdfDocumentId: 'd2',
      }),
    });
    expect(await screen.findByTestId('approver-declaration-record')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('approver-decl-pdf-view'));
    expect(open).toHaveBeenCalledWith('blob:asm-pdf', '_blank', 'noopener,noreferrer');
    const blob = (createUrl.mock.calls[0] as unknown as [Blob])[0];
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBe(5); // "%PDF-" — d2's bytes, not d1's ("OLD")
    expect(screen.queryByTestId('approver-declaration-panel-stub')).toBeNull();
    open.mockRestore();
    URL.createObjectURL = origCreate;
  });

  it('AW3: no approverDeclaration key (other tenants / STANDARD) → neither panel nor record; plain card for the approver', async () => {
    await renderDetail({ ...base, kycPolicy: 'STANDARD', status: 'PENDING_ASM_APPROVAL', canAct: true });
    expect(await screen.findByText(/requires your review/i)).toBeInTheDocument();
    expect(screen.queryByTestId('approver-declaration-record')).toBeNull();
    expect(screen.queryByTestId('approver-declaration-panel-stub')).toBeNull();
  });
});

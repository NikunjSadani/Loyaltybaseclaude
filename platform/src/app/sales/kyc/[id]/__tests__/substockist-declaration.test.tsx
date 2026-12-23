/// <reference types="vitest/globals" />
/**
 * SSD — sales KYC detail, Sub-Stockist KYC (SUBSTOCKIST-KYC.md §5.1, §5.6).
 *
 * SSD1 live approver at the declaration step → the declaration panel (not the plain Approve card)
 * SSD2 STANDARD / SS at the SO step (requiredAtThisStep false) → the plain Approve card exactly as before
 * SSD3 waiting for an ASM → the server's "Waiting for an ASM …" line in the loud no-approver notice
 * SSD4 signed → the signed status only; an ASM_DECLARATION document never shows on this page (no PDF link)
 */
import React, { Suspense, act } from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import SalesKYCDetailPage from '../page';
import { SS_WAITING_FOR_ASM_TEXT } from '@/lib/kyc-live-approver';

const base = {
  id: 'kyc-1',
  submittedAt: '2026-12-01T00:00:00.000Z',
  rejectionReason: null,
  reKycFlags: null,
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: { id: 'p1', businessName: 'Ganesh Sub Stockist', ownerName: 'Suresh', outlets: [{ id: 'o1', name: 'Ganesh Sub Stockist', outletCode: 'SS-1', phone: '7766554433' }] },
  documents: [],
  statusHistory: [],
};
const ssPublic = (o: Record<string, unknown> = {}) => ({
  required: true, signed: false, requiredAtThisStep: false, signedAt: null, approverName: null, approverLevelName: null, ...o,
});

const DECL = {
  kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', requiredAtThisStep: true, configured: true, message: null,
  text: 'I, Ravi Kumar, declare.', textHash: 'h1',
  approver: { name: 'Ravi Kumar', levelName: 'Area Sales Manager', employeeCode: 'E1', phoneMasked: '******3210', hasPhone: true },
};

async function renderDetail(submission: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    if (u === '/api/kyc/kyc-1/approver-declaration') return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: DECL }) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { submission } }) });
  }));
  const params = Promise.resolve({ id: 'kyc-1' });
  await act(async () => {
    render(<Suspense fallback={<div>Loading…</div>}><SalesKYCDetailPage params={params} /></Suspense>);
    await params;
  });
  await screen.findAllByText('Ganesh Sub Stockist');
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { localStorage.clear(); localStorage.setItem('loyaltybase_sales_role', 'ASM'); });

describe('SSD — Sub-Stockist declaration on the sales KYC detail', () => {
  it('SSD1: the live approver at the declaration step gets the declaration panel, not the plain card', async () => {
    await renderDetail({ ...base, status: 'PENDING_ASM_APPROVAL', canAct: true, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: ssPublic({ requiredAtThisStep: true }) });
    expect(await screen.findByTestId('approver-declaration-panel')).toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-text')).toHaveTextContent('I, Ravi Kumar, declare.');
    expect(screen.queryByText(/requires your review before it proceeds/i)).not.toBeInTheDocument();
  });

  it('SSD2: SS at the SO step / STANDARD → the plain Approve card exactly as before', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'SO');
    await renderDetail({ ...base, status: 'PENDING_SO_APPROVAL', canAct: true, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: ssPublic() });
    expect(await screen.findByText(/requires your review before it proceeds/i)).toBeInTheDocument();
    expect(screen.queryByTestId('approver-declaration-panel')).not.toBeInTheDocument();
  });

  it('SSD2b: STANDARD (approverDeclaration null) → plain card, no declaration UI at all', async () => {
    await renderDetail({ ...base, status: 'PENDING_ASM_APPROVAL', canAct: true, approverDeclaration: null });
    expect(await screen.findByText(/requires your review before it proceeds/i)).toBeInTheDocument();
    expect(screen.queryByTestId('approver-declaration-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sales-approver-decl-signed')).not.toBeInTheDocument();
  });

  it('SSD3: waiting for an ASM → the server line in the loud no-approver notice', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'SO');
    await renderDetail({ ...base, status: 'PENDING_ASM_APPROVAL', canAct: false, noActiveApprover: true, awaitingApprover: null,
      awaitingMessage: SS_WAITING_FOR_ASM_TEXT, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: ssPublic() });
    const notice = await screen.findByTestId('kyc-no-active-approver');
    expect(notice).toHaveTextContent('Waiting for an ASM — no active ASM or above for this outlet.');
    expect(screen.queryByTestId('approver-declaration-panel')).not.toBeInTheDocument();
  });

  it('SSD4: signed → status only; an ASM_DECLARATION document is never listed here', async () => {
    localStorage.setItem('loyaltybase_sales_role', 'SO');
    await renderDetail({ ...base, status: 'PENDING_GIFSY', canAct: false, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION',
      approverDeclaration: ssPublic({ signed: true, signedAt: '2026-12-23T08:35:00.000Z', approverName: 'Ravi Kumar', approverLevelName: 'Area Sales Manager' }),
      documents: [
        { id: 'd1', documentType: 'PAN_CARD', status: 'PENDING', viewUrl: 'https://signed/pan' },
        { id: 'd2', documentType: 'ASM_DECLARATION', status: 'PENDING', viewUrl: 'https://signed/decl.pdf' },
      ] });
    expect(await screen.findByTestId('sales-approver-decl-signed')).toHaveTextContent('Approver declaration signed by Ravi Kumar (Area Sales Manager)');
    expect(document.body.innerHTML).not.toContain('decl.pdf');
    expect(screen.queryByText(/ASM Declaration/i)).not.toBeInTheDocument();
  });
});

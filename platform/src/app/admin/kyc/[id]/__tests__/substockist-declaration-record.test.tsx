/// <reference types="vitest/globals" />
/**
 * SSR — Gifsy review / CLIENT_ADMIN KYC detail: the signed Sub-Stockist declaration (SUBSTOCKIST-KYC.md §5.6–§5.7).
 *
 * SSR1 signed + restricted keys + ASM_DECLARATION doc → signer, role, time, "OTP verified", View + Download PDF
 * SSR2 signed but the PDF has no usable URL → no link (no broken link), a clear note
 * SSR3 STANDARD (approverDeclaration null) → no card
 * SSR4 waiting for an ASM → the server's "Waiting for an ASM …" line (STANDARD keeps the one existing text)
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('react');
  return {
    ...actual,
    use: vi.fn((val: unknown) => (val && typeof val === 'object' && 'then' in val ? { id: 'KYC001' } : actual.use(val as React.Context<unknown>))),
  };
});

import KYCDetailPage from '../page';
import { NO_ACTIVE_APPROVER_TEXT, SS_WAITING_FOR_ASM_TEXT } from '@/lib/kyc-live-approver';

const SUB = {
  id: 'KYC001', status: 'PENDING_GIFSY', submittedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z',
  rejectionReason: null, reviewerNotes: null,
  user: { id: 'u1', name: 'Rep Anil', phone: '9820184321', role: 'SALES_ISR' },
  partner: { id: 'p1', businessName: 'Ganesh Sub Stockist', panNumber: 'ABCDE1234F', outlets: [{ outletCode: 'SS-1' }] },
  documents: [] as Record<string, unknown>[],
  statusHistory: [],
};
const SIGNED = {
  required: true, signed: true, requiredAtThisStep: false, signedAt: '2026-12-23T08:35:00.000Z',
  approverName: 'Ravi Kumar', approverLevelName: 'Area Sales Manager', text: 'I, Ravi Kumar, declare.',
  otpVerifiedAt: '2026-12-23T08:34:30.000Z', signatureViewUrl: 'https://signed/sig.png', pdfDocumentId: 'd9',
};

function stub(submission: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: { submission } }) }));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('SSR — signed declaration on the admin KYC detail', () => {
  it('SSR1: signer, role, time, OTP verified, View + Download the PDF', async () => {
    stub({ ...SUB, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: SIGNED,
      documents: [{ id: 'd9', documentType: 'ASM_DECLARATION', viewUrl: 'https://signed/decl.pdf', status: 'PENDING' }] });
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    const card = await screen.findByTestId('approver-declaration-record');
    expect(screen.getByTestId('approver-decl-signer')).toHaveTextContent('Ravi Kumar');
    expect(card).toHaveTextContent('Area Sales Manager');
    expect(screen.getByTestId('approver-decl-otp-verified')).toHaveTextContent('OTP verified');
    expect(screen.getByTestId('approver-decl-pdf-view')).toHaveAttribute('href', 'https://signed/decl.pdf');
    expect(screen.getByTestId('approver-decl-pdf-download')).toHaveAttribute('download', 'asm-declaration.pdf');
    expect(screen.getByTestId('approver-decl-admin-text')).toHaveTextContent('I, Ravi Kumar, declare.');
  });

  it('SSR2: no usable PDF URL → no link, a clear note', async () => {
    stub({ ...SUB, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: SIGNED,
      documents: [{ id: 'd9', documentType: 'ASM_DECLARATION', viewUrl: null, status: 'PENDING' }] });
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    await screen.findByTestId('approver-declaration-record');
    expect(screen.queryByTestId('approver-decl-pdf-view')).not.toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-pdf-missing')).toBeInTheDocument();
  });

  it('SSR3: STANDARD → no declaration card', async () => {
    stub({ ...SUB, approverDeclaration: null });
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    await screen.findAllByText('Ganesh Sub Stockist');
    expect(screen.queryByTestId('approver-declaration-record')).not.toBeInTheDocument();
  });

  it('SSR4: waiting for an ASM → the server line; STANDARD keeps the one existing text', async () => {
    stub({ ...SUB, status: 'PENDING_ASM_APPROVAL', noActiveApprover: true, awaitingMessage: SS_WAITING_FOR_ASM_TEXT,
      kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', approverDeclaration: { ...SIGNED, signed: false, signedAt: null } });
    const { unmount } = render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    expect(await screen.findByTestId('admin-kyc-no-active-approver')).toHaveTextContent(SS_WAITING_FOR_ASM_TEXT);
    unmount();
    stub({ ...SUB, status: 'PENDING_ASM_APPROVAL', noActiveApprover: true, awaitingMessage: 'something else', approverDeclaration: null });
    render(<KYCDetailPage params={Promise.resolve({ id: 'KYC001' })} />);
    expect(await screen.findByTestId('admin-kyc-no-active-approver')).toHaveTextContent(NO_ACTIVE_APPROVER_TEXT);
  });
});

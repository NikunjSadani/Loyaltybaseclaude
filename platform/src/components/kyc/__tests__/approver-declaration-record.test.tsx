/**
 * ADR — Bajaj Sub-D ASM declaration record (SUBSTOCKIST-KYC.md §5.7) on the admin + sales KYC detail pages.
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { ApproverDeclarationRecord } from '../approver-declaration-record';
import { parseApproverDeclarationRecord } from '@/lib/asm-declaration';

const SIGNED = parseApproverDeclarationRecord({
  required: true, signed: true, requiredAtThisStep: false, passedWithoutDeclaration: false,
  signedAt: '2027-01-02T05:35:00.000Z', approverName: 'Ravi Kumar', approverDesignation: 'Area Sales Manager',
  approverEmployeeCode: 'EMP0042', place: 'Pune', placeSource: 'GPS', otpVerifiedAt: '2027-01-02T05:35:00.000Z',
  textHash: 'a'.repeat(64), pdfDocumentId: 'doc-1',
  document: {
    title: 'DECLARATION BY AREA SALES MANAGER (ASM)', subtitle: '(Confirmation of Genuineness of Sub-D and KYC)',
    addressee: ['To,'], subject: [{ t: 'Subject: ' }, { t: 'SD-1', v: true }], intro: [{ t: 'I, ' }], points: [[{ t: 'One.' }]],
    approvedBy: { designation: 'Area Sales Manager', name: 'Ravi Kumar', date: '02-01-2027', place: 'Pune' },
  },
})!;

describe('ADR — ASM declaration record', () => {
  it('ADR1: signed → signer, designation + code, place (GPS), OTP, fingerprint, View/Download PDF', () => {
    render(<ApproverDeclarationRecord decl={SIGNED} pdfUrl="data:application/pdf;base64,JVBERi0=" />);
    expect(screen.getByTestId('approver-decl-signer')).toHaveTextContent('Ravi Kumar');
    expect(screen.getByTestId('approver-decl-place-value')).toHaveTextContent('Pune (from GPS)');
    expect(screen.getByTestId('approver-decl-otp-verified')).toHaveTextContent('Verified');
    expect(screen.getByTestId('approver-decl-hash')).toHaveTextContent('a'.repeat(64));
    expect(screen.getByTestId('approver-decl-pdf-view')).toHaveAttribute('href', 'data:application/pdf;base64,JVBERi0=');
    expect(screen.getByTestId('approver-decl-pdf-download')).toHaveAttribute('download', 'asm-declaration.pdf');
  });

  it('ADR2: signed but no usable PDF URL → no broken link, a loud line instead', () => {
    render(<ApproverDeclarationRecord decl={SIGNED} pdfUrl="pending://x" />);
    expect(screen.queryByTestId('approver-decl-pdf-view')).toBeNull();
    expect(screen.getByTestId('approver-decl-pdf-missing')).toBeInTheDocument();
  });

  it('ADR3: reached Gifsy without one (before go-live) → "Not on file", said loudly', () => {
    const d = { ...SIGNED, signed: false, passedWithoutDeclaration: true, signedAt: null, document: null };
    render(<ApproverDeclarationRecord decl={d} pdfUrl={null} />);
    expect(screen.getByText('Not on file')).toBeInTheDocument();
    expect(screen.getByTestId('approver-decl-not-on-file')).toHaveTextContent('without an ASM declaration');
  });

  it('ADR4: parse → null for a non-Sub-D KYC (absent key)', () => {
    expect(parseApproverDeclarationRecord(undefined)).toBeNull();
    expect(parseApproverDeclarationRecord(null)).toBeNull();
  });
});

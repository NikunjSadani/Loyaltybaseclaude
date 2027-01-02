/**
 * ADR — Bajaj Sub-D ASM declaration record (SUBSTOCKIST-KYC.md §5.7) on the admin + sales KYC detail pages.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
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
  it('ADR1: signed → signer, designation + code, place (GPS), OTP, fingerprint; View opens a blob: URL (never data:)', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const origCreate = URL.createObjectURL;
    const createUrl = vi.fn((_b: Blob) => 'blob:asm-pdf');
    URL.createObjectURL = createUrl as unknown as typeof URL.createObjectURL;
    try {
      render(<ApproverDeclarationRecord decl={SIGNED} pdfUrl="data:application/pdf;base64,JVBERi0=" />);
      expect(screen.getByTestId('approver-decl-signer')).toHaveTextContent('Ravi Kumar');
      expect(screen.getByTestId('approver-decl-place-value')).toHaveTextContent('Pune (from GPS)');
      expect(screen.getByTestId('approver-decl-otp-verified')).toHaveTextContent('Verified');
      expect(screen.getByTestId('approver-decl-hash')).toHaveTextContent('a'.repeat(64));
      expect(screen.getByTestId('approver-decl-pdf-view')).not.toHaveAttribute('href');
      fireEvent.click(screen.getByTestId('approver-decl-pdf-view'));
      expect(open).toHaveBeenCalledWith('blob:asm-pdf', '_blank', 'noopener,noreferrer');
      expect(open.mock.calls.some((c) => String(c[0]).startsWith('data:'))).toBe(false);
      expect((createUrl.mock.calls[0] as unknown as [Blob])[0].type).toBe('application/pdf');
    } finally {
      open.mockRestore();
      URL.createObjectURL = origCreate;
    }
  });

  it('ADR1b: Download saves the blob under asm-declaration.pdf', () => {
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:asm-pdf') as unknown as typeof URL.createObjectURL;
    const clicks: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.download });
    });
    try {
      render(<ApproverDeclarationRecord decl={SIGNED} pdfUrl="data:application/pdf;base64,JVBERi0=" />);
      fireEvent.click(screen.getByTestId('approver-decl-pdf-download'));
      expect(clicks).toEqual([{ href: 'blob:asm-pdf', download: 'asm-declaration.pdf' }]);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
    }
  });

  it('ADR1c: a typed correction of the GPS city says so', () => {
    render(<ApproverDeclarationRecord decl={{ ...SIGNED, placeSource: 'TYPED', placeGpsFix: true, placeGpsCity: 'Pune', place: 'Pimpri' }} pdfUrl={null} />);
    expect(screen.getByTestId('approver-decl-place-value')).toHaveTextContent('Pimpri (typed — GPS suggested Pune)');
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

/**
 * SSK — Sales New-KYC: Sub-Stockist KYC policy (platform/docs/plans/SUBSTOCKIST-KYC.md §3–§4).
 *
 * The policy rides on the /sales/outlets row the wizard ALREADY loads (`kycPolicy: 'SUBSTOCKIST'` only on such a row).
 * Absent → STANDARD, with no extra request. SUBSTOCKIST →
 *   SSK1  the SO-Declaration chooser is never offered (an SO with the Bajaj flag goes straight to Details)
 *   SSK2  STANDARD control: the same SO still gets the chooser
 *   SSK3  no GSTIN → "PAN Card" REQUIRED, no GST certificate slot; typing a GSTIN → GST certificate required + PAN card
 *         optional; clearing it → back (live)
 *   SSK4  PAN required + inline format error; GSTIN not compulsory
 *   SSK5  kycCanSubmit:false → the start button is replaced by the server's reason
 *   SSK6  STANDARD outlet: no PAN card slot, GST certificate shown, GSTIN compulsory as before
 *   SSK7  NO separate policy request is ever made (STANDARD and Sub-Stockist alike)
 *   SSK8  field-flagged re-KYC with the GSTIN flagged → the PAN card upload is offered
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...p}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));
const storedRole = { role: 'SALES_SO' as string };
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: storedRole.role }),
}));

import NewKYCPage from '../page';

type Json = Record<string, unknown>;
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

const BASE: Json = { id: 'OUT1', outletCode: 'SS-1', name: 'Ganesh Sub Stockist', mobile: '', type: 'SUB_STOCKIST', kycStatus: 'NOT_STARTED', kycId: '' };
const SS_ROW: Json = { ...BASE, kycPolicy: 'SUBSTOCKIST', kycCanSubmit: true, kycCannotSubmitReason: null };
const STD_ROW: Json = { ...BASE, type: 'SSS' }; // no kycPolicy key — exactly what a STANDARD row looks like

function installFetch(row: Json, features: Json = { soDeclarationKyc: true }) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [row] } });
    if (u.includes('/api/sales/me')) return ok({ success: true, data: { features } });
    return ok({ success: true, data: {} });
  }));
  return calls;
}

async function gotoDetails() {
  fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
  fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}

const gstCertLabel = () => screen.queryByText('GST Certificate', { selector: 'label' });
const gateItems = () => {
  const g = screen.queryByTestId('step-gate');
  return g ? within(g).queryAllByRole('listitem').map((li) => li.textContent?.trim()) : [];
};

beforeEach(() => {
  storedRole.role = 'SALES_SO';
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new');
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('SSK — Sub-Stockist KYC wizard rules', () => {
  it('SSK1: an SO with the SO-Declaration flag goes straight to Details — no chooser — for a Sub-Stockist outlet', async () => {
    installFetch(SS_ROW);
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(screen.queryByTestId('flow-choice-so-declaration')).not.toBeInTheDocument();
  });

  it('SSK2: STANDARD control — the same SO still gets the SO-Declaration chooser', async () => {
    installFetch(STD_ROW);
    render(<NewKYCPage />);
    await gotoDetails();
    expect(await screen.findByTestId('flow-choice-so-declaration')).toBeInTheDocument();
  });

  it('SSK3: document requirements follow the GSTIN live (PAN card ↔ GST certificate)', async () => {
    installFetch(SS_ROW);
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');

    const slot = await screen.findByTestId('ss-pan-card-slot');
    expect(slot).toHaveAttribute('data-required', 'true');
    expect(within(slot).getByText(/^PAN Card$/)).toBeInTheDocument();
    expect(gstCertLabel()).not.toBeInTheDocument();
    expect(gateItems()).toContain('PAN card');
    expect(gateItems()).not.toContain('GST Certificate');

    fireEvent.change(screen.getByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '27ABCDE1234F1Z5' } });
    await waitFor(() => expect(gstCertLabel()).toBeInTheDocument());
    expect(screen.getByTestId('ss-pan-card-slot')).toHaveAttribute('data-required', 'false');
    expect(screen.getByText('PAN Card (optional)')).toBeInTheDocument();
    expect(gateItems()).toContain('GST Certificate');
    expect(gateItems()).not.toContain('PAN card');

    fireEvent.change(screen.getByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByTestId('ss-pan-card-slot')).toHaveAttribute('data-required', 'true'));
    expect(gstCertLabel()).not.toBeInTheDocument();
  });

  it('SSK4: PAN is required with an inline format error; the GSTIN is optional', async () => {
    installFetch(SS_ROW);
    render(<NewKYCPage />);
    await gotoDetails();
    const pan = await screen.findByPlaceholderText('AAPFU0939F');
    expect(gateItems()).toContain('PAN');
    expect(gateItems()).not.toContain('GST Number');
    expect(screen.getByText('(optional)')).toBeInTheDocument();
    // UI-2, registration-document setting OFF: optional → no asterisk.
    expect(screen.getByText(/^GST Number/, { selector: 'label' }).textContent).toBe('GST Number (optional)');

    fireEvent.change(pan, { target: { value: 'abcd12345f' } });
    expect(pan).toHaveValue('ABCD12345F');
    expect(await screen.findByTestId('ss-pan-format-error')).toHaveTextContent('PAN must be 5 letters, 4 digits and 1 letter');
    expect(gateItems()).toContain('A valid PAN');

    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(screen.queryByTestId('ss-pan-format-error')).not.toBeInTheDocument());
    expect(gateItems()).not.toContain('PAN');
    expect(gateItems()).not.toContain('A valid PAN');
  });

  it('SSK5: kycCanSubmit false → the start button is replaced by the server reason', async () => {
    storedRole.role = 'SALES_ASM';
    installFetch({ ...SS_ROW, kycCanSubmit: false, kycCannotSubmitReason: 'Only an XSR or SO can submit a Sub-Stockist KYC.' });
    render(<NewKYCPage />);
    fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
    fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
    expect(await screen.findByTestId('ss-cannot-submit')).toHaveTextContent('Only an XSR or SO can submit a Sub-Stockist KYC.');
    expect(screen.queryByRole('button', { name: /continue/i })).not.toBeInTheDocument();
  });

  it('SSK6: STANDARD outlet — no PAN card slot, the GST certificate + compulsory GSTIN exactly as before', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(STD_ROW, {});
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(screen.queryByTestId('ss-pan-card-slot')).not.toBeInTheDocument();
    expect(gstCertLabel()).toBeInTheDocument();
    expect(screen.queryByText('(optional)')).not.toBeInTheDocument();
    expect(gateItems()).toContain('GST Number');
    expect(gateItems()).toContain('GST Certificate');
    expect(gateItems()).not.toContain('PAN card');
    expect(screen.getByText(/^GST Number/, { selector: 'label' }).textContent).toBe('GST Number *'); // UI-2 control (OFF)
  });

  it('SSK7: no separate policy request — STANDARD and Sub-Stockist alike', async () => {
    for (const row of [STD_ROW, SS_ROW]) {
      const calls = installFetch(row, {});
      storedRole.role = 'SALES_ISR';
      const { unmount } = render(<NewKYCPage />);
      await gotoDetails();
      await screen.findByPlaceholderText('AAPFU0939F');
      expect(calls.some((c) => c.includes('/kyc/policy'))).toBe(false);
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it('SSK8: field-flagged re-KYC with the GSTIN flagged → the PAN card upload is OFFERED', async () => {
    storedRole.role = 'SALES_ISR';
    const reentry = {
      ...SS_ROW, kycStatus: 'RE_KYC_REQUIRED', kycId: 'K9', mobile: '9812345678',
      reKycFlags: { gstNumber: true },
      existingKyc: {
        partnerName: 'Anil', mobile: '9812345678', gstNumber: '27ABCDE1234F1Z5', panNumber: 'ABCDE1234F',
        address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
        bankName: 'HDFC', accountHolderName: 'Anil', accountNumber: '501', ifscCode: 'HDFC0004832', upiId: '',
        onFileDocTypes: ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO'],
      },
    };
    installFetch(reentry, {});
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    const gst = await screen.findByPlaceholderText('27AAPFU0939F1Z5', {}, { timeout: 5000 });
    fireEvent.change(gst, { target: { value: '' } });
    const slot = await screen.findByTestId('ss-pan-card-slot');
    expect(slot).toHaveAttribute('data-required', 'true');
    expect(within(slot).getByText(/tap to upload/i).closest('button')).not.toBeDisabled();
  });

  const reentryRow = (flags: Json, existing: Json = {}) => ({
    ...SS_ROW, kycStatus: 'RE_KYC_REQUIRED', kycId: 'K9', mobile: '9812345678', reKycFlags: flags,
    existingKyc: {
      partnerName: 'Anil', mobile: '9812345678', gstNumber: '27ABCDE1234F1Z5', panNumber: 'ABCDE1234F',
      address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
      bankName: 'HDFC', accountHolderName: 'Anil', accountNumber: '501', ifscCode: 'HDFC0004832', upiId: '',
      onFileDocTypes: ['GST_CERTIFICATE', 'PAN_CARD', 'SELFIE', 'STORE_BOARD_PHOTO'],
      ...existing,
    },
  });
  const priorSubmission = { success: true, data: { submission: { id: 'K9', status: 'REJECTED', documents: [
    { documentType: 'GST_CERTIFICATE', fileKey: 'kyc/bajaj/PRIOR/gst.pdf', fileUrl: 'https://storage.googleapis.com/b/gst.pdf',
      viewUrl: 'data:image/jpeg;base64,AAAA', fileName: 'gst.jpg', mimeType: 'image/jpeg', fileSizeBytes: 10 },
  ] } } };
  function installReentry(row: Json) {
    const posted: Json[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [row] } });
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: {} } });
      if (u === '/api/kyc/K9') return ok(priorSubmission);
      return ok({ success: true, data: {} });
    }));
    return posted;
  }

  it('SSK9 (F2): GSTIN flagged + CHANGED → the pre-filled certificate no longer counts; a new one is asked for', async () => {
    storedRole.role = 'SALES_ISR';
    installReentry(reentryRow({ gstNumber: true }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    const gst = await screen.findByPlaceholderText('27AAPFU0939F1Z5', {}, { timeout: 5000 });
    await screen.findByText('gst.jpg'); // the prior certificate pre-filled into the slot
    expect(gateItems()).not.toContain('GST Certificate');
    fireEvent.change(gst, { target: { value: '27ABCDE1234F2Z5' } });
    expect(await screen.findByTestId('ss-gst-cert-stale')).toBeInTheDocument();
    expect(gateItems()).toContain('GST Certificate');
    // Back to the stored GSTIN → the certificate on file counts again.
    fireEvent.change(gst, { target: { value: '27ABCDE1234F1Z5' } });
    await waitFor(() => expect(screen.queryByTestId('ss-gst-cert-stale')).not.toBeInTheDocument());
    expect(gateItems()).not.toContain('GST Certificate');
  });

  it('SSK10 (F4): an unflagged PAN INVALID on file is opened and demanded on a Sub-Stockist re-KYC', async () => {
    storedRole.role = 'SALES_ISR';
    installReentry(reentryRow({ mobileNumber: true }, { panNumber: 'BAD', gstNumber: '', onFileTextIssues: { panNumber: 'INVALID' } }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    const pan = await screen.findByPlaceholderText('AAPFU0939F', {}, { timeout: 5000 });
    await waitFor(() => expect(pan).not.toBeDisabled());
    expect(gateItems()).toContain('A valid PAN');
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(gateItems()).not.toContain('A valid PAN'));
  });

  it('SSK14 (R2-F5): PAN opened (invalid on file), no GSTIN, PAN card on file → typing a new PAN opens the PAN card upload', async () => {
    storedRole.role = 'SALES_ISR';
    installReentry(reentryRow({ mobileNumber: true }, { panNumber: 'BAD', gstNumber: '', onFileTextIssues: { panNumber: 'INVALID' } }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    const pan = await screen.findByPlaceholderText('AAPFU0939F', {}, { timeout: 5000 });
    await waitFor(() => expect(pan).not.toBeDisabled());
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    const slot = await screen.findByTestId('ss-pan-card-slot');
    await waitFor(() => expect(within(slot).queryByTestId('kept-on-file-panCard')).not.toBeInTheDocument());
    expect(within(slot).getByText(/tap to upload/i).closest('button')).not.toBeDisabled();
    expect(gateItems()).toContain('PAN card');
  });

  it('SSK15 (R2-F5 control): a VALID PAN on file, unchanged → the PAN card slot stays locked (kept on file)', async () => {
    storedRole.role = 'SALES_ISR';
    installReentry(reentryRow({ mobileNumber: true }, { gstNumber: '' }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    await screen.findByPlaceholderText('AAPFU0939F', {}, { timeout: 5000 });
    expect(await screen.findByTestId('kept-on-file-panCard')).toBeInTheDocument();
    expect(gateItems()).not.toContain('PAN card');
  });

  // Owner decision 2026-12-24 (audit item 5): "no GSTIN → PAN card only" also on registration-document tenants.
  it('SSK12: registration-document tenant, no GSTIN → only the PAN card is demanded (no registration document)', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(SS_ROW, { kycGovRegistrationDoc: true });
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(gateItems()).toContain('PAN card');
    expect(gateItems()).not.toContain('Government Registration Document');
    expect(screen.getByTestId('ss-pan-card-slot')).toHaveAttribute('data-required', 'true');
    // Typing a GSTIN → the GST certificate (registration document) is demanded again, the PAN card optional.
    fireEvent.change(screen.getByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '27ABCDE1234F1Z5' } });
    fireEvent.change(screen.getByPlaceholderText('AAPFU0939F'), { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(gateItems()).toContain('Government Registration Document'));
    expect(gateItems()).not.toContain('PAN card');
  });

  it('SSK13: STANDARD control — the same registration-document tenant still demands the registration document', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(STD_ROW, { kycGovRegistrationDoc: true });
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(gateItems()).toContain('Government Registration Document');
    expect(screen.queryByTestId('ss-pan-card-slot')).not.toBeInTheDocument();
  });

  // UI-1 / UI-2 (staging real-login run): registration-document tenant, default "GST Certificate", BLANK GSTIN.
  const gstLabel = () => screen.getByText(/^GST Number/, { selector: 'label' });
  it('SSK16 (UI-1/UI-2): registration-document tenant, GST Certificate picked + blank GSTIN → "GST Number" is NOT demanded; label has no asterisk', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(SS_ROW, { kycGovRegistrationDoc: true });
    render(<NewKYCPage />);
    await gotoDetails();
    const pan = await screen.findByPlaceholderText('AAPFU0939F');
    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(gateItems()).not.toContain('PAN'));
    expect(screen.getByPlaceholderText('27AAPFU0939F1Z5')).toHaveValue('');
    expect(gateItems()).not.toContain('GST Number');
    expect(gateItems()).not.toContain('A valid 15-character GSTIN');
    expect(gateItems()).not.toContain('Government Registration Document');
    expect(gateItems()).toContain('PAN card'); // S8: the PAN card is what a blank GSTIN needs
    expect(gstLabel().textContent).toBe('GST Number (optional)');
    expect(within(gstLabel()).queryByText('*')).not.toBeInTheDocument();
  });

  it('SSK17 (UI-1/UI-2 STANDARD control): same tenant, STANDARD outlet → blank GSTIN still demanded, label keeps the asterisk', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(STD_ROW, { kycGovRegistrationDoc: true });
    render(<NewKYCPage />);
    await gotoDetails();
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(gateItems()).toContain('GST Number');
    expect(gstLabel().textContent).toBe('GST Number *');
  });

  it('SSK11 (F5): a group-pinned PAN that differs from the GSTIN\'s PAN is flagged inline and blocks Continue', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch({ ...SS_ROW, parentPrefill: { ownerName: 'Anil', groupPan: 'ZZZZZ9999Z' } }, {});
    render(<NewKYCPage />);
    await gotoDetails();
    const gst = await screen.findByPlaceholderText('27AAPFU0939F1Z5');
    fireEvent.change(gst, { target: { value: '27ABCDE1234F1Z5' } });
    expect(await screen.findByTestId('ss-pan-gst-mismatch')).toHaveTextContent('PAN must match the PAN inside the GSTIN (ABCDE1234F).');
    expect(gateItems()).toContain('PAN matching the GSTIN (ABCDE1234F)');
    expect(screen.getAllByRole('button', { name: /continue/i }).at(-1)).toBeDisabled();
  });
});

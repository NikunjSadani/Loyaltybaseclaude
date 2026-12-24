/**
 * SSK — Sales New-KYC: Sub-Stockist KYC policy (platform/docs/plans/SUBSTOCKIST-KYC.md §3–§4).
 *
 * GET /api/kyc/policy?outletId= drives the wizard. STANDARD → the form is unchanged. SUBSTOCKIST →
 *   SSK1  the SO-Declaration chooser is never offered (an SO with the Bajaj flag goes straight to Details)
 *   SSK2  STANDARD control: the same SO still gets the chooser
 *   SSK3  no GSTIN → "PAN Card" REQUIRED, no GST certificate slot; typing a GSTIN → GST certificate required + PAN card
 *         optional; clearing it → back (live)
 *   SSK4  PAN required + inline format error; GSTIN not compulsory
 *   SSK5  canSubmit:false → the start button is replaced by the server's reason
 *   SSK6  STANDARD outlet: no PAN card slot, GST certificate shown, GSTIN compulsory as before
 *   SSK7  the submit payload carries the PAN card (PAN_CARD) and never a hidden GST certificate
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

const OUTLET: Json = { id: 'OUT1', outletCode: 'SS-1', name: 'Ganesh Sub Stockist', mobile: '', type: 'SUB_STOCKIST', kycStatus: 'NOT_STARTED', kycId: '' };

const SS_POLICY = {
  outletId: 'OUT1', outletTypeCode: 'SUB_STOCKIST', kycPolicy: 'SUBSTOCKIST',
  rules: { soDeclarationAllowed: false, panRequired: true, gstinRequired: false, gstCertificateRequiredWithGstin: true,
    panCardRequiredWithoutGstin: true, submitterLevels: ['XSR', 'SO'] },
  canSubmit: true, cannotSubmitReason: null,
};
const STD_POLICY = { outletId: 'OUT1', outletTypeCode: 'SSS', kycPolicy: 'STANDARD', rules: null, canSubmit: true, cannotSubmitReason: null };

function installFetch(policy: Json, features: Json = { soDeclarationKyc: true }) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [OUTLET] } });
    if (u.includes('/api/sales/me')) return ok({ success: true, data: { features } });
    if (u.startsWith('/api/kyc/policy')) return ok({ success: true, data: policy });
    return ok({ success: true, data: {} });
  }));
  return calls;
}

async function selectOutlet() {
  fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger'));
  fireEvent.click(await screen.findByTestId('outlet-option-OUT1'));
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
    const calls = installFetch(SS_POLICY);
    render(<NewKYCPage />);
    await selectOutlet();
    await waitFor(() => expect(calls.some((c) => c === '/api/kyc/policy?outletId=OUT1')).toBe(true));
    await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled());
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(screen.queryByTestId('flow-choice-so-declaration')).not.toBeInTheDocument();
  });

  it('SSK2: STANDARD control — the same SO still gets the SO-Declaration chooser', async () => {
    installFetch(STD_POLICY);
    render(<NewKYCPage />);
    await selectOutlet();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByTestId('flow-choice-so-declaration')).toBeInTheDocument();
  });

  it('SSK3: document requirements follow the GSTIN live (PAN card ↔ GST certificate)', async () => {
    installFetch(SS_POLICY);
    render(<NewKYCPage />);
    await selectOutlet();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByPlaceholderText('AAPFU0939F');

    // No GSTIN → PAN card required, no GST certificate slot.
    const slot = await screen.findByTestId('ss-pan-card-slot');
    expect(slot).toHaveAttribute('data-required', 'true');
    expect(within(slot).getByText(/^PAN Card$/)).toBeInTheDocument();
    expect(gstCertLabel()).not.toBeInTheDocument();
    expect(gateItems()).toContain('PAN card');
    expect(gateItems()).not.toContain('GST Certificate');

    // Type a GSTIN → GST certificate required, PAN card optional.
    fireEvent.change(screen.getByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '27ABCDE1234F1Z5' } });
    await waitFor(() => expect(gstCertLabel()).toBeInTheDocument());
    expect(screen.getByTestId('ss-pan-card-slot')).toHaveAttribute('data-required', 'false');
    expect(screen.getByText('PAN Card (optional)')).toBeInTheDocument();
    expect(gateItems()).toContain('GST Certificate');
    expect(gateItems()).not.toContain('PAN card');

    // Clear it → back to PAN card required.
    fireEvent.change(screen.getByPlaceholderText('27AAPFU0939F1Z5'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByTestId('ss-pan-card-slot')).toHaveAttribute('data-required', 'true'));
    expect(gstCertLabel()).not.toBeInTheDocument();
  });

  it('SSK4: PAN is required with an inline format error; the GSTIN is optional', async () => {
    installFetch(SS_POLICY);
    render(<NewKYCPage />);
    await selectOutlet();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    const pan = await screen.findByPlaceholderText('AAPFU0939F');
    expect(gateItems()).toContain('PAN');
    expect(gateItems()).not.toContain('GST Number');
    expect(screen.getByText('(optional)')).toBeInTheDocument();

    fireEvent.change(pan, { target: { value: 'abcd12345f' } });
    expect(pan).toHaveValue('ABCD12345F');
    expect(await screen.findByTestId('ss-pan-format-error')).toHaveTextContent('PAN must be 5 letters, 4 digits and 1 letter');
    expect(gateItems()).toContain('A valid PAN');

    fireEvent.change(pan, { target: { value: 'ABCDE1234F' } });
    await waitFor(() => expect(screen.queryByTestId('ss-pan-format-error')).not.toBeInTheDocument());
    expect(gateItems()).not.toContain('PAN');
    expect(gateItems()).not.toContain('A valid PAN');
  });

  it('SSK5: canSubmit false → the start button is replaced by the server reason', async () => {
    storedRole.role = 'SALES_ASM';
    installFetch({ ...SS_POLICY, canSubmit: false, cannotSubmitReason: 'Only an XSR or SO can submit a Sub-Stockist KYC.' });
    render(<NewKYCPage />);
    await selectOutlet();
    expect(await screen.findByTestId('ss-cannot-submit')).toHaveTextContent('Only an XSR or SO can submit a Sub-Stockist KYC.');
    expect(screen.queryByRole('button', { name: /continue/i })).not.toBeInTheDocument();
  });

  it('SSK6: STANDARD outlet — no PAN card slot, the GST certificate + compulsory GSTIN exactly as before', async () => {
    storedRole.role = 'SALES_ISR';
    installFetch(STD_POLICY, {});
    render(<NewKYCPage />);
    await selectOutlet();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByPlaceholderText('AAPFU0939F');
    expect(screen.queryByTestId('ss-pan-card-slot')).not.toBeInTheDocument();
    expect(gstCertLabel()).toBeInTheDocument();
    expect(screen.queryByText('(optional)')).not.toBeInTheDocument();
    expect(gateItems()).toContain('GST Number');
    expect(gateItems()).toContain('GST Certificate');
    expect(gateItems()).not.toContain('PAN card');
  });

  it('SSK7: a failed policy read BLOCKS (no silent STANDARD fallback) until Retry loads it', async () => {
    storedRole.role = 'SALES_ISR';
    let fail = true;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [OUTLET] } });
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: {} } });
      if (u.startsWith('/api/kyc/policy')) {
        return fail
          ? Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ success: false }) })
          : ok({ success: true, data: STD_POLICY });
      }
      return ok({ success: true, data: {} });
    }));
    render(<NewKYCPage />);
    await selectOutlet();
    expect(await screen.findByTestId('kyc-policy-read-failed')).toHaveTextContent("Couldn't check this outlet's KYC rules");
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.queryByTestId('kyc-policy-read-failed')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled();
  });

  it('SSK8: the documents are HELD until the policy answer arrives (no late remount of the cards)', async () => {
    storedRole.role = 'SALES_ISR';
    let release: () => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [OUTLET] } });
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: {} } });
      if (u.startsWith('/api/kyc/policy')) return new Promise((r) => { release = () => r({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: SS_POLICY }) }); });
      return ok({ success: true, data: {} });
    }));
    render(<NewKYCPage />);
    await selectOutlet();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByTestId('kyc-policy-pending')).toBeInTheDocument();
    expect(screen.queryByText(/tap to open camera/i)).not.toBeInTheDocument();
    expect(gateItems()).toContain('KYC rules (checking…)');
    release();
    expect(await screen.findByTestId('ss-pan-card-slot')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-policy-pending')).not.toBeInTheDocument();
  });

  it('SSK9: field-flagged re-KYC with the GSTIN flagged → the PAN card upload is OFFERED (no up-front block)', async () => {
    storedRole.role = 'SALES_ISR';
    const reentry = {
      ...OUTLET, kycStatus: 'RE_KYC_REQUIRED', kycId: 'K9', mobile: '9812345678',
      reKycFlags: { gstNumber: true },
      existingKyc: {
        partnerName: 'Anil', mobile: '9812345678', gstNumber: '27ABCDE1234F1Z5', panNumber: 'ABCDE1234F',
        address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
        bankName: 'HDFC', accountHolderName: 'Anil', accountNumber: '501', ifscCode: 'HDFC0004832', upiId: '',
        onFileDocTypes: ['GST_CERTIFICATE', 'SELFIE', 'STORE_BOARD_PHOTO'],
      },
    };
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [reentry] } });
      if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: {} } });
      if (u.startsWith('/api/kyc/policy')) return ok({ success: true, data: SS_POLICY });
      return ok({ success: true, data: {} });
    }));
    window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
    render(<NewKYCPage />);
    const gst = await screen.findByPlaceholderText('27AAPFU0939F1Z5', {}, { timeout: 5000 });
    fireEvent.change(gst, { target: { value: '' } });
    const slot = await screen.findByTestId('ss-pan-card-slot');
    expect(slot).toHaveAttribute('data-required', 'true');
    expect(within(slot).getByText(/tap to upload/i).closest('button')).not.toBeDisabled();
  });
});

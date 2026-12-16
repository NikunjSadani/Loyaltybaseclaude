/**
 * Re-KYC on an outlet with NOTHING on file (staging 2026-12-16, ZZDEMO05).
 *
 * A bulk Re-KYC flag upload can flag an outlet that was never KYC'd (no partner). The server then sends the row as
 * RE_KYC_REQUIRED with reKycFlags but NO existingKyc (it builds one only when the outlet has a partner), and
 * KycService.create applies no field lock without a partner. The wizard used to lock every unflagged field anyway
 * → Owner name + Mobile were BLANK + LOCKED + REQUIRED and the rep could not continue.
 *
 * Also covers a partner WITH a KYC on file whose phone is empty: the server reports `mobile: 'MISSING'` in
 * onFileTextIssues → the mobile input is editable with a "Not on file" note (never blank + locked + required).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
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

import NewKYCPage from '../page';

type Json = Record<string, unknown>;
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

function install(o: Json) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (String(url).includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [o] } });
    return ok({ success: true, data: {} });
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT5');
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('Re-KYC with nothing on file', () => {
  it('no partner (no existingKyc) + only Street address flagged → owner name + mobile are EDITABLE, not locked', async () => {
    install({
      id: 'OUT5', outletCode: 'ZZDEMO05', name: 'Demo Outlet 5', mobile: '',
      type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: '', requiredPaymentType: 'BANK',
      partnerId: null, reKycFlags: { streetAddress: true },
    });
    render(<NewKYCPage />);

    const name = (await screen.findByPlaceholderText('Full name')) as HTMLInputElement;
    const mobile = screen.getByPlaceholderText('9876543210') as HTMLInputElement;
    expect(name).not.toBeDisabled();
    expect(name).not.toHaveAttribute('readonly');
    expect(mobile).not.toBeDisabled();
    expect(mobile).not.toHaveAttribute('readonly');
    // No "Locked during re-KYC" pill anywhere, and the banner no longer claims everything else is locked.
    expect(screen.queryByText('Locked during re-KYC')).toBeNull();
    expect(screen.getByTestId('rekyc-nothing-on-file-banner')).toBeInTheDocument();
    expect(screen.queryByText(/pre-filled and locked for reference/)).toBeNull();
  });

  it('partner on file with an EMPTY phone (server: mobile MISSING) → mobile editable with a "Not on file" note', async () => {
    install({
      id: 'OUT5', outletCode: 'ZZDEMO05', name: 'Demo Outlet 5', mobile: '',
      type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K5', requiredPaymentType: 'BANK', partnerId: 'P5',
      reKycFlags: { streetAddress: true },
      existingKyc: {
        partnerName: 'Ravi Kumar', mobile: '', gstNumber: '', panNumber: 'AAPFU0939F',
        address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
        bankName: '', accountHolderName: '', accountNumber: '', ifscCode: '', upiId: '', paymentMode: null,
        onFileDocTypes: [], onFileTextIssues: { mobile: 'MISSING' },
      },
    });
    render(<NewKYCPage />);

    const name = (await screen.findByPlaceholderText('Full name')) as HTMLInputElement;
    await waitFor(() => expect(name).toHaveValue('Ravi Kumar'));
    expect(name).toBeDisabled(); // a valid owner name on file stays locked (unflagged)
    const mobile = screen.getByPlaceholderText('9876543210') as HTMLInputElement;
    expect(mobile).not.toBeDisabled();
    expect(screen.getByTestId('not-on-file-badge-mobile')).toHaveTextContent('Not on file — please enter');
  });
});

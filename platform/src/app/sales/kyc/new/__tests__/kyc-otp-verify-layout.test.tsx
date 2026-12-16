/**
 * KYC consent OTP step at 375 px (staging 2026-12-16): the Verify button overflowed the card's right edge.
 * Cause: the OTP <input> is a flex item with min-width:auto (its intrinsic ~20-char width, widened further by the
 * 0.5em letter-spacing), so it never shrank beside Verify. jsdom has no layout, so this pins the STRUCTURE that
 * fixes it: the input may shrink (min-w-0 + w-0 basis, flex-1), Verify never shrinks, tracking is tighter on narrow
 * screens.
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

import NewKYCPage from '../page';

const LOAD = { timeout: 15_000 };
const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
const existingKyc = {
  partnerName: 'Verma Traders', mobile: '7766554433',
  gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
  address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
  bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
  upiId: '', upiCaptureMethod: null, paymentMode: 'bank',
};
const SUBMISSION = { success: true, data: { submission: {
  id: 'K1', status: 'RE_KYC_REQUIRED',
  documents: ['GST_CERTIFICATE', 'SELFIE', 'SHOP_ESTABLISHMENT', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'].map((t) => ({
    documentType: t, fileKey: `k/${t}.jpg`, fileUrl: `https://s/${t}.jpg`,
    viewUrl: 'data:image/jpeg;base64,AAAA', fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
  })),
  boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: new Date().toISOString(),
  paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: new Date().toISOString(),
} } };

const origGetContext = HTMLCanvasElement.prototype.getContext;
const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
beforeEach(() => {
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 })),
  })) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,SIG') as any;
  vi.stubGlobal('fetch', vi.fn((url: string, opts?: RequestInit) => {
    const u = String(url);
    if (u === '/api/kyc' && opts?.method === 'POST') return ok({ success: true, data: { submissionId: 'S1' } });
    if (u.includes('/api/sales/outlets'))
      return ok({ success: true, data: { outlets: [{
        id: 'OUT1', outletCode: 'OUT-1', name: 'Verma Traders', mobile: '7766554433',
        type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', existingKyc, reKycFlags: { remarks: 'Please re-check.' },
      }] } });
    if (u.includes('/api/kyc/K1')) return ok(SUBMISSION);
    return ok({ success: true, data: {} });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  HTMLCanvasElement.prototype.toDataURL = origToDataURL;
});

describe('KYC OTP step — Verify stays inside the card at 375 px', { timeout: 60_000 }, () => {
  it('the OTP input can shrink beside a non-shrinking Verify button', async () => {
    render(<NewKYCPage />);
    await screen.findAllByDisplayValue('7766554433', {}, LOAD);
    for (const next of ['City', 'Bank Details']) {
      await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
      fireEvent.click(screen.getByRole('button', { name: /continue/i }));
      if (next === 'City') await screen.findByPlaceholderText('City', {}, LOAD);
      else await screen.findByText('Bank Details', {}, LOAD);
    }
    const canvas = document.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(canvas, { clientX: 30, clientY: 30 });
    fireEvent.mouseUp(canvas);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to the/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /programme communications/i }));
    const submit = await screen.findByRole('button', { name: /send otp to outlet owner/i });
    await waitFor(() => expect(submit).not.toBeDisabled(), LOAD);
    fireEvent.click(submit);

    const row = await screen.findByTestId('otp-verify-row', {}, LOAD);
    const input = within(row).getByTestId('otp-input');
    const verify = within(row).getByRole('button', { name: 'Verify' });
    // The input shrinks (min-width 0 + zero basis, grows into the space left) …
    for (const c of ['flex-1', 'min-w-0', 'w-0']) expect(input.className.split(/\s+/)).toContain(c);
    // … with tighter letter-spacing on phones (the wide spacing only from sm: up) …
    expect(input.className).toMatch(/(^|\s)tracking-\[0\.3em\](\s|$)/);
    expect(input.className).toMatch(/(^|\s)sm:tracking-\[0\.5em\](\s|$)/);
    // … and Verify never shrinks, so it always sits inside the row.
    expect(verify.className.split(/\s+/)).toContain('shrink-0');
    expect(row.className.split(/\s+/)).toContain('min-w-0');
  });
});

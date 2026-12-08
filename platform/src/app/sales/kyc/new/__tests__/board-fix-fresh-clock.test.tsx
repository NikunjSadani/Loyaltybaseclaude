/**
 * Board-photo location "wrong time" flash (location-gate tenants).
 *
 * The page clock (geoClockMs) only ticks every 30 s WHILE a board fix exists. After the wizard had been open a long
 * time with no fix, a brand-new fix (ts = now) was compared against the stale mount-time clock → more than 10 minutes
 * "in the future" → "This location has a wrong time — tap Retry location." until the next tick. A fresh fix now moves
 * the clock to the same instant, so it is never called "wrong time".
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => true }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: true, gateEnabled: true, requireForForm: true, captureHold: false, settingsNote: false }),
}));
// The gate is ON but not blocking (location allowed + a fix in hand) — the wizard is fully usable.
vi.mock('@/lib/use-location-gate', () => ({
  useLocationGate: () => ({ enabled: true, blocking: false, recheck: vi.fn(async () => true), submitChecking: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...p}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));

import NewKYCPage from '../page';

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
const DOCS = ['GST_CERTIFICATE', 'SELFIE', 'SHOP_ESTABLISHMENT', 'STORE_BOARD_PHOTO', 'CANCELLED_CHEQUE'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-07T10:00:00.000Z'));
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    if (u.includes('/api/sales/outlets')) return ok({ success: true, data: { outlets: [{
      id: 'OUT1', outletCode: 'OUT-1', name: 'Verma Traders', mobile: '7766554433', type: 'SSS',
      kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', requiredPaymentType: 'BANK',
      existingKyc: {
        partnerName: 'Verma Traders', mobile: '7766554433', gstNumber: '27AAPFU0939F1Z5', panNumber: 'AAPFU0939F',
        address: '12 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001',
        bankName: 'HDFC Bank', accountHolderName: 'Suresh Verma', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
        upiId: '', paymentMode: 'bank', onFileDocTypes: DOCS,
      },
      reKycFlags: { bankName: true },
    }] } });
    if (u.includes('/api/sales/me')) return ok({ success: true, data: { features: { requireLocation: true } } });
    if (u.includes('/api/kyc/K1')) return ok({ success: true, data: { submission: {
      id: 'K1', status: 'APPROVED', addressNameMismatch: false,
      documents: DOCS.map((t) => ({
        documentType: t, fileKey: `kyc/${t}.jpg`, fileUrl: `https://s/${t}.jpg`, viewUrl: 'data:image/jpeg;base64,AAAA',
        fileName: `${t}.jpg`, mimeType: 'image/jpeg', fileSizeBytes: 1000,
      })),
      // an OLD board fix on the previous submission — cleared under the gate (the rep must re-acquire it)
      boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: '2026-10-01T00:00:00.000Z',
    } } });
    return ok({ success: true, data: {} });
  }));
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition: (success: PositionCallback) =>
        success({ coords: { latitude: 18.5201, longitude: 73.8567, accuracy: 8 } } as unknown as GeolocationPosition),
      watchPosition: vi.fn(() => 1),
      clearWatch: vi.fn(),
    },
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('board-photo location clock', () => {
  it('a fresh fix taken 20 minutes after the wizard opened is NOT reported as "wrong time"', async () => {
    render(<NewKYCPage />);
    await screen.findByRole('button', { name: 'Retake' }); // owner photo carried → Details passes
    const detailsContinue = await screen.findByRole('button', { name: /continue/i });
    await waitFor(() => expect(detailsContinue).not.toBeDisabled());
    fireEvent.click(detailsContinue);
    // Address step: the prefilled (old) board fix was dropped under the gate → Retry location offered.
    const retry = await screen.findByTestId('board-photo-geo-retry');

    // The rep spends 20 minutes on the wizard before re-acquiring the location.
    vi.setSystemTime(new Date('2026-12-07T10:20:00.000Z'));
    fireEvent.click(retry);

    await screen.findByText(/Location captured · 18\.52010, 73\.85670/);
    expect(screen.queryByTestId('board-photo-geo-stale')).not.toBeInTheDocument();
    expect(screen.queryByText(/wrong time/)).not.toBeInTheDocument();
  });
});

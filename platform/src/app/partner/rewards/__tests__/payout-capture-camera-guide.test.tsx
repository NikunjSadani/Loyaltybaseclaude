/// <reference types="vitest/globals" />
/**
 * Partner Rewards · Cash Payout capture sheet — the UPI QR scan (shared BankOrUpiSection) uses the shared blocked-camera
 * guide (lib/camera-guide + CameraErrorPanel), inside the partner app:
 *   PCG1: QR-only tenant + camera refused → the step-by-step guide in the sheet; "Or switch to Bank Account instead"
 *         switches the sheet to the bank form;
 *   PCG2: the partner app's Help & videos guide "Allow camera access" (with a video) → "Watch how (video)" plays inline;
 *   PCG3: camera busy → the short message, no permission steps.
 * Harness mirrors payout-capture.test.tsx (waitFor polling only — no sleeps).
 */
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/partner-identity', () => ({
  usePartnerIdentity: () => ({
    businessName: 'Kumar Store', ownerName: 'Rajesh', partnerCode: 'P1',
    outletType: 'WHOLESALER', hasPointsActivity: true, hasPayoutActivity: false, loyaltyEnabled: true,
  }),
}));
vi.mock('@/lib/gifsy-settings', () => ({
  getGifsySettings: () => ({
    pointsConversionRate: 1,
    minBankTransferAmount: 250,
    minVoucherFreeAmount: 250,
    redemptionChannels: { physicalGifts: true, vouchers: true, bankTransfer: true },
    salesApp: { upiEnabled: true }, // QR-only: no manual UPI entry
  }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), toast: vi.fn() }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));

import RewardsPage from '../page';

const CASH_ITEM = {
  id: 'cash-1', name: 'Cash Payout', brand: 'Cash', category: 'Cash', pointsCost: 0,
  redemptionMode: 'BANK_TRANSFER', minRedemptionPoints: 500, available: true, isAffordable: true,
};
const CP_EMPTY = { bankName: null, bankAccountNumber: null, ifscCode: null, upiId: null };
const ok = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }) });

function makeFetch(helpTopics: unknown[] = []) {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/rewards/catalog')) return ok({ items: [CASH_ITEM], userBalance: 50_000, pagination: { page: 1, limit: 20, total: 1, pages: 1 } });
    if (url.includes('/api/partner/me')) return ok({ features: { captureBankAtRedemption: true } });
    if (url.includes('/api/auth/me')) return ok({ conversionRate: 1, user: { channelPartner: CP_EMPTY } });
    if (url.includes('/api/partner/help-topics')) return ok({ topics: helpTopics });
    return ok({});
  });
}

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const realUA = navigator.userAgent;
const realMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices');
const domErr = (name: string) => Object.assign(new Error(name), { name });
let getUserMedia: ReturnType<typeof vi.fn>;

async function openQrScan() {
  render(<RewardsPage />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /cash payout/i }));
  await screen.findByTestId('payout-capture-sheet');
  await user.click(screen.getByRole('button', { name: /upi id/i }));
  await user.click(await screen.findByRole('button', { name: /scan qr/i }));
}

beforeEach(() => {
  window.history.replaceState({}, '', '/partner/rewards');
  getUserMedia = vi.fn().mockRejectedValue(domErr('NotAllowedError'));
  Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  Object.defineProperty(window.navigator, 'permissions', { value: undefined, configurable: true });
  Object.defineProperty(window.navigator, 'userAgent', { value: ANDROID_CHROME, configurable: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  Object.defineProperty(window.navigator, 'userAgent', { value: realUA, configurable: true });
  if (realMediaDevices) Object.defineProperty(window.navigator, 'mediaDevices', realMediaDevices);
});

describe('Partner rewards — UPI QR camera blocked', () => {
  it('PCG1: refused → guide in the sheet; "Or switch to Bank Account instead" opens the bank form', async () => {
    vi.stubGlobal('fetch', makeFetch());
    await openQrScan();
    const guide = await screen.findByTestId('kyc-upi-qr-guide', {}, { timeout: 15_000 });
    expect(screen.getByTestId('payout-capture-sheet').contains(guide)).toBe(true);
    expect(screen.getByTestId('kyc-upi-qr-guide-level-phone').textContent).toContain('Settings → Apps → Chrome → Permissions → Camera');
    fireEvent.click(screen.getByTestId('kyc-upi-qr-use-bank'));
    expect(await screen.findByPlaceholderText('Account number')).toBeInTheDocument();
    expect(screen.queryByTestId('kyc-upi-qr-guide')).not.toBeInTheDocument();
  }, 30_000);

  it('PCG2: the partner "Allow camera access" guide with a video → "Watch how (video)" plays inline', async () => {
    const fetchMock = makeFetch([{ id: 'p3', title: 'Allow camera access', videoUrl: '/api/help/media?token=p', steps: [] }]);
    vi.stubGlobal('fetch', fetchMock);
    await openQrScan();
    const btn = await screen.findByTestId('kyc-upi-qr-guide-video', {}, { timeout: 15_000 });
    expect(fetchMock.mock.calls.some(([u]) => u === '/api/partner/help-topics')).toBe(true);
    fireEvent.click(btn);
    expect(screen.getByTestId('kyc-upi-qr-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=p');
  }, 30_000);

  it('PCG3: camera busy → the short message, no permission steps', async () => {
    getUserMedia.mockRejectedValue(domErr('NotReadableError'));
    vi.stubGlobal('fetch', makeFetch());
    await openQrScan();
    await waitFor(() => expect(screen.getByTestId('kyc-upi-qr-error').getAttribute('data-error')).toBe('busy'), { timeout: 15_000 });
    expect(screen.queryByTestId('kyc-upi-qr-guide')).not.toBeInTheDocument();
  }, 30_000);
});

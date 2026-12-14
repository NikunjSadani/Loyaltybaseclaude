/**
 * Programme T&C link on the sales KYC consent (owner request 2026-12-14).
 *   PT-1  tenant HAS an uploaded T&C PDF → "Terms and Conditions of the Programme" is a real link to
 *         /api/program-terms/file that opens in a NEW TAB (noopener), and clicking / pressing Enter on it does NOT
 *         toggle the consent checkbox.
 *   PT-2  tenant has NO document (Bajaj today) → plain text: no link, no dead button; the checkbox still works.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
const TERMS_TEXT = 'Terms and Conditions of the Programme';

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
  boardPhotoLat: 18.52, boardPhotoLng: 73.85, boardPhotoGeoAccuracy: 10, boardPhotoGeoAt: '2026-06-01T00:00:00.000Z',
  paymentLat: 18.52, paymentLng: 73.85, paymentGeoAccuracy: 10, paymentGeoAt: '2026-06-01T00:00:00.000Z',
} } };

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

function install(terms: unknown) {
  const fetchMock = vi.fn((url: string) => {
    const u = String(url);
    if (u === '/api/program-terms') return ok({ success: true, data: { terms } });
    if (u.includes('/api/sales/outlets'))
      return ok({ success: true, data: { outlets: [{
        id: 'OUT1', outletCode: 'OUT-1', name: 'Verma Traders', mobile: '7766554433',
        type: 'SSS', kycStatus: 'RE_KYC_REQUIRED', kycId: 'K1', existingKyc, reKycFlags: { remarks: 'Please re-check.' },
      }] } });
    if (u.includes('/api/kyc/K1')) return ok(SUBMISSION);
    return ok({ success: true, data: {} });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function walkToConsent() {
  render(<NewKYCPage />);
  await screen.findAllByDisplayValue('7766554433', {}, LOAD);
  await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  await screen.findByPlaceholderText('City', {}, LOAD);
  await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).not.toBeDisabled(), LOAD);
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  await screen.findByText('Bank Details', {}, LOAD);
  return screen.getByRole('checkbox', { name: /I agree to the/i });
}

const origGetContext = HTMLCanvasElement.prototype.getContext;
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/sales/kyc/new?outletId=OUT1');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() })) as any;
  // jsdom has no navigation: swallow anchor default actions so a link click stays a pure event test.
  document.addEventListener('click', preventNav);
});
afterEach(() => {
  vi.unstubAllGlobals();
  HTMLCanvasElement.prototype.getContext = origGetContext;
  document.removeEventListener('click', preventNav);
});
function preventNav(e: Event) {
  if ((e.target as HTMLElement | null)?.closest?.('a')) e.preventDefault();
}

describe('KYC consent — programme T&C link', { timeout: 60_000 }, () => {
  it('PT-1: configured → real new-tab link to the PDF; clicking / Enter on it never toggles the checkbox', async () => {
    const fetchMock = install({ versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z', url: '/api/program-terms/file' });
    const box = await walkToConsent();
    const link = await screen.findByTestId('consent-terms-link', {}, LOAD);
    expect(link.tagName).toBe('A');
    expect(link).toHaveTextContent(TERMS_TEXT);
    expect(link.getAttribute('href')).toBe('/api/program-terms/file');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms')).toBe(true);

    expect(box).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(link);
    expect(box).toHaveAttribute('aria-checked', 'false');
    fireEvent.keyDown(link, { key: 'Enter' });
    fireEvent.keyDown(link, { key: ' ' });
    expect(box).toHaveAttribute('aria-checked', 'false');
    // the row itself still toggles
    fireEvent.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
  });

  it('PT-2: not configured → plain text, no link and no dead button; checkbox still toggles', async () => {
    install(null);
    const box = await walkToConsent();
    expect(box).toHaveTextContent(`I agree to the ${TERMS_TEXT}`);
    expect(screen.queryByTestId('consent-terms-link')).toBeNull();
    expect(screen.queryByRole('button', { name: TERMS_TEXT })).toBeNull();
    expect(screen.queryByRole('link', { name: /Terms and Conditions/i })).toBeNull();
    fireEvent.click(box);
    expect(box).toHaveAttribute('aria-checked', 'true');
  });

  it('PT-3: a non-same-origin url from the server is never rendered as a link', async () => {
    install({ versionLabel: 'V2', uploadedAt: 'x', url: 'https://evil.example/terms.pdf' });
    await walkToConsent();
    expect(screen.queryByTestId('consent-terms-link')).toBeNull();
  });
});

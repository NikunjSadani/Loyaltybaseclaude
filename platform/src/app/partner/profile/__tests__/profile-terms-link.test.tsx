/// <reference types="vitest/globals" />
/**
 * Partner Profile → "Terms & Conditions" (owner request 2026-12-14; audit round 1).
 *   PP-1  tenant has a programme T&C PDF → the row is a button that opens a blank tab synchronously, mints a signed
 *         URL (POST /api/program-terms/view-url) and points the tab at it; failure → clear message, tab closed.
 *   PP-2  no document (or the read fails) → the row is EXACTLY as before (an `<a href="#">`), no mint request.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock('@/components/pwa/PwaAppSettings', () => ({ default: () => null }));
vi.mock('@/lib/partner-identity', () => ({
  usePartnerIdentity: () => ({
    businessName: 'Anil Traders', ownerName: 'Anil', partnerCode: 'P1', outletType: 'RETAILER',
    hasPointsActivity: false, hasPayoutActivity: false, features: {},
  }),
}));

import ProfilePage from '../page';

const ME = { success: true, data: { user: { name: 'Anil', phone: '9900000041', channelPartner: { businessName: 'Anil Traders', partnerCode: 'P1' } } } };
function json(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return Promise.resolve({ ok: status >= 200 && status < 300, status, statusText: '', json: () => Promise.resolve(body), text: () => Promise.resolve(text) });
}
function install(termsReply: () => Promise<unknown>, mint: () => Promise<unknown> = () => json({ success: true, data: { url: '/api/help/media?token=SIGNED', id: 'ptd-1' } })) {
  const fetchMock = vi.fn((url: string) => {
    const u = String(url);
    if (u === '/api/program-terms') return termsReply();
    if (u === '/api/program-terms/view-url') return mint();
    return json(ME);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => { vi.unstubAllGlobals(); });

const DOC = { id: 'ptd-1', versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z' };
const fakeWindow = () => ({ closed: false, opener: {} as unknown, close: vi.fn(), document: { title: '', body: { textContent: '' } }, location: { replace: vi.fn() } });

describe('Partner profile — Terms & Conditions row', () => {
  it('PP-1: document → tap opens the signed PDF URL in a new tab', async () => {
    const fetchMock = install(() => json({ success: true, data: { terms: DOC } }));
    render(<ProfilePage />);
    const row = await screen.findByTestId('profile-terms-open', {}, { timeout: 15_000 });
    expect(row.tagName).toBe('BUTTON');
    expect(row).toHaveTextContent('Terms & Conditions');
    const w = fakeWindow();
    const spy = vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    fireEvent.click(row);
    expect(spy).toHaveBeenCalledWith('', '_blank');
    await waitFor(() => expect(w.location.replace).toHaveBeenCalledWith('/api/help/media?token=SIGNED'));
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms/view-url')).toBe(true);
    // Privacy Policy is unchanged
    expect(screen.getByText('Privacy Policy').closest('a')?.getAttribute('href')).toBe('#');
    spy.mockRestore();
  });

  it('PP-1b: mint fails → clear message, blank tab closed', async () => {
    install(() => json({ success: true, data: { terms: DOC } }), () => json({ success: false, error: 'boom' }, 500));
    render(<ProfilePage />);
    const row = await screen.findByTestId('profile-terms-open', {}, { timeout: 15_000 });
    const w = fakeWindow();
    const spy = vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    fireEvent.click(row);
    expect(await screen.findByTestId('profile-terms-error')).toHaveTextContent(/Could not open the Terms & Conditions/);
    expect(w.close).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('PP-3: fallback "Open the PDF" link is dropped when a re-read finds a new document (never opens the old one)', async () => {
    let terms: unknown = DOC;
    install(() => json({ success: true, data: { terms } }));
    render(<ProfilePage />);
    const row = await screen.findByTestId('profile-terms-open', {}, { timeout: 15_000 });
    const spy = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(row);
    expect((await screen.findByTestId('profile-terms-fallback')).getAttribute('href')).toBe('/api/help/media?token=SIGNED');
    terms = { id: 'ptd-3', versionLabel: 'V3', uploadedAt: '2026-12-15T10:00:00.000Z' };
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryByTestId('profile-terms-fallback')).toBeNull());
    expect(screen.getByTestId('profile-terms-open')).toBeInTheDocument();
    spy.mockRestore();
  });

  it.each([
    ['no document', () => json({ success: true, data: { terms: null } })],
    ['the read fails (500)', () => json({ success: false, error: 'boom' }, 500)],
  ])('PP-2: %s → the row is exactly as before (<a href="#">)', async (_n, reply) => {
    const fetchMock = install(reply);
    render(<ProfilePage />);
    const link = (await screen.findByText('Terms & Conditions', {}, { timeout: 15_000 })).closest('a') as HTMLAnchorElement;
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('#');
    expect(link.getAttribute('target')).toBeNull();
    expect(link.className).toBe('flex items-center justify-between p-4 bg-white rounded-xl border border-gray-200 text-sm text-gray-700 hover:bg-gray-50 transition-colors');
    expect(screen.queryByTestId('profile-terms-open')).toBeNull();
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms/view-url')).toBe(false);
  });
});

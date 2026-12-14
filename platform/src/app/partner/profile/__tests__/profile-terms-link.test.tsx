/// <reference types="vitest/globals" />
/**
 * Partner Profile → "Terms & Conditions" (owner request 2026-12-14).
 *   PP-1  tenant has a programme T&C PDF → the item links to /api/program-terms/file in a NEW TAB.
 *   PP-2  no document (or the read fails) → the item is HIDDEN (it used to be a dead `#` link); Privacy Policy stays.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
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
function install(termsReply: () => Promise<unknown>) {
  const fetchMock = vi.fn((url: string) => (String(url) === '/api/program-terms' ? termsReply() : json(ME)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Partner profile — Terms & Conditions item', () => {
  it('PP-1: configured → link to the PDF, new tab, noopener', async () => {
    install(() => json({ success: true, data: { terms: { versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z', url: '/api/program-terms/file' } } }));
    render(<ProfilePage />);
    const link = await screen.findByTestId('profile-terms-link', {}, { timeout: 15_000 });
    expect(link).toHaveTextContent('Terms & Conditions');
    expect(link.getAttribute('href')).toBe('/api/program-terms/file');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    // Privacy Policy is unchanged (same tab)
    expect(screen.getByText('Privacy Policy').closest('a')?.getAttribute('target')).toBeNull();
  });

  it.each([
    ['no document', () => json({ success: true, data: { terms: null } })],
    ['the read fails (500)', () => json({ success: false, error: 'boom' }, 500)],
  ])('PP-2: %s → item hidden, never a dead "#" link', async (_n, reply) => {
    const fetchMock = install(reply);
    render(<ProfilePage />);
    expect(await screen.findByText('Privacy Policy', {}, { timeout: 15_000 })).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/program-terms')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Terms & Conditions')).toBeNull();
    expect(screen.queryByTestId('profile-terms-link')).toBeNull();
  });
});

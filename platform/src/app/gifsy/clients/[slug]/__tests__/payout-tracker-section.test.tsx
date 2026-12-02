/// <reference types="vitest/globals" />
/**
 * Client page → "Daily payout-tracker email" section: collapsed + lazy by default, opens to the editor for THIS
 * client (GET /api/gifsy/clients/:slug/payout-tracker), "Unsaved changes" badge while edits are staged, deep link.
 * Run: npx vitest run "src/app/gifsy/clients/[slug]/__tests__/payout-tracker-section.test.tsx"
 */
import React, { act } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/auth-client', () => ({
  getToken: () => null,
  getStoredUser: () => ({ id: 'u1', name: 'Owner', role: 'GIFSY_ADMIN', phone: '900' }),
}));
vi.mock('@/components/admin/outlet-type-config-section', () => ({
  OutletTypeConfigSection: () => <div data-testid="outlet-type-config-stub" />,
}));

import ClientConfigPage from '../page';

const CONFIG = {
  slug: 'bajaj', internalName: 'Bajaj Consumer Care', status: 'ACTIVE', onboardedAt: '2026-07-01',
  branding: { displayName: 'Bajaj', primaryColor: '#16a34a', logoUrl: '/logo.png', faviconUrl: '/favicon.ico', supportEmail: 'h@b.co', supportPhone: '9000000000', productBrands: [] },
  features: { partnerApp: { showSchemes: true, showInvoices: false, showWallet: false, showTeam: false, showLeaderboard: false } },
  partnerClasses: [],
  approvalHierarchy: { levels: [], requireGifsyFinalApproval: false },
  notifications: { whatsappSenderId: '', smsSenderId: '', templateIds: {} },
  invoicing: {},
  wallet: { defaultHoldingPeriodDays: 0, pointsExpiryDays: null, minRedemptionAmount: 0, redemptionModes: [], pointsToRupeeRatio: 1 },
};
const TRACKER = {
  slug: 'bajaj', configured: true, enabled: true, recipients: ['a@bajaj.com'], cc: [], sendTimeIst: '10:00',
  days: [1, 2, 3, 4, 5, 6], sendOnHolidays: true, parseError: null, updatedAt: new Date().toISOString(),
  canEdit: true, maxTotalRecipients: 1000, lastChange: null,
};
const TRACKER_ROUTE = '/api/gifsy/clients/bajaj/payout-tracker';

const ok = (data: unknown) => Promise.resolve({ status: 200, ok: true, text: async () => JSON.stringify({ success: true, data }), json: async () => ({ success: true, data }) });

const params = Promise.resolve({ slug: 'bajaj' });
async function renderPage() {
  await act(async () => { render(<ClientConfigPage params={params} />); await params; });
  await screen.findByRole('heading', { name: 'Bajaj' });
}

beforeEach(() => { window.location.hash = ''; });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); window.location.hash = ''; });

describe('Client page → Daily payout-tracker email', () => {
  it('collapsed and not fetched until opened; opening loads this client; staged edit shows "Unsaved changes"', async () => {
    const fetchMock = vi.fn((url: string) => (String(url) === TRACKER_ROUTE ? ok(TRACKER) : ok(CONFIG)));
    vi.stubGlobal('fetch', fetchMock);
    await renderPage();
    const button = screen.getByRole('button', { name: 'Daily payout-tracker email' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(fetchMock.mock.calls.some(([u]) => String(u) === TRACKER_ROUTE)).toBe(false);

    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByTestId('tracker-summary')).toHaveTextContent('On · 10:00 IST · Mon–Sat · 1 recipient');
    expect(fetchMock.mock.calls.some(([u]) => String(u) === TRACKER_ROUTE)).toBe(true);

    fireEvent.change(screen.getByLabelText('Add to CC — paste or type addresses'), { target: { value: 'x@bajaj.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to CC' }));
    expect(screen.getByTestId('tracker-unsaved')).toBeInTheDocument();

    // Collapsing keeps the staged edit (keepMounted).
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Daily payout-tracker email/ })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Daily payout-tracker email/ })); });
    expect(screen.getByRole('button', { name: 'Remove x@bajaj.com from CC' })).toBeInTheDocument();
  });

  it('deep link #payout-tracker-email opens the section', async () => {
    window.location.hash = '#payout-tracker-email';
    vi.stubGlobal('fetch', vi.fn((url: string) => (String(url) === TRACKER_ROUTE ? ok(TRACKER) : ok(CONFIG))));
    await renderPage();
    expect(await screen.findByTestId('tracker-summary')).toBeInTheDocument();
  });
});

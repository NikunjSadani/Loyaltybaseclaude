/// <reference types="vitest/globals" />
/**
 * Client page → "Credits upload deductions" section: GIFSY_ADMIN changes it; GIFSY_STAFF see it READ-ONLY (the API
 * returns canEdit:false for them and refuses their writes). Deep link #credit-deductions opens it and loads THIS client.
 * Run: npx vitest run "src/app/gifsy/clients/[slug]/__tests__/credit-deductions-section.test.tsx"
 */
import React, { act } from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const role = vi.hoisted(() => ({ current: 'GIFSY_ADMIN' }));
vi.mock('@/lib/auth-client', () => ({
  getToken: () => null,
  getStoredUser: () => ({ id: 'u1', name: 'Op', role: role.current, phone: '900' }),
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
const ROUTE = '/api/gifsy/clients/bajaj/credit-deductions';
const ok = (data: unknown) => Promise.resolve({ status: 200, ok: true, text: async () => JSON.stringify({ success: true, data }), json: async () => ({ success: true, data }) });

const params = Promise.resolve({ slug: 'bajaj' });
async function renderPage() {
  await act(async () => { render(<ClientConfigPage params={params} />); await params; });
  await screen.findByRole('heading', { name: 'Bajaj' });
}

beforeEach(() => { window.location.hash = '#credit-deductions'; role.current = 'GIFSY_ADMIN'; });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); window.location.hash = ''; });

describe('Client page → Credits upload deductions', () => {
  it('owner: deep link opens the section, loads THIS client, switch enabled', async () => {
    const fetchMock = vi.fn((url: string) => (String(url) === ROUTE ? ok({ slug: 'bajaj', enabled: false, canEdit: true, lastChange: null, pendingNegativeBatches: 0 }) : ok(CONFIG)));
    vi.stubGlobal('fetch', fetchMock);
    await renderPage();
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('OFF');
    expect(screen.getByTestId('credit-deductions-switch')).toBeEnabled();
    expect(fetchMock.mock.calls.some(([u]) => String(u) === ROUTE)).toBe(true);
  });

  it('GIFSY_STAFF: sees the state READ-ONLY (switch disabled, "Read-only" note)', async () => {
    role.current = 'GIFSY_STAFF';
    vi.stubGlobal('fetch', vi.fn((url: string) => (String(url) === ROUTE ? ok({ slug: 'bajaj', enabled: true, canEdit: false, lastChange: null, pendingNegativeBatches: null }) : ok(CONFIG))));
    await renderPage();
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('ON');
    expect(screen.getByTestId('credit-deductions-switch')).toBeDisabled();
    expect(screen.getByTestId('credit-deductions-readonly')).toHaveTextContent('Read-only — only a Gifsy Admin can change this.');
  });
});

/// <reference types="vitest/globals" />
/**
 * Gifsy client page — "Scratch-card setup" button (owner-approved 2026-12-14).
 *   SB1: shown only while the client's scratch-cards module is on;
 *   SB2: click → assume THIS client (same path as "Work in brand") → full page load to /scratch/setup;
 *   SB3: a refused switch shows the server's message plainly and stays on the page;
 *   SB4: never shown to GIFSY_STAFF (/scratch does not admit them — they'd be switched in, then bounced back assumed);
 *   SB5: unsaved notification edits (which arm the leave-page prompt) disable it with "Save or discard your changes
 *        first." and no switch happens; reverting the edit re-enables it.
 * Run: npx vitest run "src/app/gifsy/clients/[slug]/__tests__/scratch-setup-button.test.tsx"
 */

import React, { act } from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const assumeTenant = vi.fn();
const roleRef: { current: string } = { current: 'GIFSY_ADMIN' };
vi.mock('@/lib/auth-client', () => ({
  getToken: () => null,
  getStoredUser: () => ({ id: 'u1', name: 'Ops', role: roleRef.current, phone: '900' }),
  assumeTenant: (...a: unknown[]) => assumeTenant(...a),
}));
vi.mock('@/components/admin/outlet-type-config-section', () => ({
  OutletTypeConfigSection: () => <div data-testid="outlet-type-config-stub" />,
}));

import ClientConfigPage from '../page';

const baseConfig = (scratchCards: boolean) => ({
  slug: 'pladis',
  internalName: 'Pladis Foods Ltd',
  status: 'ACTIVE',
  onboardedAt: '2026-10-13',
  branding: {
    displayName: 'Pladis', primaryColor: '#16a34a', logoUrl: '/logo.png', faviconUrl: '/favicon.ico',
    supportEmail: 'help@pladis.co', supportPhone: '9000000000', productBrands: ['BrandA'],
  },
  features: {
    visibilityInvoiceModule: false, kycApprovalFlow: true, campaignEnrollmentForm: false,
    salesTeamApp: false, walletModule: false, referralModule: false,
    selfEnrollmentAllowed: false, nonKycOutletCampaigns: false, multiLevelApproval: false,
    rbacEnforcement: false, hubbleVoucherEnabled: false, scratchCards,
    partnerApp: { showSchemes: true, showInvoices: false, showWallet: false, showTeam: false, showLeaderboard: false },
  },
  partnerClasses: [{ key: 'GOLD', displayName: 'Gold', color: '#ffd700', order: 1 }],
  approvalHierarchy: {
    levels: [{ roleKey: 'L1', displayName: 'Sales Officer', shortName: 'SO', canInitiateKyc: true, canApproveKyc: false, canViewAllOutlets: false }],
    requireGifsyFinalApproval: false,
  },
  notifications: {
    whatsappSenderId: 'wa1', smsSenderId: 'SMS001',
    templateIds: { schemePublished: 't1', enrollmentConfirm: 't2', otpVerification: 't3', kycApproved: 't4', kycRejected: 't5', payoutGenerated: 't6' },
  },
  invoicing: {
    sellerLegalName: 'Tech Gifsy Solutions Limited', sellerGstin: 'GSTIN1', sellerState: 'KA',
    sellerAddress: 'addr', sellerPan: 'PAN1', bankName: 'Bank', bankAccountNumber: '123',
    bankIfsc: 'IFSC1', bankBranch: 'branch', invoicePrefix: 'TGSL-PL', sacCode: 'SAC1',
  },
  wallet: { defaultHoldingPeriodDays: 7, pointsExpiryDays: null, minRedemptionAmount: 100, redemptionModes: ['UPI'], pointsToRupeeRatio: 1 },
});

const ok = (data: unknown) => Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, data }) });
const NT_PAYLOAD = {
  config: { masterSms: false, masterWhatsapp: true, events: { POINTS_CREDITED: { mode: 'WHATSAPP', whatsappTemplate: 'pl_points', smsTemplateId: '' } } },
  contracts: { POINTS_CREDITED: { label: 'Points credited', sms: [], whatsapp: ['ownerName', 'points'] } },
};
function stubFetch(config: unknown) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    if (u.endsWith('/notification-templates')) return ok(NT_PAYLOAD);
    if (u.endsWith('/ticket-remarks-email')) return ok({ to: [], cc: [], lastChange: null });
    return ok(config);
  }));
}

async function renderPage() {
  const params = Promise.resolve({ slug: 'pladis' });
  await act(async () => {
    render(<ClientConfigPage params={params} />);
    await params;
  });
  await screen.findByRole('heading', { name: 'Pladis' });
}

const realLocation = window.location;
beforeEach(() => {
  vi.clearAllMocks();
  roleRef.current = 'GIFSY_ADMIN';
  assumeTenant.mockResolvedValue({ brandName: 'Pladis' });
  Object.defineProperty(window, 'location', { configurable: true, value: { href: 'http://x/gifsy/clients/pladis' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

describe('Gifsy client page — Scratch-card setup button', () => {
  it('SB1: hidden when the scratch-cards module is off', async () => {
    stubFetch(baseConfig(false));
    await renderPage();
    expect(screen.queryByTestId('client-scratch-setup')).toBeNull();
  });

  it('SB2: shown when on; click assumes this client then full-page-loads /scratch/setup', async () => {
    stubFetch(baseConfig(true));
    await renderPage();
    const btn = screen.getByRole('button', { name: 'Scratch-card setup' });
    await act(async () => { fireEvent.click(btn); });
    expect(assumeTenant).toHaveBeenCalledTimes(1);
    expect(assumeTenant).toHaveBeenCalledWith('pladis');
    expect(window.location.href).toBe('/scratch/setup');
  });

  it('SB3: a refused switch shows the message plainly and stays on the page', async () => {
    assumeTenant.mockRejectedValue(new Error('You do not have access to this brand.'));
    stubFetch(baseConfig(true));
    await renderPage();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Scratch-card setup' })); });
    expect(await screen.findByTestId('client-scratch-setup-error')).toHaveTextContent('You do not have access to this brand.');
    expect(window.location.href).toBe('http://x/gifsy/clients/pladis');
    expect(screen.getByRole('button', { name: 'Scratch-card setup' })).not.toBeDisabled();
  });

  it('SB4: GIFSY_STAFF never sees the button, even with scratch cards on', async () => {
    roleRef.current = 'GIFSY_STAFF';
    stubFetch(baseConfig(true));
    await renderPage();
    expect(screen.queryByTestId('client-scratch-setup')).toBeNull();
    expect(assumeTenant).not.toHaveBeenCalled();
  });

  it('SB5: unsaved notification edits disable it with the hint; no switch; reverting re-enables', async () => {
    // The real jsdom location: the leave-page guard pushes a history entry for the current URL.
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    const hrefBefore = window.location.href;
    stubFetch(baseConfig(true));
    await renderPage();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Notifications' })); });
    await screen.findByTestId('row-POINTS_CREDITED');
    const block = screen.getByTestId('legacy-template-ids').parentElement as HTMLElement;
    await act(async () => { fireEvent.click(within(block).getByRole('button', { name: /Edit/ })); });
    const smsInput = within(screen.getByTestId('legacy-template-ids').parentElement as HTMLElement)
      .getAllByRole('textbox').find((i) => (i as HTMLInputElement).value === 'SMS001') as HTMLInputElement;
    fireEvent.change(smsInput, { target: { value: 'NEWSMS' } });
    await screen.findByTestId('notifications-unsaved');

    const btn = screen.getByRole('button', { name: 'Scratch-card setup' });
    expect(btn).toBeDisabled();
    expect(screen.getByTestId('client-scratch-setup-unsaved')).toHaveTextContent('Save or discard your changes first.');
    expect(btn).toHaveAccessibleDescription('Save or discard your changes first.');
    await act(async () => { fireEvent.click(btn); });
    expect(assumeTenant).not.toHaveBeenCalled();
    expect(window.location.href).toBe(hrefBefore);

    fireEvent.change(smsInput, { target: { value: 'SMS001' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Scratch-card setup' })).not.toBeDisabled());
    expect(screen.queryByTestId('client-scratch-setup-unsaved')).toBeNull();
  });
});

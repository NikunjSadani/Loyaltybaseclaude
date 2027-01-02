/// <reference types="vitest/globals" />
/**
 * Client-detail "Feature Flags" editor — REAL persistence via
 * PATCH /api/gifsy/clients/:slug (GIFSY_ADMIN + tenancy:write). Each flag is a live
 * toggle; the backend MERGES one key at a time and the page folds the authoritative
 * features blob back into local state.
 *
 * FF1: toggling an OFF flag PATCHes { features: { <key>: true } } and flips the switch on
 * FF2: a failed PATCH leaves the switch OFF and surfaces the error (no optimistic desync)
 */

import React, { act } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/auth-client', () => ({ getToken: () => null, getStoredUser: () => null }));
vi.mock('@/components/admin/outlet-type-config-section', () => ({
  OutletTypeConfigSection: () => <div data-testid="outlet-type-config-stub" />,
}));

import ClientConfigPage from '../page';

const CONFIG = {
  slug: 'bajaj',
  internalName: 'Bajaj Consumer Care Ltd',
  status: 'ACTIVE',
  onboardedAt: '2026-10-13',
  branding: {
    displayName: 'Bajaj', primaryColor: '#16a34a', logoUrl: '/logo.png', faviconUrl: '/favicon.ico',
    supportEmail: 'help@bajaj.co', supportPhone: '9000000000', productBrands: ['BrandA'],
  },
  features: {
    visibilityInvoiceModule: false, kycApprovalFlow: true, campaignEnrollmentForm: false,
    salesTeamApp: false, walletModule: false, referralModule: false,
    selfEnrollmentAllowed: false, nonKycOutletCampaigns: false, multiLevelApproval: false,
    rbacEnforcement: false, hubbleVoucherEnabled: false,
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
    bankIfsc: 'IFSC1', bankBranch: 'branch', invoicePrefix: 'TGSL-BJ', sacCode: 'SAC1',
  },
  wallet: { defaultHoldingPeriodDays: 7, pointsExpiryDays: null, minRedemptionAmount: 100, redemptionModes: ['UPI'], pointsToRupeeRatio: 1 },
};

function mockFetch(patchImpl: (url: string, init: RequestInit) => unknown) {
  return vi.fn((url: string, init?: RequestInit) => {
    if (!init || init.method !== 'PATCH') {
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, data: CONFIG }) });
    }
    return Promise.resolve(patchImpl(url, init));
  });
}

const params = Promise.resolve({ slug: 'bajaj' });

async function renderPage() {
  await act(async () => {
    render(<ClientConfigPage params={params} />);
    await params;
  });
}

describe('Feature Flags editor (real PATCH persistence)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('FF1: toggling Hubble ON PATCHes { features: { hubbleVoucherEnabled: true } } and flips the switch', async () => {
    const patchSpy = vi.fn();
    vi.stubGlobal('fetch', mockFetch((url, init) => {
      patchSpy(url, JSON.parse(init.body as string));
      return {
        status: 200, ok: true,
        json: async () => ({
          success: true,
          // FAITHFUL to the real backend: the PATCH projection may NOT echo every key.
          // This response deliberately OMITS hubbleVoucherEnabled — the switch must still
          // flip ON because the FE trusts the SUBMITTED patch last (guards the money-path bug).
          data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { visibilityInvoiceModule: false, kycApprovalFlow: true, walletModule: false, salesTeamApp: false, referralModule: false } },
        }),
      };
    }));

    await renderPage();
    const toggle = await screen.findByRole('switch', { name: 'Enable Hubble Voucher Auto-Issue' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);

    await waitFor(() => expect(patchSpy).toHaveBeenCalled());
    const [url, body] = patchSpy.mock.calls[0];
    expect(url).toBe('/api/gifsy/clients/bajaj');
    expect(body).toEqual({ features: { hubbleVoucherEnabled: true } });
    // Switch reflects the persisted state (label flips to "Disable …").
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Disable Hubble Voucher Auto-Issue' })).toHaveAttribute('aria-checked', 'true');
    });
  });

  it('FF2: a failed PATCH leaves the switch OFF and surfaces the error', async () => {
    vi.stubGlobal('fetch', mockFetch(() => ({
      status: 400, ok: false,
      json: async () => ({ success: false, error: 'Feature update rejected' }),
    })));

    await renderPage();
    const toggle = await screen.findByRole('switch', { name: 'Enable Hubble Voucher Auto-Issue' });
    fireEvent.click(toggle);

    // The error surfaces INSIDE the Feature Flags section (next to the toggles), not only
    // in the far-away settings banner at the top of the page.
    await waitFor(() => {
      expect(screen.getByTestId('feature-flags-error')).toBeInTheDocument();
    });
    // No optimistic desync — the switch stays OFF because local state never changed.
    expect(await screen.findByRole('switch', { name: 'Enable Hubble Voucher Auto-Issue' })).toHaveAttribute('aria-checked', 'false');
  });

  it('FF3 (M1): the server\'s reason is shown next to the toggle (Sales Import refused: no background processor here)', async () => {
    const MSG = "Sales Import can't be switched on here yet: the background processor isn't set up in this environment.";
    vi.stubGlobal('fetch', mockFetch(() => ({
      status: 400, ok: false,
      json: async () => ({ success: false, error: MSG }),
    })));

    await renderPage();
    const toggle = await screen.findByRole('switch', { name: 'Enable Sales Import (DMS file)' });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(screen.getByTestId('feature-flags-error')).toHaveTextContent(MSG);
    });
    expect(await screen.findByRole('switch', { name: 'Enable Sales Import (DMS file)' })).toHaveAttribute('aria-checked', 'false');
  });

  // F5 (owner-approved platform-wide 2026-11-30): the module toggles are exactly the pre-existing 17, in the same
  // order, followed by the two scratch switches and the two wheel switches — all OFF for a tenant whose blob lacks the keys.
  it('FF4: existing tenant renders the same module toggles in the same order + the scratch and wheel switches OFF at the end', async () => {
    vi.stubGlobal('fetch', mockFetch(() => ({ status: 200, ok: true, json: async () => ({ success: true, data: {} }) })));
    await renderPage();
    await screen.findByRole('switch', { name: 'Enable Hubble Voucher Auto-Issue' });
    const labels = screen
      .getAllByRole('switch')
      .map((s) => s.getAttribute('aria-label') ?? '')
      .filter((l) => /^(Enable|Disable) /.test(l));
    expect(labels).toEqual([
      'Enable Invoice Module', 'Disable KYC Approval Flow', // CONFIG has kycApprovalFlow ON
      'Enable Enrollment Forms', 'Enable Sales Team App', 'Enable Wallet Module', 'Enable Referral Module',
      'Enable Self-Enrollment', 'Enable Non-KYC Campaigns', 'Enable Multi-Level Approval', 'Enable RBAC Enforcement',
      'Enable Hubble Voucher Auto-Issue', 'Enable RLP/BSC Sales Toggle', 'Enable Catalogue MRP Slash',
      'Enable Partner Dashboard V2 (Trade)', 'Enable Capture bank/UPI at redemption', 'Enable Help & videos',
      'Enable Wallet: "Incl. Activation" (wholesalers)', "Enable This month's offers", 'Enable Sales Import (DMS file)',
      'Enable Scratch cards module', 'Enable Scratch-only client',
      'Enable Spin the Wheel module', 'Enable Wheel-only client',
    ]);
    expect(screen.getByRole('switch', { name: 'Enable Scratch cards module' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('switch', { name: 'Enable Scratch-only client' })).toHaveAttribute('aria-checked', 'false');
  });

  it('FF5: toggling Scratch cards module ON PATCHes exactly { features: { scratchCards: true } }', async () => {
    const patchSpy = vi.fn();
    vi.stubGlobal('fetch', mockFetch((url, init) => {
      patchSpy(url, JSON.parse(init.body as string));
      return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { scratchCards: true, scratchOnly: false } } }) };
    }));
    await renderPage();
    fireEvent.click(await screen.findByRole('switch', { name: 'Enable Scratch cards module' }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());
    expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchCards: true } });
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Disable Scratch cards module' })).toHaveAttribute('aria-checked', 'true');
    });
    expect(screen.getByRole('switch', { name: 'Enable Scratch-only client' })).toHaveAttribute('aria-checked', 'false');
  });

  it('FF6: Scratch-only refused by the server (module OFF) → reason shown, switch stays OFF', async () => {
    const MSG = 'Scratch-only client needs the Scratch cards module ON.';
    vi.stubGlobal('fetch', mockFetch(() => ({ status: 400, ok: false, json: async () => ({ success: false, error: MSG }) })));
    await renderPage();
    fireEvent.click(await screen.findByRole('switch', { name: 'Enable Scratch-only client' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on scratch-only' })); // confirm (FF6b)
    await waitFor(() => {
      expect(screen.getByTestId('feature-flags-error')).toHaveTextContent(MSG);
    });
    expect(screen.getByRole('switch', { name: 'Enable Scratch-only client' })).toHaveAttribute('aria-checked', 'false');
  });

  describe('Spin the Wheel switches', () => {
    const patching = (patchSpy: ReturnType<typeof vi.fn>, reply?: { status: number; error: string }) =>
      mockFetch((url, init) => {
        const body = JSON.parse(init.body as string);
        patchSpy(url, body);
        if (reply) return { status: reply.status, ok: false, json: async () => ({ success: false, error: reply.error }) };
        return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: body.features } }) };
      });

    it('module ON saves at once with exactly { features: { spinWheel: true } }', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', patching(patchSpy));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: 'Enable Spin the Wheel module' }));
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { spinWheel: true } });
      expect(await screen.findByRole('switch', { name: 'Disable Spin the Wheel module' })).toHaveAttribute('aria-checked', 'true');
    });

    it('wheel-only ON asks first: Cancel saves nothing, confirm saves exactly { features: { spinOnly: true } }', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', patching(patchSpy));
      await renderPage();
      const sw = await screen.findByRole('switch', { name: 'Enable Wheel-only client' });
      fireEvent.click(sw);
      expect(await screen.findByTestId('spin-only-confirm')).toHaveTextContent('Wheel-only blocks every screen and API except Spin the Wheel');
      expect(screen.queryByTestId('scratch-only-confirm')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('spin-only-confirm')).not.toBeInTheDocument());
      expect(patchSpy).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('switch', { name: 'Enable Wheel-only client' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on wheel-only' }));
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { spinOnly: true } });
    });

    it('a refusal from the server is shown and the switch stays OFF', async () => {
      const MSG = 'Wheel-only refused.';
      vi.stubGlobal('fetch', patching(vi.fn(), { status: 400, error: MSG }));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: 'Enable Wheel-only client' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on wheel-only' }));
      await waitFor(() => expect(screen.getByTestId('feature-flags-error')).toHaveTextContent(MSG));
      expect(screen.getByRole('switch', { name: 'Enable Wheel-only client' })).toHaveAttribute('aria-checked', 'false');
    });
  });

  // Audit 2026-12-09 (lane 2): switching scratch-only ON now also blocks the brand's staff at the API (ScratchOnlyGuard) —
  // the console asks first. OFF (and every other flag) saves at once, unchanged.
  describe('FF6b: Scratch-only ON asks for confirmation first', () => {
    const SO = 'Scratch-only client';
    const COPY = "Scratch-only blocks every non-scratch screen and API for this brand's staff (Gifsy is never blocked). Turn it on?";
    const withFeatures = (features: Record<string, unknown>, patchSpy: ReturnType<typeof vi.fn>) =>
      vi.fn((url: string, init?: RequestInit) => {
        if (!init || init.method !== 'PATCH') {
          return Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, data: { ...CONFIG, features: { ...CONFIG.features, ...features } } }) });
        }
        const body = JSON.parse(init.body as string);
        patchSpy(url, body);
        return Promise.resolve({
          status: 200, ok: true,
          json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { ...features, ...body.features } } }),
        });
      });

    it('click → dialog with the warning; Cancel → NO PATCH, switch stays OFF', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', withFeatures({ scratchCards: true }, patchSpy));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: `Enable ${SO}` }));
      const dialog = await screen.findByTestId('scratch-only-confirm');
      expect(dialog).toHaveTextContent(COPY);
      expect(screen.getByText('Tenant: Bajaj Consumer Care Ltd')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('scratch-only-confirm')).not.toBeInTheDocument());
      expect(patchSpy).not.toHaveBeenCalled();
      expect(screen.getByRole('switch', { name: `Enable ${SO}` })).toHaveAttribute('aria-checked', 'false');
    });

    it('Confirm → PATCHes exactly { features: { scratchOnly: true } } and the switch flips ON', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', withFeatures({ scratchCards: true }, patchSpy));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: `Enable ${SO}` }));
      expect(patchSpy).not.toHaveBeenCalled(); // nothing saved before the confirm
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on scratch-only' }));
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchOnly: true } });
      await waitFor(() => expect(screen.getByRole('switch', { name: `Disable ${SO}` })).toHaveAttribute('aria-checked', 'true'));
    });

    it('M-d: Escape closes the dialog — NO PATCH, switch stays OFF', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', withFeatures({ scratchCards: true }, patchSpy));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: `Enable ${SO}` }));
      const dialog = await screen.findByTestId('scratch-only-confirm');
      fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('scratch-only-confirm')).not.toBeInTheDocument());
      expect(patchSpy).not.toHaveBeenCalled();
      expect(screen.getByRole('switch', { name: `Enable ${SO}` })).toHaveAttribute('aria-checked', 'false');
    });

    it('M-c: the switch description says every other screen AND API is blocked (Gifsy never)', async () => {
      vi.stubGlobal('fetch', withFeatures({ scratchCards: true }, vi.fn()));
      await renderPage();
      await screen.findByRole('switch', { name: `Enable ${SO}` });
      expect(
        screen.getByText(/^Staff can use only scratch cards; every other screen and API is blocked \(Gifsy is never blocked\)\./),
      ).toBeInTheDocument();
    });

    it('switching scratch-only OFF saves at once — no dialog', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal('fetch', withFeatures({ scratchCards: true, scratchOnly: true }, patchSpy));
      await renderPage();
      fireEvent.click(await screen.findByRole('switch', { name: `Disable ${SO}` }));
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchOnly: false } });
      expect(screen.queryByTestId('scratch-only-confirm')).not.toBeInTheDocument();
    });
  });

  // Owner 2026-12-07: "Hide the tier from reps and outlets" — a per-client scratch sub-switch, Gifsy-only (this console).
  describe('FF7: "Hide the tier from reps and outlets" (scratch sub-switch)', () => {
    const HIDE = 'Hide the tier from reps and outlets';
    const withScratch = (features: Record<string, unknown>, patchImpl: (url: string, init: RequestInit) => unknown) =>
      vi.fn((url: string, init?: RequestInit) => {
        if (!init || init.method !== 'PATCH') {
          return Promise.resolve({ status: 200, ok: true, json: async () => ({ success: true, data: { ...CONFIG, features: { ...CONFIG.features, ...features } } }) });
        }
        return Promise.resolve(patchImpl(url, init));
      });

    it('not offered while the scratch module is OFF (every non-scratch tenant)', async () => {
      vi.stubGlobal('fetch', mockFetch(() => ({ status: 200, ok: true, json: async () => ({ success: true, data: {} }) })));
      await renderPage();
      await screen.findByRole('switch', { name: 'Enable Scratch cards module' });
      expect(screen.queryByRole('switch', { name: `Enable ${HIDE}` })).toBeNull();
      expect(screen.queryByText(HIDE)).toBeNull();
    });

    it('module ON: shown OFF (absent key), indented under the module; toggling PATCHes exactly { features: { scratchHideTier: true } }', async () => {
      const patchSpy = vi.fn();
      vi.stubGlobal(
        'fetch',
        withScratch({ scratchCards: true }, (url, init) => {
          patchSpy(url, JSON.parse(init.body as string));
          return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { scratchCards: true, scratchHideTier: true } } }) };
        }),
      );
      await renderPage();
      const sw = await screen.findByRole('switch', { name: `Enable ${HIDE}` });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByTestId('scratch-sub-switch-scratchHideTier').className).toMatch(/ml-6/);
      fireEvent.click(sw);
      await waitFor(() => expect(patchSpy).toHaveBeenCalled());
      expect(patchSpy.mock.calls[0][0]).toMatch(/\/api\/gifsy\/clients\/bajaj$/);
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchHideTier: true } });
      await waitFor(() => expect(screen.getByRole('switch', { name: `Disable ${HIDE}` })).toHaveAttribute('aria-checked', 'true'));
    });

    it('Outlet beats + ISR mapping: a second scratch sub-switch, OFF by default, PATCHes only its own key', async () => {
      const MAP = 'Outlet beats + ISR mapping';
      const patchSpy = vi.fn();
      vi.stubGlobal(
        'fetch',
        withScratch({ scratchCards: true }, (url, init) => {
          patchSpy(url, JSON.parse(init.body as string));
          return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { scratchCards: true, scratchOutletMapping: true } } }) };
        }),
      );
      await renderPage();
      const sw = await screen.findByRole('switch', { name: `Enable ${MAP}` });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByTestId('scratch-sub-switch-scratchOutletMapping').className).toMatch(/ml-6/);
      fireEvent.click(sw);
      await waitFor(() => expect(patchSpy).toHaveBeenCalled());
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchOutletMapping: true } });
    });

    it('One redemption per outlet per campaign (owner 2026-12-15): a scratch sub-switch, hidden while the module is OFF, OFF by default, PATCHes only its own key', async () => {
      const ONCE = 'One redemption per outlet per campaign';
      const patchSpy = vi.fn();
      vi.stubGlobal(
        'fetch',
        withScratch({ scratchCards: true }, (url, init) => {
          patchSpy(url, JSON.parse(init.body as string));
          return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { scratchCards: true, scratchOneRedemptionPerOutlet: true } } }) };
        }),
      );
      await renderPage();
      const sw = await screen.findByRole('switch', { name: `Enable ${ONCE}` });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText('An outlet (by outlet ID, or by name + beat when it has no ID) can be given cards only once in each campaign.')).toBeInTheDocument();
      expect(screen.getByTestId('scratch-sub-switch-scratchOneRedemptionPerOutlet').className).toMatch(/ml-6/);
      fireEvent.click(sw);
      await waitFor(() => expect(patchSpy).toHaveBeenCalled());
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchOneRedemptionPerOutlet: true } });
      await waitFor(() => expect(screen.getByRole('switch', { name: `Disable ${ONCE}` })).toHaveAttribute('aria-checked', 'true'));
    });

    it('Outlet name is free text (owner 2026-12-16): a scratch sub-switch, OFF by default, plain help text, PATCHes only its own key', async () => {
      const FREE = 'Outlet name is free text (no character rules)';
      const patchSpy = vi.fn();
      vi.stubGlobal(
        'fetch',
        withScratch({ scratchCards: true }, (url, init) => {
          patchSpy(url, JSON.parse(init.body as string));
          return { status: 200, ok: true, json: async () => ({ success: true, data: { id: '1', internalName: CONFIG.internalName, status: 'ACTIVE', features: { scratchCards: true, scratchFreeOutletName: true } } }) };
        }),
      );
      await renderPage();
      const sw = await screen.findByRole('switch', { name: `Enable ${FREE}` });
      expect(sw).toHaveAttribute('aria-checked', 'false');
      const help = screen.getByText(/an outlet name can contain any characters/);
      expect(help.textContent).toMatch(/Line breaks, tabs and invisible characters are still removed/);
      expect(help.textContent).toMatch(/Up to 100 characters\./);
      expect(screen.getByTestId('scratch-sub-switch-scratchFreeOutletName').className).toMatch(/ml-6/);
      fireEvent.click(sw);
      await waitFor(() => expect(patchSpy).toHaveBeenCalled());
      expect(patchSpy.mock.calls[0][1]).toEqual({ features: { scratchFreeOutletName: true } });
      await waitFor(() => expect(screen.getByRole('switch', { name: `Disable ${FREE}` })).toHaveAttribute('aria-checked', 'true'));
    });

    it('Outlet name is free text: not offered while the scratch module is OFF', async () => {
      vi.stubGlobal('fetch', mockFetch(() => ({ status: 200, ok: true, json: async () => ({ success: true, data: {} }) })));
      await renderPage();
      await screen.findByRole('switch', { name: 'Enable Scratch cards module' });
      expect(screen.queryByText('Outlet name is free text (no character rules)')).toBeNull();
    });

    it('One redemption per outlet per campaign: not offered while the scratch module is OFF', async () => {
      vi.stubGlobal('fetch', mockFetch(() => ({ status: 200, ok: true, json: async () => ({ success: true, data: {} }) })));
      await renderPage();
      await screen.findByRole('switch', { name: 'Enable Scratch cards module' });
      expect(screen.queryByText('One redemption per outlet per campaign')).toBeNull();
    });
  });
});

/// <reference types="vitest/globals" />
/**
 * PDB — Partner Dashboard page real-data wiring
 *
 * PDB1: dashboard renders after loading resolves (smoke test)
 * PDB2: fetch IS called to /api/partner/targets for real KPI data
 * PDB3: graceful fallback — dashboard shown when fetch fails (honest empty state)
 * PDB4: hero shows the REAL aggregated primary-KPI target (summed across outlets)
 *       and the REAL wallet points — NOT the old demo numbers (800 / 4250).
 */

import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({
    href, children, ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

vi.mock('@/components/charts/achievement-chart', () => ({
  AchievementChart: () => <div data-testid="achievement-chart" />,
}));

vi.mock('@/lib/banner', () => ({
  fetchBanners:             () => Promise.resolve({ banners: [], popups: [] }),
  saveBanners:              () => undefined,
  savePopups:               () => undefined,
  loadBanners:              () => [],
  getActiveBanners:         () => [],
  getActiveBannersFromList: () => [],
  getActivePopup:           () => null,
  shouldShowPopup:          () => false,
  markPopupSeen:            () => undefined,
  getBgStyle:               () => ({}),
  safeCtaUrl: (u?: string) => (u && /^https?:\/\//.test(u) ? u : null),
  toEmbedUrl:               (u: string) => u,
}));

import PartnerDashboardPage from '../page';
import { formatLastUpdated } from '@/lib/sales-upload-utils';

/** Builds a fetch stub routing /api/partner/targets, /api/partner/me and /api/auth/me. */
function stubFetch({
  targets,
  me,
  partnerMeOutletType,
  targetsReject = false,
}: {
  targets?: unknown;
  me?: unknown;
  /** AUTHORITATIVE outlet type served by /api/partner/me (usePartnerIdentity) — drives the hero. */
  partnerMeOutletType?: string | null;
  targetsReject?: boolean;
}) {
  return vi.fn((url: string) => {
    if (url.includes('/api/partner/targets')) {
      if (targetsReject) return Promise.reject(new Error('Network error'));
      return Promise.resolve({ ok: true, json: () => Promise.resolve(targets) });
    }
    // usePartnerIdentity() — the authoritative outlet type the hero now keys off.
    if (url.includes('/api/partner/me')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { outletType: partnerMeOutletType ?? null } }),
      });
    }
    if (url.includes('/api/auth/me')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(me) });
    }
    // banners etc.
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ banners: [], popups: [] }) });
  });
}

const EMPTY_TARGETS = { success: true, data: { period: '2026-06', outlets: [] } };
const EMPTY_ME      = { success: true, data: { user: { channelPartner: { wallets: [] } } } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('PDB — Partner Dashboard real-data wiring', () => {

  it('PDB1: dashboard renders after loading resolves', async () => {
    vi.stubGlobal('fetch', stubFetch({ targets: EMPTY_TARGETS, me: EMPTY_ME }));

    render(<PartnerDashboardPage />);
    expect(await screen.findByText('My Targets')).toBeInTheDocument();
  });

  it('PDB2: fetch IS called to /api/partner/targets for real KPI data', async () => {
    const mockFetch = stubFetch({ targets: EMPTY_TARGETS, me: EMPTY_ME });
    vi.stubGlobal('fetch', mockFetch);

    render(<PartnerDashboardPage />);
    expect(await screen.findByText('My Targets')).toBeInTheDocument();

    const calls = mockFetch.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(calls.some((url: string) => url.includes('/api/partner/targets'))).toBe(true);
  });

  it('PDB3: graceful fallback — dashboard renders when fetch fails', async () => {
    vi.stubGlobal('fetch', stubFetch({ targetsReject: true, me: EMPTY_ME }));

    render(<PartnerDashboardPage />);
    expect(await screen.findByText('My Targets')).toBeInTheDocument();
  });

  it('PDB4: hero shows REAL aggregated primary-KPI target + REAL wallet points', async () => {
    // Two WHOLESALER outlets, each with a primary KPI target 400 / achieved 200
    // → aggregated target 800, achieved 400 (50%). Wallet redeemablePoints = 1234.
    const targets = {
      success: true,
      data: {
        period: '2026-06',
        outlets: [
          {
            outletCode: 'WS-1', outletName: 'Outlet 1', outletType: 'WHOLESALER',
            kpis: [{ code: 'SV', name: 'Secondary Volume', target: 400, achieved: 200, pace: null, unit: 'cases', isPrimary: true }],
          },
          {
            outletCode: 'WS-2', outletName: 'Outlet 2', outletType: 'WHOLESALER',
            kpis: [{ code: 'SV', name: 'Secondary Volume', target: 400, achieved: 200, pace: null, unit: 'cases', isPrimary: true }],
          },
        ],
      },
    };
    const me = {
      success: true,
      data: { user: { channelPartner: { wallets: [{ redeemablePoints: 1234 }] } } },
    };
    // Hero is now keyed off /partner/me (authoritative), not the targets outletType.
    vi.stubGlobal('fetch', stubFetch({ targets, me, partnerMeOutletType: 'WHOLESALER' }));

    render(<PartnerDashboardPage />);

    // Summed target (800) appears, summed achieved + percentage shown.
    expect(await screen.findByText(/of 800 cases/)).toBeInTheDocument();
    expect(await screen.findByText('50%')).toBeInTheDocument();

    // REAL wallet points (1,234) — NOT the old demo 4,250.
    expect(await screen.findByText('1,234')).toBeInTheDocument();
    expect(screen.queryByText('4,250')).not.toBeInTheDocument();
  });

  // F27: the date comes from the server, in every hero variant; no date from the server → no label.
  it.each(['WHOLESALER', 'SSS', 'SSS_TOT'])('PDB5: %s hero shows the server\'s "Last updated" date', async (outletType) => {
    const figuresUpdatedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
    vi.stubGlobal('fetch', stubFetch({
      targets: { success: true, data: { ...EMPTY_TARGETS.data, figuresUpdatedAt } }, me: EMPTY_ME, partnerMeOutletType: outletType,
    }));
    render(<PartnerDashboardPage />);
    expect(await screen.findByText(formatLastUpdated(figuresUpdatedAt))).toBeInTheDocument();
  });

  it.each([null, undefined])('PDB6: no label when the server gives no date (%s)', async (figuresUpdatedAt) => {
    vi.stubGlobal('fetch', stubFetch({
      targets: { success: true, data: { ...EMPTY_TARGETS.data, figuresUpdatedAt } }, me: EMPTY_ME, partnerMeOutletType: 'WHOLESALER',
    }));
    render(<PartnerDashboardPage />);
    expect(await screen.findByText('My Targets')).toBeInTheDocument();
    expect(screen.queryByText(/Last updated/)).not.toBeInTheDocument();
  });
});

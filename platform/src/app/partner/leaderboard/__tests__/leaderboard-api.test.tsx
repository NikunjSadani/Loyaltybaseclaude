/// <reference types="vitest/globals" />
/**
 * LB — Partner Leaderboard page API wiring
 *
 * LB2: renders API partner name after fetch resolves
 * LB5: rows are re-ranked by primaryKpiValue descending (ported from the retired
 *      primary-kpi-ranking V2), regardless of the API's row order
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

// Leaderboard is opt-in per tenant; features now come from the authenticated
// /partner/me endpoint via useTenantFeatures (§A-DOMAIN "P5"). These API tests
// always render with showLeaderboard=true, resolved (loading=false).
vi.mock('@/lib/tenant-features', () => ({
  useTenantFeatures: () => ({
    features: {
      walletModule: true,
      partnerApp: {
        showSchemes: true, showInvoices: true, showWallet: true,
        showTeam: true, showLeaderboard: true,
      },
    },
    loading: false,
  }),
}));

import LeaderboardPage from '../page';

afterEach(() => { vi.unstubAllGlobals(); });

describe('LB — Leaderboard API wiring', () => {
  it('LB2: renders API partner name after fetch resolves', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          success: true,
          data: {
            leaderboard: [
              { rank: 1, partnerId: 'p1', partnerName: 'API Partner One', score: 99999, rankChange: 1 },
              { rank: 2, partnerId: 'p2', partnerName: 'API Partner Two',  score: 88888, rankChange: 0 },
            ],
            pagination: { page: 1, limit: 50, total: 2, pages: 1 },
          },
        }),
    }));
    render(<LeaderboardPage />);
    // API data should appear once fetch resolves (may appear in podium + list)
    const matches = await screen.findAllByText('API Partner One');
    expect(matches.length).toBeGreaterThan(0);
  });

  it('round-9 #8: the score is formatted by the API unit — ₹ whole for SALES_VALUE, 1 decimal for growth %', async () => {
    const payload = (unit: string | null, score: number) => ({ ok: true, json: () => Promise.resolve({ success: true, data: {
      leaderboard: [{ rank: 1, partnerId: 'p1', partnerName: 'Solo Partner', score, rankChange: 0 }], unit,
      pagination: { page: 1, limit: 50, total: 1, pages: 1 } } }) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(payload('INR', 123456.78)));
    const { unmount } = render(<LeaderboardPage />);
    await screen.findAllByText('Solo Partner');
    expect(screen.getAllByText('₹1,23,456').length).toBeGreaterThan(0);
    unmount();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(payload('%', 12.37)));
    const r2 = render(<LeaderboardPage />);
    await screen.findAllByText('Solo Partner');
    expect(screen.getAllByText('12.3%').length).toBeGreaterThan(0);
    r2.unmount();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(payload(null, 99.9)));
    render(<LeaderboardPage />);
    await screen.findAllByText('Solo Partner');
    expect(screen.getAllByText('99').length).toBeGreaterThan(0); // bare count → whole, rounded down
  });

  it('round-11 F-D: a null score stays null — shown "—" and ranked LAST, never Number(null) = 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: {
      leaderboard: [
        { rank: 1, partnerId: 'p1', partnerName: 'No Score Shop', score: null, rankChange: 0 },
        { rank: 2, partnerId: 'p2', partnerName: 'Negative Shop', score: -5, rankChange: 0 },
      ], unit: null, pagination: { page: 1, limit: 50, total: 2, pages: 1 } } }) }));
    render(<LeaderboardPage />);
    await screen.findAllByText('No Score Shop');
    const values = screen.getAllByTestId('lb-kpi-value').map((e) => e.textContent);
    expect(values).toEqual(['-5', '—']); // -5 ranks above the null score; the null reads "—", not "0"
  });

  it('LB5: rows are sorted by primaryKpiValue descending, whatever the API row order', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: {
      leaderboard: [
        { rank: 1, partnerId: 'p1', partnerName: 'Low Shop',  score: 50,  rankChange: 0 },
        { rank: 2, partnerId: 'p2', partnerName: 'High Shop', score: 300, rankChange: 0 },
        { rank: 3, partnerId: 'p3', partnerName: 'Mid Shop',  score: 120, rankChange: 0 },
      ], unit: null, pagination: { page: 1, limit: 50, total: 3, pages: 1 } } }) }));
    render(<LeaderboardPage />);
    await screen.findAllByText('High Shop');
    const values = screen.getAllByTestId('lb-kpi-value').map((e) => e.textContent);
    expect(values).toEqual(['300', '120', '50']);
    // The full-list rows follow the same order (rank 1 = highest value).
    const rowNames = screen.getAllByTestId('lb-row').map((r) => r.querySelector('p')?.textContent);
    expect(rowNames).toEqual(['High Shop', 'Mid Shop', 'Low Shop']);
  });
});

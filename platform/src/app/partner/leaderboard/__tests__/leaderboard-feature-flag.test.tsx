/// <reference types="vitest/globals" />
/**
 * PLF — Leaderboard feature-flag gate (multi-tenant)
 *
 * PLF1: when showLeaderboard=false (Deoleo), page renders "not available" — no leaderboard content
 * PLF3: fetch is NOT called when showLeaderboard=false (no wasted API call)
 * (flag-on rendering after fetch is covered by leaderboard-api.test.tsx LB2)
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { useTenantFeatures } from '@/lib/tenant-features';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

// Features now come from the authenticated /partner/me endpoint via useTenantFeatures
// (§A-DOMAIN "P5"), not the in-code registry (useClientConfig).
vi.mock('@/lib/tenant-features', () => ({
  useTenantFeatures: vi.fn(),
}));

import LeaderboardPage from '../page';

/** Minimal features stub — only the fields the page actually reads (resolved). */
function makeFeatures(showLeaderboard: boolean) {
  return {
    features: {
      walletModule: true,
      partnerApp: {
        showSchemes: true,
        showInvoices: true,
        showWallet: true,
        showTeam: true,
        showLeaderboard,
      },
    },
    loading: false,
  };
}

beforeEach(() => {
  vi.mocked(useTenantFeatures).mockReturnValue(makeFeatures(true) as ReturnType<typeof useTenantFeatures>);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => new Promise(() => {}), // never resolves — prevents async state updates
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('PLF — Leaderboard feature-flag gate', () => {

  it('PLF1: when showLeaderboard=false, page shows "not available" — no leaderboard rendered', () => {
    vi.mocked(useTenantFeatures).mockReturnValue(makeFeatures(false) as ReturnType<typeof useTenantFeatures>);
    render(<LeaderboardPage />);
    // Must show a "not available" / "feature disabled" message
    expect(screen.getByText(/not available/i)).toBeInTheDocument();
    // Must NOT render leaderboard rankings content (kpi labels / scores)
    expect(screen.queryByTestId('lb-kpi-label')).not.toBeInTheDocument();
    // Rankings list heading must not appear
    expect(screen.queryByText(/all rankings/i)).not.toBeInTheDocument();
  });

  it('PLF3: fetch is NOT called when showLeaderboard=false (no wasted API call)', () => {
    vi.mocked(useTenantFeatures).mockReturnValue(makeFeatures(false) as ReturnType<typeof useTenantFeatures>);
    const mockFetch = vi.mocked(global.fetch);
    render(<LeaderboardPage />);
    // fetch should not have been triggered — page bails out before useEffect runs
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

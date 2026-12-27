/// <reference types="vitest/globals" />
/**
 * Sales layout — scratch-card landing (design §7.3 M1, owner D25-1 + OQ-16). REAL useScratchLanding hook; the
 * network is a stubbed global fetch (the same route the layout's /api/sales/me read takes).
 *   - flag-less tenant (Deoleo/Bajaj): bottom nav AND page hidden ("Loading…") only until /api/scratch/landing answers
 *     false/false (Lane B #3), then the usual nav + page; /api/sales/me still read exactly once;
 *   - scratch-only tenant: router.replace('/scratch/home'), never the loyalty nav or page;
 *   - landing read keeps failing → Retry screen instead of nav + page (everyone); Retry recovers.
 * Run: npx vitest run src/app/sales/__tests__/layout-scratch-landing.test.tsx
 */
import React from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const replaceSpy = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: replaceSpy }), usePathname: () => '/sales/dashboard' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@/components/auth/require-auth', () => ({ RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/layout/nav-bottom', () => ({
  NavBottom: ({ items }: { items: { label: string }[] }) => <nav data-testid="bottom-nav">{items.map((i) => i.label).join(',')}</nav>,
}));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/lib/auth-client', () => ({
  logout: vi.fn(),
  PORTAL_ROLES: { sales: ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'] },
  getStoredUser: () => ({ role: 'SALES_SO', name: 'Ravi' }),
}));

import SalesLayout from '../layout';

type Landing = Record<string, unknown> | 'fail';
let landing: Landing = { scratchCards: false, scratchOnly: false };
const fetchMock = vi.fn();

function respond(url: string) {
  if (url === '/api/scratch/landing') {
    if (landing === 'fail') return Promise.resolve({ ok: false, status: 503, statusText: 'Service Unavailable', text: () => Promise.resolve('') });
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true, data: landing })) });
  }
  const body = JSON.stringify({ success: true, data: { name: 'Ravi', employeeCode: 'E1', features: {} } });
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(body)), text: () => Promise.resolve(body) });
}

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <SalesLayout><div data-testid="page">loyalty page</div></SalesLayout>;
const calls = (u: string) => fetchMock.mock.calls.filter((c) => String(c[0]) === u).length;

beforeEach(() => {
  vi.useFakeTimers();
  replaceSpy.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation((u: unknown) => respond(String(u)));
  vi.stubGlobal('fetch', fetchMock);
  landing = { scratchCards: false, scratchOnly: false };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('Sales layout — scratch landing', () => {
  it('flag-less tenant (Deoleo/Bajaj): nav AND page hidden until the answer, then the usual nav + page; no redirect', async () => {
    render(page());
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-landing-pending')).toBeInTheDocument();
    await flush();
    expect(screen.queryByTestId('scratch-landing-pending')).not.toBeInTheDocument();
    expect(screen.getByTestId('bottom-nav').textContent).toMatch(/^Dashboard,KYC,(Outlets|Team),Ranks,Support$/); // the existing role-based nav, unchanged
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(calls('/api/scratch/landing')).toBe(1);
    expect(calls('/api/sales/me')).toBe(1);
  });

  it('a slow landing answer: only "Loading…" — the page never renders before it', async () => {
    fetchMock.mockImplementation((u: unknown) => (String(u) === '/api/scratch/landing' ? new Promise(() => {}) : respond(String(u))));
    render(page());
    await flush();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-landing-pending')).toBeInTheDocument();
  });

  it('scratch-only tenant → /scratch/home; never the loyalty nav or page', async () => {
    landing = { scratchCards: true, scratchOnly: true };
    render(page());
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    await flush();
    expect(replaceSpy).toHaveBeenCalledWith('/scratch/home');
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-redirecting')).toBeInTheDocument();
  });

  it('mixed tenant (scratchCards on only) → usual nav, no scratch entry, no redirect', async () => {
    landing = { scratchCards: true, scratchOnly: false };
    render(page());
    await flush();
    expect(screen.getByTestId('bottom-nav').textContent).toMatch(/^Dashboard,KYC,(Outlets|Team),Ranks,Support$/); // the existing role-based nav, unchanged
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('wheel on (loyalty + wheel) → the usual nav plus "Spin the Wheel" last; no redirect', async () => {
    landing = { scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: false };
    render(page());
    await flush();
    expect(screen.getByTestId('bottom-nav').textContent).toMatch(/^Dashboard,KYC,(Outlets|Team),Ranks,Support,Spin the Wheel$/);
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('wheel-only client → /wheel; never the loyalty nav or page', async () => {
    landing = { scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: true };
    render(page());
    await flush();
    expect(replaceSpy.mock.calls).toEqual([['/wheel']]);
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('wheel-redirecting')).toBeInTheDocument();
  });

  it('scratch-only + wheel → still /scratch/home only', async () => {
    landing = { scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: false };
    render(page());
    await flush();
    expect(replaceSpy.mock.calls).toEqual([['/scratch/home']]);
  });

  it('landing read keeps failing → Retry screen instead of nav + page; Retry recovers', async () => {
    landing = 'fail';
    render(page());
    await flush();
    expect(calls('/api/scratch/landing')).toBe(3);
    expect(screen.getByTestId('scratch-landing-failed')).toHaveTextContent("Couldn't load your workspace");
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    landing = { scratchCards: false, scratchOnly: false };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getByTestId('bottom-nav')).toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });
});

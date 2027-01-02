/// <reference types="vitest/globals" />
/**
 * /wheel staff shell, and the /scratch shell's hand-over to it (SPIN-WHEEL-MODULE-PLAN §9 P3 / P9, §14.6).
 * REAL landing hook and auth roles; the network, the frame components and the Gifsy "assumed?" check are mocked.
 * Run: npx vitest run src/app/wheel/__tests__/wheel-layout.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const replaceSpy = vi.fn();
const router = { replace: replaceSpy, push: vi.fn() };
vi.mock('next/navigation', () => ({ usePathname: () => '/wheel/home', useRouter: () => router }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
const allowedSeen: string[][] = [];
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children, allowedRoles }: { children: React.ReactNode; allowedRoles: string[] }) => {
    allowedSeen.push(allowedRoles);
    return <>{children}</>;
  },
}));
vi.mock('@/components/auth/session-changed-notice', () => ({ SessionChangeGate: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
const roleRef = { current: 'CLIENT_ADMIN' };
const logoutSpy = vi.fn();
vi.mock('@/lib/auth-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth-client')>()),
  logout: () => logoutSpy(),
  getStoredUser: () => ({ role: roleRef.current, name: 'Asha Rao' }),
}));
vi.mock('@/lib/platform/client-config-context', () => ({ useClientConfig: () => ({ slug: 'brand', branding: { displayName: 'Brand' } }) }));
vi.mock('@/lib/platform/app-display-name', () => ({ appDisplayName: () => 'Brand' }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/layout/nav-bottom', () => ({ NavBottom: () => null }));
vi.mock('@/components/layout/sidebar', () => ({
  Sidebar: ({ sections, userRole }: { sections: { items: { label: string }[] }[]; userRole?: string }) => (
    <aside data-testid="sidebar" data-role={userRole}>{sections.flatMap((s) => s.items).map((i) => i.label).join(',')}</aside>
  ),
}));
const gifsyRef: { current: 'yes' | 'no' | 'checking' } = { current: 'no' };
vi.mock('@/app/scratch/_components/scratch-client-picker', () => ({
  useUnassumedGifsy: () => gifsyRef.current,
  ScratchClientPicker: () => <div data-testid="scratch-picker" />,
}));

import WheelLayout from '../layout';
import ScratchLayout from '../../scratch/layout';
import { PORTAL_ROLES } from '@/lib/auth-client';

type Flags = { scratchCards: boolean; scratchOnly: boolean; spinWheel?: boolean; spinOnly?: boolean };
const NONE: Flags = { scratchCards: false, scratchOnly: false, spinWheel: false, spinOnly: false };
const OLD_API: Flags = { scratchCards: false, scratchOnly: false };
const LOYALTY_WHEEL: Flags = { ...NONE, spinWheel: true };
const SCRATCH: Flags = { ...NONE, scratchCards: true };
const SCRATCH_ONLY_WHEEL: Flags = { scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: false };
const WHEEL_ONLY: Flags = { ...NONE, spinWheel: true, spinOnly: true };

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
async function open(Layout: typeof WheelLayout, role: string, flags: Flags | 'fail') {
  roleRef.current = role;
  apiGet.mockImplementation(() => Promise.resolve(flags === 'fail' ? { success: false, error: 'down', status: 503 } : { success: true, data: flags }));
  render(<Layout><div data-testid="page">page</div></Layout>);
  await flush();
}
const pageShown = () => screen.queryByTestId('page') !== null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  allowedSeen.length = 0;
  gifsyRef.current = 'no';
  // /api/scratch/me (scratch shell only): never answers.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('/wheel shell', () => {
  it('is guarded by PORTAL_ROLES.wheel (no GIFSY_STAFF, no partner, no vendor)', async () => {
    await open(WheelLayout, 'CLIENT_ADMIN', LOYALTY_WHEEL);
    expect(allowedSeen[0]).toBe(PORTAL_ROLES.wheel);
    for (const r of ['GIFSY_STAFF', 'SSS', 'WHOLESALER', 'SUB_STOCKIST', 'VENDOR']) expect(PORTAL_ROLES.wheel).not.toContain(r);
  });

  it.each(PORTAL_ROLES.wheel)('%s: the page opens when the wheel is on, and only then', async (role) => {
    await open(WheelLayout, role, LOYALTY_WHEEL);
    expect(pageShown()).toBe(true);
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Home,Results');
    expect(screen.getByTestId('wheel-bottom-nav')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it.each(PORTAL_ROLES.wheel.flatMap((r) => [[r, NONE], [r, OLD_API]] as [string, Flags][]))(
    '%s, wheel off (%j): no page, no menu', async (role, flags) => {
      await open(WheelLayout, role, flags);
      expect(pageShown()).toBe(false);
      expect(screen.getByTestId('sidebar').textContent).toBe('');
      expect(screen.queryByTestId('wheel-bottom-nav')).not.toBeInTheDocument();
      if (role === 'ZONAL_ADMIN') {
        expect(screen.getByTestId('nothing-switched-on')).toHaveTextContent('Nothing is switched on for Brand');
        fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' }).at(-1)!);
        expect(logoutSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(screen.getByRole('alert')).toHaveTextContent('Spin the Wheel is not switched on for Brand');
        expect(screen.getByRole('link', { name: 'Go to your home page' })).toBeInTheDocument();
      }
    });

  it('zonal admin of a scratch client without the wheel → /scratch/home', async () => {
    await open(WheelLayout, 'ZONAL_ADMIN', SCRATCH);
    expect(replaceSpy.mock.calls).toEqual([['/scratch/home']]);
    expect(pageShown()).toBe(false);
  });

  it.each([
    // [role, client, way back]
    ['CLIENT_ADMIN', LOYALTY_WHEEL, '/admin/dashboard'],
    ['SALES_SO', LOYALTY_WHEEL, '/sales/dashboard'],
    ['GIFSY_ADMIN', WHEEL_ONLY, '/admin/dashboard'],
    ['SALES_SO', SCRATCH_ONLY_WHEEL, '/scratch/home'],
    ['ZONAL_ADMIN', SCRATCH_ONLY_WHEEL, '/scratch/home'],
    ['CLIENT_ADMIN', WHEEL_ONLY, null],
    ['SALES_SO', WHEEL_ONLY, null],
    ['ZONAL_ADMIN', LOYALTY_WHEEL, null],
  ] as [string, Flags, string | null][])('%s on %j: way back = %s', async (role, flags, href) => {
    await open(WheelLayout, role, flags);
    expect(pageShown()).toBe(true);
    expect(screen.queryByTestId('wheel-back')?.getAttribute('href') ?? null).toBe(href);
  });

  it('landing read fails → Retry screen, never the page', async () => {
    await open(WheelLayout, 'CLIENT_ADMIN', 'fail');
    expect(screen.getByTestId('scratch-landing-failed')).toBeInTheDocument();
    expect(pageShown()).toBe(false);
  });

  it('Gifsy admin who has not chosen a client is told to choose one', async () => {
    gifsyRef.current = 'yes';
    await open(WheelLayout, 'GIFSY_ADMIN', 'fail');
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a client first');
    expect(screen.getByRole('link', { name: 'Go to clients' })).toHaveAttribute('href', '/gifsy/clients');
  });
});

describe('/scratch shell for a client without scratch cards', () => {
  it.each([
    ['ZONAL_ADMIN', LOYALTY_WHEEL], ['ZONAL_ADMIN', WHEEL_ONLY], ['CLIENT_ADMIN', WHEEL_ONLY], ['MIS_USER', WHEEL_ONLY], ['SALES_SO', WHEEL_ONLY],
  ] as [string, Flags][])('%s on %j → /wheel', async (role, flags) => {
    await open(ScratchLayout, role, flags);
    expect(replaceSpy.mock.calls).toEqual([['/wheel']]);
    expect(pageShown()).toBe(false);
  });

  it.each([NONE, OLD_API])('zonal admin with nothing on (%j): plain screen with sign-out, no redirect', async (flags) => {
    await open(ScratchLayout, 'ZONAL_ADMIN', flags);
    expect(screen.getByTestId('nothing-switched-on')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Go to your home page' })).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['CLIENT_ADMIN', NONE], ['CLIENT_ADMIN', LOYALTY_WHEEL], ['SALES_SO', NONE], ['GIFSY_ADMIN', NONE], ['GIFSY_ADMIN', WHEEL_ONLY],
  ] as [string, Flags][])('%s on %j: the usual "not switched on" card, no redirect', async (role, flags) => {
    await open(ScratchLayout, role, flags);
    expect(screen.getByRole('alert')).toHaveTextContent('Scratch cards are not switched on for Brand');
    expect(screen.getByRole('link', { name: 'Go to your home page' })).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it.each([SCRATCH, SCRATCH_ONLY_WHEEL])('zonal admin of a scratch client (%j) stays in /scratch', async (flags) => {
    await open(ScratchLayout, 'ZONAL_ADMIN', flags);
    expect(pageShown()).toBe(true);
    expect(replaceSpy).not.toHaveBeenCalled();
  });
});

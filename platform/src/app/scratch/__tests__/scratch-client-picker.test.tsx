/// <reference types="vitest/globals" />
/**
 * /scratch shell — the client picker for a Gifsy operator who has not chosen a client (owner-approved 2026-12-14).
 *   CP1: un-assumed GIFSY_ADMIN → picker (heading focused), lists ONLY scratch-on ACTIVE/ONBOARDING clients, no
 *        "Couldn't load your workspace" card;
 *   CP2: picking a client assumes it, then reloads the SAME path + query (full page load);
 *   CP3: the assume refusal (e.g. a GIFSY_STAFF without a grant) is shown plainly, the picker stays;
 *   CP4: no client has scratch cards → a plain "none" message;
 *   CP5: an ASSUMED Gifsy operator whose landing read fails still gets the old Retry card (other errors not masked);
 *   CP5c: a missing / unverifiable token ({brandName:null} without a positive 'unassumed-gifsy') → old Retry card;
 *   CP5d: assumed with an EMPTY display name is still assumed → old Retry card, never the picker;
 *   CP7: the "may belong to another client" line sits under the list;
 *   CP6: a non-Gifsy user whose landing read fails still gets the old Retry card, and the assumed check is never made.
 * Run: npx vitest run src/app/scratch/__tests__/scratch-client-picker.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  usePathname: () => '/scratch/setup/templates/camp-1',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const roleRef = { current: 'GIFSY_ADMIN' };
const assumeTenant = vi.fn();
vi.mock('@/lib/auth-client', async (orig) => {
  const actual = await orig<typeof import('@/lib/auth-client')>();
  return {
    ...actual,
    logout: vi.fn(),
    getStoredUser: () => ({ role: roleRef.current, name: 'Ops Person' }),
    assumeTenant: (...a: unknown[]) => assumeTenant(...a),
  };
});
const getAssumedContext = vi.fn();
vi.mock('@/lib/auth-actions', () => ({ getAssumedContext: () => getAssumedContext() }));
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ slug: 'app', branding: { appName: 'LoyaltyBase', wordmarkWhiteUrl: undefined } }),
}));
vi.mock('@/lib/platform/app-display-name', () => ({ appDisplayName: (b: { appName?: string }) => b.appName ?? 'App' }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/layout/nav-bottom', () => ({ NavBottom: () => null }));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: () => <aside data-testid="sidebar" /> }));

import ScratchLayout from '../layout';

const CLIENTS = [
  { slug: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', features: { scratchCards: false } },
  { slug: 'pladis', internalName: 'Pladis', displayName: 'Pladis Foods', status: 'ACTIVE', features: { scratchCards: true } },
  { slug: 'newco', internalName: 'NewCo', status: 'ONBOARDING', features: { scratchCards: true } },
  { slug: 'oldco', internalName: 'OldCo', status: 'INACTIVE', features: { scratchCards: true } },
  { slug: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', features: {} },
];

let clientsReply: unknown = { success: true, data: { clients: CLIENTS } };
const landingFail = { success: false, error: 'Unknown client: "gifsy". Contact Gifsy to onboard.', status: 404 };

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <ScratchLayout><div data-testid="page">scratch page</div></ScratchLayout>;

const realLocation = window.location;
beforeEach(() => {
  vi.useFakeTimers();
  roleRef.current = 'GIFSY_ADMIN';
  clientsReply = { success: true, data: { clients: CLIENTS } };
  apiGet.mockReset();
  apiGet.mockImplementation(async (url: string) => {
    if (url === '/api/scratch/landing') return landingFail;
    if (url === '/api/gifsy/clients') return clientsReply;
    throw new Error(`unexpected api.get ${url}`);
  });
  getAssumedContext.mockReset();
  getAssumedContext.mockResolvedValue({ brandName: null, session: 'unassumed-gifsy' });
  assumeTenant.mockReset();
  assumeTenant.mockResolvedValue({ brandName: 'Pladis Foods' });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { href: 'http://x/scratch/setup/templates/camp-1?c=camp-1&tab=2#top', pathname: '/scratch/setup/templates/camp-1', search: '?c=camp-1&tab=2', hash: '#top' },
  });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected fetch'); }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

describe('/scratch shell — client picker for an un-assumed Gifsy operator', () => {
  it('CP1: shows the picker (heading focused) with only scratch-on, switchable clients — not the failure card', async () => {
    render(page());
    await flush();
    const heading = screen.getByRole('heading', { name: 'Choose which client to work in' });
    expect(heading).toHaveFocus();
    expect(screen.getByText('Scratch cards belong to one client. Pick the client, and this page opens for it.')).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-landing-failed')).toBeNull();
    expect(screen.queryByText(/Couldn.t load your workspace/)).toBeNull();
    expect(screen.queryByTestId('page')).toBeNull();
    expect(screen.getByTestId('scratch-client-option-pladis')).toHaveTextContent('Pladis Foods');
    expect(screen.getByTestId('scratch-client-option-newco')).toHaveTextContent('NewCo');
    expect(screen.queryByTestId('scratch-client-option-deoleo')).toBeNull();
    expect(screen.queryByTestId('scratch-client-option-bajaj')).toBeNull();
    expect(screen.queryByTestId('scratch-client-option-oldco')).toBeNull(); // INACTIVE can't be switched into
    expect(apiGet).toHaveBeenCalledWith('/api/gifsy/clients');
  });

  it('CP2: picking a client assumes it, then reloads the same path + query', async () => {
    render(page());
    await flush();
    await act(async () => { fireEvent.click(screen.getByTestId('scratch-client-option-pladis')); });
    await flush();
    expect(assumeTenant).toHaveBeenCalledTimes(1);
    expect(assumeTenant).toHaveBeenCalledWith('pladis');
    expect(window.location.href).toBe('/scratch/setup/templates/camp-1?c=camp-1&tab=2');
  });

  it('CP3: an assume refusal (GIFSY_STAFF without a grant) is shown plainly and the picker stays', async () => {
    assumeTenant.mockRejectedValue(new Error('You do not have access to this brand.'));
    render(page());
    await flush();
    await act(async () => { fireEvent.click(screen.getByTestId('scratch-client-option-pladis')); });
    await flush();
    expect(screen.getByTestId('scratch-client-picker-switch-error')).toHaveTextContent('You do not have access to this brand.');
    expect(window.location.href).toBe('http://x/scratch/setup/templates/camp-1?c=camp-1&tab=2#top'); // stayed
    expect(screen.getByTestId('scratch-client-option-pladis')).not.toBeDisabled(); // can try again / pick another
  });

  it('CP4: no client has scratch cards → says so plainly', async () => {
    clientsReply = { success: true, data: { clients: [CLIENTS[0], CLIENTS[4]] } };
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-client-picker-empty')).toHaveTextContent('No client has scratch cards switched on yet');
  });

  it('CP5: an ASSUMED Gifsy operator whose landing read fails still gets the old Retry card', async () => {
    getAssumedContext.mockResolvedValue({ brandName: 'Pladis Foods', session: 'assumed' });
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toHaveTextContent("Couldn't load your workspace");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-client-picker')).toBeNull();
  });

  it('CP5b: the assumed check itself failing does not guess — old Retry card', async () => {
    getAssumedContext.mockRejectedValue(new Error('boom'));
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-client-picker')).toBeNull();
  });

  it.each([
    ['no token', { brandName: null, session: 'none' }],
    ['unverifiable token', { brandName: null, session: 'invalid' }],
    ['legacy answer without session', { brandName: null }],
  ])('CP5c: %s is not a positive "un-assumed" → old Retry card, no picker', async (_label, ctx) => {
    getAssumedContext.mockResolvedValue(ctx);
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toHaveTextContent("Couldn't load your workspace");
    expect(screen.queryByTestId('scratch-client-picker')).toBeNull();
    expect(apiGet).not.toHaveBeenCalledWith('/api/gifsy/clients');
  });

  it('CP5d: assumed with an empty display name is still assumed → old Retry card, no picker', async () => {
    getAssumedContext.mockResolvedValue({ brandName: '', session: 'assumed' });
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-client-picker')).toBeNull();
  });

  it('CP7: shows the "may belong to another client" line under the list', async () => {
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-client-picker-campaign-note')).toHaveTextContent(
      'If this link was for a specific campaign, it may belong to another client.',
    );
  });

  it('CP6: a non-Gifsy user whose landing read fails still gets the old Retry card; no assumed check', async () => {
    roleRef.current = 'CLIENT_ADMIN';
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toHaveTextContent("Couldn't load your workspace");
    expect(screen.queryByTestId('scratch-client-picker')).toBeNull();
    expect(getAssumedContext).not.toHaveBeenCalled();
    expect(apiGet).not.toHaveBeenCalledWith('/api/gifsy/clients');
  });
});

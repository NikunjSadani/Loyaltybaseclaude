/**
 * <SessionChangeGate> (owner decision 2026-12-12): another tab of THIS browser signs out / signs in as someone else →
 * the shell + page are REPLACED by a plain full-screen notice (no keep-alive). Own-tab sign-out never shows it.
 * Run: npx vitest run src/components/auth/__tests__/session-change-gate.test.tsx
 */
import React from 'react';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const logoutAction = vi.fn();
vi.mock('@/lib/auth-actions', () => ({
  assumeTenantAction: vi.fn(async () => ({ success: true, brandName: 'Bajaj' })),
  exitTenantAction: vi.fn(),
  logoutAction: () => logoutAction(),
}));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

import { SessionChangeGate, NOTICE_Z_INDEX } from '../session-changed-notice';
import { Modal } from '@/components/ui/modal';
import { SESSION_IDENTITY_CHANGED_EVENT } from '@/lib/page-identity';
import { assumeTenant } from '@/lib/auth-client';
import { registerPageIdentity, notePageOutletSwitched, __resetPageIdentityForTests } from '@/lib/page-identity';
import { registerSessionChangeGuard, __resetSessionChangeGuardsForTests } from '@/lib/session-change-guards';
import { isSessionLeaving } from '@/lib/session-leaving';
import { logout } from '@/lib/auth-client';
import { markSessionLeaving, __resetSessionLeavingForTests } from '@/lib/session-leaving';

const ME = { id: 'u1', name: 'Asha', role: 'CLIENT_ADMIN', phone: '9' };
const setUser = (u: object | null) => act(() => {
  if (u) localStorage.setItem('user', JSON.stringify(u));
  else localStorage.removeItem('user');
  window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
});
const LOGIN_NEXT = '/auth/login?next=%2Fadmin%2Ftickets%3Fticket%3Dt1';

const assign = vi.fn();
const reload = vi.fn();
let originalLocation: Location;

function Page() {
  return <p>the page</p>;
}

beforeEach(() => {
  localStorage.clear();
  __resetSessionLeavingForTests();
  logoutAction.mockReset();
  assign.mockReset();
  reload.mockReset();
  originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true, writable: true,
    value: { pathname: '/admin/tickets', search: '?ticket=t1', hash: '', href: 'http://localhost/admin/tickets?ticket=t1', assign, reload },
  });
  localStorage.setItem('user', JSON.stringify(ME));
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
});

describe('SessionChangeGate', () => {
  it('unchanged → the shell + page render; no notice', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    expect(screen.getByText('the page')).toBeInTheDocument();
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
  });

  it('signed out in another tab → the notice REPLACES the page; "Sign in" → same-tab login with next; heading focused', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser(null);
    expect(screen.queryByText('the page')).not.toBeInTheDocument();
    const heading = screen.getByRole('heading', { name: "You've been signed out" });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('This browser was signed out, so this page was closed. Sign in to continue.');
    expect(screen.getByTestId('session-changed-card')).not.toHaveTextContent('Asha'); // never the old user
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(assign).toHaveBeenCalledWith(LOGIN_NEXT);
    expect(screen.getByRole('button', { name: 'Sign in' }).className).toMatch(/\bmin-h-11\b/);
  });

  it('someone else signed in → names them; "Continue as ‹name›" reloads; "Sign out" signs them out → login with next', async () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('Ravi signed in on this browser in another tab, so this page was closed.');
    fireEvent.click(screen.getByRole('button', { name: 'Continue as Ravi' }));
    expect(reload).toHaveBeenCalledTimes(1);
    logoutAction.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(window.location.href).toBe(LOGIN_NEXT));
    expect(localStorage.getItem('user')).toBeNull();
  });

  it('"Sign out" when the server sign-out FAILS → "Couldn\'t sign out. Please try again." and NO redirect / nothing cleared', async () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    logoutAction.mockResolvedValue({ success: false });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByTestId('session-signout-failed')).toHaveTextContent("Couldn't sign out. Please try again.");
    expect(window.location.href).toBe('http://localhost/admin/tickets?ticket=t1');
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({ id: 'u2' });
    // A thrown action is a failure too.
    logoutAction.mockRejectedValue(new Error('network'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).not.toBeDisabled());
    expect(window.location.href).toBe('http://localhost/admin/tickets?ticket=t1');
  });

  it('the SAME user signs back in while the notice shows → it stays, now "Reload"; the old page is never remounted', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser(null);
    setUser(ME);
    expect(screen.queryByText('the page')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent("You're signed in again — reload to continue.");
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('R6 #5: announced ONCE — focus on the heading, no role="alert"; an unchanged message does not steal focus again', () => {
    render(<><button>elsewhere</button><SessionChangeGate><Page /></SessionChangeGate></>);
    setUser(null);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const heading = screen.getByRole('heading', { name: "You've been signed out" });
    expect(document.activeElement).toBe(heading);
    // An unrelated storage event re-renders, but the message is the same → focus is left where the person put it.
    (screen.getByRole('button', { name: 'Sign in' }) as HTMLElement).focus();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' })); });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sign in' }));
    // A REAL change of message moves focus to the new heading.
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Someone else is signed in' }));
  });

  it('dark tone (gifsy) renders on the dark background', () => {
    render(<SessionChangeGate tone="dark"><Page /></SessionChangeGate>);
    setUser(null);
    expect(screen.getByTestId('session-changed-notice').className).toMatch(/bg-gray-950/);
  });

  it("this tab's OWN logout() → no notice on the way out", async () => {
    logoutAction.mockResolvedValue({ success: true });
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    await act(async () => { await logout(); });
    window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    expect(window.location.href).toBe('/auth/login');
  });

  it('a sign-out marked as leaving (SessionExpiryGuard.onDead) → no notice', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => markSessionLeaving());
    setUser(null);
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    expect(screen.getByText('the page')).toBeInTheDocument();
  });
});

let liveTenant: string | null = null;
const defaultMeFetch = async (url: string) => {
  if (url !== '/api/auth/me') throw new Error(`unexpected fetch ${url}`);
  return { ok: true, status: 200, json: async () => ({ success: true, data: { clientId: liveTenant } }) };
};
const meFetch = vi.fn(defaultMeFetch);

describe('SessionChangeGate — round 5 additions', () => {
  beforeEach(() => {
    liveTenant = null;
    meFetch.mockReset();
    meFetch.mockImplementation(defaultMeFetch); // a per-test override must not leak
    vi.stubGlobal('fetch', meFetch);
    __resetPageIdentityForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const setBrand = (brand: string | null) => act(() => {
    if (brand) localStorage.setItem('assumedBrand', brand);
    else localStorage.removeItem('assumedBrand');
    window.dispatchEvent(new StorageEvent('storage', { key: 'assumedBrand' }));
  });

  it('A: the API 409 (session:identity-changed) opens the notice — "This page belongs to a different sign-in" + Reload', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => { window.dispatchEvent(new Event(SESSION_IDENTITY_CHANGED_EVENT)); });
    expect(screen.queryByText('the page')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'This page belongs to a different sign-in' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent("This browser's sign-in changed, so your change was not saved. Reload to continue.");
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('A: with a Radix modal OPEN, the notice sits above it on document.body; the dialog unmounts and never sees a click', () => {
    const onOpenChange = vi.fn();
    render(
      <SessionChangeGate>
        <Modal open onOpenChange={onOpenChange} title="Edit outlet">
          <p>dialog body</p>
        </Modal>
      </SessionChangeGate>,
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => { window.dispatchEvent(new Event(SESSION_IDENTITY_CHANGED_EVENT)); });
    const notice = screen.getByTestId('session-changed-notice');
    expect(notice.parentElement).toBe(document.body); // its own portal
    expect(Number(notice.style.zIndex)).toBeGreaterThan(50);
    expect(notice.style.pointerEvents).toBe('auto');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const docPointer = vi.fn();
    const docClick = vi.fn();
    document.addEventListener('pointerdown', docPointer);
    document.addEventListener('click', docClick);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Reload' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    document.removeEventListener('pointerdown', docPointer);
    document.removeEventListener('click', docClick);
    expect(docPointer).not.toHaveBeenCalled(); // no click / pointer event travels past the notice
    expect(docClick).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('B: an operator switches client in ANOTHER tab → "You switched client in another tab" with old + new brand', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    liveTenant = 'bajaj';
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setBrand('Bajaj');
    expect(await screen.findByRole('heading', { name: 'You switched client in another tab' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('This page was showing Deoleo. Reload to continue in Bajaj.');
    expect(screen.queryByText('the page')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('B: exit to platform in another tab → "…Reload to continue in the Gifsy platform."', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    liveTenant = 'gifsy';
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setBrand(null);
    expect(await screen.findByTestId('session-changed-card')).toHaveTextContent('This page was showing Deoleo. Reload to continue in the Gifsy platform.');
  });

  it('B: a SAME-tab assume (assumeTenant) → no notice (it navigates with a full load itself)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    await act(async () => { await assumeTenant('bajaj'); });
    expect(localStorage.getItem('assumedBrand')).toBe('Bajaj');
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    expect(screen.getByText('the page')).toBeInTheDocument();
  });
});

describe('SessionChangeGate — final round (R6)', () => {
  const setKey = (key: string, value: string | null) => act(() => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key }));
  });
  beforeEach(() => {
    liveTenant = null;
    meFetch.mockReset();
    meFetch.mockImplementation(defaultMeFetch); // a per-test override must not leak
    vi.stubGlobal('fetch', meFetch);
    __resetPageIdentityForTests();
    __resetSessionChangeGuardsForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const PARTNER = { id: 'p1', name: 'VIKRAM', role: 'WHOLESALER', phone: '9', businessName: 'Kumar Traders', outletName: 'Kumar GS' };

  it('#1 outlet switched in ANOTHER tab → "You switched outlet in another tab" naming the old outlet; Reload', () => {
    localStorage.setItem('user', JSON.stringify(PARTNER));
    localStorage.setItem('activePartnerKey', 'own');
    registerPageIdentity({ userId: 'p1', partner: 'own' });
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('activePartnerKey', 'p-sibling');
    expect(screen.getByRole('heading', { name: 'You switched outlet in another tab' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent(
      'This page was showing Kumar GS. Reload to continue with the outlet you picked.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('#1 a SAME-tab outlet switch (no storage event in this tab) → no notice', () => {
    localStorage.setItem('user', JSON.stringify(PARTNER));
    localStorage.setItem('activePartnerKey', 'own');
    registerPageIdentity({ userId: 'p1', partner: 'own' });
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => {
      localStorage.setItem('activePartnerKey', 'p-sibling');
      window.dispatchEvent(new Event('admin-session-change')); // a same-tab re-render
    });
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
  });

  it('R7 #1 in-tab switch (page identity follows it), then ANOTHER tab switches back → notice (baseline is the page\'s own outlet)', () => {
    localStorage.setItem('user', JSON.stringify(PARTNER));
    localStorage.setItem('activePartnerKey', 'own');
    registerPageIdentity({ userId: 'p1', partner: 'own' });
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => {
      notePageOutletSwitched('p-sib'); // this tab's picker (router.push — the layout stays mounted)
      localStorage.setItem('activePartnerKey', 'p-sib');
    });
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    setKey('activePartnerKey', 'own'); // another tab goes back to the own outlet
    expect(screen.getByRole('heading', { name: 'You switched outlet in another tab' })).toBeInTheDocument();
    // The stored outlet name described the outlet this page MOUNTED with — not the one it switched to.
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('This page was showing another outlet.');
  });

  it('R7 #1 two tabs mount with no key and no known page outlet → the FIRST write is adopted, no notice', () => {
    localStorage.setItem('user', JSON.stringify(PARTNER));
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('activePartnerKey', 'own');
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    setKey('activePartnerKey', 'p-sib'); // a real switch afterwards IS reported
    expect(screen.getByRole('heading', { name: 'You switched outlet in another tab' })).toBeInTheDocument();
  });

  it('R7 #3 the tenant check FAILS twice → nothing is shown (the hint alone is never trusted)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    meFetch.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }) as never);
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('assumedBrand', 'Bajaj');
    await waitFor(() => expect(meFetch).toHaveBeenCalledTimes(2), { timeout: 3000 }); // one retry after ~1 s
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    expect(screen.getByText('the page')).toBeInTheDocument();
  });

  it('R7 #3 the tenant check fails once, the retry confirms a real switch → notice', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    meFetch
      .mockImplementationOnce(async () => ({ ok: false, status: 503, json: async () => ({}) }) as never)
      .mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { clientId: 'bajaj' } }) }) as never);
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('assumedBrand', 'Bajaj');
    expect(await screen.findByRole('heading', { name: 'You switched client in another tab' }, { timeout: 3000 })).toBeInTheDocument();
    expect(meFetch).toHaveBeenCalledTimes(2);
  });

  it('#1 the outlet key is ignored for a non-partner login', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('activePartnerKey', 'p-sibling');
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
  });

  it('#2a while signing out FROM the notice (leaving), it keeps the last message — never "You\'re signed in again"', async () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    logoutAction.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(isSessionLeaving()).toBe(true));
    act(() => { window.dispatchEvent(new Event('admin-session-change')); });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(screen.queryByText(/signed in again/)).not.toBeInTheDocument();
  });

  it('#2b the sign-out confirm is CANCELLED (e.g. an upload is running) → stays on the notice, NO "Couldn\'t sign out"', async () => {
    registerSessionChangeGuard(() => false);
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).not.toBeDisabled());
    expect(screen.queryByTestId('session-signout-failed')).not.toBeInTheDocument();
    expect(logoutAction).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
  });

  it('#3 the other tab goes BACK to the original client → "signed in again / reload to continue" wording', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    liveTenant = 'bajaj';
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('assumedBrand', 'Bajaj');
    expect(await screen.findByRole('heading', { name: 'You switched client in another tab' })).toBeInTheDocument();
    setKey('assumedBrand', 'Deoleo');
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('reload to continue');
    expect(screen.queryByText('the page')).not.toBeInTheDocument();
  });

  it('#4 a STALE brand hint changes but the session tenant is still the page\'s → NO notice (checked against the server)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'op1', name: 'Op', role: 'GIFSY_ADMIN', phone: '9' }));
    localStorage.setItem('assumedBrand', 'Deoleo');
    registerPageIdentity({ userId: 'op1', tenant: 'deoleo' });
    liveTenant = 'deoleo'; // the server says this page's client is still the active one
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    setKey('assumedBrand', 'Bajaj');
    await waitFor(() => expect(meFetch).toHaveBeenCalledWith('/api/auth/me', expect.anything()));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
    expect(screen.getByText('the page')).toBeInTheDocument();
  });

  it('#8 dark notice: "Couldn\'t sign out" uses the light red that passes 4.5:1 on gray-900', async () => {
    render(<SessionChangeGate tone="dark"><Page /></SessionChangeGate>);
    setUser({ id: 'u2', name: 'Ravi', role: 'MIS_USER', phone: '8' });
    logoutAction.mockResolvedValue({ success: false });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const err = await screen.findByTestId('session-signout-failed');
    expect(err.className).toMatch(/\btext-red-300\b/);
  });

  it('#9 bfcache: restored page (pageshow persisted) clears a stale "leaving" mark and shows the notice for a change made meanwhile', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => {
      markSessionLeaving(); // the page was leaving when it went into the cache …
      localStorage.removeItem('user'); // … and while cached, this browser was signed out
    });
    expect(screen.getByText('the page')).toBeInTheDocument();
    const ev = new Event('pageshow');
    Object.defineProperty(ev, 'persisted', { value: true });
    act(() => { window.dispatchEvent(ev); });
    expect(isSessionLeaving()).toBe(false);
    expect(screen.getByRole('heading', { name: "You've been signed out" })).toBeInTheDocument();
  });

  it('#9 a NON-persisted pageshow does nothing', () => {
    render(<SessionChangeGate><Page /></SessionChangeGate>);
    act(() => { markSessionLeaving(); localStorage.removeItem('user'); });
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(isSessionLeaving()).toBe(true);
    expect(screen.queryByTestId('session-changed-notice')).not.toBeInTheDocument();
  });
});

describe('stacking (staging 2026-12-14)', () => {
  it('the notice sits above the Bajaj notification reminder (2147483645) and the install prompt (2147483646)', () => {
    expect(NOTICE_Z_INDEX).toBe(2147483647);
  });
});

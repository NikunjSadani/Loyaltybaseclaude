/**
 * RequireAuth — a browser with a live session cookie but NO stored user (a bookmark opened in a new browser):
 *   GET /api/auth/me → store the user (as the login page does) → read it back → FULL page load:
 *   location.reload() when the destination is this page (keeps the #fragment — a replace to the same URL + hash is
 *   only a fragment navigation), location.replace() otherwise (partner → the outlet picker).
 *   401 → one silent refresh through the shared lib/session-refresh exchange (same Web Lock + cross-tab stamp as
 *   SessionExpiryGuard) → /auth/me once more → only then sign-in with ?next=.
 *   Network / timeout / 5xx / other 4xx / blocked storage → a plain screen with Retry + "Sign in again".
 * Real auth-client storage + real return-to + real session-refresh; router, fetch and window.location are stubbed.
 * Run: npx vitest run src/components/auth/__tests__/require-auth-hydrate.test.tsx
 */
import React, { StrictMode, useState } from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const routerReplace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: routerReplace, push: vi.fn() }) }));
vi.mock('@/lib/auth-actions', () => ({
  assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn(),
}));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

import {
  RequireAuth, __resetRequireAuthForTests, AUTH_ME_TIMEOUT_MS, SLOW_CHECK_MS, RELOAD_FLAG_KEY, BOUNCE_FALLBACK_MS,
} from '../require-auth';
import { PORTAL_ROLES } from '@/lib/auth-client';
import { STORAGE_MESSAGES } from '@/lib/storage-probe';
import { __resetSessionRefreshForTests, SESSION_REFRESH_LOCK_NAME } from '@/lib/session-refresh';

// ── window.location stub ────────────────────────────────────────────────────────────────────────
const locationReplace = vi.fn();
const locationReload = vi.fn();
let originalLocation: Location;
function setLocation(pathname: string, search = '', hash = '') {
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      pathname, search, hash, href: `http://localhost${pathname}${search}${hash}`,
      replace: locationReplace, reload: locationReload, assign: vi.fn(),
    },
  });
}

// ── fetch stub ──────────────────────────────────────────────────────────────────────────────────
type Fake = { status: number; body?: unknown } | 'network' | 'hang';
let meReplies: Fake[] = [];
let refreshReplies: Fake[] = [];
const fetchMock = vi.fn((url: string, init?: RequestInit) => {
  const queue = url === '/api/auth/me' ? meReplies : url === '/auth/session-refresh' ? refreshReplies : [];
  const next = queue.shift() ?? { status: 500 };
  if (next === 'network') return Promise.reject(new TypeError('Failed to fetch'));
  if (next === 'hang') {
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
    });
  }
  return Promise.resolve({
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    json: () => Promise.resolve(next.body ?? {}),
  });
});
const calls = (u: string) => fetchMock.mock.calls.filter(([url]) => url === u).length;
const me = (role: string, name = 'Priya Real') => ({
  status: 200,
  body: { success: true, data: { role, user: { id: 'u42', name, phone: '9000000042' } } },
});

beforeEach(() => {
  routerReplace.mockReset();
  locationReplace.mockReset();
  locationReload.mockReset();
  fetchMock.mockClear();
  meReplies = [];
  refreshReplies = [];
  localStorage.clear();
  sessionStorage.clear();
  __resetRequireAuthForTests();
  __resetSessionRefreshForTests();
  originalLocation = window.location;
  setLocation('/admin/tickets', '?ticket=t1');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const LOGIN_NEXT = '/auth/login?next=%2Fadmin%2Ftickets%3Fticket%3Dt1';
const admin = (child = 'secret page') => <RequireAuth allowedRoles={PORTAL_ROLES.admin}><p>{child}</p></RequireAuth>;

describe('RequireAuth — live cookie, no stored user → store, read back, FULL page load', () => {
  it.each([
    ['admin', PORTAL_ROLES.admin, 'CLIENT_ADMIN', '/admin/tickets', '?ticket=t1'],
    ['sales', PORTAL_ROLES.sales, 'SALES_ASM', '/sales/team', ''],
    ['gifsy', PORTAL_ROLES.gifsy, 'GIFSY_STAFF', '/gifsy', ''],
    ['vendor', PORTAL_ROLES.vendor, 'VENDOR', '/vendor/orders', '?status=open'],
    ['scratch', PORTAL_ROLES.scratch, 'ZONAL_ADMIN', '/scratch/home', ''],
  ])('%s portal: one /auth/me, user stored, the SAME page is reloaded (reload(), not a replace); never rendered in place',
    async (_portal, roles, role, path, search) => {
      setLocation(path, search);
      meReplies = [me(role)];
      render(<RequireAuth allowedRoles={roles}><p>secret page</p></RequireAuth>);
      expect(screen.getByRole('status')).toHaveTextContent('Loading…'); // accessible default fallback
      await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
      expect(locationReplace).not.toHaveBeenCalled();
      expect(calls('/api/auth/me')).toBe(1);
      expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toEqual({
        id: 'u42', name: 'Priya Real', role, phone: '9000000042',
      });
      expect(sessionStorage.getItem(RELOAD_FLAG_KEY)).toBe('1');
      expect(screen.queryByText('secret page')).not.toBeInTheDocument();
      expect(routerReplace).not.toHaveBeenCalled();
    });

  it('MAJOR #1: a URL with a #fragment → reload() (a replace to the same URL + hash would only scroll and hang)', async () => {
    setLocation('/admin/tickets', '?ticket=t1', '#top');
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(locationReplace).not.toHaveBeenCalled();
  });

  it('partner on a deep link → replace() to the outlet picker (a different page)', async () => {
    setLocation('/partner/dashboard', '', '#x');
    meReplies = [me('WHOLESALER', 'Kumar Stores')];
    render(<RequireAuth allowedRoles={PORTAL_ROLES.partner}><p>partner page</p></RequireAuth>);
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith('/partner/select'));
    expect(locationReload).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({ role: 'WHOLESALER' });
    expect(screen.queryByText('partner page')).not.toBeInTheDocument();
  });

  it('partner already on the picker → reload() (still never in place)', async () => {
    setLocation('/partner/select');
    meReplies = [me('SSS')];
    render(<RequireAuth allowedRoles={PORTAL_ROLES.partner}><p>picker</p></RequireAuth>);
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(locationReplace).not.toHaveBeenCalled();
    expect(screen.queryByText('picker')).not.toBeInTheDocument();
  });

  it('after the reload (user stored on mount) → renders at once, no /auth/me, reload flag cleared', async () => {
    sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    localStorage.setItem('user', JSON.stringify({ id: 'u42', name: 'Priya Real', role: 'MIS_USER', phone: '9' }));
    render(admin());
    expect(await screen.findByText('secret page')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(RELOAD_FLAG_KEY)).toBeNull();
  });

  it('StrictMode (double effects) → exactly ONE /auth/me and ONE reload', async () => {
    meReplies = [me('GIFSY_ADMIN'), me('GIFSY_ADMIN')];
    render(<StrictMode>{admin()}</StrictMode>);
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(calls('/api/auth/me')).toBe(1);
  });
});

describe('RequireAuth — storage', () => {
  it('the stored user does NOT read back → storage screen, no reload, never admitted', async () => {
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'user') return; // silently dropped
      realSet.call(this, k, v);
    });
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    const alert = await screen.findByTestId('require-auth-error');
    expect(alert).toHaveTextContent("This browser isn't letting the site save your sign-in.");
    expect(locationReload).not.toHaveBeenCalled();
    expect(locationReplace).not.toHaveBeenCalled();
    expect(screen.queryByText('secret page')).not.toBeInTheDocument();
  });

  it('MINOR #2: once-only flag — we reloaded, and the next load STILL has no stored user → storage screen, no loop', async () => {
    sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent("This browser isn't letting the site save your sign-in.");
    expect(locationReload).not.toHaveBeenCalled();
    // The flag is cleared, so a deliberate Retry may try ONE more store + reload.
    expect(sessionStorage.getItem(RELOAD_FLAG_KEY)).toBeNull();
    meReplies = [me('CLIENT_ADMIN')];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
  });

  it('MINOR #2: no time window — a resolve slower than any window still trips the flag (no reload loop)', async () => {
    vi.useFakeTimers();
    sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    let answer: (v: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((res) => { answer = res; }));
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    await act(async () => { answer({ ok: true, status: 200, json: async () => me('CLIENT_ADMIN').body }); });
    expect(screen.getByTestId('require-auth-error')).toHaveTextContent("This browser isn't letting the site save your sign-in.");
    expect(locationReload).not.toHaveBeenCalled();
  });

  it('MINOR #3: storage BLOCKED (SecurityError on access) → storage screen, no crash, no /auth/me', async () => {
    const blocked = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
    const errors: unknown[] = [];
    const onErr = (e: PromiseRejectionEvent) => errors.push(e.reason);
    window.addEventListener('unhandledrejection', onErr);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent("This browser isn't letting the site save your sign-in.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    window.removeEventListener('unhandledrejection', onErr);
  });

  it('R5 #7: the storage screen uses the shared copy and says what it is ("Your browser is blocking sign-in")', async () => {
    sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    const card = await screen.findByTestId('require-auth-error');
    expect(screen.getByRole('heading', { name: 'Your browser is blocking sign-in' })).toBeInTheDocument();
    expect(card.querySelector('p')?.textContent).toBe(STORAGE_MESSAGES.blocked);
    expect(card).not.toHaveTextContent("We couldn't check your sign-in");
  });

  it('R5 #7: storage FULL while saving the user → the "full" copy and heading', async () => {
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'user') throw new DOMException('quota', 'QuotaExceededError');
      realSet.call(this, k, v);
    });
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    const card = await screen.findByTestId('require-auth-error');
    expect(screen.getByRole('heading', { name: "Your browser's storage is full" })).toBeInTheDocument();
    expect(card.querySelector('p')?.textContent).toBe(STORAGE_MESSAGES.full);
  });
});

describe('RequireAuth — 401 handling (one silent refresh first, shared with SessionExpiryGuard)', () => {
  it('401 → refresh 200 → /auth/me 200 → store + full reload; refresh stamps the cross-tab key', async () => {
    meReplies = [{ status: 401 }, me('CLIENT_ADMIN')];
    refreshReplies = [{ status: 200 }];
    render(admin());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(calls('/auth/session-refresh')).toBe(1);
    expect(calls('/api/auth/me')).toBe(2);
    const refreshInit = fetchMock.mock.calls.find(([u]) => u === '/auth/session-refresh')?.[1];
    expect(refreshInit).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'x-session-refresh': '1' } });
    expect(Number(localStorage.getItem('gifsy:session-refreshed-at'))).toBeGreaterThan(0);
    expect(routerReplace).not.toHaveBeenCalled();
  });

  it('MINOR #4: another tab refreshed < 5 s ago → no second exchange (shared stamp), /auth/me re-asked', async () => {
    localStorage.setItem('gifsy:session-refreshed-at', String(Date.now()));
    meReplies = [{ status: 401 }, me('CLIENT_ADMIN')];
    render(admin());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(calls('/auth/session-refresh')).toBe(0);
    expect(calls('/api/auth/me')).toBe(2);
  });

  it('MINOR #4: the exchange runs under the SAME Web Lock name as SessionExpiryGuard', async () => {
    const request = vi.fn((_name: string, cb: () => Promise<unknown>) => cb());
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    meReplies = [{ status: 401 }, me('CLIENT_ADMIN')];
    refreshReplies = [{ status: 200 }];
    render(admin());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith(SESSION_REFRESH_LOCK_NAME, expect.any(Function));
    expect(SESSION_REFRESH_LOCK_NAME).toBe('gifsy-session-refresh');
  });

  it('401 → refresh 401 (session gone) → login with ?next=; nothing stored', async () => {
    meReplies = [{ status: 401 }];
    refreshReplies = [{ status: 401 }];
    render(admin());
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith(LOGIN_NEXT));
    expect(routerReplace).toHaveBeenCalledTimes(1);
    expect(calls('/api/auth/me')).toBe(1);
    expect(localStorage.getItem('user')).toBeNull();
    expect(locationReload).not.toHaveBeenCalled();
  });

  it('401 → refresh 200 → /auth/me 401 again → login with ?next= (only one refresh)', async () => {
    meReplies = [{ status: 401 }, { status: 401 }];
    refreshReplies = [{ status: 200 }];
    render(admin());
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith(LOGIN_NEXT));
    expect(calls('/auth/session-refresh')).toBe(1);
  });

  it('R4 #9: 401 → refresh unreachable (503 / network) → neutral "This is taking too long…", NOT a login bounce', async () => {
    meReplies = [{ status: 401 }];
    refreshReplies = [{ status: 503 }];
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent('This is taking too long. Check your connection and try again.');
    expect(routerReplace).not.toHaveBeenCalled();
  });

  it('a 2xx without a role is not a session → login (the login page then shows its form — no loop)', async () => {
    meReplies = [{ status: 200, body: { success: true, data: {} } }];
    render(admin());
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith(LOGIN_NEXT));
    expect(localStorage.getItem('user')).toBeNull();
  });
});

describe('RequireAuth — round 3', () => {
  it('R3 minor #2: an unreadable /auth/me body → "The server is having trouble"', async () => {
    fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad json')) }) as never);
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent('The server is having trouble right now.');
  });

  it('R3 minor #2: 401 → refresh answers a non-200/401/503 status (an "error") → "The server is having trouble"', async () => {
    meReplies = [{ status: 401 }];
    refreshReplies = [{ status: 500 }];
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent('The server is having trouble right now.');
    expect(routerReplace).not.toHaveBeenCalled();
  });

  it('R3 minor #3: headers arrive but the BODY never does → still timed out at 10 s ("taking too long")', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) }) as never);
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_ME_TIMEOUT_MS + 50); });
    expect(screen.getByTestId('require-auth-error')).toHaveTextContent('This is taking too long. Check your connection and try again.');
  });

  it('R3 minor #4: the error is announced once — no role="alert"; focus is on the heading', async () => {
    meReplies = [{ status: 503 }];
    render(admin());
    const heading = await screen.findByRole('heading', { name: "We couldn't check your sign-in" });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('R3 minor #5: Retry, "Sign in again" and the slow "Sign in again" are ≥44 px targets (min-h-11)', async () => {
    vi.useFakeTimers();
    meReplies = ['hang'];
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_CHECK_MS + 10); });
    expect(screen.getByRole('link', { name: 'Sign in again' }).className).toMatch(/\bmin-h-11\b/);
    expect(screen.getByRole('link', { name: 'Sign in again' }).className).toMatch(/inline-flex/);
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_ME_TIMEOUT_MS); });
    expect(screen.getByRole('button', { name: 'Retry' }).className).toMatch(/\bmin-h-11\b/);
    expect(screen.getByRole('link', { name: 'Sign in again' }).className).toMatch(/\bmin-h-11\b/);
  });

  it('R3 minor #6: the storage screen has Retry but NO "Sign in again" (it cannot help)', async () => {
    sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    meReplies = [me('CLIENT_ADMIN')];
    render(admin());
    expect(await screen.findByTestId('require-auth-error')).toHaveTextContent("This browser isn't letting the site save your sign-in.");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in again' })).not.toBeInTheDocument();
  });

  it('R3 minor #7: `outline` wraps both the checking status and the error card', async () => {
    meReplies = [{ status: 503 }];
    render(
      <RequireAuth allowedRoles={PORTAL_ROLES.admin} outline={(c) => <div data-testid="outline">{c}</div>}>
        <p>secret page</p>
      </RequireAuth>,
    );
    expect(screen.getByTestId('outline')).toContainElement(screen.getByTestId('require-auth-loading'));
    const card = await screen.findByTestId('require-auth-error');
    expect(screen.getByTestId('outline')).toContainElement(card);
  });

  it('R3 minor #1: a client mount with a stored, admitted user renders children on the FIRST render — no "Loading…"', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'CLIENT_ADMIN', phone: '9' }));
    render(admin('section page'));
    // Synchronous: no waitFor / findBy.
    expect(screen.getByText('section page')).toBeInTheDocument();
    expect(screen.queryByTestId('require-auth-loading')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('R4 #7: a stored WRONG-role user → the portal outline + status (not a blank page) while redirecting home', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'MIS_USER', phone: '9' }));
    render(
      <RequireAuth allowedRoles={['GIFSY_ADMIN']} outline={(c) => <div data-testid="outline">{c}</div>}>
        <p>owner page</p>
      </RequireAuth>,
    );
    expect(screen.getByTestId('outline')).toContainElement(screen.getByRole('status'));
    expect(screen.queryByText('owner page')).not.toBeInTheDocument();
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith('/admin/dashboard'));
  });

  it(`R4 #7: still bouncing after ${BOUNCE_FALLBACK_MS / 1000} s → card with "Go to my home" (location.assign(role home))`, async () => {
    vi.useFakeTimers();
    const assign = vi.fn();
    (window.location as unknown as { assign: typeof assign }).assign = assign;
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'SALES_SO', phone: '9' }));
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(BOUNCE_FALLBACK_MS - 100); });
    expect(screen.queryByTestId('require-auth-error')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    // R5 #8: not a failure — no failure wording, just the way home.
    expect(screen.getByRole('heading', { name: 'Taking you to your home page…' })).toBeInTheDocument();
    expect(screen.getByTestId('require-auth-error')).not.toHaveTextContent(/couldn|fail|error/i);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in again' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go to my home' }));
    expect(assign).toHaveBeenCalledWith('/sales/dashboard');
  });

  it('R3 minor #1: hydration with a stored user still matches the server HTML (no mismatch), then admits', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'CLIENT_ADMIN', phone: '9' }));
    const el = admin('section page');
    const html = renderToString(el);
    expect(html).not.toContain('section page');
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a); });
    let root: ReturnType<typeof hydrateRoot> | null = null;
    await act(async () => { root = hydrateRoot(container, el, { onRecoverableError: (e) => { errors.push(e); } }); });
    spy.mockRestore();
    expect(errors).toEqual([]);
    expect(container).toHaveTextContent('section page');
    act(() => root?.unmount());
    container.remove();
  });

  it('R4 #12 / R5 #3: once admitted, a LIVE guard whose roles change after the user was removed does NOT silently re-check (the shell notice owns that)', async () => {
    // admin/payouts/layout.tsx-style nested guard: allowedRoles can change on a live instance. Without the
    // admittedRef latch, the re-run effect finds no stored user → back to "checking" → the page (and its input) unmounts.
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'GIFSY_ADMIN', phone: '9' }));
    function Form() {
      const [v, setV] = useState('');
      return <input aria-label="note" value={v} onChange={(e) => setV(e.target.value)} />;
    }
    const { rerender } = render(<RequireAuth allowedRoles={['GIFSY_ADMIN']}><Form /></RequireAuth>);
    fireEvent.change(screen.getByLabelText('note'), { target: { value: 'unsaved draft' } });
    act(() => {
      localStorage.removeItem('user');
      window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    });
    // A different roles list → a different rolesKey → the check effect re-runs on this live instance.
    rerender(<RequireAuth allowedRoles={['GIFSY_ADMIN', 'GIFSY_STAFF']}><Form /></RequireAuth>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByLabelText('note')).toHaveValue('unsaved draft');
    expect(screen.queryByTestId('require-auth-loading')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R4 #8: after Retry, focus moves to the status line (tabIndex=-1) — never lost to <body>', async () => {
    meReplies = [{ status: 503 }, 'hang'];
    render(admin());
    await screen.findByTestId('require-auth-error');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const status = await screen.findByTestId('require-auth-loading');
    expect(status).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(document.activeElement).toBe(status));
  });
});

describe('RequireAuth — failure screens', () => {
  it('network failure → plain copy (no raw "Failed to fetch"), Retry + "Sign in again" keeping next; Retry recovers', async () => {
    meReplies = ['network', me('CLIENT_ADMIN')];
    render(admin());
    const alert = await screen.findByTestId('require-auth-error');
    expect(alert).toHaveTextContent("We couldn't check your sign-in");
    expect(alert).toHaveTextContent('We could not reach the server. Please check your connection and try again.');
    expect(alert).not.toHaveTextContent('Failed to fetch');
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', LOGIN_NEXT);
    expect(routerReplace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(calls('/api/auth/me')).toBe(2);
  });

  it('R3 minor #2: 5xx → "The server is having trouble" (not "check your connection"), no redirect', async () => {
    meReplies = [{ status: 503 }];
    render(admin());
    const alert = await screen.findByTestId('require-auth-error');
    expect(alert).toHaveTextContent('The server is having trouble right now. Please try again in a moment.');
    expect(alert).not.toHaveTextContent('check your connection');
    expect(routerReplace).not.toHaveBeenCalled();
    expect(locationReload).not.toHaveBeenCalled();
  });

  it.each([[403], [404], [409]])('MINOR #5: other 4xx (%i) → "Your sign-in could not be confirmed" — never "could not reach the server"', async (status) => {
    meReplies = [{ status }];
    render(admin());
    const alert = await screen.findByTestId('require-auth-error');
    expect(alert).toHaveTextContent('Your sign-in could not be confirmed. Please sign in again.');
    expect(alert).not.toHaveTextContent('could not reach the server');
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', LOGIN_NEXT);
  });

  it(`/auth/me that never answers → aborted after ${AUTH_ME_TIMEOUT_MS / 1000} s → "taking too long"`, async () => {
    vi.useFakeTimers();
    meReplies = ['hang'];
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_ME_TIMEOUT_MS - 100); });
    expect(screen.queryByTestId('require-auth-error')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByTestId('require-auth-error')).toHaveTextContent('This is taking too long. Check your connection and try again.');
    expect(routerReplace).not.toHaveBeenCalled();
  });

  it(`MINOR #9: after ${SLOW_CHECK_MS / 1000} s still checking → "Still checking your sign-in…" + "Sign in again" (keeps next)`, async () => {
    vi.useFakeTimers();
    meReplies = ['hang'];
    render(admin());
    await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_CHECK_MS - 100); });
    expect(screen.queryByTestId('require-auth-slow')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const slow = screen.getByTestId('require-auth-slow');
    expect(slow).toHaveTextContent('Still checking your sign-in…');
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', LOGIN_NEXT);
    // The 10 s timeout is unchanged.
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_ME_TIMEOUT_MS - SLOW_CHECK_MS); });
    expect(screen.getByTestId('require-auth-error')).toBeInTheDocument();
  });

  it('MINOR #7: focus moves to the error heading — on the first error AND after a Retry that fails again', async () => {
    meReplies = [{ status: 503 }, { status: 503 }];
    render(<><button>elsewhere</button>{admin()}</>);
    const heading = await screen.findByRole('heading', { name: "We couldn't check your sign-in" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const again = await screen.findByRole('heading', { name: "We couldn't check your sign-in" });
    await waitFor(() => expect(document.activeElement).toBe(again));
  });

  it('MINOR #8: the "Loading…" status INHERITS its colour (no fixed grey that fails on dark shells)', () => {
    meReplies = ['hang'];
    render(admin());
    const status = screen.getByTestId('require-auth-loading');
    expect(status.className).not.toMatch(/text-(gray|slate|zinc|neutral)-/);
    expect(status).toHaveAttribute('role', 'status');
  });

  it('a stored user of the wrong portal → their own home (authz bounce, unchanged)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'Rep', role: 'SALES_SO', phone: '9' }));
    render(admin());
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith('/sales/dashboard'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

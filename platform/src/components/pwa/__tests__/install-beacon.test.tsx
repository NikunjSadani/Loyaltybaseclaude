import type { ReactElement } from 'react';
import { render, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Route under test — InstallBeacon skips signed-out routes and re-attempts on route change (usePathname).
let mockPath = '/sales';
vi.mock('next/navigation', () => ({ usePathname: () => mockPath }));

import InstallBeacon, { isSignedOutRoute } from '../InstallBeacon';

// Drive matchMedia(display-mode: standalone) deterministically.
function stubStandalone(standalone: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: query === '(display-mode: standalone)' ? standalone : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  // jsdom puts matchMedia on window — keep them in sync.
  (window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia =
    window.matchMedia;
}

function stubUserAgent(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120 Mobile';

function mockFetch() {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

describe('InstallBeacon', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.unstubAllEnvs();
    stubUserAgent(ANDROID_UA);
    mockPath = '/sales';
    setVisibility('visible');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('(a) flag ON + standalone display-mode => POSTs once with the right platform', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/push/installed');
    expect(init.method).toBe('POST');
    // automatic telemetry → marked background, so the Usage Report never counts it as activity
    expect(init.headers['X-Background']).toBe('1');
    const body = JSON.parse(init.body as string);
    expect(body.platform).toBe('ANDROID');
    expect(body.userAgent).toBe(ANDROID_UA);
    // once-per-session guard set (only after the successful response)
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');
  });

  it('(b) does NOT post when the flag is OFF (default)', async () => {
    stubStandalone(true);
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('(b2) Bajaj tenant posts even with the flag OFF', async () => {
    stubStandalone(true);
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon tenantSlug="bajaj" />);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('(c) does NOT post twice (sessionStorage guard already set)', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    sessionStorage.setItem('pwa-install-beacon-sent', '1');
    stubStandalone(true);
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('(c2) two mounts in one session only post once', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });
    await act(async () => {
      render(<InstallBeacon />);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('(c3) after a success, route changes and visibility changes send nothing more', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = mockFetch();

    let rerender!: (ui: ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(<InstallBeacon />));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    mockPath = '/sales/wallet';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('(d) does NOT post when not standalone', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(false);
    // ensure the legacy iOS flag is not accidentally truthy
    Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
    const fetchMock = mockFetch();

    let rerender!: (ui: ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(<InstallBeacon />));
    });
    // …nor on a later route change / focus
    mockPath = '/sales/wallet';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('(e) fires the beacon on the appinstalled event even when not standalone', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(false);
    Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event('appinstalled'));
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).platform).toBe('ANDROID');
  });

  it('(f) login route → no POST at all (it would only 401)', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    mockPath = '/auth/login';
    const fetchMock = mockFetch();

    await act(async () => {
      render(<InstallBeacon />);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBeNull();
    expect(isSignedOutRoute('/auth/login')).toBe(true);
    expect(isSignedOutRoute('/authority')).toBe(false);
    expect(isSignedOutRoute('/sales')).toBe(false);
  });

  it('(f2) public scratch-card microsite (/sc, /sc/<token>) → no POST; /scratch (staff portal) is NOT skipped', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = mockFetch();

    for (const path of ['/sc', '/sc/abc123token']) {
      mockPath = path;
      await act(async () => {
        render(<InstallBeacon tenantSlug="bajaj" />);
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBeNull();
    expect(isSignedOutRoute('/sc')).toBe(true);
    expect(isSignedOutRoute('/sc/abc')).toBe(true);
    expect(isSignedOutRoute('/scratch')).toBe(false);
    expect(isSignedOutRoute('/scratch/cards')).toBe(false);
  });

  it('(g) REAL login path: first mount on /auth/login → no POST, flag unset; full reload (new mount) on a signed-in route → POST ok → flag set', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = mockFetch();

    // App opened from the home screen, not signed in → login screen.
    mockPath = '/auth/login';
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = render(<InstallBeacon tenantSlug="bajaj" />));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBeNull();

    // Login sets window.location.href → a FULL page load: the root layout (and this component) mounts afresh;
    // sessionStorage survives the reload.
    unmount();
    mockPath = '/sales';
    await act(async () => {
      render(<InstallBeacon tenantSlug="bajaj" />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');
  });

  it('(g2) 401 (session expired) leaves it unsent; the next attempt (route change safety net) succeeds — exactly ONE successful POST', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    vi.stubGlobal('fetch', fetchMock);

    let rerender!: (ui: ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(<InstallBeacon />));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBeNull(); // NOT marked after a 401

    mockPath = '/sales/home';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');

    // Further navigation / focus → nothing more.
    mockPath = '/sales/wallet';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const results = await Promise.all(fetchMock.mock.results.map((r) => r.value));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('(h) login screen first, then a client-side route change → the one POST happens after login', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    mockPath = '/auth/login';
    const fetchMock = mockFetch();

    let rerender!: (ui: ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(<InstallBeacon />));
    });
    expect(fetchMock).not.toHaveBeenCalled();

    mockPath = '/sales';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');
  });

  it('(i) a network error leaves it unsent; returning to the app (visible) retries', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      render(<InstallBeacon />);
    });
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBeNull();

    // hidden → no attempt
    setVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');
  });

  it('(j) no duplicate POST while one is in flight', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(true);
    let resolve!: (v: unknown) => void;
    const fetchMock = vi.fn().mockImplementation(() => new Promise((r) => { resolve = r; }));
    vi.stubGlobal('fetch', fetchMock);

    let rerender!: (ui: ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(<InstallBeacon />));
    });
    mockPath = '/sales/wallet';
    await act(async () => {
      rerender(<InstallBeacon />);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolve({ ok: true });
    });
    expect(sessionStorage.getItem('pwa-install-beacon-sent')).toBe('1');
  });

  it('renders null (side-effect only)', async () => {
    vi.stubEnv('NEXT_PUBLIC_PWA_INSTALL_ENABLED', 'true');
    stubStandalone(false);
    mockFetch();
    let container: HTMLElement | undefined;
    await act(async () => {
      ({ container } = render(<InstallBeacon />));
    });
    expect(container!.firstChild).toBeNull();
  });
});

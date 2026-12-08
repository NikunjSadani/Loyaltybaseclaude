/**
 * camera-guide-content.test.tsx — the blocked-camera guide's content + behaviour that is shared by every camera:
 *   • per-device copy (iPhone home-screen app has no "aA"; Samsung / iOS wording is "look for"; Mac privacy list
 *     doesn't promise Safari; in-app browsers lead with "Open this page in Chrome/Safari");
 *   • Permissions API mapping ('prompt' is its own state, never 'granted');
 *   • "Watch how (video)" only when the tenant's Help & videos guide "Allow camera access" exists WITH a video
 *     (runtime lookup by app path; plays inline — no navigation);
 *   • focus moves to a guide only after a tap on THAT field's camera.
 * Fake timers; promises flushed with act() — no real sleeps.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { CameraBlockedGuide } from '@/components/camera/CameraBlockedGuide';
import {
  cameraGuide,
  detectCameraGuideEnv,
  markCameraUserAction,
  readCameraBlockHint,
  type CameraGuideEnv,
} from '@/lib/camera-guide';
import { isCameraHelpTitle, isIphoneCameraHelpTitle, pickCameraHelpGuide } from '@/lib/camera-help-guide';

const ANDROID: CameraGuideEnv = { os: 'android', browser: 'chrome', installed: false, inApp: false };
const text = (g: ReturnType<typeof cameraGuide>) =>
  [g.title, g.intro, ...(g.preface?.steps ?? []), ...g.levels.flatMap((l) => [l.heading, ...l.steps]), g.footnote ?? '', g.lastResort].join('\n');

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}
function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, statusText: String(status), text: () => Promise.resolve(JSON.stringify(body)) };
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window.navigator, 'permissions', { value: undefined, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('cameraGuide content', () => {
  it('iPhone home-screen app: no "aA" step — the site level is Safari’s Settings route; reload/close only with the loss warning', () => {
    const g = cameraGuide({ os: 'iphone', browser: 'safari', installed: true, inApp: false }, 'unknown', 'Scan QR Code');
    const site = g.levels.find((l) => l.level === 'site')!;
    expect(site.steps.join(' ')).not.toContain('aA');
    expect(site.steps[0]).toContain('Settings app → Apps → Safari → Camera → Allow');
    expect(site.steps.join(' ')).toContain('anything you haven’t submitted will be lost');
  });

  it('Samsung Internet + Safari wording is softened ("look for …")', () => {
    const samsung = cameraGuide({ ...ANDROID, browser: 'samsung' }, 'unknown');
    expect(samsung.levels[1].steps[0]).toContain('look for “Sites and downloads” or “Site permissions”');
    const safari = cameraGuide({ os: 'iphone', browser: 'safari', installed: false, inApp: false }, 'unknown');
    expect(safari.levels[1].steps[0]).toContain('look for Website Settings');
    expect(safari.levels[1].steps[0]).toContain('•••');
  });

  it('Mac: the Privacy & Security camera list is for Chrome / Edge / Firefox (Safari has its own Websites setting)', () => {
    const g = cameraGuide({ os: 'computer', browser: 'safari', installed: false, inApp: false }, 'unknown');
    const mac = g.levels[0].steps.find((s) => s.startsWith('Mac'))!;
    expect(mac).toContain('Mac (Chrome, Edge or Firefox)');
    expect(mac).not.toContain('Safari');
    expect(g.levels[1].steps.join(' ')).toContain('Safari menu → Settings → Websites → Camera');
  });

  it('in-app browsers (WebView / Facebook / Instagram) lead with "Open this page in Chrome/Safari"', () => {
    const wv = detectCameraGuideEnv('Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36', 'android');
    expect(wv.inApp).toBe(true);
    expect(cameraGuide(wv, 'unknown').preface?.heading).toBe('Open this page in Chrome first');
    const fb = detectCameraGuideEnv('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 [FBAN/FBIOS;FBAV/450.0]', 'ios-safari');
    expect(fb.inApp).toBe(true);
    expect(cameraGuide(fb, 'unknown').preface?.heading).toBe('Open this page in Safari first');
    expect(cameraGuide(ANDROID, 'unknown').preface).toBeUndefined();
  });

  it('every guide: "reload" only in the last-resort line, which names the surface’s own button', () => {
    for (const env of [
      ANDROID,
      { ...ANDROID, browser: 'samsung' as const },
      { os: 'iphone' as const, browser: 'safari' as const, installed: false, inApp: false },
      { os: 'iphone' as const, browser: 'chrome' as const, installed: false, inApp: false },
      { os: 'computer' as const, browser: 'chrome' as const, installed: false, inApp: false },
    ]) {
      const g = cameraGuide(env, 'unknown', 'Scan QR Code');
      expect(text(g).toLowerCase().split('reload').length - 1).toBe(1);
      expect(g.lastResort).toContain('tap “Scan QR Code” again');
      expect(g.lastResort).toContain('will be lost');
    }
  });

  it('readCameraBlockHint: denied → site, granted → device, prompt → prompt, unsupported → unknown', async () => {
    const q = vi.fn();
    Object.defineProperty(window.navigator, 'permissions', { value: { query: q }, configurable: true });
    q.mockResolvedValueOnce({ state: 'denied' });
    expect(await readCameraBlockHint()).toBe('site');
    q.mockResolvedValueOnce({ state: 'granted' });
    expect(await readCameraBlockHint()).toBe('device');
    q.mockResolvedValueOnce({ state: 'prompt' });
    expect(await readCameraBlockHint()).toBe('prompt');
    q.mockRejectedValueOnce(new TypeError('camera not supported'));
    expect(await readCameraBlockHint()).toBe('unknown');
  });

  it('isCameraHelpTitle matches the seeded "Allow camera access" title only', () => {
    expect(isCameraHelpTitle('Allow camera access')).toBe(true);
    expect(isCameraHelpTitle('Allow camera access (Android)')).toBe(true);
    expect(isCameraHelpTitle('Allow camera access (iPhone)')).toBe(true);
    expect(isCameraHelpTitle('Allow location')).toBe(false);
    expect(isCameraHelpTitle('Scan a UPI QR')).toBe(false);
  });

  it('isIphoneCameraHelpTitle: only camera guides tagged iPhone / iPad / iOS', () => {
    expect(isIphoneCameraHelpTitle('Allow camera access (iPhone)')).toBe(true);
    expect(isIphoneCameraHelpTitle('Allow camera access – iPad')).toBe(true);
    expect(isIphoneCameraHelpTitle('Allow camera access (Android)')).toBe(false);
    expect(isIphoneCameraHelpTitle('Allow camera access')).toBe(false);
    expect(isIphoneCameraHelpTitle('Install the app on iPhone')).toBe(false); // not a camera guide
  });

  it('pickCameraHelpGuide: iPhone → iPhone guide, others → the non-iPhone guide, either falls back to the only one', () => {
    const ios = { title: 'Allow camera access (iPhone)' };
    const and = { title: 'Allow camera access (Android)' };
    expect(pickCameraHelpGuide([and, ios], 'iphone')).toBe(ios);
    expect(pickCameraHelpGuide([ios, and], 'android')).toBe(and);
    expect(pickCameraHelpGuide([ios, and], 'computer')).toBe(and);
    expect(pickCameraHelpGuide([and], 'iphone')).toBe(and);
    expect(pickCameraHelpGuide([ios], 'android')).toBe(ios);
    expect(pickCameraHelpGuide([], 'iphone')).toBeNull();
  });
});

describe('"Watch how (video)" — runtime Help & videos lookup', () => {
  const topics = (rows: unknown[]) =>
    vi.fn((_url: string) => Promise.resolve(jsonResponse(200, { success: true, data: { topics: rows } })));

  it('sales app + the guide exists with a video → button; tapping it plays the video INLINE (no navigation)', async () => {
    window.history.replaceState({}, '', '/sales/kyc/new');
    const fetchMock = topics([
      { id: 'h1', title: 'Install the app', videoUrl: '/api/help/media?token=a', steps: [] },
      { id: 'h3', title: 'Allow camera access', videoUrl: '/api/help/media?token=cam', steps: [] },
    ]);
    vi.stubGlobal('fetch', fetchMock);
    render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sales/help-topics');
    const btn = screen.getByTestId('g-guide-video');
    expect(btn.textContent).toContain('Watch how (video)');
    expect(btn.tagName).toBe('BUTTON'); // not a link away from the unsaved form
    fireEvent.click(btn);
    expect(screen.getByTestId('g-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=cam');
  });

  it('two versions: iPhone plays the (iPhone) video, Android the (Android) one — ONE lookup; "Show … steps" switches the video', async () => {
    window.history.replaceState({}, '', '/sales/visibility');
    const rows = [
      { id: 'a', title: 'Allow camera access (Android)', videoUrl: '/api/help/media?token=android', steps: [] },
      { id: 'i', title: 'Allow camera access (iPhone)', videoUrl: '/api/help/media?token=iphone', steps: [] },
    ];
    const fetchMock = topics(rows);
    vi.stubGlobal('fetch', fetchMock);
    render(<CameraBlockedGuide env={{ os: 'iphone', browser: 'safari', installed: false, inApp: false }} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    fireEvent.click(screen.getByTestId('g-guide-video'));
    expect(screen.getByTestId('g-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=iphone');
    fireEvent.click(screen.getByTestId('g-guide-os-android'));
    expect(screen.getByTestId('g-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=android');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cleanup();

    const fetch2 = topics(rows);
    vi.stubGlobal('fetch', fetch2);
    render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    fireEvent.click(screen.getByTestId('g-guide-video'));
    expect(screen.getByTestId('g-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=android');
  });

  it('only one version with a video → every device gets it (the iPhone version without a video is ignored)', async () => {
    window.history.replaceState({}, '', '/sales/visibility');
    vi.stubGlobal(
      'fetch',
      topics([
        { id: 'a', title: 'Allow camera access', videoUrl: '/api/help/media?token=only', steps: [] },
        { id: 'i', title: 'Allow camera access (iPhone)', videoUrl: null, steps: [] },
      ]),
    );
    render(<CameraBlockedGuide env={{ os: 'iphone', browser: 'safari', installed: false, inApp: false }} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    fireEvent.click(screen.getByTestId('g-guide-video'));
    expect(screen.getByTestId('g-guide-video-player').getAttribute('src')).toBe('/api/help/media?token=only');
  });

  it('partner app looks up the PARTNER guides', async () => {
    window.history.replaceState({}, '', '/partner/rewards');
    const fetchMock = topics([{ id: 'p1', title: 'Allow camera access', videoUrl: '/v', steps: [] }]);
    vi.stubGlobal('fetch', fetchMock);
    render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/partner/help-topics');
    expect(screen.getByTestId('g-guide-video')).toBeTruthy();
  });

  it('hidden when the guide is missing, has no video, or Help & videos is off (404)', async () => {
    window.history.replaceState({}, '', '/sales/visibility');
    for (const fetchMock of [
      topics([{ id: 'h1', title: 'Install the app', videoUrl: '/v', steps: [] }]),
      topics([{ id: 'h3', title: 'Allow camera access', videoUrl: null, steps: [] }]),
      vi.fn((_url: string) => Promise.resolve(jsonResponse(404, { success: false, error: 'Help & videos is not available' }))),
    ]) {
      vi.stubGlobal('fetch', fetchMock);
      render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
      await flush();
      expect(fetchMock).toHaveBeenCalled();
      expect(screen.queryByTestId('g-guide-video')).toBeNull();
      cleanup();
    }
  });

  it('outside the sales / partner apps (public scratch microsite) → no lookup at all', async () => {
    window.history.replaceState({}, '', '/s/abc123');
    const fetchMock = topics([{ id: 'h3', title: 'Allow camera access', videoUrl: '/v', steps: [] }]);
    vi.stubGlobal('fetch', fetchMock);
    render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="g" />);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('g-guide-video')).toBeNull();
  });
});

describe('focus follows the user action only', () => {
  it('a guide that mounts without a tap on its field does not take focus; the tapped one does', async () => {
    markCameraUserAction('b');
    render(
      <>
        <CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="a" />
        <CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="b" />
      </>,
    );
    await flush();
    expect(document.activeElement).toBe(screen.getByTestId('b-guide-title'));
    expect(document.activeElement).not.toBe(screen.getByTestId('a-guide-title'));
  });

  it('a re-mount (no new tap) does not steal focus again', async () => {
    markCameraUserAction('c');
    const { unmount } = render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="c" />);
    await flush();
    expect(document.activeElement).toBe(screen.getByTestId('c-guide-title'));
    unmount();
    (document.activeElement as HTMLElement | null)?.blur?.();
    render(<CameraBlockedGuide env={ANDROID} hint="unknown" onRetry={() => {}} testIdPrefix="c" />);
    await flush();
    expect(document.activeElement).not.toBe(screen.getByTestId('c-guide-title'));
  });
});

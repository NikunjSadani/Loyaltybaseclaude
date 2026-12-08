/**
 * camera-capture-blocked-guide.test.tsx — the shared live camera's "camera is blocked" guide (lib/camera-guide.ts +
 * components/camera/CameraBlockedGuide.tsx): NotAllowed → two-level guide with the detected device's steps first;
 * Permissions API 'denied' (site) vs 'granted' (phone) wording vs the unsupported fallback; NotFound / NotReadable keep
 * their own short messages; Retry re-requests the camera; the training-video link is hidden until configured.
 *
 * Fake timers; promises are flushed with act() — no real sleeps.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { CameraCapture } from '@/components/ui/camera-capture';
import { detectCameraGuideEnv } from '@/lib/camera-guide';

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';

const realUA = navigator.userAgent;
let getUserMedia: ReturnType<typeof vi.fn>;

function setUA(ua: string) {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true });
}
function setPermissions(value: unknown) {
  Object.defineProperty(window.navigator, 'permissions', { value, configurable: true });
}
function domErr(name: string) {
  return Object.assign(new Error(name), { name });
}
async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}
async function openAndFail(props: Partial<React.ComponentProps<typeof CameraCapture>> = {}) {
  render(<CameraCapture onCapture={() => {}} testIdPrefix="cam" aria-label="Board photo" {...props} />);
  fireEvent.click(screen.getByTestId('cam-open'));
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  getUserMedia = vi.fn().mockRejectedValue(domErr('NotAllowedError'));
  Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  setPermissions(undefined);
  setUA(ANDROID_CHROME);
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    value: vi.fn().mockResolvedValue(undefined),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setUA(realUA);
  vi.restoreAllMocks();
});

describe('CameraCapture — blocked-camera guide', () => {
  it('NotAllowed on Android Chrome → guide with BOTH levels, Android steps first, focus on the heading', async () => {
    await openAndFail();
    const guide = screen.getByTestId('cam-guide');
    expect(guide.getAttribute('data-os')).toBe('android');
    expect(screen.getByTestId('cam-error').getAttribute('data-error')).toBe('denied');

    const phone = screen.getByTestId('cam-guide-level-phone');
    const site = screen.getByTestId('cam-guide-level-site');
    expect(phone.textContent).toContain('Settings → Apps → Chrome → Permissions → Camera');
    expect(phone.textContent).toContain('Allow only while using the app');
    expect(site.textContent).toContain('icon at the left of the address bar');
    expect(site.textContent).toContain('Site settings → Camera');
    // Level 1 (phone) is listed before level 2 (site).
    expect(phone.compareDocumentPosition(site) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('cam-guide-footnote').textContent).toContain('home screen');
    // The old one-liner is gone.
    expect(screen.queryByText(/allow camera permission and retry/)).toBeNull();

    // Accessibility: heading takes focus; the retry button is labelled.
    expect(document.activeElement).toBe(screen.getByTestId('cam-guide-title'));
    expect(screen.getByRole('button', { name: /Retry camera/ })).toBeTruthy();

    // The other platform's steps are one tap away.
    fireEvent.click(screen.getByTestId('cam-guide-os-iphone'));
    expect(screen.getByTestId('cam-guide').getAttribute('data-os')).toBe('iphone');
    expect(screen.getByTestId('cam-guide-level-site').textContent).toContain('“aA”');
  });

  it('iPhone Safari → iPhone steps first (Settings → Apps → Safari → Camera; “aA” → Camera)', async () => {
    setUA(IPHONE_SAFARI);
    await openAndFail();
    expect(screen.getByTestId('cam-guide').getAttribute('data-os')).toBe('iphone');
    expect(screen.getByTestId('cam-guide-level-phone').textContent).toContain('Apps → Safari');
    expect(screen.getByTestId('cam-guide-level-site').textContent).toContain('“aA” in the address bar');
    expect(screen.getByTestId('cam-guide-level-site').textContent).toContain('look for Website Settings → Camera → Allow');
    expect(screen.getByTestId('cam-guide-os-android')).toBeTruthy();
  });

  it('iPhone Chrome → Chrome app steps', async () => {
    setUA(IPHONE_CHROME);
    await openAndFail();
    expect(screen.getByTestId('cam-guide-level-phone').textContent).toContain('Apps → Chrome');
  });

  it("Permissions API 'denied' → \"This website is blocked\", site level marked most likely", async () => {
    setPermissions({ query: vi.fn().mockResolvedValue({ state: 'denied' }) });
    await openAndFail();
    expect(screen.getByTestId('cam-guide').getAttribute('data-hint')).toBe('site');
    expect(screen.getByTestId('cam-guide-title').textContent).toBe('This website is blocked from the camera');
    expect(screen.getByTestId('cam-guide-level-site').getAttribute('data-likely')).toBe('true');
    expect(screen.getByTestId('cam-guide-level-phone').getAttribute('data-likely')).toBe('false');
  });

  it("Permissions API 'granted' but refused → phone may be blocking the browser (phone level badged)", async () => {
    setPermissions({ query: vi.fn().mockResolvedValue({ state: 'granted' }) });
    await openAndFail();
    expect(screen.getByTestId('cam-guide').getAttribute('data-hint')).toBe('device');
    expect(screen.getByTestId('cam-guide-title').textContent).toBe('Your phone may be blocking the browser from the camera');
    expect(screen.getByTestId('cam-guide-level-phone').getAttribute('data-likely')).toBe('true');
  });

  it("Permissions API 'prompt' is NOT treated like 'granted' → \"tap Retry camera and choose Allow\", no badge", async () => {
    setPermissions({ query: vi.fn().mockResolvedValue({ state: 'prompt' }) });
    await openAndFail();
    expect(screen.getByTestId('cam-guide').getAttribute('data-hint')).toBe('prompt');
    expect(screen.getByTestId('cam-guide-title').textContent).toBe('The camera hasn’t been allowed yet');
    expect(screen.getByTestId('cam-guide-intro').textContent!.startsWith('Tap Retry camera and choose Allow when asked')).toBe(true);
    expect(screen.queryByTestId('cam-guide-likely-phone')).toBeNull();
    expect(screen.queryByTestId('cam-guide-likely-site')).toBeNull();
  });

  it('Permissions API unsupported for camera (query throws) → neutral fallback, no crash', async () => {
    setPermissions({ query: vi.fn().mockRejectedValue(new TypeError("'camera' is not a valid PermissionName")) });
    await openAndFail();
    expect(screen.getByTestId('cam-guide-title').textContent).toBe('Camera is blocked');
    expect(screen.getByTestId('cam-guide-level-phone').getAttribute('data-likely')).toBe('false');
    expect(screen.getByTestId('cam-guide-level-site').getAttribute('data-likely')).toBe('false');
  });

  it('SecurityError is treated as a permission block (guide shown)', async () => {
    getUserMedia.mockRejectedValue(domErr('SecurityError'));
    await openAndFail();
    expect(screen.getByTestId('cam-guide')).toBeTruthy();
  });

  it('NotFoundError keeps its own "no camera" message — no permission steps', async () => {
    getUserMedia.mockRejectedValue(domErr('NotFoundError'));
    await openAndFail();
    expect(screen.getByTestId('cam-error').getAttribute('data-error')).toBe('notfound');
    expect(screen.getByText('No camera is available on this device or browser.')).toBeTruthy();
    expect(screen.queryByTestId('cam-guide')).toBeNull();
  });

  it('NotReadableError keeps its own "camera busy" message — no permission steps', async () => {
    getUserMedia.mockRejectedValue(domErr('NotReadableError'));
    await openAndFail();
    expect(screen.getByTestId('cam-error').getAttribute('data-error')).toBe('busy');
    expect(screen.getByText(/The camera is in use by another photo or app/)).toBeTruthy();
    expect(screen.queryByTestId('cam-guide')).toBeNull();
  });

  it('Retry camera re-requests the camera and shows the live preview once allowed', async () => {
    await openAndFail();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: vi.fn() }] });
    fireEvent.click(screen.getByTestId('cam-retry'));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('cam-guide')).toBeNull();
    expect(screen.getByTestId('cam-video')).toBeTruthy();
  });

  it('Retry that is refused again brings the guide back', async () => {
    await openAndFail();
    fireEvent.click(screen.getByTestId('cam-retry'));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('cam-guide')).toBeTruthy();
  });

  it('Retry camera comes first; "reload" appears only as the last resort, with the real button label + data-loss warning', async () => {
    await openAndFail();
    const guide = screen.getByTestId('cam-guide');
    const retry = screen.getByTestId('cam-retry');
    const firstLevel = screen.getByTestId('cam-guide-level-phone');
    expect(retry.compareDocumentPosition(firstLevel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const lvl of ['phone', 'site']) {
      expect(screen.getByTestId(`cam-guide-level-${lvl}`).textContent!.toLowerCase()).not.toContain('reload');
    }
    const last = screen.getByTestId('cam-guide-last-resort').textContent!;
    expect(last).toContain('Last resort: reload the page and tap “Open camera” again');
    expect(last).toContain('will be lost');
    // "reload" appears exactly once in the whole guide — in the last-resort line.
    expect(guide.textContent!.toLowerCase().split('reload').length - 1).toBe(1);
  });

  it('Android phone level includes the Android 12+ quick-settings "Camera access" switch', async () => {
    await openAndFail();
    expect(screen.getByTestId('cam-guide-level-phone').textContent).toContain('quick settings) and make sure “Camera access” is on');
  });

  it('busy message mentions the quick-settings Camera access switch (Android only)', async () => {
    getUserMedia.mockRejectedValue(domErr('NotReadableError'));
    await openAndFail();
    expect(screen.getByTestId('cam-error').textContent).toContain('“Camera access” switch in quick settings is off');
  });

  it('busy message on iPhone / computer has NO quick-settings switch (there is none there)', async () => {
    for (const ua of [IPHONE_SAFARI, IPHONE_CHROME, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36']) {
      setUA(ua);
      getUserMedia.mockRejectedValue(domErr('NotReadableError'));
      await openAndFail();
      const msg = screen.getByTestId('cam-error').textContent!;
      expect(msg).toContain('The camera is in use by another photo or app');
      expect(msg).toContain('close the other app');
      expect(msg).not.toContain('quick settings');
      expect(msg).not.toContain('Camera access');
      cleanup();
    }
  });

  it('no Help & videos guide outside the sales/partner apps → no "Watch how (video)"', async () => {
    await openAndFail();
    expect(screen.queryByTestId('cam-guide-video')).toBeNull();
  });
});

describe('detectCameraGuideEnv', () => {
  it('maps OS + browser', () => {
    expect(detectCameraGuideEnv(ANDROID_CHROME, 'android')).toEqual({ os: 'android', browser: 'chrome', installed: false, inApp: false });
    expect(detectCameraGuideEnv(IPHONE_SAFARI, 'ios-safari').browser).toBe('safari');
    expect(detectCameraGuideEnv(IPHONE_CHROME, 'ios-safari').browser).toBe('chrome');
    expect(detectCameraGuideEnv(IPHONE_CHROME, 'ios-app')).toEqual({ os: 'iphone', browser: 'safari', installed: true, inApp: false });
    expect(detectCameraGuideEnv('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36', 'desktop').os).toBe('computer');
  });
});

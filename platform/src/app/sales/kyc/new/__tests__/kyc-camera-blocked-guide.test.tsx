/**
 * KYC owner / store-board photo camera (the full-screen overlay in sales/kyc/new/page.tsx) → the shared camera error
 * panel (lib/camera-guide + components/camera/CameraErrorPanel):
 *   KC1: NotAllowed → the step-by-step guide inside the overlay (scrollable), Close still there
 *   KC2: NotReadable (busy) → short message, no permission steps
 *   KC3: Retry camera re-requests the camera; once allowed the live preview + shutter return
 *
 * Page-level harness (mirrors kyc-reentry-prefill RP3): pick a fresh outlet → Continue → the Basic step's
 * "Tap to open camera" (Owner Photo). waitFor polling only — no sleeps.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...p}>{children}</a>,
}));
vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));

import NewKYCPage from '../page';

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const realUA = navigator.userAgent;
const realMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices');
const domErr = (name: string) => Object.assign(new Error(name), { name });
let getUserMedia: ReturnType<typeof vi.fn>;

function installFetch() {
  const outlets = { success: true, data: { outlets: [
    { id: 'OUT3', outletCode: 'O3', name: 'Outlet C Fresh', mobile: '7000000003', type: 'SSS', kycStatus: 'NOT_STARTED', kycId: '', existingKyc: null },
  ] } };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (String(url).includes('/api/sales/outlets')) return Promise.resolve({ ok: true, json: () => Promise.resolve(outlets) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
  }));
}

async function openOwnerPhotoCamera() {
  render(<NewKYCPage />);
  fireEvent.click(await screen.findByTestId('outlet-dropdown-trigger', {}, { timeout: 15_000 }));
  fireEvent.click(await screen.findByTestId('outlet-option-OUT3'));
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  const slots = await screen.findAllByText(/tap to open camera/i, {}, { timeout: 15_000 });
  fireEvent.click(slots[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem('token', 'tok');
  window.history.replaceState({}, '', '/sales/kyc/new');
  installFetch();
  getUserMedia = vi.fn().mockRejectedValue(domErr('NotAllowedError'));
  Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  Object.defineProperty(window.navigator, 'permissions', { value: undefined, configurable: true });
  Object.defineProperty(window.navigator, 'userAgent', { value: ANDROID_CHROME, configurable: true });
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { value: vi.fn().mockResolvedValue(undefined), configurable: true, writable: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  Object.defineProperty(window.navigator, 'userAgent', { value: realUA, configurable: true });
  if (realMediaDevices) Object.defineProperty(window.navigator, 'mediaDevices', realMediaDevices);
});

describe('KYC photo camera — blocked-camera guide', () => {
  it('KC1: NotAllowed → step-by-step guide inside the scrollable overlay; Close still closes', async () => {
    await openOwnerPhotoCamera();
    const guide = await screen.findByTestId('kyc-camera-guide', {}, { timeout: 15_000 });
    expect(guide.getAttribute('data-os')).toBe('android');
    expect(screen.getByTestId('kyc-camera-guide-level-phone').textContent).toContain('Settings → Apps → Chrome → Permissions → Camera');
    expect(screen.getByTestId('kyc-camera-guide-level-site')).toBeTruthy();
    expect(screen.getByTestId('kyc-camera-error-wrap').className).toContain('overflow-y-auto');
    expect(screen.queryByRole('button', { name: 'Capture photo' })).toBeNull(); // no shutter while blocked
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('kyc-camera-guide')).toBeNull());
  }, 30_000);

  it('KC2: NotReadable (busy) → short message, no permission steps', async () => {
    getUserMedia.mockRejectedValue(domErr('NotReadableError'));
    await openOwnerPhotoCamera();
    const err = await screen.findByTestId('kyc-camera-error', {}, { timeout: 15_000 });
    expect(err.getAttribute('data-error')).toBe('busy');
    expect(screen.getByText(/The camera is in use by another photo or app/)).toBeTruthy();
    expect(screen.queryByTestId('kyc-camera-guide')).toBeNull();
  }, 30_000);

  it('KC3: Retry camera re-requests the camera; once allowed the preview + shutter return', async () => {
    await openOwnerPhotoCamera();
    await screen.findByTestId('kyc-camera-guide', {}, { timeout: 15_000 });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: vi.fn() }] });
    fireEvent.click(screen.getByTestId('kyc-camera-retry'));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('kyc-camera-error')).toBeNull());
    expect(screen.getByLabelText('Camera preview')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Capture photo' })).toBeTruthy();
  }, 30_000);

  it('KC4: Flip stops the previous stream before opening the other camera (no leak / camera light stays off)', async () => {
    const stopA = vi.fn();
    const stopB = vi.fn();
    getUserMedia
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopA }] })
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopB }] });
    await openOwnerPhotoCamera();
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    const video = (await screen.findByLabelText('Camera preview')) as HTMLVideoElement & { srcObject: unknown };
    await waitFor(() => expect(video.srcObject).toBeTruthy()); // stream A is live
    expect(stopA).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Flip camera' }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(stopA).toHaveBeenCalled();
    expect(stopB).not.toHaveBeenCalled();
    // Closing stops the current one too.
    fireEvent.click(screen.getByRole('button', { name: 'Close camera' }));
    await waitFor(() => expect(stopB).toHaveBeenCalled());
  }, 30_000);

  it('KC5: the guide names the real button ("Tap to open camera") in its last-resort line', async () => {
    await openOwnerPhotoCamera();
    const last = await screen.findByTestId('kyc-camera-guide-last-resort', {}, { timeout: 15_000 });
    expect(last.textContent).toContain('tap “Tap to open camera” again');
    expect(last.textContent).toContain('will be lost');
  }, 30_000);
});

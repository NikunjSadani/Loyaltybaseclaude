/**
 * camera-surfaces-blocked-guide.test.tsx — every in-app camera outside the shared CameraCapture routes its getUserMedia
 * failure through the shared classifier + CameraErrorPanel:
 *   • KYC UPI QR scan          (components/bank-or-upi-section.tsx)
 *   • scheme photo field       (SchemeFormRenderer CAMERA)
 *   • scheme UPI QR scan field (SchemeFormRenderer UPI_QR_SCAN)
 *   • scratch outlet UPI step  (components/scratch/UpiStep.tsx)
 * For each: NotAllowed → the step-by-step guide; NotReadable (busy) / NotFound (no camera) keep their short messages
 * with NO permission steps; Retry re-requests the camera; the flow's own non-camera fallback stays reachable.
 * (The KYC owner/board photo overlay is covered in app/sales/kyc/new/__tests__/kyc-camera-blocked-guide.test.tsx.)
 *
 * Fake timers; promises are flushed with act() — no real sleeps.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

vi.mock('jsqr', () => ({ default: vi.fn().mockReturnValue(null) }));
const settings = vi.fn(() => ({ salesApp: { upiEnabled: true, upiManualEntry: true } }));
vi.mock('@/lib/gifsy-settings', () => ({ getGifsySettings: () => settings() }));
vi.mock('@/lib/schemes', () => ({
  schemeApi: { enroll: vi.fn(), uploadMedia: vi.fn(), sendOtp: vi.fn(), verifyOtp: vi.fn() },
}));

import { BankOrUpiSection } from '@/components/bank-or-upi-section';
import { SchemeFormRenderer } from '@/components/schemes/SchemeFormRenderer';
import { UpiStep } from '@/components/scratch/UpiStep';
import { classifyCameraError } from '@/lib/camera-guide';
import type { EnrollmentFormSchema } from '@/lib/scheme-types';

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const realUA = navigator.userAgent;
const realMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices');
let getUserMedia: ReturnType<typeof vi.fn>;

const domErr = (name: string) => Object.assign(new Error(name), { name });
const fakeStream = () => ({ getTracks: () => [{ stop: vi.fn() }] });
async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  settings.mockReturnValue({ salesApp: { upiEnabled: true, upiManualEntry: true } });
  getUserMedia = vi.fn().mockRejectedValue(domErr('NotAllowedError'));
  Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  Object.defineProperty(window.navigator, 'permissions', { value: undefined, configurable: true });
  Object.defineProperty(window.navigator, 'userAgent', { value: ANDROID_CHROME, configurable: true });
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    value: vi.fn().mockResolvedValue(undefined),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(window.navigator, 'userAgent', { value: realUA, configurable: true });
  if (realMediaDevices) Object.defineProperty(window.navigator, 'mediaDevices', realMediaDevices);
  vi.restoreAllMocks();
});

/** Shared assertions for one surface: guide on NotAllowed, short messages for busy/notfound, Retry re-requests. */
function surfaceSuite(
  name: string,
  prefix: string,
  mount: () => void,
  open: () => void,
  opts: { fallback?: () => void; openedTestId?: string } = {},
) {
  describe(name, () => {
    it('NotAllowed → the step-by-step guide (both levels, Android first), focus on its heading', async () => {
      mount();
      open();
      await flush();
      expect(screen.getByTestId(`${prefix}-error`).getAttribute('data-error')).toBe('denied');
      const guide = screen.getByTestId(`${prefix}-guide`);
      expect(guide.getAttribute('data-os')).toBe('android');
      expect(screen.getByTestId(`${prefix}-guide-level-phone`).textContent).toContain('Settings → Apps → Chrome → Permissions → Camera');
      expect(screen.getByTestId(`${prefix}-guide-level-site`)).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByTestId(`${prefix}-guide-title`));
      opts.fallback?.();
    });

    it('NotReadable (busy) keeps its short message — no permission steps', async () => {
      getUserMedia.mockRejectedValue(domErr('NotReadableError'));
      mount();
      open();
      await flush();
      expect(screen.getByTestId(`${prefix}-error`).getAttribute('data-error')).toBe('busy');
      expect(screen.getByText(/The camera is in use by another photo or app/)).toBeTruthy();
      expect(screen.queryByTestId(`${prefix}-guide`)).toBeNull();
    });

    it('NotFound (no camera) keeps its short message — no permission steps', async () => {
      getUserMedia.mockRejectedValue(domErr('NotFoundError'));
      mount();
      open();
      await flush();
      expect(screen.getByTestId(`${prefix}-error`).getAttribute('data-error')).toBe('notfound');
      expect(screen.getByText('No camera is available on this device or browser.')).toBeTruthy();
      expect(screen.queryByTestId(`${prefix}-guide`)).toBeNull();
    });

    it('Retry camera re-requests the camera (and the live view opens once allowed)', async () => {
      mount();
      open();
      await flush();
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      getUserMedia.mockResolvedValueOnce(fakeStream());
      fireEvent.click(screen.getByTestId(`${prefix}-retry`));
      await flush();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId(`${prefix}-error`)).toBeNull();
      if (opts.openedTestId) expect(screen.getByTestId(opts.openedTestId)).toBeTruthy();
    });
  });
}

// ── KYC UPI QR scan (BankOrUpiSection) ──
surfaceSuite(
  'KYC UPI QR scan (BankOrUpiSection)',
  'kyc-upi-qr',
  () =>
    render(
      <BankOrUpiSection
        paymentMode="upi"
        onPaymentModeChange={vi.fn()}
        bankName=""
        accountHolderName=""
        accountNumber=""
        ifscCode=""
        onFieldChange={() => () => {}}
        upiId=""
        onUpiChange={vi.fn()}
      />,
    ),
  () => fireEvent.click(screen.getByRole('button', { name: /scan qr code/i })),
  {
    openedTestId: 'qr-camera-view',
    fallback: () => {
      // Manual UPI entry stays usable and says so.
      expect(screen.getByTestId('kyc-upi-qr-guide-fallback').textContent).toContain('type the UPI ID');
      const input = screen.getByTestId('manual-upi-input') as HTMLInputElement;
      expect(input.disabled).toBe(false);
      fireEvent.change(input, { target: { value: 'shop@okaxis' } });
      expect(screen.queryByTestId('kyc-upi-qr-guide')).toBeNull(); // typing takes over → guide cleared
    },
  },
);

// ── Scheme photo field (CAMERA) ──
const cameraSchema: EnrollmentFormSchema = {
  captureGpsOnSubmit: false,
  requireOtp: false,
  fields: [{ id: 'shop', type: 'CAMERA', label: 'Shop photo', required: true, order: 0 }],
};
surfaceSuite(
  'Scheme photo field (CAMERA)',
  'scheme-camera-shop',
  () =>
    render(
      <SchemeFormRenderer schema={cameraSchema} context={{ schemeId: 's1', mode: 'SELF', outletApproved: false }} onSubmitted={vi.fn()} />,
    ),
  () => fireEvent.click(screen.getByRole('button', { name: /capture photo/i })),
);

// ── Scheme UPI QR field (UPI_QR_SCAN) ──
const qrSchema: EnrollmentFormSchema = {
  captureGpsOnSubmit: false,
  requireOtp: false,
  fields: [{ id: 'upi', type: 'UPI_QR_SCAN', label: 'Shop owner UPI', required: true, order: 0 }],
};
surfaceSuite(
  'Scheme UPI QR field (UPI_QR_SCAN)',
  'scheme-qr-upi',
  () =>
    render(
      <SchemeFormRenderer schema={qrSchema} context={{ schemeId: 's1', mode: 'SELF', outletApproved: false }} onSubmitted={vi.fn()} />,
    ),
  () => fireEvent.click(screen.getByRole('button', { name: /scan upi qr/i })),
  { openedTestId: 'upi-qr-camera-view' },
);

// ── Scratch outlet UPI step ──
surfaceSuite(
  'Scratch outlet UPI step (UpiStep)',
  'sc-camera',
  () =>
    render(
      <UpiStep
        upi={{ present: false, maskedUpi: null, locked: false }}
        termsUrl={null}
        submitting={false}
        serverError={null}
        onSubmit={vi.fn()}
      />,
    ),
  () => fireEvent.click(screen.getByRole('button', { name: /scan upi qr code/i })),
  {
    fallback: () => {
      expect(screen.getByTestId('sc-camera-guide-fallback').textContent).toContain('type your UPI ID below');
      // The microsite has no tenant brand colour — the Retry button carries the scratch purple.
      expect(screen.getByTestId('sc-camera-retry').className).toContain('bg-purple-700');
      const input = screen.getByLabelText('UPI ID') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'shop@okaxis' } });
      expect(screen.queryByTestId('sc-camera-guide')).toBeNull();
    },
  },
);

// ── Surface-specific fallbacks + fixes ──
describe('KYC / partner UPI QR — QR-only tenant + preview failure', () => {
  const props = (onPaymentModeChange = vi.fn()) => ({
    paymentMode: 'upi' as const,
    onPaymentModeChange,
    bankName: '',
    accountHolderName: '',
    accountNumber: '',
    ifscCode: '',
    onFieldChange: () => () => {},
    upiId: '',
    onUpiChange: vi.fn(),
  });

  it('QR-only tenant (no manual UPI): the guide offers "Or switch to Bank Account instead", which switches the mode', async () => {
    settings.mockReturnValue({ salesApp: { upiEnabled: true, upiManualEntry: false } });
    const onMode = vi.fn();
    render(<BankOrUpiSection {...props(onMode)} />);
    fireEvent.click(screen.getByRole('button', { name: /scan qr code/i }));
    await flush();
    expect(screen.getByTestId('kyc-upi-qr-guide')).toBeTruthy();
    fireEvent.click(screen.getByTestId('kyc-upi-qr-use-bank'));
    expect(onMode).toHaveBeenCalledWith('bank');
  });

  it('a mandate-pinned UPI mode (no toggle) does not offer the bank switch', async () => {
    settings.mockReturnValue({ salesApp: { upiEnabled: true, upiManualEntry: false } });
    render(<BankOrUpiSection {...props()} lockedMode="upi" />);
    fireEvent.click(screen.getByRole('button', { name: /scan qr code/i }));
    await flush();
    expect(screen.getByTestId('kyc-upi-qr-guide')).toBeTruthy();
    expect(screen.queryByTestId('kyc-upi-qr-use-bank')).toBeNull();
  });

  it('camera allowed but video.play() fails → a visible message (was silent)', async () => {
    getUserMedia.mockResolvedValue(fakeStream());
    // The global test setup may stub play() on HTMLVideoElement itself — override it there for this test only.
    const saved = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'play');
    Object.defineProperty(HTMLVideoElement.prototype, 'play', {
      value: vi.fn().mockRejectedValue(domErr('NotAllowedError')),
      configurable: true,
      writable: true,
    });
    try {
      render(<BankOrUpiSection {...props()} />);
      fireEvent.click(screen.getByRole('button', { name: /scan qr code/i }));
      await flush();
      expect(screen.getByTestId('kyc-upi-qr-start-failed').textContent).toContain('preview didn’t start');
      expect(screen.queryByTestId('qr-camera-view')).toBeNull();
    } finally {
      if (saved) Object.defineProperty(HTMLVideoElement.prototype, 'play', saved);
      else delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).play;
    }
  });
});

describe('Scheme fields — Cancel back to the scanned UPI ID; Retake shows the live camera', () => {
  it('UPI QR: a refused Rescan offers Cancel, which returns to the previously scanned UPI ID', async () => {
    const jsqr = (await import('jsqr')).default as unknown as ReturnType<typeof vi.fn>;
    const ctx = { drawImage: vi.fn(), getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })) };
    const getCtx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    jsqr.mockReturnValueOnce({ data: 'upi://pay?pa=merchant@okhdfc&pn=M' });
    getUserMedia.mockResolvedValueOnce(fakeStream());
    render(<SchemeFormRenderer schema={qrSchema} context={{ schemeId: 's1', mode: 'SELF', outletApproved: false }} onSubmitted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /scan upi qr/i }));
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await flush();
    expect(screen.getByText('merchant@okhdfc')).toBeTruthy();

    // Rescan → refused → guide + Cancel; Cancel → back to the scanned ID.
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    await flush();
    expect(screen.getByTestId('scheme-qr-upi-guide')).toBeTruthy();
    expect(screen.queryByText('merchant@okhdfc')).toBeNull();
    fireEvent.click(screen.getByTestId('scheme-qr-upi-cancel'));
    expect(screen.getByText('merchant@okhdfc')).toBeTruthy();
    expect(screen.queryByTestId('scheme-qr-upi-guide')).toBeNull();
    getCtx.mockRestore();
  });

  it('photo: Retake of a captured photo shows the LIVE camera (was hidden behind "Captured" with the stream running)', async () => {
    const { schemeApi } = await import('@/lib/schemes');
    vi.mocked(schemeApi.uploadMedia).mockResolvedValue({ success: true, data: { key: 'k1' } } as never);
    const getCtx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      value(cb: (b: Blob) => void) {
        cb(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }));
      },
      configurable: true,
      writable: true,
    });
    getUserMedia.mockResolvedValue(fakeStream());
    render(<SchemeFormRenderer schema={cameraSchema} context={{ schemeId: 's1', mode: 'SELF', outletApproved: false }} onSubmitted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /capture photo/i }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /^capture$/i }));
    await flush();
    expect(screen.getByText('Captured')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Shop photo', { selector: 'video' })).toBeTruthy();
    expect(screen.queryByText('Captured')).toBeNull();
    getCtx.mockRestore();
  });

  it('photo: a refused Retake keeps the captured photo and offers Cancel', async () => {
    const { schemeApi } = await import('@/lib/schemes');
    vi.mocked(schemeApi.uploadMedia).mockResolvedValue({ success: true, data: { key: 'k1' } } as never);
    const getCtx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      value(cb: (b: Blob) => void) {
        cb(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }));
      },
      configurable: true,
      writable: true,
    });
    getUserMedia.mockResolvedValueOnce(fakeStream());
    render(<SchemeFormRenderer schema={cameraSchema} context={{ schemeId: 's1', mode: 'SELF', outletApproved: false }} onSubmitted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /capture photo/i }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /^capture$/i }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
    await flush();
    expect(screen.getByText('Captured')).toBeTruthy();
    expect(screen.getByTestId('scheme-camera-shop-guide')).toBeTruthy();
    fireEvent.click(screen.getByTestId('scheme-camera-shop-cancel'));
    expect(screen.queryByTestId('scheme-camera-shop-guide')).toBeNull();
    expect(screen.getByText('Captured')).toBeTruthy();
    getCtx.mockRestore();
  });
});

describe('classifyCameraError (shared by all six cameras)', () => {
  it('maps DOMException names', () => {
    expect(classifyCameraError(domErr('NotAllowedError'))).toBe('denied');
    expect(classifyCameraError(domErr('SecurityError'))).toBe('denied');
    expect(classifyCameraError(domErr('NotReadableError'))).toBe('busy');
    expect(classifyCameraError(domErr('TrackStartError'))).toBe('busy');
    expect(classifyCameraError(domErr('NotFoundError'))).toBe('notfound');
    expect(classifyCameraError(domErr('OverconstrainedError'))).toBe('notfound');
  });
  it('no camera API at all → notfound (never the permission guide)', () => {
    Object.defineProperty(window.navigator, 'mediaDevices', { value: undefined, configurable: true });
    expect(classifyCameraError(new Error('no camera API'))).toBe('notfound');
  });
});

'use client';

/**
 * UPI capture on the outlet page (design §7.2, M5). QR scan (jsqr dynamic import — same pattern as
 * components/bank-or-upi-section.tsx, parsed with lib/upi-utils `parseUpiFromQr`) OR typed entry with a confirm field.
 * A UPI already saved for the outlet in this campaign is shown masked and only confirmed (locked — M5).
 * Two SEPARATE checkboxes (owner decision, plan §2 "Outlet page"): (1) T&C, (2) consent that the reward is paid to
 * this UPI ID. Each has its own id/label (the old app shared one id between two boxes). Submit needs BOTH; the API
 * receives `acceptTerms` from box 1 and `acceptConsent` from box 2.
 * Every failure is shown (never silent): camera refusals via the shared CameraErrorPanel (a step-by-step "camera is
 * blocked" guide that takes focus; busy / no-camera as a role="alert" box), everything else in a role="alert" box. An old error is cleared as
 * soon as the outlet changes its input or a scan succeeds (UI/UX audit), and a disabled submit always says why.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isValidUpiId, parseUpiFromQr } from '@/lib/upi-utils';
import type { PublicUpi } from './scratch-public-api';
import { CameraErrorPanel } from '@/components/camera/CameraErrorPanel';
import { classifyCameraError, hasCameraApi, markCameraUserAction, type CameraErrorKind } from '@/lib/camera-guide';

export interface UpiSubmit {
  upiId?: string;
  method: 'QR' | 'MANUAL';
  acceptTerms: boolean;
  acceptConsent: boolean;
}

export function UpiStep({
  upi,
  termsUrl,
  submitting,
  serverError,
  onSubmit,
  onEdit,
}: {
  upi: PublicUpi;
  termsUrl: string | null;
  submitting: boolean;
  serverError: string | null;
  onSubmit: (v: UpiSubmit) => void;
  /** Called on any change of the outlet's input, so the parent can drop a stale server error. */
  onEdit?: () => void;
}) {
  const [upiId, setUpiId] = useState('');
  const [confirm, setConfirm] = useState('');
  const [method, setMethod] = useState<'QR' | 'MANUAL'>('MANUAL');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [acceptConsent, setAcceptConsent] = useState(false);
  const accepted = acceptTerms && acceptConsent;
  const [localError, setLocalError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  /** Why the camera could not start (shared classification) — shown via the shared camera error panel. */
  const [camKind, setCamKind] = useState<CameraErrorKind | null>(null);

  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;
  /** Any new input makes earlier messages stale. */
  const edited = useCallback(() => {
    setLocalError(null);
    onEditRef.current?.();
  }, []);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanGen = useRef(0);

  /** Scan / Retry tap: clear old messages, note the user action (focus may move to the guide), start scanning. */
  const startScan = () => {
    setCameraError(null);
    setCamKind(null);
    markCameraUserAction('sc-camera');
    setScanning(true);
  };

  const stopCamera = useCallback(() => {
    scanGen.current++;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setScanning(false);
  }, []);

  useEffect(() => {
    if (!scanning) return;
    const gen = ++scanGen.current;
    const current = () => scanGen.current === gen;
    let timer: ReturnType<typeof setInterval> | undefined;
    (async () => {
      let stream: MediaStream;
      try {
        if (!hasCameraApi()) throw new Error('no camera API');
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      } catch (err) {
        // Shared classification → the shared camera error panel (step-by-step guide when blocked). Typing the UPI ID
        // below stays available.
        if (current()) {
          setCamKind(classifyCameraError(err));
          setScanning(false);
        }
        return;
      }
      try {
        if (!current()) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        if (!current()) return;
        timer = setInterval(() => {
          const video = videoRef.current;
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext('2d');
          if (!video || !canvas || !ctx) return;
          canvas.width = video.videoWidth || 320;
          canvas.height = video.videoHeight || 240;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          import('jsqr').then(({ default: jsqr }) => {
            if (!current()) return;
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const result = jsqr(img.data, img.width, img.height);
            if (!result) return;
            const vpa = parseUpiFromQr(result.data);
            if (vpa) {
              setUpiId(vpa);
              setConfirm(vpa);
              setMethod('QR');
              setCameraError(null);
              setCamKind(null);
              edited();
              stopCamera();
            } else {
              setCameraError('That QR code does not contain a UPI ID. Scan your UPI payment QR, or type your UPI ID below.');
            }
          });
        }, 300);
      } catch {
        if (current()) {
          // The camera opened but the preview failed to start (not a permission problem — that is handled above).
          setCameraError('The camera could not start. Tap Scan UPI QR code to try again, or type your UPI ID below.');
          setScanning(false);
        }
      }
    })();
    return () => {
      scanGen.current++;
      if (timer) clearInterval(timer);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [scanning, stopCamera, edited]);

  const submit = () => {
    setLocalError(null);
    if (!acceptTerms) {
      setLocalError('Please accept the terms and conditions to continue.');
      return;
    }
    if (!acceptConsent) {
      setLocalError('Please confirm that your reward will be paid to this UPI ID to continue.');
      return;
    }
    if (upi.locked) {
      onSubmit({ method: 'MANUAL', acceptTerms, acceptConsent });
      return;
    }
    const v = upiId.trim();
    if (!isValidUpiId(v)) {
      setLocalError('Please enter a valid UPI ID (for example name@bank).');
      return;
    }
    if (method === 'MANUAL' && v.toLowerCase() !== confirm.trim().toLowerCase()) {
      setLocalError('The two UPI IDs do not match. Please type the same UPI ID in both boxes.');
      return;
    }
    onSubmit({ upiId: v, method, acceptTerms, acceptConsent });
  };

  const error = localError ?? serverError;

  return (
    <div className="space-y-5">
      {upi.locked ? (
        <div className="rounded-lg bg-purple-50 p-4">
          <p className="text-sm font-semibold text-purple-900">Your saved UPI ID</p>
          <p className="mt-1 font-mono text-lg text-purple-900">{upi.maskedUpi}</p>
          <p className="mt-1 text-xs text-gray-600">
            This UPI ID was saved for your outlet earlier in this campaign. Your reward will be paid to it. Contact your
            sales representative if it is wrong.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {!scanning ? (
            <button
              type="button"
              onClick={startScan}
              className="h-12 w-full rounded-lg border-2 border-purple-600 font-semibold text-purple-700"
            >
              <span aria-hidden="true">📷</span> {upiId && method === 'QR' ? 'Re-scan UPI QR code' : 'Scan UPI QR code'}
            </button>
          ) : (
            <div className="space-y-2">
              <div className="relative overflow-hidden rounded-lg bg-black">
                <video ref={videoRef} className="h-56 w-full object-cover" playsInline muted />
                <canvas ref={canvasRef} className="hidden" />
              </div>
              <button type="button" onClick={stopCamera} className="h-10 w-full rounded-lg bg-gray-200 text-sm font-semibold">
                Stop scanning
              </button>
            </div>
          )}
          {!scanning && camKind && (
            <CameraErrorPanel
              kind={camKind}
              onRetry={startScan}
              actionLabel={upiId && method === 'QR' ? 'Re-scan UPI QR code' : 'Scan UPI QR code'}
              testIdPrefix="sc-camera"
              footer="Or type your UPI ID below."
              // The public microsite has no tenant brand colour — use the scratch purple.
              retryClassName="bg-purple-700 hover:bg-purple-800"
              linkClassName="text-purple-700"
            />
          )}
          {cameraError && (
            <p role="alert" className="rounded-md bg-amber-50 p-2 text-sm text-amber-800">
              {cameraError}
            </p>
          )}
          <p className="text-center text-sm text-gray-500">OR</p>
          <div className="space-y-1">
            <label htmlFor="sc-upi" className="text-sm font-semibold text-purple-900">
              UPI ID
            </label>
            <input
              id="sc-upi"
              type="text"
              inputMode="email"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder="name@bank"
              value={upiId}
              onChange={(e) => {
                scanGen.current++;
                setUpiId(e.target.value);
                setMethod('MANUAL');
                setCameraError(null);
                setCamKind(null);
                edited();
              }}
              className="h-12 w-full rounded-lg border border-gray-300 px-3"
            />
          </div>
          {method === 'MANUAL' && (
            <div className="space-y-1">
              <label htmlFor="sc-upi-confirm" className="text-sm font-semibold text-purple-900">
                Confirm UPI ID
              </label>
              <input
                id="sc-upi-confirm"
                type="text"
                inputMode="email"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="Type it again"
                value={confirm}
                onChange={(e) => {
                  setConfirm(e.target.value);
                  edited();
                }}
                className="h-12 w-full rounded-lg border border-gray-300 px-3"
              />
            </div>
          )}
          {method === 'QR' && upiId && <p className="text-sm font-semibold text-emerald-700"><span aria-hidden="true">✓</span> UPI ID scanned</p>}
          <p className="text-xs text-gray-600">Your reward will be paid to this UPI ID.</p>
        </div>
      )}

      <div className="space-y-3">
        <div className="flex items-start gap-2">
          <input
            id="sc-accept-terms"
            type="checkbox"
            // Walkthrough #2 F-f: the link inside the label is left out of the computed name by some engines ("I agree
            // to the ."), so the full name is given explicitly. The visible label + link are unchanged.
            aria-label="I agree to the Terms and Conditions"
            checked={acceptTerms}
            onChange={(e) => {
              setAcceptTerms(e.target.checked);
              edited();
            }}
            className="mt-1 h-5 w-5 shrink-0 accent-purple-700"
          />
          <label htmlFor="sc-accept-terms" className="text-sm text-gray-800">
            I agree to the{' '}
            {termsUrl ? (
              <a href={termsUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-purple-700 underline">
                Terms and Conditions
              </a>
            ) : (
              'Terms and Conditions'
            )}
            .
          </label>
        </div>
        <div className="flex items-start gap-2">
          <input
            id="sc-accept-consent"
            type="checkbox"
            checked={acceptConsent}
            onChange={(e) => {
              setAcceptConsent(e.target.checked);
              edited();
            }}
            className="mt-1 h-5 w-5 shrink-0 accent-purple-700"
          />
          <label htmlFor="sc-accept-consent" className="text-sm text-gray-800">
            I consent to share my UPI ID for verification and agree that my reward under this campaign will be paid to
            this UPI ID. It will be used only to process my rewards.
          </label>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-700">
          {error}
        </p>
      )}

      {!accepted && (
        <p id="sc-upi-submit-hint" className="text-center text-sm font-semibold text-purple-900">
          {!acceptTerms && !acceptConsent
            ? 'Tick both boxes above to continue.'
            : !acceptTerms
              ? 'Tick the Terms and Conditions box above to continue.'
              : 'Tick the box agreeing that your reward is paid to this UPI ID to continue.'}
        </p>
      )}

      <button
        type="button"
        onClick={submit}
        disabled={!accepted || submitting}
        aria-describedby={!accepted ? 'sc-upi-submit-hint' : undefined}
        className="h-14 w-full rounded-lg bg-purple-700 text-lg font-semibold text-white disabled:opacity-50"
      >
        {submitting ? 'Saving…' : 'Continue to Scratch Cards'}
      </button>
    </div>
  );
}

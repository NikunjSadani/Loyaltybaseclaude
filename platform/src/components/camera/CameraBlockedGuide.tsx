'use client';

/**
 * CameraBlockedGuide — the step-by-step "camera is blocked" guide (lib/camera-guide.ts), shown in place of the
 * live camera when getUserMedia is refused. Same visual language + pattern as the location gate's
 * `LocationGatePanel`: amber panel, a heading that takes focus (only when the rep just tapped this field's camera),
 * numbered steps, one prominent "Retry camera" button. Shows the detected device's steps first, with a switch to the
 * other device's steps. Usually rendered through `CameraErrorPanel`.
 *
 * It detects the device itself and asks the Permissions API (site vs phone vs not-yet-asked) itself on every mount —
 * so a retry that is refused again re-checks. "Watch how (video)" appears only when the tenant's Help & videos guide
 * "Allow camera access" exists (runtime lookup, lib/camera-help-guide.ts) and plays INLINE — never a navigation that
 * would wipe an unsaved KYC / scheme form. With an "(iPhone)" version too, the video follows the device whose steps
 * are shown.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CameraOff, PlayCircle, RefreshCw } from 'lucide-react';
import {
  CAMERA_GUIDE_OS_LABEL,
  cameraGuide,
  consumeCameraUserAction,
  currentCameraGuideEnv,
  envForOs,
  readCameraBlockHint,
  type CameraBlockHint,
  type CameraGuideEnv,
  type CameraGuideOs,
} from '@/lib/camera-guide';
import { findCameraHelpGuides, pickCameraHelpGuide, type CameraHelpGuide } from '@/lib/camera-help-guide';

export interface CameraBlockedGuideProps {
  /** Re-requests the camera. */
  onRetry: () => void;
  disabled?: boolean;
  /** The surface's own button that opens the camera ("Tap to open camera", "Scan QR Code", …) — used in the copy. */
  actionLabel?: string;
  /** Override the detected device/browser (defaults to `currentCameraGuideEnv()`). */
  env?: CameraGuideEnv;
  /** Override the Permissions API check (defaults to `readCameraBlockHint()` on mount). */
  hint?: CameraBlockHint;
  /** Prefix for data-testids (`<prefix>-guide`, `<prefix>-retry`, …) and the focus key. Defaults to "camera". */
  testIdPrefix?: string;
  /** Classes for the Retry button colour (default: the tenant brand colour). */
  retryClassName?: string;
  /** Classes for the text links' colour (default: the tenant brand colour). */
  linkClassName?: string;
  /** The flow's own way forward without the camera (e.g. "Or type the UPI ID above"), under the Retry button. */
  footer?: ReactNode;
  className?: string;
}

const ALL_OS: CameraGuideOs[] = ['android', 'iphone', 'computer'];

export function CameraBlockedGuide({
  env: envProp,
  hint: hintProp,
  onRetry,
  disabled = false,
  actionLabel = 'Open camera',
  testIdPrefix = 'camera',
  retryClassName = 'bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)]',
  linkClassName = 'text-[var(--brand-primary)]',
  footer,
  className = '',
}: CameraBlockedGuideProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const [detectedEnv] = useState<CameraGuideEnv>(() => envProp ?? currentCameraGuideEnv());
  const env = envProp ?? detectedEnv;
  const [checkedHint, setCheckedHint] = useState<CameraBlockHint>('unknown');
  const hint = hintProp ?? checkedHint;
  const [os, setOs] = useState<CameraGuideOs>(env.os);
  const [helpGuides, setHelpGuides] = useState<CameraHelpGuide[]>([]);
  const [showVideo, setShowVideo] = useState(false);

  // Site-level vs phone-level vs not-yet-asked, where the browser can tell (feature-detected; never rejects).
  useEffect(() => {
    if (hintProp !== undefined) return;
    let live = true;
    void readCameraBlockHint().then((h) => {
      if (live) setCheckedHint(h);
    });
    return () => {
      live = false;
    };
  }, [hintProp]);

  // The tenant's "Allow camera access" Help & videos guides (iPhone + Android versions), if they exist (runtime).
  useEffect(() => {
    let live = true;
    const path = typeof window !== 'undefined' ? window.location?.pathname : '';
    void findCameraHelpGuides(path).then((g) => {
      if (live) setHelpGuides(g);
    });
    return () => {
      live = false;
    };
  }, []);

  // Focus the heading ONLY when the rep just tapped this field's camera (not when a panel merely re-mounts).
  useEffect(() => {
    if (consumeCameraUserAction(testIdPrefix)) headingRef.current?.focus();
  }, [testIdPrefix]);

  // The video follows the device whose steps are shown (so "Show iPhone steps" also switches to the iPhone video).
  const helpGuide = useMemo(() => pickCameraHelpGuide(helpGuides, os), [helpGuides, os]);
  const shownHint: CameraBlockHint = os === env.os ? hint : 'unknown';
  const guide = useMemo(() => cameraGuide(envForOs(env, os), shownHint, actionLabel), [env, os, shownHint, actionLabel]);
  // The detected device first; on a computer, the phones are the useful alternatives.
  const others = (env.os === 'computer' ? ALL_OS : (['android', 'iphone'] as CameraGuideOs[])).filter((o) => o !== os);
  const t = (s: string) => `${testIdPrefix}-${s}`;
  const stepOffset = guide.preface ? 1 : 0;

  return (
    <section
      data-testid={t('guide')}
      data-os={os}
      data-hint={shownHint}
      aria-labelledby={titleId}
      className={`rounded-xl border border-amber-200 bg-amber-50 px-3 py-4 text-left ${className}`}
    >
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-full bg-amber-100 flex items-center justify-center shrink-0" aria-hidden="true">
          <CameraOff className="h-4 w-4 text-amber-700" />
        </div>
        <div className="min-w-0">
          <h3 id={titleId} ref={headingRef} tabIndex={-1} className="text-sm font-bold text-gray-900 outline-none" data-testid={t('guide-title')}>
            {guide.title}
          </h3>
          <p className="text-xs text-gray-700 mt-1" data-testid={t('guide-intro')}>
            {guide.intro}
          </p>
        </div>
      </div>

      <button
        type="button"
        onClick={onRetry}
        disabled={disabled}
        data-testid={t('retry')}
        className={`mt-3 w-full py-3 rounded-xl text-sm font-bold text-white flex items-center justify-center gap-2 disabled:opacity-50 transition-colors ${retryClassName}`}
      >
        <RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry camera
      </button>

      {footer && <div className="mt-2 text-center text-xs text-gray-700" data-testid={t('guide-fallback')}>{footer}</div>}

      {helpGuide && (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => setShowVideo((v) => !v)}
            aria-expanded={showVideo}
            data-testid={t('guide-video')}
            className={`inline-flex items-center gap-1.5 text-xs font-semibold underline ${linkClassName}`}
          >
            <PlayCircle className="h-4 w-4" aria-hidden="true" /> {showVideo ? 'Hide video' : 'Watch how (video)'}
          </button>
          {showVideo && (
            <video
              key={helpGuide.videoUrl}
              data-testid={t('guide-video-player')}
              src={helpGuide.videoUrl}
              controls
              playsInline
              preload="metadata"
              aria-label={helpGuide.title || 'How to allow the camera'}
              className="mt-2 w-full rounded-lg bg-black"
              style={{ maxHeight: '60vh', objectFit: 'contain' }}
            />
          )}
        </div>
      )}

      <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500" aria-live="polite" data-testid={t('guide-os-label')}>
        Steps for {CAMERA_GUIDE_OS_LABEL[os]}
      </p>

      {guide.preface && (
        <div data-testid={t('guide-preface')} className="mt-2 rounded-lg border border-amber-400 bg-white px-3 py-2.5">
          <h4 className="text-[13px] font-semibold text-gray-900">Step 1 — {guide.preface.heading}</h4>
          <ol className="mt-1.5 space-y-1 list-disc pl-5 text-[13px] text-gray-800">
            {guide.preface.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      )}

      {guide.levels.map((lvl, i) => (
        <div
          key={lvl.level}
          data-testid={t(`guide-level-${lvl.level}`)}
          data-likely={lvl.likely ? 'true' : 'false'}
          className={`mt-2 rounded-lg border bg-white px-3 py-2.5 ${lvl.likely ? 'border-amber-400' : 'border-gray-200'}`}
        >
          <h4 className="text-[13px] font-semibold text-gray-900 flex flex-wrap items-center gap-x-2">
            <span>
              Step {i + 1 + stepOffset} — {lvl.level === 'phone' ? 'Phone' : 'Browser'}: {lvl.heading}
            </span>
            {lvl.likely && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800" data-testid={t(`guide-likely-${lvl.level}`)}>
                Most likely
              </span>
            )}
          </h4>
          <ol className="mt-1.5 space-y-1 list-decimal pl-5 text-[13px] text-gray-800">
            {lvl.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      ))}

      {guide.footnote && <p className="mt-2 text-[11px] text-gray-600" data-testid={t('guide-footnote')}>{guide.footnote}</p>}

      <p className="mt-2 flex items-start gap-1.5 text-[11px] text-amber-900" data-testid={t('guide-last-resort')}>
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" aria-hidden="true" />
        <span>{guide.lastResort}</span>
      </p>

      <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
        <span>Different device?</span>
        {others.map((o) => (
          <button
            key={o}
            type="button"
            onClick={() => setOs(o)}
            data-testid={t(`guide-os-${o}`)}
            className={`font-semibold underline ${linkClassName}`}
          >
            Show {CAMERA_GUIDE_OS_LABEL[o]} steps
          </button>
        ))}
      </div>
    </section>
  );
}

export default CameraBlockedGuide;

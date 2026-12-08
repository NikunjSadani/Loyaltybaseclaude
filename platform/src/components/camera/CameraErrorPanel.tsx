'use client';

/**
 * CameraErrorPanel — the ONE error UI every in-app camera shows when getUserMedia fails (shared camera-capture, KYC
 * owner/board photo, KYC + partner-rewards UPI QR, scheme photo + scheme UPI QR fields, scratch UPI step), driven by
 * `classifyCameraError()` so the cameras never drift:
 *   • 'denied'            → the step-by-step CameraBlockedGuide (phone level + browser/site level) + "Retry camera";
 *   • 'busy' / 'notfound' → a short, honest message + Retry (no permission steps — they wouldn't help). The busy message
 *     mentions the quick-settings "Camera access" switch on Android only (iPhone / computer have no such switch).
 * `footer` carries the flow's own way forward without the camera (e.g. "Or type the UPI ID above"), and
 * `secondaryAction` an optional extra button (e.g. "Cancel — keep the scanned UPI ID"), so existing fallbacks stay
 * visible and reachable.
 */
import { useState, type ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { CameraBlockedGuide } from '@/components/camera/CameraBlockedGuide';
import { cameraErrorMessage, currentCameraGuideEnv, type CameraErrorKind } from '@/lib/camera-guide';

export interface CameraErrorPanelProps {
  kind: CameraErrorKind;
  /** Re-requests the camera (the surface's own open/retry). */
  onRetry: () => void;
  disabled?: boolean;
  /** The surface's own button that opens the camera — used in the guide's copy. */
  actionLabel?: string;
  /** data-testid prefix: `<prefix>-error`, `<prefix>-retry`, `<prefix>-guide`, … Also the focus key. Defaults to "camera". */
  testIdPrefix?: string;
  /** The flow's own non-camera way forward, shown under Retry in both variants. */
  footer?: ReactNode;
  /** An extra button under Retry (e.g. Cancel back to the previous value). */
  secondaryAction?: { label: string; onClick: () => void };
  /** Colour classes for the Retry button / links when the page has no tenant brand colour (e.g. the scratch microsite). */
  retryClassName?: string;
  linkClassName?: string;
  className?: string;
}

export function CameraErrorPanel({
  kind,
  onRetry,
  disabled = false,
  actionLabel,
  testIdPrefix = 'camera',
  footer,
  secondaryAction,
  retryClassName,
  linkClassName,
  className = '',
}: CameraErrorPanelProps) {
  // Only Android has the quick-settings "Camera access" switch, so the busy message depends on the device.
  const [os] = useState(() => currentCameraGuideEnv().os);
  const t = (s: string) => `${testIdPrefix}-${s}`;
  const secondary = secondaryAction ? (
    <button
      type="button"
      onClick={secondaryAction.onClick}
      data-testid={t('cancel')}
      className="mt-2 w-full py-2 rounded-xl text-sm bg-gray-100 text-gray-700 hover:bg-gray-200 transition-colors"
    >
      {secondaryAction.label}
    </button>
  ) : null;

  if (kind === 'denied') {
    return (
      <div data-testid={t('error')} data-error="denied" className={className}>
        <CameraBlockedGuide
          onRetry={onRetry}
          disabled={disabled}
          actionLabel={actionLabel}
          testIdPrefix={testIdPrefix}
          retryClassName={retryClassName}
          linkClassName={linkClassName}
          footer={footer}
        />
        {secondary}
      </div>
    );
  }

  return (
    <div
      className={`space-y-2 rounded-xl border border-red-200 bg-red-50 px-3 py-3 text-left ${className}`}
      data-testid={t('error')}
      data-error={kind}
      role="alert"
    >
      <p className="flex items-start gap-1.5 text-xs text-red-700">
        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-500 mt-0.5" aria-hidden="true" />
        {cameraErrorMessage(kind, os)}
      </p>
      <button
        type="button"
        onClick={onRetry}
        disabled={disabled}
        data-testid={t('retry')}
        className={`w-full flex items-center justify-center gap-2 py-2 rounded-xl text-white text-sm font-medium disabled:opacity-50 transition-colors ${
          retryClassName ?? 'bg-[var(--brand-primary)] hover:bg-[var(--brand-primary-dark)]'
        }`}
      >
        <RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry
      </button>
      {footer && <div className="text-center text-xs text-gray-700">{footer}</div>}
      {secondary}
    </div>
  );
}

export default CameraErrorPanel;

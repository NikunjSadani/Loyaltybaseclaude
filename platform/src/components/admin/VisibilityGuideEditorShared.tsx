'use client';

/**
 * Shared building blocks for the Visibility GUIDE editor (VISIBILITY-GUIDE-DESIGN.md §7):
 * card shell, inline confirm, the reference-image slot (compress → upload → thumbnail), and the
 * (the unsaved-changes guard lives in VisibilityGuideEditorGuard.tsx).
 */

import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ImageOff, Loader2, Upload } from 'lucide-react';
import { mediaViewUrl } from '@/lib/visibility';
import { compressImage } from '@/components/visibility/VisibilityCaptureForm';
import { GUIDE_IMAGE_MAX_BYTES, GUIDE_IMAGE_TYPES, visibilityGuideApi } from '@/lib/visibility-guide';

export const inputCls =
  'w-full min-w-0 rounded-md border border-gray-200 bg-white px-2 py-1.5 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)] disabled:bg-gray-50 disabled:text-gray-500';
export const btnCls =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed';
export const primaryBtnCls =
  'inline-flex items-center justify-center gap-1.5 rounded-md bg-[var(--brand-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed';
export const dangerBtnCls =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed';

export function GuideCard({
  title, subtitle, actions, children, testId,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const id = React.useId();
  return (
    <section aria-labelledby={id} data-testid={testId} className="bg-white rounded-2xl border border-gray-100 p-4 space-y-3 min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id={id} className="text-sm font-semibold text-gray-900">{title}</h2>
          {subtitle && <div className="text-xs text-gray-500 mt-0.5">{subtitle}</div>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function ErrorLine({ message, onRetry, testId }: { message: string; onRetry?: () => void; testId?: string }) {
  return (
    <div role="alert" data-testid={testId} className="flex flex-wrap items-center gap-2 rounded-md bg-red-50 border border-red-100 px-3 py-2 text-xs text-red-800">
      <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden />
      <span className="min-w-0">{message}</span>
      {onRetry && <button type="button" className={btnCls} onClick={onRetry}>Retry</button>}
    </div>
  );
}

/** A button that asks "Are you sure?" inline before running a destructive / switching action. */
export function ConfirmButton({
  label, confirmText, confirmLabel = 'Yes', onConfirm, disabled, danger, testId,
}: {
  label: React.ReactNode;
  confirmText: string;
  confirmLabel?: string;
  onConfirm(): void;
  disabled?: boolean;
  danger?: boolean;
  testId?: string;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" data-testid={testId} className={danger ? dangerBtnCls : btnCls} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <span role="group" aria-label={confirmText} className="inline-flex flex-wrap items-center gap-2 text-xs text-gray-700">
      <span>{confirmText}</span>
      <button type="button" className={danger ? dangerBtnCls : primaryBtnCls} onClick={() => { setAsking(false); onConfirm(); }}>
        {confirmLabel}
      </button>
      <button type="button" className={btnCls} onClick={() => setAsking(false)}>Cancel</button>
    </span>
  );
}

/** Thumbnail of a stored guide image key (auth-gated media route), or the D7 "No reference image yet" text. */
export function GuideThumb({ imageKey, alt, size = 56 }: { imageKey: string | null | undefined; alt: string; size?: number }) {
  if (!imageKey) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-gray-500" style={{ minHeight: size }}>
        <ImageOff className="w-3.5 h-3.5" aria-hidden /> No reference image yet
      </span>
    );
  }
  return (
    <a href={mediaViewUrl(imageKey)} target="_blank" rel="noreferrer" className="inline-block shrink-0" aria-label={`Open ${alt} full size`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={mediaViewUrl(imageKey)} alt={alt} width={size} height={size}
        className="rounded-md border border-gray-200 object-cover bg-gray-50" style={{ width: size, height: size }} />
    </a>
  );
}

/**
 * One reference-image slot: thumbnail / "No reference image yet" + Upload|Replace + Remove.
 * Compresses client-side (~1600 px, the capture compression helper) before uploading to the guide folder.
 */
export function GuideImageSlot({
  label, imageKey, disabled, onChange, onBusyChange, testId,
}: {
  /** Accessible name, e.g. "ADHO — Window". */
  label: string;
  imageKey: string | null | undefined;
  disabled?: boolean;
  onChange(key: string | null): void;
  /** Upload started (true) / finished (false) — the editor treats an in-flight upload as busy + unsaved. */
  onBusyChange?(busy: boolean): void;
  testId?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An upload that finishes after this slot unmounted (version switched / row removed) must not land anywhere.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (!file.type.startsWith('image/')) {
      setError('Pick an image file (JPG, PNG, WEBP or GIF).');
      return;
    }
    setBusy(true);
    onBusyChange?.(true);
    try {
      const blob = await compressImage(file);
      // compressImage re-encodes to JPEG, or keeps the original when it can't (e.g. a HEIC the browser can't decode).
      const type = blob.type || file.type;
      if (!GUIDE_IMAGE_TYPES.includes(type)) {
        setError('This image type isn’t supported — use a JPG, PNG, WEBP or GIF.');
        return;
      }
      if (blob.size > GUIDE_IMAGE_MAX_BYTES) {
        setError('This image is over 5 MB even after shrinking it — pick a smaller one.');
        return;
      }
      const name = blob === file ? file.name : file.name.replace(/\.[^.]+$/, '') + '.jpg';
      const res = await visibilityGuideApi.uploadMedia(blob, name);
      if (!mounted.current) return;
      if (!res.success) {
        setError(`Couldn't upload the image: ${res.error}`);
        return;
      }
      onChange(res.data.key);
    } catch {
      if (mounted.current) setError("Couldn't upload the image — check your connection and try again.");
    } finally {
      onBusyChange?.(false);
      if (mounted.current) {
        setBusy(false);
        if (inputRef.current) inputRef.current.value = '';
      }
    }
  }

  return (
    <div data-testid={testId} className="flex flex-col gap-1.5 min-w-0">
      <GuideThumb imageKey={imageKey} alt={`${label} reference`} />
      {!disabled && (
        <div className="flex flex-wrap gap-1.5">
          <input ref={inputRef} type="file" accept="image/*" className="sr-only" tabIndex={-1}
            aria-label={`Upload reference image for ${label}`} onChange={(e) => void onFile(e.target.files?.[0])} />
          <button type="button" className={btnCls} disabled={busy} onClick={() => inputRef.current?.click()}
            aria-label={`${imageKey ? 'Replace' : 'Upload'} image for ${label}`}>
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <Upload className="w-3.5 h-3.5" aria-hidden />}
            {busy ? 'Uploading…' : imageKey ? 'Replace' : 'Upload'}
          </button>
          {imageKey && !busy && (
            <button type="button" className={btnCls} onClick={() => onChange(null)} aria-label={`Remove image for ${label}`}>Remove</button>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-[11px] text-red-700">{error}</p>}
    </div>
  );
}

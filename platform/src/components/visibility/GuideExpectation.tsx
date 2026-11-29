'use client';

/**
 * GuideExpectation — DISPLAY of the API-resolved Visibility GUIDE (VISIBILITY-GUIDE-DESIGN.md §3 / §7 / §8; D1 display
 * only — it never blocks or flags a capture). Renders a `GuideResolution` for:
 *   - the REVIEWER strip (review dialog, under the Program / State chips) — `variant="reviewer"`,
 *   - the REP card "What to photograph this month" (capture sheet, above the form) — `variant="rep"`,
 *   - the per-photo "Expected: …" line (review photo card by fieldId; rep capture field) — `GuidePhotoExpectation`.
 *
 * Wording rules:
 *   - "Expected: Self Talker — ADHO + Self Talker — CNO Blue"; with campaigns (D5, can be photographed in place of ANY
 *     photo — the reviewer decides; nothing is checked automatically):
 *     "Either: … OR: <campaign> …" plus a one-line gloss.
 *   - status ≠ OK → an amber banner with the API's plain message ("No guide yet …"; never blank, never guessed — D6).
 *   - imageKey null → "No reference image yet" (D7); a slot without a brand shows its own message.
 *   - warnings (e.g. "Guide expects 2 photos; this capture has 1") → an amber warning line each.
 * Thumbnails are 40 px buttons → a full-size viewer (portal, focus trapped, Esc / backdrop / Close all close it,
 * focus returns to the thumbnail). Images are served by the existing auth-gated captures/media endpoint (it has no
 * size / thumbnail parameter, so the full image is fetched — `loading="lazy"` defers off-screen ones). A thumbnail that
 * fails shows "Reference image couldn't load · Tap to retry" (retry adds a cache-buster); the viewer says the same.
 *
 * No `guide` (client without an enabled guide, e.g. Deoleo) → the callers render nothing at all.
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ImageOff, X } from 'lucide-react';
import { mediaViewUrl } from '@/lib/visibility';
import { DEFAULT_GUIDE_POSM_TYPES } from '@/lib/visibility-guide-types';
import type {
  GuideAlternative,
  GuideCampaignAlternative,
  GuidePosmCode,
  GuideExpected,
  GuideResolution,
  GuideSlot,
} from '@/lib/visibility-guide-types';

export const NO_REFERENCE_IMAGE_TEXT = 'No reference image yet';
export const NO_GUIDE_FALLBACK_MESSAGE = 'No guide yet for this outlet';
export const CAMPAIGN_ANY_PHOTO_NOTE = 'A campaign POSM can be photographed in place of any photo.';
export const REFERENCE_IMAGE_FAILED_TEXT = 'Reference image couldn’t load';

/**
 * U-F4 — the rep card's per-photo heading: "Photo 2" when the form field is itself called "Photo 2" (trimmed,
 * case-insensitive — never "Photo 2 · Photo 2"), otherwise "Photo 2 · <field label>".
 */
export function photoSlotHeading(slot: number, fieldLabel: string | null | undefined): string {
  const base = `Photo ${slot}`;
  const label = typeof fieldLabel === 'string' ? fieldLabel.replace(/\s+/g, ' ').trim() : '';
  if (!label || label.toLowerCase() === base.toLowerCase()) return base;
  return `${base} · ${label}`;
}

/** The media URL for a retry attempt (attempt 0 = the plain URL; later attempts get a cache-buster). */
function withAttempt(src: string, attempt: number): string {
  return attempt > 0 ? `${src}${src.includes('?') ? '&' : '?'}r=${attempt}` : src;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────────────────────

/** "Self Talker — ADHO"; a slot with no brand configured reads "Self Talker — brand not set". */
export function expectedText(e: GuideExpected): string {
  return `${e.posmLabel} — ${e.brandName ?? 'brand not set'}`;
}

/** "Abhyanga Snan: Window — Almond". */
export function alternativeText(a: GuideAlternative): string {
  return `${a.name}: ${a.posmLabel} — ${a.brandName}`;
}

/** The slot mapped to a capture-form CAMERA field (null when the guide has no slot for it). */
export function guideSlotForField(guide: GuideResolution | null | undefined, fieldId: string): GuideSlot | null {
  if (!guide) return null;
  return guide.slots.find((s) => s.fieldId != null && s.fieldId === fieldId) ?? null;
}

/** Campaign alternatives (D5: the same list on every slot) — de-duplicated by campaign, in slot order. */
export function guideAlternatives(guide: GuideResolution | null | undefined): GuideAlternative[] {
  if (!guide) return [];
  const seen = new Set<string>();
  const out: GuideAlternative[] = [];
  for (const s of guide.slots) {
    for (const a of s.alternatives ?? []) {
      if (seen.has(a.campaignId)) continue;
      seen.add(a.campaignId);
      out.push(a);
    }
  }
  return out;
}

export const ALSO_VALID_LABEL = 'Also valid this month:';

/**
 * Top-level `campaignAlternatives` (campaigns active this month for the outlet, any status) — the "Also valid this
 * month" row. A campaign already shown as a slot alternative ("Either … OR …") is not repeated. [] when none.
 */
export function guideCampaignAlternatives(guide: GuideResolution | null | undefined): GuideCampaignAlternative[] {
  if (!guide) return [];
  const shown = new Set(guideAlternatives(guide).map((a) => a.campaignId));
  const seen = new Set<string>();
  const out: GuideCampaignAlternative[] = [];
  for (const a of guide.campaignAlternatives ?? []) {
    if (shown.has(a.campaignId) || seen.has(a.campaignId)) continue;
    seen.add(a.campaignId);
    out.push(a);
  }
  return out;
}

/** Display label of a POSM code from the grid defaults (Window / Self Talker); the raw code otherwise. */
function posmCodeLabel(code: string): string {
  return DEFAULT_GUIDE_POSM_TYPES.find((p) => p.code === code)?.label ?? code;
}

/** The banner text for a non-OK guide (the API's message; a plain fallback — never blank). */
export function guideBannerMessage(guide: GuideResolution): string | null {
  if (guide.status === 'OK') return null;
  return guide.message?.trim() || NO_GUIDE_FALLBACK_MESSAGE;
}

/** Per-photo line rem (40 px thumbnail row ≈ 3 rem; a campaign alternative wraps to a 2nd row; a slot message). */
function photoLineRem(slot: GuideSlot): number {
  let rem = 3;
  if ((slot.alternatives ?? []).length > 0) rem += 3;
  if (slot.message) rem += 1.25;
  return rem;
}

/**
 * Review dialog "tight" rule — the FALLBACK ESTIMATE (rem) of the vertical space the guide adds: every line the
 * reviewer strip renders (banner, the expected row with 40 px thumbnails + a 2nd wrapped row when a campaign
 * alternative is present, the campaign note, each slot message not already said by the banner, each warning) plus
 * the TALLEST per-photo line on the cards (cards sit side by side). No cap. 0 without a guide. The review dialog
 * replaces it with the MEASURED height as soon as layout is known (ResizeObserver); this covers first paint / no
 * layout (tests).
 */
export function guideExtraRem(guide: GuideResolution | null | undefined, photoFieldIds: string[]): number {
  if (!guide) return 0;
  const banner = guideBannerMessage(guide);
  const alternatives = guideAlternatives(guide).length > 0;
  let rem = 0.5; // the strip's top margin
  if (banner) rem += 2.5;
  if (guide.slots.length > 0) rem += alternatives ? 6 : 3;
  if (alternatives) rem += 1.25;
  rem += 1.25 * new Set(guide.slots.map((s) => s.message).filter((m) => !!m && m !== banner)).size;
  rem += 1.5 * guide.warnings.length;
  const also = guideCampaignAlternatives(guide);
  if (also.length > 0) rem += 3; // "Also valid this month:" row (40 px thumbnails)
  // A campaign without a known POSM shows each image (Window + Self Talker) → assume it wraps to a 2nd row.
  if (also.some((c) => !c.posmType && Object.values(c.images ?? {}).filter(Boolean).length > 1)) rem += 3;
  let photo = 0;
  for (const id of photoFieldIds) {
    const slot = guideSlotForField(guide, id);
    if (slot) photo = Math.max(photo, photoLineRem(slot));
  }
  return rem + photo;
}

// ─────────────────────────────────────────────────────────────────────────────
// Thumbnail + full-size viewer
// ─────────────────────────────────────────────────────────────────────────────

function GuideImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  /** U-F7: the full-size image failed → say so inside the viewer (never a broken-image icon). */
  const [failed, setFailed] = useState(false);
  useEffect(() => { closeRef.current?.focus(); }, []);
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Stop here: this viewer sits inside the review dialog / capture sheet (React tree) — their own Escape / Tab
    // handlers must not also close the dialog or move focus out of the viewer.
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Tab') {
      // The only focusable control is Close → keep focus on it (focus trap).
      e.stopPropagation();
      e.preventDefault();
      closeRef.current?.focus();
    }
  };
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4"
      data-testid="guide-image-viewer"
      onKeyDown={onKeyDown}
    >
      <div className="absolute inset-0 bg-black/80" onClick={onClose} aria-hidden data-testid="guide-image-backdrop" />
      <div role="dialog" aria-modal="true" aria-label={`Reference image: ${alt}`} className="relative max-w-full max-h-full flex flex-col items-end gap-2">
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="inline-flex items-center gap-1 rounded-lg bg-white/95 px-3 py-1.5 text-sm font-medium text-gray-800 shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
        >
          <X className="h-4 w-4" aria-hidden /> Close
        </button>
        {failed ? (
          <p role="status" data-testid="guide-image-viewer-error"
            className="inline-flex items-center gap-2 rounded-lg bg-white px-4 py-3 text-sm text-amber-800">
            <ImageOff className="h-4 w-4 shrink-0" aria-hidden />
            {REFERENCE_IMAGE_FAILED_TEXT}
          </p>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt={alt} onError={() => setFailed(true)} className="max-w-[92vw] max-h-[80vh] object-contain rounded-lg bg-white" />
        )}
      </div>
    </div>,
    document.body,
  );
}

/** A 40 px reference thumbnail (button → full-size viewer), or "No reference image yet" when there is none (D7). */
export function GuideThumb({ imageKey, alt, testId }: { imageKey: string | null; alt: string; testId?: string }) {
  const [open, setOpen] = useState(false);
  // Keyed on the image: a new key starts un-broken without a reset effect.
  const [brokenKey, setBrokenKey] = useState<string | null>(null);
  const broken = brokenKey != null && brokenKey === imageKey;
  /** U-F6: tap-to-retry count (a retry re-requests with a cache-buster). */
  const [attempt, setAttempt] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    // Return focus to the thumbnail that opened the viewer.
    setTimeout(() => btnRef.current?.focus(), 0);
  }, []);

  if (!imageKey) {
    return (
      <span
        data-testid={testId ? `${testId}-noimage` : undefined}
        className="inline-flex items-center gap-1 rounded-md border border-dashed border-gray-300 bg-gray-50 px-1.5 py-0.5 text-[10px] text-gray-500"
      >
        <ImageOff className="h-3 w-3 shrink-0" aria-hidden />
        {NO_REFERENCE_IMAGE_TEXT}
      </span>
    );
  }
  if (broken) {
    return (
      <button
        type="button"
        data-testid={testId ? `${testId}-failed` : undefined}
        aria-label={`${alt} — ${REFERENCE_IMAGE_FAILED_TEXT}. Tap to retry`}
        onClick={() => { setAttempt((n) => n + 1); setBrokenKey(null); }}
        className="inline-flex items-center gap-1 rounded-md border border-dashed border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
      >
        <ImageOff className="h-3 w-3 shrink-0" aria-hidden />
        {REFERENCE_IMAGE_FAILED_TEXT} · <span className="font-semibold underline">Tap to retry</span>
      </button>
    );
  }
  const src = withAttempt(mediaViewUrl(imageKey), attempt);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`View reference image: ${alt}`}
        data-testid={testId}
        className="h-10 w-10 shrink-0 overflow-hidden rounded-md border border-gray-200 bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} loading="lazy" decoding="async" className="h-10 w-10 object-cover" onError={() => setBrokenKey(imageKey)} />
      </button>
      {open && <GuideImageViewer src={src} alt={alt} onClose={close} />}
    </>
  );
}

function ExpectedItem({ e, testId }: { e: GuideExpected; testId?: string }) {
  const text = expectedText(e);
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0" data-testid={testId}>
      <span className="font-semibold text-gray-900 break-words">{text}</span>
      <GuideThumb imageKey={e.imageKey} alt={`${text} — reference`} testId={testId ? `${testId}-thumb` : undefined} />
    </span>
  );
}

function AlternativeItem({ a, testId }: { a: GuideAlternative; testId?: string }) {
  const text = alternativeText(a);
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0" data-testid={testId}>
      <span className="font-semibold text-gray-900 break-words">{text}</span>
      <GuideThumb imageKey={a.imageKey} alt={`${text} — reference`} testId={testId ? `${testId}-thumb` : undefined} />
    </span>
  );
}

/**
 * One "Also valid" campaign. POSM known (a rule resolved) → "Name: Window — Brand" + its image. POSM unknown
 * (posmType null — no rule for the outlet) → "Name — Brand" + EVERY campaign image, each labelled Window / Self Talker.
 */
function CampaignAlsoItem({ a, testId }: { a: GuideCampaignAlternative; testId: string }) {
  if (a.posmType) {
    const text = `${a.name}: ${a.posmLabel ?? posmCodeLabel(a.posmType)} — ${a.brandName}`;
    return (
      <span className="inline-flex items-center gap-1.5 min-w-0" data-testid={testId}>
        <span className="font-semibold text-gray-900 break-words">{text}</span>
        <GuideThumb imageKey={a.imageKey} alt={`${text} — reference`} testId={`${testId}-thumb`} />
      </span>
    );
  }
  const title = `${a.name} — ${a.brandName}`;
  const images = (Object.entries(a.images ?? {}) as Array<[GuidePosmCode, string | undefined]>)
    .filter((e): e is [GuidePosmCode, string] => typeof e[1] === 'string' && e[1] !== '');
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0" data-testid={testId}>
      <span className="font-semibold text-gray-900 break-words">{title}</span>
      {images.length === 0 && <GuideThumb imageKey={null} alt={title} testId={`${testId}-thumb`} />}
      {images.map(([code, key]) => {
        const label = posmCodeLabel(code);
        return (
          <span key={code} className="inline-flex items-center gap-1 text-xs text-gray-600" data-testid={`${testId}-${code}`}>
            {label}
            <GuideThumb imageKey={key} alt={`${title} — ${label} — reference`} testId={`${testId}-${code}-thumb`} />
          </span>
        );
      })}
    </span>
  );
}

function Banner({ text, testId }: { text: string; testId: string }) {
  return (
    <div role="status" data-testid={testId} className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" aria-hidden />
      <span>{text}</span>
    </div>
  );
}

function Warnings({ warnings, testId }: { warnings: string[]; testId: string }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="space-y-0.5" data-testid={testId}>
      {warnings.map((w, i) => (
        <li key={i} className="flex items-start gap-1.5 text-xs text-amber-700">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" aria-hidden />
          <span>{w}</span>
        </li>
      ))}
    </ul>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Summary (reviewer strip / rep card)
// ─────────────────────────────────────────────────────────────────────────────

export function GuideExpectation({ guide, variant }: { guide: GuideResolution; variant: 'reviewer' | 'rep' }) {
  const banner = guideBannerMessage(guide);
  const alternatives = guideAlternatives(guide);
  const alsoAccepted = guideCampaignAlternatives(guide);
  // Per-slot "no brand" messages, minus any already said by the banner (never the same sentence twice).
  const slotMessages = Array.from(new Set(guide.slots.map((s) => s.message).filter((m): m is string => !!m && m !== banner)));
  const titleId = useId();

  if (variant === 'reviewer') {
    return (
      <div className="mt-2 space-y-1.5" data-testid="guide-strip">
        {banner && <Banner text={banner} testId="guide-banner" />}
        {guide.slots.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm text-gray-700" data-testid="guide-expected">
            <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">
              {alternatives.length > 0 ? 'Either:' : 'Expected:'}
            </span>
            {guide.slots.map((s, i) => (
              <React.Fragment key={s.slot}>
                {i > 0 && <span className="text-gray-400" aria-hidden>+</span>}
                {i > 0 && <span className="sr-only">and</span>}
                <ExpectedItem e={s.expected} testId={`guide-expected-${s.slot}`} />
              </React.Fragment>
            ))}
            {alternatives.map((a) => (
              <React.Fragment key={a.campaignId}>
                <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">OR:</span>
                <AlternativeItem a={a} testId={`guide-alt-${a.campaignId}`} />
              </React.Fragment>
            ))}
          </div>
        )}
        {alternatives.length > 0 && <p className="text-[11px] text-gray-500">{CAMPAIGN_ANY_PHOTO_NOTE}</p>}
        {alsoAccepted.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm text-gray-700" data-testid="guide-also-accepted">
            <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">{ALSO_VALID_LABEL}</span>
            {alsoAccepted.map((a, i) => (
              <React.Fragment key={a.campaignId}>
                {i > 0 && <span className="text-gray-400">·</span>}
                <CampaignAlsoItem a={a} testId={`guide-also-${a.campaignId}`} />
              </React.Fragment>
            ))}
          </div>
        )}
        {slotMessages.map((m, i) => <p key={i} className="text-xs text-amber-700">{m}</p>)}
        <Warnings warnings={guide.warnings} testId="guide-warnings" />
      </div>
    );
  }

  // REP card — a list (readable at 360 px), one row per expected photo.
  return (
    <section
      aria-labelledby={titleId}
      data-testid="guide-card"
      className="mb-4 rounded-xl border border-gray-200 bg-white px-3 py-3 space-y-2"
    >
      <h3 id={titleId} className="text-sm font-bold text-gray-900">What to photograph this month</h3>
      {banner && <Banner text={banner} testId="guide-banner" />}
      {guide.slots.length > 0 && (
        <ul className="space-y-2" data-testid="guide-expected">
          {guide.slots.map((s) => (
            <li key={s.slot} className="text-sm text-gray-700">
              <p className="text-[11px] font-medium text-gray-500 mb-0.5">
                {photoSlotHeading(s.slot, s.fieldLabel)}
              </p>
              <ExpectedItem e={s.expected} testId={`guide-expected-${s.slot}`} />
              {s.message && s.message !== banner && <p className="mt-0.5 text-xs text-amber-700">{s.message}</p>}
            </li>
          ))}
        </ul>
      )}
      {alternatives.length > 0 && (
        <div className="space-y-1.5 border-t border-gray-100 pt-2" data-testid="guide-alternatives">
          <p className="text-[11px] font-medium text-gray-500">OR (campaign) — {CAMPAIGN_ANY_PHOTO_NOTE}</p>
          {alternatives.map((a) => (
            <div key={a.campaignId} className="text-sm text-gray-700">
              <AlternativeItem a={a} testId={`guide-alt-${a.campaignId}`} />
            </div>
          ))}
        </div>
      )}
      {alsoAccepted.length > 0 && (
        <div className="space-y-1.5 border-t border-gray-100 pt-2" data-testid="guide-also-accepted">
          <p className="text-[11px] font-medium text-gray-500">{ALSO_VALID_LABEL}</p>
          {alsoAccepted.map((a) => (
            <div key={a.campaignId} className="text-sm text-gray-700">
              <CampaignAlsoItem a={a} testId={`guide-also-${a.campaignId}`} />
            </div>
          ))}
        </div>
      )}
      <Warnings warnings={guide.warnings} testId="guide-warnings" />
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-photo line (review photo card / rep capture field)
// ─────────────────────────────────────────────────────────────────────────────

/** "Expected: Self Talker — ADHO [OR: campaign …]" for the slot mapped to `fieldId`; nothing when unmapped. */
export function GuidePhotoExpectation({
  guide, fieldId, className = '',
}: {
  guide: GuideResolution | null | undefined;
  fieldId: string;
  className?: string;
}) {
  const slot = guideSlotForField(guide, fieldId);
  if (!slot) return null;
  const alternatives = slot.alternatives ?? [];
  return (
    <div className={`text-xs text-gray-700 space-y-1 ${className}`} data-testid={`guide-photo-${fieldId}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">Expected:</span>
        <ExpectedItem e={slot.expected} testId={`guide-photo-${fieldId}-expected`} />
        {alternatives.map((a) => (
          <React.Fragment key={a.campaignId}>
            <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">OR:</span>
            <AlternativeItem a={a} testId={`guide-photo-${fieldId}-alt-${a.campaignId}`} />
          </React.Fragment>
        ))}
      </div>
      {slot.message && <p className="text-amber-700">{slot.message}</p>}
    </div>
  );
}

export default GuideExpectation;

'use client';

/**
 * GuideExpectation — DISPLAY of the API-resolved Visibility GUIDE (VISIBILITY-GUIDE-DESIGN.md §3 / §7 / §8; D1 display
 * only — it never blocks or flags a capture). Renders a `GuideResolution` for:
 *   - the REVIEWER strip (review dialog, under the Program / State chips) — `variant="reviewer"`: a COMPACT text
 *     summary (no thumbnails; audit r2 #9) — each review photo card carries its own full per-photo line,
 *   - the per-photo "Expected: …" line on a review photo card (by fieldId) — `GuidePhotoExpectation`,
 *   - D2a (owner 2026-12-09; audit r2): the rep's top "What to photograph this month" card is GONE. The capture sheet
 *     shows the form only once the guide has SETTLED (or after a ~4 s cap), so nothing appears or disappears around
 *     the camera buttons afterwards. Each camera field mapped to a guide photo shows `GuidePhotoBox` — plain text, no
 *     fixed height, no scroller: "Expected: Self Talker — ADHO" + thumbnail, then for a campaign that can replace THAT
 *     photo "or: ADHO Abhyanga Snan: Self Talker — ADHO" + thumbnail (wraps at 360 px). `GuideRepNotice` (ABOVE the
 *     form — static once shown) carries the rest: "No guide yet …", guide photos whose field the OUTLET hides
 *     ("not on this form for this outlet"), campaigns for a photo the outlet's guide doesn't have, "Also valid" campaigns,
 *     warnings. `variant="rep"` (editor "Test an outlet") = the same boxes + notice, i.e. what the rep sees.
 *
 * Wording rules:
 *   - a campaign (D5 / D5a) sits under the ONE photo it can replace (every photo for "any photo"); the reviewer
 *     decides, nothing is checked automatically. A campaign for a photo the outlet's guide doesn't have is said plainly.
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

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ImageOff, X } from 'lucide-react';
import { mediaViewUrl } from '@/lib/visibility';
import { DEFAULT_GUIDE_POSM_TYPES } from '@/lib/visibility-guide-types';
import { isFieldVisible, OUTLET_CONTEXT_FIELD_IDS, outletContextValues } from '@/lib/visibility-types';
import type { VisibilityFormSchema } from '@/lib/visibility-types';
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
/** D5a — "Photo 1" for a campaign that can replace photo slot 1; "any photo" when replaceSlot is null. */
export function campaignReplaceTarget(replaceSlot: number | null | undefined): string {
  return typeof replaceSlot === 'number' && replaceSlot >= 1 ? `Photo ${replaceSlot}` : 'any photo';
}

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

/** Campaign alternatives over every slot (D5a: each sits on the slot it can replace) — de-duplicated, in slot order. */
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
 * D5a — campaigns that name a photo this outlet doesn't take (replaceSlot > the resolved photo count). The API keeps
 * them in `campaignAlternatives` so they are SAID ("doesn't apply here"), never silently dropped. [] without slots.
 */
export function unplaceableCampaigns(guide: GuideResolution | null | undefined): GuideCampaignAlternative[] {
  if (!guide || guide.slots.length === 0) return [];
  const seen = new Set<string>();
  return (guide.campaignAlternatives ?? []).filter((a) => {
    if (seen.has(a.campaignId)) return false;
    seen.add(a.campaignId);
    return typeof a.replaceSlot === 'number' && a.replaceSlot > guide.slots.length;
  });
}

/** "ADHO Abhyanga Snan can replace Photo 2 — this outlet's guide has 1 photo, so it doesn't apply here." */
export function unplaceableText(a: { name: string; replaceSlot: number | null }, photoCount: number): string {
  return `${a.name} can replace ${campaignReplaceTarget(a.replaceSlot)} — this outlet's guide has ${photoCount === 1 ? '1 photo' : `${photoCount} photos`}, so it doesn't apply here.`;
}

/**
 * Audit r2 #8 — the CAMERA field ids the rep's form can show for this outlet: every CAMERA field EXCEPT one hidden by
 * an OUTLET-context clause (`visibleWhen` on `__subProgram__` etc. that is false for this outlet). A field hidden only
 * by an unanswered rep question still counts (its guide box shows as soon as the rep reveals it).
 */
export function guideShownFieldIds(
  schema: VisibilityFormSchema | null | undefined,
  outlet: { programCategory?: string | null; programName?: string | null },
): string[] {
  const ctx = outletContextValues(outlet);
  const outletIds = new Set<string>(OUTLET_CONTEXT_FIELD_IDS);
  return (schema?.fields ?? [])
    .filter((f) => f.type === 'CAMERA')
    .filter((f) => !(f.visibleWhen && outletIds.has(f.visibleWhen.fieldId) && !isFieldVisible(f, ctx)))
    .map((f) => f.id);
}

/**
 * D2a — guide photos whose camera field is NOT rendered for this outlet (no field mapped, or the mapped field is hidden
 * / not on the form): their guide must still be shown (in the notice), never lost.
 */
export function unrenderedSlots(guide: GuideResolution | null | undefined, renderedFieldIds: Iterable<string>): GuideSlot[] {
  if (!guide) return [];
  const shown = new Set(renderedFieldIds);
  return guide.slots.filter((s) => !s.fieldId || !shown.has(s.fieldId));
}

/**
 * Top-level `campaignAlternatives` (campaigns active this month for the outlet, any status) — the "Also valid this
 * month" row: campaigns NOT already shown under a photo (every slot is shown somewhere — on its field or in the
 * notice) and not "doesn't apply here" (listed separately). [] when none.
 */
export function guideCampaignAlternatives(guide: GuideResolution | null | undefined): GuideCampaignAlternative[] {
  if (!guide) return [];
  const shown = new Set([
    ...guideAlternatives(guide).map((a) => a.campaignId),
    ...unplaceableCampaigns(guide).map((a) => a.campaignId),
  ]);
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
 * COMPACT reviewer strip renders (banner, the one-line text summary — a 2nd line when a campaign makes it longer,
 * each "doesn't apply here" line, the "Also valid" row, each slot message not already said by the banner, each
 * warning) plus
 * the TALLEST per-photo line on the cards (cards sit side by side). No cap. 0 without a guide. The review dialog
 * replaces it with the MEASURED height as soon as layout is known (ResizeObserver); this covers first paint / no
 * layout (tests).
 */
export function guideExtraRem(guide: GuideResolution | null | undefined, photoFieldIds: string[]): number {
  if (!guide) return 0;
  const banner = guideBannerMessage(guide);
  let rem = 0.5; // the strip's top margin
  if (banner) rem += 2.5;
  if (guide.slots.length > 0) rem += guideAlternatives(guide).length > 0 ? 2.5 : 1.25; // text summary (wraps once with a campaign)
  rem += 1.25 * unplaceableCampaigns(guide).length;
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
  // D5a: which photo the campaign can replace ("instead of Photo 1" / "instead of any photo").
  const target = <span className="text-xs font-normal text-gray-600">(instead of {campaignReplaceTarget(a.replaceSlot)})</span>;
  if (a.posmType) {
    const text = `${a.name}: ${a.posmLabel ?? posmCodeLabel(a.posmType)} — ${a.brandName}`;
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5 min-w-0" data-testid={testId}>
        <span className="font-semibold text-gray-900 break-words">{text}</span>
        {target}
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
      {target}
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
// Summary (reviewer strip / rep preview)
// ─────────────────────────────────────────────────────────────────────────────

export function GuideExpectation({
  guide, variant, photoFields,
}: {
  guide: GuideResolution;
  variant: 'reviewer' | 'rep';
  /** REP view only: the camera fields the rep's form shows for this outlet, in form order (default: the mapped slots). */
  photoFields?: Array<{ id: string; label: string }>;
}) {
  const banner = guideBannerMessage(guide);
  const alsoAccepted = guideCampaignAlternatives(guide);
  // Per-slot "no brand" messages, minus any already said by the banner (never the same sentence twice).
  const slotMessages = Array.from(new Set(guide.slots.map((s) => s.message).filter((m): m is string => !!m && m !== banner)));

  if (variant === 'reviewer') {
    return (
      <div className="mt-2 space-y-1.5" data-testid="guide-strip">
        {banner && <Banner text={banner} testId="guide-banner" />}
        {guide.slots.length > 0 && (
          // Audit r2 #9: a compact TEXT summary — the images + full line are on each review photo card (no duplicate).
          <p className="text-xs text-gray-700 break-words" data-testid="guide-expected">
            <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">Expected: </span>
            {guide.slots.map((s, i) => (
              <React.Fragment key={s.slot}>
                {i > 0 && <span className="text-gray-400"> · </span>}
                <span data-testid={`guide-expected-row-${s.slot}`}>
                  <span className="font-medium">Photo {s.slot}</span> {expectedText(s.expected)}
                  {(s.alternatives ?? []).map((a) => <React.Fragment key={a.campaignId}> (or {a.name})</React.Fragment>)}
                </span>
              </React.Fragment>
            ))}
          </p>
        )}
        <UnplaceableLines guide={guide} />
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

  // REP view (D2a) — exactly what the rep's form shows: a guide box on each rendered camera field + the notice for the
  // rest. Used by the editor's "Test an outlet" ("The rep sees").
  const fields = photoFields
    ?? guide.slots.filter((s) => s.fieldId && s.fieldLabel).map((s) => ({ id: s.fieldId as string, label: s.fieldLabel as string }));
  return (
    <div data-testid="guide-rep-view" className="space-y-2">
      {fields.length > 0 && (
        <ul className="space-y-2" data-testid="guide-rep-fields">
          {fields.map((f, i) => (
            <li key={f.id} className="text-sm text-gray-700">
              <p className="text-[11px] font-medium text-gray-500 mb-0.5">{rowHeading(guide, f, i)}</p>
              <GuidePhotoBox guide={guide} fieldId={f.id} />
            </li>
          ))}
        </ul>
      )}
      <GuideRepNotice guide={guide} shownFieldIds={fields.map((f) => f.id)} />
    </div>
  );
}

/** Rep preview row heading: "Photo n" / "Photo n · <label>" (U-F4) for a guide photo; the field label otherwise. */
function rowHeading(guide: GuideResolution, f: { id: string; label: string }, i: number): string {
  const slot = guideSlotForField(guide, f.id);
  return slot ? photoSlotHeading(slot.slot, f.label) : f.label || `Photo ${i + 1}`;
}

/** "X can replace Photo 2 — this outlet takes 1 photo, so it doesn't apply here." — one line each (D5a, never silent). */
function UnplaceableLines({ guide }: { guide: GuideResolution }) {
  const list = unplaceableCampaigns(guide);
  if (list.length === 0) return null;
  return (
    <ul className="space-y-0.5" data-testid="guide-unplaceable">
      {list.map((a) => (
        <li key={a.campaignId} className="text-xs text-gray-600" data-testid={`guide-unplaceable-${a.campaignId}`}>
          {unplaceableText(a, guide.slots.length)}
        </li>
      ))}
    </ul>
  );
}

/**
 * D2a — the rep's guide notice, ABOVE the capture form (static: the sheet shows the form only once the guide settled).
 * Null when there is nothing to say. Everything no camera field carries — never lost, never silent:
 *   - the "No guide yet …" banner when the guide has no photos for the outlet;
 *   - each guide photo whose field the OUTLET hides / that has no field ("Photo 2 (not on this form for this outlet)")
 *     with its expected POSM/brand + image and its campaign;
 *   - campaigns for a photo the outlet's guide doesn't have; "Also valid this month:" campaigns not under any photo,
 *     each with "(instead of Photo n)"; photo-count warnings.
 */
export function GuideRepNotice({
  guide, shownFieldIds,
}: {
  guide: GuideResolution | null | undefined;
  /** The camera field ids the form can show for this outlet (`guideShownFieldIds`). */
  shownFieldIds: string[];
}) {
  if (!guide) return null;
  const banner = guide.slots.length === 0 ? guideBannerMessage(guide) : null;
  const hidden = unrenderedSlots(guide, shownFieldIds);
  const unplaceable = unplaceableCampaigns(guide);
  const alsoAccepted = guideCampaignAlternatives(guide);
  if (!banner && hidden.length === 0 && unplaceable.length === 0 && alsoAccepted.length === 0 && guide.warnings.length === 0) {
    return null;
  }
  return (
    <section aria-label="Photo guide notes" data-testid="guide-rep-notice" className="mb-4 space-y-2">
      {banner && <Banner text={banner} testId="guide-banner" />}
      {hidden.length > 0 && (
        <ul className="space-y-2 rounded-xl border border-gray-200 bg-white px-3 py-2" data-testid="guide-hidden-slots">
          {hidden.map((s) => (
            <li key={s.slot} className="text-sm text-gray-700" data-testid={`guide-hidden-slot-${s.slot}`}>
              <p className="text-[11px] font-medium text-gray-500 mb-0.5">Photo {s.slot} (not on this form for this outlet)</p>
              <SlotExpectation slot={s} testIdBase={`guide-hidden-${s.slot}`} />
            </li>
          ))}
        </ul>
      )}
      <UnplaceableLines guide={guide} />
      {alsoAccepted.length > 0 && (
        <div className="space-y-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2" data-testid="guide-also-accepted">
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

/** One line of the rep guide box: plain readable text (wraps, never clipped) + a tappable 40 px thumbnail. */
function BoxLine({ label, text, imageKey, alt, testId, tone = 'normal' }: {
  label: string; text: string; imageKey: string | null; alt: string; testId: string; tone?: 'normal' | 'warn';
}) {
  return (
    <div className="flex items-start gap-2" data-testid={testId}>
      <p className={`min-w-0 flex-1 break-words text-xs leading-snug ${tone === 'warn' ? 'text-amber-700' : 'text-gray-800'}`}>
        <span className="font-medium text-gray-500">{label} </span>
        <span className={tone === 'warn' ? '' : 'font-semibold text-gray-900'}>{text}</span>
      </p>
      <GuideThumb imageKey={imageKey} alt={`${alt} — reference`} testId={`${testId}-thumb`} />
    </div>
  );
}

/**
 * D2a (audit r2) — the guide box on a rep CAMERA field: line 1 "Expected: Self Talker — ADHO" + thumbnail; one more
 * line per campaign that can replace THIS photo — "or: ADHO Abhyanga Snan: Self Talker — ADHO" + thumbnail. Plain
 * text, natural height, wraps at 360 px (no fixed height, no sideways scroller). A photo without a brand shows its
 * "No guide yet for photo n" message. Nothing when there is no guide or no guide photo for this field.
 */
export function GuidePhotoBox({
  guide, fieldId, className = '',
}: {
  guide: GuideResolution | null | undefined;
  fieldId: string;
  className?: string;
}) {
  const slot = guideSlotForField(guide, fieldId);
  if (!slot) return null;
  const e = slot.expected;
  const missing = !e.brandName;
  return (
    <div className={`rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-2 space-y-1.5 ${className}`} data-testid={`guide-box-${fieldId}`}>
      <BoxLine label="Expected:" text={missing ? slot.message ?? expectedText(e) : expectedText(e)} imageKey={e.imageKey}
        alt={expectedText(e)} tone={missing ? 'warn' : 'normal'} testId={`guide-box-${fieldId}-expected`} />
      {(slot.alternatives ?? []).map((a) => (
        <BoxLine key={a.campaignId} label="or:" text={alternativeText(a)} imageKey={a.imageKey} alt={alternativeText(a)}
          testId={`guide-box-${fieldId}-alt-${a.campaignId}`} />
      ))}
    </div>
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
  return (
    <div className={`text-xs text-gray-700 ${className}`} data-testid={`guide-photo-${fieldId}`}>
      <SlotExpectation slot={slot} testIdBase={`guide-photo-${fieldId}`} />
    </div>
  );
}

/**
 * One photo's guide: "Expected: <POSM — brand> [image]" + "OR: <campaign> [image]" for each campaign that can replace
 * THIS photo (D5a — the API puts a campaign only on the slot it names, or on every slot for "any photo") + the slot's
 * own "No guide yet for photo n" message. Shared by the form field line and the editor's rep preview.
 */
function SlotExpectation({ slot, testIdBase }: { slot: GuideSlot; testIdBase: string }) {
  const alternatives = slot.alternatives ?? [];
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">Expected:</span>
        <ExpectedItem e={slot.expected} testId={`${testIdBase}-expected`} />
        {alternatives.map((a) => (
          <React.Fragment key={a.campaignId}>
            <span className="text-[11px] uppercase tracking-wide font-medium text-gray-500">OR:</span>
            <AlternativeItem a={a} testId={`${testIdBase}-alt-${a.campaignId}`} />
          </React.Fragment>
        ))}
      </div>
      {slot.message && <p className="text-xs text-amber-700">{slot.message}</p>}
    </div>
  );
}

export default GuideExpectation;

'use client';

/**
 * Why a rep's Visibility capture was sent back — ONE component for the rep surfaces that list captures (the Visibility
 * list row, the outlet "Visibility — this period" card). DISPLAY ONLY.
 *
 *  - REJECTED (whole capture): "Rejected: <reason>" — the backend-resolved words ("Code label — words" / the label /
 *    the words), else "No reason recorded" (never silence).
 *  - CHANGES_REQUESTED (per photo): "Some photos flagged — re-capture required" + each flagged photo and why
 *    (`hidePhotoList` when the caller already shows the per-photo reasons, e.g. the sales photo strip).
 *  - Anything else: renders nothing.
 *
 * `compact` (list rows): wraps to at most two lines (line-clamp-2) — readable on a phone, no hover-only text.
 *
 * Photo beside the reason (owner 2026-12-22): when the backend sent `rejectionPhotos` (only when the caller may view this
 * capture's photos), each sent-back photo is a fixed thumbnail BESIDE its reason (tap → full screen) with a collapsible
 * "Previous attempts (N)" — this replaces the text-only photo list (and wins over `hidePhotoList`, because the reasons
 * now live next to their photos). No `rejectionPhotos` → exactly the text note of before.
 */

import React from 'react';
import { RejectionPhotoList } from '@/components/visibility/PhotoAttempts';
import {
  isChangesRequested,
  visibilityFlaggedPhotos,
  visibilityFlaggedPhotosSummary,
  visibilityRejectionText,
  VISIBILITY_NO_REASON,
  type VisibilityRejectionFields,
} from '@/lib/visibility-types';

export function VisibilityRejectionNote({
  row,
  compact = false,
  hidePhotoList = false,
  testId = 'visibility-rejection-note',
  className = '',
}: {
  row: VisibilityRejectionFields;
  compact?: boolean;
  /** Per-photo reasons are already shown next to this note (photo strip) — give only the headline. */
  hidePhotoList?: boolean;
  testId?: string;
  className?: string;
}) {
  const rejectionPhotos = Array.isArray(row.rejectionPhotos) ? row.rejectionPhotos : [];
  if (isChangesRequested({ status: row.status ?? null }) && rejectionPhotos.length > 0) {
    return (
      <div data-testid={testId} className={compact ? className : `text-xs text-orange-700 ${className}`}>
        <p className={compact ? 'text-[11px] text-orange-600 mt-0.5' : 'font-semibold'}>Some photos flagged — re-capture required</p>
        <RejectionPhotoList captureId={row.captureId} photos={rejectionPhotos} compact={compact} testId={`${testId}-photos`} />
      </div>
    );
  }
  if (row.status === 'REJECTED' && rejectionPhotos.length > 0) {
    const text = visibilityRejectionText(row);
    return (
      <div data-testid={testId} className={className}>
        <p className={compact ? 'text-[11px] text-red-500 mt-0.5 line-clamp-2 break-words' : 'text-xs text-red-700 break-words'}>
          {compact ? 'Rejected: ' : <span className="font-semibold">Rejected: </span>}{text}
        </p>
        <RejectionPhotoList
          captureId={row.captureId}
          photos={rejectionPhotos}
          compact={compact}
          captureReason={text}
          testId={`${testId}-photos`}
        />
      </div>
    );
  }
  if (isChangesRequested({ status: row.status ?? null })) {
    const photos = visibilityFlaggedPhotos(row);
    if (compact) {
      const summary = visibilityFlaggedPhotosSummary(photos);
      return (
        <div data-testid={testId} className={className}>
          <p className="text-[11px] text-orange-600 mt-0.5 truncate">Some photos flagged — re-capture required</p>
          {!hidePhotoList && (
            <p data-testid={`${testId}-photos`} className="text-[11px] text-orange-600 line-clamp-2 break-words">
              {summary || VISIBILITY_NO_REASON}
            </p>
          )}
        </div>
      );
    }
    return (
      <div data-testid={testId} className={`text-xs text-orange-700 ${className}`}>
        <p className="font-semibold">Some photos flagged — re-capture required</p>
        {hidePhotoList ? null : photos.length > 0 ? (
          <ul data-testid={`${testId}-photos`} className="mt-0.5 space-y-0.5">
            {photos.map((p) => (
              <li key={p.fieldId} className="break-words">
                <span className="font-medium">{p.label}:</span> {p.reason || VISIBILITY_NO_REASON}
              </li>
            ))}
          </ul>
        ) : (
          <p data-testid={`${testId}-photos`} className="mt-0.5">{VISIBILITY_NO_REASON}</p>
        )}
      </div>
    );
  }
  if (row.status === 'REJECTED') {
    const text = visibilityRejectionText(row);
    return compact ? (
      <p data-testid={testId} className={`text-[11px] text-red-500 mt-0.5 line-clamp-2 break-words ${className}`}>
        Rejected: {text}
      </p>
    ) : (
      <p data-testid={testId} className={`text-xs text-red-700 break-words ${className}`}>
        <span className="font-semibold">Rejected:</span> {text}
      </p>
    );
  }
  return null;
}

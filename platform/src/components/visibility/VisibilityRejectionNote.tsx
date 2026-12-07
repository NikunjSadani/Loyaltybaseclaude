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
 */

import React from 'react';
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

/**
 * status-history-effective.ts — the EFFECTIVE time of a RedemptionStatusHistory row.
 *
 * `RedemptionStatusHistory.createdAt` keeps its meaning: WHEN the transition was RECORDED (audit time,
 * DB default now()). A status move entered later than it really happened — the bulk fulfilment sheet's
 * "Dispatch date" / "Delivery date" columns (and the intermediate steps of a one-upload jump that take
 * their time from them) — additionally stores the real-world time in the row's `metadata.effectiveAt`
 * (ISO string). The order's own stamps (`dispatchedAt` / `deliveredAt`) carry the same instant.
 *
 * Every TIMELINE reader (partner /track, the Gifsy console order detail, the redemption report's stage
 * columns + "Status history" sheet) shows `historyEffectiveAt(row)`, so a back-dated delivery never
 * disagrees with `deliveredAt`. Activity counters that ask "what was recorded in this window" (the daily
 * ops digest) deliberately keep reading `createdAt`.
 */

export const HISTORY_EFFECTIVE_AT_KEY = 'effectiveAt';
export const HISTORY_EFFECTIVE_SOURCE_KEY = 'effectiveAtSource';
/** `metadata.effectiveAtSource` for a date taken from the bulk fulfilment sheet. */
export const FULFILMENT_SHEET_SOURCE = 'FULFILMENT_SHEET';

export interface HistoryTimeLike {
  createdAt: Date;
  metadata?: unknown;
}

function metaObj(metadata: unknown): Record<string, unknown> | null {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : null;
}

/** The stored back-dated instant, or null when the row has none (or it is malformed). */
export function historyBackdatedAt(metadata: unknown): Date | null {
  const v = metaObj(metadata)?.[HISTORY_EFFECTIVE_AT_KEY];
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Where a back-dated row's date came from (metadata.effectiveAtSource), or null. */
export function historyEffectiveSource(metadata: unknown): string | null {
  const v = metaObj(metadata)?.[HISTORY_EFFECTIVE_SOURCE_KEY];
  return typeof v === 'string' ? v : null;
}

/**
 * Plain words for a back-dated row's date origin: the sheet gave this step its date, or the step took
 * it from the next step's date in the same sheet row (a one-upload jump). null for a normal row.
 */
export function backdatedDateOrigin(metadata: unknown): string | null {
  if (!historyBackdatedAt(metadata)) return null;
  switch (historyEffectiveSource(metadata)) {
    case 'INHERITED_FROM_DELIVERY_DATE':
      return 'date taken from the Delivery date in the fulfilment sheet';
    case 'INHERITED_FROM_DISPATCH_DATE':
      return 'date taken from the Dispatch date in the fulfilment sheet';
    default:
      return 'date from the fulfilment sheet';
  }
}

/** When the status change HAPPENED: `metadata.effectiveAt` if set, else when it was recorded. */
export function historyEffectiveAt(h: HistoryTimeLike): Date {
  return historyBackdatedAt(h.metadata) ?? h.createdAt;
}

/** History `metadata` for a back-dated step (recorded now, happened at `effectiveAt`). */
export function backdatedHistoryMetadata(
  effectiveAt: Date,
  source: string = FULFILMENT_SHEET_SOURCE,
): { effectiveAt: string; effectiveAtSource: string } {
  return { [HISTORY_EFFECTIVE_AT_KEY]: effectiveAt.toISOString(), [HISTORY_EFFECTIVE_SOURCE_KEY]: source } as {
    effectiveAt: string;
    effectiveAtSource: string;
  };
}

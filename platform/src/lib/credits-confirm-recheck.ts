/**
 * After a credit-batch confirm whose answer was lost (network drop / 5xx / proxy timeout — e.g. the 2026-12-23 524), or
 * that was answered "already confirmed", ask the server what actually happened BEFORE showing any "couldn't confirm".
 *
 * GET /api/admin/credits/batches/:id →
 *   status CONFIRMED  → it went through (with what the confirm audit recorded: points credited / deducted, rows not applied);
 *   status DISCARDED  → it never will;
 *   status PENDING_CONFIRM + confirmInProgress true (or the server couldn't tell) → the confirm transaction is still
 *                     running (it can take up to 180 s) — keep looking every few seconds, up to that ceiling;
 *   status PENDING_CONFIRM + confirmInProgress false (twice in a row, ~4 s apart — the probe can't see a confirm that is
 *                     still in its pre-transaction checks) → nothing is running and it is not confirmed → Retry is right;
 *   unreadable (a few times in a row) → unknown.
 */

export type RecheckResult =
  | {
      kind: 'confirmed';
      pointsCreditedTotal: number | null;
      pointsDeductedTotal: number | null;
      notApplied: Array<{ outletId: string; fieldName: string; points: number; reason: string; kind?: 'DEDUCTION' }>;
    }
  | { kind: 'discarded' }
  /** Waiting, and the server says no confirm is running. */
  | { kind: 'pending' }
  /** Still running when the ceiling was reached. */
  | { kind: 'still-processing' }
  | { kind: 'unknown' };

type Read = RecheckResult | { kind: 'in-progress' };

/** Mutable only so tests can run fast. ceilingMs = the confirm transaction's own timeout. */
export const CONFIRM_RECHECK = { intervalMs: 4000, ceilingMs: 180_000, unknownTries: 3, pendingReadings: 2 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readStatus(batchId: string): Promise<Read> {
  try {
    const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}`, { cache: 'no-store' });
    if (!res.ok) return { kind: 'unknown' };
    const body = (await res.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
    const d = body?.data;
    // probeStatus = the status read under the confirm-in-progress probe itself (fresher); the row status otherwise.
    const status = typeof d?.probeStatus === 'string' ? d.probeStatus : typeof d?.status === 'string' ? d.status : null;
    if (status === 'CONFIRMED') {
      return {
        kind: 'confirmed',
        pointsCreditedTotal: typeof d?.pointsCreditedTotal === 'number' ? d.pointsCreditedTotal : null,
        pointsDeductedTotal: typeof d?.pointsDeductedTotal === 'number' ? Math.abs(d.pointsDeductedTotal) : null,
        notApplied: Array.isArray(d?.notApplied) ? (d!.notApplied as Extract<RecheckResult, { kind: 'confirmed' }>['notApplied']) : [],
      };
    }
    if (status === 'DISCARDED') return { kind: 'discarded' };
    if (status === 'PENDING_CONFIRM') return d?.confirmInProgress === false ? { kind: 'pending' } : { kind: 'in-progress' };
    return { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Re-check the batch. While the server reports a confirm in progress it keeps looking every `intervalMs` (calling
 * `onInProgress` so the screen can say "still being processed — don't retry yet"), up to `ceilingMs`. Never throws.
 */
export async function recheckConfirmedBatch(
  batchId: string,
  onInProgress?: () => void,
  /** e.g. the page was left — stop looking (answers 'unknown'). */
  shouldStop?: () => boolean,
): Promise<RecheckResult> {
  const started = Date.now();
  let unknowns = 0;
  let pendings = 0;
  for (let first = true; ; first = false) {
    if (!first) await sleep(CONFIRM_RECHECK.intervalMs);
    if (shouldStop?.()) return { kind: 'unknown' };
    const r = await readStatus(batchId);
    if (r.kind === 'unknown') {
      unknowns += 1;
      if (unknowns >= CONFIRM_RECHECK.unknownTries) return r;
    } else if (r.kind === 'in-progress') {
      unknowns = 0;
      pendings = 0;
      onInProgress?.();
    } else if (r.kind === 'pending') {
      unknowns = 0;
      pendings += 1;
      if (pendings >= CONFIRM_RECHECK.pendingReadings) return r;
    } else {
      return r;
    }
    if (Date.now() - started >= CONFIRM_RECHECK.ceilingMs) {
      return { kind: r.kind === 'in-progress' ? 'still-processing' : r.kind === 'pending' ? 'pending' : 'unknown' };
    }
  }
}

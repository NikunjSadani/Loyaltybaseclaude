/**
 * After a credit-batch confirm whose answer was lost (network drop / 5xx / proxy timeout — e.g. the 2026-12-23 524),
 * ask the server what actually happened BEFORE showing "we couldn't confirm whether it was credited".
 *
 * GET /api/admin/credits/batches/:id → status:
 *   CONFIRMED  → it went through (with what the confirm audit recorded: points credited / deducted, rows not applied);
 *   DISCARDED  → it never will;
 *   PENDING_CONFIRM → maybe the confirm is still running on the server (a 524 comes back while the transaction is still
 *                     committing) — look again a few times before saying "still waiting";
 *   unreadable → unknown (the caller keeps its existing "check Payout Status" message).
 */

export type RecheckResult =
  | {
      kind: 'confirmed';
      pointsCreditedTotal: number | null;
      pointsDeductedTotal: number | null;
      notApplied: Array<{ outletId: string; fieldName: string; points: number; reason: string; kind?: 'DEDUCTION' }>;
    }
  | { kind: 'discarded' }
  | { kind: 'pending' }
  | { kind: 'unknown' };

/** Mutable only so tests can run fast. */
export const CONFIRM_RECHECK = { tries: 5, delayMs: 4000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readStatus(batchId: string): Promise<RecheckResult> {
  try {
    const res = await fetch(`/api/admin/credits/batches/${encodeURIComponent(batchId)}`, { cache: 'no-store' });
    if (!res.ok) return { kind: 'unknown' };
    const body = (await res.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
    const d = body?.data;
    const status = typeof d?.status === 'string' ? d.status : null;
    if (status === 'CONFIRMED') {
      return {
        kind: 'confirmed',
        pointsCreditedTotal: typeof d?.pointsCreditedTotal === 'number' ? d.pointsCreditedTotal : null,
        pointsDeductedTotal: typeof d?.pointsDeductedTotal === 'number' ? Math.abs(d.pointsDeductedTotal) : null,
        notApplied: Array.isArray(d?.notApplied) ? (d!.notApplied as Extract<RecheckResult, { kind: 'confirmed' }>['notApplied']) : [],
      };
    }
    if (status === 'DISCARDED') return { kind: 'discarded' };
    if (status === 'PENDING_CONFIRM') return { kind: 'pending' };
    return { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

/** Re-check the batch; a PENDING answer is re-read up to CONFIRM_RECHECK.tries times. Never throws. */
export async function recheckConfirmedBatch(batchId: string): Promise<RecheckResult> {
  let last: RecheckResult = { kind: 'unknown' };
  for (let i = 0; i < Math.max(1, CONFIRM_RECHECK.tries); i++) {
    if (i > 0) await sleep(CONFIRM_RECHECK.delayMs);
    last = await readStatus(batchId);
    if (last.kind !== 'pending') return last;
  }
  return last;
}

/**
 * Scratch message DELIVERY status (SCRATCH-CARD-MODULE-DESIGN.md §10A, 2026-12-01) — scratch-local, read-only.
 *
 * `ScratchMessage.status = SENT` only means MSG91 ACCEPTED the request. The real outcome lands later on the shared
 * `MessageDeliveryReceipt` row (webhook + fallback poll write DELIVERED / READ / FAILED) whose id the scratch row
 * keeps in `receiptId`. This file turns (scratch row + its receipt) into ONE effective status that every scratch
 * screen / counter / export uses. The shared notifications code is untouched (receipts are only READ); the one write
 * is `persistDeliveryFailures`, which copies a terminal FAILED receipt onto the SCRATCH row so a "not delivered"
 * survives the shared 90-day receipt-retention job.
 *
 * Effective statuses (plain words on the screens):
 *   SENT             accepted, receipt QUEUED/SENT, < 24 h       → "Sent — waiting for delivery report"
 *   NO_REPORT        accepted, receipt QUEUED/SENT, ≥ 24 h       → "No delivery report after 24 h"   (a PROBLEM)
 *   SENT_UNTRACKED   accepted, never tracked (no receiptId)      → "Sent — delivery not tracked"
 *   SENT_REPORT_GONE accepted, receiptId set, receipt deleted    → "Sent — delivery report no longer available"
 *   DELIVERED        receipt DELIVERED                           → "Delivered"
 *   READ             receipt READ (WhatsApp)                     → "Read"
 *   FAILED           send failed OR receipt FAILED (or a persisted "Not delivered: …") → "Failed — <reason>"
 *   QUEUED / NEVER_SENT / NOT_CONFIGURED / INVALID_RECIPIENT     → unchanged
 */

import { Logger } from '@nestjs/common';

export type ScratchDeliveryStatus =
  | 'QUEUED'
  | 'NEVER_SENT'
  | 'SENT'
  | 'SENT_UNTRACKED'
  | 'SENT_REPORT_GONE'
  | 'NO_REPORT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'NOT_CONFIGURED'
  | 'INVALID_RECIPIENT';

/** Statuses where the provider took the message (the send step itself succeeded). */
export const SCRATCH_ACCEPTED_STATUSES: readonly string[] = ['SENT', 'SENT_UNTRACKED', 'SENT_REPORT_GONE', 'DELIVERED', 'READ'];
/** Statuses that mean the outlet did not / will not get the message. */
export const SCRATCH_FAILED_STATUSES: readonly string[] = ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'];
/** Statuses that need staff attention (Needs attention, `?delivery=problem`, export): failed + no report after 24 h. */
export const SCRATCH_PROBLEM_STATUSES: readonly string[] = [...SCRATCH_FAILED_STATUSES, 'NO_REPORT'];

/** A tracked message whose receipt is still QUEUED/SENT this long after it was sent is a problem ("no report"). */
export const SCRATCH_NO_REPORT_AFTER_MS = 24 * 60 * 60 * 1000;

/** Prefix of an "accepted, then reported NOT delivered" error — also how a PERSISTED delivery failure is recognised. */
export const NOT_DELIVERED_PREFIX = 'Not delivered:';
export const NO_REPORT_MESSAGE = 'Sent, but no delivery report came back within 24 hours — the outlet may not have the link. Use Resend.';

export interface ScratchReceiptState {
  status: string;
  failureReason: string | null;
}

export interface EffectiveDelivery {
  status: ScratchDeliveryStatus;
  error: string | null;
  /** true = MSG91 accepted it but then reported it NOT delivered (wrong number, template rejected, …). */
  deliveryFailed: boolean;
}

/**
 * A provider failure reason is shown on staff screens — strip anything that could be the outlet link or its token
 * (URLs, long opaque runs). The token is never known here, so this is shape-based.
 */
export function scrubReceiptReason(reason: string | null | undefined): string {
  const t = (reason ?? '')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/[A-Za-z0-9_-]{20,}/g, '[hidden]')
    .replace(/\s+/g, ' ')
    .trim();
  return t.slice(0, 300);
}

/** "Not delivered: <scrubbed reason>" — the one wording, shown on screens and persisted on the scratch row. */
export function notDeliveredError(failureReason: string | null | undefined): string {
  const why = scrubReceiptReason(failureReason);
  return `${NOT_DELIVERED_PREFIX} ${why || 'the delivery report gave no reason'}`.slice(0, 500);
}

/**
 * The one mapping (pure). `receipt` = the row loaded by the message's receiptId (undefined/null = none found).
 * `now` decides NO_REPORT: receipt still QUEUED/SENT ≥ SCRATCH_NO_REPORT_AFTER_MS after `sentAt` (else `createdAt`).
 */
export function effectiveDelivery(
  m: { status: string; error: string | null; receiptId?: string | null; sentAt?: Date | null; createdAt?: Date | null },
  receipt: ScratchReceiptState | null | undefined,
  now: number = Date.now(),
): EffectiveDelivery {
  if (m.status !== 'SENT') {
    // A delivery failure persisted from the receipt (persistDeliveryFailures) keeps its "not delivered" meaning.
    const persisted = m.status === 'FAILED' && !!m.receiptId && (m.error ?? '').startsWith(NOT_DELIVERED_PREFIX);
    return { status: m.status as ScratchDeliveryStatus, error: m.error, deliveryFailed: persisted };
  }
  if (!m.receiptId) return { status: 'SENT_UNTRACKED', error: null, deliveryFailed: false };
  if (!receipt) return { status: 'SENT_REPORT_GONE', error: null, deliveryFailed: false };
  switch (receipt.status) {
    case 'DELIVERED':
      return { status: 'DELIVERED', error: null, deliveryFailed: false };
    case 'READ':
      return { status: 'READ', error: null, deliveryFailed: false };
    case 'FAILED':
      return { status: 'FAILED', error: notDeliveredError(receipt.failureReason), deliveryFailed: true };
    default: {
      const from = (m.sentAt ?? m.createdAt)?.getTime();
      if (from != null && now - from >= SCRATCH_NO_REPORT_AFTER_MS) return { status: 'NO_REPORT', error: NO_REPORT_MESSAGE, deliveryFailed: false };
      return { status: 'SENT', error: null, deliveryFailed: false };
    }
  }
}

type ReceiptDb = {
  messageDeliveryReceipt: {
    findMany(args: {
      where: { clientId: string; id: { in: string[] } };
      select: { id: true; status: true; failureReason: true };
    }): Promise<Array<{ id: string; status: string; failureReason: string | null }>>;
  };
};

const CHUNK = 1000;

/**
 * Batch-read the receipts for a list of scratch messages — ONE query per 1,000 ids (no N+1), TENANT-SCOPED by
 * clientId (a receipt of another tenant is never read, even if an id matched).
 */
export async function loadReceiptStates(
  db: unknown,
  clientId: string,
  receiptIds: Array<string | null | undefined>,
): Promise<Map<string, ScratchReceiptState>> {
  const ids = [...new Set(receiptIds.filter((x): x is string => typeof x === 'string' && x !== ''))];
  const out = new Map<string, ScratchReceiptState>();
  if (!ids.length || !clientId) return out;
  const prisma = db as ReceiptDb;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await prisma.messageDeliveryReceipt.findMany({
      where: { clientId, id: { in: ids.slice(i, i + CHUNK) } },
      select: { id: true, status: true, failureReason: true },
    });
    for (const r of rows) out.set(r.id, { status: String(r.status), failureReason: r.failureReason ?? null });
  }
  return out;
}

type PersistDb = {
  scratchMessage: {
    updateMany(args: {
      where: { clientId: string; id: { in: string[] }; status: 'SENT' };
      data: { status: 'FAILED'; error: string };
    }): Promise<{ count: number }>;
  };
};

const logger = new Logger('ScratchDeliveryStatus');

/**
 * Copy terminal FAILED receipts onto their ScratchMessage rows (status FAILED + "Not delivered: <scrubbed reason>") so
 * the outcome survives the shared receipt-retention job (which would otherwise turn "Not delivered" back into "Sent").
 * Uses receipts a read has ALREADY loaded (no extra read). Guarded `status = 'SENT'` + TENANT-SCOPED ⇒ idempotent and
 * never touches another tenant's row; ONE updateMany per distinct reason. Receipt FAILED is terminal in the shared
 * state machine (never revived to DELIVERED), so persisting it never hides a later delivery. Never throws: the screen
 * is already right from the receipt, and the next read / the messenger's sweep retries. Returns rows changed.
 */
export async function persistDeliveryFailures(
  db: unknown,
  clientId: string,
  messages: Array<{ id: string; status: string; receiptId?: string | null }>,
  receipts: Map<string, ScratchReceiptState>,
): Promise<number> {
  if (!clientId) return 0;
  const byError = new Map<string, string[]>();
  for (const m of messages) {
    if (m.status !== 'SENT' || !m.receiptId) continue;
    const r = receipts.get(m.receiptId);
    if (!r || r.status !== 'FAILED') continue;
    const error = notDeliveredError(r.failureReason);
    const ids = byError.get(error) ?? [];
    if (!ids.includes(m.id)) ids.push(m.id);
    byError.set(error, ids);
  }
  let changed = 0;
  const prisma = db as PersistDb;
  for (const [error, ids] of byError) {
    try {
      const res = await prisma.scratchMessage.updateMany({ where: { clientId, id: { in: ids }, status: 'SENT' }, data: { status: 'FAILED', error } });
      changed += res?.count ?? 0;
    } catch (e) {
      logger.warn(`could not persist ${ids.length} delivery failure(s) for ${clientId}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  return changed;
}

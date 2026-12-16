import type { Prisma } from '@prisma/client';
import { monthYearIST } from '../common/ist-date';

/**
 * Owner decisions 2026-12-16 — ONE live SERVICE (self-billed) invoice per outlet + month:
 *  1. A second credits batch for that month is BLOCKED rather than silently attached to the invoice (the old re-link
 *     added payouts without updating the invoice's amounts).
 *  2. EXCEPT a re-payment: when NONE of the invoice's payout entries is still payable / paid (every one is CANCELLED or
 *     REVERSED), the re-upload is allowed and its new payout entries link to that same invoice — but only if, for every
 *     field re-paid, the new amount EQUALS what the invoice covered for that field. Any other case stays blocked.
 *
 * FAILED entries count as still payable (they BLOCK): GLM-2 re-banks every FAILED entry in the next payout file of its
 * month (createPayoutDownload picks PENDING + FAILED), so re-uploading a failed payout would pay it twice. To re-pay a
 * failed payout by upload, cancel it first (Payout Status → Cancel → CANCELLED), or simply let the next file re-bank it.
 *
 * Every path that would create invoiceable payouts reads this one helper: the upload preview (shown before confirm),
 * createBatch, the confirm (under the invoice-month lock), and generateForBatch itself (defence in depth).
 */

/** Entry statuses that no longer hold any payment on the invoice — a re-payment may replace them. */
export const REPAYABLE_ENTRY_STATUSES = ['CANCELLED', 'REVERSED'] as const;

export type InvoiceConflictReason = 'ACTIVE' | 'FAILED' | 'AMOUNT';

export interface InvoiceConflict {
  outletCode:    string;
  invoiceNumber: string;
  /** Absent on an older reply; ACTIVE = a payout on it is pending / processing / paid. */
  reason?:       InvoiceConflictReason;
}

export interface InvoiceRelink {
  outletCode:    string;
  invoiceId:     string;
  invoiceNumber: string;
}

/** A row that would create an invoiceable payout: outlet, field and its amount in paise. */
export interface InvoiceableRow {
  outletCode:  string;
  fieldId:     string;
  amountPaise: bigint;
}

type InvoiceDb = Pick<Prisma.TransactionClient, 'autoInvoice'>;

/**
 * Splits the outlets of these rows that already hold a live SERVICE invoice for the month into `conflicts` (blocked)
 * and `relinks` (the re-payment exception — link the new entries to that invoice). Outlets without a live invoice are
 * in neither (a new invoice is generated as usual).
 */
export async function evaluateInvoiceConflicts(
  db: InvoiceDb,
  clientId: string,
  period: string,
  rows: InvoiceableRow[],
): Promise<{ conflicts: InvoiceConflict[]; relinks: InvoiceRelink[] }> {
  const codes = [...new Set(rows.map((r) => r.outletCode))];
  if (codes.length === 0) return { conflicts: [], relinks: [] };
  const live =
    ((await db.autoInvoice.findMany({
      where: { clientId, period, outletCode: { in: codes }, invoiceKind: 'SERVICE', voidedAt: null },
      select: {
        id: true, outletCode: true, invoiceNumber: true,
        creditEntries: { select: { status: true, fieldId: true, amountPaise: true } },
      },
      orderBy: { outletCode: 'asc' },
    })) ?? []) as Array<{
      id?: string; outletCode: string; invoiceNumber: string;
      creditEntries?: Array<{ status: string; fieldId: string; amountPaise: bigint | number }>;
    }>;
  const conflicts: InvoiceConflict[] = [];
  const relinks: InvoiceRelink[] = [];
  for (const inv of live) {
    const entries = Array.isArray(inv.creditEntries) ? inv.creditEntries : [];
    const repayable = (s: string) => (REPAYABLE_ENTRY_STATUSES as readonly string[]).includes(s);
    const still = entries.filter((e) => !repayable(String(e.status)));
    if (still.length > 0) {
      conflicts.push({
        outletCode: inv.outletCode, invoiceNumber: inv.invoiceNumber,
        reason: still.every((e) => e.status === 'FAILED') ? 'FAILED' : 'ACTIVE',
      });
      continue;
    }
    // Re-payment: every field re-paid must match the invoice's amount for that field exactly.
    const covered = new Map<string, bigint>();
    for (const e of entries) covered.set(e.fieldId, (covered.get(e.fieldId) ?? 0n) + BigInt(e.amountPaise));
    const repaid = new Map<string, bigint>();
    for (const r of rows) if (r.outletCode === inv.outletCode) repaid.set(r.fieldId, (repaid.get(r.fieldId) ?? 0n) + r.amountPaise);
    const same = entries.length > 0 && [...repaid].every(([f, amt]) => covered.get(f) === amt);
    if (same && inv.id) relinks.push({ outletCode: inv.outletCode, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber });
    else conflicts.push({ outletCode: inv.outletCode, invoiceNumber: inv.invoiceNumber, reason: 'AMOUNT' });
  }
  return { conflicts, relinks };
}

/** Live SERVICE invoices of these outlets for the month that BLOCK (kept for callers that only need the list). */
export async function liveServiceInvoices(
  db: InvoiceDb,
  clientId: string,
  period: string,
  rows: InvoiceableRow[],
): Promise<InvoiceConflict[]> {
  return (await evaluateInvoiceConflicts(db, clientId, period, rows)).conflicts;
}

const REASON_TEXT: Record<InvoiceConflictReason, string> = {
  ACTIVE: 'a payout on it is pending or paid',
  FAILED: 'its payout failed and is re-banked in the next payout file — cancel it first to re-upload',
  AMOUNT: 'the re-paid amount differs from the invoice',
};

/** The refusal copy (names every outlet up to 20, then a count). */
export function invoiceConflictMessage(period: string, conflicts: InvoiceConflict[]): string {
  const month = monthYearIST(period);
  const article = /^[AEIOU]/.test(month) ? 'an' : 'a'; // "an October 2026 invoice"
  const shown = conflicts
    .slice(0, 20)
    .map((c) => `${c.outletCode} (${c.invoiceNumber}${c.reason ? ` — ${REASON_TEXT[c.reason]}` : ''})`)
    .join(', ');
  const more = conflicts.length > 20 ? `, …and ${conflicts.length - 20} more` : '';
  return (
    `${conflicts.length === 1 ? 'This outlet already has' : `These ${conflicts.length} outlets already have`} ${article} ${month} invoice; ` +
    `a second batch for that month can't be invoiced. Remove these rows or contact Gifsy: ${shown}${more}. ` +
    'Nothing was credited or paid.'
  );
}

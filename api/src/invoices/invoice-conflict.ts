import type { Prisma } from '@prisma/client';
import { monthYearIST } from '../common/ist-date';

/**
 * Owner decision 2026-12-16 — ONE live SERVICE (self-billed) invoice per outlet + month, and a second credits batch for
 * that month is BLOCKED rather than silently attached to it. Before this, a later batch's visibility payouts were
 * re-linked to the month's existing invoice WITHOUT updating its amounts (the invoice understated what was paid).
 *
 * Every path that would create invoiceable payouts reads this one helper: the upload preview (shown before confirm),
 * createBatch, the confirm (under the invoice-month lock), and generateForBatch itself (defence in depth).
 */
export interface InvoiceConflict {
  outletCode:    string;
  invoiceNumber: string;
}

/** Live (not voided) SERVICE invoices of these outlets for the month. */
export async function liveServiceInvoices(
  db: Pick<Prisma.TransactionClient, 'autoInvoice'>,
  clientId: string,
  period: string,
  outletCodes: string[],
): Promise<InvoiceConflict[]> {
  const codes = [...new Set(outletCodes)];
  if (codes.length === 0) return [];
  const rows =
    (await db.autoInvoice.findMany({
      where: { clientId, period, outletCode: { in: codes }, invoiceKind: 'SERVICE', voidedAt: null },
      select: { outletCode: true, invoiceNumber: true },
      orderBy: { outletCode: 'asc' },
    })) ?? [];
  return rows.map((r) => ({ outletCode: r.outletCode, invoiceNumber: r.invoiceNumber }));
}

/** The refusal copy (names every outlet up to 20, then a count). */
export function invoiceConflictMessage(period: string, conflicts: InvoiceConflict[]): string {
  const month = monthYearIST(period);
  const article = /^[AEIOU]/.test(month) ? 'an' : 'a'; // "an October 2026 invoice"
  const shown = conflicts.slice(0, 20).map((c) => `${c.outletCode} (${c.invoiceNumber})`).join(', ');
  const more = conflicts.length > 20 ? `, …and ${conflicts.length - 20} more` : '';
  return (
    `${conflicts.length === 1 ? 'This outlet already has' : `These ${conflicts.length} outlets already have`} ${article} ${month} invoice; ` +
    `a second batch for that month can't be invoiced. Remove these rows or contact Gifsy: ${shown}${more}. ` +
    'Nothing was credited or paid.'
  );
}

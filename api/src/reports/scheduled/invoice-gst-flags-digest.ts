import type { Prisma } from '@prisma/client';
import type { DigestWindow } from './report.types';

/**
 * Daily Ops Digest — "Invoices without GST" (KYC-GOV-REGISTRATION-DESIGN.md §14-3; owner-approved 2026-11-28).
 *
 * Outlets INVOICED without GST in the digest window because a group-GSTIN check failed — read from the durable
 * `INVOICE_GST_FLAGS` audit rows the invoicing paths write (invoice run / batch confirm / payout paid). The bank-file
 * download's PAYOUT_DOWNLOAD_INVOICE_GST_FLAGS rows are a forecast (nothing invoiced yet) and are NOT listed here — the
 * same outlets appear once the TDS invoice is actually raised (PAID source).
 *
 * Plain words only: outlet code + which check failed + the invoice / payout reference. The stored reason (which holds
 * masked PANs / GSTINs) is mapped to a fixed label and never printed, so the email carries no PAN / GSTIN at all.
 */

export const INVOICE_GST_FLAG_AUDIT = 'INVOICE_GST_FLAGS';

export type InvoiceGstCheck = 'NO_GROUP_GSTIN' | 'TYPE_NOT_SET' | 'PAN_MISMATCH' | 'UNREGISTERED' | 'OTHER';

export const INVOICE_GST_CHECK_LABELS: Record<InvoiceGstCheck, string> = {
  NO_GROUP_GSTIN: 'Group has no GSTIN',
  TYPE_NOT_SET: "Group's GST registration type not known yet",
  PAN_MISMATCH: "Outlet PAN does not match the group's GSTIN",
  UNREGISTERED: 'Outlet set to Unregistered while its group has a GSTIN',
  OTHER: 'Group GSTIN could not be used',
};

/** The failed check, from the reason text the invoicing paths write (invoice-gst-identity.ts). */
export function invoiceGstCheckOf(reason: string): InvoiceGstCheck {
  if (/registration type not set yet/i.test(reason) || /GST Registration Type isn't set/i.test(reason)) return 'TYPE_NOT_SET';
  if (/set to Unregistered/i.test(reason)) return 'UNREGISTERED';
  if (/does not match the PAN/i.test(reason)) return 'PAN_MISMATCH';
  if (/no valid GSTIN/i.test(reason)) return 'NO_GROUP_GSTIN';
  return 'OTHER';
}

export interface InvoiceGstFlagDigestRow {
  outletCode: string;
  check: string;
  reference: string;
}

export interface InvoiceGstFlagsSection {
  /** DISTINCT invoices (tenant, outlet, period, invoice kind) issued without GST in the window. */
  total: number;
  /** At most MAX_ROWS rows (newest run first); `total` is the full count. */
  rows: InvoiceGstFlagDigestRow[];
  /** Distinct parent groups whose GST Registration Type Gifsy must set (parent-sourced GSTIN, type not set). */
  parentTypeNeeded?: number;
}

/** The parent partnerCode named by a "Parent <code>'s GST Registration Type isn't set" reason, else null. */
export function parentCodeNeedingType(reason: string): string | null {
  const m = /Parent (.+?)'s GST Registration Type isn't set/.exec(reason);
  return m ? m[1] : null;
}

export const MAX_INVOICE_GST_FLAG_ROWS = 25;

type Db = Pick<Prisma.TransactionClient, 'auditLog' | 'creditBatch' | 'creditPayoutDownload'>;

type FlagMeta = {
  clientId?: unknown;
  source?: unknown;
  period?: unknown;
  flags?: Array<{ outletCode?: unknown; reason?: unknown; invoiceNumber?: unknown; period?: unknown; invoiceKind?: unknown }>;
};

/** null = nothing in the window (the section is not rendered). Tenant-scoped by `metadata.clientId`. */
export async function invoiceGstFlagsDigest(db: Db, clientId: string, window: DigestWindow): Promise<InvoiceGstFlagsSection | null> {
  const audits = await db.auditLog.findMany({
    where: {
      entityType: INVOICE_GST_FLAG_AUDIT,
      createdAt: { gte: new Date(window.startMs), lt: new Date(window.endMs) },
      metadata: { path: ['clientId'], equals: clientId },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { entityId: true, metadata: true },
  });
  const rows0 = (audits ?? []).filter((a) => (a.metadata as FlagMeta | null)?.clientId === clientId);
  if (rows0.length === 0) return null;

  const batchIds = [...new Set(rows0.filter((a) => (a.metadata as FlagMeta).source === 'CONFIRM').map((a) => a.entityId))];
  const downloadIds = [...new Set(rows0.filter((a) => (a.metadata as FlagMeta).source === 'PAID').map((a) => a.entityId))];
  const batches = batchIds.length
    ? await db.creditBatch.findMany({ where: { id: { in: batchIds }, clientId }, select: { id: true, batchCode: true } })
    : [];
  const downloads = downloadIds.length
    ? await db.creditPayoutDownload.findMany({ where: { id: { in: downloadIds }, clientId }, select: { id: true, downloadCode: true } })
    : [];
  const batchCode = new Map((batches ?? []).map((b) => [b.id, b.batchCode]));
  const downloadCode = new Map((downloads ?? []).map((d) => [d.id, d.downloadCode]));

  // Round 2 item 3: ONE row per (tenant, outlet, period, invoice kind) in the window — a regeneration / a second linked
  // confirm re-flags the same invoice; the NEWEST record (rows are newest first) names it.
  const all: InvoiceGstFlagDigestRow[] = [];
  const seen = new Set<string>();
  const parents = new Set<string>();
  for (const a of rows0) {
    const m = a.metadata as FlagMeta;
    const period = typeof m.period === 'string' ? m.period : '';
    const runRef =
      m.source === 'CONFIRM'
        ? `Upload ${batchCode.get(a.entityId) ?? 'batch'} (${period})`
        : m.source === 'PAID'
          ? `TDS invoice — payout file ${downloadCode.get(a.entityId) ?? ''} paid (${period})`.replace('  ', ' ')
          : `Invoice run ${period}`;
    const defaultKind = m.source === 'PAID' ? 'TDS' : 'SERVICE';
    for (const f of m.flags ?? []) {
      if (typeof f?.outletCode !== 'string') continue;
      const fp = typeof f.period === 'string' ? f.period : period;
      const kind = typeof f.invoiceKind === 'string' ? f.invoiceKind : defaultKind;
      const key = `${clientId}|${f.outletCode}|${fp}|${kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const reason = typeof f.reason === 'string' ? f.reason : '';
      const parentCode = parentCodeNeedingType(reason);
      if (parentCode) parents.add(parentCode);
      all.push({
        outletCode: f.outletCode,
        check: INVOICE_GST_CHECK_LABELS[invoiceGstCheckOf(reason)],
        reference: typeof f.invoiceNumber === 'string' && f.invoiceNumber ? `${f.invoiceNumber} · ${runRef}` : runRef,
      });
    }
  }
  if (all.length === 0) return null;
  return {
    total: all.length,
    rows: all.slice(0, MAX_INVOICE_GST_FLAG_ROWS),
    ...(parents.size > 0 ? { parentTypeNeeded: parents.size } : {}),
  };
}

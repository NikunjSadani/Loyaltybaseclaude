import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { generatePayoutFileBuffer, type PayoutBatch, type PayoutBatchRow } from './credits.helpers';

/**
 * "Download again" for a past payout bank file (owner 2026-12-22).
 *
 * Generating a payout file CLAIMS the payouts (PENDING/FAILED → PROCESSING), so generating again never gives the
 * same file back. This module re-creates the ORIGINAL file of a past download WITHOUT changing anything: no claim,
 * no status change, no new download record — only an audit row naming who took the copy.
 *
 *  - EXACT copy: downloads made after this shipped store their bank-file rows with the download
 *    (`PAYOUT_DOWNLOAD_FILE_SNAPSHOT` audit row, written in the download tx) → the copy is built from those rows with
 *    the same builder → the same file.
 *  - REBUILT copy: older downloads have no stored rows. The copy is rebuilt from the entries still linked to the
 *    download + the bank details frozen with it (`bankSnapshots`). What cannot be known any more is said, loudly,
 *    in `rebuildNotes` (current phone / Deactivated values, row order, TDS cleared on a FAILED payout, entries that
 *    were re-sent in a later file) and a total that no longer matches the original is flagged as INCOMPLETE.
 *
 * In both cases the preview counts the rows whose payouts have since changed (PAID / FAILED / cancelled / reversed /
 * re-sent in a later file) so the operator never re-sends a settled file to the bank without checking.
 */

export const PAYOUT_FILE_SNAPSHOT_ENTITY = 'PAYOUT_DOWNLOAD_FILE_SNAPSHOT';
export const PAYOUT_FILE_COPY_ENTITY = 'PAYOUT_DOWNLOAD_COPY';

interface SnapshotInput {
  clientId: string;
  downloadCode: string;
  period: string;
  groupType: string;
  fieldId: string | null;
  fieldName: string | null;
  rows: PayoutBatchRow[];
}

/** The audit metadata that stores a bank file's exact rows (version-tagged for future readers). */
export function fileSnapshotMetadata(s: SnapshotInput): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify({ v: 1, ...s })) as Prisma.InputJsonValue;
}

/** How a row's payouts stand NOW, compared with when the file was made. */
export type CopyRowState = 'AWAITING_RESULT' | 'PAID' | 'FAILED' | 'CANCELLED' | 'REVERSED' | 'MOVED' | 'MIXED';

export interface PayoutCopyPreview {
  downloadId: string;
  downloadCode: string;
  period: string;
  groupType: string;
  fieldName: string | null;
  downloadedAt: string;
  /** EXACT = built from the rows stored with the download; REBUILT = older download, rebuilt from records. */
  source: 'EXACT' | 'REBUILT';
  fileName: string;
  rowCount: number;
  totalPaise: number;
  /** The total the ORIGINAL file had (stored on the download). */
  originalTotalPaise: number;
  /** REBUILT only: true when the rebuilt total differs from the original — the copy is NOT the complete file. */
  incomplete: boolean;
  /** Rows whose payouts are no longer "awaiting the bank result" in this file, by state. */
  changed: { total: number; byState: Partial<Record<Exclude<CopyRowState, 'AWAITING_RESULT'>, number>> };
  /** REBUILT only: plain-words notes on what could not be reproduced exactly. Empty for an EXACT copy. */
  rebuildNotes: string[];
}

interface DownloadRec {
  id: string;
  clientId: string;
  downloadCode: string;
  period: string;
  groupType: string;
  fieldId: string | null;
  fieldName: string | null;
  downloadedAt: Date;
  totalAmountPaise: bigint;
  bankSnapshots: Prisma.JsonValue;
}

interface Built {
  rec: DownloadRec;
  source: 'EXACT' | 'REBUILT';
  rows: PayoutBatchRow[];
  rebuildNotes: string[];
}

const paiseOf = (rupees: number): number => Math.round(rupees * 100);

/** "payout-PD-2026-11-003 (copy).xlsx" — the original server filename + " (copy)". */
export function copyFileName(downloadCode: string): string {
  return `payout-${downloadCode} (copy).xlsx`;
}

async function loadDownload(prisma: PrismaService, user: JwtPayload, id: string): Promise<DownloadRec> {
  // Tenant-scoped exactly like …/payout-downloads/:id/summary: another tenant's id is "not found".
  const rec = await prisma.creditPayoutDownload.findFirst({
    where: { id, clientId: user.clientId },
    select: {
      id: true, clientId: true, downloadCode: true, period: true, groupType: true, fieldId: true, fieldName: true,
      downloadedAt: true, totalAmountPaise: true, bankSnapshots: true,
    },
  });
  if (!rec) throw new NotFoundException('Payout download not found');
  return rec;
}

function snapshotRows(meta: unknown): PayoutBatchRow[] | null {
  if (!meta || typeof meta !== 'object') return null;
  const rows = (meta as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as PayoutBatchRow[]) : null;
}

/** Older download (no stored rows): rebuild from the entries still linked to it + the frozen bank details. */
async function rebuildRows(prisma: PrismaService, rec: DownloadRec): Promise<{ rows: PayoutBatchRow[]; notes: string[] }> {
  const entries = await prisma.creditPayoutEntry.findMany({
    where: { clientId: rec.clientId, downloadId: rec.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, outletId: true, outletName: true, amountPaise: true, tdsDeductedPaise: true, status: true, utr: true },
  });
  // A-H2: payouts fully withheld as TDS were settled by the download itself and were never bank lines.
  const withheldUtr = `TDS-WITHHELD-${rec.downloadCode}`;
  const byOutlet = new Map<string, { outletName: string; netPaise: number; entryIds: string[]; tdsCleared: boolean }>();
  for (const e of entries) {
    if (e.utr === withheldUtr) continue;
    const cur = byOutlet.get(e.outletId) ?? { outletName: e.outletName, netPaise: 0, entryIds: [], tdsCleared: false };
    cur.netPaise += Number(e.amountPaise) - Number(e.tdsDeductedPaise);
    cur.entryIds.push(e.id);
    // A FAILED payout's withheld TDS is cleared (FIX-3) → its original net line cannot be known any more.
    if (e.status === 'FAILED') cur.tdsCleared = true;
    byOutlet.set(e.outletId, cur);
  }
  const codes = [...byOutlet.keys()];
  const snaps = new Map<string, { bankName?: string; accountNumber?: string; ifscCode?: string; upiId?: string }>();
  if (Array.isArray(rec.bankSnapshots)) {
    for (const s of rec.bankSnapshots as Array<Record<string, unknown>>) {
      if (s && typeof s.outletId === 'string') snaps.set(s.outletId, s as never);
    }
  }
  const outlets = codes.length
    ? await prisma.outlet.findMany({
        where: { clientId: rec.clientId, outletCode: { in: codes } },
        select: { outletCode: true, phone: true, isActive: true, partner: { select: { phone: true } } },
      })
    : [];
  const outletByCode = new Map(outlets.map((o) => [o.outletCode, o]));
  let missingSnapshot = 0;
  const rows: PayoutBatchRow[] = codes.map((code) => {
    const info = byOutlet.get(code)!;
    const s = snaps.get(code);
    if (!s) missingSnapshot++;
    const o = outletByCode.get(code);
    return {
      outletId: code,
      outletName: info.outletName,
      phone: o?.partner?.phone ?? o?.phone ?? '',
      bankName: s?.bankName ?? '',
      accountNumber: s?.accountNumber ?? '',
      ifscCode: s?.ifscCode ?? '',
      upiId: s?.upiId ?? '',
      // Only KYC-approved outlets ever reach a bank file (GLB-1(a)); the original cell said APPROVED.
      kycStatus: 'APPROVED',
      amount: Math.round(info.netPaise) / 100,
      isDeactivated: !(o?.isActive ?? true),
      utrStatus: 'PENDING',
      entryIds: info.entryIds,
    };
  });
  const notes = [
    'This file was made before exact copies were kept, so it was rebuilt from the payout records. ' +
      'Bank details are the ones frozen with the original file; the Phone and Deactivated columns show TODAY\'s values, ' +
      'and the row order may differ from the original.',
  ];
  const cleared = [...byOutlet.values()].filter((v) => v.tdsCleared).length;
  if (cleared > 0) {
    notes.push(
      `${cleared} row${cleared === 1 ? '' : 's'} include${cleared === 1 ? 's' : ''} a payout the bank marked FAILED — its TDS was handed back, ` +
        'so the amount shown is the full payout, which may be higher than the original line.',
    );
  }
  if (missingSnapshot > 0) {
    notes.push(`${missingSnapshot} row${missingSnapshot === 1 ? ' has' : 's have'} no bank details frozen with the original file — those cells are blank.`);
  }
  return { rows, notes };
}

async function build(prisma: PrismaService, user: JwtPayload, id: string): Promise<Built> {
  const rec = await loadDownload(prisma, user, id);
  const snap = await prisma.auditLog.findFirst({
    where: { entityId: rec.id, entityType: PAYOUT_FILE_SNAPSHOT_ENTITY },
    orderBy: { createdAt: 'asc' },
    select: { metadata: true },
  });
  const stored = snapshotRows(snap?.metadata);
  // Defence in depth: the snapshot must belong to this tenant's download (ids are cuids, but never trust a join).
  const snapClient = (snap?.metadata as { clientId?: unknown } | null)?.clientId;
  if (stored && snapClient === rec.clientId) {
    return { rec, source: 'EXACT', rows: stored, rebuildNotes: [] };
  }
  const { rows, notes } = await rebuildRows(prisma, rec);
  return { rec, source: 'REBUILT', rows, rebuildNotes: notes };
}

/** Per-row state from the LIVE entries (reads only). */
async function changedRows(prisma: PrismaService, rec: DownloadRec, rows: PayoutBatchRow[]): Promise<PayoutCopyPreview['changed']> {
  const ids = rows.flatMap((r) => r.entryIds ?? []);
  const live = ids.length
    ? await prisma.creditPayoutEntry.findMany({
        where: { clientId: rec.clientId, id: { in: ids } },
        select: { id: true, status: true, downloadId: true },
      })
    : [];
  const byId = new Map(live.map((e) => [e.id, e]));
  const byState: PayoutCopyPreview['changed']['byState'] = {};
  let total = 0;
  for (const r of rows) {
    const states = new Set<CopyRowState>();
    for (const id of r.entryIds ?? []) {
      const e = byId.get(id);
      if (!e) { states.add('MOVED'); continue; }
      // Re-sent in a later bank file (a FAILED payout re-banked) — or unlinked by a reversal.
      if (e.downloadId !== rec.id && e.status !== 'REVERSED' && e.status !== 'CANCELLED') { states.add('MOVED'); continue; }
      switch (e.status) {
        case 'PROCESSING': case 'PENDING': states.add('AWAITING_RESULT'); break;
        case 'PAID': states.add('PAID'); break;
        case 'FAILED': states.add('FAILED'); break;
        case 'CANCELLED': states.add('CANCELLED'); break;
        case 'REVERSED': states.add('REVERSED'); break;
        default: states.add('MIXED');
      }
    }
    if (states.size === 0 || (states.size === 1 && states.has('AWAITING_RESULT'))) continue;
    const state: Exclude<CopyRowState, 'AWAITING_RESULT'> =
      states.size === 1 ? ([...states][0] as Exclude<CopyRowState, 'AWAITING_RESULT'>) : 'MIXED';
    byState[state] = (byState[state] ?? 0) + 1;
    total++;
  }
  return { total, byState };
}

function toPreview(b: Built, changed: PayoutCopyPreview['changed']): PayoutCopyPreview {
  const totalPaise = b.rows.reduce((n, r) => n + paiseOf(r.amount), 0);
  const originalTotalPaise = Number(b.rec.totalAmountPaise);
  return {
    downloadId: b.rec.id,
    downloadCode: b.rec.downloadCode,
    period: b.rec.period,
    groupType: b.rec.groupType,
    fieldName: b.rec.fieldName,
    downloadedAt: b.rec.downloadedAt.toISOString(),
    source: b.source,
    fileName: copyFileName(b.rec.downloadCode),
    rowCount: b.rows.length,
    totalPaise,
    originalTotalPaise,
    incomplete: b.source === 'REBUILT' && totalPaise !== originalTotalPaise,
    changed,
    rebuildNotes: b.rebuildNotes,
  };
}

/** GET …/payout-downloads/:id/copy-preview — what a copy would contain + what changed since. Reads only. */
export async function payoutDownloadCopyPreview(prisma: PrismaService, user: JwtPayload, id: string): Promise<PayoutCopyPreview> {
  const b = await build(prisma, user, id);
  return toPreview(b, await changedRows(prisma, b.rec, b.rows));
}

/**
 * GET …/payout-downloads/:id/file — the copy itself. Builds the file with the SAME builder as the original download
 * (generatePayoutFileBuffer, same Batch-ID / title / rows); changes NO payout, download or status — the only write is
 * the audit row naming who took the copy.
 */
export async function payoutDownloadCopyFile(
  prisma: PrismaService,
  user: JwtPayload,
  id: string,
): Promise<{ buffer: Buffer; fileName: string; preview: PayoutCopyPreview }> {
  const b = await build(prisma, user, id);
  if (b.rows.length === 0) {
    throw new BadRequestException(
      `${b.rec.downloadCode} has no bank file to copy — every payout in it was fully withheld as TDS (or none is linked to it any more).`,
    );
  }
  const batch: PayoutBatch = {
    id: b.rec.downloadCode,
    creditBatchId: 'MULTI',
    period: b.rec.period,
    groupType: b.rec.groupType as PayoutBatch['groupType'],
    ...(b.rec.fieldId ? { fieldId: b.rec.fieldId } : {}),
    ...(b.rec.fieldName ? { fieldName: b.rec.fieldName } : {}),
    status: 'OPEN',
    downloadedAt: b.rec.downloadedAt.toISOString(),
    downloadedBy: user.sub,
    totalAmount: b.rows.reduce((n, r) => n + paiseOf(r.amount), 0) / 100,
    bankSnapshots: [],
    rows: b.rows,
  };
  const buffer = generatePayoutFileBuffer(batch);
  const preview = toPreview(b, await changedRows(prisma, b.rec, b.rows));
  await prisma.auditLog.create({
    data: {
      action: 'EXPORT',
      entityType: PAYOUT_FILE_COPY_ENTITY,
      entityId: b.rec.id,
      actorId: user.sub,
      metadata: JSON.parse(JSON.stringify({
        clientId: b.rec.clientId,
        downloadId: b.rec.id,
        downloadCode: b.rec.downloadCode,
        period: b.rec.period,
        source: preview.source,
        rowCount: preview.rowCount,
        totalPaise: preview.totalPaise,
        incomplete: preview.incomplete,
        changed: preview.changed,
      })) as Prisma.InputJsonValue,
    },
  });
  return { buffer, fileName: preview.fileName, preview };
}

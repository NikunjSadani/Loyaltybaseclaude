import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  PAYOUT_COPY_TITLE_PREFIX,
  PAYOUT_RECORD_COPY_LABEL,
  generatePayoutFileBuffer,
  payoutFileTitle,
  type PayoutBatch,
  type PayoutBatchRow,
} from './credits.helpers';

/**
 * "Download again" for a past payout bank file (owner 2026-12-22).
 *
 * Generating a payout file CLAIMS the payouts (PENDING/FAILED → PROCESSING), so generating again never gives the
 * same file back. This module re-creates the ORIGINAL file of a past download WITHOUT changing anything: no claim,
 * no status change, no new download record — only an audit row naming who took the copy.
 *
 *  - EXACT copy: downloads made after this shipped store their rows' entry ids + amounts with the download
 *    (`PAYOUT_DOWNLOAD_FILE_SNAPSHOT` audit row, written in the download tx — no personal data); the per-outlet cells
 *    (bank details, phone, Deactivated) come from the download's own `bankSnapshots`, frozen at download time. Built
 *    with the same builder → the same rows and amounts.
 *  - REBUILT copy: older downloads have no stored rows. The copy is rebuilt from the entries still linked to the
 *    download, plus outlets of the download whose payouts were re-sent in a LATER file (MOVED), and the bank details
 *    frozen with it. What cannot be known any more is said in `rebuildNotes`; a total that differs from the original
 *    is INCOMPLETE, and a total HIGHER than the original is BLOCKED (cannot be downloaded).
 *
 * Marking (owner decision 2026-12-22, "mark it only if rows changed"): when any row changed since (PAID / FAILED /
 * cancelled / reversed / re-sent / mixed) or the copy is INCOMPLETE, the file's title row says it is a COPY not to be
 * uploaded to the bank and a "Status now" column is added; the UTR upload refuses such a file. When nothing changed
 * the file is the original's content.
 *
 * REBUILT copies (owner decision 2027-01-01, Option B — "if no row has changed and the total matches, the rebuilt copy
 * is not marked and the UTR upload accepts it"): a rebuilt copy is UNMARKED only when every row is still awaiting the
 * bank result, it is neither incomplete nor blocked, its total equals the original's to the paise, its row count
 * equals the original's when one is recorded (pre-snapshot downloads record none — see `originalRowCount`), and every
 * row is an outlet the download froze bank details for. Otherwise it stays marked. This is safe for the UTR upload
 * because the upload matches rows by the "Outlet ID" column to the entries still linked to THIS download
 * (credits.helpers parseUtrUpload + credits.service uploadUtr) — never by row position, amount, phone or Deactivated.
 * Its title row carries a human "RECORD COPY: for entering UTR results only — do NOT send to the bank" label (not the
 * machine COPY prefix, no "Status now" column), bank details are kept, and its audit row stores the rows handed out.
 *
 * Every download needs an explicit acknowledgement (server-enforced, `requiredAck`): `acknowledgeChanged` when marked;
 * `acknowledgeRecordOnly` for an unmarked REBUILT copy ("only to record UTRs, NOT to send to the bank"); else
 * `acknowledgeSent` ("checked with finance the original was NOT uploaded").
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

/** One stored row: entry ids + amount only (audit logs carry no personal data). */
interface SnapshotRow {
  outletId: string;
  amountPaise: number;
  entryIds: string[];
}

/** The audit metadata that stores a bank file's rows — order, outlet code, entry ids, net amount (v2). */
export function fileSnapshotMetadata(s: SnapshotInput): Prisma.InputJsonValue {
  const rows: SnapshotRow[] = s.rows.map((r) => ({
    outletId: r.outletId,
    amountPaise: Math.round(r.amount * 100),
    entryIds: r.entryIds,
  }));
  return JSON.parse(JSON.stringify({ v: 2, ...s, rows })) as Prisma.InputJsonValue;
}

/** How a row's payouts stand NOW, compared with when the file was made. */
export type CopyRowState = 'AWAITING_RESULT' | 'PAID' | 'FAILED' | 'CANCELLED' | 'REVERSED' | 'MOVED' | 'MIXED';
type ChangedState = Exclude<CopyRowState, 'AWAITING_RESULT'>;

/** The "Status now" cell of a marked copy. */
const STATUS_NOW: Record<CopyRowState, string> = {
  AWAITING_RESULT: 'Awaiting bank result',
  PAID: 'PAID — already paid',
  FAILED: 'FAILED',
  CANCELLED: 'Cancelled',
  REVERSED: 'Reversed',
  MOVED: 'Re-sent in a later file',
  MIXED: 'Mixed — partly settled',
};

/**
 * The acknowledgement a copy needs: `acknowledgeChanged` (marked copy) · `acknowledgeRecordOnly` (unmarked REBUILT copy
 * — used only to record UTRs for a file the bank already has) · `acknowledgeSent` (unmarked EXACT copy).
 */
export type PayoutCopyAck = 'acknowledgeChanged' | 'acknowledgeSent' | 'acknowledgeRecordOnly';
export type PayoutCopyAckFlags = Partial<Record<PayoutCopyAck, boolean>>;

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
  /** REBUILT only: the rebuilt total differs from the original — the copy is NOT the complete/same file. */
  incomplete: boolean;
  /** REBUILT only: the rebuilt total is HIGHER than the original — the copy cannot be downloaded. */
  blocked: boolean;
  /**
   * The row count the ORIGINAL file had, when recorded (the stored snapshot of an EXACT copy). `null` for a REBUILT
   * copy: downloads made before exact-copy saving recorded only their total, not their row count.
   */
  originalRowCount: number | null;
  /** The file will carry the COPY title + "Status now" column (rows changed, incomplete, or an unsafe rebuild). */
  marked: boolean;
  /**
   * REBUILT only: every row still awaiting the bank result and the total matches the original exactly → the copy is
   * NOT marked and the UTR upload accepts it (owner 2027-01-01, Option B).
   */
  rebuiltUnmarked: boolean;
  /** Which acknowledgement /file needs (server-enforced). */
  requiredAck: PayoutCopyAck;
  /** Plain words: which case applies and what the copy can be used for (shown in the preview). */
  caseNote: string;
  /** Rows whose payouts are no longer "awaiting the bank result" in this file, by state. */
  changed: { total: number; byState: Partial<Record<ChangedState, number>> };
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
  /** The original file's row count, when recorded (EXACT: the stored snapshot). null = not recorded. */
  originalRowCount: number | null;
  /** REBUILT: rows whose outlet has no bank details frozen with the download (0 for EXACT). */
  missingSnapshot: number;
}

interface BankSnap {
  bankName?: string;
  accountNumber?: string;
  ifscCode?: string;
  upiId?: string;
  phone?: string;
  isDeactivated?: boolean;
}

const paiseOf = (rupees: number): number => Math.round(rupees * 100);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** Indian digit grouping ("2,887", "18,82,081"). */
const count = (n: number): string => new Intl.NumberFormat('en-IN').format(n);
/** Same semantics as the platform's formatInrPaise: integer paise → "₹18,82,081.00" (Indian grouping). */
function inr(paise: number): string {
  const p = Math.round(paise);
  const abs = Math.abs(p);
  return `${p < 0 ? '-' : ''}₹${count(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
}

/** "payout-PD-2026-11-003 (copy).xlsx" — the original server filename + " (copy)". */
export function copyFileName(downloadCode: string): string {
  return `payout-${downloadCode} (copy).xlsx`;
}

/** The title row of a MARKED copy (the UTR upload refuses a file whose title starts with PAYOUT_COPY_TITLE_PREFIX). */
export function markedCopyTitle(downloadCode: string, rebuiltOnly = false): string {
  return rebuiltOnly
    ? `${PAYOUT_COPY_TITLE_PREFIX}${downloadCode} — rebuilt copy, not the original file, do NOT upload to the bank as-is`
    : `${PAYOUT_COPY_TITLE_PREFIX}${downloadCode} — some rows already paid/changed, do NOT upload to the bank as-is`;
}

/**
 * Title row of an UNMARKED rebuilt copy: the normal title + the RECORD COPY label. Never starts with
 * PAYOUT_COPY_TITLE_PREFIX, so parseUtrUpload accepts it.
 */
export function recordCopyTitle(batch: Pick<PayoutBatch, 'period' | 'groupType' | 'fieldName' | 'fieldId' | 'id'>): string {
  return `${payoutFileTitle(batch)} — ${PAYOUT_RECORD_COPY_LABEL}`;
}

const ACK_FLAGS: PayoutCopyAck[] = ['acknowledgeChanged', 'acknowledgeSent', 'acknowledgeRecordOnly'];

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

function bankSnapsOf(rec: DownloadRec): Map<string, BankSnap> {
  const snaps = new Map<string, BankSnap>();
  if (Array.isArray(rec.bankSnapshots)) {
    for (const s of rec.bankSnapshots as Array<Record<string, unknown>>) {
      if (s && typeof s.outletId === 'string') snaps.set(s.outletId, s as BankSnap);
    }
  }
  return snaps;
}

function storedRows(meta: unknown): SnapshotRow[] | null {
  if (!meta || typeof meta !== 'object') return null;
  const rows = (meta as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return null;
  const ok = rows.every(
    (r) => r && typeof r === 'object' && typeof (r as SnapshotRow).outletId === 'string' && Array.isArray((r as SnapshotRow).entryIds),
  );
  if (!ok) return null;
  // v1 rows stored rupees (`amount`); v2 stores `amountPaise`.
  return (rows as Array<SnapshotRow & { amount?: number }>).map((r) => ({
    outletId: r.outletId,
    entryIds: r.entryIds,
    amountPaise: typeof r.amountPaise === 'number' ? r.amountPaise : paiseOf(Number(r.amount ?? 0)),
  }));
}

/** EXACT copy: stored ids + amounts, names from the entries, per-outlet cells from the frozen bankSnapshots. */
async function exactRows(prisma: PrismaService, rec: DownloadRec, stored: SnapshotRow[]): Promise<PayoutBatchRow[]> {
  const ids = stored.flatMap((r) => r.entryIds);
  const names = ids.length
    ? await prisma.creditPayoutEntry.findMany({
        where: { clientId: rec.clientId, id: { in: ids } },
        select: { id: true, outletName: true },
      })
    : [];
  const nameById = new Map(names.map((e) => [e.id, e.outletName]));
  const snaps = bankSnapsOf(rec);
  return stored.map((r) => {
    const s = snaps.get(r.outletId);
    return {
      outletId: r.outletId,
      // outletName is stamped on the entry at confirm and never edited → the name the file printed.
      outletName: r.entryIds.map((id) => nameById.get(id)).find((n) => !!n) ?? '',
      phone: s?.phone ?? '',
      bankName: s?.bankName ?? '',
      accountNumber: s?.accountNumber ?? '',
      ifscCode: s?.ifscCode ?? '',
      upiId: s?.upiId ?? '',
      // Only KYC-approved outlets ever reach a bank file (GLB-1(a)); the original cell said APPROVED.
      kycStatus: 'APPROVED',
      amount: r.amountPaise / 100,
      isDeactivated: s?.isDeactivated === true,
      utrStatus: 'PENDING',
      entryIds: r.entryIds,
    };
  });
}

/** Older download (no stored rows): rebuild from linked entries + re-sent outlets + the frozen bank details. */
async function rebuildRows(
  prisma: PrismaService,
  rec: DownloadRec,
): Promise<{ rows: PayoutBatchRow[]; notes: string[]; missingSnapshot: number }> {
  const entrySelect = {
    id: true, outletId: true, outletName: true, amountPaise: true, tdsDeductedPaise: true, status: true, utr: true,
  } as const;
  const linked = await prisma.creditPayoutEntry.findMany({
    where: { clientId: rec.clientId, downloadId: rec.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: entrySelect,
  });
  const snaps = bankSnapsOf(rec);
  // Outlets the download recorded (bankSnapshots — written BEFORE the held/payable split, so it also lists outlets
  // HELD at download) that no longer have an entry linked here. Same classification as the UTR upload's "former
  // outlets": an entry of this period now in a LATER file of the same scope → re-sent (MOVED).
  const linkedOutlets = new Set(linked.map((e) => e.outletId));
  const formerIds = [...snaps.keys()].filter((o) => !linkedOutlets.has(o));
  const moved = formerIds.length
    ? await prisma.creditPayoutEntry.findMany({
        where: {
          clientId: rec.clientId,
          period: rec.period,
          outletId: { in: formerIds },
          status: { notIn: ['REVERSED', 'CANCELLED'] },
          downloadId: { not: null },
          NOT: { downloadId: rec.id },
          download: { is: { groupType: rec.groupType, fieldId: rec.fieldId, downloadedAt: { gt: rec.downloadedAt } } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: entrySelect,
      })
    : [];
  // A-H2: payouts fully withheld as TDS were settled by the download itself and were never bank lines.
  const withheldUtr = `TDS-WITHHELD-${rec.downloadCode}`;
  const byOutlet = new Map<string, { outletName: string; netPaise: number; entryIds: string[]; tdsUnknown: boolean; moved: boolean }>();
  const add = (e: (typeof linked)[number], isMoved: boolean) => {
    if (e.utr === withheldUtr) return;
    const cur = byOutlet.get(e.outletId) ?? { outletName: e.outletName, netPaise: 0, entryIds: [], tdsUnknown: false, moved: false };
    cur.netPaise += Number(e.amountPaise) - (isMoved ? 0 : Number(e.tdsDeductedPaise));
    cur.entryIds.push(e.id);
    // A settled/changed payout showing ₹0 TDS now (FAILED hands TDS back; a reversal can offset it), or one re-sent
    // in a later file (that file's TDS, not this one's) → the original net line cannot be known any more.
    if (isMoved || (e.status !== 'PENDING' && e.status !== 'PROCESSING' && Number(e.tdsDeductedPaise) === 0)) cur.tdsUnknown = true;
    if (isMoved) cur.moved = true;
    byOutlet.set(e.outletId, cur);
  };
  for (const e of linked) add(e, false);
  for (const e of moved) add(e, true);

  const codes = [...byOutlet.keys()];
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
      phone: s?.phone ?? o?.partner?.phone ?? o?.phone ?? '',
      bankName: s?.bankName ?? '',
      accountNumber: s?.accountNumber ?? '',
      ifscCode: s?.ifscCode ?? '',
      upiId: s?.upiId ?? '',
      kycStatus: 'APPROVED',
      amount: Math.round(info.netPaise) / 100,
      isDeactivated: typeof s?.isDeactivated === 'boolean' ? s.isDeactivated : !(o?.isActive ?? true),
      utrStatus: 'PENDING',
      entryIds: info.entryIds,
    };
  });
  const notes = [
    'This file was made before exact copies were kept, so it was rebuilt from the payout records. ' +
      "Bank details are the ones frozen with the original file; the Phone and Deactivated columns show TODAY's values, " +
      'and the row order may differ from the original.',
  ];
  const movedRows = [...byOutlet.values()].filter((v) => v.moved).length;
  if (movedRows > 0) {
    notes.push(
      `${movedRows} ${plural(movedRows, 'row was', 'rows were')} added back from a LATER payout file (re-sent there, or held at the time and paid later) — ` +
        'shown at the full payout amount. Check them against the original before relying on this copy.',
    );
  }
  const unknownTds = [...byOutlet.values()].filter((v) => v.tdsUnknown && !v.moved).length;
  if (unknownTds > 0) {
    notes.push(
      `${unknownTds} ${plural(unknownTds, 'row includes', 'rows include')} a payout settled or changed since that now shows ₹0 TDS — ` +
        'if TDS was withheld in the original and later handed back, the amount shown is higher than the original line.',
    );
  }
  if (missingSnapshot > 0) {
    notes.push(`${missingSnapshot} ${plural(missingSnapshot, 'row has', 'rows have')} no bank details frozen with the original file — those cells are blank.`);
  }
  return { rows, notes, missingSnapshot };
}

async function build(prisma: PrismaService, user: JwtPayload, id: string): Promise<Built> {
  const rec = await loadDownload(prisma, user, id);
  const snap = await prisma.auditLog.findFirst({
    where: { entityId: rec.id, entityType: PAYOUT_FILE_SNAPSHOT_ENTITY },
    orderBy: { createdAt: 'asc' },
    select: { metadata: true },
  });
  const stored = storedRows(snap?.metadata);
  // Defence in depth: the snapshot must belong to this tenant's download (ids are cuids, but never trust a join).
  const snapClient = (snap?.metadata as { clientId?: unknown } | null)?.clientId;
  if (stored && snapClient === rec.clientId) {
    return {
      rec, source: 'EXACT', rows: await exactRows(prisma, rec, stored), rebuildNotes: [],
      originalRowCount: stored.length, missingSnapshot: 0,
    };
  }
  const { rows, notes, missingSnapshot } = await rebuildRows(prisma, rec);
  // Downloads made before exact-copy saving stored only their total (CreditPayoutDownload.totalAmountPaise) — no row
  // count. bankSnapshots is NOT a row count: it is written before the held/payable split, so it also lists HELD outlets.
  return { rec, source: 'REBUILT', rows, rebuildNotes: notes, originalRowCount: null, missingSnapshot };
}

/** Per-row state from the LIVE entries (reads only). */
async function rowStates(prisma: PrismaService, rec: DownloadRec, rows: PayoutBatchRow[]): Promise<CopyRowState[]> {
  const ids = rows.flatMap((r) => r.entryIds ?? []);
  const live = ids.length
    ? await prisma.creditPayoutEntry.findMany({
        where: { clientId: rec.clientId, id: { in: ids } },
        select: { id: true, status: true, downloadId: true },
      })
    : [];
  const byId = new Map(live.map((e) => [e.id, e]));
  return rows.map((r) => {
    const states = new Set<CopyRowState>();
    for (const id of r.entryIds ?? []) {
      const e = byId.get(id);
      if (!e) { states.add('MOVED'); continue; }
      // Re-sent in a later bank file (a FAILED payout re-banked). A reversal unlinks (downloadId null) → REVERSED.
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
    if (states.size === 0) return 'AWAITING_RESULT';
    return states.size === 1 ? [...states][0] : 'MIXED';
  });
}

/**
 * Owner 2027-01-01 (Option B): a REBUILT copy is UNMARKED — the UTR upload accepts it — only when EVERY condition
 * holds; any one failing keeps it marked. `originalRowCount` null = not recorded (pre-snapshot downloads), in which
 * case the exact-paise total is the completeness check (a missing / extra / changed line moves the total).
 */
export function isUnmarkedRebuiltCopy(c: {
  source: 'EXACT' | 'REBUILT';
  rowCount: number;
  changedTotal: number;
  incomplete: boolean;
  blocked: boolean;
  totalPaise: number;
  originalTotalPaise: number;
  originalRowCount: number | null;
  missingSnapshot: number;
}): boolean {
  return (
    c.source === 'REBUILT' &&
    c.rowCount > 0 &&
    c.changedTotal === 0 &&
    !c.incomplete &&
    !c.blocked &&
    c.totalPaise === c.originalTotalPaise &&
    (c.originalRowCount === null || c.rowCount === c.originalRowCount) &&
    c.missingSnapshot === 0
  );
}

function toPreview(b: Built, states: CopyRowState[]): PayoutCopyPreview {
  const totalPaise = b.rows.reduce((n, r) => n + paiseOf(r.amount), 0);
  const originalTotalPaise = Number(b.rec.totalAmountPaise);
  const byState: PayoutCopyPreview['changed']['byState'] = {};
  let changedTotal = 0;
  for (const s of states) {
    if (s === 'AWAITING_RESULT') continue;
    byState[s] = (byState[s] ?? 0) + 1;
    changedTotal++;
  }
  const rowCount = b.rows.length;
  const incomplete = b.source === 'REBUILT' && totalPaise !== originalTotalPaise;
  const blocked = b.source === 'REBUILT' && totalPaise > originalTotalPaise;
  // Owner 2027-01-01 (Option B): a REBUILT copy is UNMARKED — usable to upload UTRs — only when ALL hold. Row order /
  // today's Phone + Deactivated cannot mis-apply a UTR: the upload matches by "Outlet ID" to entries still linked to
  // this download, ignoring position and those cells. Anything else keeps the rebuilt copy marked (re-audit I2).
  const rebuiltUnmarked = isUnmarkedRebuiltCopy({
    source: b.source, rowCount, changedTotal, incomplete, blocked, totalPaise, originalTotalPaise,
    originalRowCount: b.originalRowCount, missingSnapshot: b.missingSnapshot,
  });
  const marked = changedTotal > 0 || incomplete || (b.source === 'REBUILT' && !rebuiltUnmarked);
  const requiredAck: PayoutCopyAck = marked ? 'acknowledgeChanged' : rebuiltUnmarked ? 'acknowledgeRecordOnly' : 'acknowledgeSent';
  const rowsWord = `${count(rowCount)} ${plural(rowCount, 'row', 'rows')}`;
  let caseNote: string;
  if (blocked) {
    caseNote = 'Rebuilt copy — it totals MORE than the original file, so it cannot be downloaded.';
  } else if (rebuiltUnmarked) {
    caseNote =
      `Rebuilt copy — every row is still awaiting the bank result and the total matches the original exactly ` +
      `(${rowsWord}, ${inr(totalPaise)}), so it is not marked and can be used to upload UTRs.` +
      (b.originalRowCount === null
        ? ' The original row count was not recorded for this older download, so the match is on the exact total.'
        : '');
  } else if (b.source === 'REBUILT') {
    const diff = Math.abs(totalPaise - originalTotalPaise);
    const why =
      changedTotal > 0 ? `${count(changedTotal)} ${plural(changedTotal, 'row has', 'rows have')} changed since`
      : incomplete
        ? `its total (${inr(totalPaise)}) differs from the original (${inr(originalTotalPaise)})` +
          // Audit 1 #3: a per-payout TDS rounding difference can move a rebuilt line by a paisa.
          (diff <= rowCount ? ` — a difference this small (${inr(diff)}) can come from TDS rounding; contact Gifsy tech before relying on it` : '')
      : b.originalRowCount !== null && rowCount !== b.originalRowCount ? `it has ${rowsWord} but the original had ${count(b.originalRowCount)}`
      : b.missingSnapshot > 0 ? `${count(b.missingSnapshot)} ${plural(b.missingSnapshot, 'row has', 'rows have')} no bank details frozen with the original`
      : 'it has no rows';
    caseNote = `Rebuilt copy — marked as a COPY because ${why}. It cannot be used to upload UTRs.`;
  } else if (marked) {
    caseNote = `Exact copy — marked as a COPY because ${count(changedTotal)} ${plural(changedTotal, 'row has', 'rows have')} changed since. It cannot be used to upload UTRs.`;
  } else {
    caseNote = 'Exact copy — no row has changed since, so the file is the original content.';
  }
  return {
    downloadId: b.rec.id,
    downloadCode: b.rec.downloadCode,
    period: b.rec.period,
    groupType: b.rec.groupType,
    fieldName: b.rec.fieldName,
    downloadedAt: b.rec.downloadedAt.toISOString(),
    source: b.source,
    fileName: copyFileName(b.rec.downloadCode),
    rowCount,
    totalPaise,
    originalTotalPaise,
    originalRowCount: b.originalRowCount,
    incomplete,
    blocked,
    marked,
    rebuiltUnmarked,
    requiredAck,
    caseNote,
    changed: { total: changedTotal, byState },
    rebuildNotes: b.rebuildNotes,
  };
}

/** GET …/payout-downloads/:id/copy-preview — what a copy would contain + what changed since. Reads only. */
export async function payoutDownloadCopyPreview(prisma: PrismaService, user: JwtPayload, id: string): Promise<PayoutCopyPreview> {
  const b = await build(prisma, user, id);
  return toPreview(b, await rowStates(prisma, b.rec, b.rows));
}

/**
 * GET …/payout-downloads/:id/file — the copy itself, built with the SAME builder as the original download
 * (generatePayoutFileBuffer). Changes NO payout, download or status — the only write is the audit row naming who
 * took the copy. Refused (409, with the fresh preview) without the acknowledgement the CURRENT state needs.
 */
export async function payoutDownloadCopyFile(
  prisma: PrismaService,
  user: JwtPayload,
  id: string,
  ack: PayoutCopyAckFlags = {},
): Promise<{ buffer: Buffer; fileName: string; preview: PayoutCopyPreview }> {
  const b = await build(prisma, user, id);
  if (b.rows.length === 0) {
    throw new BadRequestException(
      `${b.rec.downloadCode} has no bank file to copy — every payout in it was fully withheld as TDS (or none is linked to it any more).`,
    );
  }
  const states = await rowStates(prisma, b.rec, b.rows);
  const preview = toPreview(b, states);
  if (preview.blocked) {
    throw new ConflictException({
      message:
        `No copy was made — the rebuilt ${b.rec.downloadCode} totals MORE than the original file ` +
        `(${inr(preview.totalPaise)} vs ${inr(preview.originalTotalPaise)}), so it cannot be a true copy. ` +
        'Contact Gifsy tech for the original file.',
      details: { preview, code: 'COPY_BLOCKED' },
    });
  }
  // Only the acknowledgement the CURRENT state needs counts. Any OTHER flag set → ACK_MISMATCH (the operator must have
  // confirmed exactly the wording that applies — never "tick everything"). Missing → ACK_REQUIRED (with the fresh
  // preview: usually the statuses changed since the preview the operator confirmed).
  const extra = ACK_FLAGS.filter((f) => f !== preview.requiredAck && ack[f] === true);
  const hasRequired = ack[preview.requiredAck] === true;
  if (extra.length > 0 || !hasRequired) {
    // The copy-specific wording of what IS needed (when the needed one is missing — usually the statuses changed
    // since the preview the operator confirmed, and the fresh preview rides along).
    const needed =
      preview.requiredAck === 'acknowledgeChanged'
        ? `No copy was made. ${preview.caseNote} Check the counts and confirm again.`
        : preview.requiredAck === 'acknowledgeRecordOnly'
          ? 'No copy was made — confirm you will use this rebuilt copy only to record bank results (UTRs) and will NOT send it to the bank. If this option is not shown, reload the page.'
          : 'No copy was made — confirm you checked with finance that the original file was NOT uploaded to the bank.';
    throw new ConflictException({
      message: hasRequired
        ? 'No copy was made — a confirmation that does not apply to this copy was also sent (only the one shown for this ' +
          'copy may be ticked). Reload the page and confirm again.'
        : needed,
      details: { preview, code: extra.length > 0 ? 'ACK_MISMATCH' : 'ACK_REQUIRED' },
    });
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
    totalAmount: preview.totalPaise / 100,
    bankSnapshots: [],
    rows: b.rows,
  };
  const buffer = generatePayoutFileBuffer(
    batch,
    preview.marked ? { title: markedCopyTitle(b.rec.downloadCode, preview.changed.total === 0 && !preview.incomplete), statusNow: states.map((s) => STATUS_NOW[s]) } : undefined,
    // Owner 2027-01-01: the unmarked rebuilt copy carries a human "RECORD COPY" label (not the machine COPY prefix).
    preview.rebuiltUnmarked ? { title: recordCopyTitle(batch) } : {},
  );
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
        marked: preview.marked,
        // Owner 2027-01-01: say plainly when this was an UNMARKED rebuilt copy (usable to upload UTRs).
        copyKind: preview.rebuiltUnmarked
          ? 'REBUILT_UNMARKED'
          : `${preview.source}_${preview.marked ? 'MARKED' : 'UNMARKED'}`,
        rebuiltUnmarked: preview.rebuiltUnmarked,
        acknowledged: preview.requiredAck,
        rowCount: preview.rowCount,
        totalPaise: preview.totalPaise,
        originalTotalPaise: preview.originalTotalPaise,
        originalRowCount: preview.originalRowCount,
        // The rows this usable rebuilt copy handed out (same shape as the file snapshot — no personal data), so what the
        // UTR upload later applied can be traced to exactly this file.
        ...(preview.rebuiltUnmarked
          ? { rows: b.rows.map((r) => ({ outletId: r.outletId, entryIds: r.entryIds ?? [], amountPaise: paiseOf(r.amount) })) }
          : {}),
        incomplete: preview.incomplete,
        changed: preview.changed,
      })) as Prisma.InputJsonValue,
    },
  });
  return { buffer, fileName: preview.fileName, preview };
}

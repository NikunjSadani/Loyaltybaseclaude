/**
 * Points Compute Engine — PAY A PERIOD ONCE, STRICT (owner decisions 2026-12-02, platform-wide).
 *
 * An outlet withheld by the KYC gate is NOT paid for that period, ever (no catch-up), and a period is paid ONCE: after
 * the first money RELEASE the period is LOCKED for that kind of award — no remainder / top-up / corrected run, until a
 * Gifsy admin voids the earlier release. The engine's three release paths:
 *
 *   directCredit  — an in-portal credit batch (CreditBatch with the engine's sourceKind for the run's period)  ┐ POINTS
 *   creditUpload  — the credit-upload file (the operator uploads it through Credits & Payouts)                ┘
 *   payoutReport  — the payout report (the client pays from it offline)                                         PAYOUT
 *
 * Rules:
 *   - A release is allowed ONLY from an UNFILTERED run (no programme / KPI filter) — a filtered run can be previewed and
 *     its review report downloaded, never released (400, UNFILTERED_ONLY_MESSAGE).
 *   - A release that PAYS something is REFUSED (409) when a LIVE earlier release of the same award class (POINTS: file or
 *     in-portal credit; PAYOUT: payout report) exists for the period — except the IDENTICAL release (same path + same
 *     run key: a re-download of the same file, an idempotent re-commit). The message names the earlier release, its
 *     date and who ("Gifsy team" for Gifsy staff when a client admin is looking), and what to do.
 *   - A run that pays NOTHING on a path (e.g. every payout row withheld for KYC) is never refused and never recorded:
 *     nothing was paid, so nothing is locked and nothing is "lost" — the file is only for reading the reasons.
 *
 * Every release that pays is recorded (AuditLog `POINTS_ENGINE_RELEASE`, entityId `<clientId>:<run period>`) with the
 * (outlet × credit field) pairs it PAID and the pairs it WITHHELD for KYC. Engine batches made before this ledger are
 * read straight from CreditBatch (their rows = the paid pairs).
 *
 * A release stops being LIVE only when it provably paid nothing:
 *   - creditUpload / payoutReport: a GIFSY ADMIN voids it with a reason ("not used for payment") — refused while any
 *     credit batch of the credit month (any status) still holds one of its paid pairs (not reversed in full); audited.
 *     A void frees the period AND its withheld pairs (void = nothing was released). A file whose build FAILED is voided
 *     automatically (no file reached anyone).
 *   - directCredit: the batch is reversed IN FULL — every paid (outlet × field) covered by approved reversals NET of any
 *     shortfall settled off-platform (approvedPaise − shortfallPaise). A PENDING_CONFIRM batch stays live.
 *
 * Concurrency: check + record + void run under the SAME per-(tenant, credit month) advisory lock createBatch takes.
 *
 * PENDING until the file exists (audit H3): a file release made by a background build is recorded PENDING (it blocks
 * other releases at once, so two builds can never both pay) and becomes LIVE only when the Downloads worker marks the
 * file READY (kind `onReady` → a `POINTS_ENGINE_RELEASE_READY` row). Until then its state is read from the
 * ExportRequest: READY / EXPIRED → LIVE; FAILED → FAILED (never locks); QUEUED / RUNNING with no sign of life for
 * PENDING_STALE_MINUTES → FAILED (crash / stuck); row gone without a READY row → LIVE (conservative — voidable).
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { QUARTER_BATCH_SOURCE_PREFIX, parseQuarter, shortMonthLabel } from './points-engine.quarter';
import type { ComputePreview, ComputeReleasesView, ReleaseRoute } from './points-compute.types';

export const RELEASE_ENTITY = 'POINTS_ENGINE_RELEASE';
export const RELEASE_VOID_ENTITY = 'POINTS_ENGINE_RELEASE_VOID';
/** entityId = the ExportRequest id whose file became READY — turns its PENDING release LIVE (durable). */
export const RELEASE_READY_ENTITY = 'POINTS_ENGINE_RELEASE_READY';
/** A PENDING release whose build shows no sign of life (heartbeat / start / request) for this long never locks. */
export const PENDING_STALE_MINUTES = 30;
/** entityId = a release id; one row per IDENTICAL re-download of that release's file (its export request id). */
export const RELEASE_REDOWNLOAD_ENTITY = 'POINTS_ENGINE_RELEASE_REDOWNLOAD';
/** The export kinds that produce each release path's file (a void withdraws every one of them for the period). */
export const RELEASE_EXPORT_KINDS: Record<'creditUpload' | 'payoutReport', string[]> = {
  creditUpload: ['points-credit-upload'],
  payoutReport: ['points-payout-report', 'points-payout-tracker'],
};
export const STALE_BUILD_VOID_REASON = 'The file build stopped responding — no file was produced, so nothing was paid.';
/** A payment build that never STARTED (still queued) for PENDING_STALE_MINUTES — same money outcome, plainer words. */
export const STALE_QUEUED_VOID_REASON = 'The file was still waiting in the queue — request it again. Nothing was paid.';
/** CreditBatch.sourceKind of a monthly direct-credit batch (= PointsComputeService's POINTS_ENGINE_SOURCE). */
const MONTHLY_BATCH_KIND = 'POINTS_ENGINE';
/** Void reason length bounds (a real sentence, never "x"; never a novel). */
export const VOID_REASON_MIN = 10;
export const VOID_REASON_MAX = 500;
/** Reason a filtered run can never release money (shown on the page AND returned as the 400). */
export const UNFILTERED_ONLY_MESSAGE = 'To pay a period, run it for all programmes and KPIs at once — a period is paid only once.';
/** Who a Gifsy staff actor is, to a client admin. */
export const GIFSY_TEAM = 'Gifsy team';
/** Reason written when a file build failed after its release was recorded (no file reached anyone). */
export const BUILD_FAILED_VOID_REASON = 'The file build failed — no file was produced, so nothing was paid.';

type ReleaseDb = Pick<Prisma.TransactionClient, 'auditLog' | 'creditBatch' | 'creditReversal' | 'user' | 'exportRequest' | 'walletTransaction'>;

const SEP = '\t';
const pairOf = (outletCode: string, fieldId: string) => `${outletCode}${SEP}${fieldId}`;
const outletOfPair = (p: string) => p.slice(0, p.indexOf(SEP));
const fieldOfPair = (p: string) => p.slice(p.indexOf(SEP) + 1);

const isGifsyRole = (role: string | null | undefined) => role === 'GIFSY_ADMIN' || role === 'GIFSY_STAFF';
const classOf = (route: ReleaseRoute): 'POINTS' | 'PAYOUT' => (route === 'payoutReport' ? 'PAYOUT' : 'POINTS');

/** The (outlet × field) pairs a run would PAY and WITHHOLD on one path, with the field names it knows. */
export interface RunRelease {
  paid: Set<string>;
  withheld: Set<string>;
  fieldNames: Record<string, string>;
  /**
   * Returns exceeded sales (owner 2026-12-22, "one credit file per month"): set ONLY for a run of a tenant that allows
   * negative rate points — the signed NET points per (outlet × field) on the points paths, recorded on the release so a
   * later different run is refused with the exact outlets that changed. Absent for every other tenant (unchanged).
   */
  amounts?: Map<string, number>;
  /** The DEDUCTION pairs a credit-upload file carries (also in `paid`) — only when it carries any. */
  deducted?: Set<string>;
}

/** Points paths (credit-upload file + in-portal credit) carry POINTS rows; the payout report carries PAYOUT rows. */
export function runReleaseOf(preview: ComputePreview, route: ReleaseRoute): RunRelease {
  const payout = route === 'payoutReport';
  const paid = new Set<string>();
  const withheld = new Set<string>();
  const fieldNames: Record<string, string> = {};
  // Returns (2026-12-22): only a run of a tenant that allows negative rate points can carry deductions / amounts.
  const tracksAmounts = !payout && preview.allowNegativeRatePoints === true;
  const amounts = new Map<string, number>();
  const deducted = new Set<string>();
  for (const r of preview.rows) {
    if (!r.fieldId || (r.awardType === 'PAYOUT') !== payout) continue;
    const pair = pairOf(r.outletCode, r.fieldId);
    const amount = payout ? r.payoutRupees ?? 0 : r.points ?? 0;
    // The credit-upload FILE carries the run's deduction rows (negative points) together with its credits — one file per
    // month. In-portal credit never carries them (a run with deductions is refused there).
    const isDeduction = r.status === 'OK' && route === 'creditUpload' && amount < 0;
    if (tracksAmounts && r.status === 'OK' && amount !== 0) amounts.set(pair, (amounts.get(pair) ?? 0) + amount);
    if (r.status === 'OK' && (amount > 0 || isDeduction)) {
      paid.add(pair);
      if (isDeduction) deducted.add(pair);
    } else if (r.status === 'SKIP' && r.skipKind === 'KYC_NOT_APPROVED') withheld.add(pair);
    else continue;
    if (r.fieldName) fieldNames[r.fieldId] = r.fieldName;
  }
  return { paid, withheld, fieldNames, ...(tracksAmounts ? { amounts } : {}), ...(deducted.size ? { deducted } : {}) };
}

/** The run's key on a path: sourceKey for the points paths, payoutKey for the payout report. */
export const runKeyOf = (preview: ComputePreview, route: ReleaseRoute) => (route === 'payoutReport' ? preview.payoutKey : preview.sourceKey);

/** Strict: money is released only from an UNFILTERED run (400 otherwise, with the page's own words). */
export function assertUnfilteredRun(filter: { program?: string | null; kpiCode?: string | null } | undefined): void {
  if ((filter?.program ?? '').trim() || (filter?.kpiCode ?? '').trim()) throw new BadRequestException(UNFILTERED_ONLY_MESSAGE);
}

/** The month a run's batches are filed under, and the batches' sourceKind. */
function batchScope(period: string): { creditPeriod: string; batchKind: string } {
  const q = parseQuarter(period);
  return q ? { creditPeriod: q.creditPeriod, batchKind: `${QUARTER_BATCH_SOURCE_PREFIX}${q.key}` } : { creditPeriod: period, batchKind: MONTHLY_BATCH_KIND };
}

/** 'YYYY-MM' shifted by n months. */
function shiftMonth(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

/** The run period in words ("Nov 2026" / "Oct–Dec 2026"). */
export function periodWords(period: string): string {
  return parseQuarter(period)?.label ?? shortMonthLabel(period);
}

export interface PriorRelease {
  id: string;
  /** Signed net points per pair it released — batches: their rows; files: recorded for opted-in tenants. Absent = unknown. */
  amounts?: Map<string, number>;
  /** A credit-upload file that carried deduction rows (its deduction pairs). */
  deducted?: Set<string>;
  route: ReleaseRoute;
  key: string;
  at: Date;
  byName: string | null;
  batchCode?: string;
  batchStatus?: string;
  paid: Set<string>;
  withheld: Set<string>;
  fieldNames: Record<string, string>;
  /** LIVE / PENDING lock the period; VOIDED / REVERSED / FAILED never do. */
  state: 'LIVE' | 'PENDING' | 'VOIDED' | 'REVERSED' | 'FAILED';
  voidReason?: string;
  /** The client's own format name when the file was the client-format payout report ("Bajaj"). */
  formatName?: string;
  exportRequestId?: string;
  /** PENDING whose build shows no sign of life — read as FAILED; a lock-held check fails + voids it (audit MED-3). */
  staleBuild?: boolean;
  /** Why it is stale: never started (still queued) vs stopped responding (L-b). */
  staleReason?: string;
  /** The stale files (own + linked) — set only when NONE of the release's files is ready or alive (round 6 MED-1). */
  staleRequestIds?: string[];
  /** Every file of a PENDING release (own + linked) — re-read by a lock-held stale check (round 7). */
  fileRequestIds?: string[];
}

interface ReleaseMeta {
  /** Opted-in tenants only (2026-12-22): signed net points per field → outlet. */
  amounts?: Record<string, Record<string, number>>;
  /** Only when the file carried deduction rows: its deduction pairs by field. */
  deducted?: Record<string, string[]>;
  clientId?: string;
  period?: string;
  route?: ReleaseRoute;
  key?: string;
  paid?: Record<string, string[]>;
  withheld?: Record<string, string[]>;
  fieldNames?: Record<string, string>;
  batchId?: string;
  batchCode?: string;
  /** true = recorded by a background build: LIVE only once its file is READY. */
  pending?: boolean;
  exportRequestId?: string;
  formatName?: string;
}

const toPairs = (byField: Record<string, string[]> | undefined): Set<string> => {
  const out = new Set<string>();
  for (const [f, codes] of Object.entries(byField ?? {})) for (const c of Array.isArray(codes) ? codes : []) out.add(pairOf(String(c), f));
  return out;
};
const amountsOf = (byF: Record<string, Record<string, number>>): Map<string, number> => {
  const out = new Map<string, number>();
  for (const [f, m] of Object.entries(byF ?? {})) for (const [o, v] of Object.entries(m ?? {})) if (typeof v === 'number') out.set(pairOf(o, f), v);
  return out;
};
const amountsByField = (m: Map<string, number>): Record<string, Record<string, number>> => {
  const out: Record<string, Record<string, number>> = {};
  for (const [p, v] of [...m].sort(([a], [b]) => a.localeCompare(b))) (out[fieldOfPair(p)] ??= {})[outletOfPair(p)] = v;
  return out;
};
const byField = (pairs: Set<string>): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const p of [...pairs].sort()) (out[fieldOfPair(p)] ??= []).push(outletOfPair(p));
  return out;
};

/** The (outlet × field) pairs a batch DEDUCTS from (rows with amount < 0 — uploaded deductions). */
function batchDeductionPairs(rows: unknown): Set<string> {
  const out = new Set<string>();
  for (const row of Array.isArray(rows) ? (rows as Array<{ outletId?: unknown; fieldId?: unknown; amount?: unknown }>) : []) {
    if (typeof row?.amount === 'number' && row.amount < 0 && typeof row?.outletId === 'string' && typeof row?.fieldId === 'string') {
      out.add(pairOf(row.outletId, row.fieldId));
    }
  }
  return out;
}

/** Per (batch, outlet × field): the amount the rows put there (> 0 only) — the batch's paid pairs. */
function batchAmounts(rows: unknown): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of Array.isArray(rows) ? (rows as Array<{ outletId?: unknown; fieldId?: unknown; amount?: unknown }>) : []) {
    const amt = typeof row?.amount === 'number' ? row.amount : 0;
    if (amt <= 0 || typeof row?.outletId !== 'string' || typeof row?.fieldId !== 'string') continue;
    const pair = pairOf(row.outletId, row.fieldId);
    out.set(pair, (out.get(pair) ?? 0) + amt);
  }
  return out;
}

/**
 * NET reversed per (batch, outlet × field): approved reversals minus any shortfall settled off-platform (audit M1 — a
 * reversal approved with a shortfall did NOT take the money back, so it does not free the period). One query.
 */
async function netReversed(db: Pick<ReleaseDb, 'creditReversal'>, clientId: string, batchIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (batchIds.length === 0) return out;
  const reversals = (await db.creditReversal.findMany({
    where: { clientId, batchId: { in: batchIds }, status: { in: ['APPROVED', 'PARTIAL'] } },
    select: { batchId: true, outletId: true, fieldId: true, approvedPaise: true, shortfallPaise: true },
  })) as Array<{ batchId: string; outletId: string; fieldId: string; approvedPaise: bigint | null; shortfallPaise: bigint | null }>;
  for (const r of reversals ?? []) {
    const k = `${r.batchId}${SEP}${pairOf(r.outletId, r.fieldId)}`;
    const net = Number(r.approvedPaise ?? 0n) - Number(r.shortfallPaise ?? 0n);
    out.set(k, (out.get(k) ?? 0) + Math.max(0, net));
  }
  return out;
}

/** The pairs of a batch still paid (not reversed in full, net of shortfall). A pending batch is never reversed. */
function stillPaid(batch: { id: string; status: unknown; rows: unknown }, net: Map<string, number>): Set<string> {
  const amounts = batchAmounts(batch.rows);
  if (batch.status === 'PENDING_CONFIRM') return new Set(amounts.keys());
  return new Set([...amounts].filter(([pair, amt]) => (net.get(`${batch.id}${SEP}${pair}`) ?? 0) < amt).map(([pair]) => pair));
}

/** WalletTransaction.metadata.kind of an upload deduction (= WalletService UPLOAD_DEDUCTION_KIND). */
const UPLOAD_DEDUCTION_TX_KIND = 'UPLOAD_DEDUCTION';

/**
 * WALLET TRUTH for upload deductions (round-7 audit): per confirmed batch, the (outlet × field) pairs the wallet ACTUALLY
 * deducted at confirm (a row skipped at confirm has no wallet row) — `applied` — and the ones still in effect after
 * approved give-backs ("Undo deduction" = CREDIT_REVERSAL rows pointing at the deduction) — `inEffect`. The same source
 * the undo limit uses (WalletService.findUploadDeductions). Two reads; only called when a file carried deductions.
 */
async function walletDeductions(
  db: Pick<ReleaseDb, 'walletTransaction'>,
  batchIds: string[],
): Promise<{ applied: Map<string, Set<string>>; inEffect: Map<string, Set<string>> }> {
  const applied = new Map<string, Set<string>>();
  const inEffect = new Map<string, Set<string>>();
  if (batchIds.length === 0) return { applied, inEffect };
  const rows = ((await db.walletTransaction.findMany({
    where: {
      transactionType: 'DEBIT_ADJUSTMENT',
      referenceType: 'CREDIT_BATCH',
      referenceId: { in: batchIds },
      metadata: { path: ['kind'], equals: UPLOAD_DEDUCTION_TX_KIND },
    },
    select: { id: true, referenceId: true, points: true, metadata: true },
  })) ?? []) as Array<{ id: string; referenceId: string | null; points: number; metadata: unknown }>;
  if (rows.length === 0) return { applied, inEffect };
  const back = new Map<string, number>();
  const undo = ((await db.walletTransaction.findMany({
    where: { reversedCreditTxId: { in: rows.map((r) => r.id) }, transactionType: 'CREDIT_REVERSAL' },
    select: { reversedCreditTxId: true, points: true },
  })) ?? []) as Array<{ reversedCreditTxId: string | null; points: number }>;
  for (const u of undo) if (u.reversedCreditTxId) back.set(u.reversedCreditTxId, (back.get(u.reversedCreditTxId) ?? 0) + u.points);
  const left = new Map<string, number>(); // batch \t pair → points still deducted
  for (const r of rows) {
    const m = (r.metadata ?? {}) as Record<string, unknown>;
    if (!r.referenceId || m.kind !== UPLOAD_DEDUCTION_TX_KIND || typeof m.outletCode !== 'string' || typeof m.fieldId !== 'string') continue;
    const pair = pairOf(m.outletCode, m.fieldId);
    let a = applied.get(r.referenceId);
    if (!a) applied.set(r.referenceId, (a = new Set()));
    a.add(pair);
    const k = `${r.referenceId}${SEP}${pair}`;
    left.set(k, (left.get(k) ?? 0) + Math.abs(r.points) - (back.get(r.id) ?? 0));
  }
  for (const [k, pts] of left) {
    if (pts <= 0) continue;
    const batchId = k.slice(0, k.indexOf(SEP));
    let e = inEffect.get(batchId);
    if (!e) inEffect.set(batchId, (e = new Set()));
    e.add(k.slice(k.indexOf(SEP) + 1));
  }
  return { applied, inEffect };
}

/**
 * The DEDUCTION pairs of a batch still in effect: a PENDING batch → its negative rows (confirming it would deduct them);
 * a confirmed one → what the wallet still deducts for it (round-7: never the batch rows — a row skipped at confirm deducted
 * nothing, and give-backs net out).
 */
function stillDeducted(batch: { id: string; status: unknown; rows: unknown }, wallet: Map<string, Set<string>>): Set<string> {
  if (batch.status === 'PENDING_CONFIRM') return batchDeductionPairs(batch.rows);
  return wallet.get(batch.id) ?? new Set();
}

/**
 * Every release of the run's period (recorded + engine batches), each with its live state. Tenant-scoped. `viewer` =
 * the person who will read the names: a non-Gifsy viewer sees Gifsy staff as "Gifsy team" (audit L3).
 */
export async function loadPriorReleases(db: ReleaseDb, clientId: string, period: string, viewer?: Pick<JwtPayload, 'role'>): Promise<PriorRelease[]> {
  const { creditPeriod, batchKind } = batchScope(period);
  const [recs, batches] = await Promise.all([
    db.auditLog.findMany({
      where: { entityType: RELEASE_ENTITY, entityId: `${clientId}:${period}` },
      select: { id: true, actorId: true, createdAt: true, metadata: true },
      orderBy: { createdAt: 'asc' },
    }),
    db.creditBatch.findMany({
      where: { clientId, period: creditPeriod, sourceKind: batchKind },
      select: { id: true, batchCode: true, status: true, uploadedBy: true, createdAt: true, rows: true, sourceKey: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const records = (recs ?? []).filter((r) => (r.metadata as ReleaseMeta | null)?.clientId === clientId);
  const ids = records.map((r) => r.id);
  const confirmedIds = (batches ?? []).filter((b) => b.status !== 'PENDING_CONFIRM').map((b) => b.id);
  const [voids, net] = await Promise.all([
    ids.length
      ? db.auditLog.findMany({ where: { entityType: RELEASE_VOID_ENTITY, entityId: { in: ids } }, select: { entityId: true, metadata: true } })
      : Promise.resolve([]),
    netReversed(db, clientId, confirmedIds),
  ]);
  // PENDING file releases: the state of ALL their files decides — the OWN request and every LINKED identical
  // re-download (round 6 MED-1). One query each, only when there are any.
  const pendingRecs = records.filter((r) => {
    const m = r.metadata as ReleaseMeta | null;
    return !!m?.pending && !!m.exportRequestId;
  });
  const linkRows = pendingRecs.length
    ? ((await db.auditLog.findMany({
        where: { entityType: RELEASE_REDOWNLOAD_ENTITY, entityId: { in: pendingRecs.map((r) => r.id) } },
        select: { entityId: true, metadata: true },
      })) ?? [])
    : [];
  const requestsOf = new Map<string, string[]>();
  for (const r of pendingRecs) requestsOf.set(r.id, [(r.metadata as ReleaseMeta).exportRequestId as string]);
  for (const l of linkRows as Array<{ entityId: string; metadata: unknown }>) {
    const id = (l.metadata as { exportRequestId?: unknown } | null)?.exportRequestId;
    const list = requestsOf.get(l.entityId);
    if (list && typeof id === 'string' && !list.includes(id)) list.push(id);
  }
  const allReqIds = [...new Set([...requestsOf.values()].flat())];
  const [readyRows, reqRows] = allReqIds.length
    ? await Promise.all([
        db.auditLog.findMany({ where: { entityType: RELEASE_READY_ENTITY, entityId: { in: allReqIds } }, select: { entityId: true } }),
        db.exportRequest.findMany({
          where: { id: { in: allReqIds }, clientId },
          select: { id: true, status: true, createdAt: true, startedAt: true, heartbeatAt: true },
        }),
      ])
    : [[], []];
  const readyIds = new Set((readyRows ?? []).map((r) => r.entityId));
  const reqById = new Map((reqRows ?? []).map((r) => [r.id, r]));
  const staleBefore = Date.now() - PENDING_STALE_MINUTES * 60_000;
  /** One file's state: READY (or gone — conservative), ALIVE (queued / running, fresh), STALE, FAILED. */
  const fileState = (id: string): 'READY' | 'ALIVE' | 'STALE' | 'FAILED' => {
    if (readyIds.has(id)) return 'READY';
    const req = reqById.get(id);
    if (!req) return 'READY'; // purged / unknown — conservative (a Gifsy admin can void it)
    if (req.status === 'READY' || req.status === 'EXPIRED') return 'READY';
    if (req.status === 'FAILED') return 'FAILED';
    return (req.heartbeatAt ?? req.startedAt ?? req.createdAt).getTime() < staleBefore ? 'STALE' : 'ALIVE';
  };
  /** LIVE if ANY file is ready; PENDING if any is still being prepared; FAILED only when every one failed / is stale. */
  const releaseFiles = (recId: string) => (requestsOf.get(recId) ?? []).map((id) => ({ id, state: fileState(id) }));
  const pendingState = (recId: string, m: ReleaseMeta): PriorRelease['state'] => {
    if (!m.pending || !m.exportRequestId) return 'LIVE';
    const files = releaseFiles(recId);
    if (files.some((f) => f.state === 'READY')) return 'LIVE';
    if (files.some((f) => f.state === 'ALIVE')) return 'PENDING';
    return 'FAILED';
  };
  /** The stale files of a release whose files are ALL failed / stale (none ready, none alive) — else none. */
  const staleFilesOf = (recId: string, m: ReleaseMeta): Array<{ id: string; queued: boolean }> => {
    if (!m.pending || !m.exportRequestId) return [];
    const files = releaseFiles(recId);
    if (files.some((f) => f.state === 'READY' || f.state === 'ALIVE')) return [];
    return files
      .filter((f) => f.state === 'STALE')
      .map((f) => {
        const req = reqById.get(f.id);
        return { id: f.id, queued: req?.status === 'QUEUED' && !req.startedAt };
      });
  };
  const voidBy = new Map<string, string>(
    ((voids ?? []) as Array<{ entityId: string; metadata: unknown }>).map((v) => [v.entityId, String((v.metadata as { reason?: unknown } | null)?.reason ?? '')]),
  );
  const actorIds = [...new Set([...records.map((r) => r.actorId), ...(batches ?? []).map((b) => b.uploadedBy)].filter((x): x is string => !!x))];
  const users = actorIds.length ? await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, role: true } }) : [];
  const hideGifsyNames = !isGifsyRole(viewer?.role);
  const nameOf = new Map(
    ((users ?? []) as Array<{ id: string; name: string | null; role?: string | null }>).map((u) => [
      u.id,
      hideGifsyNames && isGifsyRole(u.role) ? GIFSY_TEAM : u.name ?? null,
    ]),
  );

  const out: PriorRelease[] = [];
  const recordByBatch = new Map<string, (typeof records)[number]>();
  for (const r of records) {
    const m = (r.metadata ?? {}) as ReleaseMeta;
    if (m.route === 'directCredit' && m.batchId) {
      recordByBatch.set(m.batchId, r);
      continue; // read together with its batch below
    }
    const voided = voidBy.has(r.id);
    out.push({
      id: r.id,
      route: (m.route ?? 'creditUpload') as ReleaseRoute,
      key: String(m.key ?? ''),
      at: r.createdAt,
      byName: r.actorId ? nameOf.get(r.actorId) ?? null : null,
      paid: toPairs(m.paid),
      withheld: toPairs(m.withheld),
      ...(m.amounts ? { amounts: amountsOf(m.amounts) } : {}),
      ...(m.deducted ? { deducted: toPairs(m.deducted) } : {}),
      fieldNames: m.fieldNames ?? {},
      state: voided ? 'VOIDED' : pendingState(r.id, m),
      ...(voided ? { voidReason: voidBy.get(r.id) } : {}),
      ...(m.formatName ? { formatName: m.formatName } : {}),
      ...(m.exportRequestId ? { exportRequestId: m.exportRequestId } : {}),
      ...(() => {
        const stale = voided ? [] : staleFilesOf(r.id, m);
        return stale.length
          ? {
              staleBuild: true,
              staleRequestIds: stale.map((f) => f.id),
              fileRequestIds: [...(requestsOf.get(r.id) ?? [])],
              staleReason: stale.every((f) => f.queued) ? STALE_QUEUED_VOID_REASON : STALE_BUILD_VOID_REASON,
            }
          : {};
      })(),
    });
  }
  for (const b of batches ?? []) {
    const rec = recordByBatch.get(b.id);
    const m = (rec?.metadata ?? {}) as ReleaseMeta;
    const batchAmt = batchAmounts(b.rows);
    const paid = new Set(batchAmt.keys());
    const fullyReversed = b.status !== 'PENDING_CONFIRM' && paid.size > 0 && stillPaid(b, net).size === 0;
    out.push({
      id: rec?.id ?? `batch:${b.id}`,
      route: 'directCredit',
      key: String(b.sourceKey ?? m.key ?? ''),
      at: b.createdAt,
      byName: nameOf.get(b.uploadedBy) ?? null,
      batchCode: b.batchCode,
      batchStatus: String(b.status),
      paid,
      withheld: toPairs(m.withheld),
      amounts: batchAmt,
      fieldNames: m.fieldNames ?? {},
      state: fullyReversed ? 'REVERSED' : 'LIVE',
    });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * STRICT: the LIVE earlier releases of the same award class that lock the period for this release. Nothing locks a
 * release that pays nothing; the IDENTICAL release (same path + same key) is exempt.
 */
export function findConflicts(priors: PriorRelease[], route: ReleaseRoute, key: string, paysSomething: boolean): PriorRelease[] {
  if (!paysSomething) return [];
  return priors.filter(
    (p) => (p.state === 'LIVE' || p.state === 'PENDING') && classOf(p.route) === classOf(route) && !(p.route === route && p.key === key),
  );
}

const IST: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' };
const ROUTE_WORDS: Record<ReleaseRoute, string> = {
  creditUpload: 'credit-upload file',
  payoutReport: 'payout report',
  directCredit: 'in-portal credit',
};
const BATCH_STATUS_WORDS: Record<string, string> = {
  PENDING_CONFIRM: 'awaiting confirmation',
  CONFIRMED: 'confirmed',
  PARTIALLY_REVERSED: 'partly reversed',
};

/** "the credit-upload file downloaded on 2 Dec 2026 by Priya" / "credit batch CB-2026-11-001 (in-portal credit, …)". */
export function describeRelease(p: PriorRelease): string {
  const when = p.at.toLocaleDateString('en-IN', IST);
  const who = p.byName ? ` by ${p.byName}` : '';
  if (p.route === 'directCredit') {
    return `credit batch ${p.batchCode ?? '(unknown)'} (in-portal credit, created on ${when}${who}, ${BATCH_STATUS_WORDS[p.batchStatus ?? ''] ?? (p.batchStatus ?? '').toLowerCase()})`;
  }
  const what = p.route === 'payoutReport' && p.formatName ? `payout report (${p.formatName} format)` : ROUTE_WORDS[p.route];
  const pending = p.state === 'PENDING' ? ' — still being prepared' : '';
  return `the ${what} prepared on ${when}${who}${pending}`;
}

/** The plain refusal for a release of a locked period (names the earlier release + what to do). */
/**
 * One credit file per month (owner 2026-12-22): in-portal credit can't deduct, so a run with ANY deduction is refused
 * there — "Nov 2026 has 3 deductions (e.g. C −20). In-portal credit can't deduct — download the credit file instead."
 */
export function inPortalDeductionsMessage(period: string, deductions: Array<[string, number]>): string {
  const n = deductions.length;
  const [code, pts] = deductions[0] ?? ['?', 0];
  return (
    `${periodWords(period)} has ${n.toLocaleString('en-IN')} deduction${n === 1 ? '' : 's'} (e.g. ${code} −${Math.abs(pts).toLocaleString('en-IN')}). ` +
    "In-portal credit can't deduct — download the credit file instead."
  );
}

/**
 * Returns exceeded sales (owner 2026-12-22, "one credit file per month"): the refusal for an OPTED-IN tenant's run that
 * differs from the period's earlier live release — names every (outlet × field) that changed, both directions:
 * "<Month>'s points were already released by <file/batch>. Changed since: C (−20 → −30), A (100 → removed), E (new 50).
 * Void the unused file or reverse the batch in full, then download again."
 */
export function changedSinceMessage(conflicts: PriorRelease[], period: string, route: ReleaseRoute, run: RunRelease): string {
  const label = periodWords(period);
  const sign = (n: number) => (n < 0 ? `−${Math.abs(n).toLocaleString('en-IN')}` : n.toLocaleString('en-IN'));
  const fields = new Set<string>();
  const now = run.amounts ?? new Map<string, number>();
  const parts: string[] = [];
  for (const prior of conflicts.slice(0, 3)) {
    let changed: string;
    if (!prior.amounts) {
      changed = "the earlier release's amounts were not recorded";
    } else {
      const pairs = [...new Set([...prior.amounts.keys(), ...now.keys()])].sort();
      for (const p of pairs) fields.add(fieldOfPair(p));
      const name = (p: string) =>
        fields.size > 1 ? `${outletOfPair(p)} · ${run.fieldNames[fieldOfPair(p)] ?? prior.fieldNames[fieldOfPair(p)] ?? fieldOfPair(p)}` : outletOfPair(p);
      const diffs = pairs
        .filter((p) => (prior.amounts!.get(p) ?? 0) !== (now.get(p) ?? 0))
        .map((p) => {
          const was = prior.amounts!.get(p);
          const is = now.get(p);
          return was === undefined ? `${name(p)} (new ${sign(is!)})` : is === undefined ? `${name(p)} (${sign(was)} → removed)` : `${name(p)} (${sign(was)} → ${sign(is)})`;
        });
      changed = diffs.length
        ? `${diffs.slice(0, 10).join(', ')}${diffs.length > 10 ? `, … (+${diffs.length - 10} more)` : ''}`
        : 'no outlet amount changed (the rules or settings behind the run changed)';
    }
    const remedy =
      prior.route === 'directCredit'
        ? prior.batchStatus === 'PENDING_CONFIRM'
          ? 'That batch is not confirmed yet — confirm it (or delete it) in Credits & Payouts; a new run cannot replace it.'
          : 'Reverse that batch in full in Credits & Payouts, then try again.'
        : `Void the unused ${ROUTE_WORDS[prior.route]} (a Gifsy admin, on the Compute page, with a reason) — or, if it was uploaded, reverse that batch in full in Credits & Payouts${
            prior.route === 'creditUpload' ? ' (and undo its deductions)' : ''
          }, then void the file on the Compute page, then download again.`;
    parts.push(`${label}'s points were already released by ${describeRelease(prior)}. Changed since: ${changed}. ${remedy}`);
  }
  if (conflicts.length > 3) parts.push(`(+${conflicts.length - 3} more earlier release${conflicts.length - 3 === 1 ? '' : 's'}.)`);
  return parts.join(' ');
}

export function refusalMessage(conflicts: PriorRelease[], period: string, route: ReleaseRoute, run?: RunRelease): string {
  // Opted-in tenant's run (amounts tracked) on a points path → name exactly what changed (2026-12-22).
  if (run?.amounts && route !== 'payoutReport') return changedSinceMessage(conflicts, period, route, run);
  const label = periodWords(period);
  const parts: string[] = [];
  for (const prior of conflicts.slice(0, 3)) {
    const remedy =
      prior.route !== 'directCredit'
        ? `If that ${ROUTE_WORDS[prior.route]} was not used to pay anyone, a Gifsy admin can void it on the Compute page (with a reason); then run the period again.`
        : prior.batchStatus === 'PENDING_CONFIRM'
          ? 'That batch is not confirmed yet — confirm it in Credits & Payouts to pay this period; a new run cannot replace it.'
          : 'Only a batch reversed in full (every outlet) in Credits & Payouts frees the period.';
    parts.push(`${label} has already been paid by ${describeRelease(prior)}. A period is paid only once, so this ${ROUTE_WORDS[route]} is refused. ${remedy}`);
    const lost = run ? [...run.paid].filter((p) => prior.withheld.has(p)) : [];
    if (lost.length) {
      const codes = [...new Set(lost.map(outletOfPair))].sort();
      parts.push(
        `${codes.length.toLocaleString('en-IN')} outlet${codes.length === 1 ? '' : 's'} of this run (${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ', …' : ''}) ${codes.length === 1 ? 'was' : 'were'} held back for KYC by that release — not paid for ${label}, ever.`,
      );
    }
  }
  if (conflicts.length > 3) parts.push(`(+${conflicts.length - 3} more earlier release${conflicts.length - 3 === 1 ? '' : 's'}.)`);
  return parts.join(' ');
}

/** The advisory lock createBatch takes for (tenant, credit month) — every release / void of a period serialises on it. */
export async function lockReleases(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, clientId: string, period: string): Promise<void> {
  const { creditPeriod } = batchScope(period);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`CBATCH|${clientId}|${creditPeriod}`}, 0))`;
}

/**
 * Refuse (via `refuse(message)`) when releasing `route` of this run is not allowed: a filtered run (400), or a period
 * already locked by an earlier live release of the same award class. Call inside the lock for the authoritative check
 * (and outside it for an early, friendly refusal).
 */
export async function assertNotPaidAgain(
  db: ReleaseDb,
  user: Pick<JwtPayload, 'clientId' | 'role'>,
  preview: ComputePreview,
  route: ReleaseRoute,
  refuse: (message: string) => Error,
  opts: { lockHeld?: boolean } = {},
): Promise<void> {
  assertUnfilteredRun(preview.filter); // strict: never a money release from a filtered run
  const run = runReleaseOf(preview, route);
  if (run.paid.size === 0) return; // pays nothing → nothing to lock or refuse
  const priors = await loadPriorReleases(db, user.clientId, preview.period, user);
  if (opts.lockHeld) await failStaleBuilds(db, user.clientId, priors);
  const conflicts = findConflicts(priors, route, runKeyOf(preview, route), true);
  if (conflicts.length) throw refuse(refusalMessage(conflicts, preview.period, route, run));
}

/**
 * Lock held (audit MED-3): a PENDING release read as FAILED because its build shows no sign of life is made FAILED for
 * real — its export request is failed (so the old worker's late finish can never mark it READY) and the release is
 * voided (so a later sweep of the request row can never turn it LIVE again).
 */
export async function failStaleBuilds(db: ReleaseDb, clientId: string, priors: PriorRelease[]): Promise<void> {
  for (const p of priors) {
    if (!p.staleBuild || !p.staleRequestIds?.length) continue;
    const now = new Date();
    const reason = p.staleReason ?? STALE_BUILD_VOID_REASON;
    // Fail EVERY stale file of the release (own + linked); void only when this check actually failed ALL of them (L-a /
    // round 6 MED-1) — a file that finished or came alive meanwhile keeps the release.
    let failedAll = true;
    for (const id of p.staleRequestIds) {
      const res = await db.exportRequest.updateMany({
        where: { id, clientId, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status: 'FAILED', error: reason, finishedAt: now },
      });
      if (!res || res.count === 0) failedAll = false;
    }
    if (!failedAll) {
      // Round 7: something changed under us — re-read ALL the release's files (own + linked) and decide for real.
      const files = p.fileRequestIds?.length ? p.fileRequestIds : p.staleRequestIds;
      const [readyMark, rows] = await Promise.all([
        db.auditLog.findFirst({ where: { entityType: RELEASE_READY_ENTITY, entityId: { in: files } }, select: { id: true } }),
        db.exportRequest.findMany({
          where: { id: { in: files }, clientId, status: { in: ['READY', 'EXPIRED', 'QUEUED', 'RUNNING'] } },
          select: { id: true, status: true },
        }),
      ]);
      const statuses = ((rows ?? []) as Array<{ status: string }>).map((r) => r.status);
      if (readyMark || statuses.some((st) => st === 'READY' || st === 'EXPIRED')) {
        // LOW-2: a file became ready → the release is LIVE in this transaction (a different file is refused).
        p.state = 'LIVE';
        p.staleBuild = false;
        continue;
      }
      if (statuses.some((st) => st === 'QUEUED' || st === 'RUNNING')) {
        // LOW-2: a file is (again) being prepared → PENDING, still locks the period.
        p.state = 'PENDING';
        p.staleBuild = false;
        continue;
      }
      // LOW-1: nothing ready, nothing alive (e.g. a linked file had already FAILED) → void, so it can never turn LIVE.
    }
    await db.auditLog.create({
      data: {
        action: 'REJECT',
        entityType: RELEASE_VOID_ENTITY,
        entityId: p.id,
        metadata: { clientId, route: p.route, key: p.key, reason, automatic: true },
      },
    });
    p.state = 'VOIDED';
    p.voidReason = reason;
  }
}

/**
 * Record a release (what it paid + what it withheld for KYC). Returns the new record id, or null when nothing was
 * recorded: a release that PAYS NOTHING is never recorded (nothing paid → nothing locked, nothing lost), and the
 * identical release already recorded and live writes no second row (a re-download).
 */
export async function recordRelease(
  db: ReleaseDb,
  user: JwtPayload,
  preview: ComputePreview,
  route: ReleaseRoute,
  extra: {
    batchId?: string;
    batchCode?: string;
    exportRequestId?: string | null;
    /** The release identity when it is not the run key (the client-format file hash). */
    key?: string;
    formatName?: string;
    /** Extra facts kept on the record (e.g. the client-format file's paid totals). */
    detail?: Record<string, unknown>;
  } = {},
): Promise<string | null> {
  const run = runReleaseOf(preview, route);
  if (run.paid.size === 0) return null;
  const key = extra.key ?? runKeyOf(preview, route);
  if (route !== 'directCredit') {
    const priors = await loadPriorReleases(db, user.clientId, preview.period, user);
    const same = priors.find((p) => (p.state === 'LIVE' || p.state === 'PENDING') && p.route === route && p.key === key);
    if (same) {
      // An IDENTICAL re-download: no second release, but its request is linked to the release (a void withdraws it).
      if (extra.exportRequestId) {
        await db.auditLog.create({
          data: {
            action: 'EXPORT',
            entityType: RELEASE_REDOWNLOAD_ENTITY,
            entityId: same.id,
            actorId: user.sub,
            metadata: { clientId: user.clientId, period: preview.period, route, exportRequestId: extra.exportRequestId },
          },
        });
      }
      return null;
    }
  }
  // A background build's file release is PENDING until its file is READY (see the header); an instant one is LIVE.
  const pending = route !== 'directCredit' && !!extra.exportRequestId;
  const created = await db.auditLog.create({
    data: {
      action: 'EXPORT',
      entityType: RELEASE_ENTITY,
      entityId: `${user.clientId}:${preview.period}`,
      actorId: user.sub,
      metadata: {
        clientId: user.clientId,
        period: preview.period,
        route,
        key,
        filter: { program: preview.filter?.program ?? null, kpiCode: preview.filter?.kpiCode ?? null },
        paid: byField(run.paid),
        ...(run.amounts ? { amounts: amountsByField(run.amounts) } : {}),
        ...(run.deducted?.size ? { deducted: byField(run.deducted) } : {}),
        withheld: byField(run.withheld),
        fieldNames: run.fieldNames,
        ...(extra.batchId ? { batchId: extra.batchId } : {}),
        ...(extra.batchCode ? { batchCode: extra.batchCode } : {}),
        ...(extra.exportRequestId ? { exportRequestId: extra.exportRequestId } : {}),
        ...(pending ? { pending: true } : {}),
        ...(extra.formatName ? { formatName: extra.formatName } : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
      } as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  return (created as { id?: string } | null)?.id ?? null;
}

/**
 * The Downloads worker marked a release's file READY (kind `onReady`): its PENDING release becomes LIVE for good.
 * Idempotent (one row per export request). Tenant-checked through the request's own release record.
 */
export async function confirmReleaseReady(db: Pick<ReleaseDb, 'auditLog'>, clientId: string, exportRequestId: string): Promise<void> {
  const mark = async (id: string, via?: string) => {
    const already = await db.auditLog.findFirst({ where: { entityType: RELEASE_READY_ENTITY, entityId: id }, select: { id: true } });
    if (already) return;
    await db.auditLog.create({
      data: { action: 'APPROVE', entityType: RELEASE_READY_ENTITY, entityId: id, metadata: { clientId, exportRequestId: id, ...(via ? { viaLinkedRequest: via } : {}) } },
    });
  };
  await mark(exportRequestId);
  // A LINKED identical re-download reached READY → the release's own request is marked READY too (audit MED-A), so the
  // release reads LIVE and a later failure of its original build can never void it.
  const link = await db.auditLog.findFirst({
    where: { entityType: RELEASE_REDOWNLOAD_ENTITY, metadata: { path: ['exportRequestId'], equals: exportRequestId } },
    select: { entityId: true },
  });
  if (!link) return;
  const parent = await db.auditLog.findFirst({ where: { id: link.entityId, entityType: RELEASE_ENTITY }, select: { metadata: true } });
  const own = (parent?.metadata as ReleaseMeta | null)?.exportRequestId;
  if (own && own !== exportRequestId && (parent?.metadata as ReleaseMeta | null)?.clientId === clientId) await mark(own, exportRequestId);
}

/** The release that OWNS `exportRequestId`, or the one it is LINKED to as an identical re-download (MED-A). */
async function releaseOfRequest(
  db: Pick<ReleaseDb, 'auditLog'>,
  exportRequestId: string,
): Promise<{ id: string; metadata: unknown } | null> {
  const own = await db.auditLog.findFirst({
    where: { entityType: RELEASE_ENTITY, metadata: { path: ['exportRequestId'], equals: exportRequestId } },
    select: { id: true, metadata: true },
  });
  if (own) return own;
  const link = await db.auditLog.findFirst({
    where: { entityType: RELEASE_REDOWNLOAD_ENTITY, metadata: { path: ['exportRequestId'], equals: exportRequestId } },
    select: { entityId: true },
  });
  if (!link) return null;
  return db.auditLog.findFirst({ where: { id: link.entityId, entityType: RELEASE_ENTITY }, select: { id: true, metadata: true } });
}

/**
 * Kind `onFailed` (audit MED-2 / MED-A): the Downloads worker recorded this request FAILED (a real failure — never a
 * stop / requeue or a superseded attempt). The PENDING release it belongs to (as its own build OR as a linked identical
 * re-download) is voided — but ONLY when none of that release's files (own + linked) reached READY or is still being
 * prepared: one ready / live file keeps the release. A voided release never turns LIVE again, even after a purge.
 */
export async function voidFailedBuildRelease(
  run: <T>(fn: (tx: ReleaseDb & Pick<Prisma.TransactionClient, '$executeRaw'>) => Promise<T>) => Promise<T>,
  db: Pick<ReleaseDb, 'auditLog' | 'exportRequest'>,
  user: JwtPayload,
  exportRequestId: string,
): Promise<boolean> {
  const rec = await releaseOfRequest(db, exportRequestId);
  const m = (rec?.metadata ?? null) as ReleaseMeta | null;
  if (!rec || !m || m.clientId !== user.clientId || !m.pending) return false;
  if (await db.auditLog.findFirst({ where: { entityType: RELEASE_VOID_ENTITY, entityId: rec.id }, select: { id: true } })) return false;
  const links = (await db.auditLog.findMany({ where: { entityType: RELEASE_REDOWNLOAD_ENTITY, entityId: rec.id }, select: { metadata: true } })) ?? [];
  const ids = new Set<string>([...(m.exportRequestId ? [m.exportRequestId] : []), exportRequestId]);
  for (const l of links as Array<{ metadata: unknown }>) {
    const id = (l.metadata as { exportRequestId?: unknown } | null)?.exportRequestId;
    if (typeof id === 'string') ids.add(id);
  }
  const ready = await db.auditLog.findFirst({ where: { entityType: RELEASE_READY_ENTITY, entityId: { in: [...ids] } }, select: { id: true } });
  if (ready) return false;
  const alive = await db.exportRequest.findMany({
    where: { id: { in: [...ids] }, clientId: user.clientId, status: { in: ['READY', 'EXPIRED', 'QUEUED', 'RUNNING'] } },
    select: { id: true },
  });
  if ((alive ?? []).length > 0) return false; // a file exists / is still being prepared — it may be used
  await voidRelease(run, user, rec.id, BUILD_FAILED_VOID_REASON, { automatic: true });
  return true;
}

/** The export requests (own + linked re-downloads) of every NON-voided release of the period other than `exceptId`. */
async function requestsOfOtherLiveReleases(
  db: Pick<ReleaseDb, 'auditLog'>,
  clientId: string,
  period: string,
  exceptId: string,
): Promise<Set<string>> {
  const recs = ((await db.auditLog.findMany({
    where: { entityType: RELEASE_ENTITY, entityId: `${clientId}:${period}` },
    select: { id: true, metadata: true },
  })) ?? []) as Array<{ id: string; metadata: unknown }>;
  const others = recs.filter((r) => r.id !== exceptId && (r.metadata as ReleaseMeta | null)?.clientId === clientId);
  if (!others.length) return new Set();
  const ids = others.map((r) => r.id);
  const [voids, links] = await Promise.all([
    db.auditLog.findMany({ where: { entityType: RELEASE_VOID_ENTITY, entityId: { in: ids } }, select: { entityId: true, metadata: true } }),
    db.auditLog.findMany({ where: { entityType: RELEASE_REDOWNLOAD_ENTITY, entityId: { in: ids } }, select: { entityId: true, metadata: true } }),
  ]);
  const voided = new Set(((voids ?? []) as Array<{ entityId: string }>).map((v) => v.entityId));
  const out = new Set<string>();
  for (const r of others) {
    if (voided.has(r.id)) continue;
    const own = (r.metadata as ReleaseMeta | null)?.exportRequestId;
    if (own) out.add(own);
  }
  for (const l of (links ?? []) as Array<{ entityId: string; metadata: unknown }>) {
    const id = (l.metadata as { exportRequestId?: unknown } | null)?.exportRequestId;
    if (!voided.has(l.entityId) && typeof id === 'string') out.add(id);
  }
  return out;
}

/** The facts of a run the panel needs per path (a preview, or the page's own keys + "does it pay" flags). */
export interface RunFacts {
  period: string;
  filtered: boolean;
  /** `deductionRows` = the run's deduction ROWS (outlet, own points) — the in-portal refusal counts and quotes rows. */
  points: { key: string; run: RunRelease; deductionRows?: Array<[string, number]> };
  payout: { key: string; run: RunRelease };
}

export function runFactsOf(preview: ComputePreview): RunFacts {
  return {
    period: preview.period,
    filtered: !!((preview.filter?.program ?? '').trim() || (preview.filter?.kpiCode ?? '').trim()),
    points: { key: preview.sourceKey, run: runReleaseOf(preview, 'creditUpload'), ...deductionRowsOf(preview) },
    payout: { key: preview.payoutKey, run: runReleaseOf(preview, 'payoutReport') },
  };
}

/** The run's deduction ROWS (outlet, own points) — present only when there are any. */
function deductionRowsOf(preview: ComputePreview): { deductionRows?: Array<[string, number]> } {
  const rows = preview.rows
    .filter((r) => r.status === 'OK' && r.awardType !== 'PAYOUT' && typeof r.points === 'number' && r.points < 0)
    .map((r) => [r.outletCode, r.points as number] as [string, number]);
  return rows.length ? { deductionRows: rows } : {};
}

/**
 * Round-6/7 audit: a live deductions-carrying credit file whose deductions were NOT all applied by its upload → loud
 * warning. The upload = EVERY confirmed operator batch of the month holding one of the file's credits or deductions (a
 * split upload — credits in one batch, deductions in another, manual top-ups — is judged as ONE upload); "applied" = what
 * the wallet actually deducted for those batches (a row skipped at confirm counts as NOT applied). No linked batch yet →
 * not uploaded → no warning. Only queried when a live file carried deductions.
 */
async function missingDeductionWarnings(db: ReleaseDb, clientId: string, period: string, priors: PriorRelease[]): Promise<string[]> {
  const files = priors.filter((p) => (p.state === 'LIVE' || p.state === 'PENDING') && p.route === 'creditUpload' && (p.deducted?.size ?? 0) > 0);
  if (files.length === 0) return [];
  const { creditPeriod } = batchScope(period);
  const batches = (((await db.creditBatch.findMany({
    where: { clientId, period: creditPeriod, status: { in: ['CONFIRMED', 'PARTIALLY_REVERSED'] } },
    select: { id: true, batchCode: true, rows: true, sourceKind: true },
  })) ?? []) as Array<{ id: string; batchCode: string; rows: unknown; sourceKind: string | null }>).filter((b) => !b.sourceKind); // engine batches never deduct
  if (batches.length === 0) return [];
  const { applied } = await walletDeductions(db, batches.map((b) => b.id));
  const out: string[] = [];
  for (const f of files) {
    const credits = [...f.paid].filter((x) => !f.deducted!.has(x));
    const linked = batches.filter((b) => {
      const pos = batchAmounts(b.rows);
      const neg = batchDeductionPairs(b.rows);
      return credits.some((x) => pos.has(x)) || [...f.deducted!].some((x) => neg.has(x));
    });
    if (linked.length === 0) continue;
    const done = new Set(linked.flatMap((b) => [...(applied.get(b.id) ?? [])]));
    const missing = [...f.deducted!].filter((x) => !done.has(x)).sort();
    if (missing.length === 0) continue;
    const codes = [...new Set(missing.map(outletOfPair))];
    const names = linked.map((b) => b.batchCode).join(', ');
    out.push(
      `${missing.length.toLocaleString('en-IN')} deduction${missing.length === 1 ? '' : 's'} from ${describeRelease(f)} ${missing.length === 1 ? 'was' : 'were'} not applied by the uploaded batch${linked.length === 1 ? '' : 'es'} ${names} ` +
        `(${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ', …' : ''}). Check whether the upload left out the negative rows or they were skipped at confirm.`,
    );
  }
  return out;
}

/** The preview's "already paid" panel: every release of the period + the exact refusal each money path would get. */
export async function describeReleases(db: ReleaseDb, user: Pick<JwtPayload, 'clientId' | 'role'>, facts: RunFacts): Promise<ComputeReleasesView | undefined> {
  const priors = await loadPriorReleases(db, user.clientId, facts.period, user);
  if (priors.length === 0) return undefined;
  const refused: ComputeReleasesView['refused'] = {};
  for (const route of ['creditUpload', 'directCredit', 'payoutReport'] as const) {
    const { key, run } = route === 'payoutReport' ? facts.payout : facts.points;
    // A stale tab may not send the rows: derive them from the run's own figures (its deduction pairs' net points).
    const dedRows =
      facts.points.deductionRows ??
      (facts.points.run.deducted?.size
        ? [...facts.points.run.deducted].sort().map((p) => [outletOfPair(p), facts.points.run.amounts?.get(p) ?? 0] as [string, number])
        : undefined);
    if (route === 'directCredit' && dedRows?.length) {
      refused.directCredit = inPortalDeductionsMessage(facts.period, dedRows);
      continue;
    }
    const conflicts = findConflicts(priors, route, key, run.paid.size > 0);
    if (conflicts.length) refused[route] = refusalMessage(conflicts, facts.period, route, run);
  }
  const warnings = await missingDeductionWarnings(db, user.clientId, facts.period, priors);
  return {
    items: priors.map((p) => ({
      id: p.id,
      route: p.route,
      what: describeRelease(p),
      at: p.at.toISOString(),
      paidOutlets: new Set([...p.paid].map(outletOfPair)).size,
      withheldOutlets: new Set([...p.withheld].map(outletOfPair)).size,
      state: p.state,
      voidable: (p.state === 'LIVE' || p.state === 'PENDING') && p.route !== 'directCredit' && !p.id.startsWith('batch:'),
      ...(p.voidReason ? { voidReason: p.voidReason } : {}),
      ...(p.formatName ? { formatName: p.formatName } : {}),
    })),
    refused,
    ...(warnings.length ? { warnings } : {}),
  };
}

type VoidDb = ReleaseDb & Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * GIFSY ADMIN: void a credit-upload / payout-report release that was NOT used to pay anyone. Inside the release lock
 * (same as createBatch / exports). Refused while any credit batch of the credit month OR its neighbours (month −1 / +1 —
 * a file can be uploaded under a different month) — any status, any source — still pays one of its OUTLETS on ANY field
 * (not reversed in full, net of shortfall): the file looks uploaded, so that batch must be reversed instead. Frees the
 * period AND its withheld pairs. Its prepared file is withdrawn from the Downloads page (audit M3). Audited.
 */
export async function voidRelease(
  run: <T>(fn: (tx: VoidDb) => Promise<T>) => Promise<T>,
  user: JwtPayload,
  releaseId: string,
  reason: string,
  opts: { automatic?: boolean } = {},
): Promise<{ voided: true }> {
  const why = (reason ?? '').trim();
  if (!opts.automatic && (why.length < VOID_REASON_MIN || why.length > VOID_REASON_MAX)) {
    throw new BadRequestException(`Say why this release was not used for payment (${VOID_REASON_MIN}–${VOID_REASON_MAX} characters).`);
  }
  return run(async (tx) => {
    const rec = await tx.auditLog.findFirst({ where: { id: releaseId, entityType: RELEASE_ENTITY }, select: { id: true, metadata: true } });
    const m = (rec?.metadata ?? null) as ReleaseMeta | null;
    if (!rec || !m || m.clientId !== user.clientId || !m.period) throw new NotFoundException('Release not found for this client.');
    if (m.route === 'directCredit') {
      throw new BadRequestException('An in-portal credit batch cannot be voided here — reverse it in full in Credits & Payouts.');
    }
    await lockReleases(tx, user.clientId, m.period);
    const already = await tx.auditLog.findFirst({ where: { entityType: RELEASE_VOID_ENTITY, entityId: rec.id }, select: { id: true } });
    if (already) throw new BadRequestException('This release is already void.');
    if (!opts.automatic) {
      // The file / report looks USED when a credit batch of its credit month or a neighbour still pays one of its outlets.
      // A credit-upload file: on ANY field. A payout report: only on ITS OWN (payout) fields — a points batch paying the
      // same outlets is not this report being used (audit MED-4).
      const paidPairs = toPairs(m.paid);
      const outlets = new Set([...paidPairs].map(outletOfPair));
      const fields = new Set([...paidPairs].map(fieldOfPair));
      const counts = (pair: string) => outlets.has(outletOfPair(pair)) && (m.route !== 'payoutReport' || fields.has(fieldOfPair(pair)));
      const { creditPeriod } = batchScope(m.period);
      const months = [shiftMonth(creditPeriod, -1), creditPeriod, shiftMonth(creditPeriod, 1)];
      const batches = await tx.creditBatch.findMany({
        // A DISCARDED batch was never credited/deducted and can never be confirmed or reversed — it must not
        // count as "uploaded" (else a discarded upload would block the void forever; integration audit 2026-12-22).
        where: { clientId: user.clientId, period: { in: months }, status: { not: 'DISCARDED' } },
        select: { id: true, batchCode: true, status: true, rows: true, period: true },
        orderBy: { createdAt: 'asc' },
      });
      const net = await netReversed(tx, user.clientId, (batches ?? []).filter((b) => b.status !== 'PENDING_CONFIRM').map((b) => b.id));
      const walletLeft = m.deducted
        ? (await walletDeductions(tx, (batches ?? []).filter((b) => b.status !== 'PENDING_CONFIRM').map((b) => b.id))).inEffect
        : new Map<string, Set<string>>();
      for (const b of batches ?? []) {
        // A file that carried DEDUCTION rows also looks used when a batch holds a negative row of one of its outlets (any
    // field). Every other file keeps the original rule exactly (2026-12-22, audit: never widen it for other tenants).
    // Undone deductions (approved give-backs) no longer count (round-6 audit) — like reversed credits.
    const used = m.deducted ? new Set([...stillPaid(b, net), ...stillDeducted(b, walletLeft)]) : stillPaid(b, net);
    const codes = [...new Set([...used].filter(counts).map(outletOfPair))].sort();
        if (codes.length) {
          const what = m.route === 'payoutReport' ? 'report' : 'file';
          throw new BadRequestException(
            `This ${what} looks uploaded — batch ${b.batchCode} (${shortMonthLabel(String(b.period ?? creditPeriod))}) contains ${codes.length.toLocaleString('en-IN')} of its outlets (${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ', …' : ''}); reverse that batch instead of voiding.`,
          );
        }
      }
    }
    // Withdraw the prepared files (audit M3 / MED-1): its own request, every IDENTICAL re-download linked to it, and —
    // for a manual void — EVERY request of that money kind for the client + period. A READY file expires now (the
    // Downloads page refuses it; the sweep deletes it); a build still queued / running is failed.
    const ids = new Set<string>(m.exportRequestId ? [m.exportRequestId] : []);
    const links = await tx.auditLog.findMany({ where: { entityType: RELEASE_REDOWNLOAD_ENTITY, entityId: rec.id }, select: { metadata: true } });
    for (const l of links ?? []) {
      const id = (l.metadata as { exportRequestId?: unknown } | null)?.exportRequestId;
      if (typeof id === 'string') ids.add(id);
    }
    if (!opts.automatic && (m.route === 'creditUpload' || m.route === 'payoutReport')) {
      // Never touch a request owned by / linked to ANOTHER non-voided release of the period (audit MED-C) — so no other
      // PENDING release can lose its own build here (and none can later turn "phantom LIVE" after a purge — MED-B).
      const protectedIds = await requestsOfOtherLiveReleases(tx, user.clientId, m.period, rec.id);
      const sameKind = await tx.exportRequest.findMany({
        where: { clientId: user.clientId, kind: { in: RELEASE_EXPORT_KINDS[m.route] } },
        select: { id: true, params: true },
      });
      for (const r of sameKind ?? []) {
        if ((r.params as { period?: unknown } | null)?.period === m.period && !protectedIds.has(r.id)) ids.add(r.id);
      }
    }
    if (ids.size) {
      const now = new Date();
      const where = { id: { in: [...ids] }, clientId: user.clientId };
      await tx.exportRequest.updateMany({ where: { ...where, status: 'READY' }, data: { expiresAt: new Date(now.getTime() - 1000) } });
      await tx.exportRequest.updateMany({
        where: { ...where, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status: 'FAILED', error: 'Withdrawn: this payment file was voided.', finishedAt: now },
      });
    }
    await tx.auditLog.create({
      data: {
        action: 'REJECT',
        entityType: RELEASE_VOID_ENTITY,
        entityId: rec.id,
        actorId: user.sub,
        metadata: { clientId: user.clientId, period: m.period, route: m.route ?? null, key: m.key ?? null, reason: why, automatic: !!opts.automatic },
      },
    });
    return { voided: true as const };
  });
}

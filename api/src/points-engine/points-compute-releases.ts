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

import { createHash } from 'crypto';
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

type ReleaseDb = Pick<Prisma.TransactionClient, 'auditLog' | 'creditBatch' | 'creditReversal' | 'user' | 'exportRequest'>;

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
  /** Credit-upload file only: the DEDUCTION pairs it releases (also in `paid`) — pair-level pay-once for deductions. */
  deducted?: Set<string>;
  /** Points paths: Σ of the CREDIT (> 0) rows per pair — compared by the deductions-only follow-up (audit 4ae46fa1 #1). */
  amounts?: Map<string, number>;
  /** Credit-upload file: Σ magnitude of the DEDUCTION rows per pair (round 4 #3 — deduction amounts are compared too). */
  deductedAmounts?: Map<string, number>;
}

/** Points paths (credit-upload file + in-portal credit) carry POINTS rows; the payout report carries PAYOUT rows. */
export function runReleaseOf(preview: ComputePreview, route: ReleaseRoute): RunRelease {
  const payout = route === 'payoutReport';
  const paid = new Set<string>();
  const withheld = new Set<string>();
  const deducted = new Set<string>();
  const amounts = new Map<string, number>();
  const deductedAmounts = new Map<string, number>();
  const fieldNames: Record<string, string> = {};
  for (const r of preview.rows) {
    if (!r.fieldId || (r.awardType === 'PAYOUT') !== payout) continue;
    const pair = pairOf(r.outletCode, r.fieldId);
    const amount = payout ? r.payoutRupees ?? 0 : r.points ?? 0;
    // The credit-upload FILE also releases its DEDUCTION rows (negative points, tenant opt-in 2026-12-21) — a file that
    // only deducts still locks the period (no second deduction file). In-portal credit never carries them.
    // …unless the client's upload deduction switch is OFF (audit I3): then the file does not carry them.
    const isDeduction = r.status === 'OK' && route === 'creditUpload' && amount < 0 && !preview.deductionsNotExportable;
    if (isDeduction) {
      deducted.add(pair);
      deductedAmounts.set(pair, (deductedAmounts.get(pair) ?? 0) - amount);
    }
    if (!payout && r.status === 'OK' && amount > 0) amounts.set(pair, (amounts.get(pair) ?? 0) + amount);
    if (r.status === 'OK' && (amount > 0 || isDeduction)) paid.add(pair);
    else if (r.status === 'SKIP' && r.skipKind === 'KYC_NOT_APPROVED') withheld.add(pair);
    else continue;
    if (r.fieldName) fieldNames[r.fieldId] = r.fieldName;
  }
  return {
    paid,
    withheld,
    fieldNames,
    ...(deducted.size ? { deducted, deductedAmounts } : {}),
    ...(amounts.size ? { amounts } : {}),
  };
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
  route: ReleaseRoute;
  key: string;
  at: Date;
  byName: string | null;
  batchCode?: string;
  batchStatus?: string;
  paid: Set<string>;
  withheld: Set<string>;
  /** The DEDUCTION pairs a credit-upload file released (empty for batches / payout reports). */
  deducted?: Set<string>;
  /** Credit amounts per pair (batches: their rows; files recorded since 2026-12-21). Absent = unknown. */
  amounts?: Map<string, number>;
  /** Deduction magnitudes per pair a credit-upload file released. Absent = unknown. */
  deductedAmounts?: Map<string, number>;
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
  clientId?: string;
  period?: string;
  route?: ReleaseRoute;
  key?: string;
  paid?: Record<string, string[]>;
  withheld?: Record<string, string[]>;
  /** Credit-upload file: the deduction pairs it released (re-audit #2 — pair-level pay-once for deductions). */
  deducted?: Record<string, string[]>;
  /** Points file: credit amount per field → outlet (audit 4ae46fa1 #1). */
  paidAmounts?: Record<string, Record<string, number>>;
  /** Points file: deduction magnitude per field → outlet (round 4 #3). */
  deductedAmounts?: Record<string, Record<string, number>>;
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
      deducted: toPairs(m.deducted),
      ...(m.paidAmounts ? { amounts: amountsOf(m.paidAmounts) } : {}),
      ...(m.deductedAmounts ? { deductedAmounts: amountsOf(m.deductedAmounts) } : {}),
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
      amounts: batchAmt,
      withheld: toPairs(m.withheld),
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
export function findConflicts(
  priors: PriorRelease[],
  route: ReleaseRoute,
  key: string,
  paysSomething: boolean,
  /** The run's pairs on this path — used by a DEDUCTIONS-ONLY credit file (pair-level pay-once, re-audit #2). */
  pairs?: Set<string>,
): PriorRelease[] {
  if (!paysSomething) return [];
  const live = (p: PriorRelease) => (p.state === 'LIVE' || p.state === 'PENDING') && classOf(p.route) === classOf(route);
  // A DEDUCTIONS-ONLY credit file (key "<sourceKey>#deductions") never credits: it is refused only by an earlier release
  // that already DEDUCTED one of its pairs (each deduction is released once) — never by the credits released before it.
  if (route === 'creditUpload' && key.endsWith(DEDUCTIONS_ONLY_SUFFIX)) {
    return priors.filter((p) => live(p) && !(p.route === route && p.key === key) && [...(pairs ?? [])].some((x) => p.deducted?.has(x)));
  }
  return priors.filter(
    (p) =>
      live(p) &&
      !(p.route === route && p.key === key) &&
      // …and a deductions-only file never locks a credit release (it credits nothing — audit 4ae46fa1 #3); a full credit
      // file built after it leaves out the deductions it already released (releasedDeductionsExcluded).
      !isDeductionsOnly(p),
  );
}

// ─── Deductions after an in-portal credit (owner 2026-12-21: direct credit never deducts) ───────────────────────────

/** Suffix of a deductions-only credit file's release key: "<run sourceKey>#deductions". */
export const DEDUCTIONS_ONLY_SUFFIX = '#deductions';
/** Infix of a full credit file's key that leaves out deductions an earlier deductions-only file released. */
export const EXCLUDED_DEDUCTIONS_INFIX = '#excl:';

/** A deductions-only credit-file release (never credits). */
export function isDeductionsOnly(p: Pick<PriorRelease, 'route' | 'key'>): boolean {
  return p.route === 'creditUpload' && p.key.endsWith(DEDUCTIONS_ONLY_SUFFIX);
}

/** The run's preview without the given deduction pairs (they were released before) — the file / key / release follow. */
export function withoutDeductions(preview: ComputePreview, excluded: Set<string>, key: string): ComputePreview {
  return {
    ...preview,
    rows: preview.rows.filter((r) => !(r.status === 'OK' && r.awardType !== 'PAYOUT' && (r.points ?? 0) < 0 && !!r.fieldId && excluded.has(pairOf(r.outletCode, r.fieldId)))),
    sourceKey: key,
  };
}

/** The run's DEDUCTION pairs (OK POINTS rows with points < 0). */
export function deductionPairsOf(preview: ComputePreview): Set<string> {
  return new Set(deductionAmountsOf(preview).keys());
}

/** The run's DEDUCTION magnitude per pair (Σ of OK POINTS rows with points < 0); empty when not exportable (audit I3). */
export function deductionAmountsOf(preview: ComputePreview): Map<string, number> {
  const out = new Map<string, number>();
  if (preview.deductionsNotExportable) return out;
  for (const r of preview.rows) {
    if (r.status === 'OK' && r.awardType !== 'PAYOUT' && r.fieldId && typeof r.points === 'number' && r.points < 0) {
      const pair = pairOf(r.outletCode, r.fieldId);
      out.set(pair, (out.get(pair) ?? 0) - r.points);
    }
  }
  return out;
}

/** What the credit-upload file of a run is (round 4 — the single planner for the file build AND the releases panel). */
export type CreditFilePlan =
  /** The run as it is (the standard pay-once checks then apply, incl. the normal refusal). */
  | { kind: 'NORMAL' }
  /** The full file, leaving out deduction pairs an earlier release already deducted — key "<S>#excl:<hash>". */
  | { kind: 'FULL_EXCL'; key: string; excluded: Set<string> }
  /** Credits already released, unchanged: only the deduction pairs no earlier release deducted — key "<S>#deductions". */
  | { kind: 'DEDUCTIONS_ONLY'; key: string; remaining: Set<string>; after: PriorRelease[] }
  /** A loud refusal (credits / deductions changed since an earlier release, or nothing left to deduct). */
  | { kind: 'REFUSED'; message: string };

const excludedKey = (sourceKey: string, excluded: Set<string>) =>
  `${sourceKey}${EXCLUDED_DEDUCTIONS_INFIX}${createHash('sha256').update([...excluded].sort().join('\n')).digest('hex').slice(0, 16)}`;

/**
 * Plan the credit-upload file of run `S` (round-4 audit — replaces deductionFollowUp / releasedDeductionsExcluded):
 *
 *  1. THIS run already has a LIVE / PENDING credit-upload release (key S, S#excl:…, or S#deductions) → REPRODUCE it
 *     exactly (identical re-download / worker retry): S → NORMAL; S#excl:h → FULL_EXCL with the same excluded pairs
 *     (the run's deductions minus the ones that release deducted); S#deductions → DEDUCTIONS_ONLY with its pairs.
 *  2. Otherwise, against the OTHER live releases of the period:
 *     - deductions are paid once per pair AND amount: a pair another release deducted with the same amount is left
 *       out; with a different / unknown amount → REFUSED ("deductions changed");
 *     - no credit lock (no other live points release except deductions-only files) → NORMAL, or FULL_EXCL when some
 *       deduction pairs were already deducted;
 *     - credit locks: a batch still awaiting confirmation, or a run with no deductions → NORMAL (the standard refusal);
 *       credits changed (a credit pair not in a lock with the same amount, or a deduction pair a lock credited unless
 *       netted with the same credit) → REFUSED; nothing left to deduct → REFUSED; else DEDUCTIONS_ONLY.
 */
export function planCreditFile(
  priors: PriorRelease[],
  run: { sourceKey: string; period: string; credits: Map<string, number>; deductions: Map<string, number> },
): CreditFilePlan {
  const S = run.sourceKey;
  const live = (p: PriorRelease) => p.state === 'LIVE' || p.state === 'PENDING';
  const isOwn = (p: PriorRelease) =>
    p.route === 'creditUpload' && (p.key === S || p.key.startsWith(`${S}${EXCLUDED_DEDUCTIONS_INFIX}`) || p.key === `${S}${DEDUCTIONS_ONLY_SUFFIX}`);
  const others = priors.filter((p) => live(p) && !isOwn(p));
  const locks = others.filter((p) => classOf(p.route) === 'POINTS' && !isDeductionsOnly(p));
  const label = periodWords(run.period);

  // 1. Reproduce this run's own file.
  const own = priors.filter((p) => live(p) && isOwn(p));
  const ownFull = own.find((p) => p.key === S || p.key.startsWith(`${S}${EXCLUDED_DEDUCTIONS_INFIX}`));
  if (ownFull) {
    if (ownFull.key === S) return { kind: 'NORMAL' };
    return { kind: 'FULL_EXCL', key: ownFull.key, excluded: new Set([...run.deductions.keys()].filter((x) => !ownFull.deducted?.has(x))) };
  }
  const ownDed = own.find((p) => p.key === `${S}${DEDUCTIONS_ONLY_SUFFIX}`);
  // This run's deductions-only file is reproduced while the credits it follows are still released; once they are not
  // (the earlier file voided / the batch reversed in full) the full file goes out WITHOUT the deductions it released.
  if (ownDed && locks.length > 0) return { kind: 'DEDUCTIONS_ONLY', key: ownDed.key, remaining: new Set(ownDed.deducted ?? []), after: locks };

  // 2. Deductions — once per pair, same amount (this run's own deductions-only file counts as released).
  const deductedBy = new Map<string, PriorRelease>();
  for (const p of [...others, ...(ownDed ? [ownDed] : [])]) for (const x of p.deducted ?? []) if (!deductedBy.has(x)) deductedBy.set(x, p);
  const already = new Set<string>();
  const changedDed: string[] = [];
  for (const [pair, amt] of run.deductions) {
    const p = deductedBy.get(pair);
    if (!p) continue;
    const v = p.deductedAmounts?.get(pair);
    if (v === amt) already.add(pair);
    else changedDed.push(`${outletOfPair(pair)} deducted ${v === undefined ? '(amount not recorded)' : v.toLocaleString('en-IN')} by ${describeRelease(p)}, now ${Number.isFinite(amt) ? amt.toLocaleString('en-IN') : '?'}`);
  }
  const dedRefusal = (): CreditFilePlan => ({
    kind: 'REFUSED',
    message:
      `${label}'s deductions changed since an earlier credit-upload file (${changedDed.slice(0, 5).join('; ')}${changedDed.length > 5 ? '; …' : ''}). ` +
      'A deduction is released only once — a Gifsy admin must void that file first (if it was not uploaded) or correct the wallet with a manual adjustment; then run the period again.',
  });

  if (locks.length === 0) {
    if (changedDed.length) return dedRefusal();
    return already.size ? { kind: 'FULL_EXCL', key: excludedKey(S, already), excluded: already } : { kind: 'NORMAL' };
  }
  if (run.deductions.size === 0 || locks.some((p) => p.route === 'directCredit' && p.batchStatus === 'PENDING_CONFIRM')) return { kind: 'NORMAL' };

  // Credits must be exactly what the locks already released (audit 4ae46fa1 #1).
  const changed: string[] = [];
  for (const [pair, amt] of run.credits) {
    const holder = locks.find((p) => p.paid.has(pair) && !(p.deducted?.has(pair) && !p.amounts?.has(pair)));
    const v = holder?.amounts?.get(pair);
    if (!holder) changed.push(`${outletOfPair(pair)} not credited before`);
    else if (v === undefined) changed.push(`${outletOfPair(pair)} credited by ${describeRelease(holder)} (amount not recorded)`);
    else if (v !== amt) changed.push(`${outletOfPair(pair)} credited ${v.toLocaleString('en-IN')}, now ${amt.toLocaleString('en-IN')}`);
  }
  for (const pair of run.deductions.keys()) {
    if (run.credits.has(pair)) continue; // a netted pair — its credit was compared above
    const creditedBy = locks.find((p) => p.paid.has(pair) && !(p.deducted?.has(pair)));
    if (creditedBy) changed.push(`${outletOfPair(pair)} was credited by ${describeRelease(creditedBy)} and now has only a deduction`);
  }
  if (changed.length > 0) {
    return {
      kind: 'REFUSED',
      message:
        `${label}'s credits changed since ${locks.map(describeRelease).join('; ')} (${changed.slice(0, 5).join('; ')}${changed.length > 5 ? '; …' : ''}). ` +
        'A deductions-only file is not possible — it would leave those credits out. A Gifsy admin must void that file (or reverse that batch in full in Credits & Payouts) first; then run the period again.',
    };
  }
  if (changedDed.length) return dedRefusal();
  const remaining = new Set([...run.deductions.keys()].filter((x) => !already.has(x)));
  if (remaining.size === 0) {
    const files = [...new Set([...already].map((x) => deductedBy.get(x)!))];
    return {
      kind: 'REFUSED',
      message:
        `Nothing left to deduct for ${label} — every deduction row of this run was already released by ${files.map(describeRelease).join('; ')}. ` +
        'A deduction is released only once; if that file was not used, a Gifsy admin can void it on the Compute page (with a reason).',
    };
  }
  return { kind: 'DEDUCTIONS_ONLY', key: `${S}${DEDUCTIONS_ONLY_SUFFIX}`, remaining, after: locks };
}

/**
 * The deductions-only credit file (re-audit #2): every credit row is left out; only the deduction rows whose pair is in
 * `remaining` stay. Released under "<sourceKey>#deductions". `after` = the earlier releases holding the credits. Pure.
 */
export function deductionsOnlyPreview(preview: ComputePreview, remaining: Set<string>, after: PriorRelease[]): ComputePreview {
  const keep = (r: ComputePreview['rows'][number]) => {
    if (r.status !== 'OK' || r.awardType === 'PAYOUT') return true; // non-crediting rows (never written to the file)
    const pts = r.points ?? 0;
    if (pts < 0) return !!r.fieldId && remaining.has(pairOf(r.outletCode, r.fieldId));
    return false; // credits (and 0 rows) are never repeated
  };
  return {
    ...preview,
    rows: preview.rows.filter(keep),
    totalPoints: 0,
    sourceKey: `${preview.sourceKey}${DEDUCTIONS_ONLY_SUFFIX}`,
    deductionsOnlyAfter: { releasedBy: after.map(describeRelease), rows: remaining.size },
  };
}

/** Build the file's preview from a plan (NORMAL → the run itself). */
export function previewForPlan(preview: ComputePreview, plan: Exclude<CreditFilePlan, { kind: 'REFUSED' }>): ComputePreview {
  if (plan.kind === 'FULL_EXCL') return withoutDeductions(preview, plan.excluded, plan.key);
  if (plan.kind === 'DEDUCTIONS_ONLY') return deductionsOnlyPreview(preview, plan.remaining, plan.after);
  return preview;
}

/** The plan inputs of a preview (credits + exportable deduction magnitudes per pair). */
export function planInputOf(preview: ComputePreview): { sourceKey: string; period: string; credits: Map<string, number>; deductions: Map<string, number> } {
  return {
    sourceKey: preview.sourceKey,
    period: preview.period,
    credits: runReleaseOf(preview, 'creditUpload').amounts ?? new Map(),
    deductions: deductionAmountsOf(preview),
  };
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
export function refusalMessage(conflicts: PriorRelease[], period: string, route: ReleaseRoute, run?: RunRelease): string {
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
  const conflicts = findConflicts(priors, route, runKeyOf(preview, route), true, run.paid);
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
        withheld: byField(run.withheld),
        ...(run.deducted?.size ? { deducted: byField(run.deducted) } : {}),
        ...(run.amounts?.size ? { paidAmounts: amountsByField(run.amounts) } : {}),
        ...(run.deductedAmounts?.size ? { deductedAmounts: amountsByField(run.deductedAmounts) } : {}),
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
  /** `deductions` = the run's deduction pairs (negative points); `deductionAmounts` = their magnitudes. */
  points: { key: string; run: RunRelease; deductions?: Set<string>; deductionAmounts?: Map<string, number> };
  payout: { key: string; run: RunRelease };
}

export function runFactsOf(preview: ComputePreview): RunFacts {
  const deductions = deductionPairsOf(preview);
  const deductionAmounts = deductionAmountsOf(preview);
  return {
    period: preview.period,
    filtered: !!((preview.filter?.program ?? '').trim() || (preview.filter?.kpiCode ?? '').trim()),
    points: { key: preview.sourceKey, run: runReleaseOf(preview, 'creditUpload'), ...(deductions.size ? { deductions, deductionAmounts } : {}) },
    payout: { key: preview.payoutKey, run: runReleaseOf(preview, 'payoutReport') },
  };
}

/** The preview's "already paid" panel: every release of the period + the exact refusal each money path would get. */
export async function describeReleases(db: ReleaseDb, user: Pick<JwtPayload, 'clientId' | 'role'>, facts: RunFacts): Promise<ComputeReleasesView | undefined> {
  const priors = await loadPriorReleases(db, user.clientId, facts.period, user);
  if (priors.length === 0) return undefined;
  const refused: ComputeReleasesView['refused'] = {};
  for (const route of ['creditUpload', 'directCredit', 'payoutReport'] as const) {
    let { key, run } = route === 'payoutReport' ? facts.payout : facts.points;
    // The credit file's plan (round 4): reproduce this run's own file, a full file leaving out deductions released
    // before, the deductions-only follow-up, or a loud refusal — the same planner the file build uses.
    if (route === 'creditUpload') {
      const plan = planCreditFile(priors, {
        sourceKey: key,
        period: facts.period,
        credits: run.amounts ?? new Map(),
        deductions: facts.points.deductionAmounts ?? new Map([...(facts.points.deductions ?? [])].map((x) => [x, Number.NaN])),
      });
      if (plan.kind === 'REFUSED') {
        refused.creditUpload = plan.message;
        continue;
      }
      if (plan.kind === 'FULL_EXCL') {
        key = plan.key;
        run = { ...run, paid: new Set([...run.paid].filter((x) => !plan.excluded.has(x) || (run.amounts?.has(x) ?? false))) };
      } else if (plan.kind === 'DEDUCTIONS_ONLY') {
        key = plan.key;
        run = { ...run, paid: plan.remaining };
      }
    }
    const conflicts = findConflicts(priors, route, key, run.paid.size > 0, run.paid);
    if (conflicts.length) refused[route] = refusalMessage(conflicts, facts.period, route, run);
  }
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
        where: { clientId: user.clientId, period: { in: months } },
        select: { id: true, batchCode: true, status: true, rows: true, period: true },
        orderBy: { createdAt: 'asc' },
      });
      const net = await netReversed(tx, user.clientId, (batches ?? []).filter((b) => b.status !== 'PENDING_CONFIRM').map((b) => b.id));
      for (const b of batches ?? []) {
        // A credit-upload file's DEDUCTION rows uploaded in a batch (negative rows) also mean "this file was used" —
        // conservative: an undone deduction still counts (voiding would allow a second deduction file).
        // A deductions-only file (audit 4ae46fa1 #3) is "used" only when a batch DEDUCTS one of its exact pairs — a batch
        // crediting the same outlets (e.g. the in-portal batch that holds the period's credits) is not this file.
        const dedOnly = m.route === 'creditUpload' && String(m.key ?? '').endsWith(DEDUCTIONS_ONLY_SUFFIX);
        // Round 4 nit: ANY negative row on any of its outlets (any field) counts — conservative.
        const used = dedOnly
          ? new Set([...batchDeductionPairs(b.rows)].filter((x) => outlets.has(outletOfPair(x))))
          : m.route === 'creditUpload'
            ? new Set([...stillPaid(b, net), ...batchDeductionPairs(b.rows)])
            : stillPaid(b, net);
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

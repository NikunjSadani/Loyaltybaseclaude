/**
 * Points Compute Engine — PAY A PERIOD ONCE (owner decision 2026-12-02, platform-wide).
 *
 * An outlet withheld by the KYC gate is NOT paid for that period, ever (no catch-up), and a period the engine already
 * paid can never be paid again by a re-run. "Paid" = a RELEASE of money out of the engine, on any of its three paths:
 *
 *   directCredit  — an in-portal credit batch (CreditBatch with the engine's sourceKind for the run's period);
 *   creditUpload  — the credit-upload file (the operator uploads it through Credits & Payouts);
 *   payoutReport  — the payout report (the client pays from it offline).
 *
 * Every release is recorded (AuditLog `POINTS_ENGINE_RELEASE`, entityId `<clientId>:<run period>`) with the exact
 * (outlet × credit field) pairs it PAID and the pairs it WITHHELD for KYC. Engine batches created before this ledger
 * existed are read straight from CreditBatch (their rows = the paid pairs). A new release is REFUSED when it would:
 *   - pay an (outlet × field) pair a LIVE earlier release already paid, or
 *   - pay a pair a live earlier release WITHHELD for KYC (held-back outlets are lost for that period).
 * Exempt: the IDENTICAL release again (same path + same run key — a re-download of the same file, an idempotent
 * re-commit); disjoint runs (another programme / KPI paying other outlets or fields) are fine.
 *
 * A release stops being live only when it provably paid nothing:
 *   - creditUpload / payoutReport: a GIFSY ADMIN voids it with a reason ("never uploaded / never sent") — audited;
 *   - directCredit: the batch is reversed IN FULL (every paid outlet × field) through Credits & Payouts.
 * A PENDING_CONFIRM batch stays live (confirming it pays); there is no discard for it today.
 *
 * Concurrency: the check + record run under the SAME per-(tenant, credit month) advisory lock createBatch takes, so
 * two releases of one period serialise across all three paths.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { QUARTER_BATCH_SOURCE_PREFIX, parseQuarter, shortMonthLabel } from './points-engine.quarter';
import type { ComputePreview, ComputeReleasesView, ReleaseRoute } from './points-compute.types';

export const RELEASE_ENTITY = 'POINTS_ENGINE_RELEASE';
export const RELEASE_VOID_ENTITY = 'POINTS_ENGINE_RELEASE_VOID';
/** CreditBatch.sourceKind of a monthly direct-credit batch (= PointsComputeService's POINTS_ENGINE_SOURCE). */
const MONTHLY_BATCH_KIND = 'POINTS_ENGINE';
/** Minimum length of a void reason (a real sentence, never "x"). */
export const VOID_REASON_MIN = 10;

type ReleaseDb = Pick<Prisma.TransactionClient, 'auditLog' | 'creditBatch' | 'creditReversal' | 'user'>;

const SEP = '\t';
const pairOf = (outletCode: string, fieldId: string) => `${outletCode}${SEP}${fieldId}`;
const outletOfPair = (p: string) => p.slice(0, p.indexOf(SEP));
const fieldOfPair = (p: string) => p.slice(p.indexOf(SEP) + 1);

/** The (outlet × field) pairs a run would PAY and WITHHOLD on one path, with the field names it knows. */
export interface RunRelease {
  paid: Set<string>;
  withheld: Set<string>;
  fieldNames: Record<string, string>;
}

/** Points paths (credit-upload file + in-portal credit) carry POINTS rows; the payout report carries PAYOUT rows. */
export function runReleaseOf(preview: ComputePreview, route: ReleaseRoute): RunRelease {
  const payout = route === 'payoutReport';
  const paid = new Set<string>();
  const withheld = new Set<string>();
  const fieldNames: Record<string, string> = {};
  for (const r of preview.rows) {
    if (!r.fieldId || (r.awardType === 'PAYOUT') !== payout) continue;
    const pair = pairOf(r.outletCode, r.fieldId);
    if (r.status === 'OK' && (payout ? r.payoutRupees ?? 0 : r.points ?? 0) > 0) paid.add(pair);
    else if (r.status === 'SKIP' && r.skipKind === 'KYC_NOT_APPROVED') withheld.add(pair);
    else continue;
    if (r.fieldName) fieldNames[r.fieldId] = r.fieldName;
  }
  return { paid, withheld, fieldNames };
}

/** The run's key on a path: sourceKey for the points paths, payoutKey for the payout report. */
export const runKeyOf = (preview: ComputePreview, route: ReleaseRoute) => (route === 'payoutReport' ? preview.payoutKey : preview.sourceKey);

/** The month a run's batches are filed under, and the batches' sourceKind. */
function batchScope(period: string): { creditPeriod: string; batchKind: string } {
  const q = parseQuarter(period);
  return q ? { creditPeriod: q.creditPeriod, batchKind: `${QUARTER_BATCH_SOURCE_PREFIX}${q.key}` } : { creditPeriod: period, batchKind: MONTHLY_BATCH_KIND };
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
  fieldNames: Record<string, string>;
  state: 'LIVE' | 'VOIDED' | 'REVERSED';
  voidReason?: string;
}

interface ReleaseMeta {
  clientId?: string;
  route?: ReleaseRoute;
  key?: string;
  paid?: Record<string, string[]>;
  withheld?: Record<string, string[]>;
  fieldNames?: Record<string, string>;
  batchId?: string;
  batchCode?: string;
}

const toPairs = (byField: Record<string, string[]> | undefined): Set<string> => {
  const out = new Set<string>();
  for (const [f, codes] of Object.entries(byField ?? {})) for (const c of Array.isArray(codes) ? codes : []) out.add(pairOf(String(c), f));
  return out;
};
const byField = (pairs: Set<string>): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const p of [...pairs].sort()) (out[fieldOfPair(p)] ??= []).push(outletOfPair(p));
  return out;
};

/** Every release of the run's period (recorded + engine batches), each with its live state. Tenant-scoped. */
export async function loadPriorReleases(db: ReleaseDb, clientId: string, period: string): Promise<PriorRelease[]> {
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
  const [voids, reversals] = await Promise.all([
    ids.length
      ? db.auditLog.findMany({ where: { entityType: RELEASE_VOID_ENTITY, entityId: { in: ids } }, select: { entityId: true, metadata: true } })
      : Promise.resolve([]),
    confirmedIds.length
      ? db.creditReversal.findMany({
          where: { clientId, batchId: { in: confirmedIds }, status: { in: ['APPROVED', 'PARTIAL'] } },
          select: { batchId: true, outletId: true, fieldId: true, approvedPaise: true },
        })
      : Promise.resolve([]),
  ]);
  const voidBy = new Map<string, string>(
    ((voids ?? []) as Array<{ entityId: string; metadata: unknown }>).map((v) => [v.entityId, String((v.metadata as { reason?: unknown } | null)?.reason ?? '')]),
  );
  const reversedBy = new Map<string, number>();
  for (const r of (reversals ?? []) as Array<{ batchId: string; outletId: string; fieldId: string; approvedPaise: bigint | null }>) {
    const k = `${r.batchId}${SEP}${pairOf(r.outletId, r.fieldId)}`;
    reversedBy.set(k, (reversedBy.get(k) ?? 0) + Number(r.approvedPaise ?? 0n));
  }
  const actorIds = [...new Set([...records.map((r) => r.actorId), ...(batches ?? []).map((b) => b.uploadedBy)].filter((x): x is string => !!x))];
  const users = actorIds.length ? await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map((users ?? []).map((u) => [u.id, u.name ?? null]));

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
      fieldNames: m.fieldNames ?? {},
      state: voided ? 'VOIDED' : 'LIVE',
      ...(voided ? { voidReason: voidBy.get(r.id) } : {}),
    });
  }
  for (const b of batches ?? []) {
    const rec = recordByBatch.get(b.id);
    const m = (rec?.metadata ?? {}) as ReleaseMeta;
    const paid = new Set<string>();
    const amountBy = new Map<string, number>();
    for (const row of Array.isArray(b.rows) ? (b.rows as Array<{ outletId?: unknown; fieldId?: unknown; amount?: unknown }>) : []) {
      const amt = typeof row?.amount === 'number' ? row.amount : 0;
      if (amt <= 0 || typeof row?.outletId !== 'string' || typeof row?.fieldId !== 'string') continue;
      const pair = pairOf(row.outletId, row.fieldId);
      paid.add(pair);
      amountBy.set(pair, (amountBy.get(pair) ?? 0) + amt);
    }
    // Reversed IN FULL = every paid pair has approved reversals covering its whole amount (a pending batch never is).
    const fullyReversed =
      b.status !== 'PENDING_CONFIRM' && paid.size > 0 && [...amountBy].every(([pair, amt]) => (reversedBy.get(`${b.id}${SEP}${pair}`) ?? 0) >= amt);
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
      fieldNames: m.fieldNames ?? {},
      state: fullyReversed ? 'REVERSED' : 'LIVE',
    });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export interface ReleaseConflict {
  prior: PriorRelease;
  /** Pairs this run would pay that the prior release already paid. */
  overlap: string[];
  /** Pairs this run would pay that the prior release withheld for KYC (lost for the period). */
  lost: string[];
}

/** Live earlier releases this release would pay again (the identical release — same path + same key — is exempt). */
export function findConflicts(priors: PriorRelease[], route: ReleaseRoute, key: string, run: RunRelease): ReleaseConflict[] {
  const out: ReleaseConflict[] = [];
  if (run.paid.size === 0) return out;
  for (const prior of priors) {
    if (prior.state !== 'LIVE') continue;
    if (prior.route === route && prior.key === key) continue;
    const overlap = [...run.paid].filter((p) => prior.paid.has(p)).sort();
    const lost = [...run.paid].filter((p) => prior.withheld.has(p)).sort();
    if (overlap.length || lost.length) out.push({ prior, overlap, lost });
  }
  return out;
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
  return `the ${ROUTE_WORDS[p.route]} downloaded on ${when}${who}`;
}

const listOutlets = (pairs: string[]) => {
  const codes = [...new Set(pairs.map(outletOfPair))];
  return `${codes.length.toLocaleString('en-IN')} outlet${codes.length === 1 ? '' : 's'} (${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ', …' : ''})`;
};
const listFields = (pairs: string[], names: Record<string, string>) =>
  [...new Set(pairs.map(fieldOfPair))].map((f) => `"${names[f] ?? f}"`).join(', ');

/** The plain refusal for a release that would pay a period again (names the earlier release + what to do). */
export function refusalMessage(conflicts: ReleaseConflict[], period: string, route: ReleaseRoute, run: RunRelease): string {
  const label = periodWords(period);
  const parts: string[] = [];
  for (const c of conflicts.slice(0, 3)) {
    const names = { ...c.prior.fieldNames, ...run.fieldNames };
    const what = describeRelease(c.prior);
    if (c.overlap.length) {
      const remedy =
        c.prior.route !== 'directCredit'
          ? 'If that file was never uploaded or sent, a Gifsy admin can void it on the Compute page (with a reason) and you can try again.'
          : c.prior.batchStatus === 'PENDING_CONFIRM'
            ? 'That batch is not confirmed yet — confirm it in Credits & Payouts to pay this period; a new run cannot replace it.'
            : 'Only a batch reversed in full (every outlet) in Credits & Payouts frees the period.';
      parts.push(
        `${label} was already paid for ${listOutlets(c.overlap)} — ${listFields(c.overlap, names)} — by ${what}. A period is paid only once, so this ${ROUTE_WORDS[route]} is refused. ${remedy}`,
      );
    }
    if (c.lost.length) {
      parts.push(
        `${listOutlets(c.lost)} ${c.lost.length === 1 ? 'was' : 'were'} not paid for ${label} by ${what} because KYC was not approved or the owner account was inactive at the time. Outlets held back for KYC are not paid for that period, ever — re-running the period will not pay them.`,
      );
    }
  }
  if (conflicts.length > 3) parts.push(`(+${conflicts.length - 3} more earlier release${conflicts.length - 3 === 1 ? '' : 's'}.)`);
  return parts.join(' ');
}

/** The advisory lock createBatch takes for (tenant, credit month) — every release of a period serialises on it. */
export async function lockReleases(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, clientId: string, period: string): Promise<void> {
  const { creditPeriod } = batchScope(period);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`CBATCH|${clientId}|${creditPeriod}`}, 0))`;
}

/**
 * Refuse (via `refuse(message)`) when releasing `route` of this run would pay the period again; otherwise return.
 * Call inside the lock for the authoritative check (and outside it for an early, friendly refusal).
 */
export async function assertNotPaidAgain(
  db: ReleaseDb,
  clientId: string,
  preview: ComputePreview,
  route: ReleaseRoute,
  refuse: (message: string) => Error,
): Promise<void> {
  const run = runReleaseOf(preview, route);
  if (run.paid.size === 0) return;
  const priors = await loadPriorReleases(db, clientId, preview.period);
  const conflicts = findConflicts(priors, route, runKeyOf(preview, route), run);
  if (conflicts.length) throw refuse(refusalMessage(conflicts, preview.period, route, run));
}

/**
 * Record a release (what it paid + what it withheld for KYC). Skipped when it releases nothing at all, and when the
 * identical release (same path + key) is already recorded and live (a re-download writes no second row).
 */
export async function recordRelease(
  db: ReleaseDb,
  user: JwtPayload,
  preview: ComputePreview,
  route: ReleaseRoute,
  extra: { batchId?: string; batchCode?: string; exportRequestId?: string | null } = {},
): Promise<void> {
  const run = runReleaseOf(preview, route);
  if (run.paid.size === 0 && run.withheld.size === 0) return;
  const key = runKeyOf(preview, route);
  if (route !== 'directCredit') {
    const priors = await loadPriorReleases(db, user.clientId, preview.period);
    if (priors.some((p) => p.state === 'LIVE' && p.route === route && p.key === key)) return;
  }
  await db.auditLog.create({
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
        fieldNames: run.fieldNames,
        ...(extra.batchId ? { batchId: extra.batchId } : {}),
        ...(extra.batchCode ? { batchCode: extra.batchCode } : {}),
        ...(extra.exportRequestId ? { exportRequestId: extra.exportRequestId } : {}),
      } as Prisma.InputJsonValue,
    },
  });
}

/** The preview's "already paid" panel: every release of the period + the exact refusal each money path would get. */
export async function describeReleases(db: ReleaseDb, clientId: string, preview: ComputePreview): Promise<ComputeReleasesView | undefined> {
  const priors = await loadPriorReleases(db, clientId, preview.period);
  if (priors.length === 0) return undefined;
  const refused: ComputeReleasesView['refused'] = {};
  for (const route of ['creditUpload', 'directCredit', 'payoutReport'] as const) {
    const run = runReleaseOf(preview, route);
    const conflicts = findConflicts(priors, route, runKeyOf(preview, route), run);
    if (conflicts.length) refused[route] = refusalMessage(conflicts, preview.period, route, run);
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
      voidable: p.state === 'LIVE' && p.route !== 'directCredit' && !p.id.startsWith('batch:'),
      ...(p.voidReason ? { voidReason: p.voidReason } : {}),
    })),
    refused,
  };
}

/** GIFSY ADMIN: void a credit-upload / payout-report release that was never uploaded / sent (audited, reasoned). */
export async function voidRelease(db: ReleaseDb, user: JwtPayload, releaseId: string, reason: string): Promise<{ voided: true }> {
  const why = (reason ?? '').trim();
  if (why.length < VOID_REASON_MIN) {
    throw new BadRequestException(`Say why this release was never paid (at least ${VOID_REASON_MIN} characters).`);
  }
  const rec = await db.auditLog.findFirst({
    where: { id: releaseId, entityType: RELEASE_ENTITY },
    select: { id: true, metadata: true },
  });
  const m = (rec?.metadata ?? null) as (ReleaseMeta & { period?: string }) | null;
  if (!rec || !m || m.clientId !== user.clientId) throw new NotFoundException('Release not found for this client.');
  if (m.route === 'directCredit') {
    throw new BadRequestException('An in-portal credit batch cannot be voided here — reverse it in full in Credits & Payouts.');
  }
  const already = await db.auditLog.findFirst({ where: { entityType: RELEASE_VOID_ENTITY, entityId: rec.id }, select: { id: true } });
  if (already) throw new BadRequestException('This release is already void.');
  await db.auditLog.create({
    data: {
      action: 'REJECT',
      entityType: RELEASE_VOID_ENTITY,
      entityId: rec.id,
      actorId: user.sub,
      metadata: { clientId: user.clientId, period: m.period ?? null, route: m.route ?? null, key: m.key ?? null, reason: why },
    },
  });
  return { voided: true };
}

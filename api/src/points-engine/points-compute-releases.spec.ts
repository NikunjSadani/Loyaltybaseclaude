// Pay a period ONCE — STRICT (owner 2026-12-02). Run: npx jest src/points-engine/points-compute-releases.spec.ts
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  BUILD_FAILED_VOID_REASON,
  GIFSY_TEAM,
  RELEASE_ENTITY,
  RELEASE_VOID_ENTITY,
  UNFILTERED_ONLY_MESSAGE,
  assertNotPaidAgain,
  assertUnfilteredRun,
  describeReleases,
  findConflicts,
  loadPriorReleases,
  recordRelease,
  refusalMessage,
  runFactsOf,
  runReleaseOf,
  voidRelease,
  type PriorRelease,
} from './points-compute-releases';
import type { ComputePreview, ComputePreviewRow } from './points-compute.types';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

const admin: JwtPayload = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' };
const gifsy: JwtPayload = { ...admin, sub: 'g1', role: 'GIFSY_ADMIN' };

const pts = (code: string, points: number, fieldId = 'cf1'): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'K', status: 'OK', awardType: 'POINTS', fieldId, fieldName: 'Monthly Points', points,
});
const pay = (code: string, payoutRupees: number): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'V', status: 'OK', awardType: 'PAYOUT', fieldId: 'cf_p', fieldName: 'Visibility', payoutRupees,
});
const kyc = (code: string, awardType: 'POINTS' | 'PAYOUT' = 'POINTS'): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'K', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType, fieldId: awardType === 'PAYOUT' ? 'cf_p' : 'cf1', withheldAmount: 50,
});
function preview(rows: ComputePreviewRow[], over: Partial<ComputePreview> = {}): ComputePreview {
  return {
    clientId: 'bajaj', period: '2026-11', counts: { total: rows.length, ok: 0, skip: 0, error: 0, noRule: 0 },
    totalPoints: 0, totalPayoutRupees: 0, rows, engineDisabled: false, directCreditEnabled: true,
    ruleVersionsUsed: [], sourceKey: 'pe_new', payoutKey: 'pp_new', filter: { program: null, kpiCode: null }, ...over,
  };
}
const prior = (over: Partial<PriorRelease>): PriorRelease => ({
  id: 'r1', route: 'creditUpload', key: 'pe_old', at: new Date('2026-12-02T06:00:00Z'), byName: 'Priya',
  paid: new Set([P('Z')]), withheld: new Set(), fieldNames: {}, state: 'LIVE', ...over,
});
function P(o: string, f = 'cf1') {
  return `${o}\t${f}`;
}

function db(opts: {
  records?: Array<{ id: string; actorId?: string | null; createdAt?: Date; metadata: unknown }>;
  voids?: Array<{ entityId: string; metadata: unknown }>;
  batches?: Array<Record<string, unknown>>;
  reversals?: Array<Record<string, unknown>>;
  users?: Array<{ id: string; name: string; role?: string }>;
  requests?: Array<Record<string, unknown>>;
  /** Linked identical re-downloads: { entityId: release id, metadata: { exportRequestId } }. */
  links?: Array<{ entityId: string; metadata: unknown }>;
  /** READY marks (entityId = export request id). */
  ready?: string[];
  /** Wallet rows: upload deductions (DEBIT_ADJUSTMENT, referenceId = batch, metadata kind/outletCode/fieldId) and give-backs (CREDIT_REVERSAL, reversedCreditTxId). */
  wallet?: Array<Record<string, unknown>>;
} = {}) {
  return {
    auditLog: {
      findMany: jest.fn(async (a: { where: { entityType: string; entityId?: unknown } }) =>
        a.where.entityType === RELEASE_ENTITY
          ? (opts.records ?? []).map((r) => ({ actorId: 'u1', createdAt: new Date('2026-12-02T06:00:00Z'), ...r }))
          : a.where.entityType === 'POINTS_ENGINE_RELEASE_REDOWNLOAD'
            ? opts.links ?? []
            : a.where.entityType === 'POINTS_ENGINE_RELEASE_READY'
              ? (opts.ready ?? []).map((entityId) => ({ entityId, metadata: null }))
              : opts.voids ?? [],
      ),
      findFirst: jest.fn(),
      create: jest.fn(async (_a: unknown) => ({ id: 'new_rec' })),
    },
    creditBatch: { findMany: jest.fn(async (_a: { where: unknown }) => opts.batches ?? []) },
    creditReversal: { findMany: jest.fn(async (_a: { where: unknown }) => opts.reversals ?? []) },
    user: { findMany: jest.fn(async () => opts.users ?? [{ id: 'u1', name: 'Priya', role: 'CLIENT_ADMIN' }]) },
    exportRequest: {
      findMany: jest.fn(async (_a: { where: unknown }) => opts.requests ?? []),
      updateMany: jest.fn(async (_a: unknown) => ({ count: 1 })),
    },
    walletTransaction: {
      findMany: jest.fn(async (a: { where: { referenceId?: { in: string[] }; reversedCreditTxId?: { in: string[] } } }) =>
        (opts.wallet ?? []).filter((w) =>
          a.where.reversedCreditTxId
            ? w.transactionType === 'CREDIT_REVERSAL' && a.where.reversedCreditTxId.in.includes(w.reversedCreditTxId as string)
            : w.transactionType === 'DEBIT_ADJUSTMENT' && (a.where.referenceId?.in ?? []).includes(w.referenceId as string),
        ),
      ),
    },
    $executeRaw: jest.fn(async () => 0),
  };
}
const inTx = (d: ReturnType<typeof db>) => <T>(fn: (tx: never) => Promise<T>) => fn(d as never);

describe('runReleaseOf', () => {
  it('points paths = OK POINTS rows with points > 0 (+ KYC-withheld POINTS rows); payout report = the PAYOUT ones', () => {
    const p = preview([pts('A', 10), pts('Z', 0), kyc('B'), pay('C', 500), kyc('D', 'PAYOUT'), { outletCode: 'E', kpiCode: 'K', status: 'ERROR', fieldId: 'cf1' }]);
    const r = runReleaseOf(p, 'creditUpload');
    expect([...r.paid]).toEqual([P('A')]);
    expect([...r.withheld]).toEqual([P('B')]);
    expect(runReleaseOf(p, 'directCredit').paid).toEqual(r.paid);
    const o = runReleaseOf(p, 'payoutReport');
    expect([...o.paid]).toEqual([P('C', 'cf_p')]);
    expect([...o.withheld]).toEqual([P('D', 'cf_p')]);
  });
});

describe('STRICT findConflicts — after the first release the period is locked per award class', () => {
  it('any LIVE earlier release of the same class locks it — even one that paid OTHER outlets (no top-up / remainder runs)', () => {
    expect(findConflicts([prior({ paid: new Set([P('Z')]) })], 'creditUpload', 'pe_new', true)).toHaveLength(1);
    expect(findConflicts([prior({ route: 'directCredit' })], 'creditUpload', 'pe_new', true)).toHaveLength(1);
  });
  it('the IDENTICAL release (same path + key) is exempt; the same key on the OTHER points path is not', () => {
    expect(findConflicts([prior({ key: 'pe_new' })], 'creditUpload', 'pe_new', true)).toEqual([]);
    expect(findConflicts([prior({ key: 'pe_new' })], 'directCredit', 'pe_new', true)).toHaveLength(1);
  });
  it('the other award class never locks (a payout report does not lock the points file, and vice versa)', () => {
    expect(findConflicts([prior({ route: 'payoutReport' })], 'creditUpload', 'pe_new', true)).toEqual([]);
    expect(findConflicts([prior({ route: 'creditUpload' })], 'payoutReport', 'pp_new', true)).toEqual([]);
  });
  it('VOIDED / REVERSED never lock; a release that pays nothing is never refused', () => {
    expect(findConflicts([prior({ state: 'VOIDED' })], 'creditUpload', 'pe_new', true)).toEqual([]);
    expect(findConflicts([prior({ state: 'REVERSED', route: 'directCredit' })], 'creditUpload', 'pe_new', true)).toEqual([]);
    expect(findConflicts([prior({})], 'creditUpload', 'pe_new', false)).toEqual([]);
  });
});

describe('refusalMessage (plain, names the earlier release, date, who, and what to do)', () => {
  it('earlier file → void path (not used for payment)', () => {
    expect(refusalMessage([prior({})], '2026-11', 'directCredit')).toBe(
      'Nov 2026 has already been paid by the credit-upload file prepared on 2 Dec 2026 by Priya. A period is paid only once, so this in-portal credit is refused. ' +
        'If that credit-upload file was not used to pay anyone, a Gifsy admin can void it on the Compute page (with a reason); then run the period again.',
    );
  });
  it('batch awaiting confirmation / confirmed; quarter label; outlets of this run it held back for KYC', () => {
    const pend = prior({ route: 'directCredit', batchCode: 'CB-2026-12-001', batchStatus: 'PENDING_CONFIRM' });
    const m1 = refusalMessage([pend], '2026-Q3', 'creditUpload');
    expect(m1).toContain('Oct–Dec 2026 has already been paid by credit batch CB-2026-12-001 (in-portal credit, created on 2 Dec 2026 by Priya, awaiting confirmation).');
    expect(m1).toContain('confirm it in Credits & Payouts to pay this period; a new run cannot replace it.');
    expect(refusalMessage([{ ...pend, batchStatus: 'CONFIRMED' }], '2026-11', 'creditUpload')).toContain('Only a batch reversed in full');
    const run = { paid: new Set([P('W')]), withheld: new Set<string>(), fieldNames: {} };
    expect(refusalMessage([prior({ route: 'payoutReport', withheld: new Set([P('W')]) })], '2026-11', 'payoutReport', run)).toContain(
      '1 outlet of this run (W) was held back for KYC by that release — not paid for Nov 2026, ever.',
    );
  });
});

describe('unfiltered runs only (strict)', () => {
  it('a programme / KPI filter refuses every money release with the page words (400)', async () => {
    expect(() => assertUnfilteredRun({ program: 'GOLD' })).toThrow(new BadRequestException(UNFILTERED_ONLY_MESSAGE));
    expect(() => assertUnfilteredRun({ kpiCode: 'K' })).toThrow(BadRequestException);
    expect(() => assertUnfilteredRun({ program: '  ', kpiCode: null })).not.toThrow();
    const filtered = preview([pts('A', 10)], { filter: { program: 'GOLD', kpiCode: null } });
    await expect(assertNotPaidAgain(db() as never, admin, filtered, 'creditUpload', (m) => new Error(m))).rejects.toThrow(UNFILTERED_ONLY_MESSAGE);
    // …even when the filtered run pays nothing.
    await expect(assertNotPaidAgain(db() as never, admin, preview([], { filter: { program: null, kpiCode: 'K' } }), 'payoutReport', (m) => new Error(m))).rejects.toThrow(BadRequestException);
    expect(UNFILTERED_ONLY_MESSAGE).toBe('To pay a period, run it for all programmes and KPIs at once — a period is paid only once.');
  });
});

describe('loadPriorReleases', () => {
  const batch = (id: string, status: string, rows: unknown[], extra: Record<string, unknown> = {}) => ({
    id, batchCode: `CB-${id}`, status, uploadedBy: 'u1', createdAt: new Date('2026-12-01T06:00:00Z'), sourceKey: `pe_${id}`, rows, ...extra,
  });
  it('records (tenant-checked) + voids + engine batches (live / reversed in full NET of shortfall / pending)', async () => {
    const d = db({
      records: [
        { id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_a', paid: { cf1: ['A'] }, withheld: { cf1: ['W'] } } },
        { id: 'r2', metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pp_a', paid: { cf_p: ['A'] } } },
        { id: 'rx', metadata: { clientId: 'deoleo', route: 'creditUpload', key: 'pe_x', paid: { cf1: ['A'] } } },
        { id: 'rb', metadata: { clientId: 'bajaj', route: 'directCredit', key: 'pe_b1', batchId: 'b1', withheld: { cf1: ['W2'] } } },
      ],
      voids: [{ entityId: 'r2', metadata: { reason: 'not used for payment' } }],
      batches: [
        batch('b1', 'CONFIRMED', [{ outletId: 'B', fieldId: 'cf1', amount: 100 }]),
        batch('b2', 'CONFIRMED', [{ outletId: 'C', fieldId: 'cf1', amount: 100 }, { outletId: 'C2', fieldId: 'cf1', amount: 0 }]),
        batch('b3', 'PENDING_CONFIRM', [{ outletId: 'D', fieldId: 'cf1', amount: 5 }]),
        batch('b4', 'CONFIRMED', [{ outletId: 'E', fieldId: 'cf1', amount: 100 }]),
      ],
      reversals: [
        { batchId: 'b1', outletId: 'B', fieldId: 'cf1', approvedPaise: 40n, shortfallPaise: 0n }, // partly → LIVE
        { batchId: 'b2', outletId: 'C', fieldId: 'cf1', approvedPaise: 100n, shortfallPaise: 0n }, // full → REVERSED
        // audit M1: approved in full BUT 30 settled off-platform (shortfall) → net 70 < 100 → still LIVE
        { batchId: 'b4', outletId: 'E', fieldId: 'cf1', approvedPaise: 100n, shortfallPaise: 30n },
      ],
    });
    const priors = await loadPriorReleases(d as never, 'bajaj', '2026-11', admin);
    const by = new Map(priors.map((p) => [p.id, p]));
    expect(by.has('rx')).toBe(false);
    expect(by.get('r1')).toMatchObject({ state: 'LIVE', route: 'creditUpload', byName: 'Priya' });
    expect(by.get('r2')).toMatchObject({ state: 'VOIDED', voidReason: 'not used for payment' });
    expect(by.get('rb')).toMatchObject({ state: 'LIVE', batchCode: 'CB-b1', key: 'pe_b1' });
    expect([...by.get('rb')!.withheld]).toEqual([P('W2')]);
    expect(by.get('batch:b2')).toMatchObject({ state: 'REVERSED' });
    expect(by.get('batch:b3')).toMatchObject({ state: 'LIVE', batchStatus: 'PENDING_CONFIRM' });
    expect(by.get('batch:b4')).toMatchObject({ state: 'LIVE' });
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: '2026-11', sourceKind: 'POINTS_ENGINE' });
    expect(d.creditReversal.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'bajaj', batchId: { in: ['b1', 'b2', 'b4'] } });
  });

  it('a client admin sees Gifsy staff as "Gifsy team"; a Gifsy admin sees the name', async () => {
    const recs = [{ id: 'r1', actorId: 'g1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'k', paid: { cf1: ['A'] } } }];
    const users = [{ id: 'g1', name: 'Neha (Gifsy)', role: 'GIFSY_STAFF' }];
    expect((await loadPriorReleases(db({ records: recs, users }) as never, 'bajaj', '2026-11', admin))[0].byName).toBe(GIFSY_TEAM);
    expect((await loadPriorReleases(db({ records: recs, users }) as never, 'bajaj', '2026-11', gifsy))[0].byName).toBe('Neha (Gifsy)');
  });

  it('a quarter run reads the quarter batches filed under its last month', async () => {
    const d = db();
    await loadPriorReleases(d as never, 'bajaj', '2026-Q3', admin);
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: '2026-12', sourceKind: 'POINTS_ENGINE_QUARTER:2026-Q3' });
  });
});

describe('recordRelease', () => {
  it('records the paid + withheld pairs by field and returns the record id', async () => {
    const d = db();
    await expect(recordRelease(d as never, admin, preview([pts('A', 10), kyc('B')]), 'creditUpload', { exportRequestId: 'exp-1' })).resolves.toBe('new_rec');
    expect(d.auditLog.create.mock.calls[0][0]).toMatchObject({
      data: {
        entityType: RELEASE_ENTITY, entityId: 'bajaj:2026-11', actorId: 'u1',
        metadata: { route: 'creditUpload', key: 'pe_new', paid: { cf1: ['A'] }, withheld: { cf1: ['B'] }, exportRequestId: 'exp-1' },
      },
    });
  });
  it('a release that PAYS NOTHING (e.g. every payout row withheld) is never recorded — nothing locked, nothing lost', async () => {
    const d = db();
    await expect(recordRelease(d as never, admin, preview([kyc('W', 'PAYOUT'), kyc('W2', 'PAYOUT')]), 'payoutReport')).resolves.toBeNull();
    expect(d.auditLog.create).not.toHaveBeenCalled();
    // …and it is never refused either, even when the period is locked.
    const locked = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pp_old', paid: { cf_p: ['A'] } } }] });
    await expect(assertNotPaidAgain(locked as never, admin, preview([kyc('W', 'PAYOUT')]), 'payoutReport', (m) => new Error(m))).resolves.toBeUndefined();
  });
  it('the identical live release already recorded → no second row', async () => {
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_new', paid: { cf1: ['A'] } } }] });
    await expect(recordRelease(d as never, admin, preview([pts('A', 10)]), 'creditUpload')).resolves.toBeNull();
    expect(d.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('describeReleases (preview panel)', () => {
  it('lists every release + the exact refusal per path; undefined when the period has none', async () => {
    expect(await describeReleases(db() as never, admin, runFactsOf(preview([pts('A', 10)])))).toBeUndefined();
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_old', paid: { cf1: ['A'] }, withheld: { cf1: ['W'] } } }] });
    const v = (await describeReleases(d as never, admin, runFactsOf(preview([pts('B', 10), pay('A', 100)]))))!;
    expect(v.items).toEqual([
      expect.objectContaining({ id: 'r1', route: 'creditUpload', paidOutlets: 1, withheldOutlets: 1, state: 'LIVE', voidable: true, what: 'the credit-upload file prepared on 2 Dec 2026 by Priya' }),
    ]);
    // Strict: B was never paid, but the POINTS paths are locked anyway; the PAYOUT path (other class) is free.
    expect(Object.keys(v.refused).sort()).toEqual(['creditUpload', 'directCredit']);
  });
});

describe('voidRelease (GIFSY ADMIN, reasoned, in the release lock, refused when the file looks used)', () => {
  const rec = (metadata: Record<string, unknown>) => ({ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', ...metadata } });
  it('voids an unused credit-upload file / payout report under the lock (frees the period and its withheld pairs)', async () => {
    const d = db({ batches: [{ id: 'bx', batchCode: 'CB-X', status: 'CONFIRMED', rows: [{ outletId: 'OTHER', fieldId: 'cf_p', amount: 100 }] }] });
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', key: 'pp_a', paid: { cf_p: ['A'] } })).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', '  not used for payment — data was wrong  ')).resolves.toEqual({ voided: true });
    expect(d.$executeRaw).toHaveBeenCalled(); // the per-(tenant, credit month) lock
    // ANY source / status, the credit month AND its neighbours (a file can be uploaded under another month).
    // DISCARDED batches never count as uploaded (never credited, can't be reversed — integration audit 2026-12-22).
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'bajaj', period: { in: ['2026-10', '2026-11', '2026-12'] }, status: { not: 'DISCARDED' },
    });
    expect(d.auditLog.create.mock.calls[0][0]).toMatchObject({
      data: { action: 'REJECT', entityType: RELEASE_VOID_ENTITY, entityId: 'r1', actorId: 'g1', metadata: { reason: 'not used for payment — data was wrong', automatic: false } },
    });
  });
  it('REFUSED when a pending / confirmed credit batch of the month still holds one of its paid pairs — reverse that batch instead', async () => {
    for (const status of ['PENDING_CONFIRM', 'CONFIRMED']) {
      const d = db({ batches: [{ id: 'bu', batchCode: 'CB-2026-11-007', status, rows: [{ outletId: 'A', fieldId: 'cf1', amount: 200 }] }] });
      d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'creditUpload', paid: { cf1: ['A', 'B'] } })).mockResolvedValueOnce(null);
      await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(
        'This file looks uploaded — batch CB-2026-11-007 (Nov 2026) contains 1 of its outlets (A); reverse that batch instead of voiding.',
      );
      expect(d.auditLog.create).not.toHaveBeenCalled();
    }
    // …but a batch reversed in full (net of shortfall) no longer counts.
    const d = db({
      batches: [{ id: 'bu', batchCode: 'CB-2026-11-007', status: 'CONFIRMED', rows: [{ outletId: 'A', fieldId: 'cf1', amount: 200 }] }],
      reversals: [{ batchId: 'bu', outletId: 'A', fieldId: 'cf1', approvedPaise: 200n, shortfallPaise: 0n }],
    });
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'creditUpload', paid: { cf1: ['A'] } })).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).resolves.toEqual({ voided: true });
  });
  it('refuses: reason too short / too long, another client, an in-portal batch, already void', async () => {
    const d = db();
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'oops')).rejects.toBeInstanceOf(BadRequestException);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'x'.repeat(501))).rejects.toBeInstanceOf(BadRequestException);
    d.auditLog.findFirst.mockResolvedValueOnce({ id: 'r1', metadata: { clientId: 'deoleo', period: '2026-11', route: 'creditUpload' } });
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment')).rejects.toBeInstanceOf(NotFoundException);
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'directCredit' }));
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment')).rejects.toThrow(/reverse it in full/);
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'creditUpload' })).mockResolvedValueOnce({ id: 'v1' });
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment')).rejects.toThrow(/already void/);
    expect(d.auditLog.create).not.toHaveBeenCalled();
  });
  it('automatic void after a failed build skips the reason rule and the "looks used" check', async () => {
    const d = db({ batches: [{ id: 'bu', batchCode: 'CB-1', status: 'CONFIRMED', rows: [{ outletId: 'A', fieldId: 'cf1', amount: 1 }] }] });
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'creditUpload', paid: { cf1: ['A'] } })).mockResolvedValueOnce(null);
    await voidRelease(inTx(d), admin, 'r1', BUILD_FAILED_VOID_REASON, { automatic: true });
    expect(d.creditBatch.findMany).not.toHaveBeenCalled();
    expect(d.auditLog.create.mock.calls[0][0]).toMatchObject({ data: { metadata: { automatic: true, reason: BUILD_FAILED_VOID_REASON } } });
  });
});

// ── audit H3: a file release is PENDING until its file is READY; a failed / stuck build never locks the period ──────
describe('PENDING file releases', () => {
  const rec = (id: string, exportRequestId: string) => ({
    id, metadata: { clientId: 'bajaj', route: 'creditUpload', key: `k_${id}`, paid: { cf1: ['A'] }, pending: true, exportRequestId },
  });
  const fresh = new Date(Date.now() - 60_000);
  const stale = new Date(Date.now() - 2 * 60 * 60_000);

  it('state from the build: READY row / EXPIRED / READY request → LIVE; FAILED → FAILED; running → PENDING; stuck → FAILED; gone → LIVE', async () => {
    const d = db({
      records: [rec('r1', 'e1'), rec('r2', 'e2'), rec('r3', 'e3'), rec('r4', 'e4'), rec('r5', 'e5'), rec('r6', 'e6'), rec('r7', 'e7')],
      requests: [
        { id: 'e2', status: 'READY', createdAt: stale, startedAt: stale, heartbeatAt: stale },
        { id: 'e3', status: 'EXPIRED', createdAt: stale, startedAt: stale, heartbeatAt: stale },
        { id: 'e4', status: 'FAILED', createdAt: fresh, startedAt: fresh, heartbeatAt: fresh },
        { id: 'e5', status: 'RUNNING', createdAt: stale, startedAt: stale, heartbeatAt: fresh },
        { id: 'e6', status: 'RUNNING', createdAt: stale, startedAt: stale, heartbeatAt: stale },
        // e7: purged / unknown
      ],
    });
    d.auditLog.findMany.mockImplementation(async (a: { where: { entityType: string; entityId?: unknown } }) =>
      a.where.entityType === RELEASE_ENTITY
        ? ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'].map((i) => ({ actorId: 'u1', createdAt: new Date('2026-12-02T06:00:00Z'), ...rec(i, `e${i.slice(1)}`) }))
        : a.where.entityType === 'POINTS_ENGINE_RELEASE_READY'
          ? [{ entityId: 'e1', metadata: null }]
          : [],
    );
    const by = new Map((await loadPriorReleases(d as never, 'bajaj', '2026-11', admin)).map((p) => [p.id, p.state]));
    expect(Object.fromEntries(by)).toEqual({ r1: 'LIVE', r2: 'LIVE', r3: 'LIVE', r4: 'FAILED', r5: 'PENDING', r6: 'FAILED', r7: 'LIVE' });
    expect(d.exportRequest.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'bajaj' });
  });

  it('a PENDING release already locks the period (two builds can never both pay); a FAILED one never does', () => {
    const pend = prior({ state: 'PENDING' });
    expect(findConflicts([pend], 'creditUpload', 'pe_new', true)).toHaveLength(1);
    expect(refusalMessage([pend], '2026-11', 'creditUpload')).toContain('prepared on 2 Dec 2026 by Priya — still being prepared.');
    expect(findConflicts([prior({ state: 'FAILED' })], 'creditUpload', 'pe_new', true)).toEqual([]);
  });

  it('a background build records PENDING (with its export request); an instant one LIVE; the READY hook is idempotent', async () => {
    const d = db();
    await recordRelease(d as never, admin, preview([pts('A', 10)]), 'creditUpload', { exportRequestId: 'exp-1' });
    expect(d.auditLog.create.mock.calls[0][0]).toMatchObject({ data: { metadata: { pending: true, exportRequestId: 'exp-1' } } });
    const d2 = db();
    await recordRelease(d2 as never, admin, preview([pts('A', 10)]), 'creditUpload');
    expect((d2.auditLog.create.mock.calls[0][0] as { data: { metadata: Record<string, unknown> } }).data.metadata.pending).toBeUndefined();
    const { confirmReleaseReady } = await import('./points-compute-releases');
    const d3 = db();
    // 1st: no READY yet, not a linked re-download; 2nd: READY already there (idempotent), not linked.
    d3.auditLog.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'x' }).mockResolvedValueOnce(null);
    await confirmReleaseReady(d3 as never, 'bajaj', 'exp-1');
    await confirmReleaseReady(d3 as never, 'bajaj', 'exp-1');
    expect(d3.auditLog.create).toHaveBeenCalledTimes(1);
    expect(d3.auditLog.create.mock.calls[0][0]).toMatchObject({ data: { entityType: 'POINTS_ENGINE_RELEASE_READY', entityId: 'exp-1' } });
  });
});

describe('void — neighbour months + the prepared file is withdrawn (audit M3 / M4)', () => {
  const rec = (metadata: Record<string, unknown>) => ({ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', ...metadata } });
  it('a batch of a NEIGHBOUR month paying one of its outlets on ANY field refuses the void, naming the batch + month', async () => {
    const d = db({ batches: [{ id: 'bn', batchCode: 'CB-2026-12-002', status: 'CONFIRMED', period: '2026-12', rows: [{ outletId: 'A', fieldId: 'other_field', amount: 5 }] }] });
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'creditUpload', paid: { cf1: ['A'] } })).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(
      'This file looks uploaded — batch CB-2026-12-002 (Dec 2026) contains 1 of its outlets (A); reverse that batch instead of voiding.',
    );
  });
  it('a void withdraws its file: READY → expires now; a build still queued / running → FAILED', async () => {
    const d = db();
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', paid: { cf_p: ['A'] }, exportRequestId: 'exp-7' })).mockResolvedValueOnce(null);
    await voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all');
    const calls = d.exportRequest.updateMany.mock.calls.map((c) => c[0]) as Array<{ where: { status: unknown }; data: Record<string, unknown> }>;
    expect(calls[0]).toMatchObject({ where: { id: { in: ['exp-7'] }, clientId: 'bajaj', status: 'READY' } });
    expect((calls[0].data.expiresAt as Date).getTime()).toBeLessThan(Date.now());
    expect(calls[1]).toMatchObject({ where: { id: { in: ['exp-7'] }, clientId: 'bajaj', status: { in: ['QUEUED', 'RUNNING'] } }, data: { status: 'FAILED' } });
  });
});

// ── Fix round 4 (money audit MED-1 … MED-4) ──────────────────────────────────────────────────────────────────────
describe('fix round 4', () => {
  const rec = (metadata: Record<string, unknown>) => ({ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', ...metadata } });

  it('MED-1: an identical re-download is LINKED to the release; a void withdraws its own, the linked and EVERY same-kind request of the period', async () => {
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pp_new', paid: { cf_p: ['A'] } } }] });
    await recordRelease(d as never, admin, preview([pay('A', 100)]), 'payoutReport', { exportRequestId: 'exp-2' });
    expect(d.auditLog.create.mock.calls[0][0]).toMatchObject({
      data: { entityType: 'POINTS_ENGINE_RELEASE_REDOWNLOAD', entityId: 'r1', metadata: { exportRequestId: 'exp-2' } },
    });

    const v = db();
    v.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', paid: { cf_p: ['A'] }, exportRequestId: 'exp-1' })).mockResolvedValueOnce(null);
    v.auditLog.findMany.mockImplementation(async (a: { where: { entityType: string; entityId?: unknown } }) =>
      a.where.entityType === 'POINTS_ENGINE_RELEASE_REDOWNLOAD' ? [{ entityId: 'r1', metadata: { exportRequestId: 'exp-2' } }] : [],
    );
    v.exportRequest.findMany.mockResolvedValue([
      { id: 'exp-1', params: { period: '2026-11' } },
      { id: 'exp-4', params: { period: '2026-11' } }, // another identical file of the month
      { id: 'exp-old', params: { period: '2026-10' } }, // another month — untouched
    ] as never);
    await voidRelease(inTx(v), gifsy, 'r1', 'not used for payment at all');
    expect(v.exportRequest.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', kind: { in: ['points-payout-report', 'points-payout-tracker'] } });
    const upd = v.exportRequest.updateMany.mock.calls.map((c) => c[0]) as Array<{ where: { id: { in: string[] }; status: unknown } }>;
    expect([...upd[0].where.id.in].sort()).toEqual(['exp-1', 'exp-2', 'exp-4']);
    expect(upd[0].where.status).toBe('READY');
    expect(upd[1].where.status).toEqual({ in: ['QUEUED', 'RUNNING'] });
  });

  it('MED-3: a lock-held check fails a stale build (request → FAILED) and voids its release; an unlocked read writes nothing', async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const mk = () => {
      const d = db({
        records: [{ id: 'r9', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_old', paid: { cf1: ['Z'] }, pending: true, exportRequestId: 'e9' } }],
        requests: [{ id: 'e9', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }],
      });
      return d;
    };
    const unlocked = mk();
    await assertNotPaidAgain(unlocked as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m));
    expect(unlocked.exportRequest.updateMany).not.toHaveBeenCalled();
    const locked = mk();
    await assertNotPaidAgain(locked as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(locked.exportRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'e9', clientId: 'bajaj', status: { in: ['QUEUED', 'RUNNING'] } },
      data: expect.objectContaining({ status: 'FAILED' }),
    });
    expect(locked.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ entityType: 'POINTS_ENGINE_RELEASE_VOID', entityId: 'r9', metadata: expect.objectContaining({ automatic: true }) }),
    });
  });

  it('MED-4: a payout report void ignores a POINTS batch paying the same outlets (other field); its own payout field still refuses', async () => {
    const pointsBatch = { id: 'bp', batchCode: 'CB-2026-11-010', status: 'CONFIRMED', period: '2026-11', rows: [{ outletId: 'A', fieldId: 'cf_points', amount: 900 }] };
    const ok = db({ batches: [pointsBatch] });
    ok.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', paid: { cf_p: ['A'] } })).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(ok), gifsy, 'r1', 'not used for payment at all')).resolves.toEqual({ voided: true });
    const used = db({ batches: [{ ...pointsBatch, rows: [{ outletId: 'A', fieldId: 'cf_p', amount: 50000 }] }] });
    used.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', paid: { cf_p: ['A'] } })).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(used), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(/looks uploaded/);
  });

  it('MED-2: voidFailedBuildRelease voids only a still-PENDING release with no ready / live file (not already void, not LIVE)', async () => {
    const { voidFailedBuildRelease } = await import('./points-compute-releases');
    const pendingRec = rec({ route: 'creditUpload', paid: { cf1: ['A'] }, pending: true, exportRequestId: 'e1' });
    // findFirst order: own release, its void, a READY mark of any of its files, then voidRelease (record, already-void).
    const go = async (lookups: unknown[], alive: unknown[] = []) => {
      const d = db();
      for (const l of lookups) d.auditLog.findFirst.mockResolvedValueOnce(l as never);
      d.exportRequest.findMany.mockResolvedValue(alive as never);
      const res = await voidFailedBuildRelease(inTx(d), d as never, admin, 'e1');
      return { res, d };
    };
    expect((await go([pendingRec, null, null, pendingRec, null])).res).toBe(true);
    expect((await go([pendingRec, null, { id: 'ready' }])).res).toBe(false);
    expect((await go([pendingRec, { id: 'void' }])).res).toBe(false);
    expect((await go([pendingRec, null, null], [{ id: 'e1' }])).res).toBe(false); // a file of it is READY / still building
    expect((await go([rec({ route: 'creditUpload', paid: {}, exportRequestId: 'e1' })])).res).toBe(false); // LIVE (not pending)
    expect((await go([null, null])).res).toBe(false);
  });
});

// ── Fix round 5 ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('fix round 5', () => {
  const rec = (metadata: Record<string, unknown>) => ({ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', ...metadata } });

  it('MED-A: a LINKED re-download reaching READY marks the release READY too (own request id)', async () => {
    const { confirmReleaseReady } = await import('./points-compute-releases');
    const d = db();
    d.auditLog.findFirst
      .mockResolvedValueOnce(null) // B: no READY yet
      .mockResolvedValueOnce({ entityId: 'r1' } as never) // B is linked to release r1
      .mockResolvedValueOnce(rec({ route: 'payoutReport', exportRequestId: 'A', pending: true }) as never)
      .mockResolvedValueOnce(null); // A: no READY yet
    await confirmReleaseReady(d as never, 'bajaj', 'B');
    const marks = d.auditLog.create.mock.calls.map((c) => (c[0] as { data: { entityType: string; entityId: string } }).data);
    expect(marks.map((m) => [m.entityType, m.entityId])).toEqual([
      ['POINTS_ENGINE_RELEASE_READY', 'B'],
      ['POINTS_ENGINE_RELEASE_READY', 'A'],
    ]);
  });

  it('MED-A: A and B concurrent — B READY, A then fails → the release stays (not voided); found through the link too', async () => {
    const { voidFailedBuildRelease } = await import('./points-compute-releases');
    const owner = rec({ route: 'payoutReport', paid: { fp: ['U1'] }, pending: true, exportRequestId: 'A' });
    const d = db();
    d.auditLog.findFirst
      .mockResolvedValueOnce(owner as never) // A's own release
      .mockResolvedValueOnce(null) // not void
      .mockResolvedValueOnce({ id: 'ready-A-via-B' } as never); // READY mark (written when B was READY)
    d.auditLog.findMany.mockResolvedValue([{ entityId: 'r1', metadata: { exportRequestId: 'B' } }] as never);
    await expect(voidFailedBuildRelease(inTx(d), d as never, admin, 'A')).resolves.toBe(false);
    expect(d.auditLog.findFirst.mock.calls[2][0]).toMatchObject({ where: { entityType: 'POINTS_ENGINE_RELEASE_READY', entityId: { in: ['A', 'B'] } } });
    expect(d.auditLog.create).not.toHaveBeenCalled();

    // B (a linked re-download) failing while A is still building: the release is found via the link and kept.
    const d2 = db();
    d2.auditLog.findFirst
      .mockResolvedValueOnce(null) // B owns no release
      .mockResolvedValueOnce({ entityId: 'r1' } as never) // link
      .mockResolvedValueOnce(owner as never)
      .mockResolvedValueOnce(null) // not void
      .mockResolvedValueOnce(null); // no READY
    d2.auditLog.findMany.mockResolvedValue([{ entityId: 'r1', metadata: { exportRequestId: 'B' } }] as never);
    d2.exportRequest.findMany.mockResolvedValue([{ id: 'A' }] as never); // A still RUNNING
    await expect(voidFailedBuildRelease(inTx(d2), d2 as never, admin, 'B')).resolves.toBe(false);
  });

  it('MED-C: a void never withdraws requests owned by / linked to ANOTHER non-voided release; a voided one’s are fair game', async () => {
    const v = db();
    v.auditLog.findFirst.mockResolvedValueOnce(rec({ route: 'payoutReport', paid: { cf_p: ['A'] }, exportRequestId: 'own' }) as never).mockResolvedValueOnce(null);
    v.auditLog.findMany.mockImplementation(async (a: { where: { entityType: string; entityId?: unknown } }) => {
      if (a.where.entityType === RELEASE_ENTITY) {
        return [
          { id: 'r1', metadata: { clientId: 'bajaj', exportRequestId: 'own' } },
          { id: 'r2', metadata: { clientId: 'bajaj', exportRequestId: 'live-own' } }, // another LIVE / PENDING release
          { id: 'r3', metadata: { clientId: 'bajaj', exportRequestId: 'void-own' } }, // a voided one
        ] as never;
      }
      if (a.where.entityType === RELEASE_VOID_ENTITY) return [{ entityId: 'r3', metadata: null }] as never;
      if (a.where.entityType === 'POINTS_ENGINE_RELEASE_REDOWNLOAD') {
        const ids = (a.where.entityId as { in?: string[] } | string);
        return typeof ids === 'string' ? [] : ([{ entityId: 'r2', metadata: { exportRequestId: 'live-linked' } }] as never);
      }
      return [];
    });
    v.exportRequest.findMany.mockResolvedValue(
      ['own', 'live-own', 'live-linked', 'void-own', 'stray'].map((id) => ({ id, params: { period: '2026-11' } })) as never,
    );
    await voidRelease(inTx(v), gifsy, 'r1', 'not used for payment at all');
    const upd = v.exportRequest.updateMany.mock.calls[0][0] as { where: { id: { in: string[] } } };
    expect([...upd.where.id.in].sort()).toEqual(['own', 'stray', 'void-own']);
  });

  it('L-a / L-b: a stale build is voided only when the check really failed it; a never-started build gets the queue wording', async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const mk = (req: Record<string, unknown>, count: number) => {
      const d = db({
        records: [{ id: 'r9', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_old', paid: { cf1: ['Z'] }, pending: true, exportRequestId: 'e9' } }],
        requests: [{ id: 'e9', createdAt: old, startedAt: null, heartbeatAt: null, ...req }],
      });
      d.exportRequest.updateMany.mockResolvedValue({ count } as never);
      return d;
    };
    // The update "lost" (count 0) and the re-read still shows it RUNNING (round 7) → not voided, and the release keeps
    // locking the period in this same check (refused).
    const finished = mk({ status: 'RUNNING', startedAt: old, heartbeatAt: old }, 0);
    await expect(
      assertNotPaidAgain(finished as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true }),
    ).rejects.toThrow(/still being prepared/);
    expect(finished.auditLog.create).not.toHaveBeenCalled();

    const queued = mk({ status: 'QUEUED' }, 1);
    await assertNotPaidAgain(queued as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(queued.exportRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'e9', clientId: 'bajaj', status: { in: ['QUEUED', 'RUNNING'] } },
      data: expect.objectContaining({ status: 'FAILED', error: 'The file was still waiting in the queue — request it again. Nothing was paid.' }),
    });
    expect(queued.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ entityType: 'POINTS_ENGINE_RELEASE_VOID', metadata: expect.objectContaining({ reason: 'The file was still waiting in the queue — request it again. Nothing was paid.' }) }),
    });
  });
});

// ── Fix round 6 — a release's state covers its OWN and every LINKED file ─────────────────────────────────────────
describe('fix round 6 — own + linked files', () => {
  const fresh = () => new Date(Date.now() - 60_000);
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  const rel = { id: 'r1', metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pt_file_1', paid: { fp: ['A'] }, pending: true, exportRequestId: 'O' } };
  const link = { entityId: 'r1', metadata: { exportRequestId: 'L' } };

  it('Scenario A: O failed, linked L still running → PENDING (blocks a DIFFERENT file); L READY → LIVE', async () => {
    const running = db({
      records: [rel], links: [link],
      requests: [{ id: 'O', status: 'FAILED', createdAt: fresh(), startedAt: fresh(), heartbeatAt: fresh() }, { id: 'L', status: 'RUNNING', createdAt: fresh(), startedAt: fresh(), heartbeatAt: fresh() }],
    });
    const p1 = await loadPriorReleases(running as never, 'bajaj', '2026-11', admin);
    expect(p1[0].state).toBe('PENDING');
    expect(running.exportRequest.findMany.mock.calls[0][0].where).toMatchObject({ id: { in: ['O', 'L'] }, clientId: 'bajaj' });
    expect(findConflicts(p1, 'payoutReport', 'pt_other_file', true)).toHaveLength(1); // a different file is refused

    const ready = db({
      records: [rel], links: [link], ready: ['L'],
      requests: [{ id: 'O', status: 'FAILED', createdAt: fresh(), startedAt: fresh(), heartbeatAt: fresh() }, { id: 'L', status: 'READY', createdAt: fresh(), startedAt: fresh(), heartbeatAt: fresh() }],
    });
    expect((await loadPriorReleases(ready as never, 'bajaj', '2026-11', admin))[0].state).toBe('LIVE');

    const allFailed = db({
      records: [rel], links: [link],
      requests: [{ id: 'O', status: 'FAILED', createdAt: fresh() }, { id: 'L', status: 'FAILED', createdAt: fresh() }],
    });
    expect((await loadPriorReleases(allFailed as never, 'bajaj', '2026-11', admin))[0].state).toBe('FAILED');
  });

  it('Scenario B: O stale for 30 min but linked L running → NOT stale, nothing failed, nothing voided', async () => {
    const d = db({
      records: [rel], links: [link],
      requests: [{ id: 'O', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'L', status: 'RUNNING', createdAt: fresh(), startedAt: fresh(), heartbeatAt: fresh() }],
    });
    const priors = await loadPriorReleases(d as never, 'bajaj', '2026-11', admin);
    expect(priors[0]).toMatchObject({ state: 'PENDING' });
    expect(priors[0].staleBuild).toBeUndefined();
    await assertNotPaidAgain(d as never, admin, preview([pts('B', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(d.exportRequest.updateMany).not.toHaveBeenCalled();
    expect(d.auditLog.create).not.toHaveBeenCalled();
  });

  it('all files stale → every one is failed and the release voided ONCE; if any file was not failed (finished meanwhile) → no void', async () => {
    const mk = (counts: number[]) => {
      const d = db({
        records: [rel], links: [link],
        requests: [{ id: 'O', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'L', status: 'QUEUED', createdAt: old, startedAt: null, heartbeatAt: null }],
      });
      counts.forEach((c) => d.exportRequest.updateMany.mockResolvedValueOnce({ count: c } as never));
      return d;
    };
    const both = mk([1, 1]);
    await assertNotPaidAgain(both as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(both.exportRequest.updateMany.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id)).toEqual(['O', 'L']);
    const voids = both.auditLog.create.mock.calls.filter((c) => (c[0] as { data: { entityType: string } }).data.entityType === RELEASE_VOID_ENTITY);
    expect(voids).toHaveLength(1);
    // Mixed (one stopped responding, one never started) → the "stopped responding" wording.
    expect((voids[0][0] as { data: { metadata: { reason: string } } }).data.metadata.reason).toBe(
      'The file build stopped responding — no file was produced, so nothing was paid.',
    );

    const partly = mk([1, 0]);
    await assertNotPaidAgain(partly as never, admin, preview([pts('A', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(partly.auditLog.create).not.toHaveBeenCalled();
  });
});

// ── Fix round 7 — a partly-failed stale check re-reads the release's files ──────────────────────────────────────────
describe('fix round 7 — failStaleBuilds re-read', () => {
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  const rel = { id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_file_1', paid: { cf1: ['A'] }, pending: true, exportRequestId: 'A' } };
  const link = { entityId: 'r1', metadata: { exportRequestId: 'B' } };
  const voidsOf = (d: ReturnType<typeof db>) =>
    d.auditLog.create.mock.calls.filter((c) => (c[0] as { data: { entityType: string } }).data.entityType === RELEASE_VOID_ENTITY);

  it('(a) LOW-1: linked B FAILED earlier, own A stale → A failed now; nothing ready / alive → the release is VOIDED', async () => {
    // Load: A stale RUNNING, B FAILED → staleRequestIds = [A]. The update of A "loses" (count 0), the re-read finds nothing alive.
    const d = db({
      records: [rel], links: [link],
      requests: [{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'B', status: 'FAILED', createdAt: old }],
    });
    d.exportRequest.updateMany.mockResolvedValueOnce({ count: 0 } as never);
    d.exportRequest.findMany
      .mockResolvedValueOnce([{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'B', status: 'FAILED', createdAt: old }] as never) // load
      .mockResolvedValueOnce([] as never); // re-read: none READY / EXPIRED / QUEUED / RUNNING
    await assertNotPaidAgain(d as never, admin, preview([pts('Z', 10)]), 'creditUpload', (m) => new Error(m), { lockHeld: true });
    expect(voidsOf(d)).toHaveLength(1);
    expect(d.exportRequest.findMany.mock.calls[1][0].where).toMatchObject({ id: { in: ['A', 'B'] }, clientId: 'bajaj' });
  });

  it('(b) LOW-2: A became READY between load and update (count 0) → LIVE in this transaction; a DIFFERENT file is refused', async () => {
    const d = db({ records: [rel], requests: [{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }] });
    d.exportRequest.updateMany.mockResolvedValueOnce({ count: 0 } as never);
    d.exportRequest.findMany
      .mockResolvedValueOnce([{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }] as never)
      .mockResolvedValueOnce([{ id: 'A', status: 'READY' }] as never);
    await expect(
      assertNotPaidAgain(d as never, admin, preview([pts('Z', 10)], { sourceKey: 'pe_other_file' }), 'creditUpload', (m) => new Error(m), { lockHeld: true }),
    ).rejects.toThrow(/has already been paid/);
    expect(voidsOf(d)).toHaveLength(0);
  });

  it('(c) LOW-2: the re-read shows a file RUNNING again → PENDING, still refuses a different file; nothing voided', async () => {
    const d = db({ records: [rel], links: [link], requests: [{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'B', status: 'FAILED', createdAt: old }] });
    d.exportRequest.updateMany.mockResolvedValueOnce({ count: 0 } as never);
    d.exportRequest.findMany
      .mockResolvedValueOnce([{ id: 'A', status: 'RUNNING', createdAt: old, startedAt: old, heartbeatAt: old }, { id: 'B', status: 'FAILED', createdAt: old }] as never)
      .mockResolvedValueOnce([{ id: 'A', status: 'RUNNING' }] as never);
    await expect(
      assertNotPaidAgain(d as never, admin, preview([pts('Z', 10)], { sourceKey: 'pe_other_file' }), 'creditUpload', (m) => new Error(m), { lockHeld: true }),
    ).rejects.toThrow(/still being prepared/);
    expect(voidsOf(d)).toHaveLength(0);
  });
});


describe('one credit file per month — returns exceeded sales (owner 2026-12-22)', () => {
  const on = (rows: ComputePreviewRow[], key = 'pe_on') => preview(rows, { sourceKey: key, allowNegativeRatePoints: true });

  it('an opted-in run: the credit file carries credits AND deductions (paid + deducted + signed net amounts); in-portal pairs stay positive-only', () => {
    const r = runReleaseOf(on([pts('A', 100), pts('B', -20), pts('B', 5)]), 'creditUpload');
    expect([...r.paid].sort()).toEqual([P('A'), P('B')]);
    expect([...(r.deducted ?? [])]).toEqual([P('B')]);
    expect([...(r.amounts ?? [])]).toEqual([[P('A'), 100], [P('B'), -15]]);
    expect([...runReleaseOf(on([pts('A', 100), pts('B', -20)]), 'directCredit').paid]).toEqual([P('A')]);
  });

  it('changedSinceMessage names every changed pair, both directions, and the remedy per release kind', () => {
    const fileP = prior({ amounts: new Map([[P('A'), 100], [P('C'), -20]]) });
    const run = runReleaseOf(on([pts('A', 120), pts('C', -30), pts('E', 50)]), 'creditUpload');
    expect(refusalMessage([fileP], '2026-11', 'creditUpload', run)).toBe(
      "Nov 2026's points were already released by the credit-upload file prepared on 2 Dec 2026 by Priya. Changed since: A (100 → 120), C (−20 → −30), E (new 50). " +
        'Void the unused credit-upload file (a Gifsy admin, on the Compute page, with a reason) — or, if it was uploaded, reverse that batch in full in Credits & Payouts (and undo its deductions), then void the file on the Compute page, then download again.',
    );
    const gone = runReleaseOf(on([pts('C', -20)]), 'creditUpload');
    expect(refusalMessage([fileP], '2026-11', 'creditUpload', gone)).toContain('Changed since: A (100 → removed).');
    const batchP = prior({ route: 'directCredit', batchCode: 'CB-1', batchStatus: 'CONFIRMED', amounts: new Map([[P('A'), 100]]) });
    expect(refusalMessage([batchP], '2026-11', 'creditUpload', gone)).toMatch(/Changed since: A \(100 → removed\), C \(new −20\)\. Reverse that batch in full in Credits & Payouts, then try again\.$/);
    // an earlier file with no recorded amounts (before the opt-in) → said so, never a made-up diff
    expect(refusalMessage([prior({})], '2026-11', 'creditUpload', gone)).toContain("Changed since: the earlier release's amounts were not recorded.");
  });

  it('the release row records amounts only for opted-in runs and deducted pairs only when the file carries deductions', async () => {
    const d = db();
    await recordRelease(d as never, admin, on([pts('A', 100), pts('B', -20)]), 'creditUpload', { exportRequestId: 'q1' });
    expect((d.auditLog.create.mock.calls[0][0] as any).data.metadata).toEqual(expect.objectContaining({ amounts: { cf1: { A: 100, B: -20 } }, deducted: { cf1: ['B'] } }));
    const d2 = db();
    await recordRelease(d2 as never, admin, preview([pts('A', 100)]), 'creditUpload', { exportRequestId: 'q2' });
    expect((d2.auditLog.create.mock.calls[0][0] as any).data.metadata.amounts).toBeUndefined();
    expect((d2.auditLog.create.mock.calls[0][0] as any).data.metadata.deducted).toBeUndefined();
  });

  it('void: a file that carried deductions also looks used when a batch holds a negative row of one of its outlets (any field); other files keep the original rule', async () => {
    const recD = { id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_on', paid: { cf1: ['A', 'B'] }, deducted: { cf1: ['B'] } } };
    const recN = { id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_off', paid: { cf1: ['B'] } } };
    const negBatch = { id: 'bu', batchCode: 'CB-UP', status: 'CONFIRMED', rows: [{ outletId: 'B', fieldId: 'cf9', amount: -20 }] };
    // the wallet actually deducted it (round 7: wallet truth for confirmed batches)
    const d = db({ batches: [negBatch], wallet: [{ id: 'w9', transactionType: 'DEBIT_ADJUSTMENT', referenceId: 'bu', points: -20, metadata: { kind: 'UPLOAD_DEDUCTION', outletCode: 'B', fieldId: 'cf9' } }] });
    d.auditLog.findFirst.mockResolvedValueOnce(recD).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(/This file looks uploaded — batch CB-UP/);
    const d2 = db({ batches: [negBatch] });
    d2.auditLog.findFirst.mockResolvedValueOnce(recN).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d2), gifsy, 'r1', 'not used for payment at all')).resolves.toEqual({ voided: true });
  });

  it('the releases panel refuses in-portal credit for a run with deductions', async () => {
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'pp_x', paid: { cf_p: ['Q'] } } }] });
    const v = await describeReleases(d as never, admin, runFactsOf(on([pts('A', 100), pts('C', -20)])));
    expect(v!.refused.directCredit).toBe("Nov 2026 has 1 deduction (e.g. C −20). In-portal credit can't deduct — download the credit file instead.");
  });
});

describe('round-6 audit', () => {
  const recD = { id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_on', paid: { cf1: ['A', 'B'] }, deducted: { cf1: ['B'] } } };
  const uploaded = { id: 'bu', batchCode: 'CB-UP', status: 'CONFIRMED', rows: [{ outletId: 'A', fieldId: 'cf1', amount: 100 }, { outletId: 'B', fieldId: 'cf1', amount: -20 }] };

  const ded = (id: string, batchId: string, outlet: string, points: number) => ({
    id, transactionType: 'DEBIT_ADJUSTMENT', referenceType: 'CREDIT_BATCH', referenceId: batchId, points: -points,
    metadata: { kind: 'UPLOAD_DEDUCTION', outletCode: outlet, fieldId: 'cf1' },
  });
  const giveBack = (forTx: string, points: number) => ({ id: `gb_${forTx}`, transactionType: 'CREDIT_REVERSAL', reversedCreditTxId: forTx, points });

  it('void of a deductions-carrying file follows WALLET truth: refused while a deduction stands; allowed after FULL reversal AND the deduction undone', async () => {
    const reversed = [{ batchId: 'bu', outletId: 'A', fieldId: 'cf1', approvedPaise: 100n, shortfallPaise: 0n }];
    const d = db({ batches: [uploaded], wallet: [ded('w1', 'bu', 'B', 20)] });
    d.auditLog.findFirst.mockResolvedValueOnce(recD).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(/looks uploaded — batch CB-UP/);
    const half = db({ batches: [uploaded], reversals: reversed, wallet: [ded('w1', 'bu', 'B', 20)] });
    half.auditLog.findFirst.mockResolvedValueOnce(recD).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(half), gifsy, 'r1', 'not used for payment at all')).rejects.toThrow(/looks uploaded — batch CB-UP/);
    const done = db({ batches: [uploaded], reversals: reversed, wallet: [ded('w1', 'bu', 'B', 20), giveBack('w1', 20)] });
    done.auditLog.findFirst.mockResolvedValueOnce(recD).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(done), gifsy, 'r1', 'not used for payment at all')).resolves.toEqual({ voided: true });
  });

  it('round 7: a deduction row SKIPPED at confirm (no wallet row) never blocks the void — after full reversal + undo of the applied ones it is allowed', async () => {
    const twoDed = { ...uploaded, rows: [...uploaded.rows, { outletId: 'C', fieldId: 'cf1', amount: -10 }] }; // C skipped at confirm
    const recDC = { id: 'r1', metadata: { ...recD.metadata, paid: { cf1: ['A', 'B', 'C'] }, deducted: { cf1: ['B', 'C'] } } };
    const d = db({
      batches: [twoDed],
      reversals: [{ batchId: 'bu', outletId: 'A', fieldId: 'cf1', approvedPaise: 100n, shortfallPaise: 0n }],
      wallet: [ded('w1', 'bu', 'B', 20), giveBack('w1', 20)], // only B was applied, and it was undone
    });
    d.auditLog.findFirst.mockResolvedValueOnce(recDC).mockResolvedValueOnce(null);
    await expect(voidRelease(inTx(d), gifsy, 'r1', 'not used for payment at all')).resolves.toEqual({ voided: true });
  });

  it('"Changed since" offers: void the unused file, or reverse the batch in full (and undo its deductions)', () => {
    const run = runReleaseOf(preview([pts('A', 120)], { allowNegativeRatePoints: true }), 'creditUpload');
    expect(refusalMessage([prior({ amounts: new Map([[P('A'), 100]]) })], '2026-11', 'creditUpload', run)).toMatch(
      /Changed since: A \(100 → 120\)\. Void the unused credit-upload file \(a Gifsy admin, on the Compute page, with a reason\) — or, if it was uploaded, reverse that batch in full in Credits & Payouts \(and undo its deductions\), then void the file on the Compute page, then download again\.$/,
    );
  });

  it('the in-portal refusal counts deduction ROWS and quotes the row\'s own points (not the pair\'s net)', async () => {
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'pp_x', paid: { cf_p: ['Q'] } } }] });
    const run = preview([pts('C', 40), pts('C', -30), pts('D', -10)], { allowNegativeRatePoints: true });
    const v = await describeReleases(d as never, admin, runFactsOf(run));
    expect(v!.refused.directCredit).toBe("Nov 2026 has 2 deductions (e.g. C −30). In-portal credit can't deduct — download the credit file instead.");
  });

  it('warning (round 7): judged on the WHOLE upload (all linked confirmed batches) and on wallet records — split upload = no alarm; skipped-at-confirm = warning; not uploaded = none', async () => {
    const credBatch = { id: 'b1', batchCode: 'CB-CRED', status: 'CONFIRMED', rows: [{ outletId: 'A', fieldId: 'cf1', amount: 100 }], sourceKind: null };
    const dedBatch = { id: 'b2', batchCode: 'CB-DED', status: 'CONFIRMED', rows: [{ outletId: 'B', fieldId: 'cf1', amount: -20 }], sourceKind: null };
    const mk = (batches: unknown[], wallet: Array<Record<string, unknown>>) => {
      const d = db({ records: [recD], wallet });
      d.creditBatch.findMany.mockImplementation(async (a: { where: { status?: unknown } }) => (a.where.status ? batches : []) as never);
      return d;
    };
    const run = runFactsOf(preview([pts('A', 100)]));
    // split upload: credits in one batch, the deduction in another, applied by the wallet → no warning
    expect((await describeReleases(mk([credBatch, dedBatch], [ded('w1', 'b2', 'B', 20)]) as never, admin, run))!.warnings).toBeUndefined();
    // the deduction row was in the batch but SKIPPED at confirm (no wallet row) → warning naming the upload
    expect((await describeReleases(mk([credBatch, dedBatch], []) as never, admin, run))!.warnings).toEqual([
      expect.stringMatching(/^1 deduction from the credit-upload file prepared on .* was not applied by the uploaded batches CB-CRED, CB-DED \(B\)\./),
    ]);
    // the upload left the negative row out entirely → warning
    expect((await describeReleases(mk([credBatch], []) as never, admin, run))!.warnings).toEqual([
      expect.stringMatching(/was not applied by the uploaded batch CB-CRED \(B\)/),
    ]);
    // nothing of the file uploaded yet → no warning
    expect((await describeReleases(mk([{ ...credBatch, rows: [{ outletId: 'Z', fieldId: 'cf1', amount: 5 }] }], []) as never, admin, run))!.warnings).toBeUndefined();
    // a file without deductions issues no wallet / batch-status query
    const plainFile = db({ records: [{ id: 'r2', metadata: { clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_x', paid: { cf1: ['A'] } } }] });
    await describeReleases(plainFile as never, admin, run);
    expect(plainFile.creditBatch.findMany.mock.calls.every((c) => !(c[0] as { where: { status?: unknown } }).where.status)).toBe(true);
    expect(plainFile.walletTransaction.findMany).not.toHaveBeenCalled();
  });

  it('a stale tab without pointsDeductionRows: the panel still refuses in-portal credit (rows derived on the server)', async () => {
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'pp_x', paid: { cf_p: ['Q'] } } }] });
    const facts = runFactsOf(preview([pts('A', 100), pts('C', -20)], { allowNegativeRatePoints: true }));
    delete facts.points.deductionRows;
    expect((await describeReleases(d as never, admin, facts))!.refused.directCredit).toBe(
      "Nov 2026 has 1 deduction (e.g. C −20). In-portal credit can't deduct — download the credit file instead.",
    );
  });
});

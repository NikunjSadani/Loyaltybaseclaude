// Pay a period ONCE (owner 2026-12-02). Run: npx jest src/points-engine/points-compute-releases.spec.ts
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  RELEASE_ENTITY,
  RELEASE_VOID_ENTITY,
  describeReleases,
  findConflicts,
  loadPriorReleases,
  recordRelease,
  refusalMessage,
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
    ruleVersionsUsed: [], sourceKey: 'pe_new', payoutKey: 'pp_new', ...over,
  };
}
const prior = (over: Partial<PriorRelease>): PriorRelease => ({
  id: 'r1', route: 'creditUpload', key: 'pe_old', at: new Date('2026-12-02T06:00:00Z'), byName: 'Priya',
  paid: new Set(), withheld: new Set(), fieldNames: {}, state: 'LIVE', ...over,
});
const P = (o: string, f = 'cf1') => `${o}\t${f}`;

function db(opts: {
  records?: Array<{ id: string; actorId?: string | null; createdAt?: Date; metadata: unknown }>;
  voids?: Array<{ entityId: string; metadata: unknown }>;
  batches?: Array<Record<string, unknown>>;
  reversals?: Array<Record<string, unknown>>;
  users?: Array<{ id: string; name: string }>;
} = {}) {
  return {
    auditLog: {
      findMany: jest.fn(async (a: { where: { entityType: string; entityId?: unknown } }) =>
        a.where.entityType === RELEASE_ENTITY
          ? (opts.records ?? []).map((r) => ({ actorId: 'u1', createdAt: new Date('2026-12-02T06:00:00Z'), ...r }))
          : opts.voids ?? [],
      ),
      findFirst: jest.fn(),
      create: jest.fn(async () => ({})),
    },
    creditBatch: { findMany: jest.fn(async (_a: { where: unknown }) => opts.batches ?? []) },
    creditReversal: { findMany: jest.fn(async (_a: { where: unknown }) => opts.reversals ?? []) },
    user: { findMany: jest.fn(async () => opts.users ?? [{ id: 'u1', name: 'Priya' }]) },
  };
}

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

describe('findConflicts', () => {
  const run = { paid: new Set([P('A'), P('B')]), withheld: new Set<string>(), fieldNames: {} };
  it('the IDENTICAL release (same path + key) is exempt; the same key on ANOTHER path is not (export then credit)', () => {
    const p = prior({ paid: new Set([P('A')]), key: 'pe_new' });
    expect(findConflicts([p], 'creditUpload', 'pe_new', run)).toEqual([]);
    expect(findConflicts([p], 'directCredit', 'pe_new', run)).toHaveLength(1);
  });
  it('overlap on any (outlet × field) refuses; a disjoint run (other outlets / fields) is fine', () => {
    expect(findConflicts([prior({ paid: new Set([P('B')]) })], 'creditUpload', 'pe_new', run)[0].overlap).toEqual([P('B')]);
    expect(findConflicts([prior({ paid: new Set([P('C'), P('A', 'cf9')]) })], 'creditUpload', 'pe_new', run)).toEqual([]);
  });
  it('paying a pair an earlier release WITHHELD for KYC refuses (lost for the period)', () => {
    const c = findConflicts([prior({ withheld: new Set([P('A')]) })], 'directCredit', 'pe_new', run);
    expect(c[0].lost).toEqual([P('A')]);
  });
  it('VOIDED / REVERSED releases never block; a run that pays nothing never conflicts', () => {
    expect(findConflicts([prior({ paid: new Set([P('A')]), state: 'VOIDED' })], 'creditUpload', 'pe_new', run)).toEqual([]);
    expect(findConflicts([prior({ paid: new Set([P('A')]), state: 'REVERSED' })], 'creditUpload', 'pe_new', run)).toEqual([]);
    expect(findConflicts([prior({ paid: new Set([P('A')]) })], 'creditUpload', 'pe_new', { ...run, paid: new Set() })).toEqual([]);
  });
});

describe('refusalMessage (plain, names the earlier release, date, who, and what to do)', () => {
  const run = { paid: new Set([P('A')]), withheld: new Set<string>(), fieldNames: { cf1: 'Monthly Points' } };
  it('earlier credit-upload file → void path named', () => {
    const m = refusalMessage(findConflicts([prior({ paid: new Set([P('A')]) })], 'directCredit', 'pe_new', run), '2026-11', 'directCredit', run);
    expect(m).toBe(
      'Nov 2026 was already paid for 1 outlet (A) — "Monthly Points" — by the credit-upload file downloaded on 2 Dec 2026 by Priya. ' +
        'A period is paid only once, so this in-portal credit is refused. If that file was never uploaded or sent, a Gifsy admin can void it on the Compute page (with a reason) and you can try again.',
    );
  });
  it('earlier batch awaiting confirmation / confirmed; withheld outlets lost; quarter label', () => {
    const pend = prior({ route: 'directCredit', batchCode: 'CB-2026-12-001', batchStatus: 'PENDING_CONFIRM', paid: new Set([P('A')]) });
    const m1 = refusalMessage(findConflicts([pend], 'creditUpload', 'pe_new', run), '2026-Q3', 'creditUpload', run);
    expect(m1).toContain('Oct–Dec 2026 was already paid for 1 outlet (A)');
    expect(m1).toContain('credit batch CB-2026-12-001 (in-portal credit, created on 2 Dec 2026 by Priya, awaiting confirmation)');
    expect(m1).toContain('confirm it in Credits & Payouts to pay this period; a new run cannot replace it.');
    const conf = { ...pend, batchStatus: 'CONFIRMED' };
    expect(refusalMessage(findConflicts([conf], 'creditUpload', 'pe_new', run), '2026-11', 'creditUpload', run)).toContain('Only a batch reversed in full');
    const lost = prior({ route: 'payoutReport', withheld: new Set([P('A')]) });
    expect(refusalMessage(findConflicts([lost], 'creditUpload', 'pe_new', run), '2026-11', 'creditUpload', run)).toBe(
      '1 outlet (A) was not paid for Nov 2026 by the payout report downloaded on 2 Dec 2026 by Priya because KYC was not approved or the owner account was inactive at the time. ' +
        'Outlets held back for KYC are not paid for that period, ever — re-running the period will not pay them.',
    );
  });
});

describe('loadPriorReleases', () => {
  it('records (tenant-checked) + voids + engine batches (live / reversed in full / pending), one query each, scoped', async () => {
    const d = db({
      records: [
        { id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_a', paid: { cf1: ['A'] }, withheld: { cf1: ['W'] } } },
        { id: 'r2', metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pp_a', paid: { cf_p: ['A'] } } },
        { id: 'rx', metadata: { clientId: 'deoleo', route: 'creditUpload', key: 'pe_x', paid: { cf1: ['A'] } } }, // other client: ignored
        { id: 'rb', metadata: { clientId: 'bajaj', route: 'directCredit', key: 'pe_b', batchId: 'b1', withheld: { cf1: ['W2'] } } },
      ],
      voids: [{ entityId: 'r2', metadata: { reason: 'never sent to the client' } }],
      batches: [
        { id: 'b1', batchCode: 'CB-2026-11-001', status: 'CONFIRMED', uploadedBy: 'u1', createdAt: new Date('2026-12-01T06:00:00Z'), sourceKey: 'pe_b', rows: [{ outletId: 'B', fieldId: 'cf1', amount: 100 }] },
        { id: 'b2', batchCode: 'CB-2026-11-002', status: 'CONFIRMED', uploadedBy: 'u1', createdAt: new Date('2026-12-01T07:00:00Z'), sourceKey: 'pe_c', rows: [{ outletId: 'C', fieldId: 'cf1', amount: 100 }, { outletId: 'C2', fieldId: 'cf1', amount: 0 }] },
        { id: 'b3', batchCode: 'CB-2026-11-003', status: 'PENDING_CONFIRM', uploadedBy: 'u1', createdAt: new Date('2026-12-01T08:00:00Z'), sourceKey: 'pe_d', rows: [{ outletId: 'D', fieldId: 'cf1', amount: 5 }] },
      ],
      reversals: [
        { batchId: 'b1', outletId: 'B', fieldId: 'cf1', approvedPaise: 40n }, // partly reversed → still LIVE
        { batchId: 'b2', outletId: 'C', fieldId: 'cf1', approvedPaise: 100n }, // fully reversed → REVERSED
      ],
    });
    const priors = await loadPriorReleases(d as never, 'bajaj', '2026-11');
    const by = new Map(priors.map((p) => [p.id, p]));
    expect(by.has('rx')).toBe(false);
    expect(by.get('r1')).toMatchObject({ state: 'LIVE', route: 'creditUpload', byName: 'Priya' });
    expect([...by.get('r1')!.withheld]).toEqual([P('W')]);
    expect(by.get('r2')).toMatchObject({ state: 'VOIDED', voidReason: 'never sent to the client' });
    expect(by.get('rb')).toMatchObject({ state: 'LIVE', batchCode: 'CB-2026-11-001', key: 'pe_b' });
    expect([...by.get('rb')!.withheld]).toEqual([P('W2')]);
    expect(by.get('batch:b2')).toMatchObject({ state: 'REVERSED' });
    expect(by.get('batch:b3')).toMatchObject({ state: 'LIVE', batchStatus: 'PENDING_CONFIRM' });
    // Scoping: the month's engine batches of the run's kind, this client; reversals only for confirmed batches.
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: '2026-11', sourceKind: 'POINTS_ENGINE' });
    expect(d.auditLog.findMany.mock.calls[0][0].where).toEqual({ entityType: RELEASE_ENTITY, entityId: 'bajaj:2026-11' });
    expect(d.creditReversal.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'bajaj', batchId: { in: ['b1', 'b2'] } });
  });

  it('a quarter run reads the quarter batches filed under its last month', async () => {
    const d = db();
    await loadPriorReleases(d as never, 'bajaj', '2026-Q3');
    expect(d.creditBatch.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: '2026-12', sourceKind: 'POINTS_ENGINE_QUARTER:2026-Q3' });
    expect(d.auditLog.findMany.mock.calls[0][0].where.entityId).toBe('bajaj:2026-Q3');
  });
});

describe('recordRelease', () => {
  it('records the paid + withheld pairs by field (tenant + period + path + key)', async () => {
    const d = db();
    await recordRelease(d as never, admin, preview([pts('A', 10), kyc('B')]), 'creditUpload', { exportRequestId: 'exp-1' });
    expect(d.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entityType: RELEASE_ENTITY, entityId: 'bajaj:2026-11', actorId: 'u1',
        metadata: expect.objectContaining({
          clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_new',
          paid: { cf1: ['A'] }, withheld: { cf1: ['B'] }, fieldNames: { cf1: 'Monthly Points' }, exportRequestId: 'exp-1',
        }),
      }),
    });
  });
  it('nothing released → no row; the identical live release already recorded → no second row', async () => {
    const d = db();
    await recordRelease(d as never, admin, preview([{ outletCode: 'E', kpiCode: 'K', status: 'NO_RULE' }]), 'creditUpload');
    expect(d.auditLog.create).not.toHaveBeenCalled();
    const d2 = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_new', paid: { cf1: ['A'] } } }] });
    await recordRelease(d2 as never, admin, preview([pts('A', 10)]), 'creditUpload');
    expect(d2.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('describeReleases (preview panel)', () => {
  it('lists every release + the exact refusal per path; undefined when the period has none', async () => {
    expect(await describeReleases(db() as never, 'bajaj', preview([pts('A', 10)]))).toBeUndefined();
    const d = db({ records: [{ id: 'r1', metadata: { clientId: 'bajaj', route: 'creditUpload', key: 'pe_old', paid: { cf1: ['A'] }, withheld: { cf1: ['W'] } } }] });
    const v = (await describeReleases(d as never, 'bajaj', preview([pts('A', 10), pay('A', 100)])))!;
    expect(v.items).toEqual([
      expect.objectContaining({ id: 'r1', route: 'creditUpload', paidOutlets: 1, withheldOutlets: 1, state: 'LIVE', voidable: true, what: 'the credit-upload file downloaded on 2 Dec 2026 by Priya' }),
    ]);
    expect(Object.keys(v.refused).sort()).toEqual(['creditUpload', 'directCredit']); // the payout field was not paid before
  });
});

describe('voidRelease (GIFSY ADMIN, reasoned, audited)', () => {
  const rec = (metadata: unknown) => ({ id: 'r1', metadata });
  it('voids a credit-upload / payout-report release of this client', async () => {
    const d = db();
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ clientId: 'bajaj', route: 'payoutReport', key: 'pp_a', period: '2026-11' })).mockResolvedValueOnce(null);
    await expect(voidRelease(d as never, gifsy, 'r1', '  never sent to the client  ')).resolves.toEqual({ voided: true });
    expect(d.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'REJECT', entityType: RELEASE_VOID_ENTITY, entityId: 'r1', actorId: 'g1',
        metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'pp_a', reason: 'never sent to the client' },
      }),
    });
  });
  it('refuses: short reason, another client, an in-portal batch, already void', async () => {
    const d = db();
    await expect(voidRelease(d as never, gifsy, 'r1', 'oops')).rejects.toBeInstanceOf(BadRequestException);
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ clientId: 'deoleo', route: 'creditUpload' }));
    await expect(voidRelease(d as never, gifsy, 'r1', 'never uploaded anywhere')).rejects.toBeInstanceOf(NotFoundException);
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ clientId: 'bajaj', route: 'directCredit' }));
    await expect(voidRelease(d as never, gifsy, 'r1', 'never uploaded anywhere')).rejects.toThrow(/reverse it in full/);
    d.auditLog.findFirst.mockResolvedValueOnce(rec({ clientId: 'bajaj', route: 'creditUpload' })).mockResolvedValueOnce({ id: 'v1' });
    await expect(voidRelease(d as never, gifsy, 'r1', 'never uploaded anywhere')).rejects.toThrow(/already void/);
    expect(d.auditLog.create).not.toHaveBeenCalled();
  });
});

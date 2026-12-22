/**
 * Owner decision 2026-12-22 item 6: a tenant WITHOUT `pointsEngine.allowNegativeRatePoints` behaves byte-identically to
 * origin/develop (d7f00ffb). DIFF-BASED: the same inputs go through today's release / export code AND a frozen copy of
 * develop's (`*.develop.fixture-spec.ts`), and every output is compared — pay-once pairs, conflicts, refusal texts,
 * recorded release rows, the releases panel, void decisions (incl. a batch holding a negative row: never widened), and the
 * credit-upload / preview / payout workbooks cell for cell. (The commit path's keys + batch are pinned separately by
 * points-compute.monthly-snapshot.spec.ts, recorded against the pre-change service.)
 */
import * as XLSX from 'xlsx';
import { BadRequestException, ConflictException } from '@nestjs/common';
import * as NOW from './points-compute-releases';
import * as DEV from './points-compute-releases.develop.fixture-spec';
import * as NOW_X from './points-compute-export.helper';
import * as DEV_X from './points-compute-export.helper.develop.fixture-spec';
import type { ComputePreview, ComputePreviewRow, ReleaseRoute } from './points-compute.types';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { collectXlsx } from '../exports/kinds/batch2/parity.support-spec';

const admin: JwtPayload = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' };
const gifsy: JwtPayload = { ...admin, sub: 'g1', role: 'GIFSY_ADMIN' };
const P = (o: string, f = 'cf1') => `${o}\t${f}`;

const pts = (code: string, points: number, fieldId = 'cf1', over: Partial<ComputePreviewRow> = {}): ComputePreviewRow => ({
  outletCode: code, outletName: `Outlet ${code}`, kpiCode: 'K', status: 'OK', awardType: 'POINTS', fieldId, fieldName: fieldId === 'cf1' ? 'Monthly Points' : 'Bonus', points, ...over,
});
const pay = (code: string, rupees: number): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'V', status: 'OK', awardType: 'PAYOUT', fieldId: 'cf_p', fieldName: 'Visibility', payoutRupees: rupees,
});
const kyc = (code: string, award: 'POINTS' | 'PAYOUT' = 'POINTS'): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'K', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: award, fieldId: award === 'PAYOUT' ? 'cf_p' : 'cf1', withheldAmount: 50, reason: 'KYC not approved',
});
/** An OFF tenant's run: no allowNegativeRatePoints, no deductions (its negative measures are held at 0). */
function offRun(key: string, extra: ComputePreviewRow[] = []): ComputePreview {
  const rows = [pts('A', 100), pts('B', 0), pts('C', 40, 'cf2'), pay('D', 500), kyc('E'), kyc('F', 'PAYOUT'), { outletCode: 'G', kpiCode: 'K', status: 'NO_RULE' as const, reason: 'No active rule' }, ...extra];
  return {
    clientId: 'bajaj', period: '2026-11', counts: { total: rows.length, ok: 4, skip: 2, error: 0, noRule: 1 }, totalPoints: 140, totalPayoutRupees: 500, rows,
    engineDisabled: false, directCreditEnabled: true, ruleVersionsUsed: [{ ruleId: 'r', version: 1 }], sourceKey: key, payoutKey: `pp_${key}`, filter: { program: null, kpiCode: null },
  };
}

const ROUTES: ReleaseRoute[] = ['creditUpload', 'directCredit', 'payoutReport'];
const plain = (r: { paid: Set<string>; withheld: Set<string>; fieldNames: Record<string, string> } & Record<string, unknown>) => ({
  keys: Object.keys(r).sort(), paid: [...r.paid].sort(), withheld: [...r.withheld].sort(), fieldNames: r.fieldNames,
});

function db(opts: { records?: Array<{ id: string; metadata: unknown }>; voids?: Array<{ entityId: string; metadata: unknown }>; batches?: Array<Record<string, unknown>> } = {}) {
  return {
    auditLog: {
      findMany: jest.fn(async (a: { where: { entityType: string } }) =>
        a.where.entityType === 'POINTS_ENGINE_RELEASE'
          ? (opts.records ?? []).map((r) => ({ actorId: 'u1', createdAt: new Date('2026-12-02T06:00:00Z'), ...r }))
          : a.where.entityType === 'POINTS_ENGINE_RELEASE_VOID' ? opts.voids ?? [] : [],
      ),
      findFirst: jest.fn(),
      create: jest.fn(async (_a: unknown) => ({ id: 'new_rec' })),
    },
    creditBatch: { findMany: jest.fn(async (_a: unknown) => opts.batches ?? []) },
    creditReversal: { findMany: jest.fn(async () => []) },
    user: { findMany: jest.fn(async () => [{ id: 'u1', name: 'Priya', role: 'CLIENT_ADMIN' }]) },
    exportRequest: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 1 })) },
    $executeRaw: jest.fn(async () => 0),
  };
}
const rec = (id: string, route: ReleaseRoute, key: string, paid: Record<string, string[]>) => ({ id, metadata: { clientId: 'bajaj', period: '2026-11', route, key, paid } });
const batch = (sourceKey: string, status = 'CONFIRMED', rows = [{ outletId: 'A', fieldId: 'cf1', amount: 100 }]) => ({
  id: 'b1', batchCode: 'CB-2026-11-001', status, uploadedBy: 'u1', createdAt: new Date('2026-12-01T06:00:00Z'), rows, sourceKey,
});

async function outcome(p: Promise<unknown>) {
  return p.then(
    () => 'ok',
    (e: Error) => `${e.constructor.name}: ${e.message}`,
  );
}

const SCENARIOS: Array<[string, Parameters<typeof db>[0]]> = [
  ['no earlier release', {}],
  ['earlier credit file, different run', { records: [rec('r1', 'creditUpload', 'pe_old', { cf1: ['A'] })] }],
  ['earlier credit file, identical run', { records: [rec('r1', 'creditUpload', 'pe_run', { cf1: ['A'], cf2: ['C'] })] }],
  ['earlier payout report', { records: [rec('r1', 'payoutReport', 'pp_old', { cf_p: ['D'] })] }],
  ['earlier in-portal batch (confirmed)', { batches: [batch('pe_old')] }],
  ['earlier in-portal batch (pending)', { batches: [batch('pe_old', 'PENDING_CONFIRM')] }],
  ['voided earlier file', { records: [rec('r1', 'creditUpload', 'pe_old', { cf1: ['A'] })], voids: [{ entityId: 'r1', metadata: { reason: 'x' } }] }],
];

describe('tenants WITHOUT the opt-in are byte-identical to develop (diff against a frozen copy of develop)', () => {
  const run = offRun('pe_run', [pts('H', 0, 'cf1', { returns: 'HELD_AT_ZERO', reason: 'Held at 0 — returns exceeded sales' })]);

  it('pay-once pairs per path (runReleaseOf) — same pairs, same keys (no amounts / deducted)', () => {
    for (const route of ROUTES) expect(plain(NOW.runReleaseOf(run, route) as never)).toEqual(plain(DEV.runReleaseOf(run, route) as never));
    expect(NOW.runFactsOf(run).points.run).toEqual(DEV.runFactsOf(run).points.run);
  });

  it.each(SCENARIOS)('%s: conflicts, refusal texts, assertNotPaidAgain, recorded release row and the releases panel are identical', async (_l, o) => {
    for (const route of ROUTES) {
      const [dn, dd] = [db(o), db(o)];
      const priorsNow = await NOW.loadPriorReleases(dn as never, 'bajaj', '2026-11', admin);
      const priorsDev = await DEV.loadPriorReleases(dd as never, 'bajaj', '2026-11', admin);
      const key = route === 'payoutReport' ? run.payoutKey : run.sourceKey;
      const cNow = NOW.findConflicts(priorsNow, route, key, true);
      const cDev = DEV.findConflicts(priorsDev, route, key, true);
      expect(cNow.map((p) => p.id)).toEqual(cDev.map((p) => p.id));
      if (cNow.length) {
        expect(NOW.refusalMessage(cNow, '2026-11', route, NOW.runReleaseOf(run, route))).toBe(DEV.refusalMessage(cDev, '2026-11', route, DEV.runReleaseOf(run, route)));
      }
      const refuse = (m: string) => new ConflictException(m);
      expect(await outcome(NOW.assertNotPaidAgain(db(o) as never, admin, run, route, refuse))).toBe(await outcome(DEV.assertNotPaidAgain(db(o) as never, admin, run, route, refuse)));
      const [rn, rd] = [db(o), db(o)];
      await NOW.recordRelease(rn as never, admin, run, route, route === 'directCredit' ? { batchId: 'b9', batchCode: 'CB-9' } : { exportRequestId: 'req1' });
      await DEV.recordRelease(rd as never, admin, run, route, route === 'directCredit' ? { batchId: 'b9', batchCode: 'CB-9' } : { exportRequestId: 'req1' });
      expect(rn.auditLog.create.mock.calls).toEqual(rd.auditLog.create.mock.calls);
    }
    expect(await NOW.describeReleases(db(o) as never, admin, NOW.runFactsOf(run))).toEqual(await DEV.describeReleases(db(o) as never, admin, DEV.runFactsOf(run)));
  });

  it('void decisions are identical — incl. a batch with a NEGATIVE row (an upload deduction) on the file\'s outlet: never widened for these tenants', async () => {
    const r = { id: 'r1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'creditUpload', key: 'pe_run', paid: { cf1: ['A'] } } };
    for (const rows of [[{ outletId: 'A', fieldId: 'cf9', amount: -20 }], [{ outletId: 'A', fieldId: 'cf1', amount: 100 }], [{ outletId: 'Z', fieldId: 'cf1', amount: 5 }]]) {
      const mk = () => {
        const d = db({ batches: [{ id: 'bx', batchCode: 'CB-X', status: 'CONFIRMED', rows, period: '2026-11' }] });
        d.auditLog.findFirst.mockResolvedValueOnce(r).mockResolvedValueOnce(null);
        return d;
      };
      const [dn, dd] = [mk(), mk()];
      const a = await outcome(NOW.voidRelease((fn) => fn(dn as never), gifsy, 'r1', 'not used for payment at all'));
      const b = await outcome(DEV.voidRelease((fn) => fn(dd as never), gifsy, 'r1', 'not used for payment at all'));
      expect(a).toBe(b);
      expect(dn.auditLog.create.mock.calls).toEqual(dd.auditLog.create.mock.calls);
    }
    void BadRequestException;
  });

  it('credit-upload file, preview report and payout report: identical workbooks (every sheet, every cell)', async () => {
    const book = async (write: (p: ComputePreview, w: never) => Promise<number>) => {
      const buf = await collectXlsx(async (w) => void (await write(offRun('pe_run'), w as never)));
      const wb = XLSX.read(buf, { type: 'buffer' });
      return wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' })]);
    };
    expect(await book(NOW_X.writeCreditUploadXlsx as never)).toEqual(await book(DEV_X.writeCreditUploadXlsx as never));
    expect(await book(NOW_X.writePreviewReportXlsx as never)).toEqual(await book(DEV_X.writePreviewReportXlsx as never));
    expect(await book(NOW_X.writePayoutReportXlsx as never)).toEqual(await book(DEV_X.writePayoutReportXlsx as never));
  });

  it('with a row HELD AT 0 by returns (Sales-Import tenants): credit file + payout report identical; the preview report differs ONLY by the documented Summary column', async () => {
    const held = offRun('pe_run', [pts('H', 0, 'cf1', { returns: 'HELD_AT_ZERO', reason: 'Held at 0 — returns exceeded sales', explanation: 'rate "n1": -10 × 5 → -50 → 0 pts' })]);
    const book = async (write: (p: ComputePreview, w: never) => Promise<number>) => {
      const buf = await collectXlsx(async (w) => void (await write(held, w as never)));
      const wb = XLSX.read(buf, { type: 'buffer' });
      return Object.fromEntries(wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json(wb.Sheets[n], { defval: '' }) as Array<Record<string, unknown>>]));
    };
    expect(await book(NOW_X.writeCreditUploadXlsx as never)).toEqual(await book(DEV_X.writeCreditUploadXlsx as never));
    expect(await book(NOW_X.writePayoutReportXlsx as never)).toEqual(await book(DEV_X.writePayoutReportXlsx as never));
    const now = await book(NOW_X.writePreviewReportXlsx as never);
    const dev = await book(DEV_X.writePreviewReportXlsx as never);
    expect(now['Preview Rows']).toEqual(dev['Preview Rows']); // the held row's reason is on the row itself (same text both)
    const { ['Rows Held at 0 (returns exceeded sales)']: heldCol, ...rest } = now.Summary[0];
    expect(heldCol).toBe(1); // the ONE documented difference
    expect(rest).toEqual(dev.Summary[0]);
  });

  it('the in-portal deduction refusal and the switch-OFF refusal never apply to them (no deduction rows exist)', () => {
    expect(offRun('pe_run').rows.some((r) => r.status === 'OK' && (r.points ?? 0) < 0)).toBe(false);
    expect(NOW.runReleaseOf(offRun('pe_run'), 'creditUpload').deducted).toBeUndefined();
    void P;
  });
});

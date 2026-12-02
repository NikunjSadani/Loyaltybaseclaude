// CLIENT-FORMAT payout report on the Compute page (owner 2026-12-02): the Bajaj tracker workbook, as a pay-once release.
// Run: npx jest src/exports/kinds/batch2/points-payout-tracker.kind.spec.ts
import { BadRequestException } from '@nestjs/common';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { ExportRefusedException, buildExportKindRegistry } from '../../export-kinds';
import { PointsComputeService } from '../../../points-engine/points-compute.service';
import type { ComputePreview, ComputePreviewRow } from '../../../points-engine/points-compute.types';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { PayoutTrackerDataService } from '../../../reports/payout-tracker/payout-tracker.data.service';
import { generateTrackerPack } from '../../../reports/payout-tracker/payout-tracker.generate';
import type { OutletInput, TrackerInput } from '../../../reports/payout-tracker/payout-tracker.types';
import {
  CLIENT_FORMAT_ONLY_MESSAGE,
  POINTS_COMPUTE_KINDS,
  POINTS_PAYOUT_REPORT_KIND,
  POINTS_PAYOUT_TRACKER_KIND,
  POINTS_PAYOUT_WORKING_KIND,
  trackerReleasePreview,
} from './points-compute.kinds';
import { BATCH2_EXPORT_KINDS } from '../batch2';
import { ctxFor, readBook, renderKind } from './parity.support-spec';

const XLSX_TIMEOUT = 30_000;
const ADMIN = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' } as JwtPayload;
const NOW = new Date('2026-12-02T06:00:00.000Z');

const outlet = (code: string, over: Partial<OutletInput> = {}): OutletInput => ({
  code, name: `Shop ${code}`, ownerName: 'Owner', zone: 'North', state: 'Delhi', town: 'Delhi', beat: 'Beat A', metro: 'Metro',
  sapCode: 'SAP1', dbName: 'Dist One', program: 'Unnati', subProgram: 'Unnati', outletTypeCode: 'SSS_TOT', outletTypeLabel: 'SSS TOT',
  gifsyApproved: true, visibility: 'APPROVED', chain: [], targets: { TOTAL: 1000, ADHO: 500 }, achievements: { TOTAL: 1100, ADHO: 600 },
  lastMonthTotal: 900, payout: { ADHO: { amount: 100, reason: null }, VISIBILITY: { amount: 500, reason: null } }, ...over,
});
// The tracker (mocked loader) puts only U1 on the file: K1 is not KYC-approved, H1 was held back (data check).
const INPUT: TrackerInput = {
  clientName: 'Bajaj Consumer Care', month: '2026-11', monthLabel: 'November 2026', salesAsOf: '30 Nov 2026', provisional: false,
  quarterLabel: 'Oct–Dec 2026', bonusPaidIn: 'December 2026', isQuarterEnd: false, outlets: [outlet('U1')], notes: [],
};
const pay = (code: string, kpiCode: string, payoutRupees: number, over: Partial<ComputePreviewRow> = {}): ComputePreviewRow => ({
  outletCode: code, kpiCode, status: 'OK', awardType: 'PAYOUT', fieldId: `f_${kpiCode}`, fieldName: kpiCode, payoutRupees, ...over,
});
const MONTHLY: ComputePreview = {
  clientId: 'bajaj', period: '2026-11', filter: { program: null, kpiCode: null },
  counts: { total: 5, ok: 4, skip: 1, error: 0, noRule: 0 }, totalPoints: 0, totalPayoutRupees: 1300,
  rows: [
    pay('U1', 'ADHO', 100),
    pay('U1', 'TOTAL', 500),
    pay('H1', 'ADHO', 200), // held back by the tracker → NOT paid by this file
    pay('U2', 'ADHO', 0), // paid 0 → nothing to record
    { outletCode: 'K1', kpiCode: 'ADHO', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'f_ADHO', withheldAmount: 300 },
  ],
  engineDisabled: false, directCreditEnabled: false, ruleVersionsUsed: [], sourceKey: 'pe_x', payoutKey: 'pp_nov',
};

function setup(opts: { trackerRow?: boolean; records?: unknown[] } = {}) {
  const compute = { previewCompute: jest.fn().mockResolvedValue(MONTHLY), refreshImportedMonths: jest.fn().mockResolvedValue(undefined) };
  const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: true }), getEffectiveSettings: jest.fn() };
  const prisma = {
    programSetting: { findUnique: jest.fn().mockResolvedValue(opts.trackerRow === false ? null : { settingValue: { enabled: true } }) },
    client: { findUnique: jest.fn().mockResolvedValue({ features: {}, status: 'ACTIVE' }) },
    salesImportApply: { findFirst: jest.fn().mockResolvedValue(null) },
    salesMonthStatus: { findUnique: jest.fn().mockResolvedValue(null) },
    auditLog: {
      create: jest.fn(async (a: { data: { entityType: string } }) => (a.data.entityType === 'POINTS_ENGINE_RELEASE' ? { id: 'rel_1' } : {})),
      findMany: jest.fn(async (a: { where: { entityType: string } }) => (a.where.entityType === 'POINTS_ENGINE_RELEASE' ? opts.records ?? [] : [])),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    creditBatch: { findMany: jest.fn().mockResolvedValue([]) },
    creditReversal: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const ctx = ctxFor(ADMIN, prisma, [[PointsComputeService, compute], [TenantSettingsService, settings]], NOW);
  const build = jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine').mockResolvedValue({ input: INPUT, monthly: MONTHLY });
  return { ctx, prisma, compute, build };
}
const params = (raw: Record<string, unknown> = { period: '2026-11' }) => POINTS_PAYOUT_TRACKER_KIND.parseParams(raw, ADMIN);
const releaseCreates = (s: ReturnType<typeof setup>) =>
  s.prisma.auditLog.create.mock.calls.filter((c: [{ data: { entityType: string } }]) => c[0].data.entityType === 'POINTS_ENGINE_RELEASE');

afterEach(() => jest.restoreAllMocks());

describe('points-payout-tracker kind (client-format payout report)', () => {
  it('builds EXACTLY the chosen month with the tracker loader, and the file = the email builder workbook for that month', async () => {
    const s = setup();
    const { buffer, rowCount } = await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    expect(s.build).toHaveBeenCalledWith('bajaj', '2026-11', NOW);
    const email = await generateTrackerPack(INPUT, NOW); // what the daily email attaches for 2026-11
    const got = readBook(buffer);
    const want = readBook(email.workbook);
    expect(got.names).toEqual(want.names);
    expect(got.sheets).toEqual(want.sheets); // same rows, totals, Summary, About — cell for cell
    expect(rowCount).toBe(email.rows.retail.length + email.rows.ws.length);
    // KYC-not-approved / held-back outlets are not on it; the Gifsy Approval column is there with its meaning intact.
    const retail = got.sheets['retail'].aoa as unknown[][];
    expect(retail[0]).toContain('Gifsy Approval');
    expect(retail.flat()).not.toContain('K1');
    expect(retail.flat()).not.toContain('H1');
    expect(POINTS_PAYOUT_TRACKER_KIND.fileName(params(), NOW)).toBe('Bajaj payout report - Nov 2026.xlsx');
  }, XLSX_TIMEOUT);

  it('is the month PAYOUT release: records exactly the payout pairs ON the file + the KYC-withheld ones', async () => {
    const s = setup();
    await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    const rec = releaseCreates(s);
    expect(rec).toHaveLength(1);
    expect(rec[0][0].data).toMatchObject({
      entityId: 'bajaj:2026-11',
      metadata: { route: 'payoutReport', key: 'pp_nov', paid: { f_ADHO: ['U1'], f_TOTAL: ['U1'] }, withheld: { f_ADHO: ['K1'] } },
    });
    expect(trackerReleasePreview(MONTHLY, ['U1']).rows.map((r) => r.outletCode)).toEqual(['U1', 'U1', 'K1']);
  }, XLSX_TIMEOUT);

  it('refused once the month is released (another run) — the identical re-download is allowed without a second record', async () => {
    const live = { id: 'r1', actorId: 'u7', createdAt: new Date('2026-12-01T06:00:00Z'), metadata: { clientId: 'bajaj', route: 'payoutReport', key: 'pp_oct_run', paid: { f_ADHO: ['U9'] } } };
    const s = setup({ records: [live] });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params())).rejects.toThrow(
      /^Nov 2026 has already been paid by the payout report downloaded on 1 Dec 2026 by Asha\. A period is paid only once/,
    );
    const same = setup({ records: [{ ...live, metadata: { ...live.metadata, key: 'pp_nov' } }] });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, same.ctx, params())).resolves.toBeDefined();
    expect(releaseCreates(same)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('same gates as the payout report: filtered run 400; quarter refused; a tenant without the format refused; stale key refused', async () => {
    const s = setup();
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params({ period: '2026-11', program: 'Unnati' }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params({ period: '2026-Q3' }))).rejects.toThrow(/month report/);
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, setup({ trackerRow: false }).ctx, params())).rejects.toThrow(/no payout report format of its own/);
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params({ period: '2026-11', expectedKey: 'pp_old' }))).rejects.toBeInstanceOf(ExportRefusedException);
    expect(releaseCreates(s)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('client-format tenant: the STANDARD payout report kind is refused for a month; the working file never records a release', async () => {
    const s = setup();
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, POINTS_PAYOUT_REPORT_KIND.parseParams({ period: '2026-11' }, ADMIN))).rejects.toThrow(CLIENT_FORMAT_ONLY_MESSAGE);
    const w = setup();
    await expect(renderKind(POINTS_PAYOUT_WORKING_KIND, w.ctx, POINTS_PAYOUT_WORKING_KIND.parseParams({ period: '2026-11' }, ADMIN))).resolves.toBeDefined();
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
    expect(releaseCreates(w)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('Deoleo-like tenant (no tracker row): the standard payout report kind runs as before (records its release)', async () => {
    const s = setup({ trackerRow: false });
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, POINTS_PAYOUT_REPORT_KIND.parseParams({ period: '2026-11' }, ADMIN))).resolves.toBeDefined();
    expect(releaseCreates(s)).toHaveLength(1);
  }, XLSX_TIMEOUT);

  it('both new kinds are registered (worker + Downloads) with points_rules:read, always heavy', () => {
    const reg = buildExportKindRegistry([BATCH2_EXPORT_KINDS]);
    for (const k of ['points-payout-tracker', 'points-payout-working']) {
      expect(reg.get(k)).toBeDefined();
      expect(reg.get(k)!.access).toEqual({ roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN'], permission: 'points_rules:read' });
      expect(reg.get(k)!.isHeavy({})).toBe(true);
    }
    expect(POINTS_COMPUTE_KINDS).toContain(POINTS_PAYOUT_TRACKER_KIND);
  });
});

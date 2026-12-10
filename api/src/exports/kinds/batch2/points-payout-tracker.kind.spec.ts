// CLIENT-FORMAT payout report on the Compute page (owner 2026-12-02): the Bajaj tracker workbook as the PAYMENT FILE.
// Run: npx jest src/exports/kinds/batch2/points-payout-tracker.kind.spec.ts
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { ExportRefusedException, buildExportKindRegistry } from '../../export-kinds';
import { PointsComputeService } from '../../../points-engine/points-compute.service';
import type { ComputePreview, ComputePreviewRow } from '../../../points-engine/points-compute.types';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { Msg91Service } from '../../../notifications/msg91.service';
import { PayoutTrackerDataService, type TrackerHeldOutlet } from '../../../reports/payout-tracker/payout-tracker.data.service';
import { generateTrackerPack } from '../../../reports/payout-tracker/payout-tracker.generate';
import { trackerFileKey } from '../../../reports/payout-tracker/payout-tracker.payment';
import type { OutletInput, TrackerInput } from '../../../reports/payout-tracker/payout-tracker.types';
import {
  CLIENT_FORMAT_ONLY_MESSAGE,
  POINTS_COMPUTE_KINDS,
  POINTS_PAYOUT_REPORT_KIND,
  POINTS_PAYOUT_TRACKER_KIND,
  POINTS_PAYOUT_WORKING_KIND,
  WORKING_FILE_BANNER,
  trackerReleasePreview,
} from './points-compute.kinds';
import { BATCH2_EXPORT_KINDS } from '../batch2';
import { ctxFor, readBook, renderKind } from './parity.support-spec';

const XLSX_TIMEOUT = 30_000;
const ADMIN = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'Asha' } as JwtPayload;
const NOW = new Date('2026-12-02T06:00:00.000Z');

const outlet = (code: string, over: Partial<OutletInput> = {}): OutletInput => ({
  code, name: `Shop ${code}`, ownerName: 'Owner', zone: 'North', state: 'Delhi', town: 'Delhi', beat: 'Beat A', metro: 'Metro',
  sapCode: 'SAP1', dbName: 'Dist One', program: 'Unnati', subProgram: 'Unnati', outletTypeCode: 'SSS_TOT', outletTypeLabel: 'SSS TOT',
  gifsyApproved: true, visibility: 'APPROVED', chain: [], targets: { TOTAL: 1000, ADHO: 500 }, achievements: { TOTAL: 1100, ADHO: 600 },
  lastMonthTotal: 900, payout: { ADHO: { amount: 100, reason: null }, VISIBILITY: { amount: 500, reason: null } }, ...over,
});
// The tracker (mocked loader) puts only U1 on the file; K1 is not KYC-approved (not on it, not a blocker).
const INPUT: TrackerInput = {
  clientName: 'Bajaj Consumer Care', month: '2026-11', monthLabel: 'November 2026', salesAsOf: '30 Nov 2026', provisional: false,
  quarterLabel: 'Oct–Dec 2026', bonusPaidIn: 'December 2026', isQuarterEnd: false, outlets: [outlet('U1')],
  notes: [{ audience: 'ops', text: '2 outlet(s) paid 0 — no rule for LINES: U7, U8' }],
};
const pay = (code: string, kpiCode: string, payoutRupees: number, over: Partial<ComputePreviewRow> = {}): ComputePreviewRow => ({
  outletCode: code, kpiCode, status: 'OK', awardType: 'PAYOUT', fieldId: `f_${kpiCode}`, fieldName: kpiCode, payoutRupees, ...over,
});
const MONTHLY: ComputePreview = {
  clientId: 'bajaj', period: '2026-11', filter: { program: null, kpiCode: null },
  counts: { total: 4, ok: 3, skip: 1, error: 0, noRule: 0 }, totalPoints: 0, totalPayoutRupees: 640,
  rows: [
    pay('U1', 'ADHO', 100),
    pay('U1', 'TOTAL', 500),
    pay('Z9', 'ADHO', 40), // pays in the engine but has no target / sales row → not in the month's outlet list
    { outletCode: 'K1', kpiCode: 'ADHO', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'f_ADHO', withheldAmount: 300 },
  ],
  engineDisabled: false, directCreditEnabled: false, ruleVersionsUsed: [{ ruleId: 'r_adho', version: 3 }], sourceKey: 'pe_x', payoutKey: 'pp_nov',
};

function setup(opts: { trackerRow?: boolean; records?: unknown[]; input?: TrackerInput; heldBack?: TrackerHeldOutlet[]; buildError?: Error; monthly?: ComputePreview } = {}) {
  const compute = { previewCompute: jest.fn().mockResolvedValue(MONTHLY), refreshImportedMonths: jest.fn().mockResolvedValue(undefined) };
  const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: true }), getEffectiveSettings: jest.fn() };
  const msg91 = { sendEmail: jest.fn().mockResolvedValue({ skipped: false }) };
  const prisma = {
    programSetting: {
      findUnique: jest.fn().mockResolvedValue(opts.trackerRow === false ? null : { settingValue: { enabled: true } }),
      findFirst: jest.fn().mockResolvedValue(null), // report recipients (ops heads-up) → defaults
    },
    pointsRule: { findMany: jest.fn().mockResolvedValue([{ ruleId: 'r_adho', version: 3, name: 'Unnati ADHO', effectiveFrom: new Date('2026-11-01T00:00:00Z') }]) },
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
    exportRequest: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue({ status: 'RUNNING', claimToken: null }), // still owned (round 6 L-1)
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const ctx = ctxFor(ADMIN, prisma, [[PointsComputeService, compute], [TenantSettingsService, settings], [Msg91Service, msg91]], NOW);
  const build = jest.spyOn(PayoutTrackerDataService.prototype, 'buildInputWithEngine');
  if (opts.buildError) build.mockRejectedValue(opts.buildError);
  else build.mockResolvedValue({ input: opts.input ?? INPUT, monthly: opts.monthly ?? MONTHLY, heldBack: opts.heldBack ?? [] });
  return { ctx, prisma, compute, build, msg91 };
}
const params = (raw: Record<string, unknown> = { period: '2026-11' }) => POINTS_PAYOUT_TRACKER_KIND.parseParams(raw, ADMIN);
const releaseCreates = (s: ReturnType<typeof setup>) =>
  s.prisma.auditLog.create.mock.calls.filter((c: [{ data: { entityType: string } }]) => c[0].data.entityType === 'POINTS_ENGINE_RELEASE');

afterEach(() => jest.restoreAllMocks());

describe('points-payout-tracker kind (client-format PAYMENT FILE)', () => {
  it('a rule version closed by a later version shows its whole window in "rules in force" (2026-12-10 hand-over)', async () => {
    const s = setup();
    s.prisma.pointsRule.findMany.mockResolvedValue([
      { ruleId: 'r_adho', version: 3, name: 'Unnati ADHO', effectiveFrom: new Date('2026-11-01T00:00:00Z'), effectiveTo: new Date('2026-11-30T00:00:00Z') },
    ]);
    const { buffer } = await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    const about = readBook(buffer).sheets['About'].aoa.flat().map(String);
    expect(about).toContain('Payouts (₹) and points are calculated by Gifsy using the programme rules in force for November 2026: Unnati ADHO v3 (1 Nov 2026 – 30 Nov 2026).');
  });

  it('builds EXACTLY the chosen month; sheets = the email builder for that month; About names the month (no "current figures")', async () => {
    const s = setup();
    const { buffer, rowCount } = await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    expect(s.build).toHaveBeenCalledWith('bajaj', '2026-11', NOW);
    const email = await generateTrackerPack(INPUT, NOW); // what the daily email attaches for 2026-11 (unchanged — owner D2)
    const got = readBook(buffer);
    const want = readBook(email.workbook);
    expect(got.names).toEqual(want.names);
    expect(got.sheets['retail']).toEqual(want.sheets['retail']); // same rows / totals, cell for cell
    expect(got.sheets['Ws']).toEqual(want.sheets['Ws']);
    expect(rowCount).toBe(email.rows.retail.length + email.rows.ws.length);
    const about = got.sheets['About'].aoa.flat().map(String);
    expect(about).toContain('Gifsy Approval = 1 when the outlet earns a payout / points for November 2026.');
    expect(about).toContain('Payouts (₹) and points are calculated by Gifsy using the programme rules in force for November 2026: Unnati ADHO v3 (from 1 Nov 2026).');
    expect(about).toContain('Sales team (SM/ASM/SO/ISR) shows current assignments as of 02 Dec 2026.');
    expect(about.join(' ')).not.toMatch(/current figures|in force from 1 Nov 2026\.|this month|last month/);
    const summary = got.sheets['Summary'].aoa.flat().map(String);
    expect(summary).toContain('Retail on ₹0 (November 2026)');
    expect(summary).toContain('October 2026 ₹0 - Retail');
    // The email's own workbook keeps its wording — and never gets the payment-file-only lines (L-d).
    const emailAbout = want.sheets['About'].aoa.flat().map(String);
    expect(emailAbout).toContain('Gifsy Approval = 1 when the outlet earns a payout / points in this report.');
    expect(emailAbout.join(' ')).not.toMatch(/Wholesale points \(Ws sheet\)|Sales team \(SM\/ASM\/SO\/ISR\)/);
    expect(about.join(' ')).toMatch(/Wholesale points \(Ws sheet\) are shown for information/);
    const retail = got.sheets['retail'].aoa as unknown[][];
    expect(retail[0]).toContain('Gifsy Approval');
    expect(retail.flat()).not.toContain('K1');
    expect(POINTS_PAYOUT_TRACKER_KIND.fileName(params(), NOW)).toBe('Bajaj payout report - Nov 2026.xlsx');
    // Owner 2026-12-08: the DAILY tracker was renamed "RLP and BSC MTD Tracker" with no provisional wording — the
    // payment file keeps its own title + About Status row.
    expect(got.sheets['Summary'].aoa[0][0]).toBe('Bajaj Consumer Care — Payout Tracker — November 2026');
    expect(about).toContain('Status');
    expect(about).toContain('FINAL — November 2026 is closed.');
    expect(want.sheets['Summary'].aoa[0][0]).toBe('RLP and BSC MTD Tracker — November 2026');
    expect(emailAbout).not.toContain('Status');
    expect(email.fileName).toBe('Bajaj-Consumer-Care-RLP-BSC-MTD-Tracker-2026-11.xlsx');
    const openMonth = await generateTrackerPack({ ...INPUT, provisional: true }, NOW);
    expect(openMonth.fileName).toBe('Bajaj-Consumer-Care-RLP-BSC-MTD-Tracker-2026-11.xlsx');
    expect(openMonth.email.subject).toBe('RLP and BSC MTD Tracker – November 2026');
    expect(openMonth.email.html + openMonth.email.text).not.toMatch(/provisional|not a payment file|will change/i);
  }, XLSX_TIMEOUT);

  it('release identity = the FILE hash; recorded PENDING with the paid / withheld pairs; onReady turns it LIVE', async () => {
    const s = setup();
    s.ctx.requestId = 'exp-9';
    await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    const pack = await generateTrackerPack(INPUT, NOW);
    const rec = releaseCreates(s);
    expect(rec).toHaveLength(1);
    expect(rec[0][0].data).toMatchObject({
      entityId: 'bajaj:2026-11',
      metadata: {
        route: 'payoutReport', key: trackerFileKey('pp_nov', pack), pending: true, exportRequestId: 'exp-9', formatName: 'Bajaj',
        paid: { f_ADHO: ['U1'], f_TOTAL: ['U1'] }, withheld: { f_ADHO: ['K1'] },
      },
    });
    expect(trackerReleasePreview(MONTHLY, ['U1']).rows.map((r) => r.outletCode)).toEqual(['U1', 'U1', 'K1']);
    await POINTS_PAYOUT_TRACKER_KIND.onReady!(s.ctx, params());
    expect(s.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ entityType: 'POINTS_ENGINE_RELEASE_READY', entityId: 'exp-9' }),
    });
  }, XLSX_TIMEOUT);

  it('the identical file re-downloads (same file hash) without a second record; a DIFFERENT file for the month is refused', async () => {
    const pack = await generateTrackerPack(INPUT, NOW);
    const rec = (key: string) => ({ id: 'r1', actorId: 'u7', createdAt: new Date('2026-12-01T06:00:00Z'), metadata: { clientId: 'bajaj', route: 'payoutReport', key, formatName: 'Bajaj', paid: { f_ADHO: ['U1'] } } });
    const same = setup({ records: [rec(trackerFileKey('pp_nov', pack))] });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, same.ctx, params())).resolves.toBeDefined();
    expect(releaseCreates(same)).toHaveLength(0);
    const other = setup({ records: [rec('pt_some_other_file')] });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, other.ctx, params())).rejects.toThrow(
      /^Nov 2026 has already been paid by the payout report \(Bajaj format\) prepared on 1 Dec 2026 by Asha\. A period is paid only once/,
    );
  }, XLSX_TIMEOUT);

  it('owner D1: ANY held-back / exception outlet BLOCKS the payment file (plain list); KYC-withheld outlets do not', async () => {
    const held = setup({ heldBack: [{ code: 'H1', name: 'Shop H1', programme: 'Unnati', reasons: ['ADHO (rule Unnati ADHO): engine error'] }] });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, held.ctx, params())).rejects.toThrow(
      'The November 2026 payment file cannot be made while 1 outlet has a data problem — fix it first (a period is paid only once): H1 (Unnati): ADHO (rule Unnati ADHO): engine error',
    );
    // X1 (unknown programme → Exceptions sheet) EARNS ₹70 in the engine → it would lose money → blocks.
    const exc = setup({ input: { ...INPUT, outlets: [outlet('U1'), outlet('X1', { program: 'Mystery' })] }, monthly: { ...MONTHLY, rows: [...MONTHLY.rows, pay('X1', 'ADHO', 70)] } });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, exc.ctx, params())).rejects.toThrow(/1 outlet has a data problem .* X1: /);
    expect(releaseCreates(held)).toHaveLength(0);
    expect(releaseCreates(exc)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('refusals are plain Downloads-page refusals: filtered run, quarter, no format, month NOT closed, tracker refusals, stale key', async () => {
    const s = setup();
    const refused = async (p: Record<string, unknown>, st = s) => {
      const e = await renderKind(POINTS_PAYOUT_TRACKER_KIND, st.ctx, params(p)).catch((x) => x);
      expect(e).toBeInstanceOf(ExportRefusedException);
      return String(e.message);
    };
    expect(await refused({ period: '2026-11', expectedKey: 'pp_old' })).toMatch(/computation changed/);
    expect(await refused({ period: '2026-11', program: 'Unnati' })).toBe('To pay a period, run it for all programmes and KPIs at once — a period is paid only once.');
    expect(await refused({ period: '2026-Q3' })).toMatch(/month report/);
    expect(await refused({ period: '2026-11' }, setup({ trackerRow: false }))).toMatch(/no payout report format of its own/);
    expect(await refused({ period: '2026-11' }, setup({ input: { ...INPUT, provisional: true } }))).toMatch(/November 2026 is not closed yet/);
    const { BadRequestException } = await import('@nestjs/common');
    expect(await refused({ period: '2026-11' }, setup({ buildError: new BadRequestException('Payout tracker: the points engine is switched OFF for this tenant') }))).toMatch(/switched OFF/);
    expect(releaseCreates(s)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('MED-2: a failed write does NOT void from inside run() (a stop / requeue retries it); the worker FAILED hook does', async () => {
    const s = setup();
    s.ctx.requestId = 'exp-9';
    const out = { addSheet: jest.fn(), finish: jest.fn(), rowCount: 0, writeWorkbook: jest.fn().mockRejectedValue(new Error('upload failed')) };
    await expect(POINTS_PAYOUT_TRACKER_KIND.run(s.ctx, params(), out as never)).rejects.toThrow('upload failed');
    const voids = () => s.prisma.auditLog.create.mock.calls.filter((c: [{ data: { entityType: string } }]) => c[0].data.entityType === 'POINTS_ENGINE_RELEASE_VOID');
    expect(voids()).toHaveLength(0); // still PENDING
    // The worker recorded the request FAILED → onFailed voids THIS request's pending release.
    s.prisma.auditLog.findFirst
      .mockResolvedValueOnce({ id: 'rel_1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'k', paid: { f_ADHO: ['U1'] }, exportRequestId: 'exp-9', pending: true } })
      .mockResolvedValueOnce(null) // no READY row
      .mockResolvedValueOnce(null) // not voided yet
      .mockResolvedValueOnce({ id: 'rel_1', metadata: { clientId: 'bajaj', period: '2026-11', route: 'payoutReport', key: 'k', paid: { f_ADHO: ['U1'] }, exportRequestId: 'exp-9', pending: true } })
      .mockResolvedValueOnce(null);
    await POINTS_PAYOUT_TRACKER_KIND.onFailed!(s.ctx, params(), 'upload failed');
    expect(voids()).toHaveLength(1);
    expect(voids()[0][0].data).toMatchObject({ entityId: 'rel_1', metadata: { automatic: true } });
  }, XLSX_TIMEOUT);

  it('MED-2: the retried build of the SAME request (after a stop / requeue) sees its own PENDING release and completes', async () => {
    const pack = await generateTrackerPack(INPUT, NOW);
    const own = {
      id: 'rel_1', actorId: 'u7', createdAt: new Date(Date.now() - 60_000),
      metadata: { clientId: 'bajaj', route: 'payoutReport', key: trackerFileKey('pp_nov', pack), paid: { f_ADHO: ['U1'] }, pending: true, exportRequestId: 'exp-9' },
    };
    const s = setup({ records: [own] });
    s.ctx.requestId = 'exp-9';
    s.prisma.exportRequest.findMany.mockResolvedValue([{ id: 'exp-9', status: 'RUNNING', createdAt: new Date(), startedAt: new Date(), heartbeatAt: new Date() }]);
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params())).resolves.toBeDefined();
    expect(releaseCreates(s)).toHaveLength(0); // no second release; the same one completes on READY
  }, XLSX_TIMEOUT);

  it('ops heads-up with the data notes is sent like the email path (best-effort)', async () => {
    const s = setup();
    await renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params());
    expect(s.msg91.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Payment file Bajaj Consumer Care 2026-11: 1 data note(s)' }));
  }, XLSX_TIMEOUT);

  it('client-format tenant: the STANDARD payout kind is refused for a month; the working file has its banner and never records', async () => {
    const s = setup();
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, POINTS_PAYOUT_REPORT_KIND.parseParams({ period: '2026-11' }, ADMIN))).rejects.toThrow(CLIENT_FORMAT_ONLY_MESSAGE);
    const w = setup();
    const { buffer } = await renderKind(POINTS_PAYOUT_WORKING_KIND, w.ctx, POINTS_PAYOUT_WORKING_KIND.parseParams({ period: '2026-11' }, ADMIN));
    const book = readBook(buffer);
    expect(book.names[0]).toBe('Internal working file');
    expect(book.sheets['Internal working file'].aoa[0]).toEqual([WORKING_FILE_BANNER]);
    expect(w.prisma.$transaction).not.toHaveBeenCalled();
    expect(releaseCreates(w)).toHaveLength(0);
  }, XLSX_TIMEOUT);

  it('Deoleo-like tenant (no tracker row): the standard payout report kind runs as before (records its release)', async () => {
    const s = setup({ trackerRow: false });
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, POINTS_PAYOUT_REPORT_KIND.parseParams({ period: '2026-11' }, ADMIN))).resolves.toBeDefined();
    expect(releaseCreates(s)).toHaveLength(1);
  }, XLSX_TIMEOUT);

  it('both new kinds are registered (worker + Downloads) with points_rules:read, always heavy; the money kinds have onReady', () => {
    const reg = buildExportKindRegistry([BATCH2_EXPORT_KINDS]);
    for (const k of ['points-payout-tracker', 'points-payout-working']) {
      expect(reg.get(k)).toBeDefined();
      expect(reg.get(k)!.access).toEqual({ roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN'], permission: 'points_rules:read' });
      expect(reg.get(k)!.isHeavy({})).toBe(true);
    }
    expect(POINTS_COMPUTE_KINDS).toContain(POINTS_PAYOUT_TRACKER_KIND);
    for (const k of ['points-payout-tracker', 'points-credit-upload', 'points-payout-report']) {
      expect(reg.get(k)!.onReady).toBeDefined();
      expect(reg.get(k)!.onFailed).toBeDefined();
    }
    for (const k of ['points-payout-working', 'points-preview-report']) {
      expect(reg.get(k)!.onReady).toBeUndefined();
      expect(reg.get(k)!.onFailed).toBeUndefined();
    }
  });
});

describe('points-payout-tracker kind — round 6 L-1', () => {
  it('a withdrawn request (FAILED by a void) is refused under the lock and records nothing', async () => {
    const s = setup();
    s.ctx.requestId = 'exp-9';
    s.prisma.exportRequest.findFirst.mockResolvedValue({ status: 'FAILED', claimToken: null });
    await expect(renderKind(POINTS_PAYOUT_TRACKER_KIND, s.ctx, params())).rejects.toThrow(/withdrawn or taken over/);
    expect(releaseCreates(s)).toHaveLength(0);
  }, XLSX_TIMEOUT);
});

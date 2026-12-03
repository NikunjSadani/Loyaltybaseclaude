// Strict pay-once at the routes (owner 2026-12-02): a filtered money download is refused BEFORE it is queued.
import { BadRequestException } from '@nestjs/common';
import { PointsComputeController } from './points-compute.controller';
import { UNFILTERED_ONLY_MESSAGE } from './points-compute-releases';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

const user: JwtPayload = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' };

function make() {
  const compute = {
    previewCompute: jest.fn().mockResolvedValue({ period: '2026-07', rows: [] }),
    describeReleases: jest.fn().mockResolvedValue(undefined),
    releasesStatus: jest.fn().mockResolvedValue(undefined),
    payoutReportFormat: jest.fn().mockResolvedValue('STANDARD'),
  };
  const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: true }) };
  const exportsSvc = { respond: jest.fn().mockResolvedValue({ queued: true }) };
  const ctrl = new PointsComputeController(compute as never, settings as never, exportsSvc as never, {} as never);
  return { ctrl, compute, exportsSvc };
}

describe('PointsComputeController — strict pay-once routes', () => {
  it('credit-upload file / payout report from a FILTERED run → 400 with the page words, nothing queued', async () => {
    const { ctrl, exportsSvc } = make();
    const res = {} as never;
    await expect(ctrl.export(user, { period: '2026-07', program: 'GOLD' }, res)).rejects.toThrow(new BadRequestException(UNFILTERED_ONLY_MESSAGE));
    await expect(ctrl.payoutReport(user, { period: '2026-07', kpiCode: 'K' }, res)).rejects.toBeInstanceOf(BadRequestException);
    expect(exportsSvc.respond).not.toHaveBeenCalled();
    // The review report of a filtered run is allowed.
    await ctrl.previewReport(user, { period: '2026-07', program: 'GOLD' }, res);
    expect(exportsSvc.respond).toHaveBeenCalledWith(res, user, 'points-preview-report', { period: '2026-07', program: 'GOLD' });
  });

  it('unfiltered money downloads are queued; the preview carries `releases` only when the period has any', async () => {
    const { ctrl, compute, exportsSvc } = make();
    await ctrl.export(user, { period: '2026-07' }, {} as never);
    await ctrl.payoutReport(user, { period: '2026-07' }, {} as never);
    expect(exportsSvc.respond).toHaveBeenCalledTimes(2);
    expect(await ctrl.preview(user, { period: '2026-07' })).not.toHaveProperty('releases');
    compute.describeReleases.mockResolvedValue({ items: [{ id: 'r1' }], refused: {} });
    expect(await ctrl.preview(user, { period: '2026-07' })).toMatchObject({ releases: { items: [{ id: 'r1' }] } });
    expect(await ctrl.preview(user, { period: '2026-07' })).not.toHaveProperty('payoutReportFormat'); // standard tenant: unchanged
  });

  it('client-format tenant (Bajaj): the payout report route queues the client workbook kind; preview says so; working file route', async () => {
    const { ctrl, compute, exportsSvc } = make();
    compute.payoutReportFormat.mockResolvedValue('CLIENT_TRACKER');
    await ctrl.payoutReport(user, { period: '2026-11' }, {} as never);
    expect(exportsSvc.respond).toHaveBeenLastCalledWith({}, user, 'points-payout-tracker', { period: '2026-11' });
    expect(compute.payoutReportFormat).toHaveBeenCalledWith('bajaj', '2026-11');
    expect(await ctrl.preview(user, { period: '2026-11' })).toMatchObject({ payoutReportFormat: 'CLIENT_TRACKER', payoutReportFormatName: 'Bajaj' });
    await ctrl.payoutWorkingFile(user, { period: '2026-11' }, {} as never);
    expect(exportsSvc.respond).toHaveBeenLastCalledWith({}, user, 'points-payout-working', { period: '2026-11' });
  });

  it('releases/status refreshes the panel (empty when the period has no release)', async () => {
    const { ctrl, compute } = make();
    const dto = { period: '2026-07', sourceKey: 'pe', payoutKey: 'pp', pointsPaid: ['A\tcf1'], payoutPaid: [], filtered: false };
    expect(await ctrl.releasesStatus(user, dto)).toEqual({ items: [], refused: {} });
    expect(compute.releasesStatus).toHaveBeenCalledWith(user, dto);
  });
});

describe('PointsComputeController — client-format payment file pre-check', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns blockers, notes, reconciliation and the pay-once refusal for this exact file — records nothing', async () => {
    const payment = jest.requireActual('../reports/payout-tracker/payout-tracker.payment');
    const prep = {
      monthly: { payoutKey: 'pp_1' },
      release: { period: '2026-11', rows: [] },
      fileKey: 'pt_1',
      blockers: [{ code: 'H1', name: null, programme: 'Unnati', reasons: ['engine error'], kind: 'HELD_BACK' }],
      reconciliation: { previewPayout: 840, filePayout: 600, kycWithheld: { amount: 6043, outlets: 1 }, notOnFile: [], other: 0 },
      fileTotals: { retailPayout: 600, wsPoints: 0, retailOutlets: 1, wsOutlets: 0 },
      notes: { client: [], ops: ['x'] },
    };
    jest.spyOn(payment, 'prepareTrackerPayment').mockResolvedValue(prep);
    jest.spyOn(payment, 'trackerPayOnceRefusal').mockResolvedValue('Nov 2026 has already been paid …');
    const { ctrl } = make();
    await expect(ctrl.trackerPaymentCheck(user, { period: '2026-11' })).resolves.toEqual({
      formatName: 'Bajaj', period: '2026-11', blockers: prep.blockers, alreadyPaid: 'Nov 2026 has already been paid …',
      reconciliation: prep.reconciliation, fileTotals: prep.fileTotals, notes: prep.notes,
    });
  });

  it('a refusal (e.g. month not closed) comes back as data for the page, not an error', async () => {
    const payment = jest.requireActual('../reports/payout-tracker/payout-tracker.payment');
    const { ExportRefusedException } = jest.requireActual('../exports/export-kinds');
    jest.spyOn(payment, 'prepareTrackerPayment').mockRejectedValue(new ExportRefusedException('November 2026 is not closed yet — …'));
    const { ctrl } = make();
    await expect(ctrl.trackerPaymentCheck(user, { period: '2026-11' })).resolves.toMatchObject({ refusal: 'November 2026 is not closed yet — …', blockers: [] });
  });
});

describe('PointsComputeController — pre-check cache (audit L1)', () => {
  afterEach(() => jest.restoreAllMocks());
  it('reuses a check of the SAME run for ≤ 10 min; `fresh` or another payoutKey rebuilds', async () => {
    const payment = jest.requireActual('../reports/payout-tracker/payout-tracker.payment');
    const prep = (key: string) => ({
      monthly: { payoutKey: key }, release: { period: '2026-11', rows: [] }, fileKey: 'pt_c',
      blockers: [], reconciliation: undefined, fileTotals: undefined, notes: { client: [], ops: [] },
    });
    const build = jest.spyOn(payment, 'prepareTrackerPayment').mockImplementation(async () => prep('pp_c1'));
    jest.spyOn(payment, 'trackerPayOnceRefusal').mockResolvedValue(null);
    const { ctrl } = make();
    const u = { ...user, clientId: 'cache-tenant' };
    await ctrl.trackerPaymentCheck(u, { period: '2026-11', payoutKey: 'pp_c1' }); // first: built (no cache yet)
    await ctrl.trackerPaymentCheck(u, { period: '2026-11', payoutKey: 'pp_c1' }); // cached
    expect(build).toHaveBeenCalledTimes(1);
    await ctrl.trackerPaymentCheck(u, { period: '2026-11', payoutKey: 'pp_c1', fresh: true }); // after a payout download / void
    expect(build).toHaveBeenCalledTimes(2);
    await ctrl.trackerPaymentCheck(u, { period: '2026-11', payoutKey: 'pp_other' }); // a different run
    expect(build).toHaveBeenCalledTimes(3);
    await ctrl.trackerPaymentCheck(u, { period: '2026-11' }); // no key → never cached
    expect(build).toHaveBeenCalledTimes(4);
  });
});

describe('PointsComputeController — pre-check cache holds only the SMALL answer (audit H1)', () => {
  const heavyPrep = (key: string) => ({
    monthly: { payoutKey: key, rows: new Array(1000).fill({ outletCode: 'X' }) },
    input: { outlets: new Array(1000).fill({}) },
    pack: { workbook: Buffer.alloc(1024), rows: { retail: [], ws: [], exceptions: [] } },
    release: {
      period: '2026-11',
      rows: [
        { outletCode: 'A', kpiCode: 'K', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', payoutRupees: 10 },
        { outletCode: 'K', kpiCode: 'K', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'fp' },
      ],
    },
    fileKey: 'pt_heavy',
    blockers: [],
    reconciliation: { previewPayout: 10, filePayout: 10, kycWithheld: { amount: 0, outlets: 0 }, notOnFile: [], other: 0 },
    fileTotals: { retailPayout: 10, wsPoints: 0, retailOutlets: 1, wsOutlets: 0 },
    notes: { client: [], ops: [] },
  });
  beforeEach(() => PointsComputeController.checkCache.clear());
  afterEach(() => jest.useRealTimers());

  it('the cached value has NO workbook / tracker input / previews — just the answer + the pay-once pairs', async () => {
    const slim = await PointsComputeController.cachedCheck('t|2026-11', null, false, async () => heavyPrep('pp_h') as never);
    const cached = PointsComputeController.checkCache.get('t|2026-11|pp_h')!;
    for (const v of [slim, cached]) {
      expect(v).not.toHaveProperty('pack');
      expect(v).not.toHaveProperty('input');
      expect(v).not.toHaveProperty('monthly');
      expect(v).not.toHaveProperty('release');
    }
    expect(cached.payOnce).toEqual({ period: '2026-11', fileKey: 'pt_heavy', paid: ['A\tfp'], withheld: ['K\tfp'] });
  });

  it('expired entries are evicted on every read / write; at most 5 entries; re-setting a key makes it newest', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-02T06:00:00Z') });
    for (let i = 0; i < 7; i++) await PointsComputeController.cachedCheck(`t${i}|2026-11`, null, false, async () => heavyPrep(`pp_${i}`) as never);
    expect(PointsComputeController.checkCache.size).toBe(5);
    expect(PointsComputeController.checkCache.has('t0|2026-11|pp_0')).toBe(false); // oldest dropped
    expect(PointsComputeController.checkCache.has('t1|2026-11|pp_1')).toBe(false);
    // L-4: rebuild t2 (fresh) → it moves to the newest slot, so the next insert drops t3, not t2.
    await PointsComputeController.cachedCheck('t2|2026-11', 'pp_2', false, async () => heavyPrep('pp_2') as never);
    await PointsComputeController.cachedCheck('t7|2026-11', null, false, async () => heavyPrep('pp_7') as never);
    expect(PointsComputeController.checkCache.has('t2|2026-11|pp_2')).toBe(true);
    expect(PointsComputeController.checkCache.has('t3|2026-11|pp_3')).toBe(false);
    jest.setSystemTime(new Date('2026-12-02T06:11:00Z')); // > 10 min later
    const build = jest.fn(async () => heavyPrep('pp_new') as never);
    await PointsComputeController.cachedCheck('t11|2026-11', 'pp_11', true, build); // expired → rebuilt
    expect(build).toHaveBeenCalledTimes(1);
    expect([...PointsComputeController.checkCache.keys()]).toEqual(['t11|2026-11|pp_new']); // every expired one evicted
  });
});

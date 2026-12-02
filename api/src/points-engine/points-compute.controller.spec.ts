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
    const prep = (key: string) => ({ monthly: { payoutKey: key }, blockers: [], reconciliation: undefined, fileTotals: undefined, notes: { client: [], ops: [] } });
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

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
  };
  const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: true }) };
  const exportsSvc = { respond: jest.fn().mockResolvedValue({ queued: true }) };
  const ctrl = new PointsComputeController(compute as never, settings as never, exportsSvc as never);
  return { ctrl, compute, exportsSvc };
}

describe('PointsComputeController — strict pay-once routes', () => {
  it('credit-upload file / payout report from a FILTERED run → 400 with the page words, nothing queued', async () => {
    const { ctrl, exportsSvc } = make();
    const res = {} as never;
    await expect(ctrl.export(user, { period: '2026-07', program: 'GOLD' }, res)).rejects.toThrow(new BadRequestException(UNFILTERED_ONLY_MESSAGE));
    expect(() => ctrl.payoutReport(user, { period: '2026-07', kpiCode: 'K' }, res)).toThrow(BadRequestException);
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
  });

  it('releases/status refreshes the panel (empty when the period has no release)', async () => {
    const { ctrl, compute } = make();
    const dto = { period: '2026-07', sourceKey: 'pe', payoutKey: 'pp', paysPoints: true, paysPayout: false, filtered: false };
    expect(await ctrl.releasesStatus(user, dto)).toEqual({ items: [], refused: {} });
    expect(compute.releasesStatus).toHaveBeenCalledWith(user, dto);
  });
});

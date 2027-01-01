/**
 * Visibility campaigns — the report screen endpoints (VisibilityReportService), Lane D.
 *   - Switch OFF (Bajaj-shaped): no new key anywhere, a `campaignId` param is refused with 400 (S9), no campaign
 *     table read.
 *   - Switch ON: summary + breakdown rows gain `onHold`; outlet rows gain `campaignId` / `campaign` / `onHold`; the
 *     scope is the live campaign members (scope helper clause); `campaignId` narrows every number to that campaign;
 *     unknown / another tenant's campaign → 404 (report) and 404 before an export is queued.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { REPORT_NO_CAMPAIGN_LABEL, VisibilityReportService } from '../visibility-report.service';
import { clearVisibilityGoLiveCache } from '../visibility-portal-go-live';
import { CAMPAIGN_NOT_FOUND_MESSAGE, CAMPAIGNS_OFF_MESSAGE } from './campaigns.contract';
import { CAMPAIGN_TABLE_CALLS, NOW, T, campaignDb, campaignPrisma, visibilityConfig } from './campaigns-export-testkit-spec';

const gifsy: JwtPayload = { sub: 'g', role: 'GIFSY_ADMIN', clientId: T, phone: '', name: '' };
const clientAdmin: JwtPayload = { sub: 'c', role: 'CLIENT_ADMIN', clientId: T, phone: '', name: '' };

function svc(campaigns: unknown, extra: Record<string, unknown> = {}) {
  clearVisibilityGoLiveCache();
  const prisma = campaignPrisma(campaignDb());
  const tenant = { resolveVisibilityEnabled: async () => true, resolveVisibilityCaptureMode: async () => 'PHOTO_APPROVAL' };
  const settings = { getEffectiveSettings: async () => ({ visibilityConfig: visibilityConfig(campaigns, extra) }) };
  return { service: new VisibilityReportService(prisma as any, tenant as any, settings as any), prisma };
}

const NEW_KEYS = ['onHold', 'campaignId', 'campaign'];
const keysDeep = (v: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object' && !(v instanceof Date)) for (const [k, x] of Object.entries(v)) { out.add(k); keysDeep(x, out); }
  return out;
};

beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

describe('visibility report — campaigns switch OFF (Bajaj-shaped)', () => {
  it('report + outlets carry no campaign key; the held capture is plain "waiting"; no campaign table read', async () => {
    const { service, prisma } = svc(undefined);
    const rep = await service.gifsyReport(gifsy, { month: '2026-11' });
    const out = await service.gifsyOutlets(gifsy, { month: '2026-11' });
    for (const k of NEW_KEYS) {
      expect(keysDeep(rep).has(k)).toBe(false);
      expect(keysDeep(out).has(k)).toBe(false);
    }
    // Not in a campaign scope: every in-scope outlet counts (o1..o6), the held capture is just waiting.
    expect(rep.summary).toMatchObject({ inScope: 6, approved: 2, waiting: 1, rejected: 1, notCaptured: 2 });
    expect(out.rows.map((r) => r.outletCode)).toEqual(['A001', 'A002', 'A003', 'A004', 'A005', 'A006']);
    for (const k of CAMPAIGN_TABLE_CALLS) expect(prisma.calls[k]).toBeUndefined();
  });

  it.each([[false], ['true'], [1]])('switch = %p behaves exactly like absent', async (sw) => {
    const a = await svc(undefined).service.tenantReport(clientAdmin, { month: '2026-11' });
    const b = await svc(sw).service.tenantReport(clientAdmin, { month: '2026-11' });
    expect(b).toEqual(a);
  });

  // S9 (audit fix 2027-01-01): a campaign filter on a switched-off tenant is REFUSED in plain words (was: ignored).
  it('a campaignId param → 400 "Visibility campaigns are not turned on…" on report, outlets and export pre-check; no campaign read', async () => {
    const b = svc(undefined);
    const err = new BadRequestException(CAMPAIGNS_OFF_MESSAGE);
    await expect(b.service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K1' })).rejects.toThrow(err);
    await expect(b.service.gifsyOutlets(gifsy, { month: '2026-11', campaignId: 'nope' })).rejects.toThrow(err);
    await expect(b.service.tenantReport(clientAdmin, { month: '2026-11', campaignId: 'K1' })).rejects.toThrow(err);
    await expect(b.service.assertExportScope(T, { month: '2026-11', campaignId: 'nope' }, NOW)).rejects.toThrow(err);
    for (const k of CAMPAIGN_TABLE_CALLS) expect(b.prisma.calls[k]).toBeUndefined();
  });

  it('a blank / absent campaignId on a switched-off tenant is no filter (identical payload)', async () => {
    const a = await svc(undefined).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(await svc(undefined).service.gifsyReport(gifsy, { month: '2026-11', campaignId: ' ' })).toEqual(a);
    await expect(svc(undefined).service.assertExportScope(T, { month: '2026-11' }, NOW)).resolves.toBeUndefined();
  });
});

describe('visibility report — campaign periods (owner 2027-01-01)', () => {
  it('switched OFF, the month ran under campaigns → the campaign scope stays (no campaign keys in the payload)', async () => {
    const rep = await svc(undefined, { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }] }).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 4, notCaptured: 1 });
    for (const k of NEW_KEYS) expect(keysDeep(rep).has(k)).toBe(false);
  });

  it('switched OFF, the month is outside every period → exactly the switch-off report', async () => {
    const a = await svc(undefined).service.gifsyReport(gifsy, { month: '2026-11' });
    const b = await svc(undefined, { campaignPeriods: [{ fromMonth: '2026-08', toMonth: '2026-10' }] }).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(b).toEqual(a);
  });

  it('switch ON, the month is before the period began → the switch-off scope (every in-scope outlet)', async () => {
    const rep = await svc(true, { campaignPeriods: [{ fromMonth: '2026-12', toMonth: null }] }).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 6 });
  });
});

describe('visibility report — campaigns switch ON', () => {
  it('scope = live campaign members; summary + breakdown rows carry onHold; captures outside every campaign are not counted (loudly)', async () => {
    const { service } = svc(true);
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11' });
    // o1, o2, o3, o5 are live members; o4 (never) and o6 (removed) are out of scope.
    expect(rep.summary).toMatchObject({ inScope: 4, approved: 1, waiting: 1, rejected: 1, notCaptured: 1, onHold: 1 });
    expect(rep.notCounted.outOfScope).toBe(1); // c4 — captured before the outlet was in any campaign
    expect(rep.campaignId).toBeNull();
    for (const g of ['programme', 'rep', 'manager']) {
      for (const row of rep.breakdowns[g]) expect(typeof row.onHold).toBe('number');
      expect(rep.breakdowns[g].reduce((n: number, r: any) => n + r.onHold, 0)).toBe(1);
    }
  });

  it('outlet rows: campaign name + onHold', async () => {
    const { service } = svc(true);
    const out: any = await service.tenantOutlets(clientAdmin, { month: '2026-11' });
    expect(out.rows.map((r: any) => [r.outletCode, r.campaign, r.campaignId, r.onHold, r.status])).toEqual([
      ['A001', 'Diwali Windows', 'K1', false, 'APPROVED'],
      ['A002', 'Diwali Windows', 'K1', true, 'WAITING'],
      ['A003', 'Summer Shelf', 'K2', false, 'REJECTED'],
      ['A005', 'Diwali Windows', 'K1', false, 'NOT_CAPTURED'], // not captured → the outlet's membership
    ]);
    expect(out.campaignId).toBeNull();
    expect(REPORT_NO_CAMPAIGN_LABEL).toBe('Not in a campaign');
  });

  it('campaignId=K1 narrows every number; other campaigns\' captures are not "out of scope" of this one', async () => {
    const { service } = svc(true);
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K1' });
    expect(rep.campaignId).toBe('K1');
    expect(rep.summary).toMatchObject({ inScope: 3, approved: 1, waiting: 1, rejected: 0, notCaptured: 1, onHold: 1 });
    expect(rep.notCounted.outOfScope).toBe(0);
    const out: any = await service.gifsyOutlets(gifsy, { month: '2026-11', campaignId: 'K1', status: 'WAITING' });
    expect(out.rows.map((r: any) => r.outletCode)).toEqual(['A002']);
    expect(out.campaignId).toBe('K1');

    const k2: any = await svc(true).service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K2' });
    expect(k2.summary).toMatchObject({ inScope: 1, rejected: 1, onHold: 0 });
  });

  it.each([['KX'], ['nope']])('campaignId=%p (another tenant / unknown) → 404 on report, outlets and export pre-check', async (id) => {
    const { service } = svc(true);
    const err = new NotFoundException(CAMPAIGN_NOT_FOUND_MESSAGE);
    await expect(service.gifsyReport(gifsy, { month: '2026-11', campaignId: id })).rejects.toThrow(err);
    await expect(service.tenantOutlets(clientAdmin, { month: '2026-11', campaignId: id })).rejects.toThrow(err);
    await expect(service.assertExportScope(T, { month: '2026-11', campaignId: id }, NOW)).rejects.toThrow(err);
  });

  it('a blank campaignId is no filter', async () => {
    const a: any = await svc(true).service.gifsyReport(gifsy, { month: '2026-11' });
    const b: any = await svc(true).service.gifsyReport(gifsy, { month: '2026-11', campaignId: '  ' });
    expect(b).toEqual(a);
  });
});

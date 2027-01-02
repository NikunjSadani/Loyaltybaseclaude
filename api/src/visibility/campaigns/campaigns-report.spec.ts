/**
 * Visibility campaigns — the report screen endpoints (VisibilityReportService), Lane D.
 *   - Switch OFF (Bajaj-shaped): no new key anywhere, a `campaignId` param is refused with 400 (S9), no campaign
 *     table read.
 *   - Switch ON: summary + breakdown rows gain `onHold`; outlet rows gain `campaignId` / `campaign` / `onHold`; slots
 *     are per (outlet, window, STREAM) — standing outlets ↔ standing captures, live memberships ↔ that campaign's
 *     captures (owner 2027-01-01: an outlet in both is due twice); `campaignId` = one campaign's stream, 'STANDING' =
 *     the standing stream; unknown / another tenant's campaign → 404 (report) and 404 before an export is queued.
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

function svc(campaigns: unknown, extra: Record<string, unknown> = {}, db = campaignDb()) {
  clearVisibilityGoLiveCache();
  const prisma = campaignPrisma(db);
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

// Per-stream slots (owner 2027-01-01): STANDING stream = RET outlets o1..o6 ↔ standing captures (c4; + c1s with
// `streams`); CAMPAIGN streams (Nov) = o1/o2/o5/o7 in K1 ↔ K1 captures (c1, c2), o3 in K2 ↔ c3. o7 is campaign-only
// (WHS), o8 is in neither, o6's K2 membership was removed.
describe('visibility report — campaign periods (owner 2027-01-01)', () => {
  // 2027-01-01 follow-up: switched OFF with recorded periods → the campaign DISPLAY keys are present (campaignId /
  // campaign / onHold + the echoed filter), so the two rows of one outlet-month (standing + campaign) are told apart.
  it('switched OFF, the month ran under campaigns → both streams stay (11 slots) AND every row names its stream', async () => {
    const { service } = svc(undefined, { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }] });
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 11, approved: 2, waiting: 1, rejected: 1, notCaptured: 7, onHold: 1 });
    expect(rep.outletsInScope).toBe(7);
    expect(rep.notCounted.outOfScope).toBe(0);
    expect(rep.campaignId).toBeNull();
    for (const g of ['programme', 'rep', 'manager']) for (const row of rep.breakdowns[g]) expect(typeof row.onHold).toBe('number');
    // Two rows for an outlet in both streams — distinguishable by campaignId / campaign.
    const out: any = await service.gifsyOutlets(gifsy, { month: '2026-11', pageSize: 200 });
    expect(out.campaignId).toBeNull();
    expect(out.rows.filter((r: any) => r.outletCode === 'A001').map((r: any) => [r.campaignId, r.campaign, r.status])).toEqual([
      [null, 'Standing', 'NOT_CAPTURED'],
      ['K1', 'Diwali Windows', 'APPROVED'],
    ]);
    expect(out.rows.find((r: any) => r.outletCode === 'A002' && r.campaignId === 'K1').onHold).toBe(true);
  });

  it('switched OFF with recorded periods: a campaignId / STANDING filter is ALLOWED (report, outlets, export pre-check); unknown → 404', async () => {
    const periods = { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }] };
    const k1: any = await svc(undefined, periods).service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K1' });
    expect(k1.campaignId).toBe('K1');
    expect(k1.summary).toMatchObject({ inScope: 4, approved: 1, waiting: 1, notCaptured: 2, onHold: 1 });
    const std: any = await svc(undefined, periods).service.tenantOutlets(clientAdmin, { month: '2026-11', campaignId: 'STANDING' });
    expect(std.campaignId).toBe('STANDING');
    expect(std.rows.map((r: any) => r.campaign)).toEqual(Array(6).fill('Standing'));
    const { service } = svc(undefined, periods);
    await expect(service.assertExportScope(T, { month: '2026-11', campaignId: 'K1' }, NOW)).resolves.toBeUndefined();
    await expect(service.assertExportScope(T, { month: '2026-11', campaignId: 'STANDING' }, NOW)).resolves.toBeUndefined();
    const nf = new NotFoundException(CAMPAIGN_NOT_FOUND_MESSAGE);
    await expect(service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'nope' })).rejects.toThrow(nf);
    await expect(service.assertExportScope(T, { month: '2026-11', campaignId: 'nope' }, NOW)).rejects.toThrow(nf);
  });

  it('switched OFF, the month is outside every period → the standing stream only; its campaign captures are out of scope (loudly)', async () => {
    const b: any = await svc(undefined, { campaignPeriods: [{ fromMonth: '2026-08', toMonth: '2026-10' }] }).service.gifsyReport(gifsy, { month: '2026-11' });
    // Same 6 standing slots as the switch-off report; only the standing capture (c4) fills one. (A Bajaj tenant never
    // has campaign captures — the fixture's c1..c3 exist only to prove the streams are kept apart.)
    expect(b.summary).toMatchObject({ inScope: 6, approved: 1, waiting: 0, rejected: 0, notCaptured: 5, onHold: 0 });
    expect(b.notCounted).toEqual({ outOfScope: 3, otherWindow: 0 });
    // The tenant has recorded campaign periods → the display keys are present (every slot is "Standing" this month).
    expect(b.campaignId).toBeNull();
  });

  it('switch ON, the month is before the period began → the standing stream only (campaign captures out of scope)', async () => {
    const rep: any = await svc(true, { campaignPeriods: [{ fromMonth: '2026-12', toMonth: null }] }).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 6, approved: 1, notCaptured: 5 });
    expect(rep.notCounted.outOfScope).toBe(3);
  });
});

describe('visibility report — switch-off month kept as a campaign month (owner 2027-01-02)', () => {
  const periods = (marked: boolean) => ({
    campaignHistory: true,
    campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11', ...(marked ? { capturedOnlyLastMonth: true } : {}) }],
  });
  it('only campaign outlets ALREADY captured that month stay due; uncaptured ones are dropped; standing unchanged', async () => {
    const all: any = await svc(undefined, periods(false)).service.gifsyOutlets(gifsy, { month: '2026-11' });
    const kept: any = await svc(undefined, periods(true)).service.gifsyOutlets(gifsy, { month: '2026-11' });
    const uncaptured = (rows: any[]) => rows.filter((r) => r.campaignId && r.status === 'NOT_CAPTURED').map((r) => r.outletCode);
    const captured = (rows: any[]) => rows.filter((r) => r.campaignId && r.status !== 'NOT_CAPTURED').map((r) => `${r.outletCode}:${r.campaignId}`);
    const standing = (rows: any[]) => rows.filter((r) => !r.campaignId).map((r) => `${r.outletCode}:${r.status}`);
    expect(uncaptured(all.rows).length).toBeGreaterThan(0);
    expect(uncaptured(kept.rows)).toEqual([]);
    expect(captured(kept.rows)).toEqual(captured(all.rows));
    expect(standing(kept.rows)).toEqual(standing(all.rows));
    const a: any = await svc(undefined, periods(false)).service.gifsyReport(gifsy, { month: '2026-11' });
    const b: any = await svc(undefined, periods(true)).service.gifsyReport(gifsy, { month: '2026-11' });
    expect(b.summary.notCaptured).toBe(a.summary.notCaptured - uncaptured(all.rows).length);
  });
});

describe('visibility report — campaigns switch ON (two capture streams)', () => {
  it('slots = standing outlets + live memberships; a capture counts only in its own stream; onHold on summary + breakdowns', async () => {
    const { service } = svc(true);
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 11, approved: 2, waiting: 1, rejected: 1, notCaptured: 7, onHold: 1 });
    expect(rep.outletsInScope).toBe(7); // distinct outlets (o1..o7); o8 is in neither stream
    expect(rep.notCounted.outOfScope).toBe(0);
    expect(rep.campaignId).toBeNull();
    for (const g of ['programme', 'rep', 'manager']) {
      for (const row of rep.breakdowns[g]) expect(typeof row.onHold).toBe('number');
      expect(rep.breakdowns[g].reduce((n: number, r: any) => n + r.onHold, 0)).toBe(1);
      expect(rep.breakdowns[g].reduce((n: number, r: any) => n + r.inScope, 0)).toBe(11);
    }
  });

  it('outlet rows: one per (outlet, stream) — "Standing" / campaign name + campaignId', async () => {
    const { service } = svc(true);
    const out: any = await service.tenantOutlets(clientAdmin, { month: '2026-11', pageSize: 200 });
    expect(out.rows.map((r: any) => [r.outletCode, r.campaign, r.campaignId, r.onHold, r.status])).toEqual([
      ['A001', 'Standing', null, false, 'NOT_CAPTURED'], // standing AND in K1: the K1 capture does not fill the standing visit
      ['A001', 'Diwali Windows', 'K1', false, 'APPROVED'],
      ['A002', 'Standing', null, false, 'NOT_CAPTURED'],
      ['A002', 'Diwali Windows', 'K1', true, 'WAITING'],
      ['A003', 'Standing', null, false, 'NOT_CAPTURED'],
      ['A003', 'Summer Shelf', 'K2', false, 'REJECTED'],
      ['A004', 'Standing', null, false, 'APPROVED'], // standing only
      ['A005', 'Standing', null, false, 'NOT_CAPTURED'],
      ['A005', 'Diwali Windows', 'K1', false, 'NOT_CAPTURED'],
      ['A006', 'Standing', null, false, 'NOT_CAPTURED'], // removed from K2 → standing only
      ['A007', 'Diwali Windows', 'K1', false, 'NOT_CAPTURED'], // campaign-only (WHS)
    ]);
    expect(out.pagination.total).toBe(11);
    expect(out.campaignId).toBeNull();
    expect(REPORT_NO_CAMPAIGN_LABEL).toBe('Standing');
  });

  it('an outlet captured in BOTH streams the same month → two slots, each with its own capture; a campaign capture with no live membership is out of scope', async () => {
    const { service } = svc(true, {}, campaignDb({ streams: true }));
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11' });
    expect(rep.summary).toMatchObject({ inScope: 11, approved: 2, waiting: 2, rejected: 1, notCaptured: 6, onHold: 1 });
    expect(rep.notCounted.outOfScope).toBe(1); // c6k — K2 capture of o6, whose K2 membership was removed
    const out: any = await service.gifsyOutlets(gifsy, { month: '2026-11', pageSize: 200 });
    expect(out.rows.filter((r: any) => r.outletCode === 'A001').map((r: any) => [r.campaign, r.status, r.captureId])).toEqual([
      ['Standing', 'WAITING', 'c1s'],
      ['Diwali Windows', 'APPROVED', 'c1'],
    ]);
  });

  it('campaignId=K1 → that campaign\'s stream only; other streams\' captures are not "out of scope" of it', async () => {
    const { service } = svc(true, {}, campaignDb({ streams: true }));
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K1' });
    expect(rep.campaignId).toBe('K1');
    expect(rep.summary).toMatchObject({ inScope: 4, approved: 1, waiting: 1, rejected: 0, notCaptured: 2, onHold: 1 });
    expect(rep.notCounted.outOfScope).toBe(0);
    const out: any = await service.gifsyOutlets(gifsy, { month: '2026-11', campaignId: 'K1' });
    expect(out.rows.map((r: any) => [r.outletCode, r.campaign, r.status])).toEqual([
      ['A001', 'Diwali Windows', 'APPROVED'],
      ['A002', 'Diwali Windows', 'WAITING'],
      ['A005', 'Diwali Windows', 'NOT_CAPTURED'],
      ['A007', 'Diwali Windows', 'NOT_CAPTURED'],
    ]);
    expect(out.campaignId).toBe('K1');

    const k2: any = await svc(true, {}, campaignDb({ streams: true })).service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'K2' });
    expect(k2.summary).toMatchObject({ inScope: 1, rejected: 1, onHold: 0 });
    expect(k2.notCounted.outOfScope).toBe(1); // c6k is a K2 capture with no live K2 membership
  });

  it('campaignId=STANDING → the standing stream only (campaign captures are not "out of scope" of it)', async () => {
    const { service } = svc(true, {}, campaignDb({ streams: true }));
    const rep: any = await service.gifsyReport(gifsy, { month: '2026-11', campaignId: 'STANDING' });
    expect(rep.campaignId).toBe('STANDING');
    expect(rep.summary).toMatchObject({ inScope: 6, approved: 1, waiting: 1, notCaptured: 4, onHold: 0 });
    expect(rep.notCounted.outOfScope).toBe(0);
    const out: any = await service.gifsyOutlets(gifsy, { month: '2026-11', campaignId: 'STANDING' });
    expect(out.rows.map((r: any) => [r.outletCode, r.campaign])).toEqual(
      ['A001', 'A002', 'A003', 'A004', 'A005', 'A006'].map((c) => [c, 'Standing']),
    );
    await expect(service.assertExportScope(T, { month: '2026-11', campaignId: 'STANDING' }, NOW)).resolves.toBeUndefined();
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

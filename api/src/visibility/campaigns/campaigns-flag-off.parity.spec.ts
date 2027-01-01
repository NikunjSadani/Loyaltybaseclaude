/**
 * Visibility campaigns — Lane A (scope + capture) parity + switch-on tests. VISIBILITY-CAMPAIGNS-DESIGN.md.
 *
 * FLAG-OFF PARITY: every scope consumer touched by the campaigns build must produce EXACTLY what it produced before when
 * `visibilityConfig.campaigns` is not strictly `true` (Bajaj and every other tenant). The expected where-objects below
 * are the pre-change shapes, recorded literally from the pre-change helpers (visibility-scope.helper.ts at Phase 1
 * commit 2ae1ba7e) — `toBe` where the old helper returned the caller's own object.
 *
 * SWITCH-ON: the scope clause (month-aware), capture stamping (0 / 1 / >1 membership), the campaign form, re-take hold
 * clearing, the sales payload keys and the out-of-campaign reason.
 *
 * Run: npx jest --no-coverage --maxWorkers=2 src/visibility/campaigns/campaigns-flag-off.parity.spec.ts
 */
import { Readable } from 'node:stream';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  OUT_OF_SCOPE_REASON_SELECT,
  campaignMonthOpts,
  outOfScopeReasonSelect,
  visibilityCampaignMembershipWhere,
  visibilityOutOfScopeReason,
  visibilityUniverseBase,
  visibilityUniverseWhere,
  visibilityWindowUniverseWhere,
  withVisibilityProgramWhere,
  withoutCampaignScope,
  VISIBILITY_NO_KYC_DATE_WHERE,
} from '../visibility-scope.helper';
import { appliesToOutletWhere } from '../../common/applies-to/applies-to.prisma';
import { normalizeAppliesTo } from '../../common/applies-to/applies-to';
import { istMonthKey } from '../../common/ist-date';
import { windowRangeUtc } from '../visibility-report-scope';
import { CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE, outOfCampaignReason } from './campaigns.contract';
import { loadVisibilityInputs, visibilityFactsFor } from '../../points-engine/points-engine-visibility.loader';
import { clearVisibilityGoLiveCache } from '../visibility-portal-go-live';
import { loadMonthStatusCounts } from '../visibility-metrics';
import {
  CAMPAIGN_FORM_NEEDS_OUTLET_MESSAGE,
  VisibilityCaptureService,
  campaignMembershipConflictMessage,
} from '../visibility-capture.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { VisibilityMediaService } from '../visibility-media.service';
import { VisibilityGuideService } from '../visibility-guide.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { windowKeyForDate } from '../visibility-window.helper';

const T = 'bajaj';
/** Bajaj-shaped stored visibility config (no `campaigns` key). */
const BAJAJ = { outletScope: ['SSS', 'WS'], programs: [] as string[], subPrograms: [] as string[] };
const BAJAJ_PROG = { outletScope: ['SSS'], programs: ['Unnati'], subPrograms: ['Elite'] };
const ON = { ...BAJAJ, campaigns: true as const };
const ON_PROG = { ...BAJAJ_PROG, campaigns: true as const };
const M = '2027-01';
const campaignClause = (month: string) => ({
  visibilityCampaignOutlets: {
    some: { removedAt: null, fromMonth: { lte: month }, toMonth: { gte: month }, campaign: { archivedAt: null } },
  },
});

/** The pre-change base (recorded literally). */
const oldBase = (clientId: string, outletScope: string[]) => ({
  clientId,
  deletedAt: null,
  deactivatedAt: null,
  isActive: true,
  OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
  outletType: { code: { in: [...outletScope] } },
});
const oldProgramWhere = (cfg: { programs: string[]; subPrograms: string[] }) =>
  appliesToOutletWhere(normalizeAppliesTo({ programs: cfg.programs, subPrograms: cfg.subPrograms }));
const oldPast = (clientId: string, outletScope: string[], start: Date, end: Date) => ({
  clientId,
  deletedAt: null,
  createdAt: { lt: end },
  outletType: { code: { in: [...outletScope] } },
  AND: [
    { OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }] },
    { OR: [{ isActive: true, deactivatedAt: null }, { deactivatedAt: { gt: start } }] },
    { OR: [{ partner: { kycSubmissions: { some: { approvedAt: { lt: end } } } } }, VISIBILITY_NO_KYC_DATE_WHERE] },
  ],
});

// ─────────────────────────────────────────────────────────────────────────────
// Scope helper — switch OFF parity
// ─────────────────────────────────────────────────────────────────────────────
describe('scope helper — switch OFF is byte-identical', () => {
  const offVariants: Array<[string, Record<string, unknown>]> = [
    ['absent (Bajaj)', {}],
    ['false', { campaigns: false }],
    ['malformed "true" string', { campaigns: 'true' }],
    ['malformed 1', { campaigns: 1 }],
  ];

  it.each(offVariants)('withVisibilityProgramWhere returns the SAME base object when unscoped — campaigns %s', (_n, extra) => {
    const base = { clientId: T, id: { in: ['o1'] } };
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never)).toBe(base);
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never, { month: M })).toBe(base);
    expect(withVisibilityProgramWhere(base, { ...BAJAJ, ...extra } as never, undefined)).toBe(base);
  });

  it.each(offVariants)('withVisibilityProgramWhere scoped = { AND: [base, programWhere] } — campaigns %s', (_n, extra) => {
    const base = { clientId: T };
    const got = withVisibilityProgramWhere(base, { ...BAJAJ_PROG, ...extra } as never, { month: M });
    expect(got).toEqual({ AND: [base, oldProgramWhere(BAJAJ_PROG)] });
    expect((got.AND as unknown[])[0]).toBe(base);
    expect((got.AND as unknown[]).length).toBe(2);
  });

  it('visibilityUniverseWhere (today) = the pre-change base / scoped shape', () => {
    expect(visibilityUniverseWhere(T, BAJAJ)).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(visibilityUniverseWhere(T, BAJAJ, { month: M })).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(visibilityUniverseWhere(T, BAJAJ_PROG)).toEqual({
      AND: [oldBase(T, BAJAJ_PROG.outletScope), oldProgramWhere(BAJAJ_PROG)],
    });
    expect(JSON.stringify(visibilityUniverseWhere(T, BAJAJ))).not.toContain('visibilityCampaignOutlets');
  });

  it('visibilityUniverseWhere (closed period) = the pre-change past-period shape', () => {
    const { start, end } = windowRangeUtc('2026-11-P1', 1);
    expect(visibilityUniverseWhere(T, BAJAJ, { activeDuring: { start, end } })).toEqual(
      oldPast(T, BAJAJ.outletScope, start, end),
    );
    expect(visibilityUniverseWhere(T, BAJAJ_PROG, { activeDuring: { start, end } })).toEqual({
      AND: [oldPast(T, BAJAJ_PROG.outletScope, start, end), oldProgramWhere(BAJAJ_PROG)],
    });
  });

  it('visibilityWindowUniverseWhere = the pre-change closed / open calls', () => {
    const r = windowRangeUtc('2026-11-P2', 2);
    expect(visibilityWindowUniverseWhere(T, BAJAJ, { ...r, closed: true })).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
    expect(visibilityWindowUniverseWhere(T, BAJAJ, { ...r, closed: false })).toEqual(oldBase(T, BAJAJ.outletScope));
  });

  it('outOfScopeReasonSelect is the SAME constant; reason / helpers unchanged', () => {
    expect(outOfScopeReasonSelect(BAJAJ)).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(outOfScopeReasonSelect({ ...BAJAJ, campaigns: false })).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(withoutCampaignScope(BAJAJ)).toBe(BAJAJ);
    expect(campaignMonthOpts(BAJAJ, M)).toBeUndefined();
    const live = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };
    expect(visibilityOutOfScopeReason(live, BAJAJ)).toBeNull();
    expect(visibilityOutOfScopeReason(live, BAJAJ, { month: M })).toBeNull();
    expect(visibilityOutOfScopeReason({ ...live, outletType: { code: 'XX' } }, BAJAJ)).toBe(
      'Outlet type XX is not part of the visibility programme.',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Scope helper — switch ON
// ─────────────────────────────────────────────────────────────────────────────
describe('scope helper — campaigns ON', () => {
  it('unscoped: { AND: [base, live-campaign clause for M] }', () => {
    const base = { clientId: T };
    const got = withVisibilityProgramWhere(base, ON, { month: M });
    expect(got).toEqual({ AND: [base, campaignClause(M)] });
    expect((got.AND as unknown[])[0]).toBe(base);
  });

  it('scoped: { AND: [base, programWhere, campaign clause] }', () => {
    const base = { clientId: T };
    expect(withVisibilityProgramWhere(base, ON_PROG, { month: M })).toEqual({
      AND: [base, oldProgramWhere(BAJAJ_PROG), campaignClause(M)],
    });
  });

  it('month defaults to the current IST month', () => {
    const now = istMonthKey(new Date());
    expect(visibilityUniverseWhere(T, ON)).toEqual({ AND: [oldBase(T, ON.outletScope), campaignClause(now)] });
  });

  it('a closed period uses ITS month (IST start day), an explicit month wins', () => {
    const { start, end } = windowRangeUtc('2026-11-P1', 1);
    expect(visibilityUniverseWhere(T, ON, { activeDuring: { start, end } })).toEqual({
      AND: [oldPast(T, ON.outletScope, start, end), campaignClause('2026-11')],
    });
    expect(visibilityUniverseWhere(T, ON, { activeDuring: { start, end }, month: '2026-12' })).toEqual({
      AND: [oldPast(T, ON.outletScope, start, end), campaignClause('2026-12')],
    });
  });

  it('per-window universe: closed AND open windows judge the WINDOW month (never today)', () => {
    const past = windowRangeUtc('2026-03-P1', 1);
    expect(visibilityWindowUniverseWhere(T, ON, { ...past, closed: true })).toEqual({
      AND: [oldPast(T, ON.outletScope, past.start, past.end), campaignClause('2026-03')],
    });
    const future = windowRangeUtc('2030-05-P1', 1);
    expect(visibilityWindowUniverseWhere(T, ON, { ...future, closed: false })).toEqual({
      AND: [oldBase(T, ON.outletScope), campaignClause('2030-05')],
    });
  });

  it('membership where + reason select + config helpers', () => {
    expect(visibilityCampaignMembershipWhere(M)).toEqual(campaignClause(M).visibilityCampaignOutlets.some);
    expect(outOfScopeReasonSelect(ON, { month: M })).toEqual({
      ...OUT_OF_SCOPE_REASON_SELECT,
      visibilityCampaignOutlets: { where: campaignClause(M).visibilityCampaignOutlets.some, select: { id: true }, take: 1 },
    });
    expect(withoutCampaignScope(ON)).toEqual(BAJAJ);
    expect(withoutCampaignScope(ON)).not.toHaveProperty('campaigns');
    expect(campaignMonthOpts(ON, M)).toEqual({ month: M });
  });

  it('out-of-campaign reason: only after every other rule passes; a membership → null', () => {
    const live = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };
    expect(visibilityOutOfScopeReason({ ...live, visibilityCampaignOutlets: [] }, ON, { month: M })).toBe(outOfCampaignReason(M));
    expect(visibilityOutOfScopeReason(live, ON, { month: M })).toBe(outOfCampaignReason(M)); // not read → none
    expect(visibilityOutOfScopeReason({ ...live, visibilityCampaignOutlets: [{ id: 'm1' }] }, ON, { month: M })).toBeNull();
    expect(visibilityOutOfScopeReason({ ...live, isActive: false, visibilityCampaignOutlets: [] }, ON, { month: M })).toMatch(
      /not KYC-approved/,
    );
    expect(outOfCampaignReason(M)).toBe('This outlet is not in a live visibility campaign for January 2027.');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Points-engine visibility loader (scopeCfg rebuild)
// ─────────────────────────────────────────────────────────────────────────────
describe('points-engine visibility loader — scopeCfg carries the switch', () => {
  const lp = {
    visibilityCapture: { findMany: jest.fn() },
    outlet: { findMany: jest.fn() },
    outletVisibilityRecord: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
  };
  const NOW = new Date('2026-11-25T06:00:00.000Z');
  const LIVE = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null };
  beforeEach(() => {
    jest.clearAllMocks();
    clearVisibilityGoLiveCache();
    lp.visibilityCapture.findMany.mockResolvedValue([]);
    lp.outlet.findMany.mockResolvedValue([]);
    lp.$queryRaw.mockImplementation((q: { strings?: string[]; sql?: string }) => {
      const text = q.sql ?? (q.strings ?? []).join('?');
      return Promise.resolve(text.includes('MIN(') ? [{ goLive: new Date('2026-08-01T00:00:00Z') }] : []);
    });
  });
  const load = (config: Record<string, unknown>) =>
    loadVisibilityInputs(lp as never, T, '2026-10', { enabled: true, mode: 'PHOTO_APPROVAL', config: config as never, now: NOW });

  it('OFF: scopeConfig, capture select and window universes are exactly the pre-change ones', async () => {
    const data = await load({ ...BAJAJ, frequencyPerMonth: 1 });
    expect(data.scopeConfig).toEqual({ outletScope: BAJAJ.outletScope, programs: [], subPrograms: [] });
    expect(Object.keys(data.scopeConfig!)).toEqual(['outletScope', 'programs', 'subPrograms']);
    const sel = lp.visibilityCapture.findMany.mock.calls[0][0].select.outlet.select;
    expect(Object.keys(sel)).toEqual([
      'outletCode', 'programName', 'programCategory', 'outletType', 'deletedAt', 'deactivatedAt', 'isActive', 'kycIntent',
    ]);
    const r = windowRangeUtc('2026-10-P1', 1);
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
  });

  it('ON: the window universe needs a membership for the COMPUTE month; an approved capture outside any campaign is NOT counted (reported)', async () => {
    lp.visibilityCapture.findMany.mockResolvedValue([
      { windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'X', programName: null, programCategory: null, outletType: { code: 'SSS' }, ...LIVE, visibilityCampaignOutlets: [] } },
      { windowKey: '2026-10-P1', status: 'APPROVED', outlet: { outletCode: 'Y', programName: null, programCategory: null, outletType: { code: 'SSS' }, ...LIVE, visibilityCampaignOutlets: [{ id: 'm1' }] } },
    ]);
    const data = await load({ ...BAJAJ, frequencyPerMonth: 1, campaigns: true });
    expect(data.scopeConfig).toEqual({ ...BAJAJ, campaigns: true });
    const r = windowRangeUtc('2026-10-P1', 1);
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual({
      AND: [oldPast(T, BAJAJ.outletScope, r.start, r.end), campaignClause('2026-10')],
    });
    expect(lp.visibilityCapture.findMany.mock.calls[0][0].select.outlet.select.visibilityCampaignOutlets).toEqual({
      where: visibilityCampaignMembershipWhere('2026-10'),
      select: { id: true },
      take: 1,
    });
    expect(data.excludedByOutlet.get('X')).toEqual({ olderFrequency: 0, notInProgramme: 1, notLive: 0 });
    expect(data.byOutlet.get('Y')).toMatchObject({ approvedWindows: 1, countedOutsideDatedScope: 1 });
    expect(visibilityFactsFor(data, { outletCode: 'Z', outletType: { code: 'SSS' } })!.note).toMatch(/not in a live visibility campaign/);
  });

  it('owner 2027-01-01: a compute month BEFORE the campaign period is exactly the OFF load; the period\'s first month gets the clause', async () => {
    const before = await load({ ...BAJAJ, frequencyPerMonth: 1, campaigns: true, campaignPeriods: [{ fromMonth: '2026-11', toMonth: null }] });
    expect(before.scopeConfig).toEqual({ outletScope: BAJAJ.outletScope, programs: [], subPrograms: [] });
    expect(Object.keys(lp.visibilityCapture.findMany.mock.calls[0][0].select.outlet.select)).not.toContain('visibilityCampaignOutlets');
    const r = windowRangeUtc('2026-10-P1', 1);
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
    jest.clearAllMocks();
    lp.visibilityCapture.findMany.mockResolvedValue([]);
    lp.outlet.findMany.mockResolvedValue([]);
    const from = await load({ ...BAJAJ, frequencyPerMonth: 1, campaigns: true, campaignPeriods: [{ fromMonth: '2026-10', toMonth: null }] });
    expect(from.scopeConfig).toEqual({ ...BAJAJ, campaigns: true });
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual({
      AND: [oldPast(T, BAJAJ.outletScope, r.start, r.end), campaignClause('2026-10')],
    });
  });

  it('owner 2027-01-01: switched OFF after campaign months — a campaign month KEEPS the clause; a later / gap month is the OFF load', async () => {
    const r = windowRangeUtc('2026-10-P1', 1);
    // 2026-10 ran under campaigns (period closed at 2026-10 when switched off in 2026-11): still a campaign month.
    const kept = await load({ ...BAJAJ, frequencyPerMonth: 1, campaignPeriods: [{ fromMonth: '2026-09', toMonth: '2026-10' }] });
    expect(kept.scopeConfig).toEqual({ ...BAJAJ, campaigns: true });
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual({
      AND: [oldPast(T, BAJAJ.outletScope, r.start, r.end), campaignClause('2026-10')],
    });
    // 2026-10 in a GAP between two periods → exactly the OFF load.
    jest.clearAllMocks();
    lp.visibilityCapture.findMany.mockResolvedValue([]);
    lp.outlet.findMany.mockResolvedValue([]);
    const gap = await load({
      ...BAJAJ,
      frequencyPerMonth: 1,
      campaignPeriods: [{ fromMonth: '2026-07', toMonth: '2026-09' }, { fromMonth: '2026-11', toMonth: '2026-12' }],
    });
    expect(gap.scopeConfig).toEqual({ outletScope: BAJAJ.outletScope, programs: [], subPrograms: [] });
    expect(lp.outlet.findMany.mock.calls[0][0].where).toEqual(oldPast(T, BAJAJ.outletScope, r.start, r.end));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Metrics (loadMonthStatusCounts — month-aware; the all-months queue drops the campaign clause)
// ─────────────────────────────────────────────────────────────────────────────
describe('visibility metrics — loadMonthStatusCounts', () => {
  const mp = { visibilityCapture: { groupBy: jest.fn() } };
  beforeEach(() => {
    jest.clearAllMocks();
    mp.visibilityCapture.groupBy.mockResolvedValue([]);
  });

  it('OFF: both queries use the SAME pre-change universe object', async () => {
    await loadMonthStatusCounts(mp as never, T, BAJAJ, '2026-10', { now: new Date(), freq: 1 });
    const [a, b] = mp.visibilityCapture.groupBy.mock.calls.map((c) => c[0].where.outlet);
    expect(a).toEqual(oldBase(T, BAJAJ.outletScope));
    expect(b).toBe(a);
  });

  it('ON: the month query needs a membership for THAT month; the all-months queue does not', async () => {
    await loadMonthStatusCounts(mp as never, T, ON, '2026-10', { now: new Date(), freq: 1 });
    const [a, b] = mp.visibilityCapture.groupBy.mock.calls.map((c) => c[0].where.outlet);
    expect(a).toEqual({ AND: [oldBase(T, ON.outletScope), campaignClause('2026-10')] });
    expect(b).toEqual(oldBase(T, ON.outletScope));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Capture service — OFF parity + ON behaviour
// ─────────────────────────────────────────────────────────────────────────────
describe('VisibilityCaptureService — campaigns', () => {
  const prisma = {
    client: { findUnique: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
    salesUserAssignment: { findMany: jest.fn() },
    outlet: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    channelPartner: { findFirst: jest.fn() },
    visibilityForm: { findUnique: jest.fn() },
    visibilityFormVersion: { findMany: jest.fn().mockResolvedValue([]) },
    visibilityCapture: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    visibilityCaptureSubmission: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    visibilityReviewEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    visibilityCampaignOutlet: { findMany: jest.fn() },
    visibilityCampaignForm: { findUnique: jest.fn() },
    visibilityCampaignFormVersion: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    $transaction: jest.fn((arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
    // S1: the shared campaign lock a campaign capture takes inside its transaction (switch on only).
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const tenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
  const settings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };
  const storage = { openBoundedObject: jest.fn() };
  const media = { computeImageHashFromStream: jest.fn(), recordImageHashes: jest.fn(), uploadMedia: jest.fn() };
  const user: JwtPayload = { sub: 'u1', role: 'SALES_SO', clientId: 't1', phone: '9', name: 'Rep' };
  const OFF_CFG = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } };
  const ON_CFG = { ...OFF_CFG, campaigns: true };
  const CUR = windowKeyForDate(new Date(), 1);
  const CUR_MONTH = CUR.slice(0, 7);
  const tenantForm = {
    clientId: 't1',
    version: 3,
    formSchema: { fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 }] },
  };
  const campaignSchema = {
    fields: [
      { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
      { id: 'endcap', type: 'CAMERA', label: 'End cap', required: true, order: 2 },
    ],
  };
  const outletRow = { id: 'o1', outletCode: 'OC1', name: 'Shop 1', partnerId: 'p1', outletType: { code: 'SSS' } };
  const camp = (id: string, name: string) => ({
    outletId: 'o1',
    campaignId: id,
    campaign: { id, name, startMonth: CUR_MONTH, endMonth: CUR_MONTH, instructions: 'Show the end cap', sampleImageKeys: ['visibility-media/t1/ref.jpg'] },
  });
  const values = { photo: 'visibility-media/t1/a.jpg', endcap: 'visibility-media/t1/b.jpg' };
  let service: VisibilityCaptureService;

  beforeEach(async () => {
    jest.clearAllMocks();
    tenant.resolveVisibilityEnabled.mockResolvedValue(true);
    tenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    settings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: OFF_CFG });
    prisma.client.findUnique.mockResolvedValue({ features: { requireLocation: false } });
    prisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'SO' }, subordinates: [] });
    prisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null, isActive: true, deletedAt: null }]);
    prisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', salesUser: { userId: 'u1' } }]);
    prisma.outlet.findFirst.mockResolvedValue(outletRow);
    prisma.outlet.findMany.mockResolvedValue([outletRow]);
    prisma.outlet.count.mockResolvedValue(4);
    prisma.channelPartner.findFirst.mockResolvedValue(null);
    prisma.visibilityForm.findUnique.mockResolvedValue(tenantForm);
    prisma.visibilityCapture.findFirst.mockResolvedValue(null);
    prisma.visibilityCapture.findUnique.mockResolvedValue(null);
    prisma.visibilityCapture.findMany.mockResolvedValue([]);
    prisma.visibilityCapture.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'cap1', ...data, campaignId: data.campaignId ?? null, holdAt: null, holdByUserId: null, holdReason: null,
    }));
    prisma.visibilityCapture.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'cap1', ...data }));
    prisma.visibilityCaptureSubmission.create.mockResolvedValue({ id: 'sub1' });
    prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([camp('camp1', 'Diwali endcaps')]);
    prisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: 't1', publishedVersion: 2 });
    prisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({ version: 2, formSchema: campaignSchema });
    storage.openBoundedObject.mockResolvedValue({ stream: Readable.from([Buffer.from('img')]), size: 3, contentType: 'image/jpeg' });
    media.computeImageHashFromStream.mockResolvedValue('h');
    media.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityCaptureService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: TenantService, useValue: tenant },
        { provide: TenantSettingsService, useValue: settings },
        { provide: VisibilityMediaService, useValue: media },
        { provide: VisibilityGuideService, useValue: { isGuideEnabled: jest.fn(), resolveForOutlet: jest.fn() } },
      ],
    }).compile();
    service = module.get(VisibilityCaptureService);
  });
  const on = () => settings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: ON_CFG });

  // ── OFF parity ──
  describe('switch OFF (Bajaj) — identical writes, reads and payloads', () => {
    it('submit: tenant form, no campaignId key in capture / submission data, no campaign reads, response without new columns', async () => {
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      const capData = prisma.visibilityCapture.create.mock.calls[0][0].data;
      const subData = prisma.visibilityCaptureSubmission.create.mock.calls[0][0].data;
      expect(capData).not.toHaveProperty('campaignId');
      expect(subData).not.toHaveProperty('campaignId');
      expect(prisma.$executeRaw).not.toHaveBeenCalled(); // S1: no campaign lock when the switch is off
      expect(capData.formVersion).toBe(3);
      expect(prisma.visibilityForm.findUnique).toHaveBeenCalledWith({ where: { clientId: 't1' } });
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
      expect(prisma.visibilityCampaignForm.findUnique).not.toHaveBeenCalled();
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(res.capture).not.toHaveProperty(k);
      expect(res.capture).toMatchObject({ id: 'cap1', status: 'SUBMITTED', formVersion: 3 });
    });

    it('submit: a row without the new columns is returned AS IS (same object)', async () => {
      const row = { id: 'cap1', currentVersion: 1 };
      prisma.visibilityCapture.create.mockResolvedValue(row);
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } });
      expect(res.capture).toBe(row);
    });

    it('resubmit: no campaignId / hold keys in the update', async () => {
      const capRow = { id: 'cap1', outletId: 'o1', windowKey: CUR, status: 'REJECTED', currentVersion: 1, formValues: {}, photoReviews: null, formVersion: 3, updatedAt: new Date(), campaignId: null, holdAt: null, holdByUserId: null, holdReason: null };
      prisma.visibilityCapture.findFirst.mockResolvedValueOnce(capRow).mockResolvedValueOnce(null);
      prisma.visibilityCapture.findUnique.mockResolvedValue(capRow);
      const res = await service.resubmitCapture(user, 'cap1', { formValues: { photo: 'visibility-media/t1/c.jpg' } });
      const data = prisma.visibilityCapture.update.mock.calls[0][0].data;
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(data).not.toHaveProperty(k);
      for (const k of ['campaignId', 'holdAt', 'holdByUserId', 'holdReason']) expect(res.capture).not.toHaveProperty(k);
    });

    it('eligible: no campaign / notInCampaign keys, the pre-change outlet where + capture select', async () => {
      const res = await service.getSalesEligible(user);
      expect(res).not.toHaveProperty('notInCampaign');
      expect(res.outlets[0]).not.toHaveProperty('campaign');
      expect(prisma.outlet.findMany.mock.calls[0][0].where).toEqual({ ...oldBase('t1', ['SSS']), id: { in: ['o1'] } });
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].select).not.toHaveProperty('campaignId');
      expect(prisma.outlet.count).not.toHaveBeenCalled();
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });

    it('outlet status: the pre-change outlet select; no campaign key', async () => {
      const res = await service.getOutletStatus(user, 'o1');
      expect(prisma.outlet.findFirst.mock.calls[0][0].select).toEqual({
        id: true, outletCode: true, name: true, ...OUT_OF_SCOPE_REASON_SELECT, outletType: { select: { code: true, name: true } },
      });
      expect(res).not.toHaveProperty('campaign');
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });

    it('sales form: the tenant form (outletId ignored)', async () => {
      expect(await service.getSalesForm(user, 'o1')).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(await service.getSalesForm(user)).toEqual({ formSchema: tenantForm.formSchema, version: 3 });
      expect(prisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });
  });

  // ── ON behaviour ──
  describe('switch ON', () => {
    beforeEach(on);

    it('submit stamps the ONE live campaign and validates against + stores its published form version', async () => {
      await service.submitCapture(user, { outletId: 'o1', formValues: values });
      const capData = prisma.visibilityCapture.create.mock.calls[0][0].data;
      expect(capData.campaignId).toBe('camp1');
      expect(capData.formVersion).toBe(2);
      expect(prisma.visibilityCaptureSubmission.create.mock.calls[0][0].data).toMatchObject({ campaignId: 'camp1', formVersion: 2 });
      expect(prisma.visibilityForm.findUnique).not.toHaveBeenCalledWith({ where: { clientId: 't1' } });
      // Membership read for the window's month, before validation AND again inside the transaction.
      expect(prisma.visibilityCampaignOutlet.findMany).toHaveBeenCalledTimes(2);
      // S1: the in-transaction re-check runs under the SHARED campaign tenant lock (same key as the campaign service's
      // exclusive lock), taken BEFORE that re-check.
      const lockCall = prisma.$executeRaw.mock.calls.find((c: unknown[]) =>
        (c[0] as string[]).join('?').includes('pg_advisory_xact_lock_shared'),
      );
      expect(lockCall).toBeDefined();
      expect((lockCall![0] as string[]).join('?')).toBe("SELECT pg_advisory_xact_lock_shared(hashtext('viscamp:' || ?::text))");
      expect(lockCall![1]).toBe('t1');
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.visibilityCampaignOutlet.findMany.mock.invocationCallOrder[1],
      );
      expect(prisma.visibilityCampaignOutlet.findMany.mock.calls[0][0].where).toEqual({
        clientId: 't1', outletId: { in: ['o1'] }, ...visibilityCampaignMembershipWhere(CUR_MONTH),
      });
    });

    it('S2: the switch is read FRESH — a capture / sales form right after switch-on (stale cache said OFF) is a campaign one', async () => {
      // A cached (stale) OFF config until the cache is busted; the fresh read says ON.
      let fresh = false;
      settings.invalidate.mockImplementation(() => { fresh = true; });
      settings.getEffectiveSettings.mockImplementation(async () => {
        const cfg = fresh ? ON_CFG : OFF_CFG;
        fresh = false; // the next read without a bust is the stale one again
        return { visibilityConfig: cfg };
      });
      expect(await service.getSalesForm(user, 'o1')).toEqual({ formSchema: campaignSchema, version: 2, campaignId: 'camp1' });
      await service.submitCapture(user, { outletId: 'o1', formValues: values });
      expect(prisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ campaignId: 'camp1', formVersion: 2 });
      expect(settings.invalidate).toHaveBeenCalledWith('t1');
    });

    it('campaign form is enforced: a field only the campaign form requires is required', async () => {
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/a.jpg' } }),
      ).rejects.toThrow(/Form validation failed/);
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('no live membership → 400 with the contract reason; nothing written', async () => {
      prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([]);
      const err = await service.submitCapture(user, { outletId: 'o1', formValues: values }).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(outOfCampaignReason(CUR_MONTH));
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('two live memberships → 409 naming both campaigns', async () => {
      prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([camp('camp1', 'Diwali endcaps'), camp('camp2', 'Winter shelf')]);
      const err = await service.submitCapture(user, { outletId: 'o1', formValues: values }).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe(campaignMembershipConflictMessage('OC1', CUR_MONTH, ['Diwali endcaps', 'Winter shelf']));
      expect(err.message).toContain('"Diwali endcaps" and "Winter shelf"');
    });

    it('membership changed between form load and save → 409, nothing written', async () => {
      prisma.visibilityCampaignOutlet.findMany
        .mockResolvedValueOnce([camp('camp1', 'Diwali endcaps')])
        .mockResolvedValueOnce([camp('camp2', 'Winter shelf')]);
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values })).rejects.toThrow(ConflictException);
      expect(prisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('campaign without a published form → 400 CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE', async () => {
      prisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: 't1', publishedVersion: null });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: values })).rejects.toThrow(
        CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE,
      );
    });

    it('resubmit keeps the capture campaign and clears a hold ONLY when one was set', async () => {
      const base = { id: 'cap1', outletId: 'o1', windowKey: CUR, status: 'REJECTED', currentVersion: 1, formValues: {}, photoReviews: null, formVersion: 2, updatedAt: new Date(), campaignId: 'camp1' };
      const held = { ...base, holdAt: new Date(), holdByUserId: 'aud1', holdReason: 'Blurry' };
      prisma.visibilityCapture.findFirst.mockResolvedValueOnce(held).mockResolvedValueOnce(null);
      prisma.visibilityCapture.findUnique.mockResolvedValue(held);
      await service.resubmitCapture(user, 'cap1', { formValues: values });
      expect(prisma.visibilityCapture.update.mock.calls[0][0].data).toMatchObject({
        campaignId: 'camp1', holdAt: null, holdByUserId: null, holdReason: null, status: 'SUBMITTED', formVersion: 2,
      });

      jest.clearAllMocks();
      on();
      const clean = { ...base, holdAt: null, holdByUserId: null, holdReason: null };
      prisma.visibilityCapture.findFirst.mockResolvedValueOnce(clean).mockResolvedValueOnce(null);
      prisma.visibilityCapture.findUnique.mockResolvedValue(clean);
      await service.resubmitCapture(user, 'cap1', { formValues: values });
      const data = prisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data.campaignId).toBe('camp1');
      for (const k of ['holdAt', 'holdByUserId', 'holdReason']) expect(data).not.toHaveProperty(k);
    });

    it('eligible: each row has its campaign card; response has notInCampaign; scope needs the month membership', async () => {
      const res = (await service.getSalesEligible(user)) as unknown as {
        notInCampaign: number;
        outlets: Array<{ campaign: unknown }>;
      };
      expect(res.notInCampaign).toBe(4);
      expect(res.outlets[0].campaign).toEqual({
        id: 'camp1',
        name: 'Diwali endcaps',
        startMonth: CUR_MONTH,
        endMonth: CUR_MONTH,
        instructions: 'Show the end cap',
        sampleImages: [{ key: 'visibility-media/t1/ref.jpg', url: '/v1/visibility/captures/media?key=visibility-media%2Ft1%2Fref.jpg' }],
      });
      expect(prisma.outlet.findMany.mock.calls[0][0].where).toEqual({
        AND: [{ ...oldBase('t1', ['SSS']), id: { in: ['o1'] } }, campaignClause(CUR_MONTH)],
      });
      // notInCampaign = team outlets in scope WITHOUT the campaign clause AND without a live membership.
      expect(prisma.outlet.count.mock.calls[0][0].where).toEqual({
        ...visibilityUniverseBase('t1', ['SSS']),
        id: { in: ['o1'] },
        NOT: campaignClause(CUR_MONTH),
      });
      expect(prisma.visibilityCapture.findMany.mock.calls[0][0].select).toHaveProperty('campaignId', true);
    });

    it('outlet status: campaign card + the out-of-campaign reason for an outlet in no campaign', async () => {
      prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([]);
      prisma.outlet.findFirst
        .mockResolvedValueOnce({ ...outletRow, deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, visibilityCampaignOutlets: [] })
        .mockResolvedValueOnce(null); // isOutletInScope → not in scope
      const res = (await service.getOutletStatus(user, 'o1')) as unknown as { campaign: unknown; notInScopeReason: string; inScope: boolean };
      expect(res.inScope).toBe(false);
      expect(res.notInScopeReason).toBe(outOfCampaignReason(CUR_MONTH));
      expect(res.campaign).toBeNull();
      expect(prisma.outlet.findFirst.mock.calls[0][0].select).toMatchObject({
        visibilityCampaignOutlets: { where: visibilityCampaignMembershipWhere(CUR_MONTH), select: { id: true }, take: 1 },
      });
    });

    it('sales form: needs the outlet; returns the campaign published form', async () => {
      await expect(service.getSalesForm(user)).rejects.toThrow(CAMPAIGN_FORM_NEEDS_OUTLET_MESSAGE);
      expect(await service.getSalesForm(user, 'o1')).toEqual({ formSchema: campaignSchema, version: 2, campaignId: 'camp1' });
      prisma.visibilityCampaignOutlet.findMany.mockResolvedValue([]);
      await expect(service.getSalesForm(user, 'o1')).rejects.toThrow(outOfCampaignReason(CUR_MONTH));
    });
  });
});

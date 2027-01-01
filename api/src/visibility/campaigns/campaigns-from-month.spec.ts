/**
 * Owner decision 2027-01-01 (approved wording): "The system records the month campaigns were turned on; the campaign
 * rule applies only from that month onwards. Earlier months' reports, Excel and points stay exactly as they were.
 * Turning the switch off later doesn't rewrite campaign months either."
 *
 * Built as `visibilityConfig.campaignPeriods = [{ fromMonth, toMonth | null }]` (server-owned). Covers: the period
 * transitions (on → off → on, reopen vs gap), the rule for months inside / outside / in a gap — regardless of the switch
 * — the scope helper (the report / Excel / dashboards path) on both sides of every boundary, the PUT /visibility/config
 * writer (stamp, close, reopen, legacy campaignsFromMonth migration, Bajaj no key), and the settings reader.
 *
 * Run: npx jest src/visibility/campaigns/campaigns-from-month.spec.ts
 */
import { Test } from '@nestjs/testing';
import { VisibilityAdminService } from '../visibility-admin.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  campaignPeriodsOf,
  campaignRuleApplies,
  currentIstMonth,
  hasCampaignScopeConfig,
  nextCampaignPeriods,
  parseCampaignPeriods,
  shiftCampaignMonth,
} from './campaigns.contract';
import {
  OUT_OF_SCOPE_REASON_SELECT,
  campaignMonthOpts,
  outOfScopeReasonSelect,
  visibilityOutOfScopeReason,
  visibilityUniverseWhere,
  visibilityWindowUniverseWhere,
  withVisibilityProgramWhere,
  withoutCampaignScope,
} from '../visibility-scope.helper';

const cur = currentIstMonth();
const M = (n: number) => shiftCampaignMonth(cur, n);
const base = { clientId: 't1' };
const live = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };
/** IST window bounds of a month (start, end) as UTC instants. */
const monthWindow = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return { start: new Date(Date.UTC(y, mo - 1, 1) - 330 * 60_000), end: new Date(Date.UTC(y, mo, 1) - 330 * 60_000), closed: true };
};
const hasClause = (w: unknown) => JSON.stringify(w).includes('visibilityCampaignOutlets');

describe('nextCampaignPeriods — the switch transitions (server-owned)', () => {
  it('first switch-on opens a period at the current month', () => {
    expect(nextCampaignPeriods([], false, true, cur)).toEqual([{ fromMonth: cur, toMonth: null }]);
  });
  it('switch-off closes the open period at the PREVIOUS month; a period opened this month is dropped', () => {
    expect(nextCampaignPeriods([{ fromMonth: M(-3), toMonth: null }], true, false, cur)).toEqual([{ fromMonth: M(-3), toMonth: M(-1) }]);
    expect(nextCampaignPeriods([{ fromMonth: cur, toMonth: null }], true, false, cur)).toEqual([]);
  });
  it('switch-on right after a period ended (previous month or later) REOPENS it — no gap period', () => {
    expect(nextCampaignPeriods([{ fromMonth: M(-3), toMonth: M(-1) }], false, true, cur)).toEqual([{ fromMonth: M(-3), toMonth: null }]);
  });
  it('switch-on after a real gap appends a new period (the gap months stay normal)', () => {
    expect(nextCampaignPeriods([{ fromMonth: M(-6), toMonth: M(-4) }], false, true, cur)).toEqual([
      { fromMonth: M(-6), toMonth: M(-4) },
      { fromMonth: cur, toMonth: null },
    ]);
  });
  it('on → off → on → off sequence keeps every campaign month and no gap month', () => {
    let p = nextCampaignPeriods([], false, true, M(-6)); // on at M-6
    p = nextCampaignPeriods(p, true, false, M(-4)); // off at M-4 → M-6..M-5
    p = nextCampaignPeriods(p, false, true, M(-2)); // on at M-2 (gap M-4..M-3)
    p = nextCampaignPeriods(p, true, false, cur); // off now → M-2..M-1
    expect(p).toEqual([
      { fromMonth: M(-6), toMonth: M(-5) },
      { fromMonth: M(-2), toMonth: M(-1) },
    ]);
    const cfg = { campaignPeriods: p };
    expect([M(-7), M(-6), M(-5), M(-4), M(-3), M(-2), M(-1), cur].map((m) => campaignRuleApplies(cfg, m))).toEqual([
      false, true, true, false, false, true, true, false,
    ]);
  });
  it('no change → the periods as they are', () => {
    const p = [{ fromMonth: M(-2), toMonth: null }];
    expect(nextCampaignPeriods(p, true, true, cur)).toEqual(p);
    expect(nextCampaignPeriods([], false, false, cur)).toEqual([]);
  });
});

describe('campaignRuleApplies — inside / outside / gap, regardless of the switch', () => {
  it('switch ON, open period: from its month on; earlier months as before', () => {
    const cfg = { campaigns: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] };
    expect(campaignRuleApplies(cfg, M(-1))).toBe(false);
    expect(campaignRuleApplies(cfg, cur)).toBe(true);
    expect(campaignRuleApplies(cfg, M(2))).toBe(true);
  });
  it('switch OFF after campaign months: those months STAY campaign months; later months are normal', () => {
    const cfg = { campaignPeriods: [{ fromMonth: M(-3), toMonth: M(-1) }] };
    expect(campaignRuleApplies(cfg, M(-4))).toBe(false);
    expect(campaignRuleApplies(cfg, M(-3))).toBe(true);
    expect(campaignRuleApplies(cfg, M(-1))).toBe(true);
    expect(campaignRuleApplies(cfg, cur)).toBe(false);
    expect(hasCampaignScopeConfig(cfg)).toBe(true);
  });
  it('inconsistent data (switch off, period still open) never restricts the current month', () => {
    const cfg = { campaignPeriods: [{ fromMonth: M(-2), toMonth: null }] };
    expect(campaignRuleApplies(cfg, M(-1))).toBe(true);
    expect(campaignRuleApplies(cfg, cur)).toBe(false);
  });
  it('Bajaj (nothing recorded, off) → never; switch on with nothing recorded → every month (pre-decision)', () => {
    expect(campaignRuleApplies({}, cur)).toBe(false);
    expect(campaignRuleApplies(null, cur)).toBe(false);
    expect(hasCampaignScopeConfig({})).toBe(false);
    expect(campaignRuleApplies({ campaigns: true }, '2020-01')).toBe(true);
  });
  it('legacy campaignsFromMonth is read as ONE open period while on; ignored while off (end unknown)', () => {
    expect(campaignPeriodsOf({ campaigns: true, campaignsFromMonth: M(-1) })).toEqual([{ fromMonth: M(-1), toMonth: null }]);
    expect(campaignRuleApplies({ campaigns: true, campaignsFromMonth: M(-1) }, M(-2))).toBe(false);
    expect(campaignPeriodsOf({ campaignsFromMonth: M(-1) })).toEqual([]);
  });
  it('malformed periods are dropped', () => {
    expect(parseCampaignPeriods([{ fromMonth: '2026-13', toMonth: null }, { fromMonth: M(-1), toMonth: M(-2) }, 'x', { fromMonth: M(-1) }])).toEqual([
      { fromMonth: M(-1), toMonth: null },
    ]);
  });
});

describe('scope helper (report / Excel / dashboards / metrics path) — both sides of every boundary', () => {
  const onNow = { outletScope: ['SSS'], campaigns: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] };
  const offAfter = { outletScope: ['SSS'], campaignPeriods: [{ fromMonth: M(-3), toMonth: M(-2) }] };

  it('a month BEFORE the period: exactly the switch-off where (same object)', () => {
    expect(withVisibilityProgramWhere(base, onNow, { month: M(-1) })).toBe(base);
  });
  it('the period\'s months: standing OR the live-campaign branch (ADDITIVE)', () => {
    for (const m of [cur, M(1)]) {
      const w = withVisibilityProgramWhere(base, onNow, { month: m }) as { OR: unknown[] };
      expect(w.OR).toHaveLength(2);
      expect(w.OR[0]).toBe(base);
      expect(JSON.stringify(w.OR[1])).toContain(`"lte":"${m}"`);
    }
  });
  it('switched OFF: a CLOSED window of a campaign month keeps the clause; a later month and a month before do not', () => {
    const off = { outletScope: ['SSS'] };
    expect(hasClause(visibilityWindowUniverseWhere('t1', offAfter, monthWindow(M(-3))))).toBe(true);
    expect(hasClause(visibilityWindowUniverseWhere('t1', offAfter, monthWindow(M(-2))))).toBe(true);
    expect(visibilityWindowUniverseWhere('t1', offAfter, monthWindow(M(-1)))).toEqual(visibilityWindowUniverseWhere('t1', off, monthWindow(M(-1))));
    expect(visibilityWindowUniverseWhere('t1', offAfter, monthWindow(M(-4)))).toEqual(visibilityWindowUniverseWhere('t1', off, monthWindow(M(-4))));
    // Today's universe (rep list, reminders) after the switch-off: the normal scope.
    expect(visibilityUniverseWhere('t1', offAfter)).toEqual(visibilityUniverseWhere('t1', off));
  });
  it('month-aware callers get { month } whenever periods are recorded (also switched off); Bajaj gets nothing', () => {
    expect(campaignMonthOpts(offAfter, M(-3))).toEqual({ month: M(-3) });
    expect(campaignMonthOpts({ programs: [] }, M(-3))).toBeUndefined();
  });
  it('withoutCampaignScope drops the switch AND the periods; Bajaj → the same object', () => {
    const stripped = withoutCampaignScope(offAfter);
    expect(stripped).toEqual({ outletScope: ['SSS'] });
    expect(withVisibilityProgramWhere(base, stripped, { month: M(-3) })).toBe(base);
    const bajaj = { outletScope: ['SSS'], programs: [] as string[] };
    expect(withoutCampaignScope(bajaj)).toBe(bajaj);
  });
  it('out-of-scope reason: a campaign member of a campaign month is in scope whatever its type; else the standing rules', () => {
    const wholesaler = { ...live, outletType: { code: 'WS' } };
    expect(visibilityOutOfScopeReason({ ...wholesaler, visibilityCampaignOutlets: [{ id: 'm' }] }, offAfter, { month: M(-3) })).toBeNull();
    expect(visibilityOutOfScopeReason({ ...wholesaler, visibilityCampaignOutlets: [{ id: 'm' }] }, offAfter, { month: M(-1) })).toMatch(
      /Outlet type WS is not part/,
    );
    expect(visibilityOutOfScopeReason(live, offAfter, { month: M(-3) })).toBeNull(); // standing, no membership
    expect(visibilityOutOfScopeReason(live, offAfter, { month: M(-1) })).toBeNull();
    expect(outOfScopeReasonSelect(onNow, { month: M(-1) })).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(outOfScopeReasonSelect(onNow, { month: cur })).toHaveProperty('visibilityCampaignOutlets');
  });
});

describe('PUT /visibility/config — campaignPeriods are server-owned', () => {
  const owner: JwtPayload = { sub: 'u1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Owner' };
  const oneAMonth = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: true, radiusMeters: 50 } };
  const mockPrisma = {
    programSetting: { upsert: jest.fn() },
    salesHierarchyLevel: { findMany: jest.fn() },
    auditLog: { create: jest.fn() },
    outlet: { groupBy: jest.fn() },
  };
  const mockTenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
  const mockSettings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };
  let service: VisibilityAdminService;
  const stored = () => mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue;
  const storedIs = (cfg: Record<string, unknown>) => mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: cfg });
  const switchRow = () =>
    mockPrisma.auditLog.create.mock.calls
      .map((c: [{ data: { metadata: Record<string, unknown> } }]) => c[0].data.metadata)
      .find((m: Record<string, unknown>) => m.key === 'visibilityConfig.campaigns');

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps1' });
    mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([{ code: 'SO', name: 'SO', level: 2 }]);
    storedIs(oneAMonth);
    const module = await Test.createTestingModule({
      providers: [
        VisibilityAdminService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
      ],
    }).compile();
    service = module.get(VisibilityAdminService);
  });

  it('first switch-on opens a period at the current IST month (audit row names before / after)', async () => {
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored()).toMatchObject({ campaigns: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] });
    expect(switchRow()).toMatchObject({ before: false, after: true, campaignPeriodsBefore: [], campaignPeriodsAfter: [{ fromMonth: cur, toMonth: null }] });
  });

  it('switch-off keeps the campaign months (period closed at the previous month); switch-on reopens it', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignPeriods: [{ fromMonth: M(-2), toMonth: null }] });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaigns');
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: M(-1) }]);
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaignPeriods: [{ fromMonth: M(-2), toMonth: M(-1) }] });
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: null }]);
  });

  it('a save without a switch change carries the periods unchanged (switched off: still recorded)', async () => {
    storedIs({ ...oneAMonth, campaignPeriods: [{ fromMonth: M(-5), toMonth: M(-4) }] });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-5), toMonth: M(-4) }]);
  });

  it('a legacy campaignsFromMonth is migrated into the periods and no longer stored', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignsFromMonth: M(-2) });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: null }]);
    expect(stored()).not.toHaveProperty('campaignsFromMonth');
  });

  it('a tenant that never switches on (Bajaj-shaped) never gets the key', async () => {
    await service.setConfig(owner, oneAMonth as never);
    expect(stored()).not.toHaveProperty('campaignPeriods');
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaignPeriods');
  });
});

describe('TenantSettingsService reader — campaignPeriods', () => {
  it('passes valid periods through, drops malformed ones, and adds nothing when absent', async () => {
    const prisma = { programSetting: { findMany: jest.fn() } };
    const svc = new TenantSettingsService(prisma as never);
    const read = async (v: Record<string, unknown>) => {
      prisma.programSetting.findMany.mockResolvedValue([{ settingKey: 'visibilityConfig', settingValue: v }]);
      svc.invalidate('t1');
      return (await svc.getEffectiveSettings('t1')).visibilityConfig as unknown as Record<string, unknown>;
    };
    expect((await read({ outletScope: ['SSS'], campaignPeriods: [{ fromMonth: M(-2), toMonth: M(-1) }, { fromMonth: 'bad' }] })).campaignPeriods).toEqual([
      { fromMonth: M(-2), toMonth: M(-1) },
    ]);
    expect(await read({ outletScope: ['SSS'], campaignPeriods: [{ fromMonth: 'bad' }] })).not.toHaveProperty('campaignPeriods');
    expect(await read({ outletScope: ['SSS'] })).not.toHaveProperty('campaignPeriods');
  });
});

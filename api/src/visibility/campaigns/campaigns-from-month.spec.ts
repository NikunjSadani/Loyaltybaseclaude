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
  campaignCapturedOnlyMonth,
  campaignPeriodsOf,
  campaignRuleApplies,
  CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE,
  currentIstMonth,
  hasCampaignScopeConfig,
  nextCampaignPeriods,
  parseCampaignPeriods,
  shiftCampaignMonth,
} from './campaigns.contract';
import {
  OUT_OF_SCOPE_REASON_SELECT,
  campaignMonthOpts,
  liveCaptureScopeConfig,
  outOfScopeReasonSelect,
  visibilityCampaignDueMembershipWhere,
  visibilityCampaignMembershipWhere,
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
  it('S2: switch-off with a campaign capture this month (keepCurrentMonth) closes at THIS month; same-month → { M, M }', () => {
    // (+ the captured-only mark — owner 2027-01-02: only already-captured campaign outlets are due that month)
    expect(nextCampaignPeriods([{ fromMonth: cur, toMonth: null }], true, false, cur, true)).toEqual([
      { fromMonth: cur, toMonth: cur, capturedOnlyLastMonth: true },
    ]);
    expect(nextCampaignPeriods([{ fromMonth: M(-3), toMonth: null }], true, false, cur, true)).toEqual([
      { fromMonth: M(-3), toMonth: cur, capturedOnlyLastMonth: true },
    ]);
    // Without a capture: exactly as before (closed at the previous month / same-month dropped).
    expect(nextCampaignPeriods([{ fromMonth: cur, toMonth: null }], true, false, cur, false)).toEqual([]);
    expect(nextCampaignPeriods([{ fromMonth: M(-3), toMonth: null }], true, false, cur, false)).toEqual([{ fromMonth: M(-3), toMonth: M(-1) }]);
    // Switched back on in the same month → the kept period reopens (no duplicate period).
    expect(nextCampaignPeriods([{ fromMonth: cur, toMonth: cur }], false, true, cur)).toEqual([{ fromMonth: cur, toMonth: null }]);
    // The kept month is a campaign month after the switch-off (report / Excel / points keep the campaign stream).
    const kept = { campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: cur }] };
    expect(campaignRuleApplies(kept, cur)).toBe(true);
    expect(campaignRuleApplies(kept, M(1))).toBe(false);
  });
  it('no change → the periods as they are', () => {
    const p = [{ fromMonth: M(-2), toMonth: null }];
    expect(nextCampaignPeriods(p, true, true, cur)).toEqual(p);
    expect(nextCampaignPeriods([], false, false, cur)).toEqual([]);
  });
});

describe('owner 2027-01-02 — the switch-off month kept as a campaign month counts only ALREADY-CAPTURED campaign outlets', () => {
  it('closing in the month with captures marks the period captured-only; reopening clears the mark', () => {
    const closed = nextCampaignPeriods([{ fromMonth: M(-2), toMonth: null }], true, false, cur, true);
    expect(closed).toEqual([{ fromMonth: M(-2), toMonth: cur, capturedOnlyLastMonth: true }]);
    expect(campaignCapturedOnlyMonth({ campaignPeriods: closed }, cur)).toBe(true);
    expect(campaignCapturedOnlyMonth({ campaignPeriods: closed }, M(-1))).toBe(false); // earlier months: every member due
    const reopened = nextCampaignPeriods(closed, false, true, cur);
    expect(reopened).toEqual([{ fromMonth: M(-2), toMonth: null }]);
    // no captures in the month → closes at the previous month, no mark
    expect(nextCampaignPeriods([{ fromMonth: M(-2), toMonth: null }], true, false, cur, false)).toEqual([{ fromMonth: M(-2), toMonth: M(-1) }]);
  });

  it('the DUE membership adds "the outlet has a campaign capture that month" ONLY in the captured-only month', () => {
    const cfg = { campaignPeriods: [{ fromMonth: M(-2), toMonth: cur, capturedOnlyLastMonth: true as const }] };
    expect(visibilityCampaignDueMembershipWhere(cfg, M(-1))).toEqual(visibilityCampaignMembershipWhere(M(-1)));
    expect(visibilityCampaignDueMembershipWhere(cfg, cur)).toEqual({
      ...visibilityCampaignMembershipWhere(cur),
      outlet: { visibilityCaptures: { some: { windowKey: { startsWith: `${cur}-` }, campaignId: { not: null } } } },
    });
    // the scope's campaign branch (report / Excel / dashboards universe) uses it
    expect(JSON.stringify(withVisibilityProgramWhere(base, cfg, { month: cur }))).toContain('"visibilityCaptures"');
    expect(JSON.stringify(withVisibilityProgramWhere(base, cfg, { month: M(-1) }))).not.toContain('"visibilityCaptures"');
    // Bajaj: nothing
    expect(visibilityCampaignDueMembershipWhere({}, cur)).toEqual(visibilityCampaignMembershipWhere(cur));
  });

  it('the mark survives the stored round-trip (parse)', () => {
    expect(parseCampaignPeriods([{ fromMonth: M(-2), toMonth: cur, capturedOnlyLastMonth: true }, { fromMonth: M(-6), toMonth: M(-4), capturedOnlyLastMonth: 'x' }])).toEqual([
      { fromMonth: M(-6), toMonth: M(-4) },
      { fromMonth: M(-2), toMonth: cur, capturedOnlyLastMonth: true },
    ]);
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
  it('Bajaj (nothing recorded, off) → never; switch on with nothing recorded → from the CURRENT month only (S3)', () => {
    expect(campaignRuleApplies({}, cur)).toBe(false);
    expect(campaignRuleApplies(null, cur)).toBe(false);
    expect(hasCampaignScopeConfig({})).toBe(false);
    // S3 (2027-01-02): never a month before the first switch-on — the old "every month" fallback is gone.
    expect(campaignRuleApplies({ campaigns: true }, '2020-01')).toBe(false);
    expect(campaignRuleApplies({ campaigns: true }, M(-1))).toBe(false);
    expect(campaignRuleApplies({ campaigns: true }, cur)).toBe(true);
    expect(campaignRuleApplies({ campaigns: true }, M(1))).toBe(true);
  });
  it('A: the lasting marker (campaignHistory) alone keeps the tenant campaign-aware but applies the rule to no month', () => {
    const cfg = { campaignHistory: true };
    expect(hasCampaignScopeConfig(cfg)).toBe(true);
    expect(campaignRuleApplies(cfg, cur)).toBe(false);
    expect(campaignRuleApplies(cfg, M(-1))).toBe(false);
    // Only strictly true counts.
    expect(hasCampaignScopeConfig({ campaignHistory: 'true' as never })).toBe(false);
    expect(hasCampaignScopeConfig({ campaignHistory: false })).toBe(false);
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
    expect(withoutCampaignScope({ ...offAfter, campaignHistory: true })).toEqual({ outletScope: ['SSS'] });
  });
  it('S2: a switch-off month kept as { M, M } is a campaign month for the report / Excel scope, but NOT for the live rep scope', () => {
    const kept = { outletScope: ['SSS'], campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: cur }] };
    const off = { outletScope: ['SSS'] };
    // Report / Excel / dashboards (month-aware) keep the campaign branch for M.
    expect(hasClause(withVisibilityProgramWhere(base, kept, { month: cur }))).toBe(true);
    // Live rep scope (capture list / acceptance) after a switch-off never adds campaign outlets.
    expect(liveCaptureScopeConfig(kept)).toEqual(off);
    expect(withVisibilityProgramWhere(base, liveCaptureScopeConfig(kept))).toBe(base);
    // Switch on → the config as-is; Bajaj → the same object.
    const on = { outletScope: ['SSS'], campaigns: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] };
    expect(liveCaptureScopeConfig(on)).toBe(on);
    const bajaj = { outletScope: ['SSS'], programs: [] as string[] };
    expect(liveCaptureScopeConfig(bajaj)).toBe(bajaj);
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
    programSetting: { upsert: jest.fn(), findUnique: jest.fn() },
    salesHierarchyLevel: { findMany: jest.fn() },
    auditLog: { create: jest.fn(), findFirst: jest.fn() },
    outlet: { groupBy: jest.fn() },
    visibilityCapture: { count: jest.fn() },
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
    mockPrisma.programSetting.findUnique.mockResolvedValue({ id: 'ps1' });
    mockPrisma.auditLog.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCapture.count.mockResolvedValue(0);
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

  it('owner 2027-01-02: the frequency stays locked at 1 after a switch-off (campaign history); Bajaj can change it', async () => {
    storedIs({ ...oneAMonth, campaignHistory: true, campaignPeriods: [{ fromMonth: M(-3), toMonth: M(-1) }] });
    await expect(service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 2 } as never)).rejects.toThrow(
      CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE,
    );
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    storedIs(oneAMonth);
    await service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 2 } as never);
    expect(stored().frequencyPerMonth).toBe(2);
  });

  it('a tenant that never switches on (Bajaj-shaped) never gets the key', async () => {
    await service.setConfig(owner, oneAMonth as never);
    expect(stored()).not.toHaveProperty('campaignPeriods');
    expect(stored()).not.toHaveProperty('campaignHistory');
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaignPeriods');
    expect(stored()).not.toHaveProperty('campaignHistory');
    // No campaign read of any kind for a tenant without campaigns.
    expect(mockPrisma.visibilityCapture.count).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.findFirst).not.toHaveBeenCalled();
  });

  it('A: the first switch-on sets campaignHistory; it is KEPT after a switch-off (even when no period survives)', async () => {
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored()).toMatchObject({ campaigns: true, campaignHistory: true });
    // Off in the same month with no campaign capture → the period is dropped, the marker stays.
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaigns: true, campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaigns');
    expect(stored()).not.toHaveProperty('campaignPeriods');
    expect(stored().campaignHistory).toBe(true);
    // Later saves carry it forever.
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaignHistory: true });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignHistory).toBe(true);
    // A stored period (older data without the marker) also sets it.
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaignPeriods: [{ fromMonth: M(-5), toMonth: M(-4) }] });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignHistory).toBe(true);
  });

  it('S2: on → off in the same month WITH a campaign capture keeps { M, M } (audit row says so)', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] });
    mockPrisma.visibilityCapture.count.mockResolvedValue(2);
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(mockPrisma.visibilityCapture.count).toHaveBeenCalledWith({
      where: { clientId: 't1', campaignId: { not: null }, windowKey: { startsWith: `${cur}-` } },
    });
    expect(stored().campaignPeriods).toEqual([{ fromMonth: cur, toMonth: cur, capturedOnlyLastMonth: true }]);
    expect(switchRow()).toMatchObject({ before: true, after: false, keptSwitchOffMonth: cur });
  });

  it('S2: on → off WITHOUT a campaign capture this month drops a same-month period (and closes an older one at M-1)', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: null }] });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaignPeriods');
    expect(switchRow()).not.toHaveProperty('keptSwitchOffMonth');
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaigns: true, campaignPeriods: [{ fromMonth: M(-2), toMonth: null }] });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: M(-1) }]);
  });

  it('S2: on → off with a campaign capture this month closes an OLDER open period at THIS month', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignPeriods: [{ fromMonth: M(-2), toMonth: null }] });
    mockPrisma.visibilityCapture.count.mockResolvedValue(1);
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: cur, capturedOnlyLastMonth: true }]);
  });

  it('S3: switched on before periods existed → seeded from the earliest switch-on audit row (IST month)', async () => {
    storedIs({ ...oneAMonth, campaigns: true });
    // Mid-month (unambiguous in IST) three months ago.
    const [y, mo] = M(-3).split('-').map(Number);
    mockPrisma.auditLog.findFirst.mockResolvedValue({ createdAt: new Date(Date.UTC(y, mo - 1, 15, 6, 0, 0)) });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-3), toMonth: null }]);
    const q = mockPrisma.auditLog.findFirst.mock.calls[0][0];
    expect(q.where).toMatchObject({ entityType: 'PROGRAM_SETTINGS', entityId: 'ps1' });
    expect(JSON.stringify(q.where.AND)).toContain('visibilityConfig.campaigns');
    expect(q.orderBy).toEqual({ createdAt: 'asc' });
    const generic = mockPrisma.auditLog.create.mock.calls.map((c: [{ data: { metadata: Record<string, unknown> } }]) => c[0].data.metadata)
      .find((m: Record<string, unknown>) => m.key === 'visibilityConfig');
    expect(generic).toMatchObject({ campaignPeriodsSeededFrom: 'AUDIT_LOG' });
  });

  it('S3: no audit row → the legacy campaignsFromMonth; neither → the current IST month', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignsFromMonth: M(-2) });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-2), toMonth: null }]);
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaigns: true });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaignPeriods).toEqual([{ fromMonth: cur, toMonth: null }]);
    // Already has periods → never re-seeded, no audit lookup.
    mockPrisma.auditLog.findFirst.mockClear();
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaigns: true, campaignPeriods: [{ fromMonth: M(-1), toMonth: null }] });
    await service.setConfig(owner, oneAMonth as never);
    expect(mockPrisma.auditLog.findFirst).not.toHaveBeenCalled();
    expect(stored().campaignPeriods).toEqual([{ fromMonth: M(-1), toMonth: null }]);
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
  it('A: passes campaignHistory ONLY when stored strictly true (Bajaj / malformed → absent)', async () => {
    const prisma = { programSetting: { findMany: jest.fn() } };
    const svc = new TenantSettingsService(prisma as never);
    const read = async (v: Record<string, unknown>) => {
      prisma.programSetting.findMany.mockResolvedValue([{ settingKey: 'visibilityConfig', settingValue: v }]);
      svc.invalidate('t1');
      return (await svc.getEffectiveSettings('t1')).visibilityConfig as unknown as Record<string, unknown>;
    };
    expect((await read({ outletScope: ['SSS'], campaignHistory: true })).campaignHistory).toBe(true);
    for (const bad of ['true', 1, false, null]) {
      expect(await read({ outletScope: ['SSS'], campaignHistory: bad })).not.toHaveProperty('campaignHistory');
    }
    expect(await read({ outletScope: ['SSS'] })).not.toHaveProperty('campaignHistory');
  });
});

/**
 * Owner decision 2027-01-01 — the campaign scope rule applies ONLY from the month campaigns were switched on
 * (`visibilityConfig.campaignsFromMonth`, server-set, kept when switched off, never moved on a later switch-on).
 * Covers: the rule itself, both sides of the boundary in the scope helper (where-clause, reason, reason select), the
 * writer (stamp / keep / re-enable / Bajaj no key), the settings reader, and the generic Settings writer.
 *
 * Run: npx jest src/visibility/campaigns/campaigns-from-month.spec.ts
 */
import { Test } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { VisibilityAdminService } from '../visibility-admin.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { campaignRuleApplies, currentIstMonth, shiftCampaignMonth } from './campaigns.contract';
import {
  OUT_OF_SCOPE_REASON_SELECT,
  outOfScopeReasonSelect,
  visibilityOutOfScopeReason,
  visibilityUniverseWhere,
  visibilityWindowUniverseWhere,
  withVisibilityProgramWhere,
} from '../visibility-scope.helper';

const cur = currentIstMonth();
const prev = shiftCampaignMonth(cur, -1);
const next = shiftCampaignMonth(cur, 1);

const base = { clientId: 't1' };
const onFrom = (from: string) => ({ outletScope: ['SSS'], campaigns: true, campaignsFromMonth: from });
const liveOutlet = { deletedAt: null, deactivatedAt: null, isActive: true, kycIntent: null, outletType: { code: 'SSS' } };

describe('campaignRuleApplies (owner 2027-01-01)', () => {
  it('off → never (even with a kept from-month: a switched-off tenant behaves as before campaigns)', () => {
    expect(campaignRuleApplies({ campaignsFromMonth: prev }, cur)).toBe(false);
    expect(campaignRuleApplies(null, cur)).toBe(false);
    expect(campaignRuleApplies({}, cur)).toBe(false);
  });
  it('on → only for months on/after the from-month', () => {
    expect(campaignRuleApplies({ campaigns: true, campaignsFromMonth: cur }, prev)).toBe(false);
    expect(campaignRuleApplies({ campaigns: true, campaignsFromMonth: cur }, cur)).toBe(true);
    expect(campaignRuleApplies({ campaigns: true, campaignsFromMonth: cur }, next)).toBe(true);
  });
  it('on without a valid from-month → every month (the pre-decision behaviour)', () => {
    expect(campaignRuleApplies({ campaigns: true }, '2020-01')).toBe(true);
    expect(campaignRuleApplies({ campaigns: true, campaignsFromMonth: 'nonsense' }, '2020-01')).toBe(true);
  });
});

describe('scope helper — both sides of the from-month boundary', () => {
  it('a month BEFORE the from-month: the where is exactly the switch-off one (same object)', () => {
    expect(withVisibilityProgramWhere(base, { campaigns: true, campaignsFromMonth: cur }, { month: prev })).toBe(base);
    expect(withVisibilityProgramWhere(base, {}, { month: prev })).toBe(base);
  });
  it('the from-month and later: the live-campaign membership clause is AND-ed in', () => {
    for (const m of [cur, next]) {
      const w = withVisibilityProgramWhere(base, { campaigns: true, campaignsFromMonth: cur }, { month: m }) as { AND: unknown[] };
      expect(w.AND).toHaveLength(2);
      expect(JSON.stringify(w.AND[1])).toContain(`"lte":"${m}"`);
    }
  });
  it('a closed window of a month before the from-month: identical to the switched-off universe', () => {
    const start = new Date(Date.UTC(2020, 0, 1) - 330 * 60_000);
    const end = new Date(Date.UTC(2020, 1, 1) - 330 * 60_000);
    const off = visibilityWindowUniverseWhere('t1', { outletScope: ['SSS'] }, { start, end, closed: true });
    const on = visibilityWindowUniverseWhere('t1', onFrom(cur), { start, end, closed: true });
    expect(on).toEqual(off);
    expect(visibilityUniverseWhere('t1', onFrom(cur), { month: prev })).toEqual(visibilityUniverseWhere('t1', { outletScope: ['SSS'] }));
  });
  it('out-of-scope reason: no campaign reason before the from-month; the campaign reason from it on', () => {
    expect(visibilityOutOfScopeReason(liveOutlet, onFrom(cur), { month: prev })).toBeNull();
    expect(visibilityOutOfScopeReason(liveOutlet, onFrom(cur), { month: cur })).toMatch(/not in a live visibility campaign/);
    expect(outOfScopeReasonSelect(onFrom(cur), { month: prev })).toBe(OUT_OF_SCOPE_REASON_SELECT);
    expect(outOfScopeReasonSelect(onFrom(cur), { month: cur })).toHaveProperty('visibilityCampaignOutlets');
  });
  it('switched OFF after campaign months: every month (incl. the campaign months) is the switch-off where', () => {
    const offKept = { outletScope: ['SSS'], campaignsFromMonth: prev };
    expect(withVisibilityProgramWhere(base, { campaignsFromMonth: prev }, { month: prev })).toBe(base);
    expect(withVisibilityProgramWhere(base, { campaignsFromMonth: prev }, { month: cur })).toBe(base);
    expect(visibilityOutOfScopeReason(liveOutlet, offKept, { month: cur })).toBeNull();
  });
});

describe('PUT /visibility/config — campaignsFromMonth is server-set', () => {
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

  it('first switch-on stamps the current IST month (and the switch audit row names it)', async () => {
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored()).toMatchObject({ campaigns: true, campaignsFromMonth: cur });
    const row = mockPrisma.auditLog.create.mock.calls
      .map((c: [{ data: { metadata: Record<string, unknown> } }]) => c[0].data.metadata)
      .find((m: Record<string, unknown>) => m.key === 'visibilityConfig.campaigns');
    expect(row).toMatchObject({ before: false, after: true, campaignsFromMonth: cur });
  });

  it('switch-off KEEPS the from-month; switching on again keeps the ORIGINAL earliest month', async () => {
    storedIs({ ...oneAMonth, campaigns: true, campaignsFromMonth: prev });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaigns');
    expect(stored().campaignsFromMonth).toBe(prev);
    mockPrisma.programSetting.upsert.mockClear();
    storedIs({ ...oneAMonth, campaignsFromMonth: prev });
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored()).toMatchObject({ campaigns: true, campaignsFromMonth: prev });
  });

  it('a tenant that never switches on (Bajaj-shaped) never gets the key', async () => {
    await service.setConfig(owner, oneAMonth as never);
    expect(stored()).not.toHaveProperty('campaignsFromMonth');
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaignsFromMonth');
  });
});

describe('TenantSettingsService reader — campaignsFromMonth', () => {
  it('passes a valid stored month through, drops a malformed one, and adds nothing when absent', async () => {
    const rows = (v: Record<string, unknown>) => [{ settingKey: 'visibilityConfig', settingValue: v }];
    const prisma = { programSetting: { findMany: jest.fn() } };
    const svc = new TenantSettingsService(prisma as never);
    const read = async (v: Record<string, unknown>) => {
      prisma.programSetting.findMany.mockResolvedValue(rows(v));
      svc.invalidate('t1');
      return (await svc.getEffectiveSettings('t1')).visibilityConfig as unknown as Record<string, unknown>;
    };
    expect((await read({ outletScope: ['SSS'], campaignsFromMonth: prev })).campaignsFromMonth).toBe(prev);
    expect(await read({ outletScope: ['SSS'], campaignsFromMonth: '2026-13' })).not.toHaveProperty('campaignsFromMonth');
    expect(await read({ outletScope: ['SSS'] })).not.toHaveProperty('campaignsFromMonth');
  });
});

// The generic Settings writer refusal is asserted in visibility-campaigns-switch.spec.ts alongside the switch itself.
void ForbiddenException;

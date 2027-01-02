/**
 * Visibility campaigns — the per-tenant switch `visibilityConfig.campaigns` (VISIBILITY-CAMPAIGNS-DESIGN.md, Phase 1).
 * Three writers/readers: PUT /visibility/config (VisibilityAdminService.setConfig), the generic Gifsy Settings writer
 * (AdminCoreService.upsertSetting) and the settings reader (TenantSettingsService). Mirrors the allowApproveOverride
 * pattern: stored only when true, carried over when omitted, owner-only change with its own audit row — plus the
 * frequency lock. A tenant without the key (Bajaj-shaped) must come out byte-identical.
 *
 * Run: npx jest src/visibility/campaigns/visibility-campaigns-switch.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { VisibilityAdminService } from '../visibility-admin.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { AdminCoreService } from '../../admin-core/admin-core.service';
import { SalesNotificationsService } from '../../notifications/sales-notifications.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_NEED_FREQUENCY_ONE_MESSAGE,
  CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE,
  CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE,
  currentIstMonth,
} from './campaigns.contract';

const owner: JwtPayload = { sub: 'u1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Owner' };
const staff = { ...owner, sub: 'u2', role: 'GIFSY_STAFF', name: 'Staff' } as unknown as JwtPayload;

// Bajaj-shaped config: frequency 2, approve-override on, photo-view levels on, no campaigns key.
const bajajConfig = {
  outletScope: ['RETAIL'],
  frequencyPerMonth: 2,
  allowedSalesLevels: ['XSR', 'SO'],
  geoFence: { enabled: true, radiusMeters: 200 },
  programs: [],
  subPrograms: [],
  salesPhotoViewLevels: ['SO'],
  allowApproveOverride: true,
};
const oneAMonth = {
  outletScope: ['SSS'],
  frequencyPerMonth: 1,
  allowedSalesLevels: ['SO'],
  geoFence: { enabled: true, radiusMeters: 50 },
};

describe('visibilityConfig.campaigns — PUT /visibility/config (VisibilityAdminService.setConfig)', () => {
  const mockPrisma = {
    // findUnique / findFirst: the S3 first-switch-on lookup; visibilityCapture.count: the S2 switch-off month check.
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
  const auditRows = () =>
    mockPrisma.auditLog.create.mock.calls.map((c: [{ data: { metadata: Record<string, unknown> } }]) => c[0].data);
  const switchRows = () => auditRows().filter((r) => r.metadata.key === 'visibilityConfig.campaigns');
  const storedIs = (cfg: Record<string, unknown>) => mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: cfg });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps1' });
    mockPrisma.programSetting.findUnique.mockResolvedValue({ id: 'ps1' });
    mockPrisma.auditLog.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCapture.count.mockResolvedValue(0);
    mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([
      { code: 'XSR', name: 'ISR', level: 1 },
      { code: 'SO', name: 'SO', level: 2 },
    ]);
    storedIs(oneAMonth);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityAdminService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
      ],
    }).compile();
    service = module.get(VisibilityAdminService);
  });

  it('Bajaj-shaped config with no campaigns key: stored JSON has NO campaigns key and no extra audit row', async () => {
    storedIs(bajajConfig);
    const { programs: _p, subPrograms: _s, ...dto } = bajajConfig;
    await service.setConfig(owner, dto as never);
    expect(stored()).toEqual({
      outletScope: ['RETAIL'],
      frequencyPerMonth: 2,
      allowedSalesLevels: ['XSR', 'SO'],
      geoFence: { enabled: true, radiusMeters: 200 },
      salesPhotoViewLevels: ['SO'],
      allowApproveOverride: true,
    });
    expect(stored()).not.toHaveProperty('campaigns');
    expect(switchRows()).toHaveLength(0);
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1); // only the generic config row
  });

  it('true is stored (frequency 1); false / absent-with-nothing-stored stores NO key', async () => {
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(stored().campaigns).toBe(true);
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaigns');
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, oneAMonth as never);
    expect(stored()).not.toHaveProperty('campaigns');
  });

  it('carry-over: an ABSENT key keeps a stored true (a stale editor never flips it); explicit false turns it OFF', async () => {
    storedIs({ ...oneAMonth, campaigns: true });
    await service.setConfig(owner, oneAMonth as never);
    expect(stored().campaigns).toBe(true);
    expect(switchRows()).toHaveLength(0);
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).not.toHaveProperty('campaigns');
  });

  it('owner-only: a GIFSY_STAFF changing it (either way) → 403 with the plain message, nothing written', async () => {
    await expect(service.setConfig(staff, { ...oneAMonth, campaigns: true } as never)).rejects.toThrow(
      new ForbiddenException(CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE),
    );
    storedIs({ ...oneAMonth, campaigns: true });
    await expect(service.setConfig(staff, { ...oneAMonth, campaigns: false } as never)).rejects.toThrow(
      CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE,
    );
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('owner-only: a GIFSY_STAFF may save the rest of the config with the switch UNCHANGED or ABSENT', async () => {
    storedIs({ ...oneAMonth, campaigns: true });
    await service.setConfig(staff, { ...oneAMonth, campaigns: true } as never);
    expect(stored().campaigns).toBe(true);
    mockPrisma.programSetting.upsert.mockClear();
    await service.setConfig(staff, oneAMonth as never);
    expect(stored().campaigns).toBe(true);
    expect(switchRows()).toHaveLength(0);
  });

  it('a change writes a DEDICATED audit row (before → after, who, role); turning off writes one too', async () => {
    await service.setConfig(owner, { ...oneAMonth, campaigns: true } as never);
    expect(switchRows()).toEqual([
      expect.objectContaining({
        action: 'UPDATE',
        entityType: 'PROGRAM_SETTINGS',
        entityId: 'ps1',
        actorId: 'u1',
        // + the campaign periods before / after this switch-on (owner 2027-01-01).
        metadata: {
          key: 'visibilityConfig.campaigns',
          before: false,
          after: true,
          actorRole: 'GIFSY_ADMIN',
          actorName: 'Owner',
          campaignPeriodsBefore: [],
          campaignPeriodsAfter: [{ fromMonth: currentIstMonth(), toMonth: null }],
        },
      }),
    ]);
    mockPrisma.auditLog.create.mockClear();
    storedIs({ ...oneAMonth, campaigns: true });
    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(switchRows()).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ before: true, after: false }) }),
    ]);
  });

  it('turning ON is refused unless Capture frequency is 1 (400, plain message, nothing written)', async () => {
    storedIs(bajajConfig);
    await expect(
      service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 2, campaigns: true } as never),
    ).rejects.toThrow(new BadRequestException(CAMPAIGNS_NEED_FREQUENCY_ONE_MESSAGE));
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('while ON the frequency is locked at 1 (absent or unchanged switch) — 400, nothing written', async () => {
    storedIs({ ...oneAMonth, campaigns: true });
    await expect(service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 2 } as never)).rejects.toThrow(
      CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE,
    );
    await expect(
      service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 3, campaigns: true } as never),
    ).rejects.toThrow(CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE);
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('owner 2027-01-02: turning OFF and changing the frequency in the same save is refused — it stays at once a month; turning OFF alone works', async () => {
    storedIs({ ...oneAMonth, campaigns: true });
    await expect(
      service.setConfig(owner, { ...oneAMonth, frequencyPerMonth: 2, campaigns: false } as never),
    ).rejects.toThrow(new BadRequestException(CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE));
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();

    await service.setConfig(owner, { ...oneAMonth, campaigns: false } as never);
    expect(stored()).toEqual(expect.objectContaining({ frequencyPerMonth: 1 }));
    expect(stored()).not.toHaveProperty('campaigns');
  });

  it('the owner-only check runs before the frequency check (a staff turn-on at freq 2 → 403, not 400)', async () => {
    await expect(
      service.setConfig(staff, { ...oneAMonth, frequencyPerMonth: 2, campaigns: true } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('visibilityConfig.campaigns — generic Gifsy Settings writer (AdminCoreService.upsertSetting)', () => {
  const mockTx = { auditLog: { create: jest.fn() }, programSetting: { upsert: jest.fn() } };
  const mockPrisma = {
    programSetting: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), upsert: jest.fn() },
    auditLog: { create: jest.fn() },
    salesHierarchyLevel: { findMany: jest.fn() },
    client: { update: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
  };
  const mockTenantSettings = {
    invalidate: jest.fn(),
    getVisibilityEnabledUncached: jest.fn().mockResolvedValue(true),
    getEffectiveSettings: jest.fn(),
  };
  const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '' };
  let service: AdminCoreService;
  const written = () => mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue;
  const storedRow = (v: Record<string, unknown>) => mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: v });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps1' });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCoreService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: { resolveClient: jest.fn(), invalidateCache: jest.fn() } },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        { provide: SalesNotificationsService, useValue: {} },
      ],
    }).compile();
    service = module.get(AdminCoreService);
  });

  it('nothing stored, nothing sent (Bajaj / Deoleo today): the value is written as the SAME object, untouched', async () => {
    const value = { ...oneAMonth, frequencyPerMonth: 2 };
    storedRow(value);
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value });
    expect(written()).toBe(value);
  });

  it('refuses any CHANGE to the switch (either direction) — 403, nothing written', async () => {
    for (const [storedVal, sent] of [[undefined, true], [true, false]] as const) {
      mockPrisma.programSetting.upsert.mockClear();
      storedRow(storedVal === undefined ? oneAMonth : { ...oneAMonth, campaigns: storedVal });
      await expect(
        service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaigns: sent } }),
      ).rejects.toThrow(new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE));
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    }
  });

  it('an ABSENT key carries a stored true; an UNCHANGED true passes', async () => {
    storedRow({ ...oneAMonth, campaigns: true });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: oneAMonth });
    expect(written()).toEqual({ ...oneAMonth, campaigns: true });
    mockPrisma.programSetting.upsert.mockClear();
    storedRow({ ...oneAMonth, campaigns: true });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaigns: true } });
    expect(written().campaigns).toBe(true);
  });

  it('campaignsFromMonth (owner 2027-01-01): an ABSENT key carries the stored month (also while OFF); a change → 403', async () => {
    storedRow({ ...oneAMonth, campaignsFromMonth: '2027-01' });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: oneAMonth });
    expect(written()).toEqual({ ...oneAMonth, campaignsFromMonth: '2027-01' });
    mockPrisma.programSetting.upsert.mockClear();
    storedRow({ ...oneAMonth, campaignsFromMonth: '2027-01' });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaignsFromMonth: '2027-01' } });
    expect(written().campaignsFromMonth).toBe('2027-01');
    for (const stored of [{ ...oneAMonth, campaignsFromMonth: '2027-01' }, oneAMonth]) {
      mockPrisma.programSetting.upsert.mockClear();
      storedRow(stored);
      await expect(
        service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaignsFromMonth: '2026-06' } }),
      ).rejects.toThrow(new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE));
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    }
  });

  it('campaignPeriods (owner 2027-01-01): an ABSENT key carries the stored periods (also while OFF); any change → 403', async () => {
    const periods = [{ fromMonth: '2027-01', toMonth: '2027-02' }];
    storedRow({ ...oneAMonth, campaignPeriods: periods });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: oneAMonth });
    expect(written()).toEqual({ ...oneAMonth, campaignPeriods: periods });
    mockPrisma.programSetting.upsert.mockClear();
    storedRow({ ...oneAMonth, campaignPeriods: periods });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaignPeriods: periods } });
    expect(written().campaignPeriods).toEqual(periods);
    for (const stored of [{ ...oneAMonth, campaignPeriods: periods }, oneAMonth]) {
      mockPrisma.programSetting.upsert.mockClear();
      storedRow(stored);
      await expect(
        service.upsertSetting(gifsy, {
          key: 'visibilityConfig',
          value: { ...oneAMonth, campaignPeriods: [{ fromMonth: '2026-01', toMonth: null }] },
        }),
      ).rejects.toThrow(new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE));
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    }
  });

  it('campaignHistory (owner 2027-01-02): an ABSENT key carries a stored true (also while OFF); any change → 403', async () => {
    storedRow({ ...oneAMonth, campaignHistory: true });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: oneAMonth });
    expect(written()).toEqual({ ...oneAMonth, campaignHistory: true });
    mockPrisma.programSetting.upsert.mockClear();
    storedRow({ ...oneAMonth, campaignHistory: true });
    await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaignHistory: true } });
    expect(written().campaignHistory).toBe(true);
    for (const [stored, sent] of [
      [{ ...oneAMonth, campaignHistory: true }, false],
      [oneAMonth, true],
    ] as const) {
      mockPrisma.programSetting.upsert.mockClear();
      storedRow(stored);
      await expect(
        service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, campaignHistory: sent } }),
      ).rejects.toThrow(new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE));
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    }
  });

  it('while ON the frequency stays locked at 1 — 400, nothing written', async () => {
    storedRow({ ...oneAMonth, campaigns: true });
    await expect(
      service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...oneAMonth, frequencyPerMonth: 2 } }),
    ).rejects.toThrow(new BadRequestException(CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE));
    expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('visibilityConfig.campaigns — settings reader (TenantSettingsService)', () => {
  const makePrisma = (rows: { settingKey: string; settingValue: unknown }[]) =>
    ({
      programSetting: {
        findMany: jest.fn().mockResolvedValue(rows),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    }) as never;

  it('present (true) ONLY when stored strictly true', async () => {
    const on = await new TenantSettingsService(
      makePrisma([{ settingKey: 'visibilityConfig', settingValue: { ...oneAMonth, campaigns: true } }]),
    ).getEffectiveSettings('deoleo');
    expect(on.visibilityConfig.campaigns).toBe(true);
    for (const v of [false, 'true', 1, null, {}]) {
      const off = await new TenantSettingsService(
        makePrisma([{ settingKey: 'visibilityConfig', settingValue: { ...oneAMonth, campaigns: v } }]),
      ).getEffectiveSettings('x');
      expect(off.visibilityConfig).not.toHaveProperty('campaigns');
    }
  });

  it('Bajaj-shaped stored config (no key) reads back byte-identical: exactly the pre-campaigns keys', async () => {
    const cfg = (
      await new TenantSettingsService(
        makePrisma([{ settingKey: 'visibilityConfig', settingValue: bajajConfig }]),
      ).getEffectiveSettings('bajaj')
    ).visibilityConfig;
    expect(cfg).toEqual({
      outletScope: ['RETAIL'],
      frequencyPerMonth: 2,
      allowedSalesLevels: ['XSR', 'SO'],
      geoFence: { enabled: true, radiusMeters: 200 },
      programs: [],
      subPrograms: [],
      salesPhotoViewLevels: ['SO'],
      allowApproveOverride: true,
    });
    const dflt = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
    expect(dflt.visibilityConfig).not.toHaveProperty('campaigns');
  });
});

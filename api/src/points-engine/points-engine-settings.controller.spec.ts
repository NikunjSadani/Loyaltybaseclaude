// Unit tests for PointsEngineSettingsController — focus on the SET guard that lets an operator write the
// per-tenant Points Engine flags EITHER un-assumed (any tenant via dto.clientId) OR while assumed INTO the
// target tenant (dto.clientId === the assumed tenant), while still blocking a cross-tenant write from inside
// a different brand. Run: npx jest --no-coverage src/points-engine/points-engine-settings.controller.spec.ts

import { ConflictException, ForbiddenException } from '@nestjs/common';
import { POINTS_ENGINE_SETTINGS_BUSY, PointsEngineSettingsController } from './points-engine-settings.controller';
import { AdminCoreService } from '../admin-core/admin-core.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';

/** A prisma whose $transaction runs the callback on a tx with the switch lock (free / held) and the switch value. */
const lockPrisma = (opts: { lockFree?: boolean; switchOn?: boolean } = {}) => {
  const order: string[] = [];
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => { order.push(strings.join('?')); return [{ locked: opts.lockFree ?? true }]; }),
    programSetting: { findUnique: jest.fn(async () => { order.push('switch.read'); return { settingValue: opts.switchOn !== false }; }) },
  };
  return {
    order,
    tx,
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
    // The post-save fresh read of the switch (outside any transaction) — returned on the PUT response.
    programSetting: { findUnique: jest.fn(async () => ({ settingValue: opts.switchOn !== false })) },
  };
};

const mockAdminCore = { upsertSetting: jest.fn() };
const mockTenantSettings = {
  getEffectiveSettings: jest.fn(),
  getPointsEngineFirstLiveMonthUncached: jest.fn().mockResolvedValue(null),
  getPointsEngineAllowNegativeRatePointsUncached: jest.fn().mockResolvedValue(false),
};

/** An un-assumed GIFSY owner (platform-wide). */
const unassumedOwner: JwtPayload = { sub: 'u_owner', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '1', name: 'Owner' };
/** A GIFSY owner ASSUMED into Bajaj ("working in the brand"): clientId pinned, assumed flag set. */
const assumedIntoBajaj: JwtPayload = { sub: 'u_owner', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '1', name: 'Owner', assumed: true } as JwtPayload;

describe('PointsEngineSettingsController.set (per-tenant flag write guard)', () => {
  let controller: PointsEngineSettingsController;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAdminCore.upsertSetting.mockResolvedValue({});
    controller = new PointsEngineSettingsController(
      mockAdminCore as unknown as AdminCoreService,
      mockTenantSettings as unknown as TenantSettingsService,
      lockPrisma() as never,
    );
  });

  it('UN-ASSUMED owner may target any tenant via dto.clientId', async () => {
    const res = await controller.set(unassumedOwner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false });
    expect(res).toEqual({
      clientId: 'bajaj',
      enabled: true,
      directCreditEnabled: false,
      firstLiveMonth: null,
      allowNegativeRatePoints: false,
      creditUploadNegativeDeductions: true,
    });
    expect(mockAdminCore.upsertSetting).toHaveBeenCalledTimes(1);
    const [callUser, dto, opts] = mockAdminCore.upsertSetting.mock.calls[0];
    expect(callUser.clientId).toBe('bajaj'); // write targets the TARGET tenant
    expect(dto).toMatchObject({ key: 'pointsEngine', value: { enabled: true, directCreditEnabled: false } });
    expect(opts).toEqual({ allowPlatformOnlyKey: true });
  });

  it('ASSUMED owner may enable the brand they are working in (dto.clientId === assumed tenant)', async () => {
    const res = await controller.set(assumedIntoBajaj, { clientId: 'bajaj', enabled: true, directCreditEnabled: false });
    expect(res).toMatchObject({ clientId: 'bajaj', enabled: true });
    expect(mockAdminCore.upsertSetting).toHaveBeenCalledTimes(1);
    expect(mockAdminCore.upsertSetting.mock.calls[0][0].clientId).toBe('bajaj');
  });

  it('ASSUMED owner may NOT edit a DIFFERENT tenant from inside a brand (cross-tenant block)', async () => {
    await expect(
      controller.set(assumedIntoBajaj, { clientId: 'deoleo', enabled: true, directCreditEnabled: true }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
  });
});

describe('PointsEngineSettingsController — first live month (imported-months guard)', () => {
  it('omitted → the stored month is KEPT (toggling the flags never wipes it); null → cleared; a value is stored', async () => {
    const adminCore = { upsertSetting: jest.fn() };
    const ts = {
      getEffectiveSettings: jest.fn(),
      getPointsEngineFirstLiveMonthUncached: jest.fn(async () => '2026-11'),
      getPointsEngineAllowNegativeRatePointsUncached: jest.fn(async () => false),
    };
    const c = new PointsEngineSettingsController(adminCore as never, ts as never, lockPrisma() as never);
    const owner = { sub: 'g', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'G' } as never;
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: true });
    expect(adminCore.upsertSetting.mock.calls[0][1].value).toEqual({ enabled: true, directCreditEnabled: true, firstLiveMonth: '2026-11' });
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: true, firstLiveMonth: null });
    expect(adminCore.upsertSetting.mock.calls[1][1].value).toEqual({ enabled: true, directCreditEnabled: true });
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: true, firstLiveMonth: '2026-12' });
    expect(adminCore.upsertSetting.mock.calls[2][1].value).toEqual({ enabled: true, directCreditEnabled: true, firstLiveMonth: '2026-12' });
  });
});
describe('PointsEngineSettingsController — allowNegativeRatePoints (returns → negative rate points, owner 2026-12-21)', () => {
  const owner = { sub: 'g', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'G' } as never;

  it('omitted → the stored value is KEPT; true → stored; false → removed (an OFF tenant keeps a byte-identical row)', async () => {
    const adminCore = { upsertSetting: jest.fn() };
    const ts = {
      getEffectiveSettings: jest.fn(),
      getPointsEngineFirstLiveMonthUncached: jest.fn(async () => null),
      getPointsEngineAllowNegativeRatePointsUncached: jest.fn(async () => true),
      getCreditUploadNegativeDeductionsUncached: jest.fn(async () => true),
    };
    const c = new PointsEngineSettingsController(adminCore as never, ts as never, lockPrisma() as never);
    const r1 = await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false });
    expect(adminCore.upsertSetting.mock.calls[0][1].value).toEqual({ enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true });
    expect(r1.allowNegativeRatePoints).toBe(true);
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: false });
    expect(adminCore.upsertSetting.mock.calls[1][1].value).toEqual({ enabled: true, directCreditEnabled: false });
    ts.getPointsEngineAllowNegativeRatePointsUncached.mockResolvedValue(false);
    await c.set(owner, { clientId: 'deoleo', enabled: true, directCreditEnabled: true });
    expect(adminCore.upsertSetting.mock.calls[2][1].value).toEqual({ enabled: true, directCreditEnabled: true });
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true });
    expect(adminCore.upsertSetting.mock.calls[3][1].value).toEqual({ enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true });
  });

  it('audit I3: turning it ON is refused while the client\'s credit-upload deductions are OFF; OFF / omitted is never refused', async () => {
    const adminCore = { upsertSetting: jest.fn() };
    const ts = {
      getEffectiveSettings: jest.fn(),
      getPointsEngineFirstLiveMonthUncached: jest.fn(async () => null),
      getPointsEngineAllowNegativeRatePointsUncached: jest.fn(async () => true),
      getCreditUploadNegativeDeductionsUncached: jest.fn(async () => false),
    };
    const c = new PointsEngineSettingsController(adminCore as never, ts as never, lockPrisma({ switchOn: false }) as never);
    await expect(c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true })).rejects.toThrow(
      "Turn on this client's credit-upload deductions first — negative points can only ever be applied by uploading the credit file.",
    );
    expect(adminCore.upsertSetting).not.toHaveBeenCalled();
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: false });
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false });
    expect(adminCore.upsertSetting).toHaveBeenCalledTimes(2);
  });

  it('round-7 race: turning it ON takes the switch\'s lock (try) and reads the switch INSIDE it; a held lock → 409, nothing written', async () => {
    const ts = {
      getEffectiveSettings: jest.fn(),
      getPointsEngineFirstLiveMonthUncached: jest.fn(async () => null),
      getPointsEngineAllowNegativeRatePointsUncached: jest.fn(async () => false),
    };
    const p = lockPrisma();
    const adminCore = { upsertSetting: jest.fn(async () => { p.order.push('write'); }) };
    const c = new PointsEngineSettingsController(adminCore as never, ts as never, p as never);
    await c.set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true });
    expect(p.order[0]).toMatch(/pg_try_advisory_xact_lock\(hashtextextended\(/);
    expect((p.tx.$queryRaw.mock.calls[0] as unknown[])[1]).toBe('CDEDUCT|bajaj');
    expect(p.order.slice(1)).toEqual(['switch.read', 'write']);
    const busy = lockPrisma({ lockFree: false });
    const adminCore2 = { upsertSetting: jest.fn() };
    const err = await new PointsEngineSettingsController(adminCore2 as never, ts as never, busy as never)
      .set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(POINTS_ENGINE_SETTINGS_BUSY);
    expect(adminCore2.upsertSetting).not.toHaveBeenCalled();
    // turning it OFF never takes the lock
    const p3 = lockPrisma();
    await new PointsEngineSettingsController(adminCore2 as never, ts as never, p3 as never).set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: false });
    expect(p3.$transaction).not.toHaveBeenCalled();
  });

  it('PUT returns the credit-upload deduction switch read fresh (the page replaces its state with it — false red warning after Save)', async () => {
    const ts = {
      getEffectiveSettings: jest.fn(),
      getPointsEngineFirstLiveMonthUncached: jest.fn(async () => null),
      getPointsEngineAllowNegativeRatePointsUncached: jest.fn(async () => true),
    };
    const on = lockPrisma({ switchOn: true });
    const r1 = await new PointsEngineSettingsController({ upsertSetting: jest.fn() } as never, ts as never, on as never)
      .set(owner, { clientId: 'bajaj', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true });
    expect(r1).toMatchObject({ allowNegativeRatePoints: true, creditUploadNegativeDeductions: true });
    expect(on.programSetting.findUnique).toHaveBeenCalledWith({
      where: { clientId_settingKey: { clientId: 'bajaj', settingKey: 'creditUploadNegativeDeductions' } },
      select: { settingValue: true },
    });
    // Switch OFF (or never set) → false; turning the engine flag OFF never needs it, but the response stays truthful.
    const off = lockPrisma({ switchOn: false });
    const r2 = await new PointsEngineSettingsController({ upsertSetting: jest.fn() } as never, ts as never, off as never)
      .set(owner, { clientId: 'deoleo', enabled: true, directCreditEnabled: false, allowNegativeRatePoints: false });
    expect(r2.creditUploadNegativeDeductions).toBe(false);
  });

  it('GET returns the effective flag (false by default)', async () => {
    const ts = {
      getEffectiveSettings: jest.fn(async () => ({ pointsEngine: { enabled: true, directCreditEnabled: false, firstLiveMonth: null, allowNegativeRatePoints: false } })),
    };
    const c = new PointsEngineSettingsController({} as never, ts as never, lockPrisma() as never);
    expect(await c.get({ sub: 'c', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: 'C' } as never, {})).toMatchObject({
      allowNegativeRatePoints: false,
      creditUploadNegativeDeductions: false,
    });
    ts.getEffectiveSettings.mockResolvedValue({ pointsEngine: { enabled: true, directCreditEnabled: false, firstLiveMonth: null, allowNegativeRatePoints: true } });
    expect(await c.get({ sub: 'c', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'C' } as never, {})).toMatchObject({ allowNegativeRatePoints: true });
  });
});

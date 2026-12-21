// Per-client credits-upload negative-points deductions switch (owner decision 2026-12-21) — Gifsy console
// GET/PUT /v1/gifsy/clients/:slug/credit-deductions: owner-only guard, strict boolean (DTO + service),
// per-client isolation (path :slug, never the JWT tenant), audit before → after + actor, cache bust.
// Run: npx jest src/gifsy/credit-deductions.spec.ts

import 'reflect-metadata';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CREDIT_DEDUCTIONS_AUDIT, GifsyService } from './gifsy.service';
import { GifsyController } from './gifsy.controller';
import { SetCreditDeductionsDto } from './dto/gifsy.dto';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const KEY = 'creditUploadNegativeDeductions';
const owner: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Owner' };
const assumedOwner: JwtPayload = { ...owner, clientId: 'deoleo' };
const staff: JwtPayload = { sub: 'staff1', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Staff' };
const clientAdmin: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'CA' };

/** In-memory program_settings keyed `${clientId}:${key}` so isolation between clients is observable. */
function makeService(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const audits: Array<Record<string, unknown>> = [];
  const findUnique = jest.fn(async ({ where }: { where: { clientId_settingKey: { clientId: string; settingKey: string } } }) => {
    const k = `${where.clientId_settingKey.clientId}:${where.clientId_settingKey.settingKey}`;
    return store.has(k) ? { settingValue: store.get(k) } : null;
  });
  const tx = {
    programSetting: {
      upsert: jest.fn(async (args: { where: { clientId_settingKey: { clientId: string; settingKey: string } }; update: { settingValue: unknown } }) => {
        store.set(`${args.where.clientId_settingKey.clientId}:${args.where.clientId_settingKey.settingKey}`, args.update.settingValue);
      }),
    },
    auditLog: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => { audits.push({ ...data, createdAt: new Date() }); }) },
  };
  const prisma = {
    client: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (['bajaj', 'deoleo'].includes(where.id) ? { id: where.id } : null)) },
    programSetting: { findUnique },
    auditLog: {
      findFirst: jest.fn(async ({ where }: { where: { entityType: string; entityId: string } }) => {
        const hit = [...audits].reverse().find((a) => a.entityType === where.entityType && a.entityId === where.entityId);
        return hit ? { createdAt: hit.createdAt, newValues: hit.newValues, actor: { name: 'Owner' } } : null;
      }),
    },
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };
  const tenantSettings = { invalidate: jest.fn() };
  const svc = new GifsyService(prisma as never, {} as never, {} as never, tenantSettings as never, {} as never, {} as never, { invalidate: jest.fn() } as never);
  return { svc, prisma, tx, store, audits, tenantSettings };
}

describe('GifsyService credits-upload deductions switch', () => {
  it('GET reads the PATH client (default OFF); a stored JSON true is ON; junk ("true" string) reads OFF like the money path', async () => {
    const { svc } = makeService({ [`bajaj:${KEY}`]: true, [`deoleo:${KEY}`]: 'true' });
    expect(await svc.getCreditDeductions(owner, 'bajaj')).toMatchObject({ slug: 'bajaj', enabled: true, lastChange: null });
    expect(await svc.getCreditDeductions(owner, 'deoleo')).toMatchObject({ slug: 'deoleo', enabled: false });
    const fresh = makeService();
    expect(await fresh.svc.getCreditDeductions(owner, 'bajaj')).toMatchObject({ enabled: false });
  });

  it('PUT ON: writes ONLY the path client row (not the JWT tenant), audits before → after with the actor, busts the cache', async () => {
    const { svc, tx, store, audits, tenantSettings } = makeService();
    // The caller is assumed into deoleo — the write must still land on :slug = bajaj.
    const res = await svc.setCreditDeductions(assumedOwner, 'bajaj', { enabled: true });
    expect(tx.programSetting.upsert).toHaveBeenCalledTimes(1);
    expect(tx.programSetting.upsert.mock.calls[0][0]).toMatchObject({
      where: { clientId_settingKey: { clientId: 'bajaj', settingKey: KEY } },
      create: { clientId: 'bajaj', settingKey: KEY, settingValue: true, updatedById: 'admin1' },
      update: { settingValue: true, updatedById: 'admin1' },
    });
    expect(store.get(`bajaj:${KEY}`)).toBe(true);
    expect(store.has(`deoleo:${KEY}`)).toBe(false);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'UPDATE', entityType: CREDIT_DEDUCTIONS_AUDIT, entityId: 'bajaj', actorId: 'admin1',
      oldValues: { enabled: false }, newValues: { enabled: true },
    });
    expect(tenantSettings.invalidate).toHaveBeenCalledWith('bajaj');
    expect(res).toMatchObject({ slug: 'bajaj', enabled: true, lastChange: { byName: 'Owner', enabled: true } });
    // Isolation: the other client still reads OFF.
    expect(await svc.getCreditDeductions(owner, 'deoleo')).toMatchObject({ enabled: false, lastChange: null });
  });

  it('PUT OFF from ON: stored false + audit true → false', async () => {
    const { svc, store, audits } = makeService({ [`bajaj:${KEY}`]: true });
    const res = await svc.setCreditDeductions(owner, 'bajaj', { enabled: false });
    expect(store.get(`bajaj:${KEY}`)).toBe(false);
    expect(audits[0]).toMatchObject({ oldValues: { enabled: true }, newValues: { enabled: false } });
    expect(res.enabled).toBe(false);
  });

  it('unchanged → no write, no audit row (ON→ON, OFF with no row)', async () => {
    const on = makeService({ [`bajaj:${KEY}`]: true });
    await on.svc.setCreditDeductions(owner, 'bajaj', { enabled: true });
    expect(on.tx.programSetting.upsert).not.toHaveBeenCalled();
    expect(on.audits).toHaveLength(0);
    const none = makeService();
    await none.svc.setCreditDeductions(owner, 'bajaj', { enabled: false });
    expect(none.tx.programSetting.upsert).not.toHaveBeenCalled();
    expect(none.audits).toHaveLength(0);
  });

  it('a junk stored value ("true" string) is rewritten as a clean boolean when switched OFF (audited OFF → OFF)', async () => {
    const { svc, store, audits } = makeService({ [`bajaj:${KEY}`]: 'true' });
    await svc.setCreditDeductions(owner, 'bajaj', { enabled: false });
    expect(store.get(`bajaj:${KEY}`)).toBe(false);
    expect(audits[0]).toMatchObject({ oldValues: { enabled: false }, newValues: { enabled: false } });
  });

  it.each(['true', 'false', 1, 0, null, undefined, 'yes', {}])('strict boolean: enabled %j → 400, nothing written', async (v) => {
    const { svc, tx } = makeService();
    await expect(svc.setCreditDeductions(owner, 'bajaj', { enabled: v })).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('GIFSY_ADMIN only — GIFSY_STAFF and CLIENT_ADMIN are refused for read AND write', async () => {
    const { svc, tx } = makeService();
    for (const u of [staff, clientAdmin]) {
      await expect(svc.getCreditDeductions(u, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.setCreditDeductions(u, 'bajaj', { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('unknown client → 404 (read and write), nothing written', async () => {
    const { svc, tx } = makeService();
    await expect(svc.getCreditDeductions(owner, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.setCreditDeductions(owner, 'nope', { enabled: true })).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('a DB read error surfaces (never shown as a misleading OFF)', async () => {
    const { svc, prisma } = makeService();
    prisma.programSetting.findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.getCreditDeductions(owner, 'bajaj')).rejects.toThrow('db down');
  });
});

describe('SetCreditDeductionsDto (global pipe runs enableImplicitConversion)', () => {
  const check = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(SetCreditDeductionsDto, body, { enableImplicitConversion: true });
    return { dto, errors: await validate(dto, { whitelist: true, forbidNonWhitelisted: true }) };
  };
  it('accepts a real JSON boolean', async () => {
    for (const v of [true, false]) {
      const { dto, errors } = await check({ enabled: v });
      expect(errors).toHaveLength(0);
      expect(dto.enabled).toBe(v);
    }
  });
  it.each(['false', 'true', 0, 1, null])('refuses %j (the string "false" must NOT become true)', async (v) => {
    const { errors } = await check({ enabled: v });
    expect(errors.length).toBeGreaterThan(0);
  });
  it('refuses a missing value and unknown fields', async () => {
    expect((await check({})).errors.length).toBeGreaterThan(0);
    expect((await check({ enabled: true, clientId: 'deoleo' })).errors.length).toBeGreaterThan(0);
  });
});

describe('routes', () => {
  it('@Roles(GIFSY_ADMIN) and NO @RequirePermission (a staff can never pass the guard on a permission)', () => {
    for (const m of ['getCreditDeductions', 'setCreditDeductions'] as const) {
      const handler = GifsyController.prototype[m];
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['GIFSY_ADMIN']);
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toBeUndefined();
    }
  });
});

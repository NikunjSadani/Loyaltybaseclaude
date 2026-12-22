// Per-client credits-upload negative-points deductions switch (owner decision 2026-12-21) — Gifsy console
// GET/PUT /v1/gifsy/clients/:slug/credit-deductions: owner writes / staff read-only (permission + grant), strict boolean
// (DTO + service), per-client isolation (path :slug, never the JWT tenant), audit before → after + actor read INSIDE the
// transaction under the exclusive advisory lock, cache bust, last change incl. legacy PROGRAM_SETTINGS rows.
// Run: npx jest src/gifsy/credit-deductions.spec.ts

import 'reflect-metadata';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CREDIT_DEDUCTIONS_AUDIT, CREDIT_DEDUCTIONS_POINTS_ENGINE_NEEDS_IT, CreditDeductionsService } from './credit-deductions.service';
import { CreditDeductionsController } from './credit-deductions.controller';
import { GifsyModule } from './gifsy.module';
import { SetCreditDeductionsDto } from './dto/gifsy.dto';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const KEY = 'creditUploadNegativeDeductions';
const owner: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Owner' };
const assumedOwner: JwtPayload = { ...owner, clientId: 'deoleo' };
const staff: JwtPayload = { sub: 'staff1', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: 'Staff', gifsyRoleId: 'r1' };
const clientAdmin: JwtPayload = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'CA' };

type Where = { clientId_settingKey: { clientId: string; settingKey: string } };
/** In-memory program_settings keyed `${clientId}:${key}` so isolation between clients is observable. */
function make(initial: Record<string, unknown> = {}, opts: { perms?: string[]; grant?: boolean; lockFree?: boolean; audits?: Array<Record<string, unknown>>; pending?: unknown[] } = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const audits: Array<Record<string, unknown>> = [...(opts.audits ?? [])];
  const k = (w: Where) => `${w.clientId_settingKey.clientId}:${w.clientId_settingKey.settingKey}`;
  const findUnique = jest.fn(async ({ where }: { where: Where }) =>
    store.has(k(where)) ? { id: `ps-${k(where)}`, settingValue: store.get(k(where)) } : null);
  const order: string[] = [];
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => { order.push(strings.join('?')); return [{ locked: opts.lockFree ?? true }]; }),
    programSetting: {
      findUnique: jest.fn(async (a: { where: Where }) => { order.push('tx.read'); return findUnique(a); }),
      upsert: jest.fn(async (a: { where: Where; update: { settingValue: unknown } }) => { order.push('tx.upsert'); store.set(k(a.where), a.update.settingValue); }),
    },
    auditLog: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => { order.push('tx.audit'); audits.push({ ...data, createdAt: new Date() }); }) },
  };
  const prisma = {
    client: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (['bajaj', 'deoleo'].includes(where.id) ? { id: where.id } : null)) },
    programSetting: { findUnique },
    creditBatch: { findMany: jest.fn(async () => opts.pending ?? []) },
    auditLog: {
      findFirst: jest.fn(async ({ where }: { where: { OR: Array<{ entityType: string; entityId: string }> } }) => {
        const hit = [...audits].reverse().find((a) => where.OR.some((o) => a.entityType === o.entityType && a.entityId === o.entityId));
        return hit ? { createdAt: hit.createdAt ?? new Date(), entityType: hit.entityType, newValues: hit.newValues ?? null, metadata: hit.metadata ?? null, actor: { name: hit.actorName ?? 'Owner' } } : null;
      }),
    },
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };
  const tenantSettings = { invalidate: jest.fn() };
  const roles = { getPermissions: jest.fn(async () => new Set(opts.perms ?? ['tenancy:read'])) };
  const grants = { hasGrantUncached: jest.fn(async () => opts.grant ?? true) };
  const svc = new CreditDeductionsService(prisma as never, tenantSettings as never, roles as never, grants as never);
  return { svc, prisma, tx, store, audits, tenantSettings, order, grants };
}

describe('CreditDeductionsService', () => {
  it('GET reads the PATH client (default OFF); stored JSON true = ON; junk ("true" string) reads OFF like the money path', async () => {
    const { svc } = make({ [`bajaj:${KEY}`]: true, [`deoleo:${KEY}`]: 'true' });
    expect(await svc.get(owner, 'bajaj')).toMatchObject({ slug: 'bajaj', enabled: true, canEdit: true, lastChange: null });
    expect(await svc.get(owner, 'deoleo')).toMatchObject({ slug: 'deoleo', enabled: false });
    expect(await make().svc.get(owner, 'bajaj')).toMatchObject({ enabled: false });
  });

  it('PUT ON: lock → read-before → write → audit, ALL inside the transaction; writes ONLY the path client; cache bust', async () => {
    const { svc, tx, store, audits, tenantSettings, order } = make();
    const res = await svc.set(assumedOwner, 'bajaj', { enabled: true }); // assumed into deoleo — must still write bajaj
    expect(order[0]).toMatch(/pg_try_advisory_xact_lock\(hashtextextended\(/);
    expect(order.slice(1)).toEqual(['tx.read', 'tx.upsert', 'tx.audit']);
    expect((tx.$queryRaw.mock.calls[0] as unknown[])[1]).toBe('CDEDUCT|bajaj');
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
    expect(res).toMatchObject({ slug: 'bajaj', enabled: true, canEdit: true, lastChange: { byName: 'Owner', enabled: true } });
    expect(await svc.get(owner, 'deoleo')).toMatchObject({ enabled: false, lastChange: null });
  });

  it('re-audit: a running credits confirm holds the lock → clear 409 at once (try-lock, never a wait into a 500), nothing written', async () => {
    const { svc, tx, audits, tenantSettings } = make({}, { lockFree: false });
    const err = await svc.set(owner, 'bajaj', { enabled: true }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe('Another change to this setting or a credits confirm is in progress — try again in a minute. Nothing was changed.');
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
    expect(tenantSettings.invalidate).not.toHaveBeenCalled();
  });

  it('concurrent saves: the second sees the first one\'s value inside its transaction → one audit row only', async () => {
    const { svc, audits } = make();
    await svc.set(owner, 'bajaj', { enabled: true });
    await svc.set(owner, 'bajaj', { enabled: true });
    expect(audits).toHaveLength(1);
  });

  it('PUT OFF from ON: stored false + audit true → false', async () => {
    const { svc, store, audits } = make({ [`bajaj:${KEY}`]: true });
    const res = await svc.set(owner, 'bajaj', { enabled: false });
    expect(store.get(`bajaj:${KEY}`)).toBe(false);
    expect(audits[0]).toMatchObject({ oldValues: { enabled: true }, newValues: { enabled: false } });
    expect(res.enabled).toBe(false);
  });

  it('OFF is refused (409, nothing written) while the client\'s points engine allows negative rate points; allowed once that is off', async () => {
    const blocked = make({ [`bajaj:${KEY}`]: true, 'bajaj:pointsEngine': { enabled: true, directCreditEnabled: false, allowNegativeRatePoints: true } });
    const err = await blocked.svc.set(owner, 'bajaj', { enabled: false }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(CREDIT_DEDUCTIONS_POINTS_ENGINE_NEEDS_IT);
    expect(blocked.tx.programSetting.upsert).not.toHaveBeenCalled();
    expect(blocked.audits).toHaveLength(0);
    expect(blocked.store.get(`bajaj:${KEY}`)).toBe(true);
    const free = make({ [`bajaj:${KEY}`]: true, 'bajaj:pointsEngine': { enabled: true, directCreditEnabled: false } });
    await expect(free.svc.set(owner, 'bajaj', { enabled: false })).resolves.toMatchObject({ enabled: false });
    // turning it ON is never blocked by the points-engine setting
    const on = make({ 'bajaj:pointsEngine': { allowNegativeRatePoints: true } });
    await expect(on.svc.set(owner, 'bajaj', { enabled: true })).resolves.toMatchObject({ enabled: true });
  });

  it('unchanged → no write, no audit, no cache bust (ON→ON, OFF with no row)', async () => {
    const on = make({ [`bajaj:${KEY}`]: true });
    await on.svc.set(owner, 'bajaj', { enabled: true });
    expect(on.tx.programSetting.upsert).not.toHaveBeenCalled();
    expect(on.audits).toHaveLength(0);
    expect(on.tenantSettings.invalidate).not.toHaveBeenCalled();
    const none = make();
    await none.svc.set(owner, 'bajaj', { enabled: false });
    expect(none.tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('a junk stored value ("true" string) is rewritten as a clean boolean when switched OFF', async () => {
    const { svc, store, audits } = make({ [`bajaj:${KEY}`]: 'true' });
    await svc.set(owner, 'bajaj', { enabled: false });
    expect(store.get(`bajaj:${KEY}`)).toBe(false);
    expect(audits[0]).toMatchObject({ oldValues: { enabled: false }, newValues: { enabled: false } });
  });

  it.each(['true', 'false', 1, 0, null, undefined, 'yes', {}])('strict boolean: enabled %j → 400, nothing written', async (v) => {
    const { svc, tx } = make();
    await expect(svc.set(owner, 'bajaj', { enabled: v })).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('GIFSY_STAFF: read-only with tenancy:read + a grant (canEdit false, no pending scan); write always refused', async () => {
    const { svc, tx, prisma } = make({ [`bajaj:${KEY}`]: true });
    expect(await svc.get(staff, 'bajaj')).toMatchObject({ enabled: true, canEdit: false, pendingNegativeBatches: null });
    expect(prisma.creditBatch.findMany).not.toHaveBeenCalled();
    await expect(svc.set(staff, 'bajaj', { enabled: false })).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('GIFSY_STAFF without the permission or without a grant → 403; CLIENT_ADMIN → 403 for read and write', async () => {
    await expect(make({}, { perms: [] }).svc.get(staff, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({}, { grant: false }).svc.get(staff, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
    const { svc } = make();
    await expect(svc.get(clientAdmin, 'bajaj')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.set(clientAdmin, 'bajaj', { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('unknown client → 404 (read and write), nothing written', async () => {
    const { svc, tx } = make();
    await expect(svc.get(owner, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.set(owner, 'nope', { enabled: true })).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.programSetting.upsert).not.toHaveBeenCalled();
  });

  it('a DB read error surfaces (never shown as a misleading OFF)', async () => {
    const { svc, prisma } = make();
    prisma.programSetting.findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.get(owner, 'bajaj')).rejects.toThrow('db down');
  });

  it('last change also comes from an older generic-settings PROGRAM_SETTINGS row for this setting', async () => {
    const { svc } = make({ [`bajaj:${KEY}`]: true }, {
      audits: [{ entityType: 'PROGRAM_SETTINGS', entityId: `ps-bajaj:${KEY}`, metadata: { key: KEY, value: true }, actorName: 'Old Op' }],
    });
    expect((await svc.get(owner, 'bajaj')).lastChange).toMatchObject({ byName: 'Old Op', enabled: true });
  });

  it('owner sees how many waiting batches carry a negative POINTS row', async () => {
    const neg = { rows: [{ status: 'OK', awardType: 'POINTS', amount: -5 }] };
    const pos = { rows: [{ status: 'OK', awardType: 'POINTS', amount: 5 }, { status: 'SKIP', awardType: 'POINTS', amount: -1 }] };
    const { svc, prisma } = make({}, { pending: [neg, pos, neg] });
    expect((await svc.get(owner, 'bajaj')).pendingNegativeBatches).toBe(2);
    expect((prisma.creditBatch.findMany.mock.calls[0] as unknown[])[0]).toMatchObject({ where: { clientId: 'bajaj', status: 'PENDING_CONFIRM', sourceKind: null } });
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
    expect((await check({ enabled: v })).errors.length).toBeGreaterThan(0);
  });
  it('refuses a missing value and unknown fields', async () => {
    expect((await check({})).errors.length).toBeGreaterThan(0);
    expect((await check({ enabled: true, clientId: 'deoleo' })).errors.length).toBeGreaterThan(0);
  });
});

describe('routes + wiring', () => {
  it('GET: @Roles(GIFSY_ADMIN) + tenancy:read (staff read path); PUT: @Roles(GIFSY_ADMIN) and NO @RequirePermission', () => {
    expect(Reflect.getMetadata(ROLES_KEY, CreditDeductionsController.prototype.get)).toEqual(['GIFSY_ADMIN']);
    expect(Reflect.getMetadata(PERMISSION_KEY, CreditDeductionsController.prototype.get)).toBe('tenancy:read');
    expect(Reflect.getMetadata(ROLES_KEY, CreditDeductionsController.prototype.set)).toEqual(['GIFSY_ADMIN']);
    expect(Reflect.getMetadata(PERMISSION_KEY, CreditDeductionsController.prototype.set)).toBeUndefined();
  });
  it('GifsyModule declares the controller + service', () => {
    expect(Reflect.getMetadata('controllers', GifsyModule)).toContain(CreditDeductionsController);
    expect(Reflect.getMetadata('providers', GifsyModule)).toContain(CreditDeductionsService);
  });
});

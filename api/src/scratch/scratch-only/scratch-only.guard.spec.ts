import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ExecutionContext, ForbiddenException, HttpException, Logger } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { AuthController } from '../../auth/auth.controller';
import { PushController } from '../../push/push.controller';
import { TenantSettingsController } from '../../tenant/tenant-settings.controller';
import { OffPortalPaymentsController } from '../../off-portal-payments/off-portal-payments.controller';
import { AdminHierarchyConfigController } from '../../admin-core/hierarchy-config.controller';
import { AdminUsersController } from '../../admin-core/users.controller';
import { AdminSettingsController } from '../../admin-core/settings.controller';
import { ExportsController } from '../../exports/exports.controller';
import { SalesController } from '../../sales/sales.controller';
import { ScratchLandingController } from '../landing.controller';
import { ScratchPublicController } from '../public/scratch-public.controller';
import { ScratchSetupController } from '../setup/scratch-setup.controller';
import { SCRATCH_ONLY_ALLOWED_KEY } from './scratch-only-allowed.decorator';
import { ScratchOnlyClientsService } from './scratch-only-clients.service';
import {
  SCRATCH_MODULE_CONTROLLERS,
  SCRATCH_ONLY_BLOCKED_CODE,
  SCRATCH_ONLY_BLOCKED_MESSAGE,
  SCRATCH_ONLY_WARN_EVERY_MS,
  SCRATCH_PORTAL_ONLY_ROLE_MESSAGE,
  ScratchOnlyGuard,
} from './scratch-only.guard';

type Ctor = abstract new (...args: never[]) => unknown;

// The pinned shared allow-list + its runtime/metadata checks live in scratch-only.allow-list.spec.ts.

const ROOT = path.resolve(__dirname, '..', '..'); // api/src

function walkTs(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

function ctx(opts: { controller: Ctor; handler: string; user?: unknown; type?: string; method?: string }) {
  const handler = (opts.controller as unknown as { prototype: Record<string, unknown> }).prototype[opts.handler] as () => void;
  if (typeof handler !== 'function') throw new Error(`${opts.controller.name}.${opts.handler} is not a handler`);
  const req = { user: opts.user, method: opts.method ?? 'GET', originalUrl: '/v1/x?y=1', route: { path: '/v1/x' } };
  return {
    getType: () => opts.type ?? 'http',
    getClass: () => opts.controller,
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

/** The set loader runs `SET LOCAL statement_timeout` + its id query inside one interactive transaction. */
const txPrisma = (findMany: (...a: never[]) => unknown) => ({
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0, client: { findMany } }),
});

function makeGuard(scratchOnlyIds: string[]) {
  let t = 5_000_000;
  const findMany = jest.fn(async () => scratchOnlyIds.map((id) => ({ id })));
  const clients = new ScratchOnlyClientsService(txPrisma(findMany) as never, () => t);
  const isScratchOnly = jest.spyOn(clients, 'isScratchOnly');
  const guard = new ScratchOnlyGuard(new Reflector(), clients, () => t);
  return { guard, findMany, isScratchOnly, clients, advance: (ms: number) => { t += ms; } };
}

const SCRATCH_ONLY = 'pladis';
const u = (role: string, clientId = SCRATCH_ONLY, extra: Record<string, unknown> = {}) => ({ sub: 'u1', role, clientId, ...extra });

async function refusal(p: Promise<boolean>): Promise<HttpException> {
  try {
    await p;
  } catch (e) {
    return e as HttpException;
  }
  throw new Error('expected a refusal');
}

describe('ScratchOnlyGuard — decision table', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  const BLOCKED = { controller: AdminUsersController as Ctor, handler: 'list' }; // loyalty-side User Accounts list
  const BLOCKED_2 = { controller: AdminSettingsController as Ctor, handler: 'getConfig' };
  const SCRATCH = { controller: ScratchSetupController as Ctor, handler: Object.getOwnPropertyNames(ScratchSetupController.prototype).find((n) => n !== 'constructor')! };
  const LANDING = { controller: ScratchLandingController as Ctor, handler: 'landing' };
  const SHARED = { controller: AdminHierarchyConfigController as Ctor, handler: 'get' };
  const AUTH_ME = { controller: AuthController as Ctor, handler: 'me' };
  const PUBLIC = { controller: ScratchPublicController as Ctor, handler: 'view' };

  const NON_GIFSY_ROLES = ['CLIENT_ADMIN', 'MIS_USER', 'SALES_HO', 'SALES_ISR', 'RETAILER', 'WHOLESALER', 'VENDOR'];

  it.each(NON_GIFSY_ROLES)('scratch-only × %s × non-scratch route → 403 SCRATCH_ONLY_BLOCKED', async (role) => {
    const { guard } = makeGuard([SCRATCH_ONLY]);
    for (const r of [BLOCKED, BLOCKED_2]) {
      const e = await refusal(guard.canActivate(ctx({ ...r, user: u(role) })));
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse()).toEqual({ message: SCRATCH_ONLY_BLOCKED_MESSAGE, details: { code: SCRATCH_ONLY_BLOCKED_CODE } });
    }
  });

  it.each(NON_GIFSY_ROLES)('scratch-only × %s × scratch-module / landing / allowed shared / auth route → allowed', async (role) => {
    const { guard, isScratchOnly } = makeGuard([SCRATCH_ONLY]);
    for (const r of [SCRATCH, LANDING, SHARED, AUTH_ME]) {
      await expect(guard.canActivate(ctx({ ...r, user: u(role) }))).resolves.toBe(true);
    }
    expect(isScratchOnly).not.toHaveBeenCalled(); // allowed routes never consult the set
  });

  it.each([
    ['GIFSY_ADMIN un-assumed', u('GIFSY_ADMIN', 'gifsy')],
    ['GIFSY_ADMIN assumed into the scratch-only brand', u('GIFSY_ADMIN', SCRATCH_ONLY, { assumed: true })],
    ['GIFSY_STAFF assumed into the scratch-only brand', u('GIFSY_STAFF', SCRATCH_ONLY, { assumed: true })],
  ])('%s → never blocked (no set lookup)', async (_l, user) => {
    const { guard, isScratchOnly } = makeGuard([SCRATCH_ONLY]);
    await expect(guard.canActivate(ctx({ ...BLOCKED, user }))).resolves.toBe(true);
    expect(isScratchOnly).not.toHaveBeenCalled();
  });

  // ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10): the ZONAL_ADMIN login is scratch-portal-only on EVERY brand.
  it.each([
    ['a scratch-only brand', SCRATCH_ONLY, [SCRATCH_ONLY]],
    ['a MIXED brand (not scratch-only)', 'mixedco', [SCRATCH_ONLY]],
    ['a brand with no scratch flags at all', 'deoleo', [] as string[]],
  ])('ZONAL_ADMIN on %s × non-scratch route → 403 with the portal-only message', async (_l, clientId, set) => {
    const { guard } = makeGuard(set as string[]);
    for (const r of [BLOCKED, BLOCKED_2, { controller: SalesController as Ctor, handler: 'getTeam' }]) {
      const e = await refusal(guard.canActivate(ctx({ ...r, user: u('ZONAL_ADMIN', clientId as string) })));
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toEqual({ message: SCRATCH_PORTAL_ONLY_ROLE_MESSAGE, details: { code: SCRATCH_ONLY_BLOCKED_CODE } });
    }
  });

  it('ZONAL_ADMIN on a mixed brand × scratch-module / landing / shared allow-list / auth route → passes this guard', async () => {
    const { guard } = makeGuard([]);
    for (const r of [SCRATCH, LANDING, SHARED, AUTH_ME]) {
      await expect(guard.canActivate(ctx({ ...r, user: u('ZONAL_ADMIN', 'mixedco') }))).resolves.toBe(true);
    }
  });

  it('@Public route → untouched, with or without a user (outlet pages /public/scratch/**, webhooks, health)', async () => {
    const { guard, isScratchOnly } = makeGuard([SCRATCH_ONLY]);
    await expect(guard.canActivate(ctx({ ...PUBLIC, user: undefined }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx({ ...PUBLIC, user: u('CLIENT_ADMIN') }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx({ controller: AuthController, handler: 'sendOtp', user: undefined }))).resolves.toBe(true);
    expect(isScratchOnly).not.toHaveBeenCalled();
  });

  it('scratch-only SALES_ISR → GET /v1/sales/me (own record, sales layout) allowed; other /sales routes stay blocked', async () => {
    const { guard } = makeGuard([SCRATCH_ONLY]);
    await expect(guard.canActivate(ctx({ controller: SalesController, handler: 'getMe', user: u('SALES_ISR') }))).resolves.toBe(true);
    for (const h of ['getTeam', 'getMyOutlets']) {
      const e = await refusal(guard.canActivate(ctx({ controller: SalesController, handler: h, user: u('SALES_ISR') })));
      expect(e.getStatus()).toBe(403);
    }
  });

  it('unauthenticated (no req.user / no clientId) → passes (JwtAuthGuard / TenantGuard own that refusal)', async () => {
    const { guard } = makeGuard([SCRATCH_ONLY]);
    await expect(guard.canActivate(ctx({ ...BLOCKED, user: undefined }))).resolves.toBe(true);
    await expect(guard.canActivate(ctx({ ...BLOCKED, user: { role: 'CLIENT_ADMIN', clientId: '' } }))).resolves.toBe(true);
  });

  it('non-HTTP execution context → passes', async () => {
    const { guard } = makeGuard([SCRATCH_ONLY]);
    await expect(guard.canActivate(ctx({ ...BLOCKED, user: u('CLIENT_ADMIN'), type: 'rpc' }))).resolves.toBe(true);
  });

  it.each(['deoleo', 'bajaj'])(
    'NON-scratch-only brand %s: CLIENT_ADMIN / SALES / MIS / partner pass on every route, ONE DB query in total (fresh set ⇒ no hot-path query)',
    async (brand) => {
      const { guard, findMany } = makeGuard([SCRATCH_ONLY]);
      for (const role of ['CLIENT_ADMIN', 'SALES_ISR', 'SALES_ASM', 'MIS_USER', 'RETAILER', 'WHOLESALER']) {
        for (const r of [BLOCKED, BLOCKED_2, SCRATCH, SHARED, AUTH_ME]) {
          await expect(guard.canActivate(ctx({ ...r, user: u(role, brand) }))).resolves.toBe(true);
        }
      }
      expect(findMany).toHaveBeenCalledTimes(1); // the first load only
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  it('never-loaded set + DB down → fail-open (request passes) and an ERROR is logged', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const findMany = jest.fn(async () => { throw new Error('db down'); });
      const clients = new ScratchOnlyClientsService(txPrisma(findMany) as never, () => 1);
      const guard = new ScratchOnlyGuard(new Reflector(), clients, () => 1);
      await expect(guard.canActivate(ctx({ ...BLOCKED, user: u('CLIENT_ADMIN') }))).resolves.toBe(true);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a refusal is logged at WARN with route + role + clientId, at most once a minute per brand+route', async () => {
    const { guard, advance } = makeGuard([SCRATCH_ONLY, 'other']);
    const hit = (r: typeof BLOCKED, clientId = SCRATCH_ONLY) => refusal(guard.canActivate(ctx({ ...r, user: u('SALES_ISR', clientId), method: 'GET' })));
    await hit(BLOCKED);
    await hit(BLOCKED);
    await hit(BLOCKED);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const msg = String(warnSpy.mock.calls[0][0]);
    expect(msg).toContain('clientId=pladis');
    expect(msg).toContain('role=SALES_ISR');
    expect(msg).toContain('GET /v1/x');
    expect(msg).toContain('AdminUsersController.list');
    expect(msg).toContain(SCRATCH_ONLY_BLOCKED_CODE);
    await hit(BLOCKED_2); // another route → its own WARN
    await hit(BLOCKED, 'other'); // another brand → its own WARN
    expect(warnSpy).toHaveBeenCalledTimes(3);
    advance(SCRATCH_ONLY_WARN_EVERY_MS);
    await hit(BLOCKED);
    expect(warnSpy).toHaveBeenCalledTimes(4);
  });

  it('the refusal reaches the client as { success:false, error, details:{ code } } via the global filter', async () => {
    const { guard } = makeGuard([SCRATCH_ONLY]);
    const e = await refusal(guard.canActivate(ctx({ ...BLOCKED, user: u('CLIENT_ADMIN') })));
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    new AllExceptionsFilter().catch(e, { switchToHttp: () => ({ getResponse: () => ({ status }) }) } as never);
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ success: false, error: SCRATCH_ONLY_BLOCKED_MESSAGE, details: { code: 'SCRATCH_ONLY_BLOCKED' } });
  });
});

describe('ScratchOnlyGuard — blocked spot checks', () => {
  const reflector = new Reflector();
  const allowed = (c: Ctor, h: string) =>
    reflector.getAllAndOverride<boolean>(SCRATCH_ONLY_ALLOWED_KEY, [
      (c as unknown as { prototype: Record<string, () => void> }).prototype[h],
      c,
    ]) === true;

  it('known loyalty / non-portal routes stay BLOCKED (spot checks)', () => {
    expect(allowed(AdminUsersController, 'list')).toBe(false);
    expect(allowed(AdminUsersController, 'update')).toBe(false); // EditUserModal's non-employee branch is unreachable from Hierarchy
    expect(allowed(ExportsController, 'create')).toBe(false); // the platform never POSTs admin/exports
    expect(allowed(TenantSettingsController, 'outletTypes')).toBe(false);
    expect(allowed(PushController, 'getAdoption')).toBe(false);
    expect(allowed(OffPortalPaymentsController, 'list')).toBe(false);
    expect(allowed(AdminSettingsController, 'getConfig')).toBe(false);
    expect(allowed(AuthController, 'assumeTenant')).toBe(false); // M1: no whole-controller allowance
    expect(allowed(AuthController, 'exitTenant')).toBe(false);
    expect(allowed(SalesController, 'getTeam')).toBe(false);
  });
});

describe('ScratchOnlyGuard — every scratch-module controller is allowed', () => {
  const scratchDir = path.join(ROOT, 'scratch');
  const controllerFiles = walkTs(scratchDir).filter((f) => f.endsWith('.controller.ts'));

  it('collects the scratch module controllers from @Module metadata (incl. landing + public)', () => {
    expect(SCRATCH_MODULE_CONTROLLERS.has(ScratchLandingController)).toBe(true);
    expect(SCRATCH_MODULE_CONTROLLERS.has(ScratchPublicController)).toBe(true);
    expect(SCRATCH_MODULE_CONTROLLERS.size).toBeGreaterThanOrEqual(20);
  });

  it('every collected controller is a scratch route (scratch/… or public/scratch/…) — nothing shared leaks in', () => {
    for (const c of SCRATCH_MODULE_CONTROLLERS) {
      const p = String(Reflect.getMetadata(PATH_METADATA, c as object));
      expect(`${(c as { name: string }).name} → ${p}`).toMatch(/ → (scratch|public\/scratch)(\/|$)/);
    }
  });

  it.each(controllerFiles.map((f) => [path.relative(ROOT, f)]))('every @Controller exported by %s is allowed', (rel) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path.join(ROOT, rel)) as Record<string, unknown>;
    const controllers = Object.values(mod).filter((v) => typeof v === 'function' && Reflect.getMetadata(PATH_METADATA, v as object) !== undefined);
    expect(controllers.length).toBeGreaterThan(0);
    for (const c of controllers) expect(SCRATCH_MODULE_CONTROLLERS.has(c)).toBe(true);
  });

  it('a scratch-only CLIENT_ADMIN passes every handler of every scratch controller', async () => {
    const { guard, isScratchOnly } = makeGuard([SCRATCH_ONLY]);
    let n = 0;
    for (const c of SCRATCH_MODULE_CONTROLLERS) {
      const proto = (c as { prototype: object }).prototype;
      for (const h of Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor')) {
        await expect(guard.canActivate(ctx({ controller: c as Ctor, handler: h, user: u('CLIENT_ADMIN') }))).resolves.toBe(true);
        n++;
      }
    }
    expect(n).toBeGreaterThan(40);
    expect(isScratchOnly).not.toHaveBeenCalled();
  });
});

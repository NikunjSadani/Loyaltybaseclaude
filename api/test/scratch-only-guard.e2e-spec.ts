/**
 * ScratchOnlyGuard × Nest's real guard chain × REAL Postgres (⚠️ PLATFORM-WIDE scratch-only API block, 2026-12-09).
 *
 * A real Nest HTTP app with the production global chain after authentication — RolesGuard → TenantGuard →
 * ScratchOnlyGuard — plus the real response filter/interceptor, and the real ScratchOnlyClientsService loading the
 * scratch-only set from a disposable database with the real JSON-path query. Authentication is stubbed by a first
 * global guard that sets `req.user` from a test header (JwtAuthGuard needs real sessions; it is not what's under test).
 *
 * Proves: a scratch-only CLIENT_ADMIN reaches an allowed scratch route (GET /v1/scratch/landing) and an allowed shared
 * route (GET /v1/admin/hierarchy-config) but gets 403 SCRATCH_ONLY_BLOCKED on a blocked one (GET /v1/admin/users);
 * a non-scratch-only brand and a features.scratchOnly="true" STRING brand pass untouched; Gifsy passes; a features
 * switch + invalidate() takes effect on the very next request.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json scratch-only-guard --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped.
 */
import { randomBytes } from 'node:crypto';
import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { TenantGuard } from '../src/common/guards/tenant.guard';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { TenantService } from '../src/tenant/tenant.service';
import { AdminCoreService } from '../src/admin-core/admin-core.service';
import { AdminHierarchyConfigController } from '../src/admin-core/hierarchy-config.controller';
import { AdminUsersController } from '../src/admin-core/users.controller';
import { ScratchLandingController } from '../src/scratch/landing.controller';
import { ScratchOnlyClientsService } from '../src/scratch/scratch-only/scratch-only-clients.service';
import { ScratchOnlyGuard } from '../src/scratch/scratch-only/scratch-only.guard';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Test-only stand-in for JwtAuthGuard: `x-test-user` JSON → req.user (absent → unauthenticated). */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; user?: unknown }>();
    const raw = req.headers['x-test-user'];
    if (raw) req.user = JSON.parse(raw);
    return true;
  }
}

d(`ScratchOnlyGuard through the Nest guard chain × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let app: INestApplication;
  let clients: ScratchOnlyClientsService;
  const SCRATCH_ONLY = `so${rid()}`;
  const LOYALTY = `ly${rid()}`;
  const STRING_TRUE = `st${rid()}`;
  const adminCore = {
    getHierarchyConfig: jest.fn(async () => ({ employees: [] })),
    listUsers: jest.fn(async () => ({ users: [] })),
  };
  const findMany = jest.fn();
  const executeRaw = jest.fn();

  const as = (role: string, clientId: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ sub: `u-${rid()}`, role, clientId, phone: '9000000000', name: 'T', ...extra });

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 4 });
    prisma = db.prisma({ poolSize: 4 });
    const mk = (id: string, features: Prisma.InputJsonObject) =>
      prisma.client.create({
        data: {
          id, internalName: id, status: 'ACTIVE', onboardedAt: new Date(),
          branding: {}, features, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
        },
      });
    await mk(SCRATCH_ONLY, { scratchCards: true, scratchOnly: true });
    await mk(LOYALTY, { walletModule: true });
    await mk(STRING_TRUE, { scratchCards: true, scratchOnly: 'true' }); // NOT a strict boolean → not scratch-only

    // Count the set loader's DB reads. The loader runs `SET LOCAL statement_timeout` + its id query inside a REAL
    // interactive transaction (re-audit M-a); spy on the transaction client's findMany / $executeRaw.
    const realTransaction = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
    const prismaProxy = new Proxy(prisma, {
      get(target, prop, recv) {
        if (prop !== '$transaction') return Reflect.get(target, prop, recv);
        return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
          realTransaction(async (tx) => {
            const t = tx as Prisma.TransactionClient;
            const wrapped = new Proxy(t, {
              get(tt, p, r) {
                if (p === '$executeRaw') return (...a: unknown[]) => { executeRaw(...a); return (tt.$executeRaw as (...x: unknown[]) => unknown)(...a); };
                if (p === 'client') {
                  return new Proxy(tt.client, {
                    get: (c, q) => (q === 'findMany' ? (args: unknown) => { findMany(args); return tt.client.findMany(args as never); } : Reflect.get(c, q)),
                  });
                }
                return Reflect.get(tt, p, r);
              },
            });
            return fn(wrapped);
          }, opts);
      },
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [ScratchLandingController, AdminHierarchyConfigController, AdminUsersController],
      providers: [
        { provide: PrismaService, useValue: prismaProxy },
        ScratchOnlyClientsService,
        {
          provide: TenantService,
          useValue: { resolveClient: async (id: string) => prisma.client.findUniqueOrThrow({ where: { id }, select: { features: true } }) },
        },
        { provide: AdminCoreService, useValue: adminCore },
        { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: APP_GUARD, useClass: TestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: TenantGuard },
        { provide: APP_GUARD, useClass: ScratchOnlyGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    await app.init();
    clients = app.get(ScratchOnlyClientsService);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await db?.dispose();
  });

  it('scratch-only CLIENT_ADMIN: allowed scratch route (landing) → 200', async () => {
    const res = await request(app.getHttpServer()).get('/v1/scratch/landing').set('x-test-user', as('CLIENT_ADMIN', SCRATCH_ONLY));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { scratchCards: true, scratchOnly: true, spinWheel: false, spinOnly: false } });
  });

  it('scratch-only CLIENT_ADMIN: allowed shared route (Employee Hierarchy) → 200', async () => {
    const res = await request(app.getHttpServer()).get('/v1/admin/hierarchy-config').set('x-test-user', as('CLIENT_ADMIN', SCRATCH_ONLY));
    expect(res.status).toBe(200);
    expect(adminCore.getHierarchyConfig).toHaveBeenCalled();
  });

  it('scratch-only CLIENT_ADMIN: blocked route (User Accounts list) → 403 SCRATCH_ONLY_BLOCKED, handler never runs', async () => {
    adminCore.listUsers.mockClear();
    const res = await request(app.getHttpServer()).get('/v1/admin/users').set('x-test-user', as('CLIENT_ADMIN', SCRATCH_ONLY));
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      error: "This brand uses scratch cards only — this part of the platform isn't available.",
      details: { code: 'SCRATCH_ONLY_BLOCKED' },
    });
    expect(adminCore.listUsers).not.toHaveBeenCalled();
  });

  it('non-scratch-only brand CLIENT_ADMIN and a scratchOnly:"true" (string) brand pass untouched; Gifsy assumed passes', async () => {
    for (const user of [as('CLIENT_ADMIN', LOYALTY), as('CLIENT_ADMIN', STRING_TRUE), as('GIFSY_ADMIN', SCRATCH_ONLY, { assumed: true })]) {
      const res = await request(app.getHttpServer()).get('/v1/admin/users').set('x-test-user', user);
      expect(res.status).toBe(200);
    }
  });

  it('the set was loaded ONCE for all the requests above (fresh set ⇒ no hot-path DB read), bounded by SET LOCAL statement_timeout', () => {
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(1); // the real SET LOCAL ran on the real database, in the same tx
    expect((executeRaw.mock.calls[0][0] as { sql: string }).sql).toBe("SET LOCAL statement_timeout = '2s'");
    expect(clients.snapshot().ids).toEqual([SCRATCH_ONLY]);
  });

  it('switching a brand scratch-only + invalidate() (the Gifsy features save) blocks it on the very next request', async () => {
    await prisma.client.update({ where: { id: LOYALTY }, data: { features: { walletModule: true, scratchCards: true, scratchOnly: true } } });
    clients.invalidate(LOYALTY, true);
    const res = await request(app.getHttpServer()).get('/v1/admin/users').set('x-test-user', as('CLIENT_ADMIN', LOYALTY));
    expect(res.status).toBe(403);
    // (403 above came from the immediate per-brand answer — the reload runs in the background.)
    // The background reload (real query, in its own bounded transaction) lands and agrees with the saved value.
    await waitFor(() => clients.snapshot().ids?.includes(LOYALTY) === true && Object.keys(clients.snapshot().overrides).length === 0);
    expect(findMany).toHaveBeenCalledTimes(2); // invalidate started exactly ONE background reload
    expect(executeRaw).toHaveBeenCalledTimes(2);
    // And back off again.
    await prisma.client.update({ where: { id: LOYALTY }, data: { features: { walletModule: true } } });
    clients.invalidate(LOYALTY, false);
    const back = await request(app.getHttpServer()).get('/v1/admin/users').set('x-test-user', as('CLIENT_ADMIN', LOYALTY));
    expect(back.status).toBe(200);
    await waitFor(() => clients.snapshot().ids?.includes(LOYALTY) === false && Object.keys(clients.snapshot().overrides).length === 0);
    expect(clients.snapshot().ids).toEqual([SCRATCH_ONLY]);
  });

  it('a role outside @Roles is still refused by RolesGuard first (the chain order is unchanged)', async () => {
    const res = await request(app.getHttpServer()).get('/v1/admin/users').set('x-test-user', as('SALES_ISR', LOYALTY));
    expect(res.status).toBe(403);
    expect(res.body.details).toBeUndefined();
  });
});

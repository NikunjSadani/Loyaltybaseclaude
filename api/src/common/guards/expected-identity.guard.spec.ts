// ExpectedIdentityGuard — stale-tab "expected identity" check (⚠️ PLATFORM-WIDE, owner-approved 2026-12-12).
// Run: npx jest src/common/guards/expected-identity.guard.spec.ts

import {
  Body, ConflictException, Controller, Delete, Get, INestApplication, Patch, Post, Put,
  type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../filters/all-exceptions.filter';
import { TransformInterceptor } from '../interceptors/transform.interceptor';
import { Public } from '../decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ExpectedIdentityGuard,
  SESSION_IDENTITY_CHANGED_CODE,
  SESSION_IDENTITY_CHANGED_MESSAGE,
} from './expected-identity.guard';

// ── Unit ───────────────────────────────────────────────────────────────────────

const USER = { sub: 'user-A', role: 'CLIENT_ADMIN', clientId: 'deoleo' };

function makeCtx(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  user?: unknown;
  isPublic?: boolean;
  type?: string;
  prisma?: unknown;
}) {
  const req = {
    method: opts.method ?? 'POST',
    url: opts.url ?? '/v1/admin/things',
    originalUrl: opts.url ?? '/v1/admin/things',
    headers: opts.headers ?? {},
    user: 'user' in opts ? opts.user : USER,
  };
  const res = { headers: {} as Record<string, string>, setHeader(k: string, v: string) { this.headers[k] = v; } };
  const ctx = {
    getType: () => opts.type ?? 'http',
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(opts.isPublic ?? false) } as unknown as Reflector;
  return { ctx, res, guard: new ExpectedIdentityGuard(reflector, opts.prisma as never) };
}

async function thrown(fn: () => unknown): Promise<ConflictException | undefined> {
  try {
    await fn();
  } catch (e) {
    return e as ConflictException;
  }
  return undefined;
}

describe('ExpectedIdentityGuard (unit)', () => {
  it('passes when both headers match the verified token', async () => {
    const { ctx, guard } = makeCtx({ headers: { 'x-expected-user': 'user-A', 'x-expected-tenant': 'deoleo' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('409 SESSION_IDENTITY_CHANGED when the USER differs (another person signed in on this browser)', async () => {
    const { ctx, guard, res } = makeCtx({ headers: { 'x-expected-user': 'user-B', 'x-expected-tenant': 'deoleo' } });
    const e = await thrown(() => guard.canActivate(ctx));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e!.getStatus()).toBe(409);
    expect(e!.getResponse()).toEqual({
      message: SESSION_IDENTITY_CHANGED_MESSAGE,
      details: { code: SESSION_IDENTITY_CHANGED_CODE, mismatch: 'user' },
    });
    expect(res.headers['x-session-identity']).toBe('changed');
  });

  it('409 when the TENANT differs (operator assumed another client / exited in another tab)', async () => {
    const op = { sub: 'op-1', role: 'GIFSY_ADMIN', clientId: 'bajaj', assumed: true };
    const { ctx, guard } = makeCtx({ user: op, headers: { 'x-expected-user': 'op-1', 'x-expected-tenant': 'deoleo' } });
    const e = await thrown(() => guard.canActivate(ctx));
    expect(e).toBeInstanceOf(ConflictException);
    expect((e!.getResponse() as { details: { mismatch: string } }).details.mismatch).toBe('tenant');
  });

  it('checks each header on its own (only the tenant header sent → tenant still enforced)', async () => {
    const { ctx, guard } = makeCtx({ headers: { 'x-expected-tenant': 'bajaj' } });
    expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
    const ok = makeCtx({ headers: { 'x-expected-user': 'user-A' } });
    expect(await ok.guard.canActivate(ok.ctx)).toBe(true);
  });

  it('headers ABSENT (or blank) → no check at all (scripts, webhooks, server actions, older front ends)', async () => {
    const { ctx, guard } = makeCtx({ headers: {} });
    expect(await guard.canActivate(ctx)).toBe(true);
    const blank = makeCtx({ headers: { 'x-expected-user': '  ', 'x-expected-tenant': '' } });
    expect(await blank.guard.canActivate(blank.ctx)).toBe(true);
  });

  it('GET / HEAD / OPTIONS are never checked, even with a mismatching header', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const { ctx, guard } = makeCtx({ method, headers: { 'x-expected-user': 'user-B' } });
      expect(await guard.canActivate(ctx)).toBe(true);
    }
  });

  it('PUT / PATCH / DELETE are checked like POST', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE', 'post']) {
      const { ctx, guard } = makeCtx({ method, headers: { 'x-expected-user': 'user-B' } });
      expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
    }
  });

  it('auth endpoints are exempt (logout-all, assume-tenant, exit-tenant, verify-otp, refresh)', async () => {
    for (const url of [
      '/v1/auth/logout-all', '/v1/auth/assume-tenant', '/v1/auth/exit-tenant', '/v1/auth/verify-otp',
      '/v1/auth/refresh', '/auth/logout-all', '/v1/auth/logout-all?x=1',
    ]) {
      const { ctx, guard } = makeCtx({ url, headers: { 'x-expected-user': 'user-B', 'x-expected-tenant': 'x' } });
      expect(await guard.canActivate(ctx)).toBe(true);
    }
  });

  it('a path that merely CONTAINS "auth" is not exempt', async () => {
    const { ctx, guard } = makeCtx({ url: '/v1/admin/authorisations', headers: { 'x-expected-user': 'user-B' } });
    expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
  });

  it('@Public() routes are exempt (scratch outlet pages, webhooks)', async () => {
    const { ctx, guard } = makeCtx({ isPublic: true, user: undefined, headers: { 'x-expected-user': 'user-B' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('no verified user → nothing to compare → passes (JwtAuthGuard owns authentication)', async () => {
    const { ctx, guard } = makeCtx({ user: undefined, headers: { 'x-expected-user': 'user-B' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  // ── Partner active outlet (x-expected-partner vs the outlet this request acts on) ─────────────────────
  const PARTNER = { sub: 'p-user', role: 'SSS', clientId: 'bajaj', phone: '9876543210' };
  /** channelPartner.findFirst as resolveActivePartnerId uses it: own row by userId; a sibling by id if operable. */
  const ownLookup = (ownId: string | null, siblings: string[] = ['cp-2', 'cp-3']) => ({
    channelPartner: {
      findFirst: jest.fn(async ({ where }: { where: { userId?: string; id?: string } }) => {
        if (where.userId) return ownId ? { id: ownId, groupId: 'g1' } : null;
        return where.id && siblings.includes(where.id) ? { id: where.id } : null;
      }),
    },
  });

  it('partner: same explicit outlet → passes (no DB lookup)', async () => {
    const prisma = ownLookup('cp-own');
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma, headers: { 'x-expected-partner': 'cp-2', 'x-active-partner-id': 'cp-2' } });
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(prisma.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('partner: page loaded on own outlet, no selection now → passes', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'own' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('partner: another tab switched to a sibling outlet → 409 mismatch partner', async () => {
    const { ctx, guard, res } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'own', 'x-active-partner-id': 'cp-2' } });
    const e = await thrown(() => guard.canActivate(ctx));
    expect(e).toBeInstanceOf(ConflictException);
    expect((e!.getResponse() as { details: { mismatch: string } }).details.mismatch).toBe('partner');
    expect(res.headers['x-session-identity']).toBe('changed');
  });

  it('partner: page loaded on a sibling, another tab went back to own (cookie cleared) → 409', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'cp-2' } });
    expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
  });

  it('partner: two different explicit outlets → 409', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'cp-2', 'x-active-partner-id': 'cp-3' } });
    expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
  });

  it('partner: "own" vs the own outlet named explicitly → same outlet → passes', async () => {
    const a = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'own', 'x-active-partner-id': 'cp-own' } });
    expect(await a.guard.canActivate(a.ctx)).toBe(true);
    const b = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'cp-own' } });
    expect(await b.guard.canActivate(b.ctx)).toBe(true);
  });

  it('partner: page loaded on an outlet that is NO LONGER operable, cookie since healed to own → REFUSED (fail safe; reload fixes it)', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'cp-stale' } });
    const e = await thrown(() => guard.canActivate(ctx));
    expect(e).toBeInstanceOf(ConflictException);
    expect((e!.getResponse() as { details: { mismatch: string } }).details.mismatch).toBe('partner');
  });

  it('partner: stale page selection vs a REAL switch to an operable sibling → 409', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma: ownLookup('cp-own'), headers: { 'x-expected-partner': 'cp-stale', 'x-active-partner-id': 'cp-2' } });
    expect(await thrown(() => guard.canActivate(ctx))).toBeInstanceOf(ConflictException);
  });

  it('partner: own-partner lookup fails → fail-safe pass (never refuse on a DB blip)', async () => {
    const prisma = { channelPartner: { findFirst: jest.fn().mockRejectedValue(new Error('db down')) } };
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma, headers: { 'x-expected-partner': 'own', 'x-active-partner-id': 'cp-2' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('partner header ignored for a non-partner role (not partner-scoped)', async () => {
    const { ctx, guard } = makeCtx({ headers: { 'x-expected-partner': 'cp-2', 'x-active-partner-id': 'cp-3' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('partner header absent → outlet not checked (older pages / other clients)', async () => {
    const { ctx, guard } = makeCtx({ user: PARTNER, headers: { 'x-active-partner-id': 'cp-3' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('partner: a USER mismatch is reported as user (no outlet lookup)', async () => {
    const prisma = ownLookup('cp-own');
    const { ctx, guard } = makeCtx({ user: PARTNER, prisma, headers: { 'x-expected-user': 'other', 'x-expected-partner': 'own', 'x-active-partner-id': 'cp-2' } });
    const e = await thrown(() => guard.canActivate(ctx));
    expect((e!.getResponse() as { details: { mismatch: string } }).details.mismatch).toBe('user');
    expect(prisma.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('non-HTTP contexts are ignored', async () => {
    const { ctx, guard } = makeCtx({ type: 'rpc', headers: { 'x-expected-user': 'user-B' } });
    expect(await guard.canActivate(ctx)).toBe(true);
  });
});

// ── HTTP, through the real Nest stack (global filter + interceptor) ────────────

@Controller('things')
class ThingsController {
  @Get() list() { return { items: [] }; }
  @Post() create(@Body() b: unknown) { return { created: b }; }
  @Put(':id') put() { return { ok: true }; }
  @Patch(':id') patch() { return { ok: true }; }
  @Delete(':id') remove() { return { ok: true }; }
}

@Controller('auth')
class FakeAuthController {
  @Post('logout-all') logoutAll() { return { ok: true }; }
}

@Controller('scratch/public')
class FakePublicController {
  @Public() @Post('claim') claim() { return { ok: true }; }
}

class FakeJwt implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    // The cookie is now user-B's, in tenant bajaj.
    req.user = req.headers['x-test-partner']
      ? { sub: 'p-user', role: 'SSS', clientId: 'bajaj', phone: '9876543210', name: 'P' }
      : { sub: 'user-B', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'B' };
    return true;
  }
}

const HTTP_TIMEOUT = 30_000;

describe('ExpectedIdentityGuard — HTTP contract', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ThingsController, FakeAuthController, FakePublicController],
      providers: [
        {
          provide: PrismaService,
          useValue: {
            channelPartner: {
              findFirst: async ({ where }: { where: { userId?: string; id?: string } }) =>
                where.userId ? { id: 'cp-own', groupId: 'g1' } : where.id === 'cp-2' ? { id: 'cp-2' } : null,
            },
          },
        },
        { provide: APP_GUARD, useClass: FakeJwt },
        { provide: APP_GUARD, useClass: ExpectedIdentityGuard },
        { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  }, HTTP_TIMEOUT);
  afterAll(async () => app?.close(), HTTP_TIMEOUT);

  it('stale page (user-A) POST → 409 envelope with code + marker header', async () => {
    const res = await request(app.getHttpServer())
      .post('/things')
      .set('x-expected-user', 'user-A')
      .set('x-expected-tenant', 'bajaj')
      .send({ a: 1 });
    expect(res.status).toBe(409);
    expect(res.headers['x-session-identity']).toBe('changed');
    expect(res.body).toEqual({
      success: false,
      error: SESSION_IDENTITY_CHANGED_MESSAGE,
      details: { code: SESSION_IDENTITY_CHANGED_CODE, mismatch: 'user' },
    });
  }, HTTP_TIMEOUT);

  it('stale page in another tenant: PUT / PATCH / DELETE → 409', async () => {
    for (const method of ['put', 'patch', 'delete'] as const) {
      // Built one at a time: supertest binds an ephemeral listener per request.
      const res = await request(app.getHttpServer())[method]('/things/1')
        .set('x-expected-user', 'user-B')
        .set('x-expected-tenant', 'deoleo');
      expect(res.status).toBe(409);
      expect(res.body.details.mismatch).toBe('tenant');
    }
  }, HTTP_TIMEOUT);

  it('matching identity → the write goes through unchanged', async () => {
    const res = await request(app.getHttpServer())
      .post('/things')
      .set('x-expected-user', 'user-B')
      .set('x-expected-tenant', 'bajaj')
      .send({ a: 1 });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, data: { created: { a: 1 } } });
  }, HTTP_TIMEOUT);

  it('no headers → unchanged behaviour (byte-identical to before)', async () => {
    const res = await request(app.getHttpServer()).post('/things').send({ a: 1 });
    expect(res.status).toBe(201);
    expect(res.headers['x-session-identity']).toBeUndefined();
  }, HTTP_TIMEOUT);

  it('GET with a mismatching header is unaffected', async () => {
    const res = await request(app.getHttpServer()).get('/things').set('x-expected-user', 'user-A');
    expect(res.status).toBe(200);
  }, HTTP_TIMEOUT);

  it('auth endpoint exempt; @Public route exempt', async () => {
    const a = await request(app.getHttpServer()).post('/auth/logout-all').set('x-expected-user', 'user-A');
    expect(a.status).toBe(201);
    const p = await request(app.getHttpServer()).post('/scratch/public/claim').set('x-expected-user', 'user-A');
    expect(p.status).toBe(201);
  }, HTTP_TIMEOUT);

  it('partner outlet switched in another tab → 409 partner; same outlet → 201', async () => {
    const bad = await request(app.getHttpServer())
      .post('/things')
      .set('x-test-partner', '1')
      .set('x-expected-partner', 'own')
      .set('x-active-partner-id', 'cp-2')
      .send({});
    expect(bad.status).toBe(409);
    expect(bad.body.details).toEqual({ code: SESSION_IDENTITY_CHANGED_CODE, mismatch: 'partner' });
    const ok = await request(app.getHttpServer())
      .post('/things')
      .set('x-test-partner', '1')
      .set('x-expected-partner', 'own')
      .set('x-active-partner-id', 'cp-own')
      .send({});
    expect(ok.status).toBe(201);
  }, HTTP_TIMEOUT);
});

import { CanActivate, ExecutionContext, INestApplication, Injectable, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { TenantService } from '../../tenant/tenant.service';
import { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import { GifsyTenantGrantService } from '../../common/rbac/gifsy-tenant-grant.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PayoutTrackerRecipientsController } from './payout-tracker.recipients.controller';
import { NOT_SET_UP_MESSAGE, PayoutTrackerRecipientsService, STALE_MESSAGE } from './payout-tracker.recipients.service';
import { bajajRow, GRANTS, makeFakeGrants, makeFakePrisma, makeFakeRoles, ROLE_PERMS, USERS } from './payout-tracker.recipients.fakes.testspec';

const HTTP_TIMEOUT = 30_000;

/** Stand-in for JwtAuthGuard: the test names the caller in a header. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const key = req.headers['x-test-user'] as keyof typeof USERS | undefined;
    req.user = key ? USERS[key] : undefined;
    return true;
  }
}

describe('/gifsy/clients/:slug/payout-tracker — real RolesGuard + PermissionGuard + service', () => {
  let app: INestApplication;
  let fake: ReturnType<typeof makeFakePrisma>;

  beforeAll(async () => {
    fake = makeFakePrisma({ rows: [bajajRow()] });
    const moduleRef = await Test.createTestingModule({
      controllers: [PayoutTrackerRecipientsController],
      providers: [
        PayoutTrackerRecipientsService,
        { provide: PrismaService, useFactory: () => fake.prisma },
        { provide: GifsyRoleService, useValue: makeFakeRoles(ROLE_PERMS) },
        { provide: GifsyTenantGrantService, useValue: makeFakeGrants(GRANTS) },
        // Legacy-role permission flag OFF (the default) → only @Roles + the service gate legacy roles.
        { provide: TenantService, useValue: { isFeatureEnabled: jest.fn(async () => false) } },
        { provide: APP_GUARD, useClass: FakeAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
        { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  }, HTTP_TIMEOUT);
  afterAll(async () => { await app?.close(); }, HTTP_TIMEOUT);

  beforeEach(() => {
    fake.rows.clear();
    const r = bajajRow();
    fake.rows.set('bajaj|payoutTracker', r);
    fake.audits.length = 0;
  });

  const get = (who: string, slug = 'bajaj') =>
    request(app.getHttpServer()).get(`/gifsy/clients/${slug}/payout-tracker`).set('x-test-user', who);
  const put = (who: string, body: object, slug = 'bajaj') =>
    request(app.getHttpServer()).put(`/gifsy/clients/${slug}/payout-tracker/recipients`).set('x-test-user', who).send(body);
  const currentUpdatedAt = () => fake.rows.get('bajaj|payoutTracker')!.updatedAt.toISOString();
  const okBody = () => ({ recipients: ['new@bajaj.com'], cc: ['c@bajaj.com'], expectedUpdatedAt: currentUpdatedAt() });

  describe('access matrix', () => {
    it.each([
      ['admin', 200, 200],
      ['adminAssumed', 200, 200],
      ['staffWriter', 200, 200],
      ['staffReader', 200, 403],
      ['staffNoRole', 403, 403],
      ['staffNoGrant', 403, 403],
      ['clientAdmin', 403, 403],
      ['misUser', 403, 403],
      ['salesUser', 403, 403],
      ['partner', 403, 403],
    ])('%s → GET %i, PUT %i', async (who, getStatus, putStatus) => {
      await get(who).expect(getStatus);
      await put(who, okBody()).expect(putStatus);
      if (putStatus !== 200) {
        expect((fake.rows.get('bajaj|payoutTracker')!.settingValue as any).recipients).toEqual(['a@bajaj.com', 'b@bajaj.com']);
        expect(fake.audits).toHaveLength(0);
      }
    });
  });

  it('GET envelope carries the view', async () => {
    const res = await get('admin').expect(200);
    expect(res.body).toMatchObject({ success: true, data: { configured: true, enabled: true, recipients: ['a@bajaj.com', 'b@bajaj.com'], canEdit: true } });
  });

  it('PUT happy path → 200 with added/removed, other fields untouched', async () => {
    const res = await put('admin', okBody()).expect(200);
    expect(res.body.data).toMatchObject({ changed: true, recipients: ['new@bajaj.com'], added: { to: ['new@bajaj.com'], cc: [] }, removed: { to: ['a@bajaj.com', 'b@bajaj.com'], cc: [] } });
    expect(fake.rows.get('bajaj|payoutTracker')!.settingValue).toMatchObject({ enabled: true, sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: false });
  });

  it('PUT invalid entries → 400 listing each', async () => {
    const res = await put('admin', { recipients: ['bad one', 'a@bajaj.com'], cc: ['x@y'], expectedUpdatedAt: currentUpdatedAt() }).expect(400);
    expect(res.body.error).toContain('To: "bad one"');
    expect(res.body.error).toContain('CC: "x@y"');
  });

  it('PUT stale updatedAt → 409 with the reload message', async () => {
    const res = await put('admin', { ...okBody(), expectedUpdatedAt: new Date(Date.now() - 86_400_000).toISOString() }).expect(409);
    expect(res.body.error).toBe(STALE_MESSAGE);
  });

  it('PUT for a client with no row → 422 "not set up", nothing created', async () => {
    const res = await put('admin', { recipients: ['a@deoleo.com'], cc: [], expectedUpdatedAt: new Date().toISOString() }, 'deoleo').expect(422);
    expect(res.body.error).toBe(NOT_SET_UP_MESSAGE);
    expect(fake.rows.has('deoleo|payoutTracker')).toBe(false);
  });

  it('PUT body shape is validated (missing expectedUpdatedAt / non-array / unknown field → 400)', async () => {
    await put('admin', { recipients: ['a@bajaj.com'], cc: [] }).expect(400);
    await put('admin', { recipients: 'a@bajaj.com', cc: [], expectedUpdatedAt: currentUpdatedAt() }).expect(400);
    await put('admin', { ...okBody(), enabled: false }).expect(400);
    expect(fake.audits).toHaveLength(0);
  });
});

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
import { AdminPayoutTrackerRecipientsController, PayoutTrackerRecipientsController } from './payout-tracker.recipients.controller';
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

describe('payout-tracker recipients routes — real RolesGuard + PermissionGuard + service', () => {
  let app: INestApplication;
  let fake: ReturnType<typeof makeFakePrisma>;
  const tenantFlag = { isFeatureEnabled: jest.fn(async () => false) };

  beforeAll(async () => {
    fake = makeFakePrisma({ rows: [bajajRow()] });
    const moduleRef = await Test.createTestingModule({
      controllers: [PayoutTrackerRecipientsController, AdminPayoutTrackerRecipientsController],
      providers: [
        PayoutTrackerRecipientsService,
        { provide: PrismaService, useFactory: () => fake.prisma },
        { provide: GifsyRoleService, useValue: makeFakeRoles(ROLE_PERMS) },
        { provide: GifsyTenantGrantService, useValue: makeFakeGrants(GRANTS) },
        // Legacy-role permission flag (per-tenant RBAC enforcement) — OFF unless a test turns it on.
        { provide: TenantService, useValue: tenantFlag },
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
  afterAll(async () => {
    delete process.env.RBAC_ENFORCEMENT;
    await app?.close();
  }, HTTP_TIMEOUT);

  beforeEach(() => {
    fake.rows.clear();
    fake.rows.set('bajaj|payoutTracker', bajajRow());
    fake.audits.length = 0;
    tenantFlag.isFeatureEnabled.mockResolvedValue(false);
    delete process.env.RBAC_ENFORCEMENT;
  });

  const bajajValue = () => fake.rows.get('bajaj|payoutTracker')!.settingValue as Record<string, unknown>;
  const versionFor = async () => (await request(app.getHttpServer()).get('/gifsy/clients/bajaj/payout-tracker').set('x-test-user', 'admin')).body.data.version as string;

  const consoleGet = (who: string, slug = 'bajaj') =>
    request(app.getHttpServer()).get(`/gifsy/clients/${slug}/payout-tracker`).set('x-test-user', who);
  const consolePut = (who: string, body: object, slug = 'bajaj') =>
    request(app.getHttpServer()).put(`/gifsy/clients/${slug}/payout-tracker/recipients`).set('x-test-user', who).send(body);
  const adminGet = (who: string) => request(app.getHttpServer()).get('/admin/payout-tracker').set('x-test-user', who);
  const adminPut = (who: string, body: object) =>
    request(app.getHttpServer()).put('/admin/payout-tracker/recipients').set('x-test-user', who).send(body);
  const okBody = async () => ({ recipients: ['new@bajaj.com'], cc: ['c@bajaj.com'], expectedVersion: await versionFor() });

  describe('Gifsy console route — access matrix', () => {
    it.each([
      ['admin', 200, 200],
      ['adminAssumedDeoleo', 200, 200],
      ['staffWriter', 200, 403], // staff never writes, even holding tenancy:write
      ['staffReader', 200, 403],
      ['staffNoRole', 403, 403],
      ['staffNoGrant', 403, 403],
      ['clientAdmin', 403, 403], // the console route is Gifsy-only — client admins use /admin/payout-tracker
      ['deoleoClientAdmin', 403, 403],
      ['misUser', 403, 403],
      ['salesUser', 403, 403],
      ['partner', 403, 403],
    ])('%s → GET %i, PUT %i', async (who, getStatus, putStatus) => {
      await consoleGet(who).expect(getStatus);
      await consolePut(who, await okBody()).expect(putStatus);
      if (putStatus !== 200) {
        expect(bajajValue().recipients).toEqual(['a@bajaj.com', 'b@bajaj.com']);
        expect(fake.audits).toHaveLength(0);
      }
    });
  });

  describe('client admin route (session tenant) — access matrix', () => {
    it('Bajaj CLIENT_ADMIN reads + edits Bajaj; audit says CLIENT_ADMIN via client-admin', async () => {
      const got = await adminGet('clientAdmin').expect(200);
      expect(got.body.data).toMatchObject({ slug: 'bajaj', configured: true, canEdit: true, recipients: ['a@bajaj.com', 'b@bajaj.com'] });
      const res = await adminPut('clientAdmin', { recipients: ['a@bajaj.com', 'x@bajaj.com'], cc: [], expectedVersion: got.body.data.version }).expect(200);
      expect(res.body.data).toMatchObject({ changed: true, added: { to: ['x@bajaj.com'], cc: [] } });
      expect(bajajValue()).toMatchObject({ enabled: true, recipients: ['a@bajaj.com', 'x@bajaj.com'], sendTimeIst: '10:00', sendOnHolidays: false });
      expect(fake.audits[0].metadata).toMatchObject({ actorRole: 'CLIENT_ADMIN', via: 'client-admin' });
    });

    it('…still works with the per-tenant legacy RBAC flag ON (no permission gate on these routes)', async () => {
      process.env.RBAC_ENFORCEMENT = 'true';
      tenantFlag.isFeatureEnabled.mockResolvedValue(true);
      const got = await adminGet('clientAdmin').expect(200);
      await adminPut('clientAdmin', { recipients: ['a@bajaj.com'], cc: [], expectedVersion: got.body.data.version }).expect(200);
    });

    it('Deoleo CLIENT_ADMIN has no way to reach Bajaj: its session tenant is Deoleo (no row → not set up, PUT 422)', async () => {
      const got = await adminGet('deoleoClientAdmin').expect(200);
      expect(got.body.data).toMatchObject({ slug: 'deoleo', configured: false });
      const res = await adminPut('deoleoClientAdmin', { recipients: ['evil@x.com'], cc: [], expectedVersion: await versionFor() }).expect(422);
      expect(res.body.error).toBe(NOT_SET_UP_MESSAGE);
      // A slug smuggled into the body is rejected by the DTO, and there is no path param to aim at.
      await adminPut('deoleoClientAdmin', { recipients: ['evil@x.com'], cc: [], expectedVersion: 'v', clientId: 'bajaj' }).expect(400);
      await request(app.getHttpServer()).put('/admin/payout-tracker/recipients?clientId=bajaj').set('x-test-user', 'deoleoClientAdmin')
        .send({ recipients: ['evil@x.com'], cc: [], expectedVersion: 'v' }).expect(422);
      expect(bajajValue().recipients).toEqual(['a@bajaj.com', 'b@bajaj.com']);
      expect(fake.audits).toHaveLength(0);
    });

    it('GIFSY_ADMIN assumed into Bajaj may edit there; un-assumed GIFSY_ADMIN is told to open a client', async () => {
      const got = await adminGet('adminAssumedBajaj').expect(200);
      await adminPut('adminAssumedBajaj', { recipients: ['a@bajaj.com'], cc: [], expectedVersion: got.body.data.version }).expect(200);
      const res = await adminGet('admin').expect(403);
      expect(res.body.error).toMatch(/Open a client first/);
    });

    it.each(['misUser', 'salesUser', 'partner', 'staffWriter', 'staffAssumedBajaj', 'staffReader'])('%s → 403 on GET and PUT', async (who) => {
      await adminGet(who).expect(403);
      await adminPut(who, await okBody()).expect(403);
      expect(bajajValue().recipients).toEqual(['a@bajaj.com', 'b@bajaj.com']);
      expect(fake.audits).toHaveLength(0);
    });
  });

  it('PUT happy path → 200 with added/removed, other fields untouched', async () => {
    const res = await consolePut('admin', await okBody()).expect(200);
    expect(res.body.data).toMatchObject({ changed: true, recipients: ['new@bajaj.com'], added: { to: ['new@bajaj.com'], cc: [] }, removed: { to: ['a@bajaj.com', 'b@bajaj.com'], cc: [] } });
    expect(bajajValue()).toMatchObject({ enabled: true, sendTimeIst: '10:00', days: [1, 2, 3, 4, 5, 6], sendOnHolidays: false });
  });

  it('PUT invalid entries → 400 listing each', async () => {
    const res = await consolePut('admin', { recipients: ['bad one', 'a@bajaj.com'], cc: ['x@y'], expectedVersion: await versionFor() }).expect(400);
    expect(res.body.error).toContain('To: "bad one"');
    expect(res.body.error).toContain('CC: "x@y"');
  });

  it('padded entries are trimmed BEFORE the length check (friendly message, not a length error)', async () => {
    const padded = `${' '.repeat(400)}ok@bajaj.com${' '.repeat(400)}`;
    const res = await consolePut('admin', { recipients: [padded], cc: [], expectedVersion: await versionFor() }).expect(200);
    expect(res.body.data.recipients).toEqual(['ok@bajaj.com']);
    const long = await consolePut('admin', { recipients: [`${'a'.repeat(330)}@b.com`], cc: [], expectedVersion: await versionFor() }).expect(400);
    expect(long.body.error).toContain('Each address must be at most 320 characters');
  });

  it('PUT stale version → 409 with the reload message', async () => {
    const res = await consolePut('admin', { ...(await okBody()), expectedVersion: `${new Date(Date.now() - 86_400_000).toISOString()}|0000000000000000` }).expect(409);
    expect(res.body.error).toBe(STALE_MESSAGE);
  });

  it('PUT for a client with no row → 422 "not set up", nothing created', async () => {
    const res = await consolePut('admin', { recipients: ['a@deoleo.com'], cc: [], expectedVersion: 'v' }, 'deoleo').expect(422);
    expect(res.body.error).toBe(NOT_SET_UP_MESSAGE);
    expect(fake.rows.has('deoleo|payoutTracker')).toBe(false);
  });

  it('PUT body shape is validated (missing expectedVersion / non-array / unknown field → 400)', async () => {
    await consolePut('admin', { recipients: ['a@bajaj.com'], cc: [] }).expect(400);
    await consolePut('admin', { recipients: 'a@bajaj.com', cc: [], expectedVersion: 'v' }).expect(400);
    await consolePut('admin', { ...(await okBody()), enabled: false }).expect(400);
    expect(fake.audits).toHaveLength(0);
  });
});

/**
 * SchemeReportController — RBAC Option-X route gates.
 * GET :id/report (Gifsy report): GIFSY_ADMIN, or a GIFSY_STAFF whose GifsyRole holds `schemes:read`
 * (RolesGuard defers to @RequirePermission for staff; PermissionGuard enforces it fail-closed).
 * Broadcast routes stay OWNER-only (no @RequirePermission → staff 403 at RolesGuard).
 * Tenant scoping of the report itself (assumed staff pinned / un-assumed staff 404) is covered in
 * scheme-report.service.spec.ts.
 * Run: npx jest src/schemes/scheme-report.controller.spec.ts
 */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SchemeReportController } from './scheme-report.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import type { TenantService } from '../tenant/tenant.service';
import type { GifsyRoleService } from '../common/rbac/gifsy-role.service';

type Handler = (...args: never[]) => unknown;
const P = SchemeReportController.prototype as unknown as Record<string, Handler>;

const ctxFor = (handler: Handler, user: Record<string, unknown>) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => handler,
    getClass: () => SchemeReportController,
  }) as never;

const OWNER = { sub: 'op', role: 'GIFSY_ADMIN', clientId: 'gifsy' };
const STAFF_PM = { sub: 'st', role: 'GIFSY_STAFF', clientId: 'bajaj', assumed: true, gifsyRoleId: 'role-pm' };
const STAFF_NONE = { sub: 'st2', role: 'GIFSY_STAFF', clientId: 'bajaj', assumed: true, gifsyRoleId: 'role-empty' };
const CLIENT = { sub: 'ca', role: 'CLIENT_ADMIN', clientId: 'bajaj' };

const gifsyRoles = {
  getPermissions: jest.fn(async (id: string | null | undefined) =>
    new Set<string>(id === 'role-pm' ? ['schemes:read'] : []),
  ),
};
const tenant = { isFeatureEnabled: jest.fn(async () => false) };

describe('SchemeReportController — GET :id/report (RBAC Option-X)', () => {
  const roles = new RolesGuard(new Reflector());
  const perms = new PermissionGuard(
    new Reflector(),
    tenant as unknown as TenantService,
    gifsyRoles as unknown as GifsyRoleService,
  );
  const pass = async (handler: Handler, user: Record<string, unknown>) =>
    roles.canActivate(ctxFor(handler, user)) && (await perms.canActivate(ctxFor(handler, user)));

  it('declares @RequirePermission(schemes:read)', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, P.gifsyReport)).toBe('schemes:read');
  });

  it('admits the OWNER (unchanged)', async () => {
    await expect(pass(P.gifsyReport, OWNER)).resolves.toBe(true);
  });

  it('admits a GIFSY_STAFF whose role holds schemes:read', async () => {
    await expect(pass(P.gifsyReport, STAFF_PM)).resolves.toBe(true);
  });

  it('403s a GIFSY_STAFF without schemes:read', async () => {
    expect(roles.canActivate(ctxFor(P.gifsyReport, STAFF_NONE))).toBe(true); // RolesGuard defers…
    await expect(perms.canActivate(ctxFor(P.gifsyReport, STAFF_NONE))).rejects.toBeInstanceOf(ForbiddenException); // …PermissionGuard denies
  });

  it('still 403s a CLIENT_ADMIN at RolesGuard (they use :id/report/tenant)', () => {
    expect(() => roles.canActivate(ctxFor(P.gifsyReport, CLIENT))).toThrow(ForbiddenException);
  });

  it.each(['broadcast', 'previewBroadcast', 'listBroadcasts'])(
    'broadcast route %s stays OWNER-only — a staff even WITH schemes:read gets 403',
    (name) => {
      expect(Reflect.getMetadata(PERMISSION_KEY, P[name])).toBeUndefined();
      expect(() => roles.canActivate(ctxFor(P[name], STAFF_PM))).toThrow(ForbiddenException);
      expect(roles.canActivate(ctxFor(P[name], OWNER))).toBe(true);
    },
  );
});

/* eslint-disable @typescript-eslint/no-explicit-any */
/** GET /v1/admin/dashboard/kyc/approved-outlets — route, access (same as the KYC dashboard) and pass-through. */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { AdminDashboardController } from './dashboard.controller';

describe('AdminDashboardController — kyc/approved-outlets', () => {
  const r = new Reflector();
  const proto = AdminDashboardController.prototype;

  it('GET admin/dashboard/kyc/approved-outlets', () => {
    expect(r.get(PATH_METADATA, AdminDashboardController)).toBe('admin/dashboard');
    expect(r.get(PATH_METADATA, proto.kycApprovedOutlets)).toBe('kyc/approved-outlets');
    expect(r.get(METHOD_METADATA, proto.kycApprovedOutlets)).toBe(RequestMethod.GET);
  });

  it('admin roles + reports:read, exactly as the KYC dashboard itself', () => {
    const roles = (h: unknown) => r.getAllAndOverride(ROLES_KEY, [h as any, AdminDashboardController]);
    expect(roles(proto.kycApprovedOutlets)).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER']);
    expect(roles(proto.kycApprovedOutlets)).toEqual(roles(proto.kyc));
    expect(r.get(PERMISSION_KEY, proto.kycApprovedOutlets)).toBe('reports:read');
    expect(r.get(PERMISSION_KEY, proto.kyc)).toBe('reports:read');
  });

  it('passes the signed-in user and the query to the service', () => {
    const svc = { kycApprovedOutlets: jest.fn(() => 'list') };
    const c = new (AdminDashboardController as any)(svc);
    const user = { clientId: 'bajaj' };
    expect(c.kycApprovedOutlets(user, { page: '2' })).toBe('list');
    expect(svc.kycApprovedOutlets).toHaveBeenCalledWith(user, { page: '2' });
  });
});

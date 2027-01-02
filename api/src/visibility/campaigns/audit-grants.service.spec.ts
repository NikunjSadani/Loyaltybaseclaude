/**
 * Visibility campaigns — the "Auditor access" screen (/v1/visibility/audit/grants). Lane C.
 * Real VisibilityAuditGrantsService + VisibilityAuditGate over a mocked Prisma.
 *
 * Run: npx jest src/visibility/campaigns/audit-grants.service.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  AUDITOR_AUTO_REVOKE_TEXT,
  AUDITOR_GRANT_ALREADY_MESSAGE,
  AUDITOR_GRANT_NOT_FOUND_MESSAGE,
  AUDITOR_GRANT_NOT_MIS_MESSAGE,
  CAMPAIGNS_OFF_MESSAGE,
} from './campaigns.contract';
import { maskAuditorPhone, VisibilityAuditGrantsService } from './audit-grants.service';
import { AUDIT_GIFSY_ASSUME_MESSAGE, AUDIT_GRANTS_ROLE_MESSAGE, VisibilityAuditGate } from './audit-gate';

const T = 't1';
const ho: JwtPayload = { sub: 'ho1', role: 'CLIENT_ADMIN', clientId: T, phone: '2', name: 'Head Office' };
const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: T, phone: '3', name: 'Gifsy', assumed: true };
const mis: JwtPayload = { sub: 'mis1', role: 'MIS_USER', clientId: T, phone: '1', name: 'Mira' };

const users: Record<string, Record<string, unknown>> = {};

const mockPrisma = {
  visibilityAuditorGrant: { findMany: jest.fn(), findFirst: jest.fn() },
  user: { findFirst: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(),
};
const settings: Record<string, unknown> = {};
const mockSettings = { getEffectiveSettings: jest.fn(() => Promise.resolve(settings.cfg)), invalidate: jest.fn() };
const mockTenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };

function match(u: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'id' && v && typeof v === 'object' && 'in' in (v as object)) return (v as { in: string[] }).in.includes(u.id as string);
    return u[k] === v;
  });
}

describe('VisibilityAuditGrantsService', () => {
  let svc: VisibilityAuditGrantsService;
  let grants: Array<Record<string, unknown>>;

  beforeEach(async () => {
    jest.clearAllMocks();
    settings.cfg = { visibilityConfig: { campaigns: true, frequencyPerMonth: 1 } };
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    for (const k of Object.keys(users)) delete users[k];
    Object.assign(users, {
      mis1: { id: 'mis1', clientId: T, role: 'MIS_USER', status: 'ACTIVE', deletedAt: null, name: 'Mira', phone: '1', email: null },
      mis2: { id: 'mis2', clientId: T, role: 'MIS_USER', status: 'ACTIVE', deletedAt: null, name: 'Mo', phone: '5', email: null },
      misOff: { id: 'misOff', clientId: T, role: 'MIS_USER', status: 'INACTIVE', deletedAt: null, name: 'Off', phone: '6', email: null },
      other: { id: 'other', clientId: 't2', role: 'MIS_USER', status: 'ACTIVE', deletedAt: null, name: 'Other', phone: '7', email: null },
      sales1: { id: 'sales1', clientId: T, role: 'SALES_SO', status: 'ACTIVE', deletedAt: null, name: 'Rep', phone: '8', email: null },
      ho1: { id: 'ho1', clientId: T, role: 'CLIENT_ADMIN', status: 'ACTIVE', deletedAt: null, name: 'Head Office', phone: '2', email: null },
    });
    grants = [];
    mockPrisma.user.findFirst.mockImplementation((a: { where: Record<string, unknown> }) =>
      Promise.resolve(Object.values(users).find((u) => match(u, a.where)) ?? null),
    );
    mockPrisma.user.findMany.mockImplementation((a: { where: Record<string, unknown> }) =>
      Promise.resolve(Object.values(users).filter((u) => match(u, a.where))),
    );
    mockPrisma.visibilityAuditorGrant.findMany.mockImplementation((a: { where: Record<string, unknown> }) =>
      Promise.resolve(grants.filter((g) => match(g, a.where))),
    );
    mockPrisma.visibilityAuditorGrant.findFirst.mockImplementation((a: { where: Record<string, unknown> }) =>
      Promise.resolve(grants.find((g) => match(g, a.where)) ?? null),
    );
    // Emulate the three raw statements (grant upsert / revoke / auto-revoke) on the in-memory grants.
    mockPrisma.$queryRaw.mockImplementation((strings: string[], ...vals: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO visibility_auditor_grants')) {
        const [, clientId, userId, grantedById, grantedAt] = vals as [string, string, string, string, Date];
        const g = grants.find((x) => x.clientId === clientId && x.userId === userId);
        if (!g) {
          grants.push({ clientId, userId, grantedById, grantedAt, revokedAt: null, revokedById: null, revokedReason: null });
          return Promise.resolve([{ id: 'new' }]);
        }
        if (g.revokedAt == null) return Promise.resolve([]);
        Object.assign(g, { grantedById, grantedAt, revokedAt: null, revokedById: null, revokedReason: null });
        return Promise.resolve([{ id: 'again' }]);
      }
      if (sql.includes('UPDATE visibility_auditor_grants')) {
        const auto = sql.includes('"revokedById" = NULL');
        const [now, a2, a3, a4] = vals as [Date, string, string, string];
        const [by, clientId, userId, reason] = auto ? [null, a3, a4, a2] : [a2, a3, a4, null];
        const g = grants.find((x) => x.clientId === clientId && x.userId === userId && x.revokedAt == null);
        if (!g) return Promise.resolve([]);
        Object.assign(g, { revokedAt: now, revokedById: by, revokedReason: reason });
        return Promise.resolve([{ id: 'r' }]);
      }
      return Promise.resolve([]);
    });
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => Promise.resolve(cb(mockPrisma)));
    mockPrisma.auditLog.create.mockResolvedValue({});

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityAuditGrantsService,
        VisibilityAuditGate,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
      ],
    }).compile();
    svc = module.get(VisibilityAuditGrantsService);
  });

  it('only head office / assumed Gifsy manage grants (MIS → 403, un-assumed Gifsy → 403)', async () => {
    await expect(svc.list(mis)).rejects.toThrow(new ForbiddenException(AUDIT_GRANTS_ROLE_MESSAGE));
    await expect(svc.grant(mis, 'mis1')).rejects.toThrow(new ForbiddenException(AUDIT_GRANTS_ROLE_MESSAGE));
    await expect(svc.list({ ...gifsy, assumed: false })).rejects.toThrow(new ForbiddenException(AUDIT_GIFSY_ASSUME_MESSAGE));
  });

  it('campaigns OFF → 403', async () => {
    settings.cfg = { visibilityConfig: { frequencyPerMonth: 1 } };
    await expect(svc.list(ho)).rejects.toThrow(new ForbiddenException(CAMPAIGNS_OFF_MESSAGE));
  });

  it('grant to an ACTIVE MIS user of this tenant → live row + one AuditLog row; a second grant → 409', async () => {
    const res = await svc.grant(ho, 'mis1');
    expect(res.grant).toEqual(expect.objectContaining({ userId: 'mis1', active: true, revokedAt: null, revokedText: null }));
    expect(res.grant.grantedBy).toEqual({ id: 'ho1', name: 'Head Office', role: 'CLIENT_ADMIN' });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.auditLog.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        actorId: 'ho1', targetUserId: 'mis1', entityType: 'VisibilityAuditorGrant',
        newValues: { visibilityAuditor: true }, metadata: expect.objectContaining({ clientId: T, actorRole: 'CLIENT_ADMIN' }),
      }),
    );
    await expect(svc.grant(gifsy, 'mis1')).rejects.toThrow(new ConflictException(AUDITOR_GRANT_ALREADY_MESSAGE));
    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('grant refused (400, same plain words) for: inactive MIS, another tenant, another role, unknown id', async () => {
    const refusal = new BadRequestException(AUDITOR_GRANT_NOT_MIS_MESSAGE);
    for (const id of ['misOff', 'other', 'sales1', 'ho1', 'nobody']) {
      await expect(svc.grant(ho, id)).rejects.toThrow(refusal);
    }
    expect(grants).toHaveLength(0);
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('revoke a live grant → turned off by head office (audited, with the note); revoking again → 404', async () => {
    await svc.grant(ho, 'mis1');
    const res = await svc.revoke(ho, 'mis1', 'Left the team');
    expect(res.grant).toEqual(
      expect.objectContaining({ active: false, revokedReason: null, revokedText: 'Turned off by Head Office' }),
    );
    expect(mockPrisma.auditLog.create.mock.calls[1][0].data).toEqual(
      expect.objectContaining({ newValues: { visibilityAuditor: false }, metadata: expect.objectContaining({ reason: 'Left the team' }) }),
    );
    await expect(svc.revoke(ho, 'mis1')).rejects.toThrow(new NotFoundException(AUDITOR_GRANT_NOT_FOUND_MESSAGE));
  });

  it("another tenant's grant can't be revoked (404)", async () => {
    grants.push({ clientId: 't2', userId: 'other', grantedById: 'x', grantedAt: new Date(), revokedAt: null, revokedById: null, revokedReason: null });
    await expect(svc.revoke(ho, 'other')).rejects.toThrow(NotFoundException);
    expect(grants[0].revokedAt).toBeNull();
  });

  it('list: sweeps ineligible grants (auto-revoke, audited, never revived) + eligible users exclude live grantees', async () => {
    await svc.grant(ho, 'mis1');
    await svc.grant(ho, 'mis2');
    users.mis2.status = 'INACTIVE'; // deactivated after the grant
    const res = await svc.list(ho);
    const mis2 = res.grants.find((g) => g.userId === 'mis2')!;
    expect(mis2).toEqual(
      expect.objectContaining({ active: false, revokedReason: 'USER_DEACTIVATED', revokedText: AUDITOR_AUTO_REVOKE_TEXT.USER_DEACTIVATED }),
    );
    expect(res.grants.find((g) => g.userId === 'mis1')!.active).toBe(true);
    // mis1 has a live grant; mis2 + misOff are not ACTIVE → nobody left to pick.
    expect(res.eligibleUsers).toEqual([]);
    // Reactivating the user does NOT bring the grant back.
    users.mis2.status = 'ACTIVE';
    const again = await svc.list(ho);
    expect(again.grants.find((g) => g.userId === 'mis2')!.active).toBe(false);
    expect(again.eligibleUsers.map((u) => u.userId)).toEqual(['mis2']);
  });

  it('phone numbers leave the server masked to the last 4 digits (grants, eligible users, grant + revoke replies)', async () => {
    users.mis1.phone = '+91 98765 43210';
    users.mis2.phone = '9123456789';
    users.misOff.status = 'ACTIVE';
    users.misOff.phone = '12'; // too short to show anything
    const granted = await svc.grant(ho, 'mis1');
    expect(granted.grant.phone).toBe('XXXXXX3210');
    const res = await svc.list(ho);
    expect(res.grants.find((g) => g.userId === 'mis1')!.phone).toBe('XXXXXX3210');
    const byId = Object.fromEntries(res.eligibleUsers.map((u) => [u.userId, u.phone]));
    expect(byId).toEqual({ mis2: 'XXXXXX6789', misOff: null });
    expect(JSON.stringify(res)).not.toContain('98765');
    expect(JSON.stringify(res)).not.toContain('9123456789');
    const revoked = await svc.revoke(ho, 'mis1');
    expect(revoked.grant.phone).toBe('XXXXXX3210');
  });
});

describe('maskAuditorPhone', () => {
  it('keeps only the last 4 digits; null when there are fewer than 4', () => {
    expect(maskAuditorPhone('9876543210')).toBe('XXXXXX3210');
    expect(maskAuditorPhone('+91-98765-43210')).toBe('XXXXXX3210');
    expect(maskAuditorPhone('123')).toBeNull();
    expect(maskAuditorPhone(null)).toBeNull();
  });
});

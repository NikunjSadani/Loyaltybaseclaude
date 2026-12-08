/**
 * "MIS user + approve right" (owner decision 2026-12-07) — the access rules, end to end at the service layer:
 *  - an MIS user WITHOUT a grant is refused (403) on every approvals call; WITH a live grant it gets through;
 *  - a grant of tenant A never works in tenant B; a revoked grant stops the very next call;
 *  - inside the decision transaction the grant is read FOR SHARE (a revoke waits for in-flight decisions; a revoke that
 *    landed first refuses the write);
 *  - a revoke mid-import STOPS the import: remaining rows "Stopped — …", IMPORT audit stoppedReason;
 *  - only ACTIVE MIS users count (allow-list); a non-ACTIVE / removed / re-roled user's grant is turned off
 *    automatically (audited) and does NOT come back when the user is reactivated;
 *  - audit metadata carries actorRole + viaApproverGrant;
 *  - the grant never opens allocate / payments / setup / outlets / resend (route role metadata);
 *  - only head office / an assumed Gifsy admin manage grants; only ACTIVE MIS users of the same tenant can get one;
 *    every real change writes one audit row with the actor's role; a repeat is a no-op; the list says when it is cut.
 */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchAllocationController } from '../allocation/scratch-allocation.controller';
import { ScratchPayoutFileController, ScratchPayoutsController } from '../payouts/scratch-payouts.controller';
import { ScratchSetupController } from '../setup/scratch-setup.controller';
import { ScratchOutletsSetupController } from '../outlets/scratch-outlets.controller';
import { ScratchRedeemMiscController } from '../redeem/scratch-redeem.controller';
import { ScratchApprovalsController, ScratchCardDecisionController } from './scratch-approvals.controller';
import { APPROVALS_MIS_NO_GRANT_MESSAGE, ScratchApprovalsService } from './scratch-approvals.service';
import { ScratchApproversController } from './scratch-approvers.controller';
import { APPROVER_ENTITY, APPROVERS_LIST_MAX, APPROVERS_ROLE_MESSAGE, ScratchApproversService } from './scratch-approvers.service';
import { approverActorMeta, ApproverGrantMissingException, hasActiveApproverGrant, lockApproverGrant } from './approver-grant';

/* eslint-disable @typescript-eslint/no-explicit-any */

const A = 'tenantA';
const B = 'tenantB';
const u = (role: string, clientId = A, extra: Partial<JwtPayload> = {}): JwtPayload =>
  ({ sub: `u-${role}`, role, clientId, phone: '', name: role, ...extra }) as JwtPayload;
const MIS = (clientId = A) => u('MIS_USER', clientId);

interface Grant { clientId: string; userId: string; revokedAt: Date | null; revokedReason?: string | null }
interface UserRow { id: string; clientId: string; role: string; status: string; deletedAt: Date | null; name: string; phone: string }

/** A small in-memory prisma for the grant + user reads/writes; everything past the access check is a NotFound / stub. */
function fakePrisma(grants: Grant[], users: UserRow[]) {
  const matchUser = (w: any) => (x: UserRow) =>
    (w.id === undefined || (typeof w.id === 'string' ? x.id === w.id : w.id.in.includes(x.id))) &&
    (w.clientId === undefined || x.clientId === w.clientId) &&
    (w.role === undefined || x.role === w.role) &&
    (w.deletedAt === undefined || x.deletedAt === w.deletedAt);
  const live = (cid: string, uid: string) => grants.find((g) => g.clientId === cid && g.userId === uid && g.revokedAt === null);
  const p: any = {
    scratchApproverGrant: {
      findFirst: jest.fn(async ({ where }: any) => {
        const g = grants.find((x) => x.clientId === where.clientId && x.userId === where.userId && (!('revokedAt' in where) || x.revokedAt === null));
        return g ? { id: `g-${g.userId}`, grantedAt: new Date(), grantedById: 'u-CLIENT_ADMIN', revokedAt: g.revokedAt, revokedReason: g.revokedReason ?? null } : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        grants
          .filter((g) => g.clientId === where.clientId && (!('revokedAt' in where) || g.revokedAt === null) && (!where.userId || where.userId.in.includes(g.userId)))
          .map((g) => ({ userId: g.userId, grantedAt: new Date(), grantedById: 'u-CLIENT_ADMIN', revokedAt: g.revokedAt, revokedReason: g.revokedReason ?? null })),
      ),
    },
    user: {
      findFirst: jest.fn(async ({ where }: any) => users.find(matchUser(where)) ?? null),
      findMany: jest.fn(async ({ where, take }: any) => {
        if (where.OR) return users.filter((x) => where.id.in.includes(x.id) && (x.clientId === where.OR[0].clientId || x.role === 'GIFSY_ADMIN'));
        return users.filter(matchUser(where)).slice(0, take ?? Infinity);
      }),
      count: jest.fn(async ({ where }: any) => users.filter(matchUser(where)).length),
    },
    scratchCampaign: { findFirst: jest.fn(async () => null) },
    scratchCard: { findFirst: jest.fn(async () => null) },
    auditLog: { create: jest.fn(async () => ({ id: 'a1' })) },
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      const sql = strings.join('?');
      if (sql.includes('FOR SHARE')) return live(vals[0], vals[1]) ? [{ id: 'g' }] : [];
      if (sql.trim().startsWith('UPDATE') && sql.includes('"revokedById" = NULL')) {
        // the server's automatic revoke: [now, reason, clientId, userId]
        const g = live(vals[2], vals[3]);
        if (!g) return [];
        g.revokedAt = vals[0];
        g.revokedReason = vals[1];
        return [{ id: 'g' }];
      }
      return [{ id: 'g-new' }]; // head office's conditional grant / revoke (tests override per call)
    }),
  };
  p.$transaction = jest.fn(async (cb: any) => cb(p));
  return p;
}

const misRow = (clientId = A, over: Partial<UserRow> = {}): UserRow => ({
  id: 'u-MIS_USER', clientId, role: 'MIS_USER', status: 'ACTIVE', deletedAt: null, name: 'Meera', phone: '9876543210', ...over,
});
const hoRow: UserRow = { id: 'u-CLIENT_ADMIN', clientId: A, role: 'CLIENT_ADMIN', status: 'ACTIVE', deletedAt: null, name: 'Head', phone: '9000000000' };
const xlsx = { buffer: Buffer.from('x'), originalname: 'a.xlsx' } as Express.Multer.File;
const liveGrant = (): Grant => ({ clientId: A, userId: 'u-MIS_USER', revokedAt: null });

describe('approvals API — MIS user + approve right', () => {
  const calls = (svc: ScratchApprovalsService, user: JwtPayload) => [
    () => svc.list(user, 'k1', {}),
    () => svc.exportXlsx(user, 'k1', {}),
    () => svc.importPreview(user, 'k1', xlsx),
    () => svc.previewNotAppliedXlsx(user, 'k1', xlsx),
    () => svc.importNotAppliedXlsx(user, 'k1', 'imp1'),
    () => svc.importConfirm(user, 'k1', xlsx, 'f'.repeat(64), 'p1'),
    () => svc.decideOne(user, 'c1', 'APPROVED', undefined),
  ];

  it('MIS WITHOUT a grant: 403 on every approvals call (list, Excel download, preview, apply, card decision)', async () => {
    const svc = new ScratchApprovalsService(fakePrisma([], [misRow()]), {} as never);
    for (const call of calls(svc, MIS())) await expect(call()).rejects.toThrow(new ForbiddenException(APPROVALS_MIS_NO_GRANT_MESSAGE));
  });

  it('MIS WITH a live grant gets past the access check on every call (then the campaign / card / file is checked as for HO)', async () => {
    const p = fakePrisma([liveGrant()], [misRow()]);
    const svc = new ScratchApprovalsService(p, {} as never);
    for (const call of calls(svc, MIS())) {
      const err = await call().then(() => null, (e) => e);
      expect(err).not.toBeInstanceOf(ForbiddenException);
      expect(err).toBeInstanceOf(Error); // Not found / bad file — the same as head office would get here
    }
    // the card decision locks the grant row FOR SHARE inside its transaction, then looks the card up in the SAME tenant
    const shared = p.$queryRaw.mock.calls.filter((c: any[]) => c[0].join('?').includes('FOR SHARE'));
    expect(shared.length).toBeGreaterThan(0);
    expect(shared[0].slice(1)).toEqual([A, 'u-MIS_USER']);
    expect(p.scratchCard.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1', clientId: A } }));
  });

  it('revoke vs in-flight decision: the decision transaction reads the grant FOR SHARE; a revoke that landed first refuses the write', async () => {
    const grants = [liveGrant()];
    const p = fakePrisma(grants, [misRow()]);
    const svc = new ScratchApprovalsService(p, {} as never);
    // request-start check passes, then head office's revoke commits before the decision transaction starts
    p.$transaction.mockImplementationOnce(async (cb: any) => {
      grants[0].revokedAt = new Date();
      return cb(p);
    });
    await expect(svc.decideOne(MIS(), 'c1', 'APPROVED', undefined)).rejects.toBeInstanceOf(ApproverGrantMissingException);
    expect(p.scratchCard.findFirst).not.toHaveBeenCalled(); // nothing read / written after the lock refused
    // the lock query itself (what makes the revoke UPDATE wait for an in-flight decision)
    const tx = fakePrisma([liveGrant()], [misRow()]);
    await lockApproverGrant(tx, A, 'u-MIS_USER');
    const sql = tx.$queryRaw.mock.calls[0][0].join('?').replace(/\s+/g, ' ');
    expect(sql).toMatch(/SELECT id FROM scratch_approver_grants WHERE "clientId" = \? AND "userId" = \? AND "revokedAt" IS NULL FOR SHARE/);
  });

  it('a grant of tenant A never works for the same person id in tenant B', async () => {
    const svc = new ScratchApprovalsService(fakePrisma([liveGrant()], [misRow(A)]), {} as never);
    await expect(svc.list(MIS(B), 'k1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.decideOne(MIS(B), 'c1', 'APPROVED', undefined)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a revoked grant stops the very next call', async () => {
    const grants = [liveGrant()];
    const svc = new ScratchApprovalsService(fakePrisma(grants, [misRow()]), {} as never);
    await expect(svc.list(MIS(), 'k1', {})).rejects.toBeInstanceOf(NotFoundException); // allowed (campaign lookup)
    grants[0].revokedAt = new Date();
    await expect(svc.list(MIS(), 'k1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([
    [{ status: 'INACTIVE' }, 'USER_DEACTIVATED'],
    [{ status: 'SUSPENDED' }, 'USER_DEACTIVATED'],
    [{ status: 'PENDING_VERIFICATION' }, 'USER_DEACTIVATED'], // allow-list: only ACTIVE
    [{ deletedAt: new Date() }, 'USER_REMOVED'],
    [{ role: 'SALES_ISR' }, 'USER_NOT_MIS'],
    [{ clientId: B }, 'USER_NOT_MIS'],
  ] as [Partial<UserRow>, string][])('user %o: the grant is turned off automatically (%s, audited) and NOT revived later', async (over, reason) => {
    const grants = [liveGrant()];
    const users = [misRow(A, over)];
    const p = fakePrisma(grants, users);
    expect(await hasActiveApproverGrant(p, A, 'u-MIS_USER')).toBe(false);
    expect(grants[0]).toMatchObject({ revokedReason: reason });
    expect(p.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actorId: null, entityType: APPROVER_ENTITY, metadata: { clientId: A, automatic: true, reason } }),
    });
    // Gifsy reactivates / re-roles the user back: the right does NOT come back on its own
    users[0] = misRow();
    expect(await hasActiveApproverGrant(p, A, 'u-MIS_USER')).toBe(false);
  });

  it('an ACTIVE MIS user of this tenant with a live grant passes; nothing is revoked', async () => {
    const p = fakePrisma([liveGrant()], [misRow()]);
    expect(await hasActiveApproverGrant(p, A, 'u-MIS_USER')).toBe(true);
    expect(p.auditLog.create).not.toHaveBeenCalled();
  });

  it('a grant turned off DURING an Excel import STOPS it: this + later parts are "Stopped — …" (no "upload again"), IMPORT audit stoppedReason', async () => {
    const grants = [liveGrant()];
    const p = fakePrisma(grants, [misRow()]);
    p.scratchApprovalImport = { create: jest.fn(async () => ({ id: 'imp1' })), update: jest.fn(async () => ({})) };
    const svc = new ScratchApprovalsService(p, {} as never);
    const row = (n: number) => ({ rowNumber: n + 1, cardId: `c${n}`, cardNumber: `PL-${n}`, redemptionId: `r${n}`, ref: `SC-${n}`, decision: 'APPROVED', remark: null, amountPaise: 100n });
    (svc as any).classify = async () => ({ apply: [row(1), row(2), row(3)], skipped: [], noDecision: [] });
    svc.importPartSize = 1;
    const apply = jest.fn(async (_tx: unknown, _u: unknown, _cid: unknown, _c: unknown, ds: { cardId: string; redemptionId: string; decision: string }[]) => {
      grants[0].revokedAt = new Date(); // head office turns the right off after the first part
      return { applied: ds.map((d) => ({ ...d, amountPaise: 100n, cardNumber: 'x' })), lost: [], queued: [], redemptions: new Map() };
    });
    (svc as any).applyDecisions = apply;
    const out = await (svc as any).applyImport(MIS(), A, { id: 'k1', code: 'DIW', name: 'D', settings: {} }, { rows: [], rowsInFile: 3, sha256: 'f'.repeat(64) }, 'a.xlsx');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(out.approved).toBe(1);
    expect(out.stoppedReason).toBe('APPROVER_GRANT_REVOKED');
    expect(out.partsFailed).toBe(2);
    expect(out.skipped.map((s: any) => s.cardNumber)).toEqual(['PL-2', 'PL-3']);
    for (const s of out.skipped) {
      expect(s.reason).toMatch(/^Stopped — your approve right was turned off by head office while this file was applied\. Parts 1–1 of 3 were applied before that/);
      expect(s.reason).not.toMatch(/upload/i);
    }
    expect(out.partsNote).toMatch(/^Stopped — your approve right was turned off/);
    const importAudit = p.auditLog.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.action === 'IMPORT');
    expect(importAudit.newValues).toMatchObject({ stoppedReason: 'APPROVER_GRANT_REVOKED', approved: 1 });
    expect(importAudit.metadata).toMatchObject({ actorRole: 'MIS_USER', viaApproverGrant: true });
  });

  it('audit metadata: actorRole always, viaApproverGrant only for a granted MIS user', () => {
    expect(approverActorMeta({ role: 'MIS_USER' })).toEqual({ actorRole: 'MIS_USER', viaApproverGrant: true });
    expect(approverActorMeta({ role: 'CLIENT_ADMIN' })).toEqual({ actorRole: 'CLIENT_ADMIN' });
    expect(approverActorMeta({ role: 'GIFSY_ADMIN' })).toEqual({ actorRole: 'GIFSY_ADMIN' });
  });

  it('route roles: every approvals route admits MIS_USER (the service then requires the grant)', () => {
    const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as Record<string, object>)[name]) ?? [];
    for (const n of ['list', 'export', 'preview', 'previewNotApplied', 'confirm', 'importNotApplied']) {
      expect(roles(ScratchApprovalsController.prototype, n)).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    }
    for (const n of ['approve', 'reject']) expect(roles(ScratchCardDecisionController.prototype, n)).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
  });

  it('the grant opens NOTHING else: allocate / retrieve, payments, setup, outlet list, resend never admit MIS_USER', () => {
    const rolesOf = (cls: any, name?: string): string[] =>
      (name ? Reflect.getMetadata(ROLES_KEY, cls.prototype[name]) : undefined) ?? Reflect.getMetadata(ROLES_KEY, cls) ?? [];
    const methods = (cls: any) => Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor');
    for (const n of ['allocate', 'previewRetrieval', 'retrieve']) expect(rolesOf(ScratchAllocationController, n)).not.toContain('MIS_USER');
    for (const cls of [ScratchPayoutsController, ScratchPayoutFileController, ScratchSetupController, ScratchOutletsSetupController]) {
      for (const n of methods(cls)) {
        const r = rolesOf(cls, n);
        expect(r.length).toBeGreaterThan(0);
        expect(r).not.toContain('MIS_USER');
      }
    }
    expect(rolesOf(ScratchRedeemMiscController, 'resend')).not.toContain('MIS_USER');
  });
});

describe('Approver access screen — who may grant, and to whom', () => {
  const svcOf = (p: any) => new ScratchApproversService(p);

  it('route roles: head office + Gifsy only', () => {
    for (const n of ['list', 'set']) {
      expect(Reflect.getMetadata(ROLES_KEY, (ScratchApproversController.prototype as any)[n])).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN']);
    }
  });

  it.each([['MIS_USER'], ['SALES_ASM'], ['GIFSY_STAFF']])('%s cannot list or change grants (403)', async (role) => {
    const svc = svcOf(fakePrisma([], [misRow()]));
    await expect(svc.list(u(role))).rejects.toThrow(new ForbiddenException(APPROVERS_ROLE_MESSAGE));
    await expect(svc.set(u(role), 'u-MIS_USER', true)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an UN-assumed Gifsy admin is refused; an assumed one may', async () => {
    const p = fakePrisma([], [misRow()]);
    await expect(svcOf(p).list(u('GIFSY_ADMIN'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svcOf(p).list(u('GIFSY_ADMIN', A, { assumed: true }))).resolves.toBeDefined();
  });

  it('lists only this tenant’s MIS users, mobile masked, with the switch state + total / truncated', async () => {
    const p = fakePrisma([liveGrant()], [misRow(), { ...misRow(B), id: 'u-other' }, hoRow]);
    const out = await svcOf(p).list(u('CLIENT_ADMIN'));
    const misQuery = p.user.findMany.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.where.role === 'MIS_USER');
    expect(misQuery.where).toEqual({ clientId: A, role: 'MIS_USER', deletedAt: null });
    expect(misQuery.take).toBe(APPROVERS_LIST_MAX);
    expect(out).toMatchObject({ total: 1, truncated: false });
    expect(out.users).toEqual([
      expect.objectContaining({ userId: 'u-MIS_USER', name: 'Meera', mobileMasked: '••••3210', active: true, canApprove: true, grantedBy: 'Head', autoRevokedNote: null }),
    ]);
    expect(JSON.stringify(out)).not.toContain('9876543210');
  });

  it('loading the list turns off the grant of a deactivated MIS user and shows why on their row', async () => {
    const grants = [liveGrant()];
    const p = fakePrisma(grants, [misRow(A, { status: 'INACTIVE' })]);
    const out = await svcOf(p).list(u('CLIENT_ADMIN'));
    expect(grants[0].revokedReason).toBe('USER_DEACTIVATED');
    expect(out.users[0]).toMatchObject({ active: false, canApprove: false, autoRevokedNote: 'Turned off automatically: user was deactivated' });
  });

  it('more MIS users than the list shows ⇒ truncated + total (never cut silently)', async () => {
    const many = Array.from({ length: APPROVERS_LIST_MAX + 2 }, (_, i) => misRow(A, { id: `m${i}`, name: `M${String(i).padStart(4, '0')}` }));
    const out = await svcOf(fakePrisma([], many)).list(u('CLIENT_ADMIN'));
    expect(out).toMatchObject({ total: APPROVERS_LIST_MAX + 2, truncated: true });
    expect(out.users).toHaveLength(APPROVERS_LIST_MAX);
  });

  it('only an MIS user of THIS tenant can be granted (another tenant’s / head office / unknown ⇒ 404); nothing is written', async () => {
    const p = fakePrisma([], [misRow(B), hoRow]);
    await expect(svcOf(p).set(u('CLIENT_ADMIN'), 'u-MIS_USER', true)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svcOf(p).set(u('CLIENT_ADMIN'), 'u-CLIENT_ADMIN', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(p.$transaction).not.toHaveBeenCalled();
    expect(p.auditLog.create).not.toHaveBeenCalled();
  });

  it.each(['INACTIVE', 'SUSPENDED', 'PENDING_VERIFICATION'])('a %s MIS user cannot be granted (400, allow-list) but can still be revoked', async (status) => {
    const p = fakePrisma([], [misRow(A, { status })]);
    await expect(svcOf(p).set(u('CLIENT_ADMIN'), 'u-MIS_USER', true)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svcOf(p).set(u('CLIENT_ADMIN'), 'u-MIS_USER', false)).resolves.toMatchObject({ changed: true });
  });

  it('grant / revoke write ONE audit row each (actor, actor role, target, on/off); a repeat changes nothing', async () => {
    const p = fakePrisma([], [misRow(), hoRow]);
    const res = await svcOf(p).set(u('CLIENT_ADMIN'), 'u-MIS_USER', true);
    expect(res.changed).toBe(true);
    expect(res.message).toMatch(/can now approve/);
    expect(p.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: 'u-CLIENT_ADMIN',
        targetUserId: 'u-MIS_USER',
        action: 'UPDATE',
        entityType: APPROVER_ENTITY,
        newValues: { canApproveScratchCards: true },
        metadata: { clientId: A, actorRole: 'CLIENT_ADMIN', assumed: false },
      }),
    });
    // the conditional write is scoped to this tenant + this user
    const sql = p.$queryRaw.mock.calls[0];
    expect(sql.slice(1)).toEqual(expect.arrayContaining([A, 'u-MIS_USER', 'u-CLIENT_ADMIN']));

    p.auditLog.create.mockClear();
    p.$queryRaw.mockResolvedValueOnce([]); // already on ⇒ the conditional statement touches no row
    const again = await svcOf(p).set(u('GIFSY_ADMIN', A, { assumed: true }), 'u-MIS_USER', true);
    expect(again.changed).toBe(false);
    expect(p.auditLog.create).not.toHaveBeenCalled();

    const off = await svcOf(p).set(u('GIFSY_ADMIN', A, { assumed: true }), 'u-MIS_USER', false);
    expect(off.changed).toBe(true);
    expect(off.message).toMatch(/Decisions already made stay as they are/);
    expect(p.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ newValues: { canApproveScratchCards: false }, metadata: { clientId: A, actorRole: 'GIFSY_ADMIN', assumed: true } }),
    });
  });
});

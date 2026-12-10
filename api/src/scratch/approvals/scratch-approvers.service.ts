/**
 * Scratch cards — the "Approver access" screen (owner decision 2026-12-07: "MIS user + approve right"). TENANT-SCOPED.
 *
 *   GET /scratch/approvers                 this tenant's MIS users + whether each "Can approve scratch cards"
 *   PUT /scratch/approvers/:userId         { canApprove: boolean } — turn the right on / off for one MIS user
 *
 * Who manages: head office (CLIENT_ADMIN) of the tenant and an ASSUMED GIFSY_ADMIN — nobody else (MIS can't grant
 * themselves). Any number of MIS users may hold the right. Only an ACTIVE MIS_USER of the SAME tenant can be given it
 * (a user of another tenant is "not found"; a non-ACTIVE one is refused). MIS users are created by Gifsy in User
 * Accounts — this screen never creates a user.
 * Every real change writes one AuditLog row (actor, actor role, target user, on/off). A no-op (already on / already off)
 * changes nothing and writes nothing. Loading the list also turns off (automatically, audited) any live grant whose
 * user is no longer an ACTIVE MIS user here, and shows why on that person's row (approver-grant.ts — no dormant revival).
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { maskMobile } from '../redeem/redeem.rules';
import {
  APPROVER_ENTITY,
  APPROVER_GRANT_ROLE,
  AUTO_REVOKE_TEXT,
  autoRevokeGrant,
  GRANT_ALLOWED_STATUS,
  ineligibility,
  type AutoRevokeReason,
} from './approver-grant';

export { APPROVER_ENTITY };
export const APPROVERS_ROLE_MESSAGE = 'Only head office (client admin) or Gifsy can choose who may approve scratch cards.';
/** The list shows at most this many MIS users; `total` + `truncated` say when there are more (never cut silently). */
export const APPROVERS_LIST_MAX = 1000;

export interface ScratchApproverRow {
  userId: string;
  name: string;
  mobileMasked: string;
  /** status === ACTIVE (only ACTIVE users can sign in and be allowed to approve). */
  active: boolean;
  status: string;
  canApprove: boolean;
  grantedAt: string | null;
  grantedBy: string | null;
  /** When the right was turned off automatically by the server (user deactivated …): the plain reason; else null. */
  autoRevokedNote: string | null;
}

const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 };

@Injectable()
export class ScratchApproversService {
  constructor(private readonly prisma: PrismaService) {}

  /** HO (CLIENT_ADMIN) or an ASSUMED GIFSY_ADMIN; tenant = JWT clientId only. */
  private clientOf(user: JwtPayload): string {
    const ho = user.role === 'CLIENT_ADMIN';
    const gifsy = user.role === 'GIFSY_ADMIN' && user.assumed === true;
    if (!(ho || gifsy) || !user.clientId) throw new ForbiddenException(APPROVERS_ROLE_MESSAGE);
    return user.clientId;
  }

  private async granterNames(clientId: string, ids: string[]): Promise<Map<string, string>> {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (!uniq.length) return new Map();
    // Granters are this tenant's head office or a Gifsy admin — never another tenant's staff.
    const users = await this.prisma.user.findMany({
      where: { id: { in: uniq }, OR: [{ clientId }, { role: 'GIFSY_ADMIN' }] },
      select: { id: true, name: true, clientId: true },
    });
    return new Map(users.map((u) => [u.id, u.clientId === clientId ? u.name || 'Head office' : `Gifsy (${u.name || 'admin'})`]));
  }

  /** Turn off (audited) every live grant of this tenant whose user is no longer an ACTIVE MIS user here. */
  private async sweepIneligible(clientId: string): Promise<void> {
    const live = await this.prisma.scratchApproverGrant.findMany({ where: { clientId, revokedAt: null }, select: { userId: true } });
    if (!live.length) return;
    const users = await this.prisma.user.findMany({
      where: { id: { in: live.map((g) => g.userId) } },
      select: { id: true, clientId: true, role: true, status: true, deletedAt: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    for (const g of live) {
      const u = byId.get(g.userId) ?? null;
      const why = ineligibility(u, clientId);
      if (why) await autoRevokeGrant(this.prisma, clientId, g.userId, why, u != null);
    }
  }

  async list(user: JwtPayload): Promise<{ users: ScratchApproverRow[]; total: number; truncated: boolean }> {
    const clientId = this.clientOf(user);
    await this.sweepIneligible(clientId);
    const where = { clientId, role: APPROVER_GRANT_ROLE, deletedAt: null } as const;
    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: { id: true, name: true, phone: true, status: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: APPROVERS_LIST_MAX,
      }),
      this.prisma.user.count({ where }),
    ]);
    const grants = users.length
      ? await this.prisma.scratchApproverGrant.findMany({
          where: { clientId, userId: { in: users.map((u) => u.id) } },
          select: { userId: true, grantedAt: true, grantedById: true, revokedAt: true, revokedReason: true },
        })
      : [];
    const byUser = new Map(grants.map((g) => [g.userId, g]));
    const names = await this.granterNames(clientId, grants.filter((g) => g.revokedAt == null).map((g) => g.grantedById));
    return {
      total,
      truncated: total > users.length,
      users: users.map((u) => {
        const g = byUser.get(u.id);
        const live = g != null && g.revokedAt == null;
        const auto = g && g.revokedAt != null && g.revokedReason ? (AUTO_REVOKE_TEXT[g.revokedReason as AutoRevokeReason] ?? 'Turned off automatically') : null;
        return {
          userId: u.id,
          name: u.name || 'No name',
          mobileMasked: u.phone ? maskMobile(u.phone) : '—',
          active: u.status === GRANT_ALLOWED_STATUS,
          status: u.status,
          canApprove: live,
          grantedAt: live ? g!.grantedAt.toISOString() : null,
          grantedBy: live ? (names.get(g!.grantedById) ?? 'Unknown person') : null,
          autoRevokedNote: live ? null : auto,
        };
      }),
    };
  }

  async set(user: JwtPayload, targetUserId: string, canApprove: boolean): Promise<{ user: ScratchApproverRow; changed: boolean; message: string }> {
    const clientId = this.clientOf(user);
    if (typeof canApprove !== 'boolean') throw new BadRequestException('Say whether this person can approve (true or false).');
    // The target must be an MIS user of THIS tenant (another tenant's user, a deleted user or any other role ⇒ not found).
    const target = await this.prisma.user.findFirst({
      where: { id: targetUserId, clientId, role: APPROVER_GRANT_ROLE, deletedAt: null },
      select: { id: true, name: true, phone: true, status: true },
    });
    if (!target) throw new NotFoundException('That MIS user was not found in this brand. Only MIS users of this brand can be allowed to approve.');
    if (canApprove && target.status !== GRANT_ALLOWED_STATUS) {
      throw new BadRequestException(`${target.name || 'This user'} is not active — ask Gifsy to reactivate them in User Accounts first.`);
    }

    const now = new Date();
    const changed = await this.prisma.$transaction(async (tx) => {
      // One atomic statement per direction, conditional on the current state: two admins toggling the same person at
      // once ⇒ exactly one changes it (and writes the audit row); the other is a no-op. No row exists ⇒ "off".
      // The revoke UPDATE waits for any approvals decision holding the grant row FOR SHARE (approver-grant.ts), so once
      // this returns no later decision by that MIS user can land.
      const hit = canApprove
        ? await tx.$queryRaw<{ id: string }[]>`
            INSERT INTO scratch_approver_grants (id, "clientId", "userId", "grantedById", "grantedAt")
            VALUES (${randomUUID()}, ${clientId}, ${target.id}, ${user.sub}, ${now})
            ON CONFLICT ("clientId", "userId") DO UPDATE
              SET "grantedById" = EXCLUDED."grantedById", "grantedAt" = EXCLUDED."grantedAt", "revokedAt" = NULL, "revokedById" = NULL, "revokedReason" = NULL
              WHERE scratch_approver_grants."revokedAt" IS NOT NULL
            RETURNING id`
        : await tx.$queryRaw<{ id: string }[]>`
            UPDATE scratch_approver_grants SET "revokedAt" = ${now}, "revokedById" = ${user.sub}, "revokedReason" = NULL
            WHERE "clientId" = ${clientId} AND "userId" = ${target.id} AND "revokedAt" IS NULL
            RETURNING id`;
      if (hit.length === 0) return false;
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          targetUserId: target.id,
          action: 'UPDATE',
          entityType: APPROVER_ENTITY,
          entityId: target.id,
          oldValues: { canApproveScratchCards: !canApprove },
          newValues: { canApproveScratchCards: canApprove },
          metadata: { clientId, actorRole: user.role, assumed: user.assumed === true },
        },
      });
      return true;
    }, TX_OPTS);

    const g = await this.prisma.scratchApproverGrant.findFirst({
      where: { clientId, userId: target.id },
      select: { grantedAt: true, grantedById: true, revokedAt: true, revokedReason: true },
    });
    const live = g != null && g.revokedAt == null;
    const names = live ? await this.granterNames(clientId, [g!.grantedById]) : new Map<string, string>();
    const name = target.name || 'This MIS user';
    const message = !changed
      ? canApprove
        ? `${name} could already approve scratch cards — nothing changed.`
        : `${name} could not approve scratch cards — nothing changed.`
      : canApprove
        ? `${name} can now approve scratch cards (Approvals, card by card and with Excel). Everything else stays view-only.`
        : `${name} can no longer approve scratch cards. Decisions already made stay as they are.`;
    return {
      user: {
        userId: target.id,
        name: target.name || 'No name',
        mobileMasked: target.phone ? maskMobile(target.phone) : '—',
        active: target.status === GRANT_ALLOWED_STATUS,
        status: target.status,
        canApprove: live,
        grantedAt: live ? g!.grantedAt.toISOString() : null,
        grantedBy: live ? (names.get(g!.grantedById) ?? 'Unknown person') : null,
        autoRevokedNote: !live && g?.revokedReason ? (AUTO_REVOKE_TEXT[g.revokedReason as AutoRevokeReason] ?? 'Turned off automatically') : null,
      },
      changed,
      message,
    };
  }
}

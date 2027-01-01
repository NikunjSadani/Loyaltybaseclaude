/**
 * The "Auditor access" screen — who is a Visibility Auditor (MIS_USER + grant) for this tenant. Mirrors the scratch
 * "Approver access" service (scratch-approvers.service.ts). Campaign tenants only (VisibilityAuditGate.forGrants).
 *
 *   GET    /v1/visibility/audit/grants           grants (live + turned off) + eligible active MIS users
 *   POST   /v1/visibility/audit/grants           { userId } — give access (an ACTIVE MIS_USER of THIS tenant only)
 *   DELETE /v1/visibility/audit/grants/:userId   { reason? } — turn access off
 *
 * Managers: head office (CLIENT_ADMIN) + an assumed GIFSY_ADMIN. MIS users can never grant themselves.
 * Every real change writes one AuditLog row (actor, actor role, target, on/off). Loading the list first turns off
 * (automatically, audited) any live grant whose user is no longer an ACTIVE MIS user here (no dormant revival).
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  ActorRef,
  AUDITOR_AUTO_REVOKE_TEXT,
  AUDITOR_GRANT_ALREADY_MESSAGE,
  AUDITOR_GRANT_ENTITY,
  AUDITOR_GRANT_NOT_FOUND_MESSAGE,
  AUDITOR_GRANT_NOT_MIS_MESSAGE,
  AUDITOR_GRANT_ROLE,
  AuditorAutoRevokeReason,
  AuditorGrantListResponse,
  AuditorGrantResponse,
  AuditorGrantRow,
} from './campaigns.contract';
import { VisibilityAuditGate } from './audit-gate';
import {
  AUDITOR_GRANT_ALLOWED_STATUS,
  AUDITOR_USER_STATE,
  auditorIneligibility,
  autoRevokeAuditorGrant,
} from './auditor-grant';

const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000, maxWait: 10_000 };

/**
 * A phone as the Auditor access screen may see it: the last 4 digits only ("XXXXXX3210") — enough to pick a person,
 * never the full number (PII). Fewer than 4 digits / none → null.
 */
export function maskAuditorPhone(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? `XXXXXX${digits.slice(-4)}` : null;
}

interface GrantRec {
  userId: string;
  grantedAt: Date;
  grantedById: string;
  revokedAt: Date | null;
  revokedById: string | null;
  revokedReason: string | null;
}

@Injectable()
export class VisibilityAuditGrantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: VisibilityAuditGate,
  ) {}

  /** Turn off (audited) every live grant of this tenant whose user is no longer an ACTIVE MIS user here. */
  private async sweepIneligible(clientId: string): Promise<void> {
    const live = await this.prisma.visibilityAuditorGrant.findMany({ where: { clientId, revokedAt: null }, select: { userId: true } });
    if (!live.length) return;
    const users = await this.prisma.user.findMany({ where: { id: { in: live.map((g) => g.userId) } }, select: AUDITOR_USER_STATE });
    const byId = new Map(users.map((u) => [u.id, u]));
    for (const g of live) {
      const u = byId.get(g.userId) ?? null;
      const why = auditorIneligibility(u, clientId);
      if (why) await autoRevokeAuditorGrant(this.prisma, clientId, g.userId, why, u != null);
    }
  }

  private async actors(ids: Array<string | null | undefined>): Promise<Map<string, ActorRef>> {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    if (!uniq.length) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: uniq } }, select: { id: true, name: true, role: true } });
    return new Map(users.map((u) => [u.id, { id: u.id, name: u.name ?? null, role: u.role ?? null }]));
  }

  private toRow(
    g: GrantRec,
    u: { id: string; name: string | null; phone: string | null; email: string | null; clientId: string; role: string; status: string; deletedAt: Date | null } | null,
    clientId: string,
    actors: Map<string, ActorRef>,
  ): AuditorGrantRow {
    const live = g.revokedAt == null;
    const eligible = auditorIneligibility(u, clientId) === null;
    const revokedBy = g.revokedById ? (actors.get(g.revokedById) ?? { id: g.revokedById, name: null, role: null }) : null;
    const reason = (g.revokedReason as AuditorAutoRevokeReason | null) ?? null;
    return {
      userId: g.userId,
      name: u?.name ?? null,
      phone: maskAuditorPhone(u?.phone),
      email: u?.email ?? null,
      active: live && eligible,
      grantedAt: g.grantedAt.toISOString(),
      grantedBy: actors.get(g.grantedById) ?? { id: g.grantedById, name: null, role: null },
      revokedAt: g.revokedAt ? g.revokedAt.toISOString() : null,
      revokedBy,
      revokedReason: reason,
      revokedText: live
        ? null
        : reason
          ? (AUDITOR_AUTO_REVOKE_TEXT[reason] ?? 'Turned off automatically')
          : `Turned off by ${revokedBy?.name ?? 'an unknown person'}`,
    };
  }

  async list(user: JwtPayload): Promise<AuditorGrantListResponse> {
    const { clientId } = await this.gate.forGrants(user);
    await this.sweepIneligible(clientId);
    const grants = await this.prisma.visibilityAuditorGrant.findMany({
      where: { clientId },
      select: { userId: true, grantedAt: true, grantedById: true, revokedAt: true, revokedById: true, revokedReason: true },
      orderBy: [{ grantedAt: 'desc' }, { userId: 'asc' }],
    });
    const grantUsers = grants.length
      ? await this.prisma.user.findMany({
          where: { id: { in: grants.map((g) => g.userId) } },
          select: { ...AUDITOR_USER_STATE, name: true, phone: true, email: true },
        })
      : [];
    const byId = new Map(grantUsers.map((u) => [u.id, u]));
    const actors = await this.actors(grants.flatMap((g) => [g.grantedById, g.revokedById]));
    const liveIds = new Set(grants.filter((g) => g.revokedAt == null).map((g) => g.userId));
    const mis = await this.prisma.user.findMany({
      where: { clientId, role: AUDITOR_GRANT_ROLE, status: AUDITOR_GRANT_ALLOWED_STATUS, deletedAt: null },
      select: { id: true, name: true, phone: true, email: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return {
      grants: grants.map((g) => this.toRow(g, byId.get(g.userId) ?? null, clientId, actors)),
      eligibleUsers: mis
        .filter((u) => !liveIds.has(u.id))
        .map((u) => ({ userId: u.id, name: u.name ?? null, phone: maskAuditorPhone(u.phone), email: u.email ?? null })),
    };
  }

  async grant(user: JwtPayload, targetUserId: string): Promise<AuditorGrantResponse> {
    const { clientId } = await this.gate.forGrants(user);
    if (typeof targetUserId !== 'string' || !targetUserId.trim()) throw new BadRequestException(AUDITOR_GRANT_NOT_MIS_MESSAGE);
    // Allow-list: an ACTIVE, not-deleted MIS_USER of THIS tenant. Anyone else (another tenant, another role, inactive,
    // removed, unknown id) → the same explicit refusal.
    const target = await this.prisma.user.findFirst({
      where: { id: targetUserId, clientId, role: AUDITOR_GRANT_ROLE, deletedAt: null },
      select: { ...AUDITOR_USER_STATE, name: true, phone: true, email: true },
    });
    if (!target || target.status !== AUDITOR_GRANT_ALLOWED_STATUS) throw new BadRequestException(AUDITOR_GRANT_NOT_MIS_MESSAGE);

    const now = new Date();
    const changed = await this.prisma.$transaction(async (tx) => {
      // One atomic statement, conditional on the current state: two admins granting at once ⇒ exactly one writes.
      const hit = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO visibility_auditor_grants (id, "clientId", "userId", "grantedById", "grantedAt")
        VALUES (${randomUUID()}, ${clientId}, ${target.id}, ${user.sub}, ${now})
        ON CONFLICT ("clientId", "userId") DO UPDATE
          SET "grantedById" = EXCLUDED."grantedById", "grantedAt" = EXCLUDED."grantedAt", "revokedAt" = NULL, "revokedById" = NULL, "revokedReason" = NULL
          WHERE visibility_auditor_grants."revokedAt" IS NOT NULL
        RETURNING id`;
      if (hit.length === 0) return false;
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          targetUserId: target.id,
          action: 'UPDATE',
          entityType: AUDITOR_GRANT_ENTITY,
          entityId: target.id,
          oldValues: { visibilityAuditor: false },
          newValues: { visibilityAuditor: true },
          metadata: { clientId, actorRole: user.role, assumed: user.assumed === true },
        },
      });
      return true;
    }, TX_OPTS);
    if (!changed) throw new ConflictException(AUDITOR_GRANT_ALREADY_MESSAGE);
    return { grant: await this.rowFor(clientId, target.id) };
  }

  async revoke(user: JwtPayload, targetUserId: string, reason?: string): Promise<AuditorGrantResponse> {
    const { clientId } = await this.gate.forGrants(user);
    const note = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    const targetExists =
      (await this.prisma.user.findFirst({ where: { id: targetUserId, clientId }, select: { id: true } })) != null;
    const now = new Date();
    const changed = await this.prisma.$transaction(async (tx) => {
      // Waits for any auditor decision holding the grant row FOR SHARE (auditor-grant.ts): once this returns, no later
      // decision by that auditor can land.
      const hit = await tx.$queryRaw<{ id: string }[]>`
        UPDATE visibility_auditor_grants SET "revokedAt" = ${now}, "revokedById" = ${user.sub}, "revokedReason" = NULL
        WHERE "clientId" = ${clientId} AND "userId" = ${targetUserId} AND "revokedAt" IS NULL
        RETURNING id`;
      if (hit.length === 0) return false;
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          ...(targetExists ? { targetUserId } : {}),
          action: 'UPDATE',
          entityType: AUDITOR_GRANT_ENTITY,
          entityId: targetUserId,
          oldValues: { visibilityAuditor: true },
          newValues: { visibilityAuditor: false },
          metadata: { clientId, actorRole: user.role, assumed: user.assumed === true, ...(note ? { reason: note } : {}) },
        },
      });
      return true;
    }, TX_OPTS);
    if (!changed) throw new NotFoundException(AUDITOR_GRANT_NOT_FOUND_MESSAGE);
    return { grant: await this.rowFor(clientId, targetUserId) };
  }

  private async rowFor(clientId: string, userId: string): Promise<AuditorGrantRow> {
    const g = await this.prisma.visibilityAuditorGrant.findFirst({
      where: { clientId, userId },
      select: { userId: true, grantedAt: true, grantedById: true, revokedAt: true, revokedById: true, revokedReason: true },
    });
    if (!g) throw new NotFoundException(AUDITOR_GRANT_NOT_FOUND_MESSAGE);
    const u = await this.prisma.user.findFirst({
      where: { id: userId },
      select: { ...AUDITOR_USER_STATE, name: true, phone: true, email: true },
    });
    const actors = await this.actors([g.grantedById, g.revokedById]);
    return this.toRow(g, u, clientId, actors);
  }
}

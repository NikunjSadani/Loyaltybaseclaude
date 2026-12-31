/**
 * Visibility campaigns — "Visibility Auditor" = MIS_USER + a per-tenant grant (VISIBILITY-CAMPAIGNS-DESIGN.md, owner
 * 2026-12-31). A copy of the scratch approver grant (api/src/scratch/approvals/approver-grant.ts) for the
 * `visibility_auditor_grants` table — same lifecycle, same rules:
 *
 * - Eligibility is an ALLOW-list: the user must be status ACTIVE, role MIS_USER, not deleted, in this tenant.
 * - No dormant revival: whenever a check finds a live grant whose user is no longer eligible, the grant is turned off
 *   AUTOMATICALLY (revokedAt + revokedReason, one audit row, actor null). Re-activating / re-roling the user later never
 *   brings it back — head office has to give access again.
 * - Revoke vs in-flight decision: inside a decision transaction the grant row is read `FOR SHARE` (lockAuditorGrant), so
 *   head office's revoke UPDATE waits for decisions already being written; once the revoke returns, no later auditor
 *   decision can land.
 */
import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  AUDITOR_GRANT_ENTITY,
  AUDITOR_GRANT_ROLE,
  AUDITOR_NO_GRANT_MESSAGE,
  type AuditorAutoRevokeReason,
} from './campaigns.contract';

type Db = PrismaService | Prisma.TransactionClient;

/** The only user status that can hold / be given a grant (allow-list). Login also requires ACTIVE. */
export const AUDITOR_GRANT_ALLOWED_STATUS = 'ACTIVE';

/** Thrown when an MIS user's auditor access is missing / was turned off. */
export class AuditorGrantMissingException extends ForbiddenException {
  constructor() {
    super(AUDITOR_NO_GRANT_MESSAGE);
  }
}

interface UserState {
  id: string;
  clientId: string | null;
  role: string;
  status: string;
  deletedAt: Date | null;
}

/** Why this user can't hold an auditor grant in `clientId` (null = eligible). Pure. */
export function auditorIneligibility(u: UserState | null, clientId: string): AuditorAutoRevokeReason | null {
  if (!u || u.deletedAt != null) return 'USER_REMOVED';
  if (u.clientId !== clientId || u.role !== AUDITOR_GRANT_ROLE) return 'USER_NOT_MIS';
  if (u.status !== AUDITOR_GRANT_ALLOWED_STATUS) return 'USER_DEACTIVATED';
  return null;
}

export const AUDITOR_USER_STATE = { id: true, clientId: true, role: true, status: true, deletedAt: true } as const;

/**
 * Turn a live grant off because its user is no longer eligible (conditional: only if still live). One audit row
 * (actor null = the server). Returns whether this call did it.
 */
export async function autoRevokeAuditorGrant(
  db: Db,
  clientId: string,
  userId: string,
  reason: AuditorAutoRevokeReason,
  userExists: boolean,
): Promise<boolean> {
  const now = new Date();
  const hit = await db.$queryRaw<{ id: string }[]>`
    UPDATE visibility_auditor_grants SET "revokedAt" = ${now}, "revokedById" = NULL, "revokedReason" = ${reason}
    WHERE "clientId" = ${clientId} AND "userId" = ${userId} AND "revokedAt" IS NULL
    RETURNING id`;
  if (hit.length === 0) return false;
  await db.auditLog.create({
    data: {
      actorId: null,
      ...(userExists ? { targetUserId: userId } : {}),
      action: 'UPDATE',
      entityType: AUDITOR_GRANT_ENTITY,
      entityId: userId,
      oldValues: { visibilityAuditor: true },
      newValues: { visibilityAuditor: false },
      metadata: { clientId, automatic: true, reason },
    },
  });
  return true;
}

/**
 * True only when (clientId, userId) has a live grant AND the user is an ACTIVE, not-deleted MIS_USER of that tenant.
 * A live grant whose user is no longer eligible is turned off automatically here (never revived later).
 * Not for use inside a decision transaction — use lockAuditorGrant there.
 */
export async function hasActiveAuditorGrant(db: Db, clientId: string, userId: string): Promise<boolean> {
  if (!clientId || !userId) return false;
  const grant = await db.visibilityAuditorGrant.findFirst({
    where: { clientId, userId, revokedAt: null },
    select: { id: true },
  });
  if (!grant) return false;
  const user = await db.user.findFirst({ where: { id: userId }, select: AUDITOR_USER_STATE });
  const why = auditorIneligibility(user, clientId);
  if (why === null) return true;
  await autoRevokeAuditorGrant(db, clientId, userId, why, user != null);
  return false;
}

/**
 * Inside a decision transaction: read the live grant row `FOR SHARE` (a concurrent revoke waits for this transaction)
 * and re-check the user. Throws AuditorGrantMissingException when there is no live grant / the user is no longer
 * eligible (no auto-revoke here: that write would wait on our own share lock — the request-start check does it).
 */
export async function lockAuditorGrant(tx: Prisma.TransactionClient, clientId: string, userId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM visibility_auditor_grants
    WHERE "clientId" = ${clientId} AND "userId" = ${userId} AND "revokedAt" IS NULL
    FOR SHARE`;
  if (rows.length === 0) throw new AuditorGrantMissingException();
  const user = await tx.user.findFirst({ where: { id: userId }, select: AUDITOR_USER_STATE });
  if (auditorIneligibility(user, clientId) !== null) throw new AuditorGrantMissingException();
}

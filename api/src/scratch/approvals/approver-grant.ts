/**
 * Scratch cards — "MIS user + approve right" (owner decision 2026-12-07). TENANT-SCOPED.
 *
 * An MIS_USER is read-only in the scratch portal. Head office (CLIENT_ADMIN) or an assumed Gifsy admin may allow any
 * number of named MIS users of THEIR tenant (one `scratch_approver_grants` row each, live while `revokedAt IS NULL`) to
 * use Approvals (card by card + the bulk Excel download / upload). Nothing else changes for them (no allocate, redeem,
 * payments, setup, outlets, resend …). The server is the truth: every approvals call re-reads the grant.
 *
 * Eligibility is an ALLOW-list: the user must be status ACTIVE, role MIS_USER, not deleted, in this tenant.
 *
 * No dormant revival (audit 2026-12-07 #4): the User model has no status-/role-change timestamp (only `updatedAt`,
 * which moves on every login), so "granted after the last change" can't be proven. Instead, whenever a check finds a
 * live grant whose user is no longer eligible, the grant is turned off AUTOMATICALLY (revokedAt + revokedReason, one
 * audit row, actor null). Gifsy reactivating / re-roling the user later therefore never brings it back — head office
 * has to turn it on again, and the Approver access screen says it was turned off automatically and why.
 *
 * Revoke vs in-flight decision (audit #1): inside a decision transaction the grant row is read `FOR SHARE`
 * (lockApproverGrant), so head office's revoke UPDATE waits for decisions already being written; once the revoke
 * returns, no later MIS decision can land.
 */
import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

/** The only role an approver grant can be given to / is honoured for. */
export const APPROVER_GRANT_ROLE = 'MIS_USER';
/** The only user status that can hold / be given a grant (allow-list). Login also requires ACTIVE. */
export const GRANT_ALLOWED_STATUS = 'ACTIVE';
export const APPROVER_ENTITY = 'ScratchApproverGrant';

export const APPROVALS_MIS_NO_GRANT_MESSAGE =
  'You are not allowed to approve scratch cards. Head office can turn on “Can approve scratch cards” for you on the Approver access screen.';

/** Thrown when an MIS user's approve right is missing / was turned off — the import loop stops on it (audit #2). */
export class ApproverGrantMissingException extends ForbiddenException {
  constructor() {
    super(APPROVALS_MIS_NO_GRANT_MESSAGE);
  }
}

export type AutoRevokeReason = 'USER_DEACTIVATED' | 'USER_REMOVED' | 'USER_NOT_MIS';
export const AUTO_REVOKE_TEXT: Record<AutoRevokeReason, string> = {
  USER_DEACTIVATED: 'Turned off automatically: user was deactivated',
  USER_REMOVED: 'Turned off automatically: user was removed',
  USER_NOT_MIS: 'Turned off automatically: user is no longer an MIS user',
};

interface UserState {
  id: string;
  clientId: string;
  role: string;
  status: string;
  deletedAt: Date | null;
}

/** Why this user can't hold a grant in `clientId` (null = eligible). Pure. */
export function ineligibility(u: UserState | null, clientId: string): AutoRevokeReason | null {
  if (!u || u.deletedAt != null) return 'USER_REMOVED';
  if (u.clientId !== clientId || u.role !== APPROVER_GRANT_ROLE) return 'USER_NOT_MIS';
  if (u.status !== GRANT_ALLOWED_STATUS) return 'USER_DEACTIVATED';
  return null;
}

const USER_STATE = { id: true, clientId: true, role: true, status: true, deletedAt: true } as const;

/**
 * Turn a live grant off because its user is no longer eligible (conditional: only if still live). One audit row
 * (actor null = the server). Returns whether this call did it.
 */
export async function autoRevokeGrant(db: Db, clientId: string, userId: string, reason: AutoRevokeReason, userExists: boolean): Promise<boolean> {
  const now = new Date();
  const hit = await db.$queryRaw<{ id: string }[]>`
    UPDATE scratch_approver_grants SET "revokedAt" = ${now}, "revokedById" = NULL, "revokedReason" = ${reason}
    WHERE "clientId" = ${clientId} AND "userId" = ${userId} AND "revokedAt" IS NULL
    RETURNING id`;
  if (hit.length === 0) return false;
  await db.auditLog.create({
    data: {
      actorId: null,
      ...(userExists ? { targetUserId: userId } : {}),
      action: 'UPDATE',
      entityType: APPROVER_ENTITY,
      entityId: userId,
      oldValues: { canApproveScratchCards: true },
      newValues: { canApproveScratchCards: false },
      metadata: { clientId, automatic: true, reason },
    },
  });
  return true;
}

/**
 * True only when (clientId, userId) has a live grant AND the user is an ACTIVE, not-deleted MIS_USER of that tenant.
 * A live grant whose user is no longer eligible is turned off automatically here (never revived later).
 * Not for use inside a decision transaction — use lockApproverGrant there.
 */
export async function hasActiveApproverGrant(db: Db, clientId: string, userId: string): Promise<boolean> {
  if (!clientId || !userId) return false;
  const grant = await db.scratchApproverGrant.findFirst({ where: { clientId, userId, revokedAt: null }, select: { id: true } });
  if (!grant) return false;
  const user = await db.user.findFirst({ where: { id: userId }, select: USER_STATE });
  const why = ineligibility(user, clientId);
  if (why === null) return true;
  await autoRevokeGrant(db, clientId, userId, why, user != null);
  return false;
}

/**
 * Inside a decision transaction: read the live grant row `FOR SHARE` (a concurrent revoke waits for this transaction)
 * and re-check the user. Throws ApproverGrantMissingException when there is no live grant / the user is no longer
 * eligible (no auto-revoke here: that write would wait on our own share lock — the request-start check does it).
 */
export async function lockApproverGrant(tx: Prisma.TransactionClient, clientId: string, userId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM scratch_approver_grants
    WHERE "clientId" = ${clientId} AND "userId" = ${userId} AND "revokedAt" IS NULL
    FOR SHARE`;
  if (rows.length === 0) throw new ApproverGrantMissingException();
  const user = await tx.user.findFirst({ where: { id: userId }, select: USER_STATE });
  if (ineligibility(user, clientId) !== null) throw new ApproverGrantMissingException();
}

/** Audit metadata for an approvals action: the actor's role, and `viaApproverGrant` for a granted MIS user (audit #5). */
export function approverActorMeta(user: { role: string }): { actorRole: string; viaApproverGrant?: true } {
  return user.role === APPROVER_GRANT_ROLE ? { actorRole: user.role, viaApproverGrant: true } : { actorRole: user.role };
}

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import type { Permission } from '../common/rbac/permissions';
import {
  CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY,
  TenantSettingsService,
  creditDeductionsLockKey,
} from '../tenant/tenant-settings.service';

/** AuditLog.entityType for the per-client credits-upload deductions switch (entityId = client slug). */
export const CREDIT_DEDUCTIONS_AUDIT = 'CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS';
/** A GIFSY_STAFF may SEE the switch (read-only) with this permission + a tenant grant. Only GIFSY_ADMIN may change it. */
export const CREDIT_DEDUCTIONS_STAFF_READ_PERMISSION: Permission = 'tenancy:read';
export const CREDIT_DEDUCTIONS_WRITE_FORBIDDEN = 'Only a Gifsy Admin can switch credits-upload deductions on or off.';
/** 409 when a deducting credits confirm (or another save) holds the switch's lock — nothing was changed. */
export const CREDIT_DEDUCTIONS_BUSY =
  'Another change to this setting or a credits confirm is in progress — try again in a minute. Nothing was changed.';
/**
 * 409 when switching OFF while the client's points engine may produce negative points (`pointsEngine.allowNegativeRatePoints`,
 * branch feat/engine-negative-rate-points): that month's one credit file carries the deductions, and it is refused while
 * this switch is OFF — so the month could never be paid. Turn the points-engine setting off first. Nothing is changed.
 */
export const CREDIT_DEDUCTIONS_POINTS_ENGINE_NEEDS_IT =
  "This client's points engine is set to \"Returns can make points negative (rate rules)\" (Points Engine → Settings). " +
  'Its monthly credit files carry deductions and are refused while credits-upload deductions are off — turn that points-engine setting off first. Nothing was changed.';
/** Pending batches scanned for negative rows (for the OFF confirmation) — bounded so the read stays cheap. */
const PENDING_SCAN_LIMIT = 50;

export interface CreditDeductionsView {
  slug: string;
  enabled: boolean;
  /** May THIS caller change it? The API enforces it regardless. */
  canEdit: boolean;
  lastChange: { byName: string; at: Date; enabled: boolean } | null;
  /** Owner only: waiting (unconfirmed) operator batches that carry a negative POINTS row; null for staff. */
  pendingNegativeBatches: number | null;
}

/**
 * Gifsy console → Clients → <client> → "Credits upload deductions" — the per-client money switch
 * `creditUploadNegativeDeductions` (owner decision 2026-12-21; UPLOAD-NEGATIVE-DEDUCTIONS-DESIGN.md §2).
 *   ON  → a negative POINTS row in a credits upload is deducted from the outlet's wallet (may go below zero, repaid from
 *         future earnings). OFF (default) → negative rows are refused.
 * Access: GIFSY_ADMIN reads + writes any client; GIFSY_STAFF may only READ, with tenancy:read AND a tenant grant.
 * Read/written for the PATH :slug, never the caller's JWT tenant. Strict boolean. Every change is audit-logged
 * (before → after, actor) with the before-value read INSIDE the transaction under the switch's exclusive advisory lock —
 * the same lock a deducting confirm takes shared — so concurrent saves never write two audit rows for one change, and an
 * OFF can't land part-way through a confirm. The generic PUT /v1/admin/settings refuses this key (only write path).
 */
@Injectable()
export class CreditDeductionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly gifsyRoles: GifsyRoleService,
    private readonly grants: GifsyTenantGrantService,
  ) {}

  private async assertClientExists(slug: string): Promise<void> {
    const c = await this.prisma.client.findUnique({ where: { id: slug }, select: { id: true } });
    if (!c) throw new NotFoundException(`Client "${slug}" not found.`);
  }

  /** Returns whether the caller may edit. */
  private async access(user: JwtPayload, slug: string, write: boolean): Promise<boolean> {
    if (user.role === 'GIFSY_ADMIN') {
      await this.assertClientExists(slug);
      return true;
    }
    if (user.role === 'GIFSY_STAFF' && !write) {
      const perms = await this.gifsyRoles.getPermissions(user.gifsyRoleId);
      if (!perms.has(CREDIT_DEDUCTIONS_STAFF_READ_PERMISSION)) {
        throw new ForbiddenException(`Forbidden: missing permission ${CREDIT_DEDUCTIONS_STAFF_READ_PERMISSION}`);
      }
      if (!(await this.grants.hasGrantUncached(user.sub, slug))) throw new ForbiddenException('You do not have access to this client.');
      await this.assertClientExists(slug);
      return false;
    }
    throw new ForbiddenException(write ? CREDIT_DEDUCTIONS_WRITE_FORBIDDEN : 'Forbidden');
  }

  private async pendingNegativeBatches(slug: string): Promise<number> {
    const pending = await this.prisma.creditBatch.findMany({
      where: { clientId: slug, status: 'PENDING_CONFIRM', sourceKind: null },
      select: { rows: true },
      orderBy: { createdAt: 'desc' },
      take: PENDING_SCAN_LIMIT,
    });
    return pending.filter((b) =>
      (Array.isArray(b.rows) ? (b.rows as Array<Record<string, unknown>>) : []).some(
        (r) => r?.status === 'OK' && r?.awardType === 'POINTS' && typeof r?.amount === 'number' && (r.amount as number) < 0,
      ),
    ).length;
  }

  private async view(slug: string, canEdit: boolean): Promise<CreditDeductionsView> {
    // Read the row DIRECTLY (not the fail-closed money-path reader): a DB error must surface as an error on the console,
    // never be shown as a misleading "OFF". Same semantics as the reader: only a stored JSON `true` is ON.
    const row = await this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId: slug, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } },
      select: { id: true, settingValue: true },
    });
    // Last change: this switch's own audit rows, or — for a change made before it existed — the generic settings PUT's
    // PROGRAM_SETTINGS row for this client's setting (entityId = the setting row id; metadata.value = the value stored).
    const [last, pending] = await Promise.all([
      this.prisma.auditLog.findFirst({
        where: {
          OR: [
            { entityType: CREDIT_DEDUCTIONS_AUDIT, entityId: slug },
            ...(row ? [{ entityType: 'PROGRAM_SETTINGS', entityId: row.id }] : []),
          ],
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, entityType: true, newValues: true, metadata: true, actor: { select: { name: true } } },
      }),
      canEdit ? this.pendingNegativeBatches(slug) : Promise.resolve(null),
    ]);
    const lastEnabled = last
      ? last.entityType === CREDIT_DEDUCTIONS_AUDIT
        ? (last.newValues as { enabled?: unknown } | null)?.enabled === true
        : (last.metadata as { value?: unknown } | null)?.value === true
      : false;
    return {
      slug,
      enabled: row?.settingValue === true,
      canEdit,
      lastChange: last ? { byName: last.actor?.name ?? 'Unknown', at: last.createdAt, enabled: lastEnabled } : null,
      pendingNegativeBatches: pending,
    };
  }

  /** GET /v1/gifsy/clients/:slug/credit-deductions */
  async get(user: JwtPayload, slug: string): Promise<CreditDeductionsView> {
    const canEdit = await this.access(user, slug, false);
    return this.view(slug, canEdit);
  }

  /** PUT /v1/gifsy/clients/:slug/credit-deductions { enabled: boolean } — GIFSY_ADMIN only. */
  async set(user: JwtPayload, slug: string, dto: { enabled?: unknown }): Promise<CreditDeductionsView> {
    if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException(CREDIT_DEDUCTIONS_WRITE_FORBIDDEN);
    // Defence in depth over the DTO: only a real JSON boolean is accepted — never "true"/1/null.
    if (typeof dto?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false (a JSON boolean). Nothing was changed.');
    }
    const next = dto.enabled;
    await this.access(user, slug, true);
    const where = { clientId_settingKey: { clientId: slug, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } };

    const changed = await this.prisma.$transaction(async (tx) => {
      // Exclusive: serialises concurrent saves and excludes in-flight deducting confirms (they hold it shared). TRY, never
      // wait (re-audit 2026-12-21): a long confirm would otherwise run this transaction past Prisma's default timeout and
      // surface as a 500 — instead a clear 409 the console shows as is.
      const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${creditDeductionsLockKey(slug)}, 0)) AS locked`;
      if (lock?.locked !== true) throw new ConflictException(CREDIT_DEDUCTIONS_BUSY);
      const prior = await tx.programSetting.findUnique({ where, select: { settingValue: true } });
      const before = prior?.settingValue === true;
      // Unchanged (and already stored as a clean boolean, or absent while turning OFF) → no write, no audit row.
      if ((prior && prior.settingValue === next) || (!prior && next === false)) return false;
      // A real switch-OFF is refused while the points engine may produce deductions (read inside the lock, uncached).
      if (next === false && before) {
        const pe = await tx.programSetting.findUnique({
          where: { clientId_settingKey: { clientId: slug, settingKey: 'pointsEngine' } },
          select: { settingValue: true },
        });
        const v = pe?.settingValue;
        if (v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>).allowNegativeRatePoints === true) {
          throw new ConflictException(CREDIT_DEDUCTIONS_POINTS_ENGINE_NEEDS_IT);
        }
      }
      await tx.programSetting.upsert({
        where,
        create: {
          clientId: slug,
          settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY,
          settingValue: next,
          category: 'creditsPayouts',
          description: 'Credits upload: deduct negative points from outlet wallets (wallets may go below zero)',
          updatedById: user.sub,
        },
        update: { settingValue: next, updatedById: user.sub },
      });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: CREDIT_DEDUCTIONS_AUDIT,
          entityId: slug,
          actorId: user.sub,
          oldValues: { enabled: before },
          newValues: { enabled: next },
          metadata: { slug, key: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY },
        },
      });
      return true;
    });
    // Bust the typed settings cache so the client's credits-upload screen sees the change at once
    // (the money path itself reads the switch uncached / inside the confirm transaction).
    if (changed) this.tenantSettings.invalidate(slug);
    return this.view(slug, true);
  }
}

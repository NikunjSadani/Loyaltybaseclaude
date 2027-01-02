import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { TICKET_REMARKS_EMAIL_KEY } from '../tickets/ticket-remarks-inbox';
import { Prisma, KycStatus, PayoutStatus, UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { TenantService } from '../tenant/tenant.service';
import { istDateKey } from '../common/ist-date';
import {
  CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY,
  NEW_OUTLET_CUTOFF_SETTING_KEY,
  parseNewOutletCutoffDate,
  OtpTemplatePurpose,
  OtpTemplatesSettings,
  POINTS_REVERSAL_PAUSE_SETTING_KEY,
  REVERSAL_ENGINE_SETTING_KEY,
  TenantSettingsService,
} from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { businessHoursBetween, isValidIsoDate } from '../common/business-hours';
import { isActivePhoneConflict, ACTIVE_PHONE_IN_USE_MSG } from '../common/phone-conflict';
import {
  KYC_PENDING_FIELD_STATUSES,
  KYC_REJECT_REUPLOAD_STATUSES,
  deriveKycStage,
} from '../common/kyc-rekyc.helper';
import {
  HOLIDAY_CLIENT_ID,
  Holiday,
  NATIONAL_HOLIDAYS_KEY,
  loadHolidaySet,
  normalizeHolidays,
} from '../common/holiday-calendar';
import {
  REPORTS_CLIENT_ID,
  REPORT_RECIPIENTS_KEY,
  ReportRecipients,
  RecipientsSource,
  normalizeReportRecipients,
  resolveReportRecipients,
  allowedRecipientDomains,
  splitRecipientsByDomain,
} from '../common/report-recipients';
import {
  KYC_FIELD_SLA_KEY,
  KYC_GIFSY_SLA_KEY,
  KYC_FIELD_SLA_DEFAULT,
  KYC_GIFSY_SLA_DEFAULT,
  KYC_SLA_MIN_HOURS,
  KYC_SLA_MAX_HOURS,
} from '../common/kyc-sla-stage';
import { isGifsyOperator } from '../common/tenant-scope';
import {
  escapeLikePattern,
  loginIdsOperatingMatchingSiblings,
  ownOutletCodeSearchWhere,
  resolveLoginOutletIds,
} from './user-outlet-ids.helper';
import { NOTIFICATION_TEMPLATES_SETTING_KEY } from '../notification-templates/notification-templates.config';
import { PAYOUT_TRACKER_SETTING_KEY } from '../reports/payout-tracker/payout-tracker.config';
import { TDS_IMPORTED_PAYOUTS_SETTING_KEY } from '../tds/tds.helpers';
import {
  BulkEditUsersDto,
  CreateUserDto,
  ListUsersQueryDto,
  UpdateUserDto,
} from './dto/users.dto';
import {
  SaveOtpTemplatesDto,
  SetHolidaysDto,
  SetPointsExpiryDto,
  SetReportRecipientsDto,
  SetVisibilityCaptureModeDto,
  UpsertSettingDto,
} from './dto/settings.dto';
import {
  CreateZonalEmployeeDto,
  HierarchyConfigDto,
  TaskConfigDto,
  ZonalLevelDto,
  ZonalZoneDto,
} from './dto/config.dto';
import {
  DEOLEO_HIERARCHY,
  displayablePhone,
  HierarchyEmployee,
  hierarchyVacantWarning,
  isSyntheticPlaceholderPhone,
  isVacantPlaceholderUser,
  mapRoleCodeToUserRole,
  persistHierarchy,
  resyncZonalReporting,
  zonalLabelOf,
  formerEmployeeName,
  syntheticPlaceholderPhone,
  vacatedUserData,
  VACANT_PHONE_PREFIX,
} from './hierarchy-persistence';

/** 400 when the admin clears only ONE of name / phone on an employee edit. */
export const VACATE_NEEDS_BOTH_MSG =
  'To mark this position vacant, clear both the name and the phone. Otherwise enter a 10-digit phone.';
/** 400 when a VACANT position is being filled without both a name and a phone. */
/** 400 when User Accounts tries to reactivate a vacant / former placeholder login. */
export const VACANT_LOGIN_REACTIVATE_MSG =
  'This login belongs to a vacant position and cannot be reactivated. To give the position to someone, use "Fill vacant position" on the Employee Hierarchy page.';
export const POSITION_CHANGED_MSG = 'This position was changed by someone else — reload and try again.';
/** 409 `details.code` when an employee edit would move a zonal admin to another NSM — resend with confirmZonalMove. */
export const ZONAL_MOVE_CONFIRM_CODE = 'ZONAL_MOVE_CONFIRM';
export const FILL_VACANT_NEEDS_BOTH_MSG =
  "To fill this vacant position, enter both the new person's name and a 10-digit phone.";
import { descendantSalesUserIds } from '../sales/sales-hierarchy-access.helper';
import {
  isSideLevel,
  isZonalLevel,
  ZONAL_DEFAULT_LABEL,
  ZONAL_LEVEL_CODE,
  ZONAL_LEVEL_NUMBER,
  ZNM_LEVEL_CODE,
  zonalReportingTargetId,
  zoneMembers,
  zoneStatusOf,
  type ZoneStatus,
} from '../sales/zonal';
import { scratchFlagsOf, spinFlagsOf } from '../scratch/campaign-live';

/** One zonal admin on the Employee hierarchy page's panel (GET /admin/hierarchy-config → `zonal.rows`). */
export interface ZonalPanelRow {
  salesUserId: string;
  code: string;
  name: string | null;
  mobile: string | null;
  status: 'ACTIVE' | 'INACTIVE' | 'VACANT';
  znmCode: string | null;
  znmName: string | null;
  zoneStatus: ZoneStatus;
  nsmCode: string | null;
  nsmName: string | null;
  cardsHeld: number;
}
export interface ZonalPanel {
  enabled: boolean;
  label: string;
  rows: ZonalPanelRow[];
  /** IDs of REMOVED zonal admins (enabled panel only) — the chain upload refuses them ("use a new ID"). */
  removedCodes?: string[];
  /** What the role is used for — sent ONLY when Spin the Wheel is on, so a scratch-card client's response is unchanged. */
  usedFor?: Array<'SCRATCH_CARDS' | 'SPIN_WHEEL'>;
}
import { UpdateEmployeeDto } from './dto/sales-users.dto';
import {
  loadAvailableOutletTypes,
  loadProgramCatalog,
  normalizeFilterParam,
  outletTypeWhere,
  partnerOutletScope,
  partnerProgramScope,
  programNameIn,
} from './dashboards/dashboard-program-filter';
import { approvedPartnerIdsSql, loadApprovedOutletIds } from './dashboards/overview-kyc-scope';
import { resolveVisibilityProgramLists } from '../visibility/visibility-scope.helper';
import { resolveSalesPhotoViewLevels } from '../visibility/visibility-photo-levels';
import {
  CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_REQUIRED_FREQUENCY,
  CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE,
  hasCampaignScopeConfig,
} from '../visibility/campaigns/campaigns.contract';
import { loadMonthStatusCounts } from '../visibility/visibility-metrics';
import { effectiveMonth, monthEcho, monthRange, toDashboardMonth } from './dashboards/dashboard-month';
import { isFastTrackRow } from '../kyc/kyc-fast-track.helper';
import { kycAddressableOutletWhere, kycPendingAge } from './dashboards/kyc-pending-sla';
import {
  classifyKycApprovals,
  isKycApprovedInMonth,
  KYC_DASHBOARD_PARTNER_SELECT,
  splitKycApprovals,
} from './dashboards/kyc-approved-in-month';
import { BILLING_LIST_DEFAULT_PAGE_SIZE, BILLING_LIST_MAX_PAGE_SIZE, intParam } from './dashboards/billing-progress-dashboard.service';
import {
  OTP_EXPIRY_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_WINDOW_HOURS,
  OTP_MAX_RESENDS_PER_WINDOW,
  REFRESH_TTL_DAYS,
  ASSUMED_SESSION_TTL_HOURS,
  ACCESS_TTL,
} from '../auth/auth.constants';

/** One denormalized employee row in the stored hierarchy snapshot (ProgramSetting
 *  `employee_hierarchy`). Only the fields getHierarchyConfig reads/overlays are typed;
 *  the blob is authored by the FE at upload time (see platform HierarchyEmployee). */
interface HierarchyEmployeeSnapshot {
  id: string; // employeeCode
  roleCode?: string;
  roleLabel?: string;
  reportsToId?: string | null;
  name?: string | null;
  mobile?: string | null;
  [k: string]: unknown;
}

/**
 * AdminCoreService — business logic for the ported admin sub-domains
 * (users, settings, hierarchy-config, force-logout-all, dashboard, task-config,
 * gift-config). Re-homed from platform/src/app/api/admin/* onto /v1.
 *
 * Every query is tenant-scoped by `user.clientId` (the old `userId` is `user.sub`).
 * Role/permission gates live on the controllers (@Roles / @RequirePermission);
 * tenant scope + business rules are re-checked here. Controllers stay thin.
 *
 * Single return shape: each method returns the `data` payload directly
 * (the Next `ok(data)` body); the global TransformInterceptor envelopes it.
 */
/** GET/PUT /admin/settings/report-recipients response (the settings card's contract). */
export interface ReportRecipientsView {
  recipients: ReportRecipients;
  source: RecipientsSource;
  allowedDomains: string[];
  blocked: string[];
}

@Injectable()
export class AdminCoreService {
  private readonly logger = new Logger(AdminCoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly salesNotifications: SalesNotificationsService,
  ) {}

  // ─── Role assignment allow-list (GLB-4) ─────────────────────────────────────
  /**
   * Roles that a non-GIFSY caller (e.g. CLIENT_ADMIN) is permitted to assign.
   * Only GIFSY_ADMIN may mint a CLIENT_ADMIN or another GIFSY_ADMIN; the
   * operational in-tenant roles below are the maximum a tenant admin can assign.
   */
  private static readonly TENANT_ASSIGNABLE_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
    'MIS_USER',
    'SALES_HO',
    'SALES_STATE_HEAD',
    'SALES_ASM',
    'SALES_SO',
    'SALES_ISR',
    'SSS',
    'WHOLESALER',
    'SUB_STOCKIST',
  ]);

  /**
   * Validates that the caller is permitted to assign `role` to another user.
   * GIFSY_ADMIN may assign any role (no restriction).
   * Any other caller is limited to TENANT_ASSIGNABLE_ROLES; attempting to set
   * GIFSY_ADMIN or CLIENT_ADMIN throws ForbiddenException.
   */
  private assertRoleAssignable(caller: JwtPayload, role: UserRole): void {
    // A GIFSY_ADMIN may only be MINTED from the platform (gifsy) context. A GIFSY_ADMIN
    // assumed into a tenant creates users stamped with that tenant's clientId, so minting a
    // GIFSY_ADMIN there would produce a mis-scoped operator — block it.
    if (role === 'GIFSY_ADMIN' && !(caller.role === 'GIFSY_ADMIN' && caller.clientId === 'gifsy')) {
      throw new ForbiddenException(
        'A GIFSY_ADMIN can only be created from the platform (gifsy) context',
      );
    }
    if (caller.role === 'GIFSY_ADMIN') return; // otherwise unrestricted (CLIENT_ADMIN in a tenant, tenant/sales roles)
    if (!AdminCoreService.TENANT_ASSIGNABLE_ROLES.has(role)) {
      throw new ForbiddenException(
        `Role '${role}' can only be assigned by a GIFSY_ADMIN`,
      );
    }
  }

  /**
   * Validates that the caller may MANAGE (mutate / deactivate / delete / revoke-sessions)
   * the given TARGET user through the generic admin/users surface. Complements
   * assertRoleAssignable (which gates the assigned ROLE) by gating the target's TIER.
   *
   * A GIFSY_ADMIN (the platform owner) may manage anyone. Any OTHER caller — in practice a
   * GIFSY_STAFF, the only non-owner that shares the 'gifsy' operator tenant and can thus
   * resolve an operator row through the caller-clientId scope — may NOT act on a platform
   * OPERATOR account (GIFSY_ADMIN or GIFSY_STAFF). Operator lifecycle flows exclusively
   * through GifsyStaffService (owner-only, users:manage_roles). Without this, a staff granted
   * the (non-reserved) users:write could PATCH the owner's login phone and OTP-login as the
   * GIFSY_ADMIN — full account takeover (RBAC Option-X P4 red-team, Finding A).
   */
  private assertCanManageTarget(caller: JwtPayload, target: { role: UserRole }): void {
    if (caller.role === 'GIFSY_ADMIN') return;
    if (target.role === 'GIFSY_ADMIN' || target.role === 'GIFSY_STAFF') {
      throw new ForbiddenException('Operator accounts can only be managed by the platform owner.');
    }
  }

  /**
   * The ONLY User columns an admin users response may carry (list / getOne / create / update / employee edit).
   * Explicit allow-list (staging check 2026-12-24 found passwordHash + fcmToken in GET/PATCH responses): never
   * passwordHash, fcmToken (a push credential), sessionsInvalidBefore or any future password* / token* / otp*
   * column — a new column stays OUT until it is added here on purpose.
   */
  static readonly ADMIN_USER_SAFE_SELECT = {
    id: true,
    clientId: true,
    phone: true,
    email: true,
    name: true,
    role: true,
    status: true,
    avatarUrl: true,
    preferredLanguage: true,
    lastLoginAt: true,
    loginCount: true,
    gifsyRoleId: true,
    vendorId: true,
    createdAt: true,
    updatedAt: true,
    deletedAt: true,
  } as const satisfies Prisma.UserSelect;

  /** 403 copy for a GIFSY_STAFF acting on a CLIENT_ADMIN login (owner 2026-12-23). */
  static readonly STAFF_CLIENT_ADMIN_MSG = 'Client admin accounts can only be changed by the Gifsy owner.';
  /** 403 copy for a GIFSY_STAFF acting on a VENDOR login — vendor lifecycle is owner-only (vendor-admin.service). */
  static readonly STAFF_VENDOR_MSG = 'Vendor accounts can only be changed by the Gifsy owner.';
  /** 403 copy for a GIFSY_STAFF PATCH carrying anything but `status` (owner 2026-12-23, after two audits). */
  static readonly STAFF_STATUS_ONLY_MSG = 'Gifsy staff can only deactivate or reactivate users.';
  /** 403 copy: staff set ACTIVE only on an INACTIVE user — never on PENDING_VERIFICATION / SUSPENDED (owner 2026-12-24). */
  static readonly STAFF_REACTIVATE_ONLY_MSG = 'Gifsy staff can only reactivate deactivated users.';
  /** 403 copy: staff set INACTIVE only on an ACTIVE user (owner 2026-12-24). */
  static readonly STAFF_DEACTIVATE_ONLY_MSG = 'Gifsy staff can only deactivate active users.';
  /** 403 copy for a GIFSY_STAFF create — creating users stays owner / client-admin only. */
  static readonly STAFF_NO_CREATE_MSG = 'Gifsy staff cannot create users — ask the Gifsy owner or the client admin.';
  /** 409 copy when a staff write's role-pinned WHERE matched nothing after the target was found (TOCTOU, audit F2). */
  static readonly STAFF_TARGET_CHANGED_MSG = 'This user changed while you were saving — reload and try again.';

  /**
   * Target roles a GIFSY_STAFF may never act on through the generic users surface. Used both by the pre-check
   * (assertStaffMayManageTarget) and as a role condition on the WRITE itself (staffWriteGuard), so a role
   * change between the read and the write can't slip through (audit F2).
   */
  private static readonly STAFF_PROTECTED_TARGET_ROLES: UserRole[] = ['CLIENT_ADMIN', 'VENDOR', 'GIFSY_ADMIN', 'GIFSY_STAFF'];

  /**
   * Owner rule 2026-12-23 (⚠️ platform-wide, approved after two independent audits): a GIFSY_STAFF may only
   * DEACTIVATE / REACTIVATE a client user and REVOKE its sessions — never edit it (see updateUser), and never act
   * on a tenant's CLIENT_ADMIN (no forced sign-out / lock-out / demotion of the client admin) or on a VENDOR login
   * (vendor lifecycle is owner-only by design, vendor-admin.service assertOwner). Operator rows are handled by
   * assertCanManageTarget. CLIENT_ADMIN callers keep today's behaviour; GIFSY_ADMIN is unrestricted.
   */
  private assertStaffMayManageTarget(caller: JwtPayload, target: { role: UserRole | string | null }): void {
    if (caller.role !== 'GIFSY_STAFF') return;
    if (target.role === 'CLIENT_ADMIN') throw new ForbiddenException(AdminCoreService.STAFF_CLIENT_ADMIN_MSG);
    if (target.role === 'VENDOR') throw new ForbiddenException(AdminCoreService.STAFF_VENDOR_MSG);
  }

  /** Extra WHERE for a staff caller's user write: the target must STILL not be a protected role (audit F2). */
  private staffWriteGuard(caller: JwtPayload): Prisma.UserWhereInput {
    return caller.role === 'GIFSY_STAFF'
      ? { role: { notIn: AdminCoreService.STAFF_PROTECTED_TARGET_ROLES } }
      : {};
  }

  /**
   * ZTMSE (owner 2026-12-10): the ZONAL_ADMIN role belongs to a zonal POSITION (Employee hierarchy page → zonal panel)
   * and moves only with it. The generic User Accounts surface may neither mint it nor change a zonal admin's login to
   * another role (that would leave a zonal position with a sales / admin login — role ↔ position drift). Every caller,
   * the platform owner included. A no-op for every other role change.
   */
  private assertNotZonalRoleChange(currentRole: UserRole | null, nextRole: UserRole | undefined): void {
    if (nextRole === undefined || nextRole === currentRole) return;
    if (nextRole === 'ZONAL_ADMIN') {
      throw new BadRequestException('A zonal admin login is created on the Employee hierarchy page (zonal admin panel), not here.');
    }
    if (currentRole === 'ZONAL_ADMIN') {
      throw new BadRequestException("A zonal admin's role follows their position — manage it on the Employee hierarchy page.");
    }
  }

  // ─── ProgramSetting setting keys (mirror the Next routes) ───────────────────
  private static readonly HIERARCHY_KEY = 'employee_hierarchy';
  private static readonly TASK_CONFIG_KEY = 'task_config';
  private static readonly GIFT_CATALOGUE_KEY = 'gift_catalogue';

  // ════════════════════════════════════════════════════════════════════════
  // Session helpers — ported from platform/src/lib/session.ts
  // ════════════════════════════════════════════════════════════════════════

  /**
   * K3 — revoke the sessions of users whose access was just removed by an ALREADY-COMMITTED write (bulk resign,
   * a placeholder re-upload). Per user, sequential (bounded by the callers' caps). A failure never turns the
   * committed change into a 500: it is logged LOUDLY (error level, with the user id and what to do) and
   * RETURNED so the caller puts it in the response — never a silent pass-through.
   */
  private async revokeSessionsAfterCommit(
    userIds: string[],
    context: string,
  ): Promise<Array<{ userId: string; error: string }>> {
    const failures: Array<{ userId: string; error: string }> = [];
    for (const userId of [...new Set(userIds)]) {
      try {
        await this.revokeAllSessionsForUser(userId);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        this.logger.error(
          `[${context}] SESSION REVOKE FAILED for user ${userId} — their login may still work; revoke it from the user's "Log out of all devices" action. ${error}`,
        );
        failures.push({ userId, error });
      }
    }
    return failures;
  }

  /**
   * Revoke all non-revoked sessions for a single user. Returns the count.
   * `guard` (staff callers only — staffWriteGuard): the stamp is written with that extra WHERE, so a target whose
   * role changed into a protected one since the caller's read is NOT touched → 409 (audit F2 TOCTOU).
   */
  private async revokeAllSessionsForUser(userId: string, guard?: Prisma.UserWhereInput): Promise<number> {
    const now = new Date();
    // AUTHORITATIVE (1b): STAMP BEFORE REVOKE (see auth.service.logoutAllSessions). This
    // shared helper backs admin per-user "log out of all devices" AND the phone-change
    // force-logout in updateUser. Stamping sessionsInvalidBefore FIRST guarantees a sweep
    // that misses a just-minted successor is preceded by a committed stamp that the
    // refresh's post-mint re-read observes (predecessor.createdAt < stamp → drops it).
    if (guard && Object.keys(guard).length > 0) {
      const { count } = await this.prisma.user.updateMany({
        where: { id: userId, ...guard },
        data: { sessionsInvalidBefore: now },
      });
      if (count === 0) throw new ConflictException(AdminCoreService.STAFF_TARGET_CHANGED_MSG);
    } else {
      await this.prisma.user.update({
        where: { id: userId },
        data: { sessionsInvalidBefore: now },
      });
    }
    const result = await this.prisma.userSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count;
  }

  /**
   * Platform-wide kill switch — revokes EVERY non-revoked session across ALL
   * users and ALL tenants. Intentionally global (no userId / clientId filter).
   * GIFSY_ADMIN only — enforced on the controller.
   */
  private async revokeAllSessions(): Promise<number> {
    const result = await this.prisma.userSession.updateMany({
      where: { revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count;
  }

  /**
   * POST /v1/admin/users/:id/revoke-sessions — admin per-user "log out of all
   * devices" (#101 / Feature 10-ii). Verifies the target user exists AND belongs
   * to the caller's tenant (mirrors updateUser's tenant scoping — the caller's
   * clientId is the assumed tenant for a GIFSY operator context), then revokes all
   * of that user's non-revoked sessions. Throws NotFound for an unknown/cross-tenant
   * target so an admin can never revoke a user in another tenant.
   *
   * HONESTY CAVEAT: access-token JWTs are verified at the proxy with NO per-request
   * session-revocation check, so revoking sessions kills the REFRESH path (the user's
   * other devices can no longer renew, so they're bounded by the access-token TTL) but
   * does NOT instantly invalidate an already-issued, still-valid access token. The
   * target is therefore signed out within the session window / on their next refresh —
   * not immediately. UI copy must reflect this.
   */
  async revokeUserSessions(
    caller: JwtPayload,
    targetUserId: string,
  ): Promise<{ revoked: number }> {
    const clientId = caller.clientId;

    const target = await this.prisma.user.findFirst({
      where: { id: targetUserId, clientId },
      select: { id: true, role: true },
    });
    if (!target) throw new NotFoundException('User not found');

    // A non-owner (e.g. a GIFSY_STAFF with users:write) must not be able to force-logout a
    // platform-operator account through this surface (Finding A family).
    this.assertCanManageTarget(caller, target);
    // …nor disrupt a tenant's client admin or a vendor login (owner 2026-12-23).
    this.assertStaffMayManageTarget(caller, target);

    // Staff: the stamp is role-pinned, so a target that became protected since the read → 409, untouched.
    const revoked = await this.revokeAllSessionsForUser(targetUserId, this.staffWriteGuard(caller));

    await this.prisma.auditLog.create({
      data: {
        action: 'LOGOUT',
        entityType: 'SESSION',
        entityId: targetUserId,
        actorId: caller.sub,
        metadata: { event: 'admin_revoke_sessions', targetUserId, by: caller.sub, revoked },
      },
    });

    return { revoked };
  }

  // ════════════════════════════════════════════════════════════════════════
  // USERS — admin/users, admin/users/[id], admin/users/bulk-edit
  // ════════════════════════════════════════════════════════════════════════

  async listUsers(user: JwtPayload, q: ListUsersQueryDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: Prisma.UserWhereInput = { clientId: user.clientId };
    if (q.role) where.role = q.role;
    if (q.status) where.status = q.status;
    // RBAC Option-X (P5 audit F2): a GIFSY_STAFF's tenant is 'gifsy', which holds ONLY operator
    // accounts (the owner + fellow staff). A non-owner must not enumerate operators via admin/users
    // (it would expose the owner's login phone — the takeover recon P4 otherwise closes). Operator
    // lifecycle is the owner-only staff panel, so a staff caller sees no operator rows here.
    if (user.role === 'GIFSY_STAFF') {
      where.role = { notIn: ['GIFSY_ADMIN', 'GIFSY_STAFF'] };
    }
    const outletPrefix = q.search ? escapeLikePattern(q.search) : null;
    const siblingLoginIds = outletPrefix
      ? await loginIdsOperatingMatchingSiblings(this.prisma, user.clientId, outletPrefix)
      : [];
    if (q.search) {
      where.OR = [
        { name: { contains: q.search, mode: 'insensitive' } },
        { phone: { contains: q.search } },
        { email: { contains: q.search, mode: 'insensitive' } },
        // Employees are also searchable by their hierarchy employeeCode (e.g. "Pune101").
        // A to-one relation filter that never matches non-employee rows (no linked
        // SalesUser). This DOES widen Users-page search results — a query that matches an
        // employeeCode now also returns that employee (intended); it never removes matches
        // and stays tenant-scoped by the outer where.clientId.
        { salesUser: { employeeCode: { contains: q.search, mode: 'insensitive' } } },
        // Outlet/partner logins are also searchable by the client's OUTLET ID (Outlet.outletCode),
        // exact or prefix, case-insensitive, LIKE wildcards escaped — over every outlet the login can
        // OPERATE (own partner + login-less same-group same-phone siblings; see user-outlet-ids.helper).
        // Never matches admin/MIS/sales rows. Tenant-pinned on top of the outer where.clientId.
        ownOutletCodeSearchWhere(user.clientId, outletPrefix!),
        ...(siblingLoginIds.length > 0 ? [{ id: { in: siblingLoginIds } }] : []),
      ];
    }

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          phone: true,
          name: true,
          email: true,
          role: true,
          status: true,
          createdAt: true,
          // salesUser presence marks an employee; the level/reporting ids prefill the
          // employee edit form (Level + Reports-to) without a second fetch per row.
          // employeeCode lets the Employee Hierarchy tab match the fetched row to the clicked
          // row EXACTLY (the search is a `contains`, so an exact-code check disambiguates).
          // hierarchyLevel name: lets the role badge show the client's label for a zonal admin (e.g. "ZTMSE").
          salesUser: {
            select: {
              id: true,
              employeeCode: true,
              hierarchyLevelId: true,
              reportingToId: true,
              hierarchyLevel: { select: { name: true } },
            },
          },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.user.count({ where }),
    ]);

    // Outlet ID column (additive fields — older clients ignore them). Batched for the whole page
    // (never per row), tenant-pinned, operable-context rule (user-outlet-ids.helper): the login's own
    // primary outlet code + how many MORE outlets it can operate ("+N"). Non-partner rows (admin /
    // MIS / sales / vendor) and parent/soft-deleted partners get outletCode null + 0 additional.
    const outletByUser = await resolveLoginOutletIds(this.prisma, user.clientId, users);

    const pages = Math.ceil(total / limit);
    return {
      users: users.map((u) => {
        const o = outletByUser.get(u.id);
        return { ...u, outletCode: o?.outletCode ?? null, additionalOutletCount: o?.additionalOutletCount ?? 0 };
      }),
      pagination: {
        page,
        limit,
        total,
        pages,
        hasNextPage: page < pages,
        hasPrevPage: page > 1,
      },
    };
  }

  async createUser(user: JwtPayload, dto: CreateUserDto) {
    const clientId = user.clientId;

    // Owner rule 2026-12-23: creating users stays owner / client-admin only — a GIFSY_STAFF (even with
    // users:write) is refused here, before any read (the UI hides Create for them too).
    if (user.role === 'GIFSY_STAFF') throw new ForbiddenException(AdminCoreService.STAFF_NO_CREATE_MSG);

    // Only an ACTIVE user reserves a phone (partial unique index users_clientId_phone_active_key).
    // A deactivated/suspended/pending row frees the number, so it must not block a new user here.
    const existing = await this.prisma.user.findFirst({
      where: { phone: dto.phone, clientId, status: 'ACTIVE' },
    });
    if (existing) throw new BadRequestException('User with this phone already exists');

    // Email-uniqueness pre-check: @@unique([clientId, email]) would otherwise surface a colliding
    // email as a Prisma P2002 → HTTP 500. Pre-check so it's a clean, honest 400 like the phone case.
    if (dto.email) {
      const emailTaken = await this.prisma.user.findFirst({ where: { email: dto.email, clientId } });
      if (emailTaken) throw new BadRequestException('User with this email already exists');
    }

    // GLB-4: reject disallowed role assignments before any write
    this.assertRoleAssignable(user, dto.role);
    this.assertNotZonalRoleChange(null, dto.role);

    // The ACTIVE-scoped pre-check above no longer pre-blocks an INACTIVE/PENDING holder, so a
    // race (two concurrent creates, or a create racing a reactivation) can reach the partial
    // unique index. Map that P2002 to a clean 400 instead of leaking a 500.
    let created;
    try {
      created = await this.prisma.user.create({
        data: {
          phone: dto.phone,
          name: dto.name,
          role: dto.role,
          email: dto.email ?? null,
          status: 'ACTIVE',
          clientId,
        },
        select: AdminCoreService.ADMIN_USER_SAFE_SELECT, // never passwordHash / fcmToken in the response
      });
    } catch (e) {
      if (isActivePhoneConflict(e)) throw new BadRequestException(ACTIVE_PHONE_IN_USE_MSG);
      throw e;
    }

    await this.prisma.auditLog.create({
      data: {
        action: 'CREATE',
        entityType: 'USER',
        entityId: created.id,
        actorId: user.sub,
        metadata: { role: dto.role, phone: dto.phone },
      },
    });

    return { user: created };
  }

  async getUser(user: JwtPayload, id: string) {
    const found = await this.prisma.user.findFirst({
      where: { id, clientId: user.clientId },
      // Explicit safe columns (no passwordHash / fcmToken / sessionsInvalidBefore) + the same relations as before.
      select: { ...AdminCoreService.ADMIN_USER_SAFE_SELECT, channelPartner: true, salesUser: true },
    });
    if (!found) throw new NotFoundException('User not found');
    // P5 audit F2: a non-owner must not read an operator account's details (mirrors listUsers +
    // assertCanManageTarget). A staff's tenant is 'gifsy' = operators only → NotFound for them.
    if (user.role === 'GIFSY_STAFF' && (found.role === 'GIFSY_ADMIN' || found.role === 'GIFSY_STAFF')) {
      throw new NotFoundException('User not found');
    }
    return { user: found };
  }

  async updateUser(user: JwtPayload, id: string, dto: UpdateUserDto) {
    const clientId = user.clientId;

    // Owner rule 2026-12-23 (after two independent audits): a GIFSY_STAFF may ONLY deactivate / reactivate —
    // the body may carry `status` (ACTIVE or INACTIVE) and nothing else. Any phone / role / name / email (or
    // other) field is refused before any read: a phone edit on ANY login (outlet, MIS, sales, vendor) would let
    // the staff member OTP-login as that user (e.g. redeem an outlet's points). Empty / non-status bodies too.
    if (user.role === 'GIFSY_STAFF') {
      const otherFields = Object.entries(dto ?? {}).filter(([k, v]) => k !== 'status' && v !== undefined);
      if (otherFields.length > 0 || (dto?.status !== 'ACTIVE' && dto?.status !== 'INACTIVE')) {
        throw new ForbiddenException(AdminCoreService.STAFF_STATUS_ONLY_MSG);
      }
    }

    const target = await this.prisma.user.findFirst({ where: { id, clientId } });
    if (!target) throw new NotFoundException('User not found');

    // Operator-row guard — a non-owner (e.g. a GIFSY_STAFF with users:write) must never
    // mutate a platform-operator account via this surface (Finding A — owner takeover).
    this.assertCanManageTarget(user, target);
    // A staff caller may not deactivate / reactivate a CLIENT_ADMIN or a VENDOR login (owner 2026-12-23).
    this.assertStaffMayManageTarget(user, target);

    // Staff status transitions (owner 2026-12-24, staging real-login check): ONLY ACTIVE → INACTIVE (deactivate) and
    // INACTIVE → ACTIVE (reactivate). Never activate a PENDING_VERIFICATION / SUSPENDED user (that could skip KYC /
    // a suspension), never "deactivate" a pending one, no no-op writes. The write below is also pinned to the status
    // read here (staffFromStatus), so a status change in between → 409, never a transition the rule forbids.
    let staffFromStatus: UserStatus | undefined;
    if (user.role === 'GIFSY_STAFF') {
      if (dto.status === 'ACTIVE' && target.status !== 'INACTIVE') {
        throw new ForbiddenException(AdminCoreService.STAFF_REACTIVATE_ONLY_MSG);
      }
      if (dto.status === 'INACTIVE' && target.status !== 'ACTIVE') {
        throw new ForbiddenException(AdminCoreService.STAFF_DEACTIVATE_ONLY_MSG);
      }
      staffFromStatus = target.status as UserStatus;
    }

    // Deactivation guards — fire when the status is set to anything other than
    // ACTIVE (INACTIVE / SUSPENDED / PENDING_VERIFICATION), so a SUSPEND can't
    // bypass the self-lockout / last-admin protections. Never fire on
    // reactivation (→ ACTIVE) or other field edits (status undefined).
    const deactivating = dto.status !== undefined && dto.status !== 'ACTIVE';
    if (deactivating) {
      // Self-deactivate guard: an admin cannot lock themselves out.
      if (id === user.sub) {
        throw new BadRequestException('You cannot deactivate your own account');
      }
      // Last-active-admin guard: never leave a tenant with zero active admins.
      if (target.role === 'GIFSY_ADMIN' || target.role === 'CLIENT_ADMIN') {
        const activeAdmins = await this.prisma.user.count({
          where: {
            clientId,
            status: 'ACTIVE',
            role: { in: ['GIFSY_ADMIN', 'CLIENT_ADMIN'] },
          },
        });
        if (activeAdmins <= 1) {
          throw new BadRequestException('Cannot deactivate the last active admin of this tenant');
        }
      }
    }

    // Reactivation re-check: reactivating a non-ACTIVE user (INACTIVE/SUSPENDED/PENDING) must
    // fail cleanly if the phone it would reclaim is now held by another ACTIVE user in the tenant.
    // Placed after the deactivation guard, before the phone-clash guard. Only an ACTIVE holder
    // reserves the number (partial index users_clientId_phone_active_key).
    const reactivating = dto.status === 'ACTIVE' && target.status !== 'ACTIVE';
    // A vacant position's (or a former employee's closed) login carries the synthetic placeholder
    // phone — it is not a person and must never be switched back on here (L1).
    if (reactivating && isSyntheticPlaceholderPhone(target.phone)) {
      throw new BadRequestException(VACANT_LOGIN_REACTIVATE_MSG);
    }
    if (reactivating) {
      const phoneToActivate = dto.phone ?? target.phone;
      const activeHolder = await this.prisma.user.count({
        where: { clientId, phone: phoneToActivate, status: 'ACTIVE', id: { not: id } },
      });
      if (activeHolder > 0) {
        throw new BadRequestException(
          'This phone number is already in use by another active user. Change the phone number before reactivating this account.',
        );
      }
    }

    // Phone-uniqueness guard: check BEFORE update to avoid Prisma P2002. Only an ACTIVE user
    // reserves a phone, so collide only with an ACTIVE holder (a freed number is reusable).
    if (dto.phone && dto.phone !== target.phone) {
      const clash = await this.prisma.user.findFirst({
        where: { phone: dto.phone, clientId, status: 'ACTIVE', id: { not: id } },
      });
      if (clash) throw new ConflictException('Phone number already in use');
    }

    // Email-uniqueness guard: same pre-check for @@unique([clientId, email]) so a colliding
    // email is a clean 409, not a Prisma P2002 → HTTP 500. Only when setting a new non-null email.
    if (dto.email && dto.email !== target.email) {
      const emailClash = await this.prisma.user.findFirst({
        where: { email: dto.email, clientId, id: { not: id } },
      });
      if (emailClash) throw new ConflictException('Email address already in use');
    }

    // GLB-4: validate the requested role change BEFORE any write; silently skip
    // the guard when no role change is requested (dto.role is absent).
    if (dto.role !== undefined) {
      this.assertRoleAssignable(user, dto.role);
      this.assertNotZonalRoleChange(target.role, dto.role);
    }

    const phoneChanged = Boolean(dto.phone && dto.phone !== target.phone);

    // Build an explicit allow-listed update object — do NOT spread dto directly,
    // which would let any future DTO field silently reach Prisma.
    const updateData: Prisma.UserUpdateInput = { updatedAt: new Date() };
    if (dto.name     !== undefined) updateData.name   = dto.name;
    if (dto.email    !== undefined) updateData.email  = dto.email;
    if (dto.status   !== undefined) updateData.status = dto.status;
    if (dto.role     !== undefined) updateData.role   = dto.role;
    if (dto.phone    !== undefined) updateData.phone  = dto.phone;
    // On reactivation, fully restore a soft-deleted account by clearing deletedAt (owner decision
    // #2). Only on reactivation — a plain deactivation/soft-delete must never clear deletedAt.
    if (reactivating) updateData.deletedAt = null;

    // Defense-in-depth: scope the write to the tenant so a race between the
    // findFirst gate above and the write cannot affect a row from another tenant.
    // Belt-and-suspenders: the partial unique index users_clientId_phone_active_key is the real
    // guard — if two reactivations race past the pre-check above, one hits P2002. Map it to the
    // same clean English error instead of leaking a Prisma 500.
    // Staff (audit F2 TOCTOU): the write is ALSO pinned to "target is still not a protected role", so a role
    // change between the read above and this write can't let a staff status change land on a client admin /
    // vendor / operator — count 0 → 409 below. Non-staff: no extra condition (unchanged).
    // Staff: ALSO pinned to the status the transition rule was checked against (staffFromStatus).
    const staffGuard: Prisma.UserWhereInput = {
      ...this.staffWriteGuard(user),
      ...(staffFromStatus ? { status: staffFromStatus } : {}),
    };
    let count: number;
    try {
      ({ count } = await this.prisma.user.updateMany({
        where: { id, clientId, ...staffGuard },
        data: updateData,
      }));
    } catch (e) {
      // Backstops BOTH a racing reactivation and a racing plain phone-edit past the pre-check.
      // Path-aware copy: only mention "reactivating" when that's what happened.
      if (isActivePhoneConflict(e)) {
        throw new BadRequestException(
          reactivating
            ? 'This phone number is already in use by another active user. Change the phone number before reactivating this account.'
            : ACTIVE_PHONE_IN_USE_MSG,
        );
      }
      throw e;
    }
    if (count === 0) {
      // Staff: the target was found a moment ago, so a miss means it changed under us (role / removal) → 409.
      if (user.role === 'GIFSY_STAFF') throw new ConflictException(AdminCoreService.STAFF_TARGET_CHANGED_MSG);
      // Row vanished between the gate and the write (race), or clientId mismatch.
      throw new NotFoundException('User not found');
    }

    // Re-fetch the full row to return the correct updated state.
    const updated = await this.prisma.user.findFirst({
      where: { id, clientId },
      select: AdminCoreService.ADMIN_USER_SAFE_SELECT, // never passwordHash / fcmToken in the response
    });

    // Force re-login on all devices when the account's authority changes: a phone (login
    // identity) change, a deactivation/suspension, OR a role change. Mirrors the dedicated
    // staff-panel path (gifsy-staff.service) so deactivating/demoting a user via THIS generic
    // admin path can't leave a live, renewable session behind — the refresh path does NOT
    // re-check status, so an un-swept deactivated user would keep minting successors for the
    // full 7-day window (RBAC Option-X P4 red-team, Finding B). revokeAllSessionsForUser
    // stamps sessionsInvalidBefore BEFORE the sweep so an in-flight refresh can't out-race it.
    const roleChanged = dto.role !== undefined && dto.role !== target.role;
    if (phoneChanged || deactivating || roleChanged) {
      await this.revokeAllSessionsForUser(id);
    }

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'USER',
        entityId: id,
        actorId: user.sub,
        metadata: { ...dto },
      },
    });

    return { user: updated };
  }

  async deleteUser(user: JwtPayload, id: string) {
    const clientId = user.clientId;

    // Owner decision 2026-12-23: a GIFSY_STAFF may only deactivate / reactivate — soft-delete is refused outright,
    // even for a staff role granted the reserved users:delete (Lock 1 lets the owner grant it; this surface still
    // refuses it). Before any read. The guards below stay as defense-in-depth.
    if (user.role === 'GIFSY_STAFF') throw new ForbiddenException(AdminCoreService.STAFF_STATUS_ONLY_MSG);

    if (id === user.sub) throw new BadRequestException('Cannot delete your own account');

    const target = await this.prisma.user.findFirst({ where: { id, clientId } });
    if (!target) throw new NotFoundException('User not found');

    // Operator-row guard — deleting an operator account is owner-only (Finding A family).
    // DELETE already requires the reserved users:delete, but defense-in-depth: a granted
    // reserved key must still not let a staff soft-delete the owner / a fellow operator.
    this.assertCanManageTarget(user, target);
    // users:delete is reserved but grantable (Lock 1 only) — a staff holding it still may not
    // soft-delete (= deactivate) a client admin or a vendor login (owner 2026-12-23).
    this.assertStaffMayManageTarget(user, target);

    // Soft delete — scoped to tenant for defense-in-depth; for staff ALSO role-pinned (audit F2 TOCTOU).
    const { count: deleteCount } = await this.prisma.user.updateMany({
      where: { id, clientId, ...this.staffWriteGuard(user) },
      data: { status: 'INACTIVE', deletedAt: new Date() },
    });
    if (deleteCount === 0) {
      if (user.role === 'GIFSY_STAFF') throw new ConflictException(AdminCoreService.STAFF_TARGET_CHANGED_MSG);
      throw new NotFoundException('User not found');
    }

    // A soft-deleted (deactivated) account must lose its live sessions too — the refresh path
    // does not re-check status, so without this the deleted user keeps renewing for up to 7d
    // (same hole as the deactivate path, Finding B). Stamp-before-sweep via the shared helper.
    await this.revokeAllSessionsForUser(id);

    await this.prisma.auditLog.create({
      data: {
        action: 'DELETE',
        entityType: 'USER',
        entityId: id,
        actorId: user.sub,
      },
    });

    return { message: 'User deleted successfully' };
  }

  // ── bulk-edit ──────────────────────────────────────────────────────────────

  async bulkEditUsers(user: JwtPayload, dto: BulkEditUsersDto) {
    const clientId = user.clientId;
    const action = dto.action;

    // ── DEMO_MODE (dev/staging only) ──────────────────────────────────────────
    // Defense-in-depth: never short-circuit a real bulk edit into a fabricated
    // "(demo mode)" response in production, even if DEMO_MODE is misconfigured there.
    if (process.env.DEMO_MODE === 'true' && process.env.NODE_ENV !== 'production') {
      if (action === 'resign') {
        return { resigned: (dto.employeeCodes ?? []).length, message: 'Resigned (demo mode)' };
      }
      if (action === 'reassign_outlet') {
        return { reassigned: (dto.outletIds ?? []).length, message: 'Reassigned (demo mode)' };
      }
      throw new BadRequestException(`Unknown action: ${action}`);
    }

    // ── Resign ──────────────────────────────────────────────────────────────
    if (action === 'resign') {
      const employeeCodes = dto.employeeCodes;
      if (!Array.isArray(employeeCodes) || employeeCodes.length === 0) {
        throw new BadRequestException('employeeCodes must be a non-empty array');
      }
      if (employeeCodes.length > 200) {
        throw new BadRequestException('Maximum 200 employees per bulk-resign request');
      }

      const salesUsers = await this.prisma.salesUser.findMany({
        where: { employeeCode: { in: employeeCodes }, deletedAt: null, user: { clientId } },
        select: { id: true, userId: true, employeeCode: true, user: { select: { role: true } } },
      });

      if (salesUsers.length === 0) {
        throw new BadRequestException('No active employees found for the given codes');
      }

      // Resign sets the linked logins INACTIVE (a deactivation — staff may do it). A staff caller may not
      // deactivate a client admin or a vendor login (owner 2026-12-23) — refuse the WHOLE request (never a
      // silent partial) naming the codes. The write below is also role-pinned for staff (audit F2 TOCTOU).
      if (user.role === 'GIFSY_STAFF') {
        const protectedCodes = salesUsers
          .filter((s) => {
            const r = (s as { user?: { role?: string } | null }).user?.role;
            return r === 'CLIENT_ADMIN' || r === 'VENDOR';
          })
          .map((s) => s.employeeCode);
        if (protectedCodes.length > 0) {
          throw new ForbiddenException(
            `Client admin and vendor accounts can only be changed by the Gifsy owner. Remove ${protectedCodes.join(', ')} from the list and try again.`,
          );
        }
      }
      const staffGuard = this.staffWriteGuard(user);

      const salesUserIds = salesUsers.map((s) => s.id);
      const userIds = salesUsers.map((s) => s.userId);
      const now = new Date();
      // ZTMSE: removing an NSM moves the zonal admins below it to the next NSM up (same transaction).
      const resyncZonal = await this.tenantHasZonalLevel(clientId);

      await this.prisma.$transaction(async (tx) => {
        await tx.salesUser.updateMany({
          where: { id: { in: salesUserIds } },
          data: { isActive: false, deletedAt: now },
        });
        if (resyncZonal) await resyncZonalReporting(tx, clientId);

        const deactivated = await tx.user.updateMany({
          where: { id: { in: userIds }, ...staffGuard },
          data: { status: 'INACTIVE' },
        });
        // Staff: a login that became protected since the read was skipped by the pinned WHERE → roll the whole
        // resign back (409) rather than resign some and silently leave others.
        if (user.role === 'GIFSY_STAFF' && deactivated?.count !== new Set(userIds.filter(Boolean)).size) {
          throw new ConflictException(AdminCoreService.STAFF_TARGET_CHANGED_MSG);
        }

        await tx.salesUserAssignment.updateMany({
          where: { salesUserId: { in: salesUserIds }, unassignedAt: null },
          data: { unassignedAt: now },
        });

        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'SALES_USER',
            entityId: 'BULK',
            actorId: user.sub,
            newValues: { status: 'RESIGNED', employeeCodes },
            metadata: { action: 'bulk_resign', count: salesUsers.length },
          },
        });
      });

      // F4/K3 (security): a resigned rep must lose their live sessions NOW — the refresh path does not re-check
      // status, so without this a resigned rep's token kept working for up to the session window. Same shared
      // stamp-before-sweep helper as deleteUser / deactivate, per user AFTER the commit. A revoke failure is
      // logged loudly and returned (with the employee code) — the resign itself already succeeded, never a 500.
      const failures = await this.revokeSessionsAfterCommit(userIds, 'bulk_resign');
      const codeByUserId = new Map(salesUsers.map((s) => [s.userId, s.employeeCode]));

      return {
        resigned: salesUsers.length,
        notFound: employeeCodes.length - salesUsers.length,
        ...(failures.length
          ? {
              sessionRevokeFailures: failures.map((f) => ({ employeeCode: codeByUserId.get(f.userId) ?? f.userId, error: f.error })),
              message: `Resigned ${salesUsers.length}, but ${failures.length} login(s) could not be signed out — log them out manually.`,
            }
          : {}),
      };
    }

    // ── Reassign outlet XSR ─────────────────────────────────────────────────
    if (action === 'reassign_outlet') {
      const outletIds = dto.outletIds;
      const newXsrEmployeeCode = dto.newXsrEmployeeCode;

      if (!Array.isArray(outletIds) || outletIds.length === 0) {
        throw new BadRequestException('outletIds must be a non-empty array');
      }
      if (!newXsrEmployeeCode || typeof newXsrEmployeeCode !== 'string') {
        throw new BadRequestException('newXsrEmployeeCode is required');
      }
      if (outletIds.length > 200) {
        throw new BadRequestException('Maximum 200 outlets per reassignment request');
      }

      // Validate new XSR — MUST be tenant-scoped (no cross-tenant assignment).
      const newXsr = await this.prisma.salesUser.findFirst({
        where: { employeeCode: newXsrEmployeeCode.trim(), deletedAt: null, isActive: true, clientId },
        select: { id: true, hierarchyLevel: { select: { code: true, name: true } } },
      });
      if (!newXsr) {
        throw new BadRequestException(
          `XSR with employee code ${newXsrEmployeeCode} not found or inactive`,
        );
      }
      // ZTMSE: a zonal admin (side position) never holds outlets.
      const newLevel = (newXsr as { hierarchyLevel?: { code?: string | null; name?: string | null } | null }).hierarchyLevel;
      if (isSideLevel(newLevel?.code)) {
        throw new BadRequestException(
          `${newXsrEmployeeCode.trim()} is a ${newLevel?.name?.trim() || 'zonal admin'} — outlets can only be given to someone in the reporting chain.`,
        );
      }

      // Verify outlets exist; scope by the outlet's OWN clientId.
      const outlets = await this.prisma.outlet.findMany({
        where: { id: { in: outletIds }, deletedAt: null, clientId },
        select: { id: true, partnerId: true },
      });
      if (outlets.length === 0) {
        throw new BadRequestException('No active outlets found for the given IDs');
      }

      const now = new Date();

      await this.prisma.$transaction(async (tx) => {
        for (const outlet of outlets) {
          await tx.salesUserAssignment.updateMany({
            where: { outletId: outlet.id, unassignedAt: null },
            data: { unassignedAt: now },
          });

          await tx.salesUserAssignment.create({
            data: {
              salesUserId: newXsr.id,
              outletId: outlet.id,
              partnerId: outlet.partnerId,
              assignedAt: now,
            },
          });
        }

        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'OUTLET',
            entityId: 'BULK',
            actorId: user.sub,
            newValues: { newXsrEmployeeCode, outletIds },
            metadata: { action: 'bulk_reassign_outlet', count: outlets.length },
          },
        });
      });

      // Notify the new XSR of the outlet(s) reassigned to them for KYC.
      await this.salesNotifications.outletsAssigned(clientId, newXsr.id, outlets.length);

      return { reassigned: outlets.length, notFound: outletIds.length - outlets.length };
    }

    throw new BadRequestException(
      `Unknown action: ${action}. Valid actions: resign, reassign_outlet`,
    );
  }

  // ════════════════════════════════════════════════════════════════════════
  // SALES-USERS — single-record employee edit (admin/sales-users/:id)
  // ════════════════════════════════════════════════════════════════════════

  /**
   * PATCH /v1/admin/sales-users/:id (`:id` = the SalesUser id) — edit ONE employee
   * directly. An employee = a `User` (login) linked 1:1 to a `SalesUser` (hierarchy)
   * via `SalesUser.userId`. Today the hierarchy side is only editable via the bulk
   * "Employee Hierarchy" Excel upload (saveHierarchyConfig → persistHierarchy); this
   * is the in-app single-record equivalent, mirroring exactly what that upload writes.
   *
   * EDITABLE: name / phone / email (User) + hierarchyLevelId / reportingToId (SalesUser).
   * The User and SalesUser rows are updated together in ONE $transaction so they can
   * never drift. Session revocation (phone / role change) reuses the shared
   * revokeAllSessionsForUser helper AFTER the commit — identical to updateUser, so
   * the stamp-before-sweep guarantee is preserved and the logic is not duplicated.
   *
   * Guards reuse updateUser's exactly (no duplicate-and-drift):
   *   - assertCanManageTarget — a non-owner (GIFSY_STAFF) may not edit an operator account.
   *   - ACTIVE-scoped phone-uniqueness pre-check + isActivePhoneConflict P2002 mapping,
   *     updating the SAME User row IN PLACE by id (never a create → no orphan-User bug).
   *   - email uniqueness pre-check (@@unique([clientId, email])).
   *
   * ROLE/LEVEL drift trap: role lives in TWO places. A hierarchyLevelId change updates
   * SalesUser.hierarchyLevelId AND sets User.role to the matching coarse bucket via
   * mapRoleCodeToUserRole — in the SAME transaction — and revokes sessions on the role change.
   *
   * REPORTS-TO cycle guard: reportingToId must reference an existing ACTIVE SalesUser in
   * the tenant, must not equal the employee itself, and must NOT be inside the employee's
   * own descendant subtree (reuses descendantSalesUserIds from the sales access helper).
   */
  async updateEmployee(caller: JwtPayload, salesUserId: string, dto: UpdateEmployeeDto) {
    const clientId = caller.clientId;

    // Load the SalesUser + its linked User, scoped to the caller's tenant. 404 for an
    // unknown id or one in another tenant (never leak / edit a cross-tenant employee).
    const salesUser = await this.prisma.salesUser.findFirst({
      where: { id: salesUserId, clientId },
      include: { user: true, hierarchyLevel: { select: { code: true, name: true } } },
    });
    if (!salesUser || !salesUser.user) throw new NotFoundException('Employee not found');
    const target = salesUser.user;
    // ZTMSE (owner 2026-12-10): a zonal admin is a SIDE position — its reporting line follows its zone.
    const currentLevelCode = (salesUser as { hierarchyLevel?: { code?: string | null } | null }).hierarchyLevel?.code ?? null;
    const isZonalPosition = isSideLevel(currentLevelCode);
    const ownLevelName = (salesUser as { hierarchyLevel?: { name?: string | null } | null }).hierarchyLevel?.name?.trim() || 'zonal admin';

    // Operator-row guard — a non-owner (e.g. a GIFSY_STAFF with the hierarchy permission)
    // must never mutate a platform-operator login through this surface (Finding A family).
    this.assertCanManageTarget(caller, target);
    // Defense-in-depth: an employee login is normally a sales role, but a CLIENT_ADMIN linked to a
    // position (an owner role change) must still be out of a staff caller's reach (owner 2026-12-23).
    this.assertStaffMayManageTarget(caller, target);

    // ── Vacate / fill a position (owner rule 2026-11-24) ──────────────────────
    // Clearing BOTH name and phone marks the position VACANT (the employee left) — the exact
    // end state the bulk upload writes for a blank-name + blank-mobile row (persistHierarchy):
    // User → synthetic '__vacant__:<code>' phone + '(vacant) <code>' name + INACTIVE (frees the
    // real phone: only an ACTIVE row reserves (clientId, phone)); SalesUser → isActive:false.
    // Employee code, level, reporting line and outlet assignments are untouched, and sessions
    // are revoked after the commit (K3). Clearing only ONE of the two is ambiguous → 400.
    // A vacant position is FILLED by entering both a new name and a real phone (→ ACTIVE again).
    const nameBlank = typeof dto.name === 'string' && dto.name.trim() === '';
    const phoneBlank = typeof dto.phone === 'string' && dto.phone.trim() === '';
    const wasVacant = isVacantPlaceholderUser(target);
    let vacating = false;
    let filling = false;
    if (nameBlank || phoneBlank) {
      if (!(nameBlank && phoneBlank)) throw new BadRequestException(VACATE_NEEDS_BOTH_MSG);
      vacating = !wasVacant; // already vacant → name/phone stay as they are (idempotent)
      // Never lock yourself out through this surface (mirrors updateUser's self-deactivate guard).
      if (vacating && target.id === caller.sub) {
        throw new BadRequestException("You can't mark your own position vacant.");
      }
    } else if (wasVacant && (dto.name !== undefined || dto.phone !== undefined)) {
      if (dto.name === undefined || dto.phone === undefined) {
        throw new BadRequestException(FILL_VACANT_NEEDS_BOTH_MSG);
      }
      filling = true;
    }

    // ── Phone uniqueness (ACTIVE-scoped) — mirror updateUser ──────────────────
    // Only an ACTIVE user reserves a phone (partial index users_clientId_phone_active_key),
    // so collide only with an ACTIVE holder other than this same User row.
    const phoneChanged = !phoneBlank && Boolean(dto.phone && dto.phone !== target.phone);
    if (phoneChanged) {
      const clash = await this.prisma.user.findFirst({
        where: { phone: dto.phone, clientId, status: 'ACTIVE', id: { not: target.id } },
      });
      if (clash) throw new ConflictException('Phone number already in use');
    }

    // ── Email uniqueness — mirror updateUser ──────────────────────────────────
    // Vacating clears the email (owner decision b), so a sent email is ignored then. Filling
    // creates a NEW login, so ANY holder (incl. the old record) is a clash.
    if (!vacating && dto.email && (filling || dto.email !== target.email)) {
      const emailClash = await this.prisma.user.findFirst({
        where: { email: dto.email, clientId, ...(filling ? {} : { id: { not: target.id } }) },
      });
      if (emailClash) throw new ConflictException('Email address already in use');
    }

    // ── Level change → SalesUser.hierarchyLevelId + User.role (drift trap) ────
    const levelChanged =
      dto.hierarchyLevelId !== undefined && dto.hierarchyLevelId !== salesUser.hierarchyLevelId;
    let newUserRole: UserRole | undefined;
    let newLevelCode: string | undefined;
    if (levelChanged) {
      // The target level MUST belong to this tenant (SalesHierarchyLevel is per-tenant).
      const level = await this.prisma.salesHierarchyLevel.findFirst({
        where: { id: dto.hierarchyLevelId, clientId },
        select: { id: true, code: true, name: true },
      });
      if (!level) throw new BadRequestException('Hierarchy level not found in this tenant');
      // ZTMSE: a position never moves between the reporting chain and the zonal side level here (both ways) —
      // zonal admins are added on the Employee hierarchy page's own panel (they need a zone, a ZONAL_ADMIN login).
      if (isSideLevel(level.code) !== isZonalPosition) {
        throw new BadRequestException(
          isZonalPosition
            ? `A ${ownLevelName} cannot be moved into the reporting chain. Remove them and add the person to the chain instead.`
            : `Someone in the reporting chain cannot be made a ${(level as { name?: string }).name?.trim() || 'zonal admin'} here. Add them in the ${(level as { name?: string }).name?.trim() || 'zonal admin'} panel on the Employee hierarchy page instead.`,
        );
      }
      // Role is stored in TWO places — keep the coarse User.role bucket in lock-step with the
      // fine SalesUser level, exactly as the bulk upload does (persistHierarchy).
      newUserRole = mapRoleCodeToUserRole(level.code);
      newLevelCode = level.code;
      // Defense-in-depth: the derived bucket is always a sales role, but re-assert the caller
      // is permitted to assign it (never lets this path mint a privileged role).
      this.assertRoleAssignable(caller, newUserRole);

      // A ROLE/level change is blocked while the employee still holds outlets or has team
      // members reporting to them — their outlets/team don't move up a level automatically,
      // so reassign/replace first. This mirrors the bulk Employee-Hierarchy upload guard so
      // the pencil edit and the bulk upload behave identically. (A pure reporting-manager
      // change is NOT gated — that path is always allowed; see the cycle guard below.)
      const [activeOutletCount, subReportCount] = await Promise.all([
        this.prisma.salesUserAssignment.count({
          where: { salesUserId, unassignedAt: null },
        }),
        this.prisma.salesUser.count({
          where: { reportingToId: salesUserId, deletedAt: null, isActive: true },
        }),
      ]);
      if (activeOutletCount > 0) {
        throw new BadRequestException(
          'This employee has outlets assigned. Reassign all outlets before changing their role/level.',
        );
      }
      if (subReportCount > 0) {
        throw new BadRequestException(
          'This employee has team members reporting to them. Reassign their team before changing their role/level.',
        );
      }
    }

    // ── Reporting-to cycle guard ──────────────────────────────────────────────
    // undefined → no change; null → clear (top of tree); a string → validate + cycle-check.
    const reportingProvided = dto.reportingToId !== undefined;
    const newReportingToId: string | null = dto.reportingToId ?? null;
    if (reportingProvided && isZonalPosition && newReportingToId !== (salesUser.reportingToId ?? null)) {
      throw new BadRequestException(
        `A ${ownLevelName}'s reporting line follows their zone — change their zone (pick a ZNM) instead.`,
      );
    }
    if (reportingProvided && newReportingToId !== null) {
      // (b) must not be the employee itself.
      if (newReportingToId === salesUserId) {
        throw new BadRequestException('An employee cannot report to themselves');
      }
      // (a) must reference an existing ACTIVE SalesUser in the same tenant — or a VACANT position
      // (the bulk upload also lets a row report to a vacant manager; approvals skip it upward).
      const manager = await this.prisma.salesUser.findFirst({
        where: {
          id: newReportingToId,
          clientId,
          deletedAt: null,
          OR: [
            { isActive: true },
            { user: { phone: { startsWith: VACANT_PHONE_PREFIX }, status: { not: 'ACTIVE' } } },
          ],
        },
        select: { id: true, hierarchyLevel: { select: { code: true, name: true } } },
      });
      if (!manager) {
        throw new BadRequestException('Reporting manager not found or is inactive in this tenant');
      }
      // ZTMSE: nobody reports to a zonal admin (a side position, never on anyone's upward chain).
      const mgrLevel = (manager as { hierarchyLevel?: { code?: string | null; name?: string | null } | null }).hierarchyLevel;
      if (isSideLevel(mgrLevel?.code)) {
        throw new BadRequestException(
          `Nobody can report to a ${mgrLevel?.name?.trim() || 'zonal admin'}. Pick someone in the reporting chain.`,
        );
      }
      // (c) must NOT be inside the employee's own descendant subtree (would create a cycle).
      const edges = await this.prisma.salesUser.findMany({
        where: { clientId },
        select: { id: true, reportingToId: true },
      });
      const subtree = descendantSalesUserIds(salesUserId, edges);
      if (subtree.has(newReportingToId)) {
        throw new BadRequestException(
          'Cannot set the reporting manager to the employee or one of their own reports (would create a cycle)',
        );
      }
    }

    // ── Build the allow-listed update payloads ───────────────────────────────
    const userData: Prisma.UserUpdateManyMutationInput = { updatedAt: new Date() };
    if (dto.name !== undefined && !nameBlank) userData.name = dto.name.trim();
    if (dto.email !== undefined) userData.email = dto.email;
    if (dto.phone !== undefined && !phoneBlank) userData.phone = dto.phone;
    if (levelChanged && newUserRole !== undefined) userData.role = newUserRole;

    const salesData: Prisma.SalesUserUncheckedUpdateManyInput = {};
    if (levelChanged) salesData.hierarchyLevelId = dto.hierarchyLevelId;
    if (reportingProvided) salesData.reportingToId = newReportingToId;

    if (vacating) {
      // Same values the bulk upload writes for a vacated person (shared helper): synthetic phone
      // (frees the real number), placeholder name, INACTIVE, and the person's email / avatar /
      // language / FCM token cleared (owner decision b). Push subscriptions are deleted in the tx.
      Object.assign(userData, vacatedUserData(salesUser.employeeCode));
      salesData.isActive = false;
    }

    const roleChanged = levelChanged && newUserRole !== undefined && newUserRole !== target.role;
    // FILL (owner decision a): the new person gets a BRAND-NEW login; the old row stays a closed
    // INACTIVE record (renamed "(former) <code>") keeping its notifications / tickets / login logs /
    // activity / installs. The position (SalesUser) is re-pointed — code / level / reporting line /
    // outlet assignments unchanged.
    let filledUserId: string | null = null;
    // ZTMSE: a level / reports-to change can move a ZNM (or an NSM) — every zonal admin's reporting line follows its
    // zone's NSM, re-synced in the SAME transaction (only on a tenant with the zonal level).
    const resyncZonal = (levelChanged || reportingProvided) && (await this.tenantHasZonalLevel(clientId));
    // ZTMSE review: a move that changes a zonal admin's NSM (a ZNM moved to another NSM, a ZNM's level changed, …)
    // is shown BEFORE saving — refused with the plain warning until the caller confirms (`confirmZonalMove`).
    if (resyncZonal) {
      const zonalWarning = await this.zonalMovePreview(
        clientId,
        salesUserId,
        reportingProvided ? newReportingToId : undefined,
        levelChanged ? newLevelCode : undefined,
      );
      if (zonalWarning && dto.confirmZonalMove !== true) {
        throw new ConflictException({ message: zonalWarning, details: { code: ZONAL_MOVE_CONFIRM_CODE, warning: zonalWarning } });
      }
    }

    // ── ONE transaction: User + SalesUser together (can't drift) + audit ──────────────────────
    // M3: every write is CONDITIONAL on the state we validated against (the login's phone + status
    // and the position still pointing at that login). Someone else saving first → 409, never a
    // silent overwrite (also covers two admins filling the same vacant position at once).
    try {
      await this.prisma.$transaction(async (tx) => {
        if (filling) {
          const created = await tx.user.create({
            data: {
              clientId,
              phone: dto.phone as string,
              name: (dto.name as string).trim(),
              email: dto.email ?? null,
              role: newUserRole ?? target.role,
              status: 'ACTIVE',
            },
            select: { id: true },
          });
          filledUserId = created.id;
          const repointed = await tx.salesUser.updateMany({
            where: { id: salesUserId, clientId, userId: target.id },
            data: { ...salesData, userId: created.id, isActive: true },
          });
          if (repointed.count !== 1) throw new ConflictException(POSITION_CHANGED_MSG);
          const closed = await tx.user.updateMany({
            where: { id: target.id, phone: target.phone, status: target.status },
            data: { name: formerEmployeeName(salesUser.employeeCode), updatedAt: new Date() },
          });
          if (closed.count !== 1) throw new ConflictException(POSITION_CHANGED_MSG);
        } else {
          const u = await tx.user.updateMany({
            where: { id: target.id, phone: target.phone, status: target.status },
            data: userData,
          });
          if (u.count !== 1) throw new ConflictException(POSITION_CHANGED_MSG);
          const su = await tx.salesUser.updateMany({
            where: { id: salesUserId, clientId, userId: target.id },
            data: salesData,
          });
          if (su.count !== 1) throw new ConflictException(POSITION_CHANGED_MSG);
          // No push may ever reach a departed person (H1).
          if (vacating) await tx.pushSubscription.deleteMany({ where: { userId: target.id } });
        }
        if (resyncZonal) await resyncZonalReporting(tx, clientId);

        await tx.auditLog.create({
          data: {
            action: 'UPDATE',
            entityType: 'SALES_USER',
            entityId: salesUserId,
            actorId: caller.sub,
            metadata: {
              event: 'admin_edit_employee',
              userId: filledUserId ?? target.id,
              employeeCode: salesUser.employeeCode,
              ...(vacating
                ? { vacated: true, previous: { name: target.name, phone: target.phone, email: target.email } }
                : {}),
              ...(filling ? { filledVacantPosition: true, previousUserId: target.id, newUserId: filledUserId } : {}),
              changes: filling
                ? {
                    name: (dto.name as string).trim(),
                    phone: dto.phone,
                    ...(dto.email !== undefined ? { email: dto.email } : {}),
                    status: 'ACTIVE',
                    ...(levelChanged ? { hierarchyLevelId: dto.hierarchyLevelId, role: newUserRole } : {}),
                    ...(reportingProvided ? { reportingToId: newReportingToId } : {}),
                  }
                : {
                    ...(userData.name !== undefined ? { name: userData.name } : {}),
                    ...(userData.email !== undefined ? { email: userData.email } : {}),
                    ...(userData.phone !== undefined ? { phone: userData.phone } : {}),
                    ...(userData.status !== undefined ? { status: userData.status } : {}),
                    ...(levelChanged ? { hierarchyLevelId: dto.hierarchyLevelId, role: newUserRole } : {}),
                    ...(reportingProvided ? { reportingToId: newReportingToId } : {}),
                  },
            },
          },
        });
      });
    } catch (e) {
      // Belt-and-suspenders: a race past the ACTIVE-phone pre-check hits the partial unique
      // index. Map it to the same clean domain error updateUser/createUser use, not a 500.
      if (isActivePhoneConflict(e)) throw new BadRequestException(ACTIVE_PHONE_IN_USE_MSG);
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Email address already in use');
      }
      throw e;
    }

    // ── After the commit: sign the departed / previous login out ─────────────────────────────
    // Vacate AND fill (M2) use the failure-tolerant helper: the change is already saved, so a
    // revoke failure is reported LOUDLY in the response (with a working retry) — never a 500.
    // (The login is INACTIVE either way, and auth refuses a non-ACTIVE user on refresh and on
    // every request — so a failed revoke cannot leave the person with access.)
    let revokeFailures: Array<{ userId: string; error: string }> = [];
    if (vacating || filling) {
      revokeFailures = await this.revokeSessionsAfterCommit(
        [target.id],
        vacating ? 'employee_vacated' : 'vacant_position_filled',
      );
    } else if (phoneChanged || roleChanged) {
      await this.revokeAllSessionsForUser(target.id);
    }

    // Re-fetch the joined row to return the correct updated state.
    const updated = await this.prisma.salesUser.findFirst({
      where: { id: salesUserId, clientId },
      // The login's safe columns only — never passwordHash / fcmToken / sessionsInvalidBefore in the response.
      include: { user: { select: AdminCoreService.ADMIN_USER_SAFE_SELECT }, hierarchyLevel: true },
    });

    return {
      employee: updated,
      ...(vacating ? { vacated: true } : {}),
      ...(filling ? { filled: true } : {}),
      ...(revokeFailures.length
        ? {
            sessionRevokeFailures: revokeFailures,
            signOutUserId: target.id,
            message: vacating
              ? 'Position marked vacant, but the previous person could not be signed out yet. Their login is already blocked; use "Retry sign-out" to finish.'
              : 'Position filled, but the previous login could not be signed out yet. It is already blocked; use "Retry sign-out" to finish.',
          }
        : {}),
    };
  }

  /**
   * POST /v1/admin/sales-users/:id/revoke-sessions { userId } — "Retry sign-out" after a vacate /
   * fill whose after-commit revoke failed. Same permission as the edit. Only a login that belongs
   * to THIS position may be signed out here: the position's current login, or a closed vacant /
   * former record of the same employee code (synthetic '__vacant__:<code>' phone).
   */
  async retryEmployeeSignOut(caller: JwtPayload, salesUserId: string, userId: string) {
    const clientId = caller.clientId;
    const salesUser = await this.prisma.salesUser.findFirst({
      where: { id: salesUserId, clientId },
      select: { id: true, userId: true, employeeCode: true },
    });
    if (!salesUser) throw new NotFoundException('Employee not found');
    const target = await this.prisma.user.findFirst({
      where: { id: userId, clientId },
      select: { id: true, role: true, phone: true },
    });
    const belongs =
      !!target &&
      (target.id === salesUser.userId || target.phone === syntheticPlaceholderPhone(salesUser.employeeCode));
    if (!target || !belongs) throw new NotFoundException('Login not found for this position');
    this.assertCanManageTarget(caller, target);
    this.assertStaffMayManageTarget(caller, target);
    const revoked = await this.revokeAllSessionsForUser(target.id);
    await this.prisma.auditLog.create({
      data: {
        action: 'LOGOUT',
        entityType: 'SESSION',
        entityId: target.id,
        actorId: caller.sub,
        metadata: { event: 'employee_sign_out_retry', salesUserId, employeeCode: salesUser.employeeCode, revoked },
      },
    });
    return { revoked };
  }

  /**
   * Options for the single-employee edit form: the tenant's hierarchy levels and the
   * list of active employees (as candidate reporting managers). Tenant-scoped. Drives
   * the Level + Reports-to dropdowns; the PATCH re-validates level-in-tenant + cycle.
   */
  async getEmployeeOptions(caller: JwtPayload) {
    const clientId = caller.clientId;
    const [levels, managers] = await Promise.all([
      this.prisma.salesHierarchyLevel.findMany({
        where: { clientId },
        select: { id: true, code: true, name: true, level: true },
        orderBy: { level: 'asc' },
      }),
      // Active employees AND vacant positions (L2 — the upload also allows reporting to a vacant
      // manager; approvals skip a vacant level upward). Vacant ones are labelled "Vacant (code)".
      this.prisma.salesUser.findMany({
        where: {
          clientId,
          deletedAt: null,
          OR: [
            { isActive: true },
            { user: { phone: { startsWith: VACANT_PHONE_PREFIX }, status: { not: 'ACTIVE' } } },
          ],
        },
        select: {
          id: true,
          employeeCode: true,
          hierarchyLevelId: true,
          user: { select: { name: true, phone: true, status: true } },
        },
        orderBy: { user: { name: 'asc' } },
      }),
    ]);
    return {
      levels,
      managers: managers.map((m) => {
        const vacant = isVacantPlaceholderUser(m.user);
        return {
          id: m.id,
          name: vacant ? `Vacant (${m.employeeCode})` : (m.user?.name ?? m.employeeCode),
          employeeCode: m.employeeCode,
          hierarchyLevelId: m.hierarchyLevelId,
          ...(vacant ? { vacant: true } : {}),
        };
      }),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // SETTINGS — admin/settings, admin/settings/config
  // ════════════════════════════════════════════════════════════════════════

  private static readonly SETTINGS_DEFAULTS: Record<string, unknown> = {
    holdingPeriodDays: 30,
    conversionRate: 1,
    // Two-stage KYC review SLA (replaces the old single slaTargetHours). Each is a
    // per-tenant configurable business-hours target: field stage (submitted → reached
    // Gifsy) and Gifsy stage (latest PENDING_GIFSY entry → decision).
    fieldSlaTargetHours: KYC_FIELD_SLA_DEFAULT,
    gifsySlaTargetHours: KYC_GIFSY_SLA_DEFAULT,
    // OTP knobs are sourced from the enforced auth constants (single source of truth)
    // so this default can never drift from what auth.service.ts actually enforces.
    maxOtpAttempts: OTP_MAX_ATTEMPTS,
    otpExpiryMinutes: OTP_EXPIRY_MINUTES,
    minRedemptionPoints: 100,
    maxDailyVisibilitySubmissions: 10,
    tdsRate: 0.1,
    tdsThresholdPaise: 2000000,
    programName: 'Loyalty Program',
    supportEmail: 'support@platform.com',
    supportPhone: '1800-XXX-XXXX',
  };

  /**
   * Setting keys that were removed and must never surface from getSettings, even if a stale
   * programSetting row still exists in a tenant DB (e.g. deoleo prod's pre-two-stage
   * `slaTargetHours`). Nothing reads these; skipping them keeps the payload honest.
   */
  private static readonly RETIRED_SETTING_KEYS: ReadonlySet<string> = new Set<string>([
    'slaTargetHours',
  ]);

  /** The OTP purposes a tenant can map to its own MSG91 template (mirrors OtpTemplatePurpose). */
  private static readonly OTP_TEMPLATE_PURPOSES: readonly OtpTemplatePurpose[] = [
    'login',
    'redemptionSelf',
    'kycConsent',
    'redemptionSales',
    'kycApproverDeclaration',
  ];

  /** A MSG91 template id is a 24-character hex string (e.g. Deoleo's `6a391d46…`). */
  private static readonly MSG91_TEMPLATE_ID_RE = /^[0-9a-f]{24}$/i;

  /**
   * Strictly validate the purposes an operator CHANGED → normalised (trimmed) partial map, or a 400.
   * At least one purpose; only the four known purposes; each a string that is '' (use the global
   * template) or a 24-hex MSG91 template id.
   */
  static validateOtpTemplateChanges(changes: unknown): Partial<OtpTemplatesSettings> {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new BadRequestException('changes must be an object of OTP purposes.');
    }
    const v = changes as Record<string, unknown>;
    const purposes = AdminCoreService.OTP_TEMPLATE_PURPOSES as readonly string[];
    const keys = Object.keys(v);
    if (keys.length === 0) throw new BadRequestException('No OTP template was changed.');
    const out: Partial<OtpTemplatesSettings> = {};
    for (const k of keys) {
      if (!purposes.includes(k)) {
        throw new BadRequestException(`otpTemplates.${k} is not a known OTP purpose.`);
      }
      const raw = v[k];
      if (typeof raw !== 'string') {
        throw new BadRequestException(`otpTemplates.${k} must be a string.`);
      }
      const id = raw.trim();
      if (id !== '' && !AdminCoreService.MSG91_TEMPLATE_ID_RE.test(id)) {
        throw new BadRequestException(
          `otpTemplates.${k} must be a 24-character MSG91 template id (0-9, a-f) or empty to use the global template.`,
        );
      }
      out[k as OtpTemplatePurpose] = id;
    }
    return out;
  }

  /** Normalise a STORED otpTemplates row value → the complete map (missing / non-string → ''). */
  private static storedOtpTemplates(value: unknown): OtpTemplatesSettings {
    const v = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const out = {} as OtpTemplatesSettings;
    for (const p of AdminCoreService.OTP_TEMPLATE_PURPOSES) {
      out[p] = typeof v[p] === 'string' ? (v[p] as string).trim() : '';
    }
    return out;
  }

  /** The OTP-templates card is per-tenant: an un-assumed (platform) session has no tenant to edit. */
  private static assertTenantContext(user: JwtPayload): void {
    if (user.role === 'GIFSY_ADMIN' && !user.assumed) {
      throw new BadRequestException('Switch into a brand first — OTP SMS templates are per tenant.');
    }
  }

  /**
   * GET /v1/admin/settings/otp-templates — the caller-tenant's STORED otpTemplates row (NOT the
   * fail-soft effective-settings view, which silently returns defaults on a read error: a card seeded
   * from that would look "all empty" and a later save could blank a live template). A DB error
   * propagates as an error, so the card shows Retry instead of an empty map. `clientId` is echoed so
   * the save can be bound to the tenant that was loaded.
   */
  async getOtpTemplates(user: JwtPayload): Promise<{ clientId: string; templates: OtpTemplatesSettings; stored: boolean }> {
    AdminCoreService.assertTenantContext(user);
    const row = await this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId: user.clientId, settingKey: 'otpTemplates' } },
      select: { settingValue: true },
    });
    return {
      clientId: user.clientId,
      templates: AdminCoreService.storedOtpTemplates(row?.settingValue),
      stored: !!row,
    };
  }

  /**
   * PUT /v1/admin/settings/otp-templates — save ONLY the changed purposes, merged server-side onto the
   * freshly-read STORED row (untouched purposes keep their stored ids, never blanked). Bound to the
   * loaded tenant: a dto.clientId that differs from the caller's current tenant is a 409. Persists via
   * upsertSetting (allowPlatformOnlyKey) so the PROGRAM_SETTINGS audit + cache bust fire as usual.
   */
  async saveOtpTemplates(user: JwtPayload, dto: SaveOtpTemplatesDto) {
    AdminCoreService.assertTenantContext(user);
    if (dto.clientId !== user.clientId) {
      throw new ConflictException(
        'The brand changed in another tab since this card loaded — reload the page and try again. Nothing was saved.',
      );
    }
    const changes = AdminCoreService.validateOtpTemplateChanges(dto.changes);
    const row = await this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId: user.clientId, settingKey: 'otpTemplates' } },
      select: { settingValue: true },
    });
    const merged: OtpTemplatesSettings = { ...AdminCoreService.storedOtpTemplates(row?.settingValue), ...changes };
    await this.upsertSetting(
      user,
      {
        key: 'otpTemplates',
        value: merged,
        category: 'otp',
        description: "Per-purpose MSG91 OTP template ids ('' = global MSG91_OTP_TEMPLATE_ID).",
      },
      { allowPlatformOnlyKey: true },
    );
    return { clientId: user.clientId, templates: merged };
  }

  // ── National holiday calendar (platform-global) ────────────────────────────
  // The KYC review-SLA counts only business hours (Mon–Fri) and PAUSES on this calendar
  // (owner decision 2026-08-10). Storage + defaults + the SLA date-set live in the shared
  // common/holiday-calendar module (used identically by kyc.service slaMetrics), so nothing
  // drifts between the two SLA engines. GIFSY_ADMIN edits it; CLIENT_ADMIN can read it (their
  // KYC list ages rows against it).

  /**
   * The platform national holiday calendar, for the settings UI. Returns the stored override
   * (an array of { date, label }) if present, else the gazetted-national code default. Sorted.
   */
  async getNationalHolidays(): Promise<{ holidays: Holiday[] }> {
    const row = await this.prisma.programSetting.findFirst({
      where: { clientId: HOLIDAY_CLIENT_ID, settingKey: NATIONAL_HOLIDAYS_KEY },
      select: { settingValue: true },
    });
    return { holidays: normalizeHolidays(row?.settingValue) };
  }

  /**
   * Replace the platform national holiday calendar. GIFSY_ADMIN only (role-enforced on the
   * controller; re-checked here). Validates every entry (strict real YYYY-MM-DD + non-empty
   * label), de-dups by date, sorts, and upserts the single platform row.
   */
  async setNationalHolidays(user: JwtPayload, dto: SetHolidaysDto): Promise<{ holidays: Holiday[] }> {
    // RBAC Option-X: GIFSY_STAFF (permission-gated) is a platform operator
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Gifsy Admin only');

    const byDate = new Map<string, string>();
    for (const h of dto.holidays ?? []) {
      const date = (h?.date ?? '').trim();
      const label = (h?.label ?? '').trim();
      if (!isValidIsoDate(date)) {
        throw new BadRequestException(`Invalid holiday date "${h?.date}" — expected a real YYYY-MM-DD.`);
      }
      if (!label) {
        throw new BadRequestException(`Holiday ${date} is missing a label.`);
      }
      byDate.set(date, label); // last write wins on a duplicate date
    }
    const holidays: Holiday[] = [...byDate.entries()]
      .map(([date, label]) => ({ date, label }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Holiday[] is a plain JSON array; cast to Prisma's JSON input type (the object element
    // type lacks the index signature Prisma's InputJsonValue expects).
    const settingValue = holidays as unknown as Prisma.InputJsonValue;
    await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId: HOLIDAY_CLIENT_ID, settingKey: NATIONAL_HOLIDAYS_KEY } },
      create: {
        clientId: HOLIDAY_CLIENT_ID,
        settingKey: NATIONAL_HOLIDAYS_KEY,
        settingValue,
        category: 'kyc',
      },
      update: { settingValue },
    });
    return { holidays };
  }

  // ── Report recipients (platform-global) ────────────────────────────────────
  // The email addresses that receive the internal Daily Operations Digest (with the legacy
  // creditsPayouts ∪ kycActionables fallback when no dailyDigest list was ever saved). Storage +
  // defaults + normalizer live in the shared common/report-recipients module (used identically by
  // the scheduled-report runner), so the configured list and the send logic can never drift.
  // Gifsy operators only — BOTH the read and the write (tenant admins can neither see nor set it).
  // Internal-only: every address must be on an allowed domain (REPORTS_RECIPIENT_DOMAINS, default
  // gifsy.in) — refused on save here, and dropped (loudly) again at send time by the runner.

  /**
   * The platform digest recipient list, for the settings UI. Returns the EFFECTIVE list (stored
   * dailyDigest, else the legacy-lists union), normalized; empty when no row exists. Also returns
   * where it came from (`source`: saved / legacy / none), the allowed domains, and any address in
   * the list that is NOT on an allowed domain (`blocked` — it will not receive the digest).
   */
  async getReportRecipients(): Promise<ReportRecipientsView> {
    const row = await this.prisma.programSetting.findFirst({
      where: { clientId: REPORTS_CLIENT_ID, settingKey: REPORT_RECIPIENTS_KEY },
      select: { settingValue: true },
    });
    const { dailyDigest, source } = resolveReportRecipients(row?.settingValue);
    const allowedDomains = allowedRecipientDomains();
    const { blocked } = splitRecipientsByDomain(dailyDigest, allowedDomains);
    return { recipients: { dailyDigest }, source, allowedDomains, blocked };
  }

  /**
   * Replace the platform digest recipient list. GIFSY_ADMIN only (role-enforced on the controller;
   * re-checked here). Normalizes it (valid, lowercased, de-duped emails) and upserts the single
   * platform row as `{ dailyDigest }` (the legacy per-report keys are dropped).
   */
  async setReportRecipients(
    user: JwtPayload,
    dto: SetReportRecipientsDto,
  ): Promise<ReportRecipientsView> {
    // RBAC Option-X: GIFSY_STAFF (permission-gated) is a platform operator
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden - Gifsy Admin only');

    const recipients = normalizeReportRecipients(dto);
    const allowedDomains = allowedRecipientDomains();
    const { blocked } = splitRecipientsByDomain(recipients.dailyDigest, allowedDomains);
    if (blocked.length > 0) {
      throw new BadRequestException(
        `Only internal addresses can receive the Daily Operations Digest (${allowedDomains
          .map((d) => '@' + d)
          .join(', ')}). Not allowed: ${blocked.join(', ')}`,
      );
    }

    // ReportRecipients is a plain JSON object; cast to Prisma's JSON input type (the interface
    // lacks the index signature Prisma's InputJsonValue expects).
    const settingValue = recipients as unknown as Prisma.InputJsonValue;
    await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId: REPORTS_CLIENT_ID, settingKey: REPORT_RECIPIENTS_KEY } },
      create: {
        clientId: REPORTS_CLIENT_ID,
        settingKey: REPORT_RECIPIENTS_KEY,
        settingValue,
        category: 'reports',
      },
      update: { settingValue },
    });
    return { recipients, source: 'saved', allowedDomains, blocked: [] };
  }

  async getSettings(user: JwtPayload) {
    const rows = await this.prisma.programSetting.findMany({ where: { clientId: user.clientId } });

    const settings: Record<string, unknown> = {
      ...AdminCoreService.SETTINGS_DEFAULTS,
      // conversionRate default is env-derived (single source of truth with the boot guard +
      // TenantSettingsService), not the literal `1` above, so the deploy-wide default and the
      // per-tenant default never diverge. An explicit programSetting row still overrides it.
      conversionRate: TenantSettingsService.envConversionRate(),
    };
    for (const row of rows) {
      // Skip retired keys: the single `slaTargetHours` was replaced by the two-stage
      // field/gifsySlaTargetHours. A leftover DB row (e.g. deoleo prod, pre-migration) must
      // not surface a dead knob in the settings payload — nothing reads it any more.
      if (AdminCoreService.RETIRED_SETTING_KEYS.has(row.settingKey)) continue;
      // Gifsy-only support config: the client's ticket remarks inbox is managed on the Gifsy console
      // and never surfaced through the tenant settings payload (which client admins read).
      if (row.settingKey === TICKET_REMARKS_EMAIL_KEY) continue;
      settings[row.settingKey] = row.settingValue;
    }

    // ── Read-only "Security & Platform Config" (#101 / Feature 9) ──────────────
    // Platform-global security parameters, surfaced for DISPLAY ONLY. These are the
    // EXACT values auth.service.ts enforces (imported from the shared auth.constants
    // single source of truth) plus the env-driven JWT access-token TTL. They are set
    // AFTER the DB-override loop so a stray programSetting row can never make the
    // displayed value diverge from the enforced one — these fields are not editable
    // via the settings API (managed via deployment/env).
    Object.assign(settings, {
      jwtAccessTtl: process.env.JWT_EXPIRES_IN ?? ACCESS_TTL,
      refreshTtlDays: REFRESH_TTL_DAYS,
      assumedSessionTtlHours: ASSUMED_SESSION_TTL_HOURS,
      otpExpiryMinutes: OTP_EXPIRY_MINUTES,
      maxOtpAttempts: OTP_MAX_ATTEMPTS,
      otpResendWindowHours: OTP_RESEND_WINDOW_HOURS,
      otpMaxResendsPerWindow: OTP_MAX_RESENDS_PER_WINDOW,
    });

    return { settings };
  }

  async upsertSetting(
    user: JwtPayload,
    dto: UpsertSettingDto,
    opts?: { allowPlatformOnlyKey?: boolean },
  ) {
    const clientId = user.clientId;

    // OWNER-ONLY money config at the DATA boundary: the platform TDS statutory config
    // (settingKey 'tdsStatutory') must ONLY be written through the dedicated, strictly-validated,
    // GIFSY_ADMIN-only + un-assumed endpoint (which passes allowPlatformOnlyKey). Blocking it here
    // stops the generic PUT /v1/admin/settings (reachable by a GIFSY_STAFF holding
    // tenancy:write_finance) from poisoning the same row and bypassing the owner-only guarantee.
    if (dto.key === 'tdsStatutory' && !opts?.allowPlatformOnlyKey) {
      throw new ForbiddenException(
        'The TDS statutory config can only be changed via the dedicated owner-only TDS Statutory screen.',
      );
    }

    // OWNER-ONLY notification config at the DATA boundary: the per-tenant notification-templates
    // config (settingKey 'notificationTemplates') must ONLY be written through the dedicated,
    // strictly-validated, GIFSY_ADMIN-only NotificationTemplatesService.saveConfig (which passes
    // allowPlatformOnlyKey). Blocking it here stops the generic PUT /v1/admin/settings — reachable
    // by a GIFSY_STAFF holding tenancy:write_finance — from writing the raw key (e.g. flipping
    // masterWhatsapp:false to DARK a live WhatsApp tenant) and bypassing the owner-only + validated
    // guarantee. Mirrors the tdsStatutory block above exactly.
    if (dto.key === NOTIFICATION_TEMPLATES_SETTING_KEY && !opts?.allowPlatformOnlyKey) {
      throw new ForbiddenException(
        'Notification templates can only be changed in Gifsy → Clients → <client> → Notifications.',
      );
    }

    // OWNER-ONLY money control at the DATA boundary: pointsEngine (esp. directCreditEnabled) ENABLES an
    // in-portal compute→confirm→wallet-credit shortcut. It must ONLY be written through the dedicated,
    // GIFSY_ADMIN-only Points Engine endpoint (which passes allowPlatformOnlyKey). Blocking it here stops
    // the generic PUT /v1/admin/settings — reachable by a GIFSY_STAFF holding tenancy:write_finance — from
    // turning the money shortcut ON for a tenant, bypassing the owner-only guarantee. Mirrors tdsStatutory.
    // GIFSY-ADMIN-ONLY support config: the per-client ticket remarks inbox is written ONLY through the
    // dedicated, validated, audited Gifsy-console endpoint (PUT /v1/gifsy/clients/:slug/ticket-remarks-email).
    if (dto.key === TICKET_REMARKS_EMAIL_KEY) {
      throw new ForbiddenException(
        'The ticket remarks email can only be changed by a Gifsy Admin on the client page in the Gifsy console.',
      );
    }

    // The daily payout-tracker email config (`payoutTracker`) is written ONLY through its dedicated, validated,
    // audited editor (Gifsy console client page / client admin Settings → PUT …/payout-tracker/recipients), which
    // never touches the schedule / on-off. A raw write here could switch a client's email on, change its schedule or
    // store an invalid list. No allowPlatformOnlyKey bypass.
    if (dto.key === PAYOUT_TRACKER_SETTING_KEY) {
      throw new ForbiddenException(
        'The daily payout-tracker email can only be changed in its own "Daily payout-tracker email" section (recipients) — the schedule and on/off are set by Gifsy. Nothing was changed.',
      );
    }

    if (dto.key === 'pointsEngine' && !opts?.allowPlatformOnlyKey) {
      throw new ForbiddenException(
        'The points engine settings can only be changed via the dedicated owner-only Points Engine screen.',
      );
    }

    // Money controls at the DATA boundary (Wallet Reversal Engine): the POINTS reversal maintenance pause
    // (`pointsReversalApprovalsPaused`) is written ONLY through the dedicated, audited GIFSY_ADMIN endpoint
    // (POST …/reversal-engine/pause) or the wallet backfill. The old per-tenant engine mode (`reversalEngine`) was
    // RETIRED 2026-11-21 — every tenant runs the one engine and nothing reads the key — so it is refused here too, never
    // written again (a value would look meaningful and is not). No allowPlatformOnlyKey bypass for either.
    if (dto.key === REVERSAL_ENGINE_SETTING_KEY) {
      throw new ForbiddenException(
        'The points reversal engine mode was retired — every program uses the same reversal engine. Nothing was changed.',
      );
    }
    if (dto.key === POINTS_REVERSAL_PAUSE_SETTING_KEY) {
      throw new ForbiddenException(
        'The points reversal maintenance pause can only be changed by a Gifsy Admin via the dedicated reversal-engine pause endpoint.',
      );
    }

    // GIFSY-ADMIN-ONLY report config at the DATA boundary: tdsImportedPayouts (count imported vendor
    // payouts in the 194R report from a date) must ONLY be written through the dedicated, strictly-
    // validated GIFSY_ADMIN endpoint PUT /v1/admin/tds/config/imported-payouts (allowPlatformOnlyKey).
    // Blocking it here stops the generic PUT /v1/admin/settings from writing an unvalidated value.
    if (dto.key === TDS_IMPORTED_PAYOUTS_SETTING_KEY && !opts?.allowPlatformOnlyKey) {
      throw new ForbiddenException(
        'Imported-payout TDS counting can only be changed by a Gifsy Admin on the TDS Treatment screen.',
      );
    }

    // Key-specific guard: the two KYC review-SLA targets drive the breach buckets on the
    // KYC dashboard (kycDashboard()). A non-integer / out-of-range value would poison those
    // metrics, so reject anything outside KYC_SLA_MIN_HOURS–KYC_SLA_MAX_HOURS business hours
    // here (the FE SettingRow also enforces the same min/max — defence in depth).
    if (dto.key === KYC_FIELD_SLA_KEY || dto.key === KYC_GIFSY_SLA_KEY) {
      const n = typeof dto.value === 'string' ? parseInt(dto.value, 10) : Number(dto.value);
      if (!Number.isInteger(n) || n < KYC_SLA_MIN_HOURS || n > KYC_SLA_MAX_HOURS) {
        throw new BadRequestException(
          `${dto.key} must be a whole number between ${KYC_SLA_MIN_HOURS} and ${KYC_SLA_MAX_HOURS}.`,
        );
      }
      // Persist a normalised integer so the stored value never carries a stray string/float.
      dto.value = n;
    }

    // Key-specific guard: kycGstinRequired is a strict boolean toggle (Gifsy-only) whose SAFE
    // default is TRUE (compulsory). Coerce to a real boolean, but FAIL TOWARD THE SAFE STATE:
    // only an EXPLICIT false (`false`/'false'/0/'0') turns the requirement OFF; anything else —
    // 'true', an unexpected 'TRUE'/'yes'/2/'', null — resolves to TRUE (compulsory). Coercing an
    // ambiguous value to `false` would silently DISABLE a compliance control (audit F3).
    if (dto.key === 'kycGstinRequired') {
      const explicitlyOff =
        dto.value === false || dto.value === 'false' || dto.value === 0 || dto.value === '0';
      dto.value = !explicitlyOff;
    }

    // Upload negative-points deductions switch (UPLOAD-NEGATIVE-DEDUCTIONS-DESIGN.md): an OWNER-ONLY money switch,
    // written ONLY through the dedicated, strict-boolean, audited GIFSY_ADMIN endpoint
    // (PUT /v1/gifsy/clients/:slug/credit-deductions — Gifsy console client page, owner decision 2026-12-21).
    // Refused here so the generic PUT /v1/admin/settings — reachable by a GIFSY_STAFF holding
    // tenancy:write_finance — can never switch it. No allowPlatformOnlyKey bypass.
    if (dto.key === CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY) {
      throw new ForbiddenException(
        'Credits-upload deductions can only be switched on or off by a Gifsy Admin on the client page in the Gifsy console. Nothing was changed.',
      );
    }

    // Same-store growth new-outlet cut-off (owner 2026-12-05): a real calendar date 'YYYY-MM-DD' (KYC approved on or
    // after it = newly onboarded), or empty to clear it (stored as '' = no cut-off — never a JSON null). Anything else
    // is refused with a 400 — a typo'd date must never silently switch the split off.
    if (dto.key === NEW_OUTLET_CUTOFF_SETTING_KEY) {
      const raw = dto.value;
      if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
        dto.value = '';
      } else {
        const parsed = parseNewOutletCutoffDate(raw);
        if (!parsed || parsed < '2000-01-01' || parsed > '2100-12-31') {
          throw new BadRequestException(
            'The new-outlet cut-off must be a real date written YYYY-MM-DD (e.g. 2026-05-01), or empty for no cut-off. Nothing was changed.',
          );
        }
        // A cut-off in the future would make every outlet that starts billing "Restarted" until that day — refuse it.
        const todayIst = istDateKey(new Date());
        if (parsed > todayIst) {
          throw new BadRequestException(
            `The new-outlet cut-off can't be in the future (today is ${todayIst}). Pick today or an earlier date. Nothing was changed.`,
          );
        }
        dto.value = parsed;
      }
    }

    // OWNER-ONLY auth config at the DATA boundary: the per-tenant OTP SMS templates (settingKey
    // 'otpTemplates', read by TenantSettingsService.getOtpTemplateId at EVERY OTP send site incl. login)
    // must ONLY be written through the dedicated GIFSY_ADMIN-only saveOtpTemplates (which validates,
    // merges onto the stored row, binds to the loaded tenant and passes allowPlatformOnlyKey). Blocking it
    // here stops the generic PUT /v1/admin/settings — reachable by a GIFSY_STAFF holding
    // tenancy:write_finance — from rewriting a tenant's login OTP template. Mirrors tdsStatutory.
    if (dto.key === 'otpTemplates' && !opts?.allowPlatformOnlyKey) {
      throw new ForbiddenException(
        'OTP SMS templates can only be changed via the dedicated OTP SMS templates card (Gifsy admin).',
      );
    }

    // VPA safeguard — manual (typed) UPI entry ⇄ STORED UPI-ID uniqueness (uniquenessPolicyStored, NOT
    // the derived uniquenessPolicy, which ORs in upiManualEntry itself). Both directions are checked
    // against the PREVIOUS values read fresh from the DB (cache busted first, so never a ≤5-min-stale
    // copy from another write on another instance):
    //  (a) salesApp: reject ONLY an OFF→ON transition of upiManualEntry while stored UPI uniqueness
    //      is OFF. Re-saving salesApp with manual entry already ON (e.g. editing the ledger label) is
    //      not a transition and is allowed. Only an explicit boolean `true` turns it on (the reader's
    //      strict `bool` semantics); turning it OFF / omitting it never needs the check.
    //  (b) uniquenessPolicy: reject a write whose resulting stored `upi` is OFF while manual entry is
    //      stored ON. The key is REPLACE-WHOLE and the reader's default upi is false, so anything other
    //      than an explicit boolean `upi: true` (an explicit false, an omitted upi, a non-object) turns
    //      it OFF.
    const isPlainObj = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    const turnsManualOn =
      dto.key === 'salesApp' && isPlainObj(dto.value) && dto.value.upiManualEntry === true;
    // A uniquenessPolicy write whose stored `upi` ends up ON is ALWAYS allowed (never read, never
    // gated) — it is the recovery path out of an invalid stored state (manual entry ON with stored
    // upi OFF); only the OFF direction is gated below.
    const turnsUpiUniquenessOn =
      dto.key === 'uniquenessPolicy' && isPlainObj(dto.value) && dto.value.upi === true;
    const turnsUpiUniquenessOff = dto.key === 'uniquenessPolicy' && !turnsUpiUniquenessOn;
    if (turnsManualOn || turnsUpiUniquenessOff) {
      this.tenantSettings.invalidate(clientId);
      const prev = await this.tenantSettings.getEffectiveSettings(clientId);
      if (turnsManualOn && !prev.salesApp.upiManualEntry && !prev.uniquenessPolicyStored.upi) {
        throw new BadRequestException('Turn on UPI ID uniqueness first');
      }
      if (turnsUpiUniquenessOff && prev.salesApp.upiManualEntry) {
        throw new BadRequestException('Turn off UPI Manual Entry first');
      }
    }

    // APPLIES-TO (plan §4): the generic writer REPLACES the whole visibilityConfig blob, so a stale
    // editor that predates `programs` / `subPrograms` would silently wipe them. ABSENT keys carry over
    // the stored lists; PRESENT keys are validated + canonicalised (400 on an unknown value) by the
    // same resolver the dedicated visibility setConfig uses. dto.value is only touched when a list is
    // present or a non-empty stored list must be carried — a tenant that never sets them (Deoleo)
    // persists exactly the value it sent.
    if (dto.key === 'visibilityConfig' && isPlainObj(dto.value)) {
      const v = dto.value;
      const hasPrograms = v.programs !== undefined && v.programs !== null;
      const hasSubPrograms = v.subPrograms !== undefined && v.subPrograms !== null;
      const stored = await this.prisma.programSetting.findUnique({
        where: { clientId_settingKey: { clientId, settingKey: 'visibilityConfig' } },
        select: { settingValue: true },
      });
      const storedCfg = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { programs?: string[]; subPrograms?: string[] })
        : null;
      const needsCarry =
        (!hasPrograms && (storedCfg?.programs?.length ?? 0) > 0) ||
        (!hasSubPrograms && (storedCfg?.subPrograms?.length ?? 0) > 0);
      if (hasPrograms || hasSubPrograms || needsCarry) {
        this.tenantSettings.invalidate(clientId);
        const lists = await resolveVisibilityProgramLists(
          this.prisma,
          clientId,
          await this.tenantSettings.getEffectiveSettings(clientId),
          { programs: v.programs, subPrograms: v.subPrograms },
          storedCfg,
        );
        const next: Record<string, unknown> = { ...v };
        delete next.programs;
        delete next.subPrograms;
        if (lists.programs.length || hasPrograms) next.programs = lists.programs;
        if (lists.subPrograms.length || hasSubPrograms) next.subPrograms = lists.subPrograms;
        dto.value = next as typeof dto.value;
      }
      // Sales photo view levels (tenant-scoped): same stale-writer safety — an ABSENT key carries the stored list.
      // Untouched when nothing is stored (Deoleo persists exactly what it sent).
      const storedPhotoLevels = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { salesPhotoViewLevels?: unknown }).salesPhotoViewLevels
        : undefined;
      const cur = dto.value as Record<string, unknown>;
      // A present, non-empty list is validated against the tenant's real sales levels (unknown → 400) and stored in the
      // tenant's own spelling — the same rule as PUT /visibility/config.
      if (Array.isArray(cur.salesPhotoViewLevels) && cur.salesPhotoViewLevels.length > 0) {
        dto.value = {
          ...cur,
          salesPhotoViewLevels: await resolveSalesPhotoViewLevels(this.prisma, clientId, cur.salesPhotoViewLevels),
        } as typeof dto.value;
      } else if (
        (cur.salesPhotoViewLevels === undefined || cur.salesPhotoViewLevels === null) &&
        Array.isArray(storedPhotoLevels) &&
        storedPhotoLevels.length > 0
      ) {
        dto.value = { ...cur, salesPhotoViewLevels: storedPhotoLevels } as typeof dto.value;
      }
      // Approve-override (tenant-scoped): same stale-writer safety — an ABSENT key carries a stored `true`. Untouched when
      // nothing is stored (Deoleo persists exactly what it sent).
      const storedOverride = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { allowApproveOverride?: unknown }).allowApproveOverride
        : undefined;
      const curAfter = dto.value as Record<string, unknown>;
      // Audit #4: the switch is OWNER-ONLY and changed ONLY on Admin → Visibility → Config (PUT /visibility/config,
      // GIFSY_ADMIN-checked + audited). This generic writer — reachable by a GIFSY_STAFF — refuses any CHANGE to it
      // (same pattern as the other owner-only keys above); an absent or unchanged value passes.
      const sentOverride = curAfter.allowApproveOverride;
      if (sentOverride !== undefined && sentOverride !== null && (sentOverride === true) !== (storedOverride === true)) {
        throw new ForbiddenException(
          'Approve-override can only be switched on or off by a Gifsy Admin on Admin → Visibility → Config. Nothing was changed.',
        );
      }
      if (
        (curAfter.allowApproveOverride === undefined || curAfter.allowApproveOverride === null) &&
        storedOverride === true
      ) {
        dto.value = { ...curAfter, allowApproveOverride: true } as typeof dto.value;
      }
      // Approve-override GRACE (owner 2027-01-01, tenant-scoped): same owner-only rule as the switch — a CHANGE is
      // refused here (only Admin → Visibility → Config may change it, GIFSY_ADMIN-checked + audited); an ABSENT key
      // carries the stored value; an unchanged value passes. 0 / absent are the same ("no grace").
      const storedGrace = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { overrideGraceDays?: unknown }).overrideGraceDays
        : undefined;
      const graceOf = (g: unknown): number => (Number.isInteger(g) && (g as number) > 0 ? (g as number) : 0);
      const curGrace = dto.value as Record<string, unknown>;
      const sentGrace = curGrace.overrideGraceDays;
      if (sentGrace !== undefined && sentGrace !== null && graceOf(sentGrace) !== graceOf(storedGrace)) {
        throw new ForbiddenException(
          'The override grace period can only be changed by a Gifsy Admin on Admin → Visibility → Config. Nothing was changed.',
        );
      }
      if ((sentGrace === undefined || sentGrace === null) && graceOf(storedGrace) > 0) {
        dto.value = { ...curGrace, overrideGraceDays: storedGrace } as typeof dto.value;
      }
      // Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md): the switch is OWNER-ONLY and changed ONLY on
      // PUT /visibility/config. This generic writer refuses any CHANGE to it, carries a stored `true` when the key is
      // absent (stale-writer safety), and keeps the frequency locked at 1 while it is on. Nothing stored (Bajaj, Deoleo
      // today) and nothing sent → no branch runs: the value persists exactly as sent.
      const storedCampaigns = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { campaigns?: unknown }).campaigns === true
        : false;
      const curCampaigns = dto.value as Record<string, unknown>;
      const sentCampaigns = curCampaigns.campaigns;
      if (sentCampaigns !== undefined && sentCampaigns !== null && (sentCampaigns === true) !== storedCampaigns) {
        throw new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE);
      }
      if (storedCampaigns) {
        // An absent frequency reads back as the default (1); only a present value other than 1 is a change.
        const f = curCampaigns.frequencyPerMonth;
        if (f !== undefined && f !== null && Number(f) !== CAMPAIGNS_REQUIRED_FREQUENCY) {
          throw new BadRequestException(CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE);
        }
        if (sentCampaigns === undefined || sentCampaigns === null) {
          dto.value = { ...curCampaigns, campaigns: true } as typeof dto.value;
        }
      } else if (isPlainObj(stored?.settingValue) && hasCampaignScopeConfig(stored!.settingValue as Record<string, unknown>)) {
        // Owner 2027-01-02: a tenant that EVER ran campaigns (lasting marker / periods) keeps one capture a month.
        const f = curCampaigns.frequencyPerMonth;
        if (f !== undefined && f !== null && Number(f) !== CAMPAIGNS_REQUIRED_FREQUENCY) {
          throw new BadRequestException(CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE);
        }
      }
      // The month campaigns were first switched on (owner 2027-01-01) is SERVER-SET on PUT /visibility/config only:
      // this writer refuses any change to it and carries a stored value when the key is absent. Nothing stored and
      // nothing sent (Bajaj) → no branch runs.
      const storedFromMonth = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { campaignsFromMonth?: unknown }).campaignsFromMonth
        : undefined;
      const curFrom = dto.value as Record<string, unknown>;
      const sentFromMonth = curFrom.campaignsFromMonth;
      if (sentFromMonth !== undefined && sentFromMonth !== null && sentFromMonth !== storedFromMonth) {
        throw new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE);
      }
      if ((sentFromMonth === undefined || sentFromMonth === null) && typeof storedFromMonth === 'string') {
        dto.value = { ...curFrom, campaignsFromMonth: storedFromMonth } as typeof dto.value;
      }
      // The months campaigns ran (`campaignPeriods`, owner 2027-01-01) — server-owned the same way: an ABSENT key carries
      // the stored periods; any different value → 403; nothing stored and nothing sent (Bajaj) → no branch runs.
      const storedPeriods = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { campaignPeriods?: unknown }).campaignPeriods
        : undefined;
      const curPeriods = dto.value as Record<string, unknown>;
      const sentPeriods = curPeriods.campaignPeriods;
      if (
        sentPeriods !== undefined &&
        sentPeriods !== null &&
        JSON.stringify(sentPeriods) !== JSON.stringify(storedPeriods ?? null)
      ) {
        throw new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE);
      }
      if ((sentPeriods === undefined || sentPeriods === null) && Array.isArray(storedPeriods) && storedPeriods.length > 0) {
        dto.value = { ...curPeriods, campaignPeriods: storedPeriods } as typeof dto.value;
      }
      // The lasting campaign marker (`campaignHistory`, owner 2027-01-02) — server-owned the same way: a stored `true`
      // is carried when the key is absent; any change (sent ≠ stored) → 403; nothing stored and nothing sent (Bajaj) →
      // no branch runs.
      const storedHistory = isPlainObj(stored?.settingValue)
        ? (stored!.settingValue as { campaignHistory?: unknown }).campaignHistory === true
        : false;
      const curHistory = dto.value as Record<string, unknown>;
      const sentHistory = curHistory.campaignHistory;
      if (sentHistory !== undefined && sentHistory !== null && (sentHistory === true) !== storedHistory) {
        throw new ForbiddenException(CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE);
      }
      if ((sentHistory === undefined || sentHistory === null) && storedHistory) {
        dto.value = { ...curHistory, campaignHistory: true } as typeof dto.value;
      }
    }

    // For the TDS policy (a money-path config), capture the PRIOR value BEFORE the write so
    // the dedicated audit row below records the exact old→new transition (W0-C).
    const isTdsPolicyWrite =
      dto.key === 'tdsPolicy' ||
      dto.key === 'tds' ||
      dto.key === 'tdsStatutory' ||
      dto.key === TDS_IMPORTED_PAYOUTS_SETTING_KEY;
    let priorTdsPolicyValue: unknown = null;
    if (isTdsPolicyWrite) {
      const prior = await this.prisma.programSetting.findUnique({
        where: { clientId_settingKey: { clientId, settingKey: dto.key } },
        select: { settingValue: true },
      });
      priorTdsPolicyValue = prior?.settingValue ?? null;
    }

    const setting = await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId, settingKey: dto.key } },
      update: { settingValue: dto.value, updatedById: user.sub },
      create: {
        settingKey: dto.key,
        settingValue: dto.value,
        category: dto.category,
        description: dto.description,
        updatedById: user.sub,
        clientId,
      },
    });

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'PROGRAM_SETTINGS',
        entityId: setting.id,
        actorId: user.sub,
        metadata: { key: dto.key, value: dto.value },
      },
    });

    // W0-C — dedicated TDS-policy audit: entityId = clientId (the policy is per-tenant, not
    // per-settings-row), oldValues/newValues = the prior/next policy. Additive to the generic
    // PROGRAM_SETTINGS row above so the money-path config change is traceable on its own.
    if (isTdsPolicyWrite) {
      await this.prisma.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType:
            dto.key === 'tdsStatutory'
              ? 'TdsStatutory'
              : dto.key === TDS_IMPORTED_PAYOUTS_SETTING_KEY
                ? 'TdsImportedPayouts'
                : 'TdsPolicy',
          entityId: clientId,
          actorId: user.sub,
          oldValues: (priorTdsPolicyValue ?? undefined) as Prisma.InputJsonValue | undefined,
          newValues: (dto.value ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
    }

    // Bust the typed settings cache so the new value is visible immediately on the money
    // path (conversionRate) and everywhere else — not after the 5-min TTL.
    this.tenantSettings.invalidate(clientId);

    return { setting };
  }

  /**
   * admin/settings/config — branding + feature flags for the caller's tenant.
   * Source used getTenantConfig() (DB-backed loader). Here we resolve via the
   * @Global TenantService (AdminConfig-backed). NEVER expose secrets — only
   * branding + features (+ non-secret metadata) are returned.
   */
  async getTenantConfig(user: JwtPayload) {
    const config = await this.tenant.resolveClient(user.clientId);
    return {
      slug: config.slug,
      internalName: config.name,
      status: config.isActive ? 'ACTIVE' : 'INACTIVE',
      branding: config.branding,
      features: config.features,
    };
  }

  /**
   * admin/settings/visibility-capture-mode — GIFSY_ADMIN-only PUT.
   *
   * Reads the current features (now sourced from the `clients` table), merges
   * only the `visibilityCaptureMode` key (preserves every other feature flag),
   * writes it straight back to `clients.features`, then busts the TenantService
   * in-memory cache so the change is visible immediately.
   *
   * The GET path is already covered by GET /v1/admin/settings/config which
   * returns the full `features` object including `visibilityCaptureMode`.
   */
  async setVisibilityCaptureMode(user: JwtPayload, dto: SetVisibilityCaptureModeDto) {
    const clientId = user.clientId;
    // Read the merge-base FRESH (not the 5-min-cached resolveClient) so a concurrent
    // feature edit on another instance can't be clobbered by this read-modify-write.
    const row = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { features: true },
    });
    if (!row) throw new NotFoundException(`Unknown client: "${clientId}".`);
    const current = (row.features ?? {}) as Record<string, unknown>;

    // Merge — only update visibilityCaptureMode; all other feature flags are preserved.
    const features = {
      ...current,
      visibilityCaptureMode: dto.mode,
    };

    await this.prisma.client.update({
      where: { id: clientId },
      data:  { features: features as any },
    });
    this.tenant.invalidateCache(clientId);

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'CLIENT_CONFIG',
        entityId: clientId,
        actorId: user.sub,
        metadata: { key: 'visibilityCaptureMode', value: dto.mode },
      },
    });

    return { mode: dto.mode };
  }

  /**
   * GET /v1/admin/settings/points-expiry — read the tenant's default points-expiry.
   *
   * The single source of truth is the ACTIVE DEFAULT PointExpiryConfig row
   * ({ clientId, isDefault: true, isActive: true }) — the same row resolveExpiresAt()
   * falls back to when a lot has no scheme-specific config. Scheme-specific configs are
   * intentionally NOT consulted here; this surface only manages the tenant-wide default.
   *
   * Returns `{ pointsExpiryDays: null }` when there is no active default row (never expire).
   */
  async getPointsExpiry(user: JwtPayload): Promise<{ pointsExpiryDays: number | null }> {
    const config = await this.prisma.pointExpiryConfig.findFirst({
      where: { clientId: user.clientId, isDefault: true, isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    return { pointsExpiryDays: config?.expiryDays ?? null };
  }

  /**
   * PUT /v1/admin/settings/points-expiry — set the tenant's default points-expiry.
   *
   * There is NO unique constraint on (clientId, isDefault), so we find-then-update the
   * default row rather than using prisma.upsert. Only the `isDefault: true` row is
   * touched — scheme-specific configs are never modified.
   *
   *   - positive N → upsert the default row to { expiryDays: N, isActive: true }.
   *   - null       → deactivate the default (isActive: false). "Never expire" means the
   *                  default row no longer matches resolveExpiresAt()'s active-default
   *                  fallback; we deactivate (not delete) so a prior value can be restored.
   */
  async setPointsExpiry(
    user: JwtPayload,
    dto: SetPointsExpiryDto,
  ): Promise<{ pointsExpiryDays: number | null }> {
    const clientId = user.clientId;
    // The operator tenant ('gifsy') has no wallets/points — expiry is a loyalty-tenant
    // setting. Require an assumed-tenant context so we never write an orphan config.
    if (clientId === 'gifsy') {
      throw new BadRequestException(
        'Points expiry applies to a loyalty tenant — assume a client before setting it.',
      );
    }

    if (dto.pointsExpiryDays !== null) {
      const days = dto.pointsExpiryDays;
      // Find-then-update the single default row. A partial unique index
      // (clientId WHERE isDefault) guarantees at most one default per tenant, so a
      // concurrent first-write races to P2002 — catch it and retry as an update.
      const upsertDefault = async (): Promise<void> => {
        const existing = await this.prisma.pointExpiryConfig.findFirst({
          where: { clientId, isDefault: true },
          orderBy: { createdAt: 'asc' },
        });
        if (existing) {
          await this.prisma.pointExpiryConfig.update({
            where: { id: existing.id },
            data: { expiryDays: days, isActive: true },
          });
        } else {
          await this.prisma.pointExpiryConfig.create({
            data: {
              clientId,
              schemeId: null,
              isDefault: true,
              isActive: true,
              expiryDays: days,
              warningDaysBefore: 7,
            },
          });
        }
      };
      try {
        await upsertDefault();
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          await upsertDefault(); // row now exists → update path
        } else {
          throw e;
        }
      }
    } else {
      // Never expire — deactivate the default row(s) for this tenant (do NOT delete).
      await this.prisma.pointExpiryConfig.updateMany({
        where: { clientId, isDefault: true },
        data: { isActive: false },
      });
    }

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'POINT_EXPIRY_CONFIG',
        entityId: clientId,
        actorId: user.sub,
        metadata: { pointsExpiryDays: dto.pointsExpiryDays },
      },
    });

    return { pointsExpiryDays: dto.pointsExpiryDays };
  }

  // ════════════════════════════════════════════════════════════════════════
  // HIERARCHY-CONFIG — admin/hierarchy-config
  // ════════════════════════════════════════════════════════════════════════

  async getHierarchyConfig(user: JwtPayload): Promise<{ employees: unknown[]; zonal?: ZonalPanel }> {
    const setting = await this.prisma.programSetting.findFirst({
      where: { clientId: user.clientId, settingKey: AdminCoreService.HIERARCHY_KEY },
    });
    const snapshot = (setting?.settingValue as HierarchyEmployeeSnapshot[]) ?? [];
    // ZTMSE: the additive zonal panel — absent (response unchanged) for a tenant that has not turned the level on
    // and has neither scratch cards nor Spin the Wheel (Deoleo / Bajaj).
    const zonal = await this.zonalPanel(user);
    const withZonal = <T extends { employees: unknown[] }>(r: T) => (zonal ? { ...r, zonal } : r);
    if (snapshot.length === 0) return withZonal({ employees: snapshot });

    // The snapshot is a denormalized blob rewritten only by the bulk Excel upload. A
    // single-employee edit (updateEmployee) writes the RELATIONAL tables, not this blob,
    // so overlay the live mutable fields (name / mobile / role / manager) here — otherwise
    // an edit made from the Hierarchy tab would appear to do nothing until the next upload.
    // Read-only overlay (no write-back) → no read-modify-write race on the shared blob when
    // two admins edit concurrently. Structural fields (hierarchyPath / hasOutlets /
    // hasSubReports / status) stay from the snapshot — they're FE-computed at upload time and
    // only drift on a reports-to move, which self-heals on the next roster upload.
    const salesUsers = await this.prisma.salesUser.findMany({
      where: { clientId: user.clientId, deletedAt: null },
      select: {
        employeeCode: true,
        user: { select: { name: true, phone: true, status: true } },
        hierarchyLevel: { select: { code: true, name: true } },
        reportingTo: { select: { employeeCode: true } },
      },
    });
    const liveByCode = new Map(salesUsers.map((s) => [s.employeeCode, s]));

    // ZTMSE: a zonal admin is never a chain row (it is listed in `zonal.rows`) — drop any that a file carried.
    const chainSnapshot = snapshot.filter(
      (e) =>
        !(e && typeof e === 'object') ||
        !(isSideLevel(liveByCode.get(e.id)?.hierarchyLevel?.code) || isSideLevel(e.roleCode as string | undefined)),
    );

    const employees = chainSnapshot.map((e) => {
      if (!e || typeof e !== 'object') return e;
      const live = liveByCode.get(e.id);
      if (!live) return e; // no linked SalesUser → as-is
      // Vacancy is LIVE state too: a position vacated from the Edit dialog (or one the upload
      // created vacant) shows as a PLACEHOLDER with no name / mobile — never the synthetic
      // '(vacant) code' / '__vacant__:code' values — and a vacant position filled from the
      // Edit dialog shows ACTIVE again before the next upload.
      if (isVacantPlaceholderUser(live.user)) {
        return {
          ...e,
          name: null,
          mobile: null,
          status: 'PLACEHOLDER',
          roleCode: live.hierarchyLevel?.code ?? e.roleCode,
          roleLabel: live.hierarchyLevel?.name ?? e.roleLabel,
          reportsToId: live.reportingTo?.employeeCode ?? null,
        };
      }
      return {
        ...e,
        ...(e.status === 'PLACEHOLDER' && live.user?.status === 'ACTIVE' ? { status: 'ACTIVE' } : {}),
        name: live.user?.name ?? e.name,
        // Vacant logins (2026-12-22): a synthetic '__vacant__:' phone on a still-ACTIVE login (pre-fix uploads) is not a
        // phone — shown blank, so "Download Current" → re-upload round-trips (and the upload then vacates the row).
        mobile: live.user?.phone != null ? displayablePhone(live.user.phone) || null : e.mobile,
        roleCode: live.hierarchyLevel?.code ?? e.roleCode,
        roleLabel: live.hierarchyLevel?.name ?? e.roleLabel,
        reportsToId: live.reportingTo?.employeeCode ?? null,
      };
    });
    return withZonal({ employees });
  }

  // ════════════════════════════════════════════════════════════════════════
  // ZONAL ADMIN (ZTMSE) — owner-approved ⚠️ PLATFORM-WIDE 2026-12-10
  // A side position beside the ZNM (level code 'ZONAL', level 50, name = the client's label) whose login is a
  // ZONAL_ADMIN. Zone = SalesUser.zoneZnmId (the ZNM + all descendants — api/src/sales/zonal.ts). Its reporting line
  // is always derived: the nearest NSM above the zone (resyncZonalReporting), never set by hand.
  // ════════════════════════════════════════════════════════════════════════

  /**
   * True when the tenant has the zonal level turned on — gates every zonal re-sync on the shared write paths, so a
   * tenant without it (Deoleo / Bajaj) takes exactly the old path (one cheap probe, no tenant-wide read).
   */
  private async tenantHasZonalLevel(clientId: string): Promise<boolean> {
    const row = (await this.prisma.salesHierarchyLevel.findFirst({
      where: { clientId, code: ZONAL_LEVEL_CODE },
      select: { id: true, code: true },
    })) as { code?: string } | null | undefined;
    return !!row && isZonalLevel(row.code);
  }

  /**
   * The plain warning for an edit that would change some zonal admin's NSM (same wording as a zone change): who moves
   * from which NSM to which, the cards they hold (kept), and the cards their old NSM gave them (they stay counted as
   * given by the old NSM, so that NSM's Summary table no longer adds up for them). undefined when nobody's NSM changes.
   */
  private async zonalMovePreview(
    clientId: string,
    movedId: string,
    newManagerId: string | null | undefined,
    newLevelCode: string | undefined,
  ): Promise<string | undefined> {
    const rows = ((await this.prisma.salesUser.findMany({
      where: { clientId },
      select: {
        id: true,
        employeeCode: true,
        reportingToId: true,
        isActive: true,
        deletedAt: true,
        zoneZnmId: true,
        hierarchyLevel: { select: { code: true, name: true } },
        user: { select: { name: true } },
      },
    })) ?? []) as Array<{
      id: string;
      employeeCode: string;
      reportingToId: string | null;
      isActive: boolean;
      deletedAt: Date | null;
      zoneZnmId: string | null;
      hierarchyLevel: { code: string; name: string } | null;
      user: { name: string | null } | null;
    }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const lvAfter = new Map(rows.map((r) => [r.id, r.hierarchyLevel?.code ?? null]));
    if (newLevelCode !== undefined) lvAfter.set(movedId, newLevelCode);
    const edgesAfter = rows.map((r) => (r.id === movedId && newManagerId !== undefined ? { ...r, reportingToId: newManagerId } : r));
    const nameOf = (id: string | null) => {
      const r = id ? byId.get(id) : undefined;
      return r ? (r.user?.name ? `${r.user.name}, ${r.employeeCode}` : r.employeeCode) : null;
    };
    const sentences: string[] = [];
    for (const zt of rows) {
      if (zt.deletedAt != null || !isZonalLevel(zt.hierarchyLevel?.code)) continue;
      const before = zt.reportingToId ?? null;
      const znmOk = !!zt.zoneZnmId && String(lvAfter.get(zt.zoneZnmId) ?? '').trim().toUpperCase() === ZNM_LEVEL_CODE;
      const after = znmOk ? zonalReportingTargetId(zt.zoneZnmId, edgesAfter, (id) => lvAfter.get(id) ?? null) : null;
      if (before === after) continue;
      const label = zt.hierarchyLevel?.name?.trim() || ZONAL_DEFAULT_LABEL;
      const [held, fromOld] = await Promise.all([
        this.prisma.scratchCard.count({ where: { clientId, status: 'HELD', holderSalesUserId: zt.id } }),
        before ? this.prisma.scratchCard.count({ where: { clientId, allocPath: { hasEvery: [before, zt.id] } } }) : Promise.resolve(0),
      ]);
      let s = `${label} ${zt.user?.name ?? zt.employeeCode} (${zt.employeeCode}) will report to ${nameOf(after) ?? 'no NSM'} instead of ${nameOf(before) ?? 'no NSM'}.`;
      if (held > 0) s += ` They hold ${held} card${held === 1 ? '' : 's'} — they keep them.`;
      if (fromOld > 0) {
        s += ` ${fromOld} card${fromOld === 1 ? '' : 's'} came to them from ${nameOf(before)}; those stay counted as given by that NSM, so that NSM's Summary table will no longer add up for them.`;
      }
      sentences.push(s);
    }
    return sentences.length ? sentences.join(' ') : undefined;
  }

  private async loadZonalLevelRow(clientId: string): Promise<{ id: string; name: string } | null> {
    return this.prisma.salesHierarchyLevel.findFirst({
      where: { clientId, code: ZONAL_LEVEL_CODE },
      select: { id: true, name: true },
    });
  }

  /**
   * The modules a zonal admin can work with: scratch cards, or Spin the Wheel (⚠️ PLATFORM-WIDE rule, owner-approved
   * 2026-12-25). Fails closed: a client that cannot be resolved has neither.
   */
  private async zonalModules(clientId: string): Promise<{ scratchCards: boolean; spinWheel: boolean }> {
    try {
      const features = ((await this.tenant.resolveClient(clientId)) as { features?: unknown } | undefined)?.features;
      return { scratchCards: scratchFlagsOf(features).scratchCards, spinWheel: spinFlagsOf(features).spinWheel };
    } catch {
      return { scratchCards: false, spinWheel: false };
    }
  }

  /**
   * The Employee hierarchy page's zonal panel. null (key omitted) when the level is off AND the tenant has neither
   * scratch cards nor Spin the Wheel — so every other tenant's page is unchanged.
   */
  private async zonalPanel(user: JwtPayload): Promise<ZonalPanel | null> {
    const clientId = user.clientId;
    const level = await this.loadZonalLevelRow(clientId);
    const modules = await this.zonalModules(clientId);
    const usedFor: Pick<ZonalPanel, 'usedFor'> = modules.spinWheel
      ? { usedFor: modules.scratchCards ? ['SCRATCH_CARDS', 'SPIN_WHEEL'] : ['SPIN_WHEEL'] }
      : {};
    if (!level) {
      // Offered only where it can be used. Deoleo / Bajaj (neither module) get exactly `{ employees }` — for Gifsy
      // operators too.
      return modules.scratchCards || modules.spinWheel ? { enabled: false, label: ZONAL_DEFAULT_LABEL, rows: [], ...usedFor } : null;
    }
    const label = zonalLabelOf(level);
    const removedCodes = (
      ((await this.prisma.salesUser.findMany({
        where: { clientId, hierarchyLevelId: level.id, deletedAt: { not: null } },
        select: { employeeCode: true },
        orderBy: { employeeCode: 'asc' },
      })) ?? []) as Array<{ employeeCode: string }>
    ).map((r) => r.employeeCode);
    const people = await this.prisma.salesUser.findMany({
      where: { clientId, hierarchyLevelId: level.id, deletedAt: null },
      select: {
        id: true,
        employeeCode: true,
        isActive: true,
        zoneZnmId: true,
        user: { select: { name: true, phone: true, status: true } },
        reportingTo: { select: { employeeCode: true, user: { select: { name: true } } } },
      },
      orderBy: { employeeCode: 'asc' },
    });
    if (people.length === 0) return { enabled: true, label, rows: [], removedCodes, ...usedFor };
    const znmIds = [...new Set(people.map((p) => p.zoneZnmId).filter((x): x is string => !!x))];
    const [znms, held] = await Promise.all([
      this.prisma.salesUser.findMany({
        where: { clientId, id: { in: znmIds } },
        select: {
          id: true,
          employeeCode: true,
          isActive: true,
          deletedAt: true,
          user: { select: { name: true, phone: true, status: true } },
          hierarchyLevel: { select: { code: true } },
        },
      }),
      this.prisma.scratchCard.groupBy({
        by: ['holderSalesUserId'],
        where: { clientId, status: 'HELD', holderSalesUserId: { in: people.map((p) => p.id) } },
        _count: { _all: true },
      }),
    ]);
    const znmById = new Map(znms.map((z) => [z.id, z]));
    const heldBy = new Map(held.map((h) => [h.holderSalesUserId, h._count._all]));
    const rows: ZonalPanelRow[] = people.map((p) => {
      const z = p.zoneZnmId ? znmById.get(p.zoneZnmId) : undefined;
      const zoneStatus = zoneStatusOf(
        p.zoneZnmId,
        z ? { deletedAt: z.deletedAt, isActive: z.isActive, levelCode: z.hierarchyLevel?.code ?? null } : undefined,
      );
      const vacant = isVacantPlaceholderUser(p.user);
      return {
        salesUserId: p.id,
        code: p.employeeCode,
        name: vacant ? null : (p.user?.name ?? null),
        mobile: vacant ? null : (p.user?.phone ?? null),
        status: vacant ? 'VACANT' : p.isActive && p.user?.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        znmCode: z && zoneStatus !== 'ZNM_INVALID' ? z.employeeCode : null,
        znmName: z && zoneStatus !== 'ZNM_INVALID' && !isVacantPlaceholderUser(z.user) ? (z.user?.name ?? null) : null,
        zoneStatus,
        nsmCode: p.reportingTo?.employeeCode ?? null,
        nsmName: p.reportingTo?.user?.name ?? null,
        cardsHeld: heldBy.get(p.id) ?? 0,
      };
    });
    return { enabled: true, label, rows, removedCodes, ...usedFor };
  }

  /** Validate a ZNM pick for a zone: a live (non-removed) ZNM-level position of THIS tenant. */
  private async resolveZnmForZone(clientId: string, znmEmployeeCode: string) {
    const code = znmEmployeeCode.trim();
    const znm = await this.prisma.salesUser.findFirst({
      where: { clientId, employeeCode: code, deletedAt: null },
      select: { id: true, employeeCode: true, isActive: true, deletedAt: true, hierarchyLevel: { select: { code: true, name: true } } },
    });
    if (!znm) throw new BadRequestException(`No employee with ID ${code} in this hierarchy.`);
    if ((znm.hierarchyLevel?.code ?? '').trim().toUpperCase() !== ZNM_LEVEL_CODE) {
      throw new BadRequestException(
        `${code} is ${znm.hierarchyLevel?.name ? `a ${znm.hierarchyLevel.name}` : 'not a ZNM'} — a zone is picked by its ZNM.`,
      );
    }
    return znm;
  }

  /**
   * POST /admin/hierarchy-config/zonal-level { label? } — turn the zonal side level on (level 50, code ZONAL), or
   * rename it when already on. Idempotent. AuditLog.
   */
  async enableZonalLevel(user: JwtPayload, dto: ZonalLevelDto) {
    const clientId = user.clientId;
    const label = (dto?.label ?? '').trim() || ZONAL_DEFAULT_LABEL;
    const existing = await this.loadZonalLevelRow(clientId);
    if (!existing) {
      const modules = await this.zonalModules(clientId);
      if (!modules.scratchCards && !modules.spinWheel) {
        throw new ConflictException(
          'Zonal admins work with scratch cards, which are not switched on for this client. Switch on scratch cards first.',
        );
      }
    }
    let level: { id: string; name: string };
    try {
      level = existing
        ? await this.prisma.salesHierarchyLevel.update({ where: { id: existing.id }, data: { name: label }, select: { id: true, name: true } })
        : await this.prisma.salesHierarchyLevel.create({
            data: { clientId, code: ZONAL_LEVEL_CODE, name: label, level: ZONAL_LEVEL_NUMBER },
            select: { id: true, name: true },
          });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This hierarchy already has a level in the zonal admin slot — contact Gifsy support.');
      }
      throw e;
    }
    await this.prisma.auditLog.create({
      data: {
        action: existing ? 'UPDATE' : 'CREATE',
        entityType: 'SALES_HIERARCHY_LEVEL',
        entityId: level.id,
        actorId: user.sub,
        metadata: { event: existing ? 'zonal_level_renamed' : 'zonal_level_enabled', label, previousLabel: existing?.name ?? null },
      },
    });
    return { zonal: (await this.zonalPanel(user)) ?? { enabled: true, label, rows: [] } };
  }

  /**
   * DELETE /admin/hierarchy-config/zonal-level — turn the level off. 409 while any position (live OR removed — a
   * removed one keeps its card history) uses it: the level row is the FK of those positions.
   */
  async disableZonalLevel(user: JwtPayload) {
    const clientId = user.clientId;
    const level = await this.loadZonalLevelRow(clientId);
    if (!level) return { zonal: (await this.zonalPanel(user)) ?? null };
    const label = zonalLabelOf(level);
    const [live, removed] = await Promise.all([
      this.prisma.salesUser.count({ where: { clientId, hierarchyLevelId: level.id, deletedAt: null } }),
      this.prisma.salesUser.count({ where: { clientId, hierarchyLevelId: level.id, deletedAt: { not: null } } }),
    ]);
    if (live > 0) {
      throw new ConflictException(`${live} ${label}${live === 1 ? '' : 's'} still hold${live === 1 ? 's' : ''} this role — remove them first.`);
    }
    if (removed > 0) {
      const modules = await this.zonalModules(clientId);
      const history = modules.spinWheel && !modules.scratchCards ? 'history' : 'card history';
      throw new ConflictException(
        `The ${label} role can't be turned off: ${removed} removed ${label}${removed === 1 ? '' : 's'} still keep${removed === 1 ? 's' : ''} their ${history} under it.`,
      );
    }
    await this.prisma.salesHierarchyLevel.delete({ where: { id: level.id } });
    await this.prisma.auditLog.create({
      data: {
        action: 'DELETE',
        entityType: 'SALES_HIERARCHY_LEVEL',
        entityId: level.id,
        actorId: user.sub,
        metadata: { event: 'zonal_level_disabled', label },
      },
    });
    return { zonal: (await this.zonalPanel(user)) ?? null };
  }

  /**
   * POST /admin/hierarchy-config/zonal-employee — add a zonal admin: a SalesUser on the ZONAL level + a brand-new
   * ACTIVE login with role ZONAL_ADMIN (the same User ↔ SalesUser 1:1 link the hierarchy upload writes), optional
   * zone, reporting line re-synced to the zone's NSM — one transaction, AuditLog. Not part of the chain snapshot.
   * Phone rule = the upload's: only an ACTIVE login reserves (clientId, phone).
   */
  async createZonalEmployee(user: JwtPayload, dto: CreateZonalEmployeeDto) {
    const clientId = user.clientId;
    const level = await this.loadZonalLevelRow(clientId);
    if (!level) throw new BadRequestException('Turn on the zonal admin role first.');
    const label = zonalLabelOf(level);
    const code = (dto.employeeCode ?? '').trim();
    const name = (dto.name ?? '').trim();
    const phone = (dto.phone ?? '').trim();
    if (!code) throw new BadRequestException('Employee ID is required.');
    if (!name) throw new BadRequestException('Name is required.');
    if (!/^\d{10}$/.test(phone)) throw new BadRequestException('Phone must be 10 digits.');

    const taken = await this.prisma.salesUser.findFirst({
      where: { clientId, employeeCode: code },
      select: { id: true, deletedAt: true },
    });
    if (taken) {
      throw new ConflictException(
        (taken as { deletedAt?: Date | null }).deletedAt
          ? `Employee ID ${code} belonged to someone who was removed, and a removed ${label} can't be brought back. Add them as a new ${label} with a new ID.`
          : `Employee ID ${code} is already used in this hierarchy.`,
      );
    }
    const phoneHolder = await this.prisma.user.findFirst({ where: { clientId, phone, status: 'ACTIVE' }, select: { id: true } });
    if (phoneHolder) throw new ConflictException('Phone number already in use');
    const znmCode = (dto.znmEmployeeCode ?? '').trim();
    const znm = znmCode ? await this.resolveZnmForZone(clientId, znmCode) : null;

    let createdId = '';
    try {
      await this.prisma.$transaction(async (tx) => {
        const login = await tx.user.create({
          data: { clientId, phone, name, role: 'ZONAL_ADMIN', status: 'ACTIVE' },
          select: { id: true },
        });
        const su = await tx.salesUser.create({
          data: {
            clientId,
            employeeCode: code,
            userId: login.id,
            hierarchyLevelId: level.id,
            isActive: true,
            zoneZnmId: znm?.id ?? null,
          },
          select: { id: true },
        });
        createdId = su.id;
        await resyncZonalReporting(tx, clientId);
        await tx.auditLog.create({
          data: {
            action: 'CREATE',
            entityType: 'SALES_USER',
            entityId: su.id,
            actorId: user.sub,
            metadata: { event: 'zonal_admin_created', label, employeeCode: code, userId: login.id, phone, znmEmployeeCode: znm?.employeeCode ?? null },
          },
        });
      });
    } catch (e) {
      if (isActivePhoneConflict(e)) throw new ConflictException('Phone number already in use');
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Employee ID ${code} is already used in this hierarchy.`);
      }
      throw e;
    }
    return { salesUserId: createdId, zonal: await this.zonalPanel(user) };
  }

  /**
   * PUT /admin/hierarchy-config/zonal-zone { zonalEmployeeCode, znmEmployeeCode | null } — set / change / clear a
   * zonal admin's zone. Validates the ZNM (live, ZNM level, this tenant), writes SalesUser.zoneZnmId (conditional on
   * the zone read — a concurrent change → 409), re-syncs the reporting line, AuditLog. Returns a plain-words
   * `warning` when the move leaves cards behind: cards the person holds, and cards they gave that are still held
   * inside the OLD zone (they can no longer take those back).
   */
  async setZonalZone(
    user: JwtPayload,
    dto: ZonalZoneDto,
  ): Promise<{ zonal?: ZonalPanel | null; warning?: string; dryRun?: true }> {
    const clientId = user.clientId;
    const level = await this.loadZonalLevelRow(clientId);
    if (!level) throw new BadRequestException('Turn on the zonal admin role first.');
    const label = zonalLabelOf(level);
    const code = (dto.zonalEmployeeCode ?? '').trim();
    const position = await this.prisma.salesUser.findFirst({
      where: { clientId, employeeCode: code, deletedAt: null },
      select: {
        id: true,
        employeeCode: true,
        zoneZnmId: true,
        reportingToId: true,
        hierarchyLevel: { select: { code: true } },
        user: { select: { name: true } },
      },
    });
    if (!position || !isZonalLevel(position.hierarchyLevel?.code)) {
      throw new NotFoundException(`No ${label} with ID ${code}.`);
    }
    const znmCode = (dto.znmEmployeeCode ?? '').trim();
    const znm = znmCode ? await this.resolveZnmForZone(clientId, znmCode) : null;
    const oldZnmId = position.zoneZnmId ?? null;
    const newZnmId = znm?.id ?? null;

    let warning: string | undefined;
    if (oldZnmId !== newZnmId) {
      const edges = await this.prisma.salesUser.findMany({
        where: { clientId },
        select: { id: true, reportingToId: true, isActive: true, deletedAt: true, hierarchyLevel: { select: { code: true } } },
      });
      const lv = new Map(edges.map((e) => [e.id, e.hierarchyLevel?.code ?? null]));
      const oldZone = oldZnmId ? zoneMembers(oldZnmId, edges, { includeDeleted: true, levelCodeOf: (id) => lv.get(id) ?? null }) : new Set<string>();
      const [heldOwn, givenInOldZone] = await Promise.all([
        this.prisma.scratchCard.count({ where: { clientId, status: 'HELD', holderSalesUserId: position.id } }),
        oldZone.size
          ? this.prisma.scratchCard.count({
              where: { clientId, status: 'HELD', allocPath: { has: position.id }, holderSalesUserId: { in: [...oldZone] } },
            })
          : Promise.resolve(0),
      ]);
      // The NSM this person reports to now vs after the move (the re-sync rule). Cards the old NSM gave them stay counted
      // as "given by the old NSM" — after a move to another NSM's zone those no longer add up in the old NSM's table.
      const oldNsmId = position.reportingToId ?? null;
      const newNsmId =
        newZnmId && (lv.get(newZnmId) ?? '').trim().toUpperCase() === ZNM_LEVEL_CODE
          ? zonalReportingTargetId(newZnmId, edges, (id) => lv.get(id) ?? null)
          : null;
      let receivedFromOldNsm = 0;
      let oldNsmName: string | null = null;
      if (oldNsmId && oldNsmId !== newNsmId) {
        const [n, nsm] = await Promise.all([
          this.prisma.scratchCard.count({ where: { clientId, allocPath: { hasEvery: [oldNsmId, position.id] } } }),
          this.prisma.salesUser.findFirst({ where: { id: oldNsmId, clientId }, select: { employeeCode: true, user: { select: { name: true } } } }),
        ]);
        receivedFromOldNsm = n;
        oldNsmName = nsm ? (nsm.user?.name ? `${nsm.user.name}, ${nsm.employeeCode}` : nsm.employeeCode) : null;
      }
      const parts: string[] = [];
      if (heldOwn > 0) parts.push(`${position.user?.name ?? code} holds ${heldOwn} card${heldOwn === 1 ? '' : 's'} — they keep them and can give them in the new zone`);
      if (receivedFromOldNsm > 0) {
        parts.push(
          `${receivedFromOldNsm} card${receivedFromOldNsm === 1 ? '' : 's'} came to them from their current NSM${oldNsmName ? ` (${oldNsmName})` : ''}. The new zone is under ${newNsmId ? 'a different NSM' : 'no NSM'}, so those cards stay counted as given by the old NSM and the old NSM's Summary table will no longer add up for them`,
        );
      }
      if (givenInOldZone > 0) {
        parts.push(
          `${givenInOldZone} card${givenInOldZone === 1 ? '' : 's'} they gave ${givenInOldZone === 1 ? 'is' : 'are'} still with people in the old zone — they can no longer take ${givenInOldZone === 1 ? 'it' : 'those'} back (the NSM or head office can)`,
        );
      }
      if (parts.length) warning = `${parts.join('. ')}.`;
    }
    // Preview (the panel asks to confirm BEFORE saving): nothing is written.
    if (dto.dryRun === true) return { dryRun: true as const, ...(warning ? { warning } : {}) };

    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.salesUser.updateMany({
        where: { id: position.id, clientId, zoneZnmId: oldZnmId },
        data: { zoneZnmId: newZnmId },
      });
      if (moved.count !== 1) throw new ConflictException(POSITION_CHANGED_MSG);
      await resyncZonalReporting(tx, clientId);
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'SALES_USER',
          entityId: position.id,
          actorId: user.sub,
          metadata: {
            event: 'zonal_zone_changed',
            label,
            employeeCode: position.employeeCode,
            previousZnmId: oldZnmId,
            znmId: newZnmId,
            znmEmployeeCode: znm?.employeeCode ?? null,
            ...(warning ? { warning } : {}),
          },
        },
      });
    });
    return { zonal: await this.zonalPanel(user), ...(warning ? { warning } : {}) };
  }

  /**
   * Fetch ONE employee by their hierarchy employeeCode, shaped like a listUsers row
   * (AdminUser). Powers the Hierarchy tab's edit pencil: an EXACT, single-permission,
   * pagination-free lookup — gated on sales_org:manage_hierarchy (the same permission the
   * edit implies), so a staff member who can edit the hierarchy but lacks users:read can
   * still open the editor, and a large tenant can't push the row off a search page.
   * ACTIVE or VACANT (placeholder) + non-deleted only, so a since-deactivated (resigned)
   * employee resolves to a clean 404 while a vacant position can still be opened to be filled.
   */
  async getEmployeeByCode(user: JwtPayload, code: string) {
    const trimmed = (code ?? '').trim();
    if (!trimmed) throw new BadRequestException('An employeeCode is required.');
    const salesUser = await this.prisma.salesUser.findFirst({
      where: {
        clientId: user.clientId,
        employeeCode: trimmed,
        deletedAt: null,
        // ACTIVE employees, plus VACANT positions (synthetic placeholder phone, not ACTIVE) so a
        // vacant position can be opened and filled with a new person from the same editor.
        OR: [
          { user: { status: 'ACTIVE' } },
          { user: { phone: { startsWith: VACANT_PHONE_PREFIX }, status: { not: 'ACTIVE' } } },
        ],
      },
      select: {
        id: true,
        employeeCode: true,
        hierarchyLevelId: true,
        reportingToId: true,
        user: {
          select: { id: true, phone: true, name: true, email: true, role: true, status: true, createdAt: true },
        },
      },
    });
    if (!salesUser) throw new NotFoundException('Employee not found.');
    return {
      user: {
        ...salesUser.user,
        salesUser: {
          id: salesUser.id,
          employeeCode: salesUser.employeeCode,
          hierarchyLevelId: salesUser.hierarchyLevelId,
          reportingToId: salesUser.reportingToId,
        },
      },
    };
  }

  async saveHierarchyConfig(user: JwtPayload, dto: HierarchyConfigDto) {
    const clientId = user.clientId;
    const employees = dto.employees;

    if (!Array.isArray(employees)) {
      throw new BadRequestException('Expected { employees: [...] }');
    }
    // The PUT route accepts the raw body (no DTO transform), so reject malformed elements with a
    // clean 400 rather than letting a null/primitive/array element throw a 500 deep in persistHierarchy.
    if (employees.some((e) => e === null || typeof e !== 'object' || Array.isArray(e))) {
      throw new BadRequestException('Each employee must be a JSON object');
    }

    // The upload rewrites each listed position's login (phone / name / role / status). A staff caller may not
    // change a CLIENT_ADMIN or VENDOR login (owner 2026-12-23): refuse the whole upload if any listed Employee ID's
    // current login is one. (A client admin WITHOUT a position is already protected: §0b in persistHierarchy
    // rejects any phone held by a non-sales account.)
    // Audit F3: the check uses EXACTLY the key the save writes with — persistHierarchy upserts on the raw
    // `emp.id` (clientId_employeeCode) — computed once here, so a padded " E2" can never be checked as "E2" and
    // saved as something else (or vice versa). The save's own normalisation is deliberately not changed here.
    const saveCodes = [
      ...new Set(employees.map((e) => (e as { id?: unknown }).id).filter((c): c is string => typeof c === 'string' && c !== '')),
    ];

    // 1. Keep the denormalized JSON snapshot for the admin UI (GET) AND
    // 2. Persist the authoritative relational tree — both in one transaction.
    const result = await this.prisma.$transaction(async (tx) => {
      // Staff check INSIDE the transaction, before any write (audit F3: no gap between the check and the save).
      if (user.role === 'GIFSY_STAFF' && saveCodes.length > 0) {
        const protectedPositions = await tx.salesUser.findMany({
          where: { clientId, employeeCode: { in: saveCodes }, user: { role: { in: ['CLIENT_ADMIN', 'VENDOR'] } } },
          select: { employeeCode: true },
        });
        if (protectedPositions.length > 0) {
          throw new ForbiddenException(
            `Client admin and vendor accounts can only be changed by the Gifsy owner. Employee ID(s) ${protectedPositions.map((p) => p.employeeCode).join(', ')} belong to such a login.`,
          );
        }
      }

      await tx.programSetting.upsert({
        where: { clientId_settingKey: { clientId, settingKey: AdminCoreService.HIERARCHY_KEY } },
        update: { settingValue: employees as Prisma.InputJsonValue, updatedById: user.sub },
        create: {
          clientId,
          settingKey: AdminCoreService.HIERARCHY_KEY,
          settingValue: employees as Prisma.InputJsonValue,
          updatedById: user.sub,
        },
      });

      return persistHierarchy(
        clientId,
        employees as HierarchyEmployee[],
        DEOLEO_HIERARCHY,
        tx,
      );
    }, { timeout: 20_000, maxWait: 10_000 });

    // K3: an existing employee re-uploaded as a vacant PLACEHOLDER loses their sessions (after the commit), with
    // failures logged loudly + returned — same rule as resign / deactivate.
    const { vacatedUserIds = [], ...persisted } = result;
    const failures = await this.revokeSessionsAfterCommit(vacatedUserIds, 'hierarchy_placeholder');
    // Vacant logins (owner 2026-12-22): rows named "Vacant" (saved as vacant positions) and named people with no phone
    // (can't log in / approve until a phone is added) are called out LOUDLY (message + lists) — never silent.
    const vacantWarning = hierarchyVacantWarning(persisted.treatedAsVacant, persisted.noPhone);
    const base = failures.length
      ? `Employee hierarchy saved, but ${failures.length} vacated login(s) could not be signed out — log them out manually.`
      : 'Employee hierarchy saved';
    return {
      message: vacantWarning ? `${base}. ${vacantWarning}` : base,
      persisted,
      ...(vacantWarning ? { vacantWarning } : {}),
      ...(failures.length ? { sessionRevokeFailures: failures } : {}),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // FORCE-LOGOUT-ALL — admin/force-logout-all (GIFSY kill switch)
  // ════════════════════════════════════════════════════════════════════════

  async forceLogoutAll(user: JwtPayload) {
    // OWNER-ONLY, defense-in-depth: this is a platform-wide, no-WHERE destructive session kill.
    // The route (@Roles('GIFSY_ADMIN'), no @RequirePermission) already 403s a GIFSY_STAFF, but a
    // global kill switch must never rest on a single gate — re-check the owner tier here so it
    // stays owner-only even if the route were ever made permission-grantable. NOT isGifsyOperator.
    if (user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException('Forbidden - Gifsy Admin only');
    }
    // AUTHORITATIVE (1b): STAMP BEFORE REVOKE — stamp EVERY user's sessionsInvalidBefore
    // FIRST, then revoke every session, so a refresh minting a successor concurrently with
    // this global kill switch is invalidated (its post-mint re-read sees the committed
    // stamp). Global — no where filter — matching the platform-wide scope of the revoke.
    await this.prisma.user.updateMany({ data: { sessionsInvalidBefore: new Date() } });

    const count = await this.revokeAllSessions();

    await this.prisma.auditLog.create({
      data: {
        action: 'LOGOUT',
        entityType: 'SESSION',
        entityId: 'ALL',
        actorId: user.sub,
        metadata: { revoked: count, reason: 'force-logout-all' },
      },
    });

    return { message: 'All users logged out', revoked: count };
  }

  // ════════════════════════════════════════════════════════════════════════
  // DASHBOARD — admin/dashboard/kpis
  // ════════════════════════════════════════════════════════════════════════

  /** The Overview "Pending" payout bucket (same set as the Operations dashboard's pending bucket). */
  private static readonly PENDING_PAYOUT_STATUSES: PayoutStatus[] = ['PENDING', 'INITIATED', 'PROCESSING'];

  private static readonly PENDING_KYC_STATUSES: KycStatus[] = [
    'SUBMITTED',
    'UNDER_REVIEW',
    'PENDING_SO_APPROVAL',
    'PENDING_ASM_APPROVAL',
    'PENDING_RSM_APPROVAL',
    'PENDING_GIFSY',
  ];

  /**
   * GET /v1/admin/dashboard/kpis — Overview tiles + Payout Summary.
   *
   * Optional `programName` (trimmed Outlet.programName — matches every stored whitespace variant;
   * '' / absent = all) scopes EVERY figure to that program through the OUTLET(S) each record belongs to:
   *   activePartners / wallet liability / payouts → the partner owns ≥1 LIVE outlet in the program;
   *   pendingKyc → the submission's partner owns ≥1 LIVE outlet in the program;
   *   pendingVisibility → the capture's outlet is in the program.
   * Unfiltered, every `where` is exactly the pre-filter one (Deoleo byte-identical). An unknown
   * program matches nothing → zeros. `availablePrograms` = distinct trimmed outlet programs.
   *
   * Visibility (VISIBILITY-POSM-DESIGN.md §17) — PHOTO_APPROVAL tenants only: MONTH-WISE (`visibilityMonth`,
   * default the current IST month), in-scope outlets only (visibilityUniverseWhere): `pendingVisibility` = EVERY
   * capture still "Waiting for review" whatever its month (Gifsy's whole queue; `visibility.waiting` = the picked
   * month's share, `waitingEarlierMonths` = the rest), and `visibility.waitingOnReps` = re-takes / rejections in a
   * window still open — shown separately. AMOUNT_UPLOAD tenants (no capture flow) keep the exact pre-month query and get `visibility: null`.
   *
   * Dashboard month (dashboard-month.ts — `month=YYYY-MM | all`, default the current IST month; legacy `visibilityMonth`):
   *   - `payoutSummary` (Completed / Failed / every status) = payouts RAISED in the month (PayoutTransaction.createdAt —
   *     indexed, present on every row incl. failed ones that never get a completedAt; the same cohort the Operations
   *     dashboard rates use). All time = every payout, exactly as before.
   *   - `pendingPayouts` = TODAY's pending queue (PENDING / INITIATED / PROCESSING, any month) — a snapshot.
   *   - `visibility` = the picked month; under All time the CURRENT month (the page says so — the split is monthly).
   *   - Everything else (active partners, pending KYC, pending visibility queue, liability, owed) is a snapshot.
   *
   * APPROVED-KYC ONLY (owner 2026-12-09 — "show all the information as per the approved outlets only in the Overview",
   * every client): active partners, points liability / owed, payouts (summary + pending) count only APPROVED owners
   * (overview-kyc-scope.ts `approvedPartnerIdsSql` — the engine's canonical isPartnerPayable gate as ONE SQL subquery),
   * and pending visibility only captures of their outlets. EXCEPTION: `pendingKyc` is by definition the not-yet-approved queue, so
   * it is NOT approved-scoped (`notKycScoped: ['pendingKyc']`). `kycNotApprovedOutlets` = live outlets (in the program)
   * whose KYC is not approved — shown on the page so the exclusion is never silent.
   */
  async dashboardKpis(user: JwtPayload, programName?: unknown, monthInput?: unknown) {
    const clientId = user.clientId;
    const program = normalizeFilterParam(programName, 'program');
    const now = new Date();
    const dm = toDashboardMonth(monthInput, 'visibilityMonth', now);
    const vMonth = effectiveMonth(dm, now);
    const createdInMonth = monthRange(dm);
    const photoMode = (await this.tenant.resolveVisibilityCaptureMode(clientId)) === 'PHOTO_APPROVAL';
    // Program catalog (dropdown source + raw whitespace variants). Needed BEFORE the scoped queries only
    // when a program is selected; unfiltered it runs in parallel with them.
    const catalogP = loadProgramCatalog(this.prisma, clientId);
    const variants = program ? (await catalogP).variantsOf(program) : null;
    // Approved owners (canonical KYC gate, owner 2026-12-09 "approved only everywhere") — ONE reusable SQL subquery
    // (overview-kyc-scope.ts `approvedPartnerIdsSql`: latest submission APPROVED, account active, not removed), joined
    // in the database: no id list is sent and no partners / submissions are loaded per request.
    const approved = approvedPartnerIdsSql(clientId);
    const live = (o: string) =>
      Prisma.raw(
        `${o}."deletedAt" IS NULL AND ${o}."deactivatedAt" IS NULL AND (${o}."kycIntent" IS NULL OR ${o}."kycIntent"::text NOT IN ('NOT_INTERESTED', 'PARKED'))`,
      );
    // Program filter on a partner = owns ≥1 LIVE outlet in the program (every raw whitespace variant) — partnerProgramScope.
    const partnerInProgram = variants
      ? Prisma.sql`AND EXISTS (SELECT 1 FROM "outlets" po WHERE po."partnerId" = cp."id" AND po."programName" = ANY(${variants}) AND ${live('po')})`
      : Prisma.empty;
    const outletInProgram = variants ? Prisma.sql`AND o."programName" = ANY(${variants})` : Prisma.empty;
    const scopedPartners = Prisma.sql`("channel_partners" cp JOIN (${approved}) ap ON ap."id" = cp."id")`;
    const pendingStatuses = Prisma.join(AdminCoreService.PENDING_PAYOUT_STATUSES.map((st) => Prisma.sql`${st}`));

    type PayoutRow = { status: string; n: number; amt: bigint | number | null };
    const [activeRows, pendingKyc, visRows, walletRows, payoutGroups, pendingRows, visibilityEnabled, catalog, outletRows] =
      await Promise.all([
        // isParent:false — parents (owner-group anchors) are non-operating; they must not inflate the active-partners
        // KPI (docs/plans/PARTNER-MULTI-OUTLET.md §9).
        this.prisma.$queryRaw<Array<{ n: number }>>`/* kpi:activePartners */
          SELECT COUNT(*)::int AS "n" FROM ${scopedPartners}
          WHERE cp."clientId" = ${clientId} AND cp."isActive" = true AND cp."deletedAt" IS NULL AND cp."isParent" = false
          ${partnerInProgram}`,

        // NOT approved-scoped (the not-yet-approved queue itself) — program scope only, exactly as before.
        this.prisma.kycSubmission.count({
          where: {
            user: { clientId },
            status: { in: AdminCoreService.PENDING_KYC_STATUSES },
            ...(variants ? { partner: partnerProgramScope(variants) } : {}),
          },
        }),

        // Visibility (POSM) captures awaiting Gifsy approval. PHOTO_APPROVAL: month-wise in-scope counts (below);
        // AMOUNT_UPLOAD: every SUBMITTED capture of an approved owner's outlet (keyed per-outlet, clientId direct).
        photoMode
          ? Promise.resolve(null)
          : this.prisma.$queryRaw<Array<{ n: number }>>`/* kpi:pendingVisibility */
              SELECT COUNT(*)::int AS "n" FROM "visibility_captures" vc
              JOIN "outlets" o ON o."id" = vc."outletId"
              JOIN (${approved}) ap ON ap."id" = o."partnerId"
              WHERE vc."clientId" = ${clientId} AND vc."status"::text = 'SUBMITTED' ${outletInProgram}`,

        // Audit item 1 (2026-11-19): liability = Σ POSITIVE balances only — a negative wallet (debt) never nets against
        // what other wallets can redeem. D1/D2: points owed = Σ |negative balances| + how many wallets, apart.
        this.prisma.$queryRaw<Array<{ pos: bigint | number | null; neg: bigint | number | null; negN: number }>>`/* kpi:wallets */
          SELECT COALESCE(SUM(w."redeemablePoints") FILTER (WHERE w."redeemablePoints" > 0), 0)::bigint AS "pos",
                 COALESCE(SUM(w."redeemablePoints") FILTER (WHERE w."redeemablePoints" < 0), 0)::bigint AS "neg",
                 (COUNT(*) FILTER (WHERE w."redeemablePoints" < 0))::int AS "negN"
          FROM "wallets" w JOIN ${scopedPartners} ON cp."id" = w."partnerId"
          WHERE cp."clientId" = ${clientId} ${partnerInProgram}`,

        // Payouts RAISED in the dashboard month (every payout under All time), by status.
        this.prisma.$queryRaw<PayoutRow[]>`/* kpi:payoutSummary */
          SELECT p."status"::text AS "status", COUNT(*)::int AS "n", COALESCE(SUM(p."netAmountPaise"), 0)::bigint AS "amt"
          FROM "payout_transactions" p JOIN ${scopedPartners} ON cp."id" = p."partnerId"
          WHERE cp."clientId" = ${clientId} ${partnerInProgram}
          ${createdInMonth ? Prisma.sql`AND p."createdAt" >= ${createdInMonth.gte} AND p."createdAt" < ${createdInMonth.lt}` : Prisma.empty}
          GROUP BY p."status"`,

        // Pending payouts = today's queue, whatever month they were raised in (snapshot — not month-filtered).
        this.prisma.$queryRaw<Array<{ n: number; amt: bigint | number | null }>>`/* kpi:pendingPayouts */
          SELECT COUNT(*)::int AS "n", COALESCE(SUM(p."netAmountPaise"), 0)::bigint AS "amt"
          FROM "payout_transactions" p JOIN ${scopedPartners} ON cp."id" = p."partnerId"
          WHERE cp."clientId" = ${clientId} AND p."status"::text IN (${pendingStatuses}) ${partnerInProgram}`,

        // Master visibility switch — when OFF, the visibility KPI is suppressed so a
        // disabled tenant's residual SUBMITTED rows are not surfaced on the dashboard.
        this.tenantSettings.getVisibilityEnabledUncached(clientId),

        // Program dropdown source — full tenant list, independent of the active filter.
        catalogP,

        // The "N outlets with KYC not yet approved are not counted" note: live outlets (in the program) − approved ones.
        this.prisma.$queryRaw<Array<{ total: number; approved: number }>>`/* kpi:kycNotApprovedOutlets */
          SELECT COUNT(*)::int AS "total", COUNT(ap."id")::int AS "approved"
          FROM "outlets" o LEFT JOIN (${approved}) ap ON ap."id" = o."partnerId"
          WHERE o."clientId" = ${clientId} AND ${live('o')} ${outletInProgram}`,
      ]);
    const availablePrograms = catalog.available;
    const big = (v: bigint | number | null | undefined) => Number(v ?? 0);
    const activePartners = activeRows?.[0]?.n ?? 0;

    // Suppress the visibility KPI for a tenant whose visibility module is OFF.
    let pendingVisibility = visibilityEnabled ? visRows?.[0]?.n ?? 0 : 0;
    let visibility: {
      month: string;
      waiting: number;
      waitingAllMonths: number;
      waitingEarlierMonths: number;
      needsRetake: number;
      rejected: number;
      waitingOnReps: number;
      closedNotApproved: number;
    } | null = null;
    if (visibilityEnabled && photoMode) {
      const cfg = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
      // Approved owners' outlets (ids only, resolved in the DB) — the month counts keep only their captures.
      const approvedOutlets = await loadApprovedOutletIds(this.prisma, clientId);
      const counts = await loadMonthStatusCounts(this.prisma, clientId, cfg, vMonth, {
        now,
        freq: cfg.frequencyPerMonth,
        extraOutlet: variants ? { programName: programNameIn(variants) } : undefined,
        includeOutlet: (id) => approvedOutlets.has(id),
      });
      // The tile = Gifsy's WHOLE review queue (every month) — a capture from an earlier month still waiting is
      // still work to do; the picked month's share is shown beside it.
      pendingVisibility = counts.waitingAllMonths;
      visibility = {
        month: vMonth,
        waiting: counts.waiting,
        waitingAllMonths: counts.waitingAllMonths,
        waitingEarlierMonths: counts.waitingEarlierMonths,
        needsRetake: counts.needsRetake,
        rejected: counts.rejected,
        waitingOnReps: counts.waitingOnReps,
        closedNotApproved: counts.closedNotApproved,
      };
    }

    const w = walletRows?.[0];
    const totalRedeemablePoints = big(w?.pos);
    const totalOwedPoints = Math.max(0, -big(w?.neg));
    const owedWallets = totalOwedPoints > 0 ? w?.negN ?? 0 : 0;
    const pendingPayoutAgg = pendingRows?.[0];
    const liveOutlets = outletRows?.[0]?.total ?? 0;
    const liveApprovedOutlets = outletRows?.[0]?.approved ?? 0;

    const payoutSummary: Record<string, { count: number; amountPaise: number }> = {};
    for (const g of payoutGroups ?? []) {
      payoutSummary[g.status] = { count: g.n, amountPaise: big(g.amt) };
    }

    return {
      // The applied dashboard month ('all' = All time) + the current IST month (monthly cards under All time).
      monthFilter: monthEcho(dm, now),
      activePartners,
      pendingKyc,
      pendingVisibility,
      // Additive (PHOTO_APPROVAL tenants with visibility ON; else null): pendingVisibility = every capture still
      // Waiting for review (any month); this block = the picked month's share + earlier months + what waits on
      // reps (open windows only) + re-takes left when the window closed ("Not approved — window closed").
      visibility,
      totalRedeemablePoints,
      totalOwedPoints,
      owedWallets,
      payoutSummary,
      // Snapshot: every payout still PENDING / INITIATED / PROCESSING today (any month).
      pendingPayouts: {
        count: pendingPayoutAgg?.n ?? 0,
        amountPaise: big(pendingPayoutAgg?.amt),
      },
      // Additive (program filter): the echo of the applied filter, the dropdown source, and the
      // metrics that could NOT be program-scoped (none — every figure joins to an outlet).
      program,
      availablePrograms,
      notProgramScoped: [] as string[],
      // Approved-KYC scope (owner 2026-12-09): every figure but pendingKyc counts approved-KYC owners / outlets only.
      kycScope: 'APPROVED' as const,
      notKycScoped: ['pendingKyc'],
      kycNotApprovedOutlets: Math.max(0, (liveOutlets ?? 0) - (liveApprovedOutlets ?? 0)),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // DASHBOARD — admin/dashboard/kyc (KYC program-health aggregation)
  // ════════════════════════════════════════════════════════════════════════

  /**
   * Field-approval pending bucket: an addressable outlet whose latest submission
   * sits in any of the pre-Gifsy review states (covers the full SO/ASM/RSM chain
   * that slaMetrics() bug (a) misses).
   *
   * The two status sets and the per-outlet stage grouping now live in the shared
   * kyc-rekyc.helper (deriveKycStage) so the KYC Status report reuses the exact same
   * derivation. These aliases keep the existing SLA-detail references unchanged.
   */
  private static readonly KYC_PENDING_FIELD_STATUSES: ReadonlySet<KycStatus> =
    KYC_PENDING_FIELD_STATUSES;

  /** Rejected / re-upload / re-KYC / suspended → "not approved, needs action". */
  private static readonly KYC_REJECT_REUPLOAD_STATUSES: ReadonlySet<KycStatus> =
    KYC_REJECT_REUPLOAD_STATUSES;

  private static readonly KYC_HOUR_MS = 1000 * 60 * 60;

  /**
   * Resolve the tenant's two configurable KYC review-SLA targets (business hours): the
   * field-stage target (submitted → reached Gifsy) and the Gifsy-stage target (latest
   * PENDING_GIFSY entry → decision). Reads the two per-tenant programSetting rows; each is
   * bounds-checked to KYC_SLA_MIN_HOURS–KYC_SLA_MAX_HOURS and falls back to KYC_FIELD_SLA_DEFAULT
   * (24) / KYC_GIFSY_SLA_DEFAULT (96) when the row is absent or holds an out-of-range value.
   */
  private async resolveKycSlaTargets(
    clientId: string,
  ): Promise<{ fieldHrs: number; gifsyHrs: number }> {
    const rows = await this.prisma.programSetting.findMany({
      where: { clientId, settingKey: { in: [KYC_FIELD_SLA_KEY, KYC_GIFSY_SLA_KEY] } },
      select: { settingKey: true, settingValue: true },
    });
    const resolve = (key: string, fallback: number): number => {
      const raw = rows.find((r) => r.settingKey === key)?.settingValue;
      const n = typeof raw === 'string' ? parseInt(raw, 10) : Number(raw);
      if (!Number.isInteger(n) || n < KYC_SLA_MIN_HOURS || n > KYC_SLA_MAX_HOURS) return fallback;
      return n;
    };
    return {
      fieldHrs: resolve(KYC_FIELD_SLA_KEY, KYC_FIELD_SLA_DEFAULT),
      gifsyHrs: resolve(KYC_GIFSY_SLA_KEY, KYC_GIFSY_SLA_DEFAULT),
    };
  }

  /** mean of a numeric array; 0 for an empty array (no NaN). */
  private static mean(xs: number[]): number {
    return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
  }

  /** % of samples <= threshold; 100 when there are no samples. */
  private static compliancePct(xs: number[], thresholdHours: number): number {
    if (xs.length === 0) return 100;
    return (xs.filter((h) => h <= thresholdHours).length / xs.length) * 100;
  }

  private static round1(n: number): number {
    return Math.round(n * 10) / 10;
  }

  /**
   * GET /v1/admin/dashboard/kyc — real KYC-program-health aggregation.
   *
   * Tenant scope is resolved identically to dashboardKpis(): strictly by
   * `user.clientId`. The proxy/JWT layer sets `clientId` to the assumed tenant
   * for an operator-context GIFSY token and to the operator's own (empty) gifsy
   * tenant when native — so GIFSY-native / assumed-tenant / CLIENT_ADMIN all
   * behave exactly like the rest of the admin dashboard. Every query below is
   * tenant-filtered (no cross-tenant leak — fixes slaMetrics() bug (b)).
   *
   * Dashboard month (`month=YYYY-MM | all`, default the current IST month — dashboard-month.ts):
   *   - `sla.*` = KYCs APPROVED in the month (latest submission's approvedAt in the IST month);
   *   - `quality.topRejectionReasons` = rejections recorded in the month (KycStatusHistory.createdAt — indexed);
   *   - `approvedInMonth` = how many outlets' KYC was approved in the month (the SLA cohort; null under All time), and
   *     `approvedInMonthSplit` = the same outlets as first-time / re-KYC / unknown (dashboards/kyc-approved-in-month.ts;
   *     the outlets themselves: kycApprovedOutlets below);
   *   - everything else — universe, headline, funnel, buckets, coverageBy and `quality.reUploadRatePct` (the share of
   *     submissions sitting in RE_UPLOAD_REQUIRED right now) — is a snapshot of today, unchanged by the month.
   * Under All time every figure is exactly the pre-month one.
   *
   * Optional `outletType` (OutletType.code, exact): scopes EVERY section exactly as the program filter does (outlet
   * universe + counts directly; quality/rejection via the submitting partner's live outlets); ANDed with the program
   * on the same outlet; unknown type → zeros. `availableOutletTypes` = the unfiltered dropdown source;
   * `notOutletTypeScoped` lists any section that could not be scoped (none today).
   */
  async kycDashboard(user: JwtPayload, programName?: string, monthInput?: unknown, outletTypeInput?: unknown) {
    const clientId = user.clientId;
    // Optional outlet-type scope (OutletType.code, exact — the Overview billing card's definition). Absent / '' /
    // whitespace = no filter (every where below is then unchanged); repeated / over-long → 400. Validated FIRST so a
    // bad param never runs a query. ANDed with the program filter on the SAME outlet.
    const outletType = normalizeFilterParam(outletTypeInput, 'outletType');
    const now = Date.now();
    const dm = toDashboardMonth(monthInput, 'month', new Date(now));
    const inMonth = (d: Date | null | undefined): boolean =>
      dm.kind === 'all' || (!!d && d.getTime() >= dm.start.getTime() && d.getTime() < dm.endExclusive.getTime());
    // Optional program scope (shared with the approved-outlets list — kycOutletScope). Unfiltered, the catalog runs in
    // the Promise.all below.
    const { filterCatalog, programVariants, outletProgramWhere } = await this.kycOutletScope(clientId, programName, outletType);
    // Ties a KycSubmission to the selected program via its owning partner's outlets: a submission
    // carries no programName; its owner ChannelPartner reaches outlets through the OutletOwner
    // relation (Outlet.programName). GRAIN NOTE: quality/rejection are owner(submission)-grain, so
    // `some` ("owns ≥1 outlet in this program") means a multi-program owner contributes to EACH of
    // its programs — per-program tallies therefore do NOT sum to the unfiltered total. Submissions
    // whose partner is null are excluded from a program-scoped view (no program to attribute to).
    // When unfiltered this contributes nothing. The partner match counts only LIVE outlets (shared
    // `partnerProgramScope`), so Overview "Pending KYC" for a program uses the same rule.
    // Outlet type joins the same way (partner owns ≥1 LIVE outlet in the program AND of the type — same outlet).
    const submissionProgramScope =
      programVariants || outletType ? { partner: partnerOutletScope(programVariants, outletType) } : {};
    // KYC SLA ages count BUSINESS hours only (Mon–Fri, minus the national holiday
    // calendar) — the stage targets are business hours, not calendar. The two targets are
    // per-tenant configurable (field 24h / gifsy 96h defaults), resolved once here.
    const holidays = await loadHolidaySet(this.prisma);
    const { fieldHrs, gifsyHrs } = await this.resolveKycSlaTargets(clientId);

    // ── Addressable universe + the canonical per-outlet status derivation ──────
    // ONE findMany with latest-submission include (mirrors buildOutlets): no N+1.
    const [
      addressableOutlets,
      notInterested,
      inactive,
      reUploadCount,
      totalSubmissions,
      rejectionHistory,
      programCatalog,
      availableOutletTypes,
    ] =
      await Promise.all([
        this.prisma.outlet.findMany({
          // Addressable = every live outlet we are trying to onboard. New outlets are
          // created PENDING (isActive=false) and only flip active on KYC approval, so
          // filtering isActive=true would exclude the entire in-flight KYC population
          // (the very thing this dashboard tracks). The correct exclusions are deleted,
          // NOT_INTERESTED, and genuinely DEACTIVATED (deactivatedAt set) — pending
          // outlets have deactivatedAt=null and stay in the universe.
          // Shared with the Daily Operations Digest (dashboards/kyc-pending-sla.ts) so both count the
          // same population. Prisma's `{ notIn }` EXCLUDES NULL rows; almost every outlet has
          // kycIntent=NULL, so the helper's explicit OR keeps them. BOTH NOT_INTERESTED (declined)
          // and PARKED (admin-removed from pipeline) are excluded so coverage% isn't depressed.
          // Program scope (no-op when unfiltered) folds every outlet-derived metric (headline,
          // funnel, buckets, SLA, coverageBy) to the selected program.
          where: kycAddressableOutletWhere(clientId, outletProgramWhere),
          select: {
            id: true,
            partnerId: true,
            state: true,
            programName: true,
            outletType: { select: { code: true } },
            partner: { select: KYC_DASHBOARD_PARTNER_SELECT },
          },
        }),

        // Informational counts — NOT part of the coverage denominator. Program-scoped too so
        // the "Not Interested / inactive in universe" tile matches the filtered universe.
        this.prisma.outlet.count({
          where: {
            clientId,
            deletedAt: null,
            kycIntent: 'NOT_INTERESTED',
            ...outletProgramWhere,
          },
        }),
        this.prisma.outlet.count({
          // Genuinely DEACTIVATED (not merely KYC-pending) — deactivatedAt is set.
          // OR keeps kycIntent=NULL rows (Prisma `not` would drop them).
          where: {
            clientId,
            deletedAt: null,
            deactivatedAt: { not: null },
            ...outletProgramWhere,
            OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
          },
        }),

        // Quality — re-upload rate over ALL submissions in scope (tenant-filtered + program-scoped
        // via the owner partner's outlets so the rate matches the filtered headline).
        this.prisma.kycSubmission.count({
          where: { user: { clientId }, status: 'RE_UPLOAD_REQUIRED', ...submissionProgramScope },
        }),
        this.prisma.kycSubmission.count({
          where: { user: { clientId }, ...submissionProgramScope },
        }),

        // Rejection-reason tally — TENANT-FILTERED via kycSubmission → user.clientId
        // (slaMetrics() bug (b) was the missing tenant filter here) + program-scoped via the
        // owner partner's outlets so rejection reasons match the filtered headline.
        this.prisma.kycStatusHistory.findMany({
          where: {
            toStatus: 'REJECTED',
            kycSubmission: { user: { clientId }, ...submissionProgramScope },
            ...(dm.kind === 'month' ? { createdAt: { gte: dm.start, lt: dm.endExclusive } } : {}),
          },
          select: { notes: true },
        }),

        // Dropdown source — the FULL set of real distinct programName values for this tenant,
        // IGNORING the program filter (so the option list never collapses to the current
        // selection). Sourced from the outlets themselves, so every option matches an actual
        // outlet.programName value the filter can hit (unlike the settings allow-list, which is
        // free-text-independent). Null programNames are excluded (there's no program to select).
        // Same query as before (loadProgramCatalog), folded by trim: distinct TRIMMED, non-empty names.
        filterCatalog ?? loadProgramCatalog(this.prisma, clientId),

        // Outlet-type dropdown source — the tenant's distinct live outlet-type codes, IGNORING every filter
        // (same list as the Overview billing card).
        loadAvailableOutletTypes(this.prisma, clientId),
      ]);

    const availablePrograms = programCatalog.available;

    const addressableCount = addressableOutlets.length;

    // ── Status grouping (buildOutlets derivation, applied per addressable outlet) ──
    let approved = 0;
    let awaitingGifsy = 0;
    let pendingField = 0;
    let rejectedOrReupload = 0;
    let rejectedCount = 0; // currently-REJECTED only (for approvalRate denom)
    let inProgress = 0; // DRAFT
    let notStarted = 0; // no submission
    // Latest submission APPROVED with approvedAt in the picked month (the SLA cohort) — isKycApprovedInMonth.
    const approvedCohort: typeof addressableOutlets = [];

    // Per-stage SLA bucket detail.
    let pendingFieldWithin = 0;
    let pendingFieldBreached = 0;
    let pendingGifsyWithin = 0;
    let pendingGifsyBreached = 0;

    // SLA distributions (over APPROVED submissions with submittedAt present).
    const fieldChainHours: number[] = [];
    const gifsyReviewHours: number[] = [];
    const endToEndHours: number[] = [];

    // coverageBy accumulators
    const byState = new Map<string, { addressable: number; approved: number }>();
    const byType = new Map<string, { addressable: number; approved: number }>();
    const byProgram = new Map<string, { addressable: number; approved: number }>();

    const bump = (
      m: Map<string, { addressable: number; approved: number }>,
      rawKey: string | null | undefined,
      isApproved: boolean,
    ) => {
      const key = rawKey && rawKey.trim().length > 0 ? rawKey : 'Unspecified';
      const e = m.get(key) ?? { addressable: 0, approved: 0 };
      e.addressable += 1;
      if (isApproved) e.approved += 1;
      m.set(key, e);
    };

    // LATEST KycStatusHistory.createdAt where toStatus === 'PENDING_GIFSY'. The Gifsy clock
    // "restarts on re-entry": a bounced KYC that re-enters the Gifsy queue is timed from its
    // most-recent arrival, not its first. Used for the LIVE Gifsy bucket + the Gifsy-review tile.
    const enteredPendingGifsyAt = (
      history: { toStatus: KycStatus; createdAt: Date }[],
    ): Date | null => {
      let latest: Date | null = null;
      for (const h of history) {
        if (h.toStatus !== 'PENDING_GIFSY') continue;
        if (latest === null || h.createdAt.getTime() > latest.getTime()) {
          latest = h.createdAt;
        }
      }
      return latest;
    };

    // FIRST (earliest) entry into PENDING_GIFSY — the field chain's initial hand-off to Gifsy.
    // The field-chain tile must measure submitted → FIRST hand-off (pure field time); using the
    // LATEST entry would wrongly absorb a bounced KYC's first Gifsy review + rework into "field".
    const firstEnteredPendingGifsyAt = (
      history: { toStatus: KycStatus; createdAt: Date }[],
    ): Date | null => {
      let first: Date | null = null;
      for (const h of history) {
        if (h.toStatus !== 'PENDING_GIFSY') continue;
        if (first === null || h.createdAt.getTime() < first.getTime()) {
          first = h.createdAt;
        }
      }
      return first;
    };

    for (const o of addressableOutlets) {
      const sub = o.partner?.kycSubmissions[0] ?? null;
      const status: KycStatus | 'NOT_STARTED' = sub ? sub.status : 'NOT_STARTED';
      const isApproved = status === 'APPROVED';

      // Canonical per-outlet stage (shared with the KYC Status report). The switch
      // below reproduces the previous if/else buckets exactly — 'Rejected' is the
      // REJECTED-only case that also bumps rejectedCount; 'Re-upload' covers the rest
      // of the reject/re-upload/re-KYC/suspended set.
      switch (deriveKycStage(sub?.status ?? null)) {
        case 'Approved':
          approved += 1;
          break;
        case 'Pending Gifsy':
          awaitingGifsy += 1;
          break;
        case 'Submitted (field approval)':
          pendingField += 1;
          break;
        case 'Rejected':
          rejectedOrReupload += 1;
          rejectedCount += 1;
          break;
        case 'Re-upload':
          rejectedOrReupload += 1;
          break;
        case 'In Progress':
          inProgress += 1;
          break;
        case 'Not Started':
          notStarted += 1; // NOT_STARTED (no submission) or an out-of-set status
          break;
      }

      bump(byState, o.state, isApproved);
      bump(byType, o.outletType?.code, isApproved);
      bump(byProgram, o.programName ?? 'Unassigned', isApproved);

      // ── Per-stage SLA detail ──
      // Shared rule (dashboards/kyc-pending-sla.ts, also used by the Daily Operations Digest): field
      // rows age from submittedAt (else createdAt); PENDING_GIFSY rows from the LATEST Gifsy entry
      // (else submittedAt → createdAt); UNROUNDED business hours, breached when age > target.
      if (status !== 'NOT_STARTED' && sub) {
        const live = kycPendingAge(sub, now, holidays);
        if (live?.stage === 'field') {
          if (live.ageHrs <= fieldHrs) pendingFieldWithin += 1;
          else pendingFieldBreached += 1;
        } else if (live?.stage === 'gifsy') {
          if (live.ageHrs <= gifsyHrs) pendingGifsyWithin += 1;
          else pendingGifsyBreached += 1;
        }
      }

      // ── SLA distributions over APPROVED submissions (submittedAt present) ──
      // Business hours (Mon–Fri minus holidays) so the turnaround tiles match the SLA clock.
      // Field chain = submitted → FIRST hand-off to Gifsy (pure field time, matching the field
      // SLA). Gifsy review = LATEST Gifsy entry → approval (restart-on-re-entry, matching the
      // Gifsy SLA). For a clean (never-bounced) KYC first === latest, so both are unchanged; for
      // a bounced KYC this keeps the first Gifsy review + rework out of the "field" tile.
      if (isKycApprovedInMonth(sub, dm)) approvedCohort.push(o);
      // Month: only KYCs approved IN the month are sampled (All time: every approved KYC, as before).
      if (isApproved && sub && sub.submittedAt && (dm.kind === 'all' || inMonth(sub.approvedAt))) {
        const submittedTs = sub.submittedAt.getTime();
        const firstEnteredAt = firstEnteredPendingGifsyAt(sub.statusHistory);
        const lastEnteredAt = enteredPendingGifsyAt(sub.statusHistory);
        // GIFSY-reject fast-track (Bajaj): the KYC went DRAFT→PENDING_GIFSY at consent — it had NO field stage, so
        // it contributes no field-chain sample (a ~0h sample would fake field compliance). R4: proven ONLY by the
        // fast-track marker on that row (isFastTrackRow), never by the bare edge — an unmarked DRAFT→PENDING_GIFSY
        // row is still counted.
        const skippedFieldStage = sub.statusHistory.some((h) => isFastTrackRow(h));
        if (firstEnteredAt && !skippedFieldStage) {
          fieldChainHours.push(
            businessHoursBetween(submittedTs, firstEnteredAt.getTime(), holidays),
          );
        }
        if (lastEnteredAt && sub.approvedAt) {
          gifsyReviewHours.push(
            businessHoursBetween(lastEnteredAt.getTime(), sub.approvedAt.getTime(), holidays),
          );
        }
        if (sub.approvedAt) {
          endToEndHours.push(businessHoursBetween(submittedTs, sub.approvedAt.getTime(), holidays));
        }
      }
    }

    const inPipeline = pendingField + awaitingGifsy;

    // First-time vs re-KYC of the month's approvals (reads only the cohort's own submissions; nothing under All time).
    const approvedInMonthSplit =
      dm.kind === 'month'
        ? splitKycApprovals(approvedCohort, await classifyKycApprovals(this.prisma, clientId, approvedCohort))
        : null;

    // ── Headline metrics ──
    const coveragePct =
      addressableCount > 0 ? (approved / addressableCount) * 100 : 0;
    const approvalDenom = approved + rejectedCount;
    const approvalRatePct =
      approvalDenom > 0 ? (approved / approvalDenom) * 100 : 100;

    // ── Quality: rejection reasons (tenant-filtered), top 8 by count desc ──
    const reasonTally: Record<string, number> = {};
    for (const r of rejectionHistory) {
      const reason = r.notes && r.notes.trim().length > 0 ? r.notes : 'Unspecified';
      reasonTally[reason] = (reasonTally[reason] ?? 0) + 1;
    }
    const topRejectionReasons = Object.entries(reasonTally)
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const reUploadRatePct =
      totalSubmissions > 0 ? (reUploadCount / totalSubmissions) * 100 : 0;

    // ── coverageBy serialiser: {key, addressable, approved, coveragePct}, top 25 ──
    const serialiseCoverage = (m: Map<string, { addressable: number; approved: number }>) =>
      Array.from(m.entries())
        .map(([key, v]) => ({
          key,
          addressable: v.addressable,
          approved: v.approved,
          coveragePct:
            v.addressable > 0
              ? AdminCoreService.round1((v.approved / v.addressable) * 100)
              : 0,
        }))
        .sort((a, b) => b.addressable - a.addressable)
        .slice(0, 25);

    // ── Resolve the tenant slug for the scope echo (mirrors getTenantConfig). ──
    let tenantSlug = 'ALL';
    if (clientId) {
      try {
        const cfg = await this.tenant.resolveClient(clientId);
        tenantSlug = cfg.slug;
      } catch {
        // Unknown/unresolvable tenant — fall back to the raw clientId rather than 500.
        tenantSlug = clientId;
      }
    }

    return {
      scope: { tenant: tenantSlug, generatedAt: new Date().toISOString() },
      // The applied dashboard month ('all' = All time) + the current IST month.
      monthFilter: monthEcho(dm, new Date(now)),
      // KYCs approved in the picked month (null under All time — the headline `approved` is the all-time count).
      approvedInMonth: dm.kind === 'month' ? approvedCohort.length : null,
      approvedInMonthSplit,
      // Full tenant program list (real distinct outlet.programName values) for the FE dropdown —
      // ALWAYS the complete list, never narrowed by the active filter.
      availablePrograms,
      // Full tenant outlet-type list for the FE dropdown (never narrowed by the active filters).
      availableOutletTypes,
      // Sections that could NOT be scoped to the selected outlet type (none — every query joins to outlets:
      // the universe/counts directly, quality/rejection via the submitting partner's LIVE outlets).
      notOutletTypeScoped: [] as string[],
      universe: {
        addressableOutlets: addressableCount,
        notInterested,
        inactive,
      },
      headline: {
        coveragePct: AdminCoreService.round1(coveragePct),
        approved,
        inPipeline,
        pendingField,
        awaitingGifsy,
        rejectedOrReupload,
        notStarted,
        approvalRatePct: AdminCoreService.round1(approvalRatePct),
      },
      funnel: [
        { stage: 'Not started', count: notStarted },
        { stage: 'In progress', count: inProgress },
        { stage: 'Submitted (field approval)', count: pendingField },
        { stage: 'Pending Gifsy', count: awaitingGifsy },
        { stage: 'Approved', count: approved },
      ],
      buckets: {
        pendingFieldApproval: {
          count: pendingField,
          withinSla: pendingFieldWithin,
          breached: pendingFieldBreached,
          slaHours: fieldHrs,
        },
        pendingGifsyApproval: {
          count: awaitingGifsy,
          withinSla: pendingGifsyWithin,
          breached: pendingGifsyBreached,
          slaHours: gifsyHrs,
        },
      },
      sla: {
        fieldChainAvgHours: AdminCoreService.round1(AdminCoreService.mean(fieldChainHours)),
        gifsyReviewAvgHours: AdminCoreService.round1(AdminCoreService.mean(gifsyReviewHours)),
        endToEndAvgHours: AdminCoreService.round1(AdminCoreService.mean(endToEndHours)),
        fieldCompliancePct: AdminCoreService.round1(
          AdminCoreService.compliancePct(fieldChainHours, fieldHrs),
        ),
        gifsyCompliancePct: AdminCoreService.round1(
          AdminCoreService.compliancePct(gifsyReviewHours, gifsyHrs),
        ),
        sampleSize: endToEndHours.length,
      },
      quality: {
        topRejectionReasons,
        reUploadRatePct: AdminCoreService.round1(reUploadRatePct),
      },
      coverageBy: {
        state: serialiseCoverage(byState),
        outletType: serialiseCoverage(byType),
        program: serialiseCoverage(byProgram),
      },
    };
  }

  /**
   * The KYC dashboard's program + outlet-type scope, shared by the dashboard and its approved-outlets list.
   * Only empty / whitespace / undefined → no program filter; every other value (incl. a program literally named "ALL")
   * is a real filter. Whitespace-tolerant (same as Overview / Program Health): the trimmed selection matches every stored
   * raw variant. The catalog is read only when filtering. Each where key is absent when its filter is off.
   */
  private async kycOutletScope(clientId: string, programName: string | null | undefined, outletType: string | null) {
    const programFilter = programName && programName.trim().length > 0 ? programName.trim() : null;
    const filterCatalog = programFilter ? await loadProgramCatalog(this.prisma, clientId) : null;
    const programVariants = programFilter && filterCatalog ? filterCatalog.variantsOf(programFilter) : null;
    const outletProgramWhere = {
      ...(programVariants ? { programName: programNameIn(programVariants) } : {}),
      ...outletTypeWhere(outletType),
    };
    return { filterCatalog, programVariants, outletProgramWhere };
  }

  /**
   * GET /v1/admin/dashboard/kyc/approved-outlets — the outlets behind the KYC dashboard's "Approved in <month>" card.
   * Same tenant scope (user.clientId), filters, population and rule as kycDashboard's `approvedInMonth`, so `total` equals
   * it. Query: month=YYYY-MM (default the current IST month; `all` → 400) · programName · outletType · page · pageSize
   * (≤ 200). Newest approval first. Carries no phone, PAN or bank data.
   */
  async kycApprovedOutlets(user: JwtPayload, rawQuery: unknown) {
    const q = (rawQuery && typeof rawQuery === 'object' ? rawQuery : {}) as Record<string, unknown>;
    const clientId = user.clientId;
    const outletType = normalizeFilterParam(q.outletType, 'outletType');
    const programName = normalizeFilterParam(q.programName, 'programName');
    const pageSize = intParam(q.pageSize, 'pageSize', BILLING_LIST_DEFAULT_PAGE_SIZE, 1, BILLING_LIST_MAX_PAGE_SIZE);
    const wantedPage = intParam(q.page, 'page', 1, 1, Number.MAX_SAFE_INTEGER);
    const dm = toDashboardMonth(q.month, 'month');
    if (dm.kind !== 'month') {
      throw new BadRequestException('Pick one month (YYYY-MM) — the approved-outlets list has no "all" view.');
    }
    const { outletProgramWhere } = await this.kycOutletScope(clientId, programName, outletType);

    const candidates = await this.prisma.outlet.findMany({
      where: {
        ...kycAddressableOutletWhere(clientId, outletProgramWhere),
        // Only narrows what is read: an outlet whose LATEST submission was approved in the month always matches this;
        // isKycApprovedInMonth below (the dashboard's own rule) decides.
        partner: { kycSubmissions: { some: { status: 'APPROVED', approvedAt: { gte: dm.start, lt: dm.endExclusive } } } },
      },
      select: {
        id: true,
        outletCode: true,
        name: true,
        partnerId: true,
        outletType: { select: { code: true } },
        partner: { select: KYC_DASHBOARD_PARTNER_SELECT },
      },
    });
    const cohort = candidates
      .filter((o) => isKycApprovedInMonth(o.partner?.kycSubmissions[0], dm))
      .map((o) => ({ ...o, approvedAt: o.partner!.kycSubmissions[0].approvedAt! }))
      .sort((a, b) => b.approvedAt.getTime() - a.approvedAt.getTime() || a.outletCode.localeCompare(b.outletCode));
    const classes = await classifyKycApprovals(this.prisma, clientId, cohort);

    const total = cohort.length;
    const page = Math.min(wantedPage, Math.max(1, Math.ceil(total / pageSize)));
    return {
      month: dm.month,
      total,
      split: splitKycApprovals(cohort, classes),
      page,
      pageSize,
      rows: cohort.slice((page - 1) * pageSize, page * pageSize).map((o) => ({
        outletCode: o.outletCode,
        outletName: o.name,
        outletType: o.outletType?.code ?? null,
        kind: classes.get(o.id)?.kind ?? 'UNKNOWN',
        note: classes.get(o.id)?.note ?? null,
        approvedAt: o.approvedAt.toISOString(),
      })),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // TASK-CONFIG — admin/task-config
  // ════════════════════════════════════════════════════════════════════════

  private static readonly DEFAULT_TASK_CONFIG = {
    customTaskLabel: 'HO Notifications / Reminders',
    customTaskItems: [] as unknown[],
  };

  async getTaskConfig(user: JwtPayload) {
    const row = await this.prisma.programSetting.findFirst({
      where: { clientId: user.clientId, settingKey: AdminCoreService.TASK_CONFIG_KEY },
    });
    const config = row ? (row.settingValue as object) : AdminCoreService.DEFAULT_TASK_CONFIG;
    return { config };
  }

  async saveTaskConfig(user: JwtPayload, dto: TaskConfigDto) {
    const clientId = user.clientId;

    const setting = await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId, settingKey: AdminCoreService.TASK_CONFIG_KEY } },
      update: { settingValue: dto as unknown as Prisma.InputJsonValue, updatedById: user.sub },
      create: {
        settingKey: AdminCoreService.TASK_CONFIG_KEY,
        settingValue: dto as unknown as Prisma.InputJsonValue,
        category: 'sales_tasks',
        description: 'Sales dashboard task category configuration',
        updatedById: user.sub,
        clientId,
      },
    });

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'PROGRAM_SETTINGS',
        entityId: setting.id,
        actorId: user.sub,
        metadata: { key: AdminCoreService.TASK_CONFIG_KEY },
      },
    });

    return { config: dto };
  }

  // ════════════════════════════════════════════════════════════════════════
  // GIFT-CONFIG — admin/gift-config
  // ════════════════════════════════════════════════════════════════════════

  async getGiftConfig(user: JwtPayload) {
    const setting = await this.prisma.programSetting.findFirst({
      where: { clientId: user.clientId, settingKey: AdminCoreService.GIFT_CATALOGUE_KEY },
    });
    const gifts = (setting?.settingValue as unknown[]) ?? [];
    return { gifts };
  }

  async saveGiftConfig(user: JwtPayload, body: unknown) {
    const clientId = user.clientId;
    if (!Array.isArray(body)) {
      throw new BadRequestException('Expected an array of gift items');
    }

    await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId, settingKey: AdminCoreService.GIFT_CATALOGUE_KEY } },
      update: { settingValue: body as Prisma.InputJsonValue, updatedById: user.sub },
      create: {
        clientId,
        settingKey: AdminCoreService.GIFT_CATALOGUE_KEY,
        settingValue: body as Prisma.InputJsonValue,
        updatedById: user.sub,
      },
    });

    return { message: 'Gift catalogue saved' };
  }
}

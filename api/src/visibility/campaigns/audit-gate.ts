/**
 * The gate for every /v1/visibility/audit/* route (Visibility campaigns — client Visibility Auditor). Explicit refusal
 * for every case (no silent pass-through), checked FRESH on every call in this order:
 *   1. role: MIS_USER (auditor) · CLIENT_ADMIN (head office) · GIFSY_ADMIN working inside the client (assumed token);
 *      the grants screen: CLIENT_ADMIN + assumed GIFSY_ADMIN only;
 *   2. visibility enabled for the tenant;  3. capture mode PHOTO_APPROVAL;
 *   4. the LASTING campaign marker (hasCampaignScopeConfig — switch on, OR campaignHistory, OR recorded periods; cache
 *      busted). Owner 2027-01-02: a switch-off does NOT stop the client's review — only adding campaign outlets stops;
 *   5. MIS_USER only: a live Visibility Auditor grant (auto-revoked here when the user is no longer an active MIS user);
 *   6. decisions only (forAuditDecision): an assumed GIFSY_ADMIN is view-only → 403 GIFSY_VIEW_ONLY_MESSAGE.
 * Tenant = the caller's JWT clientId (the assumed client for Gifsy) — never a request parameter.
 */
import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  AUDITOR_GRANT_ROLE,
  AUDITOR_NO_GRANT_MESSAGE,
  CAMPAIGNS_OFF_MESSAGE,
  GIFSY_VIEW_ONLY_MESSAGE,
  hasCampaignScopeConfig,
} from './campaigns.contract';
import { hasActiveAuditorGrant } from './auditor-grant';

export const AUDIT_ROLE_MESSAGE = 'Only a Visibility Auditor, head office or Gifsy can use the visibility audit.';
export const AUDIT_GIFSY_ASSUME_MESSAGE = 'Open this client first (work inside the client) to use the visibility audit.';
export const AUDIT_GRANTS_ROLE_MESSAGE = 'Only head office (client admin) or Gifsy can choose who is a Visibility Auditor.';
export const VISIBILITY_NOT_ENABLED_MESSAGE = 'Visibility is not enabled for this tenant.';
export const PHOTO_MODE_NOT_ACTIVE_MESSAGE = 'Visibility photo-approval mode is not active for this tenant.';

/**
 * AUDITOR = MIS user with a grant; HEAD_OFFICE = CLIENT_ADMIN; GIFSY = assumed GIFSY_ADMIN — VIEW-ONLY (owner Q4
 * 2027-01-01: a campaigns client reviews its own photos; every audit route is a campaigns tenant, so Gifsy here may
 * open the queue / detail / media but never approve / reject / hold → `forAuditDecision` refuses it).
 */
export type AuditCallerKind = 'AUDITOR' | 'HEAD_OFFICE' | 'GIFSY';

/** The caller kinds that may approve / reject / hold on the audit routes. */
export function auditKindMayDecide(kind: AuditCallerKind): boolean {
  return kind !== 'GIFSY';
}

export interface AuditCaller {
  clientId: string;
  kind: AuditCallerKind;
  frequencyPerMonth: number;
}

@Injectable()
export class VisibilityAuditGate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  private kindOf(user: JwtPayload, allowAuditor: boolean): AuditCallerKind {
    if (user.role === AUDITOR_GRANT_ROLE && allowAuditor) return 'AUDITOR';
    if (user.role === 'CLIENT_ADMIN') return 'HEAD_OFFICE';
    if (user.role === 'GIFSY_ADMIN') {
      if (user.assumed !== true) throw new ForbiddenException(AUDIT_GIFSY_ASSUME_MESSAGE);
      return 'GIFSY';
    }
    throw new ForbiddenException(allowAuditor ? AUDIT_ROLE_MESSAGE : AUDIT_GRANTS_ROLE_MESSAGE);
  }

  private async tenantGates(clientId: string): Promise<number> {
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) {
      throw new ForbiddenException(VISIBILITY_NOT_ENABLED_MESSAGE);
    }
    if ((await this.tenant.resolveVisibilityCaptureMode(clientId)) !== 'PHOTO_APPROVAL') {
      throw new ForbiddenException(PHOTO_MODE_NOT_ACTIVE_MESSAGE);
    }
    this.tenantSettings.invalidate(clientId);
    const cfg = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    // Owner decision 2027-01-02: the LASTING campaign marker, not the switch's current position — after a switch-off the
    // client keeps reviewing (auditor + head office; Gifsy view-only). A tenant that never switched on (Bajaj) → 403.
    if (!hasCampaignScopeConfig(cfg)) throw new ForbiddenException(CAMPAIGNS_OFF_MESSAGE);
    return cfg?.frequencyPerMonth ?? 1;
  }

  /** Queue / detail / media / approve / reject / hold. */
  async forAudit(user: JwtPayload): Promise<AuditCaller> {
    const kind = this.kindOf(user, true);
    if (!user.clientId) throw new ForbiddenException(AUDIT_ROLE_MESSAGE);
    const frequencyPerMonth = await this.tenantGates(user.clientId);
    if (kind === 'AUDITOR' && !(await hasActiveAuditorGrant(this.prisma, user.clientId, user.sub))) {
      throw new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE);
    }
    return { clientId: user.clientId, kind, frequencyPerMonth };
  }

  /** Approve / reject / hold: every forAudit gate, then Gifsy (view-only) → 403 GIFSY_VIEW_ONLY_MESSAGE. */
  async forAuditDecision(user: JwtPayload): Promise<AuditCaller> {
    const caller = await this.forAudit(user);
    if (!auditKindMayDecide(caller.kind)) throw new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE);
    return caller;
  }

  /** The "Auditor access" screen (grant / revoke / list). */
  async forGrants(user: JwtPayload): Promise<AuditCaller> {
    const kind = this.kindOf(user, false);
    if (!user.clientId) throw new ForbiddenException(AUDIT_GRANTS_ROLE_MESSAGE);
    const frequencyPerMonth = await this.tenantGates(user.clientId);
    return { clientId: user.clientId, kind, frequencyPerMonth };
  }
}

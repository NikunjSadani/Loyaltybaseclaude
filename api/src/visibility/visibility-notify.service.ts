import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService, VisibilityConfigSettings } from '../tenant/tenant-settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { currentWindowKey, windowBoundsForKey } from './visibility-window.helper';
import {
  campaignMonthOpts,
  visibilityCampaignMembershipWhere,
  visibilityUniverseBase,
  withoutCampaignScope,
  withVisibilityProgramWhere,
} from './visibility-scope.helper';
import { campaignRuleApplies, hasCampaignScopeConfig, isCampaignsOn } from './campaigns/campaigns.contract';

export interface WeeklyReminderResult {
  /** Eligible tenants examined (visibilityEnabled AND capture mode PHOTO_APPROVAL). */
  tenants: number;
  /** Distinct reps who received an aggregated web-push (across all tenants). */
  repsNotified: number;
  /** Total in-scope outlets still PENDING an approved capture this window (coverage gap). */
  outletsPending: number;
}

/**
 * VisibilityNotifyService — the WEEKLY Visibility (POSM) capture REMINDER (design
 * VISIBILITY-POSM-DESIGN.md §1 "Weekly reminders — IN v1", owner-confirmed 2026-07-27).
 *
 * Channel = in-app WEB-PUSH ONLY (reuse the free `NotificationQueue` → push-drain
 * worker path, the same enqueue the sales-notifications service uses). NO SMS/WhatsApp.
 * Recipients = the CAPTURING REPS themselves (the front-line rep actively assigned to a
 * pending outlet, at an allowed hierarchy level). NO manager escalation in v1. Cadence =
 * weekly, driven by a `@Public`, shared-secret-gated endpoint pinged by a Cloud Scheduler
 * job (mirrors push /drain + kyc /cleanup-stale-drafts).
 *
 * Per eligible tenant (visibilityEnabled AND visibilityCaptureMode === 'PHOTO_APPROVAL')
 * it computes the CURRENT window's in-scope outlets that do NOT yet have an APPROVED
 * capture (state due / rejected / never = "pending"), resolves each pending outlet's
 * assigned capturing rep, and enqueues ONE aggregated push per rep.
 *
 * FIRE-AND-FORGET: every enqueue is best-effort; a rep with no push subscription simply
 * receives nothing (the drain worker sends to 0 endpoints — the always-visible sales
 * Tasks badge is the fallback). A per-tenant failure is logged and skipped so one bad
 * tenant never blocks the others. Recipient resolution is TENANT-SCOPED on every query.
 */
@Injectable()
export class VisibilityNotifyService {
  private readonly logger = new Logger(VisibilityNotifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Run the weekly reminder across every eligible tenant. Returns a summary
   * { tenants, repsNotified, outletsPending } for the caller/log.
   */
  async runWeeklyReminder(): Promise<WeeklyReminderResult> {
    const now = new Date();

    // Candidate tenants = those with the master switch ON (program_settings-backed,
    // the same row resolveVisibilityEnabled reads). settingValue is a JSON boolean.
    const enabledRows = await this.prisma.programSetting.findMany({
      where: { settingKey: 'visibilityEnabled', settingValue: { equals: true } },
      select: { clientId: true },
    });

    let tenants = 0;
    let repsNotified = 0;
    let outletsPending = 0;

    for (const { clientId } of enabledRows) {
      try {
        // Only the PHOTO_APPROVAL capture mode has a capture-and-approve flow to remind on.
        const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
        if (mode !== 'PHOTO_APPROVAL') continue;

        tenants += 1;
        const res = await this.remindTenant(clientId, now);
        repsNotified += res.repsNotified;
        outletsPending += res.outletsPending;
      } catch (e) {
        this.logger.warn(`[visibility-notify] tenant ${clientId} reminder failed: ${e}`);
      }
    }

    this.logger.log(
      `[visibility-notify] weekly reminder: tenants=${tenants} repsNotified=${repsNotified} outletsPending=${outletsPending}`,
    );
    return { tenants, repsNotified, outletsPending };
  }

  /** One eligible tenant: find pending outlets → aggregate per rep → enqueue one push each. */
  private async remindTenant(
    clientId: string,
    now: Date,
  ): Promise<{ repsNotified: number; outletsPending: number }> {
    const config = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    const { outletScope, frequencyPerMonth, allowedSalesLevels } = config;

    // Tenants with campaign scope information (switch on OR recorded campaign periods): reminded PER STREAM.
    if (hasCampaignScopeConfig(config)) return this.remindTenantStreams(clientId, now, config);

    // No scope configured yet → no outlets in the universe → nothing to remind.
    if (!outletScope || outletScope.length === 0) return { repsNotified: 0, outletsPending: 0 };

    const windowKey = currentWindowKey(now, frequencyPerMonth);
    const dueDate = this.windowEndDate(windowKey, frequencyPerMonth);

    // Pending = in-scope outlets with NO APPROVED capture at the current window (due / rejected /
    // never). In scope = THE single visibility rule (visibilityUniverseBase — the report's
    // denominator and the rep's capture list): KYC-approved (isActive), not deleted / deactivated /
    // NOT_INTERESTED / PARKED, type + program scope — so a rep is never nudged about an outlet their
    // capture list does not show. We load each outlet's single active assignment → its rep.
    const allowedLevels = new Set(allowedSalesLevels ?? []);
    const pendingOutlets = await this.prisma.outlet.findMany({
      // APPLIES-TO (D12): programs/subPrograms narrow the type scope (no-op when neither is set).
      where: withVisibilityProgramWhere(
        {
          ...visibilityUniverseBase(clientId, outletScope),
          NOT: { visibilityCaptures: { some: { windowKey, status: 'APPROVED' } } },
        } as Prisma.OutletWhereInput,
        config,
        // Campaigns-on tenants: membership for the reminded window's month (switch off → undefined, as before).
        campaignMonthOpts(config, windowKey.slice(0, 7)),
      ),
      select: {
        id: true,
        salesAssignments: {
          where: { unassignedAt: null, salesUser: { clientId, deletedAt: null } },
          orderBy: { assignedAt: 'desc' },
          take: 1,
          select: {
            salesUser: {
              select: { userId: true, hierarchyLevel: { select: { code: true } } },
            },
          },
        },
      },
    });

    return this.notifyPendingReps(
      clientId,
      pendingOutlets.map((o) => o.salesAssignments[0]?.salesUser),
      allowedLevels,
      (count) => `${count} ${count === 1 ? 'outlet' : 'outlets'} still need a photo this period (due ${dueDate}). Tap to capture.`,
    );
  }

  /**
   * Campaign-scope tenants (hasCampaignScopeConfig — switch on OR recorded campaign periods): the reminder counts
   * pending VISITS per capture stream (owner 2027-01-01, visibility-metrics "Capture STREAMS"):
   *   - STANDING: an outlet of the standing scope (withoutCampaignScope — type + programme) with no APPROVED standing
   *     capture (campaignId NULL) for the current window;
   *   - CAMPAIGN (current month inside a campaign period only): each live membership of the month whose outlet is in
   *     the month's scope (all outlet guards), with no APPROVED capture OF THAT CAMPAIGN for the window.
   * A standing outlet that is also in a campaign can be pending twice (one visit per stream) — the rep's capture list
   * shows both visits. `outletsPending` is then the number of pending visits.
   */
  private async remindTenantStreams(
    clientId: string,
    now: Date,
    config: VisibilityConfigSettings,
  ): Promise<{ repsNotified: number; outletsPending: number }> {
    const { outletScope, frequencyPerMonth, allowedSalesLevels } = config;
    const windowKey = currentWindowKey(now, frequencyPerMonth);
    const month = windowKey.slice(0, 7);
    const dueDate = this.windowEndDate(windowKey, frequencyPerMonth);
    const allowedLevels = new Set(allowedSalesLevels ?? []);
    const assignmentSelect = {
      where: { unassignedAt: null, salesUser: { clientId, deletedAt: null } },
      orderBy: { assignedAt: 'desc' as const },
      take: 1,
      select: { salesUser: { select: { userId: true, hierarchyLevel: { select: { code: true } } } } },
    };
    const base = visibilityUniverseBase(clientId, outletScope ?? []);
    const standing = await this.prisma.outlet.findMany({
      where: withVisibilityProgramWhere(
        { ...base, NOT: { visibilityCaptures: { some: { windowKey, status: 'APPROVED', campaignId: null } } } } as Prisma.OutletWhereInput,
        withoutCampaignScope(config),
      ),
      select: { id: true, salesAssignments: assignmentSelect },
    });
    const pendingReps = standing.map((o) => o.salesAssignments[0]?.salesUser);
    // Campaign visits are reminded only while the switch is ON (owner 2027-01-02: after a switch-off no campaign visit is
    // asked for — even in a switch-off month kept as a campaign month because captures were already taken, S2).
    if (isCampaignsOn(config) && campaignRuleApplies(config, month)) {
      const memberships = await this.prisma.visibilityCampaignOutlet.findMany({
        where: {
          clientId,
          ...visibilityCampaignMembershipWhere(month),
          outlet: withVisibilityProgramWhere(base, config, { month }),
        },
        select: { outletId: true, campaignId: true, outlet: { select: { salesAssignments: assignmentSelect } } },
      });
      const approved = new Set<string>();
      const outletIds = [...new Set(memberships.map((m) => m.outletId))];
      for (let i = 0; i < outletIds.length; i += 5000) {
        const rows = await this.prisma.visibilityCapture.findMany({
          where: { clientId, windowKey, status: 'APPROVED', campaignId: { not: null }, outletId: { in: outletIds.slice(i, i + 5000) } },
          select: { outletId: true, campaignId: true },
        });
        for (const r of rows) approved.add(`${r.outletId}|${r.campaignId}`);
      }
      const seen = new Set<string>();
      for (const m of memberships) {
        const k = `${m.outletId}|${m.campaignId}`;
        if (approved.has(k) || seen.has(k)) continue;
        seen.add(k);
        pendingReps.push(m.outlet?.salesAssignments[0]?.salesUser);
      }
    }
    return this.notifyPendingReps(
      clientId,
      pendingReps,
      allowedLevels,
      (count) => `${count} outlet ${count === 1 ? 'visit' : 'visits'} still need a photo this period (due ${dueDate}). Tap to capture.`,
    );
  }

  /**
   * Aggregate the pending items per capturing rep and enqueue one push each. `reps[i]` = the assigned rep of one
   * pending item (undefined = no active assignment). Returns outletsPending = every pending item (incl. unassigned).
   */
  private async notifyPendingReps(
    clientId: string,
    reps: Array<{ userId: string; hierarchyLevel: { code: string } } | undefined>,
    allowedLevels: Set<string>,
    bodyOf: (count: number) => string,
  ): Promise<{ repsNotified: number; outletsPending: number }> {
    const outletsPending = reps.length;
    if (outletsPending === 0) return { repsNotified: 0, outletsPending: 0 };

    // Aggregate pending-outlet COUNT per capturing rep (login userId).
    const pendingPerRep = new Map<string, number>();
    for (const rep of reps) {
      // No active assignment → no natural front-line capturer → skip for NOTIFICATION.
      // (The outlet still surfaces on the sales Tasks page for managers to action.)
      if (!rep) continue;
      // L3 — never enqueuePush(null/'' , …). SalesUser.userId is non-nullable in the schema
      // (String @unique), so this is defence-in-depth against a malformed row / future
      // nullability, guaranteeing a push is only ever enqueued for a real login.
      if (!rep.userId) continue;
      // The assigned rep's level is NOT an allowed capturing level → skip that outlet for
      // notification (again: it still shows in the Tasks page for a manager, just no push).
      if (!allowedLevels.has(rep.hierarchyLevel.code)) continue;
      pendingPerRep.set(rep.userId, (pendingPerRep.get(rep.userId) ?? 0) + 1);
    }

    if (pendingPerRep.size === 0) return { repsNotified: 0, outletsPending };

    // One aggregated push per rep. displayName prefixes the title (e.g. "Deoleo Visibility").
    const displayName = await this.tenantDisplayName(clientId);
    await Promise.all(
      Array.from(pendingPerRep.entries()).map(([userId, count]) =>
        this.enqueuePush(userId, `${displayName} Visibility`, bodyOf(count), '/sales/visibility'),
      ),
    );

    return { repsNotified: pendingPerRep.size, outletsPending };
  }

  /** The IST calendar date (YYYY-MM-DD) a window closes on, for the "due {date}" copy. */
  private windowEndDate(windowKey: string, freq: number): string {
    // windowKey = "YYYY-MM-Pn"; take its year-month + the window's endDay.
    const [yearMonth] = windowKey.split('-P');
    const { endDay } = windowBoundsForKey(windowKey, freq);
    return `${yearMonth}-${String(endDay).padStart(2, '0')}`;
  }

  /** Tenant display label for the push title (falls back to the internal/slug name). */
  private async tenantDisplayName(clientId: string): Promise<string> {
    try {
      return (await this.tenant.resolveClient(clientId)).branding.displayName;
    } catch {
      return 'Visibility';
    }
  }

  /**
   * Enqueue a single PUSH row (fire-and-forget). Never throws — a failed enqueue for one
   * rep must not abort the fan-out to the others. The click-through URL rides in `variables`.
   */
  private async enqueuePush(
    userId: string,
    subject: string,
    body: string,
    url: string,
  ): Promise<void> {
    // IN_APP bell-feed row (best-effort; writeInApp swallows its own errors).
    await this.notifications.writeInApp({ userId, subject, body, url });
    // PUSH row — identical to the prior behaviour.
    await this.notifications
      .enqueue({ userId, channel: 'PUSH', subject, body, variables: { url } })
      .catch((e) => this.logger.warn(`[visibility-notify] enqueue failed for ${userId}: ${e}`));
  }
}

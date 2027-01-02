import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantSettingsService, type VisibilityConfigSettings } from '../tenant/tenant-settings.service';
import { TenantService } from '../tenant/tenant.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { resolveGroupParentByPhone } from '../common/partner-group.helper';
import { leaderboardScoreUnit } from '../leaderboard/leaderboard.service';
import { kpiCodeKeys, NAMES_KEY, salesVisibleKpis, achievementOnlyCodes } from '../targets/targets.helpers';
import { ListPartnerTargetsQueryDto } from './dto/partner.dto';
import { GroupVisibilityQueryDto } from './dto/group.dto';
import { istMonthKey, istDateKey } from '../common/ist-date';
import { currentWindowKey, windowBoundsForKey } from '../visibility/visibility-window.helper';
import {
  visibilityCampaignDueMembershipWhere,
  visibilityUniverseWhere,
  withoutCampaignScope,
} from '../visibility/visibility-scope.helper';
import {
  campaignRuleApplies,
  hasCampaignScopeConfig,
  STANDING_CAMPAIGN_LABEL,
} from '../visibility/campaigns/campaigns.contract';
import { AppliesToOutletFacets } from '../common/applies-to/applies-to';
import { kpiAppliesToOutlet, outletPrimaryFallback } from '../sales/outlet-kpi-scope.helper';

/**
 * GroupService — Wave 3 read-only PARENT GROUP OVERVIEW (a consolidated wallet
 * roll-up across a group's child outlets, with per-outlet drill-down).
 *
 * MODEL (docs/plans/PARTNER-MULTI-OUTLET.md)
 *   - A PARENT = `ChannelPartner.isParent=true` — a login-less owner with NO wallet
 *     of its own. Its children = outlets where `Outlet.parentId = parent.id`; each
 *     child owner is a `ChannelPartner` whose derived `groupId = parent.id`.
 *   - The wallet balance is `Int` POINTS on `Wallet` (`partnerId @unique`; no clientId
 *     column → tenant-scoped via `partner.clientId`). This is a sum of Int POINTS —
 *     NOT the BigInt-paise payout layer (never conflate the two).
 *
 * AUTH: the overview is unlocked ONLY when the login's phone matches the group
 * parent's phone (`resolveGroupParentByPhone`, the shared contract). A login with
 * no matching parent simply gets `{ available: false }` — never a 500.
 *
 * READ-ONLY: no spend/redeem/payout is possible from here.
 */
@Injectable()
export class GroupService {
  constructor(
    private readonly prisma: PrismaService,
    // conversionRate lives on TenantSettingsService (same source WalletService reads).
    // Both TenantService + TenantSettingsService are @Global, so no module import is needed.
    private readonly tenantSettings: TenantSettingsService,
    // TenantService.resolveVisibilityEnabled gates the visibility roll-up (opt-in, fail-closed).
    private readonly tenant: TenantService,
  ) {}

  /**
   * Resolve the group parent for a login, applying BOTH gates the wallet roll-up uses
   * (kept in one place so every group-overview read enforces them identically):
   *   1. the login's phone must own a group PARENT (`resolveGroupParentByPhone`), and
   *   2. the OWN-GROUP guard — if the login has its own operating partner, that partner's
   *      derived `groupId` MUST equal the resolved parent. A free-form parent-phone typo
   *      could otherwise collide with an unrelated login's number and expose a foreign
   *      group (audit LOW-1). A parent-only phone (no own partner row) passes.
   *
   * Returns the group's `parentId`, or `null` when the overview is not available for this
   * login (the caller returns `{ available: false }` — never a 500).
   */
  private async resolveGroupParent(user: JwtPayload): Promise<string | null> {
    const parentId = await resolveGroupParentByPhone(this.prisma, {
      clientId: user.clientId,
      phone: user.phone,
    });
    if (!parentId) return null;

    const own = await this.prisma.channelPartner.findFirst({
      where: { userId: user.sub, clientId: user.clientId, deletedAt: null, isParent: false },
      select: { groupId: true },
    });
    if (own && own.groupId !== parentId) return null;

    return parentId;
  }

  /**
   * GET /v1/partner/group/wallet — consolidated wallet roll-up for the login's group.
   *
   * Resolves the parent by phone; if the login owns no parent → `{ available: false }`.
   * Otherwise returns group TOTALS (one aggregate), the per-outlet DRILL-DOWN, and the
   * tenant conversionRate so the FE can render ₹ equivalents. Point fields are numbers
   * (aggregate `_sum` nulls coerced to 0).
   */
  async getWalletRollup(user: JwtPayload) {
    const clientId = user.clientId;
    const parentId = await resolveGroupParentByPhone(this.prisma, {
      clientId,
      phone: user.phone,
    });

    // No parent for this phone → the login simply has no group overview (200, not 500).
    if (!parentId) return { available: false as const };

    // Belt-and-suspenders (audit LOW-1): the parent phone is free-form admin input with no
    // uniqueness enforcement, so a typo could collide with an unrelated login's number. Only
    // unlock the overview when the login is genuinely tied to THIS parent's group — i.e. its own
    // outlet is in the group (`own.groupId === parentId`) OR it has no operating outlet at all
    // (a parent-only phone: the person IS just the group contact — the design's row-4 case). A
    // login whose own outlet is in a DIFFERENT group never sees this group's numbers.
    const own = await this.prisma.channelPartner.findFirst({
      where: { userId: user.sub, clientId, deletedAt: null, isParent: false },
      select: { groupId: true },
    });
    if (own && own.groupId !== parentId) return { available: false as const };

    // Resolve the parent's own identity + the group TOTALS + the per-outlet drill-down +
    // the tenant conversion rate. Every query is tenant-scoped by clientId; the
    // `groupId: parentId` / `parentId` filters inherently exclude parents (no wallet)
    // and every other group.
    const [parent, [totalsAgg, negAgg, outlets], conversionRate] = await Promise.all([
      this.prisma.channelPartner.findFirst({
        where: { id: parentId, clientId, deletedAt: null },
        select: { businessName: true, ownerName: true },
      }),
      // ONE aggregate over every wallet whose partner is in THIS group + tenant.
      // Filter via the SOURCE-OF-TRUTH `outlet.parentId` (the same predicate the drill-down
      // uses) rather than the trigger-DERIVED `partner.groupId` — else a freshly-parented child
      // whose groupId trigger has lagged would show in the drill-down rows but be missed by the
      // totals (audit LOW-2). The `parentId` filter is also the guardrail against summing the
      // whole tenant. (Aggregates over Wallet rows, one per partner → no per-outlet double-count.)
      // Fix round 3/4 (B-risk, item 7): the totals and the negative-balance split are read in ONE REPEATABLE READ
      // transaction — one snapshot for both statements (READ COMMITTED would give each statement its own), so a
      // movement between the two reads can never make them disagree.
      this.prisma.$transaction([
        this.prisma.wallet.aggregate({
          where: { partner: { outlets: { some: { parentId, clientId, deletedAt: null } } } },
          _sum: {
            redeemablePoints: true,
            earnedPoints: true,
            redeemedPoints: true,
            expiredPoints: true,
            lockedPoints: true,
            lifetimeEarned: true,
            lifetimeRedeemed: true,
          },
        }),
        this.prisma.wallet.aggregate({
          where: { partner: { outlets: { some: { parentId, clientId, deletedAt: null } } }, redeemablePoints: { lt: 0 } },
          _sum: { redeemablePoints: true },
          _count: { _all: true },
        }),
        // Round 5 (A2): the per-outlet drill-down in the SAME snapshot, so the rows always add up to the totals.
        this.prisma.outlet.findMany({
        where: { parentId, clientId, deletedAt: null },
        select: {
          id: true,
          outletCode: true,
          name: true,
          isActive: true,
          partner: {
            select: {
              id: true,
              businessName: true,
              ownerName: true,
              // NB: the ChannelPartner→Wallet relation is `wallets` (array); partnerId is
              // @unique so it holds at most one row. A parent/pending child has none → zeros.
              wallets: {
                select: {
                  redeemablePoints: true,
                  earnedPoints: true,
                  redeemedPoints: true,
                  expiredPoints: true,
                  lockedPoints: true,
                },
              },
            },
          },
        },
        orderBy: [{ outletCode: 'asc' }],
      }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
      this.tenantSettings.getConversionRate(clientId),
    ]);

    const sum = totalsAgg._sum;
    // Audit item 2 (2026-11-19): a child wallet in debt (negative balance) must not net against what the other outlets
    // can redeem — the group's available total counts POSITIVE balances only, and the debt is reported separately as
    // `owedPoints` (owner D1: Σ |negative balances|) + `owedWallets` (owner D2: shown with the split). 0 / unchanged
    // totals for a group with no negative child.
    const negativeSum = Math.min(0, negAgg?._sum?.redeemablePoints ?? 0);
    const totals = {
      redeemablePoints: (sum.redeemablePoints ?? 0) - negativeSum,
      owedPoints: Math.max(0, -negativeSum),
      owedWallets: negativeSum < 0 ? (negAgg?._count as { _all?: number } | undefined)?._all ?? 0 : 0,
      earnedPoints: sum.earnedPoints ?? 0,
      redeemedPoints: sum.redeemedPoints ?? 0,
      expiredPoints: sum.expiredPoints ?? 0,
      lockedPoints: sum.lockedPoints ?? 0,
      lifetimeEarned: sum.lifetimeEarned ?? 0,
      lifetimeRedeemed: sum.lifetimeRedeemed ?? 0,
    };

    const outletRows = outlets.map((o) => {
      // A child with no partner (partnerId null) or no wallet row → balances of 0.
      const wallet = o.partner?.wallets?.[0];
      return {
        outletCode: o.outletCode,
        businessName: o.partner?.businessName ?? o.name,
        ownerName: o.partner?.ownerName ?? null,
        isActive: o.isActive,
        redeemablePoints: wallet?.redeemablePoints ?? 0,
        earnedPoints: wallet?.earnedPoints ?? 0,
        redeemedPoints: wallet?.redeemedPoints ?? 0,
        expiredPoints: wallet?.expiredPoints ?? 0,
        lockedPoints: wallet?.lockedPoints ?? 0,
      };
    });

    return {
      available: true as const,
      parent: {
        businessName: parent?.businessName ?? null,
        ownerName: parent?.ownerName ?? null,
      },
      totals,
      conversionRate,
      outlets: outletRows,
    };
  }

  /**
   * GET /v1/partner/group/targets — consolidated per-outlet × KPI target/achievement/pace
   * roll-up for the login's group, PLUS a group total per KPI.
   *
   * Reuses the exact per-outlet × KPI × month algorithm from PartnerService.getTargets
   * (OutletTarget.targetValues = target side, OutletSalesRecord.kpiValues = achievement
   * side, joined on clientId+month+outletCode; pace = achieved ÷ target with the
   * divide-by-zero guard), but sources the outlet set from the GROUP
   * (`outlet.parentId = parentId`) rather than a single partner. The group total per KPI
   * sums each outlet's target + achieved (in-JS reduce over the JSON blobs — never
   * prisma.aggregate, which cannot reach into JSON) → group pace, null when the summed
   * target is absent/0.
   *
   * Month: `q.period` ("YYYY-MM") when supplied, else the most-recent OutletTarget month
   * for the group (same default as getTargets). Every query is tenant-scoped by clientId.
   */
  async getTargetsRollup(user: JwtPayload, q?: ListPartnerTargetsQueryDto) {
    const clientId = user.clientId;
    const parentId = await this.resolveGroupParent(user);
    if (!parentId) return { available: false as const };

    const [parent, outlets] = await Promise.all([
      this.prisma.channelPartner.findFirst({
        where: { id: parentId, clientId, deletedAt: null },
        select: { businessName: true, ownerName: true },
      }),
      // SOURCE-OF-TRUTH group scoping: child outlet codes via `outlet.parentId` (never the
      // trigger-derived partner.groupId). Tenant-scoped by clientId, non-deleted only.
      this.prisma.outlet.findMany({
        where: { parentId, clientId, deletedAt: null },
        // outletType resolves from the AUTHORITATIVE Outlet.outletType.code (Phase 1 root-fix),
        // NOT the stale OutletTarget.outletType snapshot.
        // programName/programCategory = the APPLIES-TO program facets (per-outlet KPI scope, D6).
        select: { outletCode: true, programName: true, programCategory: true, outletType: { select: { code: true } } },
      }),
    ]);

    const parentInfo = {
      businessName: parent?.businessName ?? null,
      ownerName: parent?.ownerName ?? null,
    };
    const outletCodes = outlets.map((o) => o.outletCode);

    // outletCode → current (authoritative) outlet-type code, for the per-outlet projection below.
    const outletTypeByCode = new Map(outlets.map((o) => [o.outletCode, o.outletType?.code]));
    // outletCode → APPLIES-TO facets (current outlet attributes — D9 live evaluation).
    const facetsByCode = new Map<string, AppliesToOutletFacets>(
      outlets.map((o) => [
        o.outletCode,
        { outletType: o.outletType?.code ?? null, program: o.programName ?? null, subProgram: o.programCategory ?? null },
      ]),
    );

    if (outletCodes.length === 0) {
      return { available: true as const, parent: parentInfo, period: q?.period ?? null, kpiTotals: [], outlets: [] };
    }

    // Determine the month: caller's period, else the most-recent month the group has targets for.
    let month: string | null = q?.period ?? null;
    if (!month) {
      const latest = await this.prisma.outletTarget.findFirst({
        where: { clientId, outletCode: { in: outletCodes } },
        orderBy: { month: 'desc' },
        select: { month: true },
      });
      month = latest?.month ?? null;
    }
    if (!month) {
      return { available: true as const, parent: parentInfo, period: null, kpiTotals: [], outlets: [] };
    }

    const whereBase = { clientId, month, outletCode: { in: outletCodes } };

    const [targetRows, achievementRows, allKpiRows] = await Promise.all([
      this.prisma.outletTarget.findMany({
        where: whereBase,
        select: { outletCode: true, outletName: true, targetValues: true },
      }),
      this.prisma.outletSalesRecord.findMany({
        where: whereBase,
        select: { outletCode: true, kpiValues: true },
      }),
      this.prisma.kpiDef.findMany({
        where: { clientId },
        select: {
          code: true, label: true, unit: true, isPrimary: true, order: true, enabled: true, achievementOnly: true,
          outletType: true, outletTypes: true, programs: true, subPrograms: true,
        },
      }),
    ]);
    // Achievement-only KPIs are never shown to a partner — no row, no group total, no primary fallback
    // (owner 2026-11-27). A stored code with NO KpiDef still surfaces as before.
    const hiddenCodes = achievementOnlyCodes(allKpiRows);
    const kpiRows = salesVisibleKpis(allKpiRows);
    // D6 primary fallback considers ENABLED KPIs only (a disabled KPI must never become an outlet's
    // primary). Labels / units / flags still resolve over every KpiDef, exactly as before.
    const enabledKpiRows = kpiRows.filter((k) => k.enabled !== false);

    const kpiLabel = new Map(kpiRows.map((k) => [k.code, k.label]));
    const kpiUnit = new Map(kpiRows.map((k) => [k.code, k.unit]));
    const kpiPrimary = new Map(kpiRows.map((k) => [k.code, k.isPrimary]));
    // APPLIES-TO (D6): each outlet row is a single-outlet view → a KPI out of THAT outlet's scope is
    // hidden (and so not summed into the group totals, which add up the displayed rows); the
    // outlet's primary falls back to its first in-scope KPI. Unscoped KPIs → unchanged.
    const kpiDefByCode = new Map(kpiRows.map((k) => [k.code, k]));

    const targetIndex = new Map(targetRows.map((r) => [r.outletCode, r]));
    const achievementIndex = new Map(achievementRows.map((r) => [r.outletCode, r]));

    const allOutletCodes = new Set([...targetIndex.keys(), ...achievementIndex.keys()]);

    // Group total accumulator per KPI code. `hasTarget`/`hasAchieved` distinguish a genuine 0 sum from
    // "no rows on that side" (→ null, not a fake 0). The "vs target" achievement sums ONLY outlets that
    // have a target (> 0) for the KPI — sales at an outlet without that target must not fill another
    // outlet's target (owner 2026-11-27; same rule as the partner dashboard). Those sales are kept apart in
    // `untargeted` and surfaced as `untargetedAchieved`. A KPI NO outlet has a target for sums every
    // outlet's achieved (a plain "so far" figure), exactly as before.
    const groupAccum = new Map<
      string,
      {
        target: number; achieved: number; hasTarget: boolean; hasAchieved: boolean;
        anyTargeted: boolean; untargeted: number; hasUntargeted: boolean;
      }
    >();

    const outletResults = [...allOutletCodes].sort().map((outletCode) => {
      const tRow = targetIndex.get(outletCode);
      const aRow = achievementIndex.get(outletCode);

      const targetValues = (tRow?.targetValues ?? {}) as Record<string, number>;
      const kpiValues = (aRow?.kpiValues ?? {}) as Record<string, number>;

      const names = ((targetValues as Record<string, unknown>)[NAMES_KEY] ?? {}) as Record<string, string>;

      const facets = facetsByCode.get(outletCode) ?? {};
      const allKpiCodes = new Set(
        [...kpiCodeKeys(targetValues), ...kpiCodeKeys(kpiValues)].filter((code) => {
          if (hiddenCodes.has(code)) return false;
          const def = kpiDefByCode.get(code);
          return !def || kpiAppliesToOutlet(def, facets); // D6: hide an out-of-scope KPI
        }),
      );
      const primaryFallback = outletPrimaryFallback(enabledKpiRows, facets);

      const kpis = [...allKpiCodes].map((code) => {
        const target = Object.prototype.hasOwnProperty.call(targetValues, code) ? targetValues[code] : null;
        const achieved = Object.prototype.hasOwnProperty.call(kpiValues, code) ? kpiValues[code] : null;

        let pace: number | null = null;
        if (target !== null && target !== 0 && achieved !== null) pace = achieved / target;

        // Accumulate group totals (only numeric values count — a missing side stays "absent").
        const acc = groupAccum.get(code) ?? {
          target: 0, achieved: 0, hasTarget: false, hasAchieved: false,
          anyTargeted: false, untargeted: 0, hasUntargeted: false,
        };
        const targeted = typeof target === 'number' && target > 0;
        if (typeof target === 'number') {
          acc.target += target;
          acc.hasTarget = true;
          if (targeted) acc.anyTargeted = true;
        }
        if (typeof achieved === 'number') {
          if (targeted) {
            acc.achieved += achieved;
            acc.hasAchieved = true;
          } else {
            acc.untargeted += achieved;
            acc.hasUntargeted = true;
          }
        }
        groupAccum.set(code, acc);

        const name = names[code] || kpiLabel.get(code) || code;
        const unit = kpiUnit.get(code) ?? '';
        const isPrimary =
          primaryFallback !== null ? code === primaryFallback : (kpiPrimary.get(code) ?? false);

        return { code, name, target, achieved, pace, unit, isPrimary };
      });

      return {
        outletCode,
        outletName: tRow?.outletName ?? outletCode,
        outletType: outletTypeByCode.get(outletCode) ?? '',
        kpis,
      };
    });

    // Group total per KPI (code-sorted for a stable order). Group pace uses the SUMMED
    // target/achieved with the same divide-by-zero guard.
    const kpiTotals = [...groupAccum.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, acc]) => {
        const target = acc.hasTarget ? acc.target : null;
        // Targeted → targeted-outlets-only achievement; no outlet targeted → every outlet's sales ("so far").
        const achieved = acc.anyTargeted
          ? (acc.hasAchieved ? acc.achieved : null)
          : (acc.hasAchieved || acc.hasUntargeted ? acc.achieved + acc.untargeted : null);
        let pace: number | null = null;
        if (target !== null && target !== 0 && achieved !== null) pace = achieved / target;
        const untargeted =
          acc.anyTargeted && acc.hasUntargeted && acc.untargeted !== 0 ? { untargetedAchieved: acc.untargeted } : {};
        return {
          ...untargeted,
          code,
          name: kpiLabel.get(code) || code,
          target,
          achieved,
          pace,
          unit: kpiUnit.get(code) ?? '',
          isPrimary: kpiPrimary.get(code) ?? false,
        };
      });

    return { available: true as const, parent: parentInfo, period: month, kpiTotals, outlets: outletResults };
  }

  /**
   * GET /v1/partner/group/visibility — per-outlet branding-visibility status + roll-up
   * counts for the login's group, for one month.
   *
   * OPT-IN + FAIL-CLOSED: visibility is a per-tenant master switch. When the tenant's
   * `visibilityEnabled` is false (the default), this returns `{ visibilityEnabled: false }`
   * (200 — the FE hides the section) rather than a 403; the whole point is a soft, hideable
   * surface for a parent login. When ON, reads OutletVisibilityRecord for the group's outlet
   * codes. NB: unlike VisibilityService's internal list, this endpoint deliberately does NOT
   * apply the partner-role deny-list — a partner-PARENT login is the intended audience.
   *
   * Month: `q.month` ("YYYY-MM") when supplied, else the current month. Tenant-scoped by clientId.
   */
  async getVisibilityRollup(user: JwtPayload, q?: GroupVisibilityQueryDto) {
    const clientId = user.clientId;
    const parentId = await this.resolveGroupParent(user);
    if (!parentId) return { available: false as const };

    // Fail-closed opt-in gate. Read UNCACHED (resolveVisibilityEnabled) so an OFF→ON flip is
    // honoured immediately; a read error / missing row / non-boolean → OFF.
    const visibilityEnabled = await this.tenant.resolveVisibilityEnabled(clientId);

    const [parent, outlets] = await Promise.all([
      this.prisma.channelPartner.findFirst({
        where: { id: parentId, clientId, deletedAt: null },
        select: { businessName: true, ownerName: true },
      }),
      this.prisma.outlet.findMany({
        where: { parentId, clientId, deletedAt: null },
        select: { outletCode: true, name: true },
      }),
    ]);

    const parentInfo = {
      businessName: parent?.businessName ?? null,
      ownerName: parent?.ownerName ?? null,
    };

    // OFF → section hidden by the FE. Still 200 + parent identity so the shell can render.
    if (!visibilityEnabled) {
      return { available: true as const, visibilityEnabled: false as const, parent: parentInfo };
    }

    // PHOTO_APPROVAL tenants (Bajaj) record visibility as VisibilityCapture rows (photo capture +
    // review), NOT OutletVisibilityRecord (that table is the AMOUNT_UPLOAD Excel path, empty for a
    // photo tenant) — so reading the old table showed every outlet as "No record". AMOUNT_UPLOAD
    // tenants keep the exact response below.
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (mode === 'PHOTO_APPROVAL') {
      return this.photoVisibilityRollup(clientId, parentId, parentInfo);
    }

    const month = q?.month ?? istMonthKey(new Date());
    const outletCodes = outlets.map((o) => o.outletCode);
    const nameByCode = new Map(outlets.map((o) => [o.outletCode, o.name]));

    const records = outletCodes.length
      ? await this.prisma.outletVisibilityRecord.findMany({
          where: { clientId, month, outletCode: { in: outletCodes } },
          select: { outletCode: true, status: true, dateOfCapture: true, approvedBy: true },
        })
      : [];

    const recByCode = new Map(records.map((r) => [r.outletCode, r]));

    // One row per GROUP outlet (an outlet with no record for the month shows status null →
    // counted under noRecord), so the parent sees a complete picture, not just captured ones.
    const outletRows = [...outletCodes].sort().map((code) => {
      const rec = recByCode.get(code);
      return {
        outletCode: code,
        outletName: nameByCode.get(code) ?? code,
        status: rec?.status ?? null,
        dateOfCapture: rec?.dateOfCapture ? istDateKey(rec.dateOfCapture) : null,
        approvedBy: rec?.approvedBy ?? null,
      };
    });

    const counts = { total: outletCodes.length, approved: 0, underReview: 0, pending: 0, noRecord: 0 };
    for (const row of outletRows) {
      if (row.status === 'APPROVED') counts.approved++;
      else if (row.status === 'UNDER_REVIEW') counts.underReview++;
      else if (row.status === 'PENDING') counts.pending++;
      else counts.noRecord++;
    }

    return {
      available: true as const,
      visibilityEnabled: true as const,
      mode: 'AMOUNT_UPLOAD' as const,
      parent: parentInfo,
      month,
      counts,
      outlets: outletRows,
    };
  }

  /**
   * PHOTO_APPROVAL roll-up for a group: each group outlet's VisibilityCapture status for the
   * CURRENT window (IST, the tenant's capture frequency). In scope = visibilityUniverseWhere — THE
   * one rule the report screen, Excel, dashboards and the rep's capture list use (type / programme /
   * sub-programme, KYC-approved, not deactivated, not Not-interested / Parked). Group outlets outside it
   * are listed with inScope:false and are NOT counted, so the parent sees why a shop has no status
   * instead of a silent gap. Status codes stay codes; the FE shows the plain words.
   */
  private async photoVisibilityRollup(
    clientId: string,
    parentId: string,
    parentInfo: { businessName: string | null; ownerName: string | null },
  ) {
    const config = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    const freq = config.frequencyPerMonth;
    const now = new Date();
    const windowKey = currentWindowKey(now, freq);
    const { startDay, endDay } = windowBoundsForKey(windowKey, freq);
    // Two capture STREAMS (owner 2027-01-01) — campaign-scope tenants only (switch on or recorded periods): one row
    // per (outlet, stream). Every other tenant (Bajaj) → the single-stream code below, byte-for-byte.
    if (hasCampaignScopeConfig(config)) {
      return this.photoVisibilityRollupStreamed(clientId, parentId, parentInfo, config, windowKey, { startDay, endDay });
    }

    const outlets = await this.prisma.outlet.findMany({
      where: { parentId, clientId, deletedAt: null, deactivatedAt: null },
      select: {
        id: true,
        outletCode: true,
        name: true,
      },
    });
    // The single in-scope rule, decided by the database (never re-implemented in memory).
    const scopedRows = config.outletScope.length
      ? await this.prisma.outlet.findMany({
          where: { AND: [visibilityUniverseWhere(clientId, config), { parentId }] },
          select: { id: true },
        })
      : [];
    const scopedSet = new Set(scopedRows.map((o) => o.id));
    const inScope = (o: (typeof outlets)[number]) => scopedSet.has(o.id);
    const scopedIds = outlets.filter(inScope).map((o) => o.id);

    const captures = scopedIds.length
      ? await this.prisma.visibilityCapture.findMany({
          where: { clientId, windowKey, outletId: { in: scopedIds } },
          select: { outletId: true, status: true, receivedAt: true, reviewedAt: true, currentVersion: true },
        })
      : [];
    const capByOutlet = new Map(captures.map((c) => [c.outletId, c]));

    const counts = { total: scopedIds.length, approved: 0, waiting: 0, needsRetake: 0, rejected: 0, notCaptured: 0, notInScope: 0 };
    const rows = [...outlets]
      .sort((a, b) => a.outletCode.localeCompare(b.outletCode))
      .map((o) => {
        const scoped = inScope(o);
        const cap = scoped ? capByOutlet.get(o.id) : undefined;
        if (!scoped) counts.notInScope++;
        else if (!cap) counts.notCaptured++;
        else if (cap.status === 'APPROVED') counts.approved++;
        else if (cap.status === 'SUBMITTED') counts.waiting++;
        else if (cap.status === 'CHANGES_REQUESTED') counts.needsRetake++;
        else counts.rejected++;
        return {
          outletCode: o.outletCode,
          outletName: o.name,
          inScope: scoped,
          status: cap?.status ?? null,
          capturedAt: cap?.receivedAt ? istDateKey(cap.receivedAt) : null,
          reviewedAt: cap?.reviewedAt ? istDateKey(cap.reviewedAt) : null,
          version: cap?.currentVersion ?? null,
        };
      });

    return {
      available: true as const,
      visibilityEnabled: true as const,
      mode: 'PHOTO_APPROVAL' as const,
      parent: parentInfo,
      windowKey,
      window: { startDay, endDay },
      counts,
      outlets: rows,
    };
  }

  /**
   * The PHOTO_APPROVAL roll-up on a campaign-scope tenant (switch on, or off with recorded campaign periods): the SAME
   * per-stream rule as the visibility report's open window (VisibilityReportService.buildSlots) —
   *   - STANDING stream: the group outlet is in the standing universe (withoutCampaignScope) ↔ its capture with
   *     campaignId NULL;
   *   - CAMPAIGN streams (the window's month inside a campaign period only): one per live membership of the month whose
   *     outlet is in the month's full universe ↔ that campaign's capture.
   * An outlet in both has TWO rows (told apart by `campaignId` — null = standing — and `campaign`, "Standing" or the
   * campaign's name); `counts.total` and every status count are over those rows (visits due), exactly like the report's
   * summary. A group outlet in neither stream is ONE row with inScope:false (campaignId / campaign null), never counted.
   * A capture of a stream the outlet is not in (e.g. removed from that campaign) is not shown — as on the report.
   */
  private async photoVisibilityRollupStreamed(
    clientId: string,
    parentId: string,
    parentInfo: { businessName: string | null; ownerName: string | null },
    config: VisibilityConfigSettings,
    windowKey: string,
    window: { startDay: number; endDay: number },
  ) {
    const month = windowKey.slice(0, 7);
    const outlets = await this.prisma.outlet.findMany({
      where: { parentId, clientId, deletedAt: null, deactivatedAt: null },
      select: { id: true, outletCode: true, name: true },
    });
    const standingRows = config.outletScope.length
      ? await this.prisma.outlet.findMany({
          where: { AND: [visibilityUniverseWhere(clientId, withoutCampaignScope(config)), { parentId }] },
          select: { id: true },
        })
      : [];
    const standingSet = new Set(standingRows.map((o) => o.id));
    // DUE memberships (owner 2027-01-02: captured-only in a switch-off month); its outlet clause is AND-ed, not replaced.
    const due = visibilityCampaignDueMembershipWhere(config, month);
    const memberships = campaignRuleApplies(config, month)
      ? await this.prisma.visibilityCampaignOutlet.findMany({
          where: {
            clientId,
            ...due,
            outlet: {
              AND: [
                ...(due.outlet ? [due.outlet as Prisma.OutletWhereInput] : []),
                visibilityUniverseWhere(clientId, config, { month }),
                { parentId },
              ],
            },
          },
          select: { outletId: true, campaignId: true, campaign: { select: { name: true } } },
          orderBy: [{ addedAt: 'asc' }, { id: 'asc' }],
        })
      : [];
    const campaignsByOutlet = new Map<string, Array<{ id: string; name: string }>>();
    for (const m of memberships) {
      const list = campaignsByOutlet.get(m.outletId) ?? [];
      if (!list.some((c) => c.id === m.campaignId)) list.push({ id: m.campaignId, name: m.campaign?.name ?? 'Unknown campaign' });
      campaignsByOutlet.set(m.outletId, list);
    }
    const inAnyStream = (id: string) => standingSet.has(id) || campaignsByOutlet.has(id);
    const scopedIds = outlets.map((o) => o.id).filter(inAnyStream);

    const captures = scopedIds.length
      ? await this.prisma.visibilityCapture.findMany({
          where: { clientId, windowKey, outletId: { in: scopedIds } },
          select: { outletId: true, campaignId: true, status: true, receivedAt: true, reviewedAt: true, currentVersion: true },
        })
      : [];
    // One capture per (outlet, window, stream) — the partial unique indexes guarantee it.
    const capByStream = new Map(captures.map((c) => [`${c.outletId}|${c.campaignId ?? ''}`, c]));

    const counts = { total: 0, approved: 0, waiting: 0, needsRetake: 0, rejected: 0, notCaptured: 0, notInScope: 0 };
    const rows: Array<{
      outletCode: string;
      outletName: string;
      inScope: boolean;
      campaignId: string | null;
      campaign: string | null;
      status: string | null;
      capturedAt: string | null;
      reviewedAt: string | null;
      version: number | null;
    }> = [];
    for (const o of [...outlets].sort((a, b) => a.outletCode.localeCompare(b.outletCode))) {
      const streams: Array<{ id: string | null; name: string }> = [
        ...(standingSet.has(o.id) ? [{ id: null, name: STANDING_CAMPAIGN_LABEL }] : []),
        ...(campaignsByOutlet.get(o.id) ?? []),
      ];
      if (streams.length === 0) {
        counts.notInScope++;
        rows.push({
          outletCode: o.outletCode, outletName: o.name, inScope: false, campaignId: null, campaign: null,
          status: null, capturedAt: null, reviewedAt: null, version: null,
        });
        continue;
      }
      for (const s of streams) {
        const cap = capByStream.get(`${o.id}|${s.id ?? ''}`);
        counts.total++;
        if (!cap) counts.notCaptured++;
        else if (cap.status === 'APPROVED') counts.approved++;
        else if (cap.status === 'SUBMITTED') counts.waiting++;
        else if (cap.status === 'CHANGES_REQUESTED') counts.needsRetake++;
        else counts.rejected++;
        rows.push({
          outletCode: o.outletCode,
          outletName: o.name,
          inScope: true,
          campaignId: s.id,
          campaign: s.name,
          status: cap?.status ?? null,
          capturedAt: cap?.receivedAt ? istDateKey(cap.receivedAt) : null,
          reviewedAt: cap?.reviewedAt ? istDateKey(cap.reviewedAt) : null,
          version: cap?.currentVersion ?? null,
        });
      }
    }

    return {
      available: true as const,
      visibilityEnabled: true as const,
      mode: 'PHOTO_APPROVAL' as const,
      parent: parentInfo,
      windowKey,
      window,
      counts,
      outlets: rows,
    };
  }

  /**
   * GET /v1/partner/group/leaderboard — the group's partners' rows in the tenant's latest
   * published leaderboard snapshot. Each row's `rank` is its TENANT-WIDE rank (the intended
   * "how do my shops rank among ALL partners" semantic) — we filter the published snapshot's
   * entries down to the group's partner ids, we do NOT re-rank within the group.
   *
   * Reuses LeaderboardService's snapshot selection (latest isPublished snapshot for a config
   * in the caller's tenant); no feature-flag gate (matches the single-partner leaderboard).
   * `groupPartnerIds` = every partner owning an outlet in the group (`outlet.parentId`).
   * No published snapshot → `{ snapshot: null, entries: [] }`. Tenant-scoped by clientId.
   */
  async getLeaderboardRollup(user: JwtPayload) {
    const clientId = user.clientId;
    const parentId = await this.resolveGroupParent(user);
    if (!parentId) return { available: false as const };

    const [parent, groupPartners] = await Promise.all([
      this.prisma.channelPartner.findFirst({
        where: { id: parentId, clientId, deletedAt: null },
        select: { businessName: true, ownerName: true },
      }),
      // The group's partner ids = partners owning at least one outlet in the group. Scoped
      // both on the partner (clientId, non-deleted) and via the source-of-truth outlet.parentId.
      this.prisma.channelPartner.findMany({
        where: {
          clientId,
          deletedAt: null,
          outlets: { some: { parentId, clientId, deletedAt: null } },
        },
        select: { id: true },
      }),
    ]);

    const parentInfo = {
      businessName: parent?.businessName ?? null,
      ownerName: parent?.ownerName ?? null,
    };
    const groupPartnerIds = groupPartners.map((p) => p.id);

    // Latest published snapshot for a config in the caller's tenant (same query as LeaderboardService).
    const snapshot = await this.prisma.leaderboardSnapshot.findFirst({
      where: { isPublished: true, config: { clientId } },
      orderBy: { snapshotDate: 'desc' },
      include: { config: { select: { leaderboardType: true } } },
    });

    if (!snapshot) {
      return { available: true as const, parent: parentInfo, snapshot: null, entries: [], unit: null };
    }

    const entries = groupPartnerIds.length
      ? await this.prisma.leaderboardEntry.findMany({
          where: { snapshotId: snapshot.id, partnerId: { in: groupPartnerIds } },
          include: { partner: { select: { id: true, businessName: true } } },
          orderBy: { rank: 'asc' },
        })
      : [];

    const rankedEntries = entries.map((e) => ({
      rank: e.rank, // tenant-wide rank
      partnerId: e.partnerId,
      partnerName: e.partner?.businessName ?? 'Unknown',
      // Decimal → number (a Prisma Decimal serialises as a STRING, which the app's number formatter shows as "—").
      score: e.score === null || e.score === undefined ? null : Number(e.score),
      rankChange: e.rankChange,
    }));

    return {
      available: true as const,
      parent: parentInfo,
      snapshot: {
        snapshotDate: snapshot.snapshotDate,
        periodStartDate: snapshot.periodStartDate,
        periodEndDate: snapshot.periodEndDate,
      },
      entries: rankedEntries,
      // round-10 F3: the score's display unit from the board type — the SAME rule as /v1/leaderboard.
      unit: leaderboardScoreUnit(snapshot.config?.leaderboardType),
    };
  }
}

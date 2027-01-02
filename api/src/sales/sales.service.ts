import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { VisibilityGuideService } from '../visibility/visibility-guide.service';
import { flooredTargetPct, isTargetMet, snap6 } from '../common/target-math';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { isReKycActionable } from '../common/kyc-rekyc.helper';
import { istDateKey } from '../common/ist-date';
import {
  resolveGroupPan,
  resolveGroupIdentity,
  resolveGroupCarryForwardDocs,
  type GroupIdentity,
} from '../common/partner-group.helper';
import type { Prisma } from '@prisma/client';
import {
  isSelfOrDescendant,
  descendantSalesUserIds,
  effectiveDirectReportIds,
  immediateReporteeForOutlet,
  promotedActiveReportIds,
  promotedReportIds,
  type SalesUserEdge,
} from './sales-hierarchy-access.helper';
import { loadSalesHierarchy, type SalesHierarchyNode } from './sales-hierarchy.loader';
import { kpisForScopeFilter, primaryKpiFor } from './sales-kpi-type.helper';
import { AppliesToOutletFacets, appliesToFilter, kpiAppliesTo } from '../common/applies-to/applies-to';
import { kpiOutletPredicate, scopedKpiPredicates } from './outlet-kpi-scope.helper';
import { kpiCodeKeys, currentMonthKey, salesVisibleKpis, achievementOnlyCodes } from '../targets/targets.helpers';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
// READ-ONLY reuse of the visibility window-key math (pure helper, no DI) — the VISIBILITY
// pseudo-KPI's "current window" MUST use the same formula the capture/notify services use.
import { currentWindowKey } from '../visibility/visibility-window.helper';
import {
  visibilityCampaignDueMembershipWhere,
  visibilityUniverseWhere,
  withoutCampaignScope,
} from '../visibility/visibility-scope.helper';
import { campaignRuleApplies, hasCampaignScopeConfig } from '../visibility/campaigns/campaigns.contract';
import type { VisibilityConfigSettings } from '../tenant/tenant-settings.service';
import { resolveTenantFeatures } from '../common/tenant-features.helper';
import { pickDeliveryDefaults } from '../partner/delivery-defaults.helper';
import { mapBounded } from '../common/map-bounded';
import { NOT_INTERESTED_IN_FLIGHT_STATUSES } from '../kyc/kyc-not-interested.constants';
import { loadPendingKycs, presentPendingKyc, type PendingKycRecord } from '../kyc/kyc-pending.helper';
import {
  govRegistrationFromDocs,
  isGovRegistrationEnabled,
  isGovRegType,
  type GovRegistrationDocType,
} from '../common/gov-registration';
import { hasReKycFlags, reKycTextIssues, type ReKycFlags } from '../common/rekyc-fields';
import { isCompletePayoutRail, isPayoutMissingOnFile } from '../common/payout-rail.helper';
import { loadGovRegistrationDocs } from '../kyc/gov-registration-scope';
import {
  SS_SUBMITTER_MESSAGE, SUBSTOCKIST_POLICY, isSubstockistSubmitterLevel, substockistPanIssueOnFile,
} from '../kyc/substockist-kyc.helper';
import { resolveEffectiveKycStatus, type KycSubmissionCandidate } from '../kyc/kyc-eligibility';
import { outletPayability } from '../points-engine/points-compute-kyc';
import { govRegAcceptedSubmissionWhere } from '../kyc/gov-registration-uniqueness';
import { displayablePhone, isVacantDisplayName, isVacantLogin, isVacantPlaceholderUser } from '../admin-core/hierarchy-persistence';

/**
 * Two capture STREAMS (owner 2027-01-01) for the VISIBILITY pseudo-KPI — campaign-scope tenants only. `dueByOutlet`:
 * outlet → the streams due in the current window (null = standing, else a campaign id); `approved`:
 * `${outletId}|${campaignId ?? ''}` pairs with an APPROVED capture in that window. Bajaj: streamed false, both empty.
 */
interface VisibilityStreamStatus {
  streamed: boolean;
  dueByOutlet: Map<string, Array<string | null>>;
  approved: Set<string>;
}

/** The re-entry statuses existingKyc is built for (mirrors the RE_ENTRY list in buildOutlets). */
const GOV_REG_RE_ENTRY_STATUSES: string[] = ['DRAFT', 'REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED', 'RE_KYC_REQUIRED'];

/**
 * Relation filter that FULLY hides admin-PARKED outlets from sales reps: an outlet whose
 * `kycIntent === 'PARKED'` must never appear in a rep's outlet list, any derived count, or the
 * dashboard. Applied to every `salesUserAssignment.findMany` that loads outlets for a rep.
 *
 * TRAP: Prisma `{ not: 'PARKED' }` DROPS rows whose kycIntent is NULL (SQL NULL semantics), so a
 * normal outlet (kycIntent null) or a NOT_INTERESTED outlet would vanish too. The OR-wrap with
 * `{ kycIntent: null }` KEEPS those and drops ONLY the PARKED ones.
 */
export const NOT_PARKED_OUTLET = {
  OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' as const } }],
};

/**
 * The outlets a rep's lists AND counts show: not admin-PARKED and not soft-deleted. One shared
 * filter so the dashboard counts, team roll-up, member detail and the outlets list always agree
 * (2026-11-19: a soft-deleted outlet whose assignment was never closed used to be listed/counted).
 */
export const LISTED_OUTLET = { ...NOT_PARKED_OUTLET, deletedAt: null };

/**
 * The member-row shape of the Team / Team-view screens (a direct report OR a report promoted past a
 * REMOVED manager — G3). The promotions are added on top of `_count.subordinates` by
 * `withPromotedReports`, so teamSize = the member's EFFECTIVE team. Two counting bases, each exactly what
 * the screen counted before (F2 — identical whenever nobody is deleted):
 *   - /sales/team (getTeam): every NON-DELETED subordinate, active or inactive (was the unfiltered count;
 *     a deleted subordinate is no longer a team member);
 *   - /sales/team-view: ACTIVE non-deleted subordinates only (drives the drill-down route, unchanged).
 */
const TEAM_MEMBER_INCLUDE = {
  user: { select: { name: true, phone: true } },
  hierarchyLevel: { select: { code: true, name: true, level: true } },
  _count: { select: { subordinates: { where: { deletedAt: null } } } },
} satisfies Prisma.SalesUserInclude;
const TEAM_VIEW_MEMBER_INCLUDE = {
  user: { select: { name: true, phone: true } },
  hierarchyLevel: { select: { code: true, name: true, level: true } },
  _count: { select: { subordinates: { where: { isActive: true, deletedAt: null } } } },
} satisfies Prisma.SalesUserInclude;
type TeamMemberRow = Prisma.SalesUserGetPayload<{ include: typeof TEAM_MEMBER_INCLUDE }>;

/** Re-order DB rows to match a walk order (F8 — one member order for every team / filter list). */
function orderByIds<T extends { id: string }>(rows: T[], ids: string[]): T[] {
  const pos = new Map(ids.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
}



/** A Team-Member filter option on the /sales/outlets screen (direct or promoted report — G3). */
const OUTLET_FILTER_MEMBER_SELECT = {
  id: true,
  employeeCode: true,
  user: { select: { name: true } },
  hierarchyLevel: { select: { code: true, name: true } },
} satisfies Prisma.SalesUserSelect;

/**
 * One row of the sales team leaderboard — the exact shape the FE
 * (platform/src/app/sales/leaderboard/page.tsx) consumes. Entries are returned
 * already sorted best-first; the FE assigns rank by array order.
 */
export type LeaderboardStatus = 'OK' | 'NO_TARGET' | 'NO_DATA';

export interface SalesEntry {
  /** Opaque, stable per-row key (the peer's login user id) — the FE keys the rankings list on this
   *  so identically-named peers in a large cohort can't collide on a React key. Not displayed. */
  userId: string;
  name: string;
  /** The rep's DIRECT manager's name (owner 2026-12-16) — "Reports to: <name>". '' = no manager, or the
   *  position is vacant / inactive → the FE hides the line (never a placeholder name). Replaced `territory`. */
  reportsTo: string;
  /** null = nothing to score (`status` NO_TARGET / NO_DATA) — rendered neutral, ranked last (round-7 #3). */
  achievementPct: number | null;
  status: LeaderboardStatus;
  activeOutlets: number;
  /** previous-month rank − current-month rank (+ve = moved up vs last month). */
  change: number;
  isMe?: boolean;
  /** Caller's row only: the EXACT percentage-point gap to the rep ranked just above, rounded UP to 0.1 so that
   *  gaining it really reaches them (round-4 #7). null when there is no one above, or the two are tied on
   *  the exact ratio (rank decided by the tie-break only). */
  gapToNextPct?: number | null;
}

/** One leaderboard tab = an ancestor manager up the caller's reporting chain (or the national-head
 * sentinel). The cohort ranked under a tab is the caller's SAME-LEVEL peers within that ancestor's
 * sub-tree. See docs/plans/HIERARCHY-LEADERBOARD-DESIGN.md. */
export interface LeaderboardTab {
  id: string; // the ancestor's SalesUser id, or 'national' for a top-of-chain caller
  name: string; // the ancestor's name (fallback: their hierarchy-level name)
}
export interface LeaderboardResult {
  tabs: LeaderboardTab[];
  selectedTabId: string;
  entries: SalesEntry[];
}
const NATIONAL_LEADERBOARD_TAB = 'national';
const MAX_LEADERBOARD_LEVELS = 3;

/**
 * One in-scope outlet, as rolled up from a sales user's assignments for the team-view /
 * trade-comparison aggregates. Lifted to module scope so the shared aggregate below and the
 * service's two consumers (getTeamView, getTradeComparison) share ONE shape.
 */
export type OutletScopeInfo = {
  id: string;
  code: string | null;
  typeCode: string;
  typeName: string;
  program: string;
  /** Outlet.programCategory ('' when blank) — the APPLIES-TO sub-program facet. Internal only. */
  subProgram: string;
  status: string;
  isActive: boolean;
  /** In the "team sales vs target" population (isSalesTargetOutlet) — drives every target / ₹ figure. */
  salesEligible: boolean;
  /** Why a LISTED outlet is out of the population (salesTargetExclusion) — null when eligible. */
  exclusionReason?: string | null;
};

/** KYC states that are terminal (no further rep action) — drives the kycPending count. */
const TERMINAL_KYC = ['APPROVED', 'REJECTED', 'NOT_INTERESTED'];

/** KpiDef scope columns selected wherever a sales view resolves a KPI set / per-outlet scope. */
const KPI_SCOPE_SELECT = { outletType: true, outletTypes: true, programs: true, subPrograms: true } as const;

/**
 * APPLIES-TO: the `valueInScope` argument for aggregateTargetMet — "is KpiDef `k` in this outlet's
 * scope?" over an OutletScopeInfo. `undefined` for an unscoped / unknown KPI (→ aggregate unchanged).
 */
export function scopeInfoPredicate(
  k: Parameters<typeof kpiOutletPredicate>[0],
): ((o: OutletScopeInfo) => boolean) | undefined {
  const p = kpiOutletPredicate(k);
  if (!p) return undefined;
  return (o) => p({ outletType: o.typeCode, program: o.program, subProgram: o.subProgram });
}

/**
 * THE shared "target-met" roll-up for a subtree of sales users — the SINGLE source of truth for
 * the team-view league table AND the trade-comparison card (a divergent second implementation is
 * a bug). Walks the subtree's DEDUPED, filtered (`passes`) outlets and returns:
 *   • outlets / kycDone / kycPending — KPI-independent population counts.
 *   • withTarget / achieved / pct    — among KYC-APPROVED outlets that carry a target>0 for the
 *                                      scored KPI: how many hit it ÷ how many have one (pct null
 *                                      when none have a target). This is the exact team-view ratio.
 *   • achievedSum                    — straight sum of the KPI's achievement over ALL passing
 *                                      deduped outlets (the trade-comparison "monthly sale"); the
 *                                      team-view ignores it, so its output is unchanged.
 */
export function aggregateTargetMet(
  subtree: Set<string>,
  tMap: Map<string, number>,
  aMap: Map<string, number>,
  outletsByUser: Map<string, OutletScopeInfo[]>,
  passes: (o: OutletScopeInfo) => boolean,
  /**
   * APPLIES-TO: is the SCORED KPI in this outlet's scope? When it returns false the outlet still
   * counts in the KPI-independent population counts, but contributes NO target/achievement value
   * (sums, withTarget, achieved). Omitted (every unscoped KPI) → exactly the pre-scope behaviour.
   */
  valueInScope?: (o: OutletScopeInfo) => boolean,
) {
  const seen = new Set<string>();
  let outlets = 0,
    kycDone = 0,
    kycPending = 0,
    withTarget = 0,
    achieved = 0,
    achievedSum = 0,
    targetSum = 0,
    untargetedSum = 0,
    anyTargeted = false,
    hasMetData = false,
    hasTargetedSale = false,
    hasAnySale = false,
    excludedTargetSum = 0,
    excludedTargetOutlets = 0,
    excludedSalesSum = 0,
    excludedSalesOutlets = 0;
  const excludedReasons: Record<string, number> = {};
  for (const sid of subtree) {
    for (const o of outletsByUser.get(sid) ?? []) {
      if (seen.has(o.id)) continue;
      seen.add(o.id);
      if (!passes(o)) continue;
      outlets++;
      const approved = o.status === 'APPROVED';
      if (approved) kycDone++;
      if (!TERMINAL_KYC.includes(o.status)) kycPending++;
      if (valueInScope && !valueInScope(o)) continue; // KPI not applicable here → no value
      // "Team sales vs target" population (owner 2026-12-15, platform-wide, BOTH consumers — My Team and the
      // RLP vs BSC trade-comparison card): the ratio (withTarget / achieved / pct) AND the sums (achievedSum /
      // targetSum / untargetedSum) count ONLY KYC-APPROVED + ACTIVE outlets (isSalesTargetOutlet). Targets on
      // passing outlets outside that set are reported apart (excludedTargetSum / excludedTargetOutlets) so a
      // screen never says "no target" while targets exist. Population counts above are KYC-only, unchanged.
      const eligible = o.salesEligible;
      if (!eligible && o.code) {
        // Out of the population: target AND sales are stated apart (never silently dropped), with the reason.
        const t = tMap.get(o.code) ?? 0;
        const a = aMap.get(o.code);
        const hasSale = a !== undefined && Number.isFinite(a) && a !== 0;
        if (t > 0) { excludedTargetSum += t; excludedTargetOutlets++; }
        if (hasSale) { excludedSalesSum += a as number; excludedSalesOutlets++; }
        if (t > 0 || hasSale) {
          const r = o.exclusionReason ?? EXCLUSION_FALLBACK;
          excludedReasons[r] = (excludedReasons[r] ?? 0) + 1;
        }
      }
      // monthly-sale sum: the KPI's achievement over every passing outlet (trade-comparison only).
      // targetSum pairs the ₹ TARGET over the SAME outlet set (Achievement vs Target headline rows).
      // Owner 2026-11-27: the "vs target" sale counts ONLY outlets with a target (> 0); sales elsewhere are
      // kept apart in untargetedSum (folded back in below when NO outlet has a target — a plain total).
      if (o.code && eligible) {
        const t = tMap.get(o.code) ?? 0;
        targetSum += t;
        const has = aMap.has(o.code);
        if (has) hasAnySale = true;
        if (t > 0) { anyTargeted = true; achievedSum += aMap.get(o.code) ?? 0; if (has) hasTargetedSale = true; }
        else untargetedSum += aMap.get(o.code) ?? 0;
      }
      if (eligible && o.code) {
        const t = tMap.get(o.code) ?? 0;
        if (t > 0) {
          withTarget++;
          if (aMap.has(o.code)) hasMetData = true;
          if (isTargetMet(aMap.get(o.code) ?? 0, t)) achieved++;
        }
      }
    }
  }
  // Floored (owner 2026-11-27 display rule): never reads 100% while an outlet is still short.
  // No achievement data imported for ANY targeted outlet → "no data" (achieved/pct null), never "0 met" (round-6 #6).
  const noData = withTarget > 0 && !hasMetData;
  const pct = withTarget > 0 && !noData ? Math.floor((100 * achieved) / withTarget) : null;
  if (!anyTargeted) { achievedSum += untargetedSum; untargetedSum = 0; }
  // The sale figure is null when no data was imported for the outlets it covers (round-7 #2) — "No sales yet",
  // never a stated ₹0. Targeted → targeted outlets' data; no outlet targeted → any outlet's data.
  const saleHasData = anyTargeted ? hasTargetedSale : hasAnySale;
  return {
    outlets, kycDone, kycPending, withTarget,
    achieved: noData ? null : achieved,
    pct,
    achievedSum: saleHasData ? achievedSum : (null as number | null),
    targetSum, untargetedSum, anyTargeted,
    excludedTargetSum, excludedTargetOutlets, excludedSalesSum, excludedSalesOutlets, excludedReasons,
  };
}

/** The partner KYC facts every sales "target vs achievement" read selects (canonical resolver inputs). */
export const SALES_TARGET_PARTNER_SELECT = {
  partnerId: true,
  partner: {
    select: {
      clientId: true,
      isActive: true,
      deletedAt: true,
      kycSubmissions: { select: { status: true, createdAt: true, updatedAt: true, id: true } },
    },
  },
} as const;

type SalesTargetOutletFacts = {
  isActive?: boolean | null;
  deletedAt?: Date | null;
  kycIntent?: string | null;
  partner?: {
    clientId?: string | null;
    isActive?: boolean | null;
    deletedAt?: Date | null;
    kycSubmissions?: KycSubmissionCandidate[] | null;
  } | null;
} | null | undefined;

/** The effective KYC status of an outlet's partner — the CANONICAL resolver (createdAt → updatedAt → id). */
export function effectiveKycStatusOf(o: SalesTargetOutletFacts): string {
  return resolveEffectiveKycStatus(o?.partner?.kycSubmissions ?? []) ?? 'NOT_STARTED';
}

/**
 * "Team sales vs target" outlet population (owner 2026-12-15, platform-wide incl. Deoleo) — used by EVERY sales
 * target-vs-achievement surface: My Team (% + ₹), the RLP vs BSC trade-comparison card (ratio + ₹), the dashboard
 * Target Achievement card (getTargets) and the 6-month trend card (getTargetTrend aggregate view):
 *   • the owning partner is PAYABLE — the canonical `outletPayability` / `isPartnerPayable` (kyc/kyc-eligibility:
 *     effective KYC via resolveEffectiveKycStatus is APPROVED, partner active, not deleted) AND belongs to THIS client
 *     (a partner of another client is never payable — same rule as loadOutletPayability);
 *   • AND Outlet.isActive;
 *   • AND listed (LISTED_OUTLET: not soft-deleted, not admin-PARKED).
 * Admin re-KYC field flags (`Outlet.reKycFlags`) do NOT exclude — canonical payability ignores them, so the ₹ shown
 * matches what gets paid.
 */
export function isSalesTargetOutlet(o: SalesTargetOutletFacts, clientId: string): boolean {
  return salesTargetExclusion(o, clientId) === null;
}

/** Generic wording when no specific reason applies. */
export const EXCLUSION_FALLBACK = 'not KYC-approved and active';

/** True when the outlet is LISTED (not soft-deleted, not admin-PARKED) — hidden outlets are never shown or stated. */
export function isListedOutlet(o: SalesTargetOutletFacts): boolean {
  return !!o && o.deletedAt == null && o.kycIntent !== 'PARKED';
}

/**
 * WHY an outlet is out of the "team sales vs target" population, in short plain words (grouped + counted by the
 * screens): null = in the population. Reasons come from the canonical `outletPayability` (owner removed / inactive /
 * KYC not approved) + the outlet's own state. Most actionable first: owner account → KYC → outlet inactive.
 * A non-listed (deleted / parked) outlet → 'outlet hidden' (callers never show those — see isListedOutlet).
 */
export function salesTargetExclusion(o: SalesTargetOutletFacts, clientId: string): string | null {
  if (!o || !isListedOutlet(o)) return 'outlet hidden';
  const p = o.partner;
  let ownerReason: string | null = null;
  if (!p) ownerReason = 'KYC not approved';
  else if (p.clientId !== clientId) ownerReason = 'owner belongs to another client';
  else {
    const pay = outletPayability({ isActive: p.isActive, deletedAt: p.deletedAt }, p.kycSubmissions ?? []);
    if (!pay.payable) {
      const r = pay.reason ?? '';
      ownerReason = /removed/i.test(r) ? 'owner account removed' : /inactive/i.test(r) ? 'owner account inactive' : 'KYC not approved';
    }
  }
  if (ownerReason) return ownerReason;
  if (!o.isActive) return 'outlet inactive';
  return null;
}

/**
 * Sales Organization — ported from platform/src/app/api/sales/* onto /v1.
 *
 * Scope: the REAL sales-org routes only (team / member detail / member outlets /
 * my-outlets). The World-A invoice/SKU/target routes (upload, returns, invoices,
 * last-upload, leaderboard) are intentionally NOT ported — they depend on dropped
 * models (Sku, SalesInvoice, SalesUpload, InvoiceLineItem, InvoiceReturn, Target,
 * TargetAchievement). Where the source enriched outlet/member rows from the now
 * dropped Target/TargetAchievement models, those reads are removed and the derived
 * `targetPct` is surfaced as 0 — the rest of the shape is preserved exactly.
 *
 * Every query is tenant-scoped by `clientId` (from the session-bound JWT). The
 * member-detail and member-outlets routes additionally enforce the hierarchy
 * ownership / cross-tenant IDOR guard via isSelfOrDescendant().
 */
/**
 * A displayed average of target percents (owner 2026-11-27 rule, same as the FE outletOverallPct): FLOORED
 * mean, and never 100 while ANY component is still short (< 100) — [100, 99.6→99] reads 99, never 100.
 * Empty → null.
 */
export function flooredScore(pcts: number[]): number | null {
  if (!pcts.length) return null;
  const mean = Math.floor(pcts.reduce((a, b) => a + b, 0) / pcts.length);
  return pcts.every((p) => p >= 100) ? mean : Math.min(99, mean);
}

/**
 * Team-view MONEY LINE (owner-approved 2026-12-15, platform-wide): the absolute achieved / target of
 * one KPI over a subtree, read off the SAME aggregateTargetMet call (same maps, same deduped + type/
 * program-filtered outlet set, same APPLIES-TO value scope) that yields the card's % — the % AND the ₹ count
 * ONLY KYC-APPROVED + ACTIVE outlets in scope (isSalesTargetOutlet):
 *   • target     — Σ target over those outlets; null when none carries a target (> 0) — never a "₹0 target".
 *   • achieved   — Σ achievement over the TARGETED ones (the "vs target" sale); null when no sales data was
 *                  imported for them ("No sales yet", never a stated ₹0). With NO target anywhere it is the
 *                  plain total over every eligible passing outlet (a "so far" figure).
 *   • untargeted — sales (may be NEGATIVE = net returns) at eligible outlets WITHOUT a target — kept apart,
 *                  surfaced by the FE, never silently dropped. 0 when no target.
 *   • outletsWithTarget / outletsAtTarget — the counts behind the card % (outletsAtTarget null = no data).
 *   • excludedTarget / excludedOutlets — target on LISTED passing outlets that are NOT KYC-approved + active
 *                  (not counted, but stated by the FE so it never says "no target" while targets exist).
 *   • excludedSales / excludedSalesOutlets — non-zero sales at those outlets (stated too — never a silent drop).
 *   • excludedReasons — { reason: outlet count } over the excluded outlets with a target or sales.
 * OUTLET_COUNT roll-up KPIs never get a summed money pair (getTargets reads them as "X / Y outlets"): their
 * target / achieved ARE the outlet counts and excludedTarget is the excluded outlet count.
 */
export type TeamMoney = {
  achieved: number | null;
  target: number | null;
  untargeted: number;
  outletsWithTarget: number;
  outletsAtTarget: number | null;
  excludedTarget: number;
  excludedOutlets: number;
  excludedSales: number;
  excludedSalesOutlets: number;
  excludedReasons: Record<string, number>;
};
export function teamMoneyOf(agg: ReturnType<typeof aggregateTargetMet>, rollup: 'SUM' | 'OUTLET_COUNT' = 'SUM'): TeamMoney {
  const counts = {
    outletsWithTarget: agg.withTarget,
    outletsAtTarget: agg.achieved,
    excludedOutlets: agg.excludedTargetOutlets,
    excludedReasons: agg.excludedReasons,
  };
  if (rollup === 'OUTLET_COUNT') {
    return {
      achieved: agg.withTarget > 0 ? agg.achieved : null,
      target: agg.withTarget > 0 ? agg.withTarget : null,
      untargeted: 0,
      excludedTarget: agg.excludedTargetOutlets,
      // A count KPI's "sales" are outlet values, not amounts — never summed or stated as an amount.
      excludedSales: 0,
      excludedSalesOutlets: 0,
      ...counts,
    };
  }
  return {
    achieved: agg.achievedSum,
    target: agg.targetSum > 0 ? agg.targetSum : null,
    untargeted: agg.anyTargeted ? agg.untargetedSum : 0,
    excludedTarget: agg.excludedTargetSum,
    excludedSales: agg.excludedSalesSum,
    excludedSalesOutlets: agg.excludedSalesOutlets,
    ...counts,
  };
}

/** Why a team-view % is (or is not) shown (round-9 #2). */
export type ScoreStatus = 'OK' | 'NO_TARGET' | 'NO_DATA';
/** pct present → OK; outlets have a target but no data → NO_DATA ("No sales yet"); no target → NO_TARGET ("—"). */
export function scoreStatusOf(pct: number | null, withTarget: number): ScoreStatus {
  if (pct !== null) return 'OK';
  return withTarget > 0 ? 'NO_DATA' : 'NO_TARGET';
}

/**
 * Tenant flag (clients.features, default OFF → every other tenant incl. Deoleo is byte-identical): the OVERVIEW
 * member badge = ₹ sales ÷ ₹ target of the card's ₹ line instead of the average of the KPI %s (owner 2026-12-22, Bajaj).
 */
export const TEAM_BADGE_SALES_VS_TARGET_FEATURE = 'teamBadgeSalesVsTarget';
const BADGE_INR_UNITS = new Set(['inr', '₹', 'rs', 'rs.', 'rupee', 'rupees']);
/** The ₹ line exists only for an amount (SUM) money KPI in rupees — an OUTLET_COUNT / non-₹ KPI keeps the KPI average. */
export function isRupeeMoneyKpi(k: { unit?: string | null; rollup?: string | null } | null | undefined): boolean {
  return !!k && k.rollup !== 'OUTLET_COUNT' && BADGE_INR_UNITS.has((k.unit ?? '').trim().toLowerCase());
}
/**
 * The ₹-line badge (owner 2026-12-22): achieved ÷ target of the SAME TeamMoney pair the card's ₹ line renders, floored
 * like every target % (flooredTargetPct). No ₹ target → null + NO_TARGET ("—", sorts last — never Infinity/NaN);
 * a target but no sales imported → null + NO_DATA ("No sales yet", the card's ₹ line then reads "Target ₹X").
 */
export function salesBadgeOf(total: TeamMoney | null | undefined): { pct: number | null; status: ScoreStatus } {
  if (!total || total.target === null || !(total.target > 0)) return { pct: null, status: 'NO_TARGET' };
  if (total.achieved === null) return { pct: null, status: 'NO_DATA' };
  return { pct: flooredTargetPct(total.achieved, total.target), status: 'OK' };
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly visibilityGuide: VisibilityGuideService,
  ) {}

  private readonly logger = new Logger(SalesService.name);

  /**
   * GET /v1/sales/team
   * The caller's own SalesUser record plus their direct subordinates.
   * Source: platform sales/team GET.
   *
   * Each direct subordinate row is enriched with that member's WHOLE-SUBTREE
   * rollup (self + their entire downline): outlets / kycDone / kycPending /
   * targetValue / targetPct. Summing the direct members in the FE then yields the
   * viewer's full downline (the My-Team summary tiles). The rollup is done in
   * memory off a SINGLE batch of queries spanning the viewer's whole subtree —
   * NO per-member queries (no N+1). Everything is tenant-scoped by clientId.
   */
  async getTeam(user: JwtPayload) {
    const salesUser = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      include: {
        hierarchyLevel: { select: { code: true, name: true, level: true } },
        subordinates: {
          where: { isActive: true, deletedAt: null },
          // K5: deterministic direct-report order (= the visibility member filter): employeeCode ascending.
          orderBy: { employeeCode: 'asc' },
          include: TEAM_MEMBER_INCLUDE,
        },
      },
    });

    if (!salesUser) return { salesUser: null, members: [] };

    // G3: ONE deleted-aware tenant read (loadSalesHierarchy) feeds the member list, the rollups and the
    // branch-submitter sets, so every walk passes THROUGH a soft-deleted (REMOVED) manager.
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);
    // The caller's EFFECTIVE direct reports: active direct reports + the active reports of a REMOVED
    // direct report, promoted one level up. The deleted SO is never a member row, and their ISRs are not
    // orphaned out of the caller's team list. F2: inactive managers are NOT walked through.
    const directReports = await this.withPromotedReports(salesUser.subordinates, salesUser.id, edges, user.clientId, {
      include: TEAM_MEMBER_INCLUDE,
      countInactive: true,
    });

    const rollups = await this.buildTeamRollups(
      user.clientId,
      salesUser.id,
      directReports.map((s) => s.id),
      edges,
    );

    // Branch submitters: for each DIRECT report, the login-User ids of that report
    // PLUS their entire downline. The FE KYC-list member filter keys on a submission's
    // submitter userId, so filtering by a manager must return the whole branch (owner
    // 2026-07-03), not just that person's own submissions. Reuses the hierarchy walk.
    const userIdBySalesUserId = new Map(edges.map((s) => [s.id, s.userId]));
    const edgeById = new Map(edges.map((e) => [e.id, e]));
    /** The REMOVED managers (nodes) between the caller and a (promoted) member — empty for a direct report. */
    const removedManagersAbove = (memberId: string): SalesHierarchyNode[] => {
      const out: SalesHierarchyNode[] = [];
      const seen = new Set<string>([memberId]);
      let cur = edgeById.get(memberId)?.reportingToId ?? null;
      while (cur && cur !== salesUser.id && !seen.has(cur)) {
        seen.add(cur);
        const n = edgeById.get(cur);
        if (!n || n.deletedAt == null) break;
        out.push(n);
        cur = n.reportingToId;
      }
      return out;
    };

    const members = directReports.map((sub) => {
      const roll = rollups.get(sub.id) ?? { outlets: 0, kycDone: 0, kycPending: 0, targetValue: 0, targetPct: 0 };
      // O1: includeDeleted — a KYC filed by a rep in this branch who was REMOVED afterwards still belongs to
      // the branch (the KYC-list member filter must keep finding it).
      // K4: a PROMOTED member (reached through REMOVED managers) also carries those removed managers' OWN login
      // ids — the KYCs a removed SO filed himself stay findable under the member filter instead of vanishing.
      // Chosen over a separate "Removed: <name>" option: no new row type on the Team screen (these rows also
      // drive the team list + tiles), and the removed SO's branch is exactly what the promoted reps now carry.
      const removedAbove = removedManagersAbove(sub.id);
      const submitterUserIds = [
        ...[...descendantSalesUserIds(sub.id, edges, { includeDeleted: true })].map((id) => userIdBySalesUserId.get(id)),
        ...removedAbove.map((n) => n.userId),
      ].filter((v, i, arr): v is string => !!v && arr.indexOf(v) === i);
      // K1 follow-up (2026-11-19): the FILING-TIME keys of this member's branch — the member's own SalesUser.id
      // + the removed managers above a promoted member (K4: a removed SO's own KYCs ride with them). A KYC row
      // carrying `filingBranchKeys` (a REMOVED rep's KYC with a snapshot chain, GET /kyc) belongs to this member
      // when the two intersect; such rows are matched ONLY this way, never by `submitterUserIds`.
      const branchKeys = [sub.id, ...removedAbove.map((n) => n.id)];
      return {
        id: sub.id,
        employeeCode: sub.employeeCode,
        name: sub.user.name,
        mobile: displayablePhone(sub.user.phone),
        role: sub.hierarchyLevel.code,
        roleLabel: sub.hierarchyLevel.name,
        territory: sub.region ?? sub.zone ?? '',
        teamSize: sub._count.subordinates,
        // Login-User ids of this report + their whole downline (KYC-list branch filter).
        submitterUserIds,
        // Filing-time branch keys (KYC-list filter for removed reps' snapshot-chain KYCs).
        branchKeys,
        joinedAt: sub.joinedAt.toISOString(),
        // Whole-subtree rollup (self + downline) — drives the FE My-Team tiles.
        outlets: roll.outlets,
        kycDone: roll.kycDone,
        kycPending: roll.kycPending,
        targetValue: roll.targetValue,
        targetPct: roll.targetPct,
      };
    });

    return {
      salesUser: {
        id: salesUser.id,
        employeeCode: salesUser.employeeCode,
        role: salesUser.hierarchyLevel.code,
        roleLabel: salesUser.hierarchyLevel.name,
        level: salesUser.hierarchyLevel.level,
        region: salesUser.region,
        zone: salesUser.zone,
      },
      members,
    };
  }

  /**
   * G3 — a manager's member rows = their ACTIVE non-deleted direct reports (already loaded via a
   * `subordinates` include, filter unchanged) PLUS the ACTIVE reports PROMOTED past a REMOVED
   * (soft-deleted) direct report (`promotedActiveReportIds`), fetched with the SAME include,
   * tenant-scoped, only when there is something to promote. F2: an INACTIVE manager is never walked
   * through (their team stays under them exactly as before — Deoleo-identical).
   *
   * Each row's `_count.subordinates` is widened by that member's own promotions on the SAME basis as the
   * include counts (`countInactive` true → non-deleted incl. inactive, getTeam; false → active only,
   * team-view), so teamSize equals the old value whenever nobody is deleted, and a member whose only report
   * is a deleted SO with live ISRs still drills into a team view instead of an empty outlet list.
   * Order (F8, shared with the outlet + visibility member filters): direct reports first as loaded, then
   * promoted ones in walk order.
   */
  private async withPromotedReports(
    direct: TeamMemberRow[],
    managerId: string,
    edges: SalesUserEdge[],
    clientId: string,
    opts: { include: typeof TEAM_MEMBER_INCLUDE | typeof TEAM_VIEW_MEMBER_INCLUDE; countInactive: boolean },
  ): Promise<TeamMemberRow[]> {
    const promotedIds = promotedActiveReportIds(managerId, edges);
    const promoted = promotedIds.length
      ? ((await this.prisma.salesUser.findMany({
          where: { id: { in: promotedIds }, clientId, deletedAt: null, isActive: true },
          include: opts.include,
        })) as TeamMemberRow[])
      : [];
    const promotedSorted = orderByIds(Array.isArray(promoted) ? promoted : [], promotedIds);
    const extra = (id: string) =>
      (opts.countInactive ? promotedReportIds(id, edges) : promotedActiveReportIds(id, edges)).length;
    return [...direct, ...promotedSorted].map((m) => ({
      ...m,
      _count: { subordinates: (m._count?.subordinates ?? 0) + extra(m.id) },
    }));
  }

  /**
   * Per-direct-member WHOLE-SUBTREE rollup for the My-Team summary tiles.
   *
   * Returns a map directMemberId → { outlets, kycDone, kycPending, targetValue,
   * targetPct } where each metric is rolled up over THAT member's own subtree
   * (the member + their entire downline). The FE sums these direct-member rows to
   * get the viewer's full downline totals.
   *
   * Efficiency: loads the tenant's reporting edges, the viewer-subtree's active
   * outlet assignments (+ each outlet's latest KYC status), the primary KpiDef and
   * the current-month primary target/achievement maps ONCE, then rolls up every
   * direct member's subtree IN MEMORY. No per-member queries (no N+1).
   *
   * Definitions mirror the rest of the file so the tiles reconcile:
   *  • outlets   — active assignment (unassignedAt null) to any assigned outlet,
   *                counted distinct per subtree — EXACT same outlet-scoping as
   *                buildOutlets / /sales/outlets (incl. PENDING / un-KYC'd outlets).
   *  • kycDone   — of those outlets, latest KYC status === 'APPROVED'.
   *  • kycPending— of those outlets, latest status NOT in the terminal set
   *                ['APPROVED','REJECTED','NOT_INTERESTED'] (incl. NOT_STARTED /
   *                partner-less). EXACT same definitions as getMember.
   *  • targetValue/targetPct — the subtree's PRIMARY-KPI current-month target sum
   *                and round(100 * achieved / target) (0 when target is 0), using
   *                the SAME period/primary-KPI selection as getLeaderboard. Restricted
   *                to APPROVED + ACTIVE outlets (outlet.isActive:true) — non-approved
   *                outlets now carry target/achievement rows but must not inflate the
   *                headline %. NOTE: only the target-% aggregation is active-only; the
   *                outlets/kycDone/kycPending counts above stay all-inclusive.
   *
   * Tenant-scoped throughout (edges + assignments + targets all filter clientId).
   */
  private async buildTeamRollups(
    clientId: string,
    viewerSalesUserId: string,
    directMemberIds: string[],
    // G3: the deleted-aware tenant edge list (loadSalesHierarchy) the caller already loaded.
    edges: SalesUserEdge[],
  ): Promise<Map<string, { outlets: number; kycDone: number; kycPending: number; targetValue: number; targetPct: number }>> {
    const empty = new Map<string, { outlets: number; kycDone: number; kycPending: number; targetValue: number; targetPct: number }>();
    if (directMemberIds.length === 0) return empty;

    // ── 1. Tenant edge list → each direct member's subtree ids (in memory). ────

    // The viewer subtree bounds the single assignment query; each direct member's
    // own subtree is a slice of it. (descendantSalesUserIds is cycle-safe.)
    const viewerSubtree = descendantSalesUserIds(viewerSalesUserId, edges);
    const memberSubtrees = new Map<string, Set<string>>(
      directMemberIds.map((mid) => [mid, descendantSalesUserIds(mid, edges)]),
    );

    // ── 2. Active assignments → active outlets, with latest KYC status, ONCE. ──
    // Mirrors buildOutlets' outlet-scoping (active assignment to a live outlet),
    // PLUS the latest KYC submission so we can classify done/pending in memory.
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: {
        // EXACT same outlet-scoping as buildOutlets / getMember: an active
        // assignment (unassignedAt null) to any assigned outlet. Do NOT add an
        // `outlet: { isActive: true }` filter — outlets are created isActive:false
        // (PENDING) and only flip to true on KYC approval, so filtering on it would
        // (a) under-count "Outlets" vs the /sales/outlets list and (b) drop every
        // pending/un-KYC'd outlet BEFORE classification → "KYC Pending" always 0.
        salesUserId: { in: [...viewerSubtree] },
        unassignedAt: null,
        outletId: { not: null },
        // Exclude admin-PARKED outlets so manager "KYC Pending" / "Outlets" counts never
        // include a parked outlet (same null-safe OR-wrap as buildOutlets/getMember).
        outlet: LISTED_OUTLET,
      },
      select: {
        salesUserId: true,
        outlet: {
          select: {
            id: true,
            outletCode: true,
            // isActive drives ONLY the target-% aggregation (approved+active outlets).
            // The outlet COUNTS + KYC done/pending classification below deliberately
            // include ALL assigned outlets (see the where-clause comment) — do NOT let
            // isActive leak into those.
            isActive: true,
            // APPLIES-TO facets — read only to skip outlets where the primary KPI is out of scope.
            programName: true,
            programCategory: true,
            outletType: { select: { code: true } },
            // Canonical KYC + owner facts — the target-% set is isSalesTargetOutlet (owner 2026-12-15).
            partner: SALES_TARGET_PARTNER_SELECT.partner,
          },
        },
      },
    });

    // ── 3. Primary KPI + current-month target/achieved maps, ONCE. ────────────
    // Same DETERMINISTIC primary pick (isPrimary, else first by code) and current
    // month as getLeaderboard, so team targets reconcile with the leaderboard.
    // Achievement-only KPIs are never a sales surface's primary (salesVisibleKpis — owner 2026-11-27).
    const kpiDefs = salesVisibleKpis(await this.prisma.kpiDef.findMany({
      where: { clientId },
      select: { code: true, isPrimary: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      orderBy: { code: 'asc' },
    }));
    const primaryDef = kpiDefs.find((k) => k.isPrimary) ?? kpiDefs[0];
    const primaryCode = primaryDef?.code ?? null;
    // APPLIES-TO (D7, mirrors getLeaderboard): outlets where the tenant primary is OUT of scope are
    // skipped from the target-% sums. Unscoped primary → undefined → nothing skipped (byte-identical).
    const primaryInScope = kpiOutletPredicate(primaryDef);

    // salesUserId → list of its assigned active outlets (id, code, isActive, latest
    // status). A partner-less outlet has no KYC submission → NOT_STARTED (pending
    // action). `isActive` is carried so the target-% aggregation can restrict to
    // approved+active outlets WITHOUT disturbing the all-inclusive counts.
    type OutletInfo = { id: string; outletCode: string | null; isActive: boolean; status: string; primaryInScope: boolean };
    const outletsByUser = new Map<string, OutletInfo[]>();
    for (const a of assignments) {
      if (!a.outlet) continue;
      const status = effectiveKycStatusOf(a.outlet);
      const arr = outletsByUser.get(a.salesUserId) ?? [];
      arr.push({
        id: a.outlet.id,
        outletCode: a.outlet.outletCode,
        // The target-% set = the "team sales vs target" population (owner 2026-12-15; was isActive only).
        isActive: isSalesTargetOutlet(a.outlet, clientId),
        status,
        primaryInScope: primaryInScope
          ? primaryInScope({
              outletType: a.outlet.outletType?.code,
              program: a.outlet.programName,
              subProgram: a.outlet.programCategory,
            })
          : true,
      });
      outletsByUser.set(a.salesUserId, arr);
    }
    const month = this.reportMonth();
    const [targetMap, achMap] = await this.primaryMapsForMonth(clientId, month, primaryCode);

    // ── 4. Roll up each direct member's subtree IN MEMORY (no per-member query). ─
    const TERMINAL = ['APPROVED', 'REJECTED', 'NOT_INTERESTED'];
    const result = new Map<string, { outlets: number; kycDone: number; kycPending: number; targetValue: number; targetPct: number }>();
    for (const [memberId, subtree] of memberSubtrees) {
      // Distinct outlets across the member's subtree. COUNTS + KYC classification
      // include ALL assigned outlets (incl. PENDING / un-KYC'd) — same scoping as
      // /sales/outlets. Only the target-% code set (`activeCodes`) restricts to
      // approved+active outlets so the % excludes non-approved outlets, which now
      // carry target/achievement rows (sibling upload-relaxation).
      const outletIds = new Set<string>();
      const activeCodes = new Set<string>();
      let kycDone = 0;
      let kycPending = 0;
      for (const sid of subtree) {
        for (const o of outletsByUser.get(sid) ?? []) {
          if (outletIds.has(o.id)) continue; // dedupe across multiple assignees
          outletIds.add(o.id);
          if (o.isActive && o.outletCode && o.primaryInScope) activeCodes.add(o.outletCode); // KPI set only
          if (o.status === 'APPROVED') kycDone++;
          if (!TERMINAL.includes(o.status)) kycPending++;
        }
      }

      // Primary-KPI target/achieved summed over the subtree's APPROVED+ACTIVE outlet
      // codes (the counts above stay all-inclusive).
      let targetValue = 0;
      let achieved = 0;
      // Achievement counts TARGETED outlets only (target > 0) — untargeted sales never fill another outlet's
      // target; % floored, never below 0 (owner 2026-11-27 rule, re-audit 2026-11-28 consumer sweep).
      for (const code of activeCodes) {
        const t = targetMap.get(code) ?? 0;
        targetValue += t;
        if (t > 0) achieved += achMap.get(code) ?? 0;
      }
      const targetPct = targetValue > 0 ? flooredTargetPct(achieved, targetValue) : 0; // float-noise tolerant (5.19 vs 5.19 → 100)

      result.set(memberId, { outlets: outletIds.size, kycDone, kycPending, targetValue, targetPct });
    }
    return result;
  }

  /** `clients.features.teamBadgeSalesVsTarget === true` (Bajaj); any read failure → OFF (today's behaviour). */
  private async teamBadgeSalesVsTargetOn(clientId: string): Promise<boolean> {
    try {
      const cfg = await this.tenant.resolveClient(clientId);
      return (cfg?.features as unknown as Record<string, unknown> | undefined)?.[TEAM_BADGE_SALES_VS_TARGET_FEATURE] === true;
    } catch {
      return false;
    }
  }

  /**
   * GET /v1/sales/team-view — the redesigned Team screen (filters + KPI league table).
   *
   * Root = the caller, or `memberId` (auth-scoped to the caller's subtree via assertCanViewMember)
   * for recursive drill-down. Filters: `outletType` + `program` narrow the outlet population;
   * `kpi` (default = primary) selects the achievement metric.
   *
   * Returns the team SUMMARY (filtered, over the root's whole subtree) + each DIRECT report scored
   * by `outletsAchieved / outletsWithTarget` — KYC-approved outlets in that report's WHOLE downline
   * (type/program-filtered) that have a target for the KPI and hit it ÷ those that have a target
   * (an outlet with NO target for the KPI is excluded from BOTH). Members sorted ASCENDING by that
   * % (worst first); members with no targeted outlets (null %) sort last. Plus the filter options.
   *
   * One assignment batch over the root subtree + one target/achievement map pair; everything else
   * rolls up in memory (no per-member query, mirrors buildTeamRollups).
   */
  async getTeamView(
    user: JwtPayload,
    opts: { memberId?: string; outletType?: string; program?: string; kpi?: string } = {},
  ) {
    // F5: the guard's tenant hierarchy read is REUSED by buildOutletScope below (one load per request).
    const guardEdges = opts.memberId ? await this.assertCanViewMember(user, opts.memberId) : undefined;

    const root = await this.prisma.salesUser.findFirst({
      where: opts.memberId
        ? { id: opts.memberId, deletedAt: null, user: { clientId: user.clientId } }
        : { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      include: {
        user: { select: { name: true, phone: true } },
        hierarchyLevel: { select: { code: true, name: true, level: true } },
        subordinates: {
          where: { isActive: true, deletedAt: null },
          // ACTIVE direct-report count only (TEAM_VIEW_MEMBER_INCLUDE) — this drives the FE drill-down
          // route (teamSize>0 → team view, else → outlets). An unfiltered count would still show
          // teamSize=1 for a manager whose only subordinate is soft-deleted and route to an empty
          // team view. G3: withPromotedReports adds the active reports BELOW a REMOVED slot.
          orderBy: { employeeCode: 'asc' }, // K5: deterministic order (team-view re-sorts by score anyway)
          include: TEAM_VIEW_MEMBER_INCLUDE,
        },
      },
    });

    // KPI catalogue → the KPI filter options + the metric. Enabled only, configured order.
    // Achievement-only KPIs never reach a sales surface (no tile / dropdown / overview score).
    const allKpiDefs = salesVisibleKpis(await this.prisma.kpiDef.findMany({
      where: { clientId: user.clientId, enabled: true },
      select: { code: true, label: true, unit: true, rollup: true, isPrimary: true, order: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      orderBy: [{ order: 'asc' }, { code: 'asc' }],
    }));
    const typeF = opts.outletType && opts.outletType !== 'ALL' ? opts.outletType : null;
    const progF = opts.program && opts.program !== 'ALL' ? opts.program : null;
    // APPLIES-TO D7: the KPI list honours the outletType AND program filters (fixes the KPI list
    // previously ignoring the type filter). DB order is preserved (filter only) and a KPI whose
    // scope is empty always passes, so a tenant with only unscoped KPIs (Deoleo) gets the exact
    // same list for every filter combination.
    const kpiDefs = allKpiDefs.filter((k) =>
      appliesToFilter(kpiAppliesTo(k), { outletType: typeF, program: progF }),
    );
    const primaryCode = (kpiDefs.find((k) => k.isPrimary) ?? kpiDefs[0])?.code ?? null;
    // NOTE: the per-KPI roll-ups below skip a stored value whose (outlet, KPI) pair is OUT of the
    // KPI's scope (owner decision 2026-11-12: every screen gives the same totals); raw exports still
    // dump stored values. Unscoped KPIs → no predicate → read exactly as before.
    const kpiCode = opts.kpi && kpiDefs.some((k) => k.code === opts.kpi) ? opts.kpi : primaryCode;

    // VISIBILITY pseudo-KPI gate — resolved ONCE, up front. When the tenant has visibility OFF,
    // NOTHING below adds a VISIBILITY code/label/column/score anywhere, so a visibility-disabled
    // tenant (e.g. Deoleo) is byte-identical to the pre-visibility behaviour. Uncached (kill-switch).
    const visibilityEnabled = await this.tenant.resolveVisibilityEnabled(user.clientId);

    // OVERVIEW is the new DEFAULT: single-KPI mode runs ONLY when the caller passes a real,
    // enabled KPI code — OR the VISIBILITY pseudo-KPI on a visibility-enabled tenant. Anything
    // else — empty, absent, 'OVERVIEW', an unknown code, or 'VISIBILITY' on a disabled tenant —
    // is overview. This keeps a real-kpi-code request byte-identical to the pre-overview behaviour
    // and makes `kpi=VISIBILITY` on a disabled tenant fall through to OVERVIEW (safe default).
    const requestedVisibilitySingle = opts.kpi === 'VISIBILITY' && visibilityEnabled;
    const requestedSingle =
      requestedVisibilitySingle ||
      (!!opts.kpi && opts.kpi !== 'OVERVIEW' && kpiDefs.some((k) => k.code === opts.kpi));
    const overview = !requestedSingle;
    const codes = kpiDefs.map((k) => k.code); // all enabled real KPI codes, in KpiDef.order
    // `unit` (additive, 2026-12-15) lets the FE format each KPI's absolute achieved / target / to-go.
    // `rollup` (additive): an OUTLET_COUNT KPI's money values are outlet counts, never summed amounts.
    const rollupOf = (k: { rollup?: string | null }): 'SUM' | 'OUTLET_COUNT' => (k.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM');
    const rollupByCode = new Map(kpiDefs.map((k) => [k.code, rollupOf(k)] as const));
    const kpiList: { code: string; label: string; unit: string; rollup: 'SUM' | 'OUTLET_COUNT' }[] =
      kpiDefs.map((k) => ({ code: k.code, label: k.label, unit: k.unit ?? '', rollup: rollupOf(k) }));
    // The KPI the MONEY LINE + team-total strip describe (additive, 2026-12-15): OVERVIEW → the PRIMARY
    // ("Total") KPI of the filtered set; SINGLE → the selected KPI; the VISIBILITY pseudo-KPI has no amounts.
    const moneyDef = kpiDefs.find((k) => k.code === (requestedSingle ? (requestedVisibilitySingle ? null : kpiCode) : primaryCode));
    const moneyKpi = moneyDef ? { code: moneyDef.code, label: moneyDef.label, unit: moneyDef.unit ?? '', rollup: rollupOf(moneyDef) } : null;
    const moneyOf = (agg: ReturnType<typeof aggregateTargetMet>, code: string | null | undefined) =>
      teamMoneyOf(agg, code ? rollupByCode.get(code) ?? 'SUM' : 'SUM');

    const filterOptions = {
      outletTypes: [] as { code: string; name: string }[],
      programs: [] as string[],
      kpis: kpiDefs.map((k) => ({ code: k.code, label: k.label })),
    };

    // Visibility is a pseudo-KPI appended AFTER the real KpiDefs in both the KPI list and the
    // filter options (enabled tenants only). The OVERVIEW `score` then averages it in naturally.
    if (visibilityEnabled) {
      kpiList.push({ code: 'VISIBILITY', label: 'Visibility', unit: '', rollup: 'OUTLET_COUNT' });
      filterOptions.kpis.push({ code: 'VISIBILITY', label: 'Visibility' });
    }
    const emptySummary = { outlets: 0, kycDone: 0, kycPending: 0, avgTargetPct: null as number | null };
    if (!root) {
      if (overview) {
        return {
          mode: 'OVERVIEW',
          kpis: kpiList,
          summary: { outlets: 0, kycDone: 0, kycPending: 0, avgScore: null as number | null },
          members: [],
          filterOptions,
        };
      }
      return { mode: 'SINGLE', member: null, summary: emptySummary, members: [], filterOptions, kpiCode };
    }

    const month = this.reportMonth();
    // Single mode: the selected/primary-KPI maps (byte-identical). Overview: per-KPI maps for
    // every enabled code, each scored with the SAME outlets-achieved formula as single mode.
    const [targetMap, achMap] = overview || requestedVisibilitySingle
      ? [new Map<string, number>(), new Map<string, number>()]
      : await this.primaryMapsForMonth(user.clientId, month, kpiCode);
    const kpiMaps = overview ? await this.allKpiMapsForMonth(user.clientId, month, codes) : null;

    // Shared scope: tenant edges + the root's subtree outlets (deduped, typed, KYC-tagged).
    // The SAME builder feeds getTradeComparison, so the two screens never drift on scoping.
    const { edges, rootSubtree, outletsByUser, typeSet, programSet } =
      await this.buildOutletScope(user.clientId, root.id, guardEdges);
    // G3: effective direct reports — a REMOVED direct report is replaced by its active reports (F2: an
    // inactive one is not walked through). teamSize keeps the ACTIVE-only basis (drill-down route).
    const directReports = await this.withPromotedReports(root.subordinates, root.id, edges, user.clientId, {
      include: TEAM_VIEW_MEMBER_INCLUDE,
      countInactive: false,
    });
    const memberSubtrees = new Map<string, Set<string>>(
      directReports.map((m) => [m.id, descendantSalesUserIds(m.id, edges)]),
    );
    filterOptions.outletTypes = [...typeSet.entries()]
      .map(([code, name]) => ({ code, name }))
      .sort((x, y) => x.name.localeCompare(y.name));
    filterOptions.programs = [...programSet].sort();

    const passes = (o: OutletScopeInfo) =>
      (!typeF || o.typeCode === typeF) && (!progF || o.program === progF);

    // Roll up one subtree's (deduped, filtered) outlets into counts + the outlets-achieved metric,
    // scored against the supplied target/achievement maps (the single KPI, or one KPI in overview).
    // Thin wrapper over the module-level aggregate so the ratio can NEVER diverge from trade-comparison.
    // `code` (the scored KPI) excludes out-of-scope (outlet, KPI) values from the roll-up — the SAME
    // rule every other reader applies; an unscoped KPI has no predicate → unchanged.
    const valuePredByCode = new Map(kpiDefs.map((k) => [k.code, scopeInfoPredicate(k)] as const));
    const aggregate = (
      subtree: Set<string>,
      tMap: Map<string, number>,
      aMap: Map<string, number>,
      code?: string | null,
    ) => aggregateTargetMet(
      subtree, tMap, aMap, outletsByUser, passes, code ? valuePredByCode.get(code) : undefined,
    ); // % AND ₹ over KYC-approved + ACTIVE outlets only (owner 2026-12-15) — inside the shared aggregate

    // ── VISIBILITY pseudo-KPI data (enabled tenants only; READ-ONLY from visibility) ──────────
    // Denominator (per subtree): outlets in visibility scope by THE single rule (visibilityUniverseWhere — the
    // report, dashboards and rep capture list count the same outlets) — AFTER the same type/program filters the
    // other KPIs apply (`passes`). Numerator: of those, outlets with an APPROVED VisibilityCapture in the CURRENT
    // window. One in-scope query + one capture findMany over the root subtree's outlet ids — no N+1.
    // Campaign-scope tenants (two capture streams): the denominator is still DISTINCT outlets (in the standing stream
    // and/or a live campaign this month — the report's `outletsInScope`), and an outlet counts as achieved only when
    // EVERY visit due this window (standing and/or each campaign) has its own APPROVED capture — never filled by a
    // capture of another stream. `outletsAchieved` / `outletsWithTarget` therefore stay outlet counts.
    let visScope: string[] = [];
    const approvedVisOutletIds = new Set<string>();
    const visInScopeIds = new Set<string>();
    // Campaign-scope tenants only (filled by loadVisibilityStreams; empty for Bajaj): per outlet, the streams due this
    // window (null = standing, else the campaign id) and the (outlet, stream) pairs with an APPROVED capture.
    const visStreams: VisibilityStreamStatus = { streamed: false, dueByOutlet: new Map(), approved: new Set() };
    if (visibilityEnabled) {
      const cfg = (await this.tenantSettings.getEffectiveSettings(user.clientId)).visibilityConfig;
      visScope = cfg.outletScope ?? [];
      // REUSE the capture/notify services' exact window-key math (frequency-driven IST windows).
      const windowKey = currentWindowKey(new Date(), cfg.frequencyPerMonth);
      const allOutletIds = new Set<string>();
      for (const arr of outletsByUser.values()) for (const o of arr) allOutletIds.add(o.id);
      if (hasCampaignScopeConfig(cfg)) {
        // Two capture STREAMS (owner 2027-01-01) — campaign-scope tenants only (switch on or recorded periods).
        visStreams.streamed = true;
        if (allOutletIds.size > 0) await this.loadVisibilityStreams(user.clientId, cfg, windowKey, [...allOutletIds], visStreams);
        for (const id of visStreams.dueByOutlet.keys()) visInScopeIds.add(id);
      } else if (visScope.length > 0 && allOutletIds.size > 0) {
        // THE single in-scope rule (visibilityUniverseWhere — the report / dashboards / rep capture list use the
        // same one): active, KYC-approved, not deactivated / deleted, not Not-interested / Parked, type + programs.
        const ids = [...allOutletIds];
        for (let i = 0; i < ids.length; i += 5000) {
          const rows = await this.prisma.outlet.findMany({
            where: { AND: [{ id: { in: ids.slice(i, i + 5000) } }, visibilityUniverseWhere(user.clientId, cfg)] },
            select: { id: true },
          });
          for (const r of rows) visInScopeIds.add(r.id);
        }
        const caps = await this.prisma.visibilityCapture.findMany({
          where: {
            clientId: user.clientId,
            windowKey,
            status: 'APPROVED',
            outletId: { in: [...allOutletIds] },
          },
          select: { outletId: true },
        });
        for (const c of caps) approvedVisOutletIds.add(c.outletId);
      }
    }

    // Roll one subtree's (deduped, type/program-filtered) outlets into the VISIBILITY num/den/pct.
    const visAggregate = (subtree: Set<string>) => {
      const seen = new Set<string>();
      let den = 0;
      let num = 0;
      for (const sid of subtree) {
        for (const o of outletsByUser.get(sid) ?? []) {
          if (seen.has(o.id)) continue;
          seen.add(o.id);
          if (!passes(o)) continue; // same outletType/program filter as the other KPIs
          if (!visInScopeIds.has(o.id)) continue; // THE in-scope rule (visibilityUniverseWhere, resolved above)
          den++;
          if (visStreams.streamed) {
            // Two streams: the outlet is done only when EVERY visit due this window (standing and/or each live
            // campaign) has its OWN approved capture — a campaign capture never fills the standing visit.
            const due = visStreams.dueByOutlet.get(o.id) ?? [];
            if (due.length > 0 && due.every((s) => visStreams.approved.has(`${o.id}|${s ?? ''}`))) num++;
          } else if (approvedVisOutletIds.has(o.id)) num++; // current-window APPROVED capture
        }
      }
      const pct = den > 0 ? Math.floor((100 * num) / den) : null; // floored like every target % (owner 2026-11-27)
      return { num, den, pct };
    };

    // ── OVERVIEW mode ────────────────────────────────────────────────────────────────────
    // Every enabled KPI is scored as outlets-achieved % (its configured rollup is IGNORED here);
    // a member's `score` is the simple unweighted average of that member's NON-NULL KPI percents.
    if (overview) {
      const EMPTY = new Map<string, number>(); // counts are KPI-independent; aggregate only reads maps
      const rootAgg = aggregate(rootSubtree, EMPTY, EMPTY);
      // ₹-line badge (tenant flag, owner 2026-12-22): only when the cards carry a ₹ line (amount KPI in rupees).
      // Flag OFF / no ₹ line → no new keys, today's KPI-average badge + order (Deoleo byte-identical).
      const badgeFlag = await this.teamBadgeSalesVsTargetOn(user.clientId);
      const salesBadge = badgeFlag && isRupeeMoneyKpi(moneyKpi);
      // Flag ON but this filter's money KPI differs (never a silent pass-through — the FE states it):
      //   KPI_AVERAGE     → no ₹ line under this filter, the badge stays the KPI average;
      //   OTHER_RUPEE_KPI → the ₹ line (and badge) is a different ₹ KPI than the tenant's unfiltered primary.
      const tenantPrimaryCode = (allKpiDefs.find((k) => k.isPrimary) ?? allKpiDefs[0])?.code ?? null;
      const badgeFallback: 'KPI_AVERAGE' | 'OTHER_RUPEE_KPI' | null = !badgeFlag ? null
        : !salesBadge ? 'KPI_AVERAGE'
          : moneyKpi && moneyKpi.code !== tenantPrimaryCode ? 'OTHER_RUPEE_KPI' : null;

      const ovMembers = directReports.map((m) => {
        const subtree = memberSubtrees.get(m.id) ?? new Set<string>();
        const kpiPercents: Record<string, number | null> = {};
        // round-9 #2: why a % is null — NO_TARGET ("—") vs NO_DATA ("No sales yet").
        const kpiStatuses: Record<string, ScoreStatus> = {};
        // The money-line pair for the primary KPI — off the SAME aggregate call as its % (2026-12-15, additive).
        let total: TeamMoney | null = null;
        let counts: ReturnType<typeof aggregate> | null = null;
        for (const code of codes) {
          const [tMap, aMap] = kpiMaps!.get(code) ?? [EMPTY, EMPTY];
          const agg = aggregate(subtree, tMap, aMap, code);
          kpiPercents[code] = agg.pct;
          kpiStatuses[code] = scoreStatusOf(agg.pct, agg.withTarget);
          if (moneyKpi && code === moneyKpi.code) total = moneyOf(agg, code);
          if (!counts) counts = agg; // outlets/kyc counts are identical across KPIs
        }
        if (!counts) counts = aggregate(subtree, EMPTY, EMPTY); // zero-KPI tenant
        // VISIBILITY pseudo-KPI column (enabled tenants only) — appended AFTER the real KPIs so it
        // folds into the simple-average score below like any other non-null percent.
        if (visibilityEnabled) {
          kpiPercents['VISIBILITY'] = visAggregate(subtree).pct;
          kpiStatuses['VISIBILITY'] = kpiPercents['VISIBILITY'] === null ? 'NO_TARGET' : 'OK';
        }
        const scoreCodes = visibilityEnabled ? [...codes, 'VISIBILITY'] : codes;
        const nonNull = scoreCodes
          .map((c) => kpiPercents[c])
          .filter((v): v is number => v !== null);
        const score = flooredScore(nonNull);
        const scoreStatus: ScoreStatus = score !== null ? 'OK'
          : Object.values(kpiStatuses).includes('NO_DATA') ? 'NO_DATA' : 'NO_TARGET';
        // The ₹-line badge reads the SAME `total` pair the card's ₹ line renders (one source of truth).
        const badge = salesBadge ? salesBadgeOf(total) : null;
        return {
          id: m.id,
          name: m.user.name,
          roleLabel: m.hierarchyLevel.name,
          employeeCode: m.employeeCode,
          mobile: displayablePhone(m.user.phone),
          outlets: counts.outlets,
          teamSize: m._count.subordinates,
          kycPending: counts.kycPending,
          kycDone: counts.kycDone,
          kpiPercents,
          kpiStatuses,
          score,
          scoreStatus,
          // The money line: the primary ("Total") KPI's absolute pair (null = no primary KPI).
          total,
          // ₹-line badge (flag ON + ₹ line only): ₹ sales ÷ ₹ target of `total`, floored; null → status says why.
          ...(badge ? { salesPct: badge.pct, salesPctStatus: badge.status } : {}),
        };
      });

      if (salesBadge) {
        // Ascending by the ₹-line badge (worst first); then "No sales yet" (target, no sales); then no ₹ target
        // LAST; tie-break name (deterministic, so the FE's stable re-sorts keep it).
        const rank = (s: ScoreStatus | undefined) => (s === 'OK' ? 0 : s === 'NO_DATA' ? 1 : 2);
        ovMembers.sort((a, b) => {
          const ra = rank(a.salesPctStatus);
          const rb = rank(b.salesPctStatus);
          if (ra !== rb) return ra - rb;
          if (ra === 0 && a.salesPct !== b.salesPct) return (a.salesPct as number) - (b.salesPct as number);
          return a.name.localeCompare(b.name);
        });
      } else {
        // Ascending by score (worst first); no-targeted-outlet-for-any-KPI (null) sorts last; tie-break name.
        ovMembers.sort((a, b) => {
          if (a.score === null && b.score === null) return a.name.localeCompare(b.name);
          if (a.score === null) return 1;
          if (b.score === null) return -1;
          if (a.score !== b.score) return a.score - b.score;
          return a.name.localeCompare(b.name);
        });
      }

      const memberScores = ovMembers
        .map((m) => m.score)
        .filter((v): v is number => v !== null);
      const avgScore = flooredScore(memberScores);
      const avgScoreStatus: ScoreStatus = avgScore !== null ? 'OK'
        : ovMembers.some((m) => m.scoreStatus === 'NO_DATA') ? 'NO_DATA' : 'NO_TARGET';

      // TEAM totals (2026-12-15): aggregated ONCE over the root's whole deduped subtree (the same population as
      // summary.outlets) — NOT a sum of the member rows, so an outlet shared by two branches, or held by the
      // root itself, counts exactly once and nested managers never double count.
      const summaryKpiValues: Record<string, TeamMoney> = {};
      for (const code of codes) {
        const [tMap, aMap] = kpiMaps!.get(code) ?? [EMPTY, EMPTY];
        summaryKpiValues[code] = moneyOf(aggregate(rootSubtree, tMap, aMap, code), code);
      }

      return {
        mode: 'OVERVIEW',
        // `member` is present only on the drill-down (memberId) call, per the FE contract.
        ...(opts.memberId
          ? { member: { id: root.id, name: root.user.name, roleLabel: root.hierarchyLevel.name } }
          : {}),
        kpis: kpiList,
        summary: {
          outlets: rootAgg.outlets,
          kycDone: rootAgg.kycDone,
          kycPending: rootAgg.kycPending,
          avgScore,
          avgScoreStatus,
          kpiValues: summaryKpiValues,
          total: moneyKpi ? summaryKpiValues[moneyKpi.code] ?? null : null,
          // Team ₹-line % (flag ON + ₹ line only): ₹ sales ÷ ₹ target of `summary.total` — the team strip's pair over
          // the root's UNIQUE counted outlets (same filters) — so the tile matches the strip, never a sum of the rows.
          ...(salesBadge ? (() => {
            const t = salesBadgeOf(moneyKpi ? summaryKpiValues[moneyKpi.code] : null);
            return { salesPct: t.pct, salesPctStatus: t.status };
          })() : {}),
        },
        members: ovMembers,
        filterOptions,
        moneyKpi,
        // Present only when the member badges are the ₹-line % (tenant flag ON + ₹ line) — the FE keys the badge,
        // the sort labels and the "Highest" order on it; absent → today's KPI-average behaviour.
        ...(salesBadge ? { badgeBasis: 'SALES_VS_TARGET' as const } : {}),
        ...(badgeFallback ? { badgeFallback } : {}),
      };
    }

    // ── SINGLE VISIBILITY pseudo-KPI mode (enabled tenants only) ─────────────────────────────
    // Same SINGLE shape, but scored by the visibility pct: achievedPct = pct, outletsAchieved =
    // num (current-window approved), outletsWithTarget = den (in-scope approved+active). Counts
    // (outlets/kyc) are KPI-independent (empty maps). Members sorted ascending, null last.
    if (requestedVisibilitySingle) {
      const EMPTY = new Map<string, number>();
      const rootCounts = aggregate(rootSubtree, EMPTY, EMPTY);
      const rootVis = visAggregate(rootSubtree);
      const visSummary = {
        outlets: rootCounts.outlets,
        kycDone: rootCounts.kycDone,
        kycPending: rootCounts.kycPending,
        avgTargetPct: rootVis.pct,
      };

      const visMembers = directReports.map((m) => {
        const subtree = memberSubtrees.get(m.id) ?? new Set<string>();
        const counts = aggregate(subtree, EMPTY, EMPTY);
        const vis = visAggregate(subtree);
        return {
          id: m.id,
          name: m.user.name,
          employeeCode: m.employeeCode,
          mobile: displayablePhone(m.user.phone),
          role: m.hierarchyLevel.code,
          roleLabel: m.hierarchyLevel.name,
          teamSize: m._count.subordinates,
          outlets: counts.outlets,
          kycDone: counts.kycDone,
          kycPending: counts.kycPending,
          outletsAchieved: vis.num,
          outletsWithTarget: vis.den,
          achievedPct: vis.pct,
        };
      });

      // Ascending by visibility % (worst first); no-in-scope-outlets (null) sorts last.
      visMembers.sort((a, b) => {
        if (a.achievedPct === null && b.achievedPct === null) return a.name.localeCompare(b.name);
        if (a.achievedPct === null) return 1;
        if (b.achievedPct === null) return -1;
        if (a.achievedPct !== b.achievedPct) return a.achievedPct - b.achievedPct;
        return a.name.localeCompare(b.name);
      });

      return {
        mode: 'SINGLE',
        member: {
          id: root.id,
          name: root.user.name,
          roleLabel: root.hierarchyLevel.name,
          role: root.hierarchyLevel.code,
          level: root.hierarchyLevel.level,
        },
        summary: visSummary,
        members: visMembers,
        filterOptions,
        kpiCode: 'VISIBILITY',
        moneyKpi: null, // a count of approved captures — no amounts, so no money line / team-total strip
      };
    }

    // ── SINGLE-KPI mode (shape unchanged; only `mode` is added for clean FE branching). ──────
    const sum = aggregate(rootSubtree, targetMap, achMap, kpiCode);
    const summary = {
      outlets: sum.outlets, kycDone: sum.kycDone, kycPending: sum.kycPending, avgTargetPct: sum.pct,
      avgTargetStatus: scoreStatusOf(sum.pct, sum.withTarget),
      // Team total of the selected KPI over the root's whole deduped subtree (2026-12-15, additive).
      total: moneyOf(sum, kpiCode),
    };

    const members = directReports.map((m) => {
      const agg = aggregate(memberSubtrees.get(m.id) ?? new Set<string>(), targetMap, achMap, kpiCode);
      return {
        id: m.id,
        name: m.user.name,
        employeeCode: m.employeeCode,
        mobile: displayablePhone(m.user.phone),
        role: m.hierarchyLevel.code,
        roleLabel: m.hierarchyLevel.name,
        teamSize: m._count.subordinates,
        outlets: agg.outlets,
        kycDone: agg.kycDone,
        kycPending: agg.kycPending,
        outletsAchieved: agg.achieved,
        outletsWithTarget: agg.withTarget,
        achievedPct: agg.pct,
        achievedStatus: scoreStatusOf(agg.pct, agg.withTarget),
        // The money line for the selected KPI — the SAME aggregate call as achievedPct (2026-12-15, additive).
        total: moneyOf(agg, kpiCode),
      };
    });

    // Ascending by the KPI-achievement % (worst first); no-targeted-outlets (null) sorts last.
    members.sort((a, b) => {
      if (a.achievedPct === null && b.achievedPct === null) return a.name.localeCompare(b.name);
      if (a.achievedPct === null) return 1;
      if (b.achievedPct === null) return -1;
      if (a.achievedPct !== b.achievedPct) return a.achievedPct - b.achievedPct;
      return a.name.localeCompare(b.name);
    });

    return {
      mode: 'SINGLE',
      member: {
        id: root.id,
        name: root.user.name,
        roleLabel: root.hierarchyLevel.name,
        role: root.hierarchyLevel.code,
        level: root.hierarchyLevel.level,
      },
      summary,
      members,
      filterOptions,
      kpiCode,
      moneyKpi,
    };
  }

  /**
   * Shared subtree-scope builder for the team-view + trade-comparison screens: loads the tenant's
   * reporting edges, the root's whole subtree (descendantSalesUserIds) and ONE assignment batch over
   * that subtree, projected to OutletScopeInfo (id/code/type/program/latest-KYC/isActive) and grouped
   * per sales user. Also returns the distinct outlet-type + program sets for the filter dropdowns.
   * Extracted VERBATIM from getTeamView so both consumers scope identically (no divergence).
   */
  private async buildOutletScope(
    clientId: string,
    rootId: string,
    // F5: the request's hierarchy, when the caller already loaded it (assertCanViewMember) — no second read.
    preloadedEdges?: SalesHierarchyNode[],
  ): Promise<{
    edges: SalesHierarchyNode[];
    rootSubtree: Set<string>;
    outletsByUser: Map<string, OutletScopeInfo[]>;
    typeSet: Map<string, string>;
    programSet: Set<string>;
  }> {
    // G3: deleted-aware edges → the subtree walks THROUGH a soft-deleted manager (never returns them).
    const edges = preloadedEdges ?? (await loadSalesHierarchy(this.prisma, clientId));
    const rootSubtree = descendantSalesUserIds(rootId, edges);

    // One assignment batch over the root subtree, with each outlet's type + program + latest KYC.
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: {
        salesUserId: { in: [...rootSubtree] },
        unassignedAt: null,
        outletId: { not: null },
        outlet: LISTED_OUTLET,
      },
      select: {
        salesUserId: true,
        outlet: {
          select: {
            id: true,
            outletCode: true,
            // isActive drives ONLY the VISIBILITY pseudo-KPI denominator (approved+active+in-scope).
            // It is read unconditionally but used only when visibility is enabled — the other KPI
            // counts/metrics never read it, so a visibility-disabled tenant stays byte-identical.
            isActive: true,
            programName: true,
            // APPLIES-TO sub-program facet (KPI scope + visibility subPrograms). Internal only.
            programCategory: true,
            outletType: { select: { code: true, name: true } },
            partner: {
              // Canonical KYC + owner facts (isSalesTargetOutlet / effectiveKycStatusOf) — all candidates, resolved in JS.
              select: SALES_TARGET_PARTNER_SELECT.partner.select,
            },
          },
        },
      },
    });

    const outletsByUser = new Map<string, OutletScopeInfo[]>();
    const typeSet = new Map<string, string>();
    const programSet = new Set<string>();
    for (const a of assignments) {
      const o = a.outlet;
      if (!o) continue;
      const info: OutletScopeInfo = {
        id: o.id,
        code: o.outletCode,
        typeCode: o.outletType?.code ?? '',
        typeName: o.outletType?.name ?? o.outletType?.code ?? '',
        program: o.programName ?? '',
        subProgram: o.programCategory ?? '',
        status: effectiveKycStatusOf(o),
        isActive: !!o.isActive,
        // The assignment query is already LISTED_OUTLET-filtered; isSalesTargetOutlet re-checks it harmlessly.
        salesEligible: isSalesTargetOutlet(o, clientId),
        exclusionReason: salesTargetExclusion(o, clientId),
      };
      if (info.typeCode) typeSet.set(info.typeCode, info.typeName);
      if (info.program) programSet.add(info.program);
      const arr = outletsByUser.get(a.salesUserId) ?? [];
      arr.push(info);
      outletsByUser.set(a.salesUserId, arr);
    }
    return { edges, rootSubtree, outletsByUser, typeSet, programSet };
  }

  /**
   * GET /v1/sales/trade-comparison?outletType=&program=&memberId=&kpi= — the sales "Trend Comparison"
   * card (RLP vs BSC at the UI; Bajaj-only there, but this backend is tenant-neutral + additive).
   *
   * For the caller's subtree (optionally drilled to `memberId`), narrowed by `outletType`/`program`,
   * returns three month buckets — `current`, `lastMonth`, and `last3Months` — each carrying:
   *   • monthlySale: the SELECTED KPI's achievement SUMMED over the in-scope outlets. The last3Months
   *     window is [m-2, m-1, CURRENT] (it includes this month); its sale/target are a PER-MONTH AVERAGE over
   *     `averagedMonths` only — the months with both a target and sales (else the targeted months) — never a
   *     3-month total and never a month without a target averaged in as 0. Its monthlySaleUntargeted averages over
   *     the SAME averagedMonths (all three when none is targeted). `targetedMonths` = the window's months with a
   *     target (the card's per-month "left out" reason). Each bucket carries its `month`.
   *   • targetMet { achieved, withTarget, pct }: computed with the SAME aggregateTargetMet ratio the
   *     team-view league table uses (KYC-approved + ACTIVE outlets with a target>0 that hit it ÷ those
   *     with a target). Owner 2026-12-15: monthlySale / monthlyTarget / monthlySaleUntargeted count the
   *     SAME KYC-approved + active outlets (previously every passing outlet). last3Months.pct is the AVERAGE of the three months' pcts (null months skipped, null
   *     when all three are null); achieved/withTarget are the three-month averages (rounded detail).
   *
   * The scored KPI is `kpi` when it is a valid code in the outlet-type's applicable set (shared KPIs
   * + that type's KPIs, resolved via kpisForOutletType — the same source the dashboard uses); when
   * `kpi` is omitted/invalid it falls back to the PRIMARY for that type. With no outletType it uses
   * the tenant-wide set, so a tenant with only shared (null-outletType) KPIs — e.g. live Deoleo —
   * with no `kpi` resolves exactly the primary it does today (byte-identical). The response also
   * returns `kpis` (code + label + unit) — the selectable list the FE dropdown renders — plus the
   * selected KPI's `kpiUnit`.
   *
   * Gated SO-and-above (the controller's @Roles drops SALES_ISR). Tenant- + subtree-scoped.
   */
  async getTradeComparison(
    user: JwtPayload,
    opts: { memberId?: string; outletType?: string; program?: string; kpi?: string } = {},
  ) {
    // F5: reuse the guard's hierarchy read in buildOutletScope (one load per request).
    const guardEdges = opts.memberId ? await this.assertCanViewMember(user, opts.memberId) : undefined;

    const root = await this.prisma.salesUser.findFirst({
      where: opts.memberId
        ? { id: opts.memberId, deletedAt: null, user: { clientId: user.clientId } }
        : { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: {
        id: true,
        user: { select: { name: true } },
        hierarchyLevel: { select: { code: true, name: true, level: true } },
      },
    });

    // KPI catalogue for the requested outlet type. `unit` is carried so the FE dropdown can format
    // each KPI's values (INR → compact ₹, else the unit suffix).
    // Achievement-only KPIs are never selectable / scored here (nor the primary fallback).
    const kpiDefs = salesVisibleKpis(await this.prisma.kpiDef.findMany({
      where: { clientId: user.clientId, enabled: true },
      select: { code: true, label: true, unit: true, rollup: true, isPrimary: true, order: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      orderBy: [{ order: 'asc' }, { code: 'asc' }],
    }));
    const typeF = opts.outletType && opts.outletType !== 'ALL' ? opts.outletType : null;
    const progF = opts.program && opts.program !== 'ALL' ? opts.program : null;
    // The KPI set applicable to this view filter (outlet type AND program — APPLIES-TO D7), resolved
    // the SAME way the rest of the sales dashboard does (kpisForScopeFilter) — do NOT invent a second
    // source. This is the selectable list the FE's KPI dropdown renders.
    const scopeFilter = { outletType: typeF, program: progF };
    const applicableKpis = kpisForScopeFilter(kpiDefs, scopeFilter);
    const kpiList = applicableKpis.map((k) => ({ code: k.code, label: k.label, unit: k.unit ?? '' }));
    // Scored KPI: the caller's `kpi` when it's a valid code in the applicable set; else the primary
    // default (so an omitted `kpi` keeps today's exact behaviour / the unchanged initial view).
    // primaryKpiFor resolves the primary within the SAME filtered set.
    const selected =
      (opts.kpi ? applicableKpis.find((k) => k.code === opts.kpi) : undefined) ??
      primaryKpiFor(kpiDefs, scopeFilter);

    const emptyBucket = () => ({
      monthlySale: 0,
      monthlySaleUntargeted: 0,
      monthlyTarget: 0,
      targetMet: { achieved: 0 as number | null, withTarget: 0 as number | null, pct: null as number | null },
    });
    // last3Months mirrors the populated path: only the averaged ratio, so achieved/withTarget = null.
    const emptyLast3 = () => ({
      monthlySale: 0,
      monthlySaleUntargeted: 0,
      monthlyTarget: 0,
      targetMet: { achieved: null as number | null, withTarget: null as number | null, pct: null as number | null },
    });
    const base = {
      outletType: typeF,
      program: progF,
      kpiCode: selected?.code ?? null,
      kpiName: selected?.label ?? null,
      kpiUnit: selected?.unit ?? null,
      // Additive (2026-12-15): an OUTLET_COUNT KPI's excluded note reads in outlets, never amounts.
      kpiRollup: (selected?.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM') as 'SUM' | 'OUTLET_COUNT',
      // The full selectable KPI list (code + label + unit) so the dropdown can render without a
      // second round-trip — present even on the empty-bucket path below.
      kpis: kpiList,
      ...(opts.memberId && root
        ? { member: { id: root.id, name: root.user.name, roleLabel: root.hierarchyLevel.name } }
        : {}),
    };

    // Not a sales user, or no KPI applies to this type → stable all-zero buckets.
    if (!root || !selected) {
      return {
        ...base,
        buckets: { current: emptyBucket(), lastMonth: emptyBucket(), last3Months: emptyLast3() },
      };
    }

    const { rootSubtree, outletsByUser } = await this.buildOutletScope(user.clientId, root.id, guardEdges);
    const passes = (o: OutletScopeInfo) =>
      (!typeF || o.typeCode === typeF) && (!progF || o.program === progF);
    // Out-of-scope (outlet, selected KPI) values are excluded (same rule as team-view); unscoped → undefined.
    const valueInScope = scopeInfoPredicate(selected);

    // Three consecutive months ending at the current reporting month: [m-2, m-1, m].
    const current = this.reportMonth();
    const prev1 = this.previousMonthKey(current);
    const prev2 = this.previousMonthKey(prev1);
    const months = [prev2, prev1, current];

    // One primary-KPI target/achievement map pair per month, rolled up over the subtree with the
    // SHARED aggregate (so the ratio is identical to team-view).
    const perMonth = await Promise.all(
      months.map(async (m) => {
        const [tMap, aMap] = await this.primaryMapsForMonth(user.clientId, m, selected.code);
        const agg = aggregateTargetMet(rootSubtree, tMap, aMap, outletsByUser, passes, valueInScope);
        return {
          month: m,
          // Targeted outlets only (owner 2026-11-27); sales at outlets without a target reported apart.
          monthlySale: agg.achievedSum,
          monthlySaleUntargeted: agg.untargetedSum,
          monthlyTarget: agg.targetSum,
          // For the 3-month average (round-3 #6): the STRICT targeted-only split for every month, so a month with
          // no target never mixes its whole sale into the "vs target" average.
          strictTargeted: agg.anyTargeted ? agg.achievedSum : null,
          strictUntargeted: agg.anyTargeted ? agg.untargetedSum : (agg.achievedSum ?? 0),
          targetMet: { achieved: agg.achieved, withTarget: agg.withTarget, pct: agg.pct },
          // Additive (2026-12-15): target on passing outlets that aren't KYC-approved + active — not counted, stated.
          excludedTarget: agg.excludedTargetSum,
          excludedOutlets: agg.excludedTargetOutlets,
          excludedSales: agg.excludedSalesSum,
          excludedSalesOutlets: agg.excludedSalesOutlets,
          excludedReasons: agg.excludedReasons,
        };
      }),
    );
    const byMonth = new Map(perMonth.map((p) => [p.month, p]));
    const bucketOf = (m: string) => {
      const p = byMonth.get(m)!;
      return {
        // Additive (2026-12-16): the YYYY-MM this bucket covers, so the card can name it ("Nov") — never guess.
        month: m,
        monthlySale: p.monthlySale, monthlySaleUntargeted: p.monthlySaleUntargeted, monthlyTarget: p.monthlyTarget, targetMet: p.targetMet,
        excludedTarget: p.excludedTarget, excludedOutlets: p.excludedOutlets,
        excludedSales: p.excludedSales, excludedSalesOutlets: p.excludedSalesOutlets, excludedReasons: p.excludedReasons,
      };
    };

    // last3Months: monthlySale = mean of the 3 monthly sums; targetMet.pct = mean of the NON-NULL
    // monthly pcts (null when all three are null). achieved/withTarget are DELIBERATELY null here —
    // the 3-month bucket exposes ONLY the averaged ratio (per spec); a mean of counts would not
    // reconcile with the averaged pct, so there is no honest single count to show for the window.
    const avg = (ns: number[]) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : 0);
    const both = perMonth.filter((p) => p.monthlyTarget > 0 && p.strictTargeted !== null);
    const nonNullPcts = perMonth
      .map((p) => p.targetMet.pct)
      .filter((v): v is number => v !== null);
    // The months whose figures feed the Achievement / Target averages below (2026-12-16, additive): months with
    // both a target and sales; else (no sales anywhere) the TARGETED months. A month left out (e.g. no November
    // targets uploaded) is NOT averaged in as 0 — the card states which months were used, never silently.
    const averagedMonths = (both.length ? both : perMonth.filter((p) => p.monthlyTarget > 0)).map((p) => p.month);
    // The months the "+X no target" line averages over (audit 2026-12-16): the SAME averagedMonths set, so the
    // footnote's "only … counted" holds for every figure in the column. No targeted month at all (averagedMonths
    // empty) → all three months, exactly as before (the column then shows only the untargeted line).
    const untargetedMonths = averagedMonths.length ? perMonth.filter((p) => averagedMonths.includes(p.month)) : perMonth;
    const last3Months = {
      /** The window: [m-2, m-1, current] — INCLUDES the current month. */
      months,
      averagedMonths,
      // Additive (audit 2026-12-16): the window's months that HAVE a target — lets the card say WHY a month was left
      // out of the average ("no target" vs "no sales yet"), never a blanket reason.
      targetedMonths: perMonth.filter((p) => p.monthlyTarget > 0).map((p) => p.month),
      // One consistent rule across the 3 months: targeted-only sale per month (untargeted apart) — never a mix
      // of targeted-only months and whole-sale months (round-3 #6).
      // round-7 #2: sale AND target averaged over the SAME months — those with both a target and sales data (the
      // outlet card's rule); none → null ("No sales yet"). EXACT averages: the card's formatter rounds them after
      // its met check (never pre-rounded here).
      monthlySale: both.length ? avg(both.map((p) => p.strictTargeted as number)) : null,
      monthlySaleUntargeted: avg(untargetedMonths.map((p) => p.strictUntargeted)),
      // No month has both a target and data → the average of the TARGETED months' targets (round-8 #3), so the
      // card shows the real target next to "No sales yet" instead of "—".
      monthlyTarget: both.length
        ? avg(both.map((p) => p.monthlyTarget))
        : avg(perMonth.filter((p) => p.monthlyTarget > 0).map((p) => p.monthlyTarget)),
      targetMet: {
        achieved: null as number | null,
        withTarget: null as number | null,
        // Floored like every other target % (owner 2026-11-27) — a 99.7 average never reads 100.
        pct: nonNullPcts.length ? Math.floor(avg(nonNullPcts)) : null,
        // round-9 #6: explicit no-data signal for the pct-only bucket — some month had targeted outlets but no
        // month had sales data → the card says "No sales yet" (like the other columns), never a bare "—".
        noData: nonNullPcts.length === 0 && perMonth.some((p) => (p.targetMet.withTarget ?? 0) > 0),
      },
    };

    return {
      ...base,
      buckets: { current: bucketOf(current), lastMonth: bucketOf(prev1), last3Months },
    };
  }

  /**
   * Resolves the caller's own SalesUser within the tenant, loads the tenant's
   * reporting edges, and verifies the target member is the caller or a descendant
   * of the caller in their reporting subtree. Throws Forbidden otherwise.
   *
   * This is the cross-tenant IDOR guard ported from the source: the edge list is
   * tenant-scoped, so a target outside the tenant can never be in the caller's
   * subtree.
   */
  private async assertCanViewMember(user: JwtPayload, memberId: string): Promise<SalesHierarchyNode[]> {
    const callerSalesUser = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true },
    });
    if (!callerSalesUser) throw new ForbiddenException('Forbidden');

    // G3: deleted-aware edges — an ASM above a deleted SO may open that SO's ISRs (the same members the
    // team list promotes); a deleted member itself is never viewable (isSelfOrDescendant refuses it).
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);

    if (!isSelfOrDescendant(memberId, callerSalesUser.id, edges)) {
      throw new ForbiddenException('Forbidden');
    }
    return edges;
  }

  /**
   * GET /v1/sales/outlet-reportee?outletId= — the viewing manager's IMMEDIATE REPORTEE for a
   * single outlet (the outlet-detail view's "whom to call to action this outlet" line).
   *
   * Returns `{ immediateReportee: { name, phone, designation } | null }`:
   *   • the viewer's DIRECT report through whom the chain of command reaches the outlet's
   *     assigned rep (the direct report `m` such that an assigned rep is `m` or a descendant
   *     of `m`), with that reportee's contact name + phone; else
   *   • null when the viewer is not a manager / has no reportee in the chain (an ISR or leaf
   *     view), OR when the outlet is NOT within the viewer's reach (cross-scope / forged id).
   *
   * SCOPING: reuses the SAME outlet-access rule the rest of /sales uses — an outlet is in the
   * viewer's reach iff it is actively assigned to someone in the viewer's reporting subtree
   * (descendantSalesUserIds). The assignment query is tenant-scoped (outlet.clientId), and only
   * assigned reps that fall inside the viewer's subtree are considered, so an outlet outside the
   * subtree (or another tenant's) can never reveal a reportee.
   */
  async getOutletReportee(
    user: JwtPayload,
    outletId?: string,
  ): Promise<{
    immediateReportee: { name: string; phone: string; designation: string | null } | null;
  }> {
    const none = { immediateReportee: null };
    if (!outletId) return none;

    // Resolve the viewer's own SalesUser (tenant-scoped). A non-sales caller → nothing.
    const viewer = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true },
    });
    if (!viewer) return none;

    // Tenant reporting edges → the viewer's whole subtree (the access boundary). G3: deleted-aware — the
    // reach passes THROUGH a deleted SO, and immediateReporteeForOutlet names the next LIVE person below a
    // vacant slot (the viewer's effective direct report), never the deleted one.
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);
    const subtree = descendantSalesUserIds(viewer.id, edges);

    // The outlet's active assignments, tenant-scoped via the outlet relation. Only the reps
    // that fall inside the viewer's subtree make the outlet accessible to the viewer — if none
    // do, the outlet is out of the viewer's reach (cross-scope / forged id) → leak nothing.
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: { outletId, unassignedAt: null, outlet: { clientId: user.clientId } },
      select: { salesUserId: true },
    });
    const assignedInSubtree = [
      ...new Set(assignments.map((a) => a.salesUserId).filter((sid) => subtree.has(sid))),
    ];
    if (assignedInSubtree.length === 0) return none;

    // The viewer's DIRECT report through whom the chain reaches an assigned rep. Null for a
    // leaf viewer, or when the outlet is assigned directly to the viewer (no reportee to call).
    const reporteeId = immediateReporteeForOutlet(viewer.id, assignedInSubtree, edges);
    if (!reporteeId) return none;

    const reportee = await this.prisma.salesUser.findFirst({
      where: { id: reporteeId, deletedAt: null, user: { clientId: user.clientId } },
      // `hierarchyLevel.name` is the per-tenant sales designation surfaced everywhere as
      // `roleLabel` (getMe/getTeam) — reuse it so the "whom to call" row shows the reportee's
      // actual designation (e.g. "SO"/"ASM" for Bajaj, "Sales Officer" for Deoleo). Null-safe:
      // a reportee with no hierarchy level → designation null, and the FE falls back to "Contact:".
      select: {
        user: { select: { name: true, phone: true } },
        hierarchyLevel: { select: { name: true } },
      },
    });
    if (!reportee) return none;

    return {
      immediateReportee: {
        name: reportee.user.name ?? '',
        phone: displayablePhone(reportee.user.phone),
        designation: reportee.hierarchyLevel?.name ?? null,
      },
    };
  }

  /**
   * GET /v1/sales/team/:memberId
   * Detail card for a single team member the caller is allowed to view.
   * Source: platform sales/team/[memberId] GET.
   *
   * Target/TargetAchievement are dropped models, so the partner-target reads and
   * the achievement-percent aggregate are removed; targetPct is reported as 0.
   */
  async getMember(user: JwtPayload, memberId: string) {
    const edges = await this.assertCanViewMember(user, memberId);

    const salesUser = await this.prisma.salesUser.findFirst({
      where: { id: memberId, deletedAt: null, user: { clientId: user.clientId } },
      include: {
        user: { select: { name: true, phone: true } },
        hierarchyLevel: { select: { code: true, name: true, level: true } },
        assignments: {
          // Exclude admin-PARKED outlets from the member-detail counts + list (same null-safe
          // OR-wrap as buildOutlets), so a parked outlet is invisible in the team drill-in too.
          where: { outletId: { not: null }, unassignedAt: null, outlet: LISTED_OUTLET },
          include: {
            outlet: {
              include: {
                partner: {
                  select: {
                    id: true,
                    kycSubmissions: {
                      orderBy: { createdAt: 'desc' },
                      take: 1,
                      select: { id: true, status: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!salesUser) throw new NotFoundException('Member not found');

    // partnerId is nullable — an outlet uploaded via the master file has NO
    // partner until KYC. INCLUDE those partner-less outlets (mirroring the
    // just-fixed buildOutlets): they are exactly the un-KYC'd outlets the rep
    // must act on, so the member-detail counts reconcile with the dedicated
    // /sales/team/:id/outlets list. Previously they were filtered out, so the
    // counts under-reported and disagreed with that list.
    const outletAssignments = salesUser.assignments.filter((a) => a.outlet !== null);

    // A partner-less outlet has no KYC submission → NOT_STARTED (pending action).
    const latestStatusOf = (a: (typeof outletAssignments)[number]): string =>
      a.outlet!.partner?.kycSubmissions[0]?.status ?? 'NOT_STARTED';

    const kycDone = outletAssignments.filter((a) => latestStatusOf(a) === 'APPROVED').length;

    // kycPending = outlets still awaiting KYC action: anything not in a terminal
    // state. NOT_STARTED (partner-less / un-KYC'd) counts here — those are the
    // outlets the rep must enrol.
    const kycPending = outletAssignments.filter(
      (a) => !['APPROVED', 'REJECTED', 'NOT_INTERESTED'].includes(latestStatusOf(a)),
    ).length;

    // Target/TargetAchievement dropped — no achievement aggregate available.
    const targetPct = 0;

    // Live hierarchy (2026-12-22): a field-stage KYC reads at its LIVE approver's level (same resolver as the KYC list /
    // outlets list). Display only — a read failure falls back to the stored level (logged), never fails the page.
    let liveStatusByKyc = new Map<string, string>();
    try {
      const pend = await loadPendingKycs(this.prisma, {
        clientId: user.clientId,
        partnerIds: outletAssignments.map((a) => a.outlet!.partner?.id ?? '').filter(Boolean),
        nodes: edges,
        multiLevel: async () => {
          const cfg = await this.tenant.resolveClient(user.clientId);
          return ((cfg.features ?? {}) as unknown as Record<string, unknown>).multiLevelApproval === true;
        },
      });
      liveStatusByKyc = new Map([...pend.values()].map((p) => [p.kycId, p.status]));
    } catch (err) {
      this.logger.warn(`member outlets: live KYC level unavailable, showing the stored level: ${(err as Error)?.message ?? err}`);
    }

    const outlets = outletAssignments.map((a) => {
      const outlet = a.outlet!;
      const partner = outlet.partner; // null until the outlet is KYC'd
      const latestKyc = partner?.kycSubmissions[0] ?? null;
      return {
        id: outlet.id,
        partnerId: partner?.id ?? null,
        name: outlet.name,
        location: outlet.city,
        outletCode: outlet.outletCode,
        mobile: outlet.phone ?? '',
        kycId: latestKyc?.id ?? '',
        kycStatus: (latestKyc ? liveStatusByKyc.get(latestKyc.id) ?? latestKyc.status : null) ?? 'NOT_STARTED',
        targetPct: 0,
      };
    });

    return {
      member: {
        id: salesUser.id,
        name: salesUser.user.name,
        role: salesUser.hierarchyLevel.code as string,
        roleLabel: salesUser.hierarchyLevel.name,
        territory: salesUser.region ?? salesUser.zone ?? '',
        employeeId: salesUser.employeeCode,
        mobile: displayablePhone(salesUser.user.phone),
        targetPct,
        kycDone,
        kycPending,
        visibilityPending: 0,
        // G3: the member's EFFECTIVE team (live+active direct reports + those promoted past a vacant
        // slot) — the same count the team list shows, never a deleted/inactive person.
        teamSize: effectiveDirectReportIds(memberId, edges).length,
        activity: [],
        outlets,
      },
    };
  }

  /**
   * GET /v1/sales/team/:memberId/outlets
   * The outlets assigned to a given team member the caller is allowed to view.
   * Source: platform sales/team/[memberId]/outlets GET.
   */
  async getMemberOutlets(user: JwtPayload, memberId: string) {
    const edges = await this.assertCanViewMember(user, memberId);
    // K2: the VIEWER is the caller (a manager drilling into a member) — their R5 scope decides the KYC links.
    const viewerNode = edges.find((n) => n.userId === user.sub && n.deletedAt == null);

    const member = await this.prisma.salesUser.findFirst({
      where: { id: memberId, deletedAt: null, user: { clientId: user.clientId } },
      select: { id: true },
    });
    if (!member) throw new NotFoundException('Member not found');

    const outlets = await this.buildOutlets(
      memberId,
      user.clientId,
      viewerNode ? { salesUserId: viewerNode.id, edges, tokenRole: user.role } : undefined,
    );
    return { outlets };
  }

  /**
   * GET /v1/sales/outlets
   * The outlets assigned to the calling sales user AND their whole reporting
   * downline (Q4 + owner 2026-06-24: "an SO has access to all outlets tagged to the
   * XSRs mapped to him" — so a manager can do KYC for any outlet under them). A leaf
   * rep (no subordinates) gets just their own assignments.
   * Source: platform sales/outlets GET.
   */
  async getMyOutlets(user: JwtPayload) {
    const salesUser = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: {
        id: true,
        // Direct reports → the manager-only "Team Member" filter options on the FE
        // outlets screen (mirrors getTeam). A leaf rep has none → empty members → the
        // FE hides the filter. Shaped like getTeam's member rows (id/name/employeeCode
        // + submitterUserIds = the report's own user id + their whole downline's).
        subordinates: {
          where: { isActive: true, deletedAt: null },
          orderBy: { employeeCode: 'asc' }, // K5: deterministic (= Team + visibility member filters)
          select: OUTLET_FILTER_MEMBER_SELECT,
        },
      },
    });

    if (!salesUser) return { outlets: [], members: [] };

    // G3: soft-deleted nodes are INCLUDED so the walk passes THROUGH a deleted middle manager (an ASM above a
    // deleted SO still gets that SO's ISRs' outlets) — the SAME rule as the KYC file/consent gate
    // (KycService.callerSalesTeam), so the picker and the gate agree. Deleted nodes are never returned.
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);
    const subtreeIds = [...descendantSalesUserIds(salesUser.id, edges)];

    // G3 Team-Member filter: a REMOVED (soft-deleted) direct report's ACTIVE reports are listed as SELECTABLE
    // members under the caller (promoted one level, exactly as the Team screen lists them) rather than rolled
    // into some other member — there is no live person to roll them up into, and the filter must offer the same
    // people the Team screen shows. Fetched only when a removed slot exists. F2: an INACTIVE report is never
    // walked through. Order (F8/K5): direct reports by employeeCode, then promoted ones in walk order.
    const promotedIds = promotedActiveReportIds(salesUser.id, edges);
    const promoted = promotedIds.length
      ? await this.prisma.salesUser.findMany({
          where: { id: { in: promotedIds }, clientId: user.clientId, deletedAt: null, isActive: true },
          select: OUTLET_FILTER_MEMBER_SELECT,
        })
      : [];
    const directMembers = [
      ...(salesUser.subordinates ?? []),
      ...orderByIds(Array.isArray(promoted) ? promoted : [], promotedIds),
    ];

    // Team-member filter options: each DIRECT report enriched with the login-User ids
    // of that report PLUS their whole downline (submitterUserIds), so "filter by a
    // member" on the outlets list matches every outlet assigned anywhere in that
    // member's branch (via the outlet's assignedUserId). Reuses the SAME hierarchy
    // walk (descendantSalesUserIds) as getTeam / the KYC-list filter — not re-derived.
    // SECURITY: each member's branch is a slice of the caller's own subtree (the
    // report is a direct subordinate and descendantSalesUserIds only walks DOWN), so a
    // manager can never see or filter another manager's team. Empty for a leaf rep.
    const userIdBySalesUserId = new Map(edges.map((s) => [s.id, s.userId]));
    const members = directMembers.map((sub) => ({
      id: sub.id,
      name: sub.user.name,
      employeeCode: sub.employeeCode,
      role: sub.hierarchyLevel.code,
      roleLabel: sub.hierarchyLevel.name,
      submitterUserIds: [...descendantSalesUserIds(sub.id, edges)]
        .map((id) => userIdBySalesUserId.get(id))
        .filter((v): v is string => !!v),
    }));

    // The tenant's outlet phone-uniqueness flag (the SAME `uniquenessPolicy.phone` assertPhoneAvailable is gated
    // on), so the KYC form's client pre-check blocks only when the server would. Cached settings read; a failed
    // read → null ("unknown") and the form shows a non-blocking warning, leaving the decision to the server.
    let phoneUniqueness: boolean | null = null;
    try {
      phoneUniqueness = (await this.tenantSettings.getEffectiveSettings(user.clientId)).uniquenessPolicy.phone;
    } catch {
      phoneUniqueness = null;
    }

    const outlets = await this.buildOutlets(subtreeIds, user.clientId, { salesUserId: salesUser.id, edges, tokenRole: user.role });
    return {
      outlets: await this.withSubstockistKycPolicy(outlets, user),
      members,
      phoneUniqueness,
    };
  }

  /**
   * Sub-Stockist KYC policy on the rows the KYC wizard ALREADY loads (platform/docs/plans/SUBSTOCKIST-KYC.md §3): ONE
   * batched OutletTypeClientConfig read per call (only the SUBSTOCKIST rows of this tenant) — never per outlet. Rows
   * whose outlet type is SUBSTOCKIST gain `kycPolicy: 'SUBSTOCKIST'` + `kycCanSubmit` / `kycCannotSubmitReason` (the
   * caller's level, read once and only when such a row exists). Every other row is returned UNTOUCHED — no key added —
   * so a STANDARD tenant (live Deoleo) gets a byte-identical payload; the wizard reads an absent key as STANDARD. A
   * failed read is logged and leaves the rows untouched (the server still enforces every rule at submit).
   */
  private async withSubstockistKycPolicy<T extends { type: string; partnerId?: string | null }>(rows: T[], user: JwtPayload) {
    type WithPolicy = T & { kycPolicy?: 'SUBSTOCKIST'; kycCanSubmit?: boolean; kycCannotSubmitReason?: string | null };
    if (rows.length === 0) return rows as WithPolicy[];
    let ssTypes: Set<string>;
    try {
      const cfgs = await this.prisma.outletTypeClientConfig.findMany({
        where: { clientId: user.clientId, kycPolicy: SUBSTOCKIST_POLICY },
        select: { outletType: { select: { code: true } } },
      });
      ssTypes = new Set((cfgs ?? []).map((c) => c.outletType?.code).filter((c): c is string => !!c));
    } catch (err) {
      this.logger.warn(`KYC policy read unavailable for the outlets list: ${(err as Error)?.message ?? err}`);
      return rows as WithPolicy[];
    }
    if (ssTypes.size === 0) return rows as WithPolicy[];
    // PARTNER level (audit F3 — mirrors KycService.kycPolicyForOutletId): an owner's KYC is one record, so a row is
    // Sub-Stockist when ITS type is, or when ANY live outlet of the same partner is of a Sub-Stockist type. ONE batched
    // read for all the rows' partners (only on a tenant that has the switch on somewhere — never for Deoleo).
    const partnerIds = [...new Set(rows.map((r) => r.partnerId).filter((id): id is string => !!id))];
    let ssPartners = new Set<string>();
    if (partnerIds.length > 0) {
      try {
        const owned = await this.prisma.outlet.findMany({
          where: { clientId: user.clientId, deletedAt: null, partnerId: { in: partnerIds }, outletType: { code: { in: [...ssTypes] } } },
          select: { partnerId: true },
          distinct: ['partnerId'],
        });
        ssPartners = new Set((owned ?? []).map((o) => o.partnerId).filter((id): id is string => !!id));
      } catch (err) {
        this.logger.warn(`KYC policy partner read unavailable for the outlets list: ${(err as Error)?.message ?? err}`);
      }
    }
    const isSsRow = (r: T) => ssTypes.has(r.type) || (!!r.partnerId && ssPartners.has(r.partnerId));
    if (!rows.some(isSsRow)) return rows as WithPolicy[];
    const me = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, clientId: user.clientId, deletedAt: null, isActive: true },
      select: { hierarchyLevel: { select: { code: true, level: true } } },
    });
    const canSubmit =
      !!user.role?.startsWith('SALES') && isSubstockistSubmitterLevel(me?.hierarchyLevel?.code, me?.hierarchyLevel?.level);
    return rows.map((r): WithPolicy => {
      if (!isSsRow(r)) return r;
      // Audit F4 (mirror of KycService.create): on a field-flagged re-KYC an unflagged PAN EMPTY / INVALID on file is
      // reported in existingKyc.onFileTextIssues, so the wizard opens + demands it (it never re-judges).
      const row = r as T & { reKycFlags?: unknown; existingKyc?: { panNumber?: unknown; onFileTextIssues?: Record<string, string> } | null };
      const panIssue = row.existingKyc ? substockistPanIssueOnFile(row.reKycFlags as ReKycFlags, row.existingKyc.panNumber) : null;
      return {
        ...r,
        ...(panIssue && row.existingKyc
          ? { existingKyc: { ...row.existingKyc, onFileTextIssues: { ...(row.existingKyc.onFileTextIssues ?? {}), panNumber: panIssue } } }
          : {}),
        kycPolicy: SUBSTOCKIST_POLICY,
        kycCanSubmit: canSubmit,
        kycCannotSubmitReason: canSubmit ? null : SS_SUBMITTER_MESSAGE,
      };
    });
  }

  /**
   * GET /v1/sales/me — the caller's own sales-org identity (real, JWT-scoped).
   * Feeds the sales shell header (employee ID) + profile page, replacing the
   * demo personas in lib/sales-role.ts (ROLE_EMP_IDS / ROLE_TERRITORY). Returns
   * nulls when the caller is not a sales user so the FE can fall back to the JWT.
   */
  async getMe(user: JwtPayload) {
    const su = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: {
        employeeCode: true,
        region: true,
        zone: true,
        user: { select: { name: true, phone: true } },
        hierarchyLevel: { select: { code: true, name: true, level: true } },
      },
    });
    // Per-tenant feature blob (DB-backed via TenantService.resolveClient — D-1), so a
    // sales-shell feature gate reads from THIS authenticated response rather than the
    // in-code CLIENT_REGISTRY. Parallel to /partner/me and /admin/settings/config.
    const features = await resolveTenantFeatures(this.tenant, user.clientId);
    // Visibility Guide (display only): lets the rep's capture sheet skip the guide request entirely when the client has
    // no enabled guide (Deoleo) — one fewer edge request per sheet open. Cached per client (60 s) in the guide service.
    // true / false = known; null = the check failed (unknown → the sheet calls the guide endpoint).
    const visibilityGuideEnabled = await this.guideEnabled(user.clientId);

    return {
      employeeCode: su?.employeeCode ?? null,
      role:         su?.hierarchyLevel?.code ?? null,
      roleLabel:    su?.hierarchyLevel?.name ?? null,
      level:        su?.hierarchyLevel?.level ?? null,
      region:       su?.region ?? null,
      zone:         su?.zone ?? null,
      name:         su?.user?.name ?? user.name ?? null,
      phone:        su?.user?.phone ?? user.phone ?? null,
      features,
      visibilityGuideEnabled,
    };
  }

  /**
   * The cached "client has an enabled Visibility Guide" check for /sales/me. A failed read must never take down the
   * sales shell's identity call for a display-only hint, and must never be passed off as "no guide": it answers
   * null (UNKNOWN — the sheet then calls the guide endpoint, which shows its own error / Retry) and logs an ERROR.
   */
  private async guideEnabled(clientId: string): Promise<boolean | null> {
    try {
      return await this.visibilityGuide.isGuideEnabled(clientId);
    } catch (err) {
      this.logger.error(
        `visibilityGuideEnabled check failed for client ${clientId} — answering null (unknown): ${(err as Error)?.message ?? err}`,
      );
      return null;
    }
  }

  /**
   * Outlet codes assigned to the caller AND their whole reporting downline (Q4 +
   * owner 2026-06-24: a manager's targets/achievements roll up the team). A leaf rep
   * gets just their own. Returns { all, active } (both []) when the caller is not a
   * sales user. Tenant-scoped. Shared by the dashboard (getTargets) and outlets-list
   * (getOutletTargets) reads so managers see their team's numbers, not an empty page.
   *
   * Returns BOTH sets so callers can pick the right one:
   *  • all    — every assigned outlet's code (incl. PENDING / not-interested). Used by
   *             the per-outlet DETAIL views (getOutletTargets) which must list all
   *             assigned outlets, even non-approved ones.
   *  • approvedActive — the "team sales vs target" population (owner 2026-12-15, platform-wide):
   *             isSalesTargetOutlet (canonical payable owner + isActive + listed) — the SAME
   *             outlet set My Team uses. Used by
   *             getTargets (Target Achievement card + its embedded trend) and getTargetTrend's
   *             aggregate view (the 6-month trend card). (The former isActive-only `active` set had
   *             no remaining consumer and was removed.)
   *
   * `outletType` (optional) scopes BOTH sets to outlets of that `Outlet.outletType.code` — the
   * hook for the RLP/BSC toggle on the Target Achievement card + trend. When OMITTED (the default)
   * NO type filter is applied and the result is byte-identical to the pre-toggle behaviour, so
   * tenants that never pass a type (e.g. live Deoleo) are unchanged. The extra `outletType` select
   * is inert when no type is requested.
   */
  private async subtreeOutletCodes(
    user: JwtPayload,
    outletType?: string,
  ): Promise<{
    all: string[];
    approvedActive: string[];
    /** LISTED outlets OUT of the population → why (salesTargetExclusion). Hidden (deleted / parked) never appear. */
    excluded: Map<string, string>;
    facets: Map<string, AppliesToOutletFacets>;
  }> {
    const su = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true },
    });
    if (!su) return { all: [], approvedActive: [], excluded: new Map(), facets: new Map() };
    // G3: deleted-aware — targets / outlet-targets / the KPI hero roll up the SAME outlets the picker lists
    // (through a deleted SO to their ISRs).
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);
    const subtreeIds = [...descendantSalesUserIds(su.id, edges)];
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: { salesUserId: { in: subtreeIds }, unassignedAt: null, outletId: { not: null } },
      select: {
        outlet: {
          select: {
            outletCode: true,
            isActive: true,
            // approvedActive (2026-12-15): latest KYC + the LISTED_OUTLET facts, read in JS so `all`
            // stays exactly as before.
            deletedAt: true,
            kycIntent: true,
            partner: SALES_TARGET_PARTNER_SELECT.partner,
            // APPLIES-TO facets (per-outlet KPI scope) — inert for unscoped KPIs.
            programName: true,
            programCategory: true,
            outletType: { select: { code: true } },
          },
        },
      },
    });
    // Only filter when a concrete type is requested; absent / 'ALL' → no filter (byte-identical).
    const typeF = outletType && outletType !== 'ALL' ? outletType : null;
    const all = new Set<string>();
    const approvedActive = new Set<string>();
    const excluded = new Map<string, string>();
    const facets = new Map<string, AppliesToOutletFacets>();
    for (const a of assignments) {
      const code = a.outlet?.outletCode;
      if (!code) continue;
      if (typeF && a.outlet?.outletType?.code !== typeF) continue;
      all.add(code);
      const why = salesTargetExclusion(a.outlet, user.clientId);
      if (why === null) approvedActive.add(code);
      else if (isListedOutlet(a.outlet)) excluded.set(code, why);
      if (!facets.has(code)) {
        facets.set(code, {
          outletType: a.outlet?.outletType?.code ?? null,
          program: a.outlet?.programName ?? null,
          subProgram: a.outlet?.programCategory ?? null,
        });
      }
    }
    for (const c of approvedActive) excluded.delete(c); // a code eligible via any assignment is counted, not excluded
    return { all: [...all], approvedActive: [...approvedActive], excluded, facets };
  }

  /**
   * Per-KPI summary of the targets AND sales on LISTED outlets OUTSIDE the "team sales vs target" population for
   * one month (owner 2026-12-15: never a silent drop): Σ target (> 0) + outlets, Σ non-zero sales + outlets, and
   * { reason: outlet count } over the outlets that carry either. `keep(outletCode, kpiCode)` applies the caller's
   * KPI filters (hidden / type set / APPLIES-TO scope). Two batched reads (no N+1); nothing excluded → no reads.
   */
  private async excludedByKpi(
    clientId: string,
    excluded: Map<string, string>,
    month: string,
    keep: (outletCode: string, kpiCode: string) => boolean,
  ): Promise<Map<string, { target: number; outlets: number; sales: number; salesOutlets: number; reasons: Record<string, number> }>> {
    const out = new Map<string, { target: number; outlets: number; sales: number; salesOutlets: number; reasons: Record<string, number> }>();
    if (excluded.size === 0) return out;
    const codes = [...excluded.keys()];
    const [tRows, aRows] = await Promise.all([
      this.prisma.outletTarget.findMany({ where: { clientId, outletCode: { in: codes }, month }, select: { outletCode: true, targetValues: true } }),
      this.prisma.outletSalesRecord.findMany({ where: { clientId, outletCode: { in: codes }, month }, select: { outletCode: true, kpiValues: true } }),
    ]);
    const tBy = new Map<string, Record<string, number>>();
    for (const r of tRows ?? []) tBy.set(r.outletCode, { ...(tBy.get(r.outletCode) ?? {}), ...((r.targetValues ?? {}) as Record<string, number>) });
    const aBy = new Map<string, Record<string, number>>();
    for (const r of aRows ?? []) aBy.set(r.outletCode, { ...(aBy.get(r.outletCode) ?? {}), ...((r.kpiValues ?? {}) as Record<string, number>) });
    for (const oc of new Set([...tBy.keys(), ...aBy.keys()])) {
      if (!excluded.has(oc)) continue;
      const tv = tBy.get(oc) ?? {};
      const av = aBy.get(oc) ?? {};
      for (const c of new Set([...kpiCodeKeys(tv), ...kpiCodeKeys(av)])) {
        if (!keep(oc, c)) continue;
        const t = Number(tv[c]) || 0;
        const raw = av[c];
        const a = raw !== undefined && raw !== null && Number.isFinite(Number(raw)) ? Number(raw) : 0;
        if (!(t > 0) && a === 0) continue;
        const e = out.get(c) ?? { target: 0, outlets: 0, sales: 0, salesOutlets: 0, reasons: {} };
        if (t > 0) { e.target += t; e.outlets += 1; }
        if (a !== 0) { e.sales += a; e.salesOutlets += 1; }
        const why = excluded.get(oc) ?? EXCLUSION_FALLBACK;
        e.reasons[why] = (e.reasons[why] ?? 0) + 1;
        out.set(c, e);
      }
    }
    return out;
  }

  /**
   * GET /v1/sales/targets — REAL target vs achievement for the caller's whole
   * DOWNLINE's outlets, summed per KPI for a month (replaces the FE OUTLET_ACHIEVEMENTS /
   * resolveConfig(DEMO_*) mock on the sales dashboard). Mirrors the partner
   * getTargets join (OutletTarget ⋈ OutletSalesRecord on clientId+outletCode+month)
   * but scopes by the rep's + downline's active outlet assignments instead of partner
   * ownership. Also returns a 6-month trend on the PRIMARY KPI for the dashboard chart.
   */
  async getTargets(user: JwtPayload, period?: string, outletType?: string) {
    // Hero-card KPI = the "team sales vs target" population (owner 2026-12-15, platform-wide incl. Deoleo):
    // isSalesTargetOutlet — canonical payable owner + Outlet.isActive + listed, the SAME set as My Team
    // (previously isActive only). Targets on the OTHER assigned outlets are not counted but are returned apart
    // in `excluded` (per KPI) so the card states them — never a silent drop, never a silent empty card.
    // `outletType` (optional) scopes the subtree to one Outlet.outletType.code for the RLP/BSC
    // toggle; omitted → no type filter.
    // Excluded = LISTED outlets only (deleted / parked outlets are hidden everywhere — never revealed here).
    const { approvedActive: outletCodes, excluded: excludedMap, facets } = await this.subtreeOutletCodes(user, outletType);
    if (outletCodes.length === 0 && excludedMap.size === 0) return { period: null, outletCount: 0, kpis: [], trend: [] };

    // Month to report: the caller's period, else the CURRENT calendar month (owner
    // decision) — not the latest target month, which may be a future month with no
    // achievement yet (that left the card showing 0 achievement).
    const month = this.reportMonth(period);

    const whereBase = { clientId: user.clientId, outletCode: { in: outletCodes } };
    const none = <T,>(): Promise<T[]> => Promise.resolve([]);
    const [targetRows, achRows, allKpiRows] = await Promise.all([
      outletCodes.length
        ? this.prisma.outletTarget.findMany({ where: { ...whereBase, month }, select: { outletCode: true, targetValues: true } })
        : none<{ outletCode: string; targetValues: unknown }>(),
      outletCodes.length
        ? this.prisma.outletSalesRecord.findMany({ where: { ...whereBase, month }, select: { outletCode: true, kpiValues: true } })
        : none<{ outletCode: string; kpiValues: unknown }>(),
      this.prisma.kpiDef.findMany({
        where: { clientId: user.clientId },
        select: { code: true, label: true, unit: true, isPrimary: true, order: true, rollup: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      }),
    ]);
    // Achievement-only KPIs (KpiDef.achievementOnly) never surface on a sales card — their stored keys are
    // dropped below; a key with NO KpiDef still surfaces exactly as before.
    const hiddenCodes = achievementOnlyCodes(allKpiRows);
    const kpiRows = salesVisibleKpis(allKpiRows);

    // Per-outlet target/achieved maps — needed because the OUTLET_COUNT roll-up compares each
    // outlet's own target vs achieved, not just the tenant-wide sum.
    const targetByOutlet = new Map(targetRows.map((r) => [r.outletCode, (r.targetValues ?? {}) as Record<string, number>]));
    const achByOutlet    = new Map(achRows.map((r) => [r.outletCode, (r.kpiValues ?? {}) as Record<string, number>]));
    const allOutletCodes = new Set([...targetByOutlet.keys(), ...achByOutlet.keys()]);

    // Per-type KPI SET: when a concrete outletType is requested, the card shows only that type's KPI
    // set (shared/unscoped KPIs + KPIs whose APPLIES-TO scope admits the type) — else RLP's KPIs would
    // render over BSC outlets. When omitted / 'ALL', `kpisForScopeFilter` is a no-op (all KpiDefs) →
    // Deoleo byte-identical.
    const typeF = outletType && outletType !== 'ALL' ? outletType : null;
    const scopedKpis = kpisForScopeFilter(kpiRows, { outletType: typeF });
    const kpiMeta = new Map(scopedKpis.map((k) => [k.code, k]));
    const allowedCodes = new Set(scopedKpis.map((k) => k.code));
    // APPLIES-TO: a stored value whose (outlet, KPI) pair is OUT of the KPI's scope (incl. a legacy
    // single-outlet-type KPI) is excluded from every sum below — the same rule the team view, trade
    // comparison, leaderboard, partner/group views and points compute apply. `preds` is null for an
    // all-unscoped tenant (Deoleo) → the exact pre-scope loops.
    const preds = scopedKpiPredicates(kpiRows);
    const inScope = (oc: string, code: string): boolean => {
      const p = preds?.get(code);
      return !p || p(facets.get(oc) ?? {});
    };
    const codes = new Set<string>();
    // Restrict the KPI columns to the type's set ONLY when a type filter is active; with no filter,
    // keep the prior behaviour (any code present in the data surfaces, even one with no KpiDef).
    for (const [oc, tv] of targetByOutlet) for (const c of kpiCodeKeys(tv)) if (!hiddenCodes.has(c) && (!typeF || allowedCodes.has(c)) && inScope(oc, c)) codes.add(c);
    for (const [oc, kv] of achByOutlet) for (const c of kpiCodeKeys(kv)) if (!hiddenCodes.has(c) && (!typeF || allowedCodes.has(c)) && inScope(oc, c)) codes.add(c);

    const kpis = [...codes].map((code) => {
      const meta = kpiMeta.get(code);
      const rollup = meta?.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM';
      let target = 0;
      let achieved: number | null = 0;
      let untargetedAchieved: number | undefined;
      if (rollup === 'OUTLET_COUNT') {
        // Denominator = outlets that have a target for this KPI; numerator = those whose
        // achieved met/exceeded it. (The card then reads "X / Y outlets · Z%".)
        let hasCountData = false;
        for (const oc of allOutletCodes) {
          if (!inScope(oc, code)) continue;
          const t = Number(targetByOutlet.get(oc)?.[code]) || 0;
          if (t <= 0) continue;
          target += 1;
          const raw = achByOutlet.get(oc)?.[code];
          if (raw !== undefined && raw !== null) hasCountData = true;
          if (isTargetMet(Number(raw) || 0, t)) achieved += 1;
        }
        // No achievement imported for any targeted outlet → null ("no data"), not "0 outlets met" (round-6 #6).
        if (target > 0 && !hasCountData) achieved = null;
      } else {
        // SUM (owner 2026-11-27, same rule as the partner dashboard + group view): the "vs target" achieved
        // counts ONLY outlets that have a target (> 0) for this KPI — sales at an outlet WITHOUT that target
        // must not fill another outlet's target. Those sales are reported apart as `untargetedAchieved`. A KPI
        // NO outlet has a target for sums every outlet's sales (a plain "so far" figure). No outlet reported a
        // value at all → achieved = null ("No sales yet"), never a stated 0.
        let tA = 0, uA = 0, anyTargeted = false, hasT = false, hasU = false;
        for (const oc of allOutletCodes) {
          if (!inScope(oc, code)) continue;
          const t = Number(targetByOutlet.get(oc)?.[code]) || 0;
          const raw = achByOutlet.get(oc)?.[code];
          const has = raw !== undefined && raw !== null && Number.isFinite(Number(raw));
          const a = has ? Number(raw) : 0;
          if (t > 0) {
            anyTargeted = true;
            target += t;
            tA += a;
            hasT = hasT || has;
          } else {
            uA += a;
            hasU = hasU || has;
          }
        }
        if (anyTargeted) {
          achieved = hasT ? tA : null;
          if (hasU && uA !== 0) untargetedAchieved = uA;
        } else {
          achieved = hasT || hasU ? tA + uA : null;
        }
      }
      return {
        code,
        name: meta?.label ?? code,
        unit: meta?.unit ?? '',
        isPrimary: meta?.isPrimary ?? false,
        order: meta?.order ?? 0,
        rollup,
        target,
        achieved,
        ...(untargetedAchieved !== undefined ? { untargetedAchieved } : {}),
        pace: target > 0 && achieved !== null ? achieved / target : null,
      };
      // Configured KpiDef.order first; isPrimary + name as tiebreakers so tenants that never
      // set an order (all 0 — e.g. Deoleo) keep the prior primary-then-name order byte-identical.
    }).sort((a, b) => a.order - b.order || Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name));

    // 6-month trend on the primary KPI (else the first KPI) for the chart — roll-up-aware so an
    // OUTLET_COUNT primary KPI trends as "outlets achieved" (consistent with the hero card and the
    // KPI/Program trend filter), not a mislabeled cumulative sum. SUM primaries are byte-identical.
    const primaryKpi = kpis.find((k) => k.isPrimary) ?? kpis[0] ?? null;
    const trend = primaryKpi
      ? await this.buildKpiTrend(user.clientId, outletCodes, month, primaryKpi.code,
          primaryKpi.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM',
          this.trendScopeFilter(kpiRows, primaryKpi.code, facets))
      : [];

    // Targets + sales on LISTED outlets outside the population, per KPI (same KPI filters as the counted rows:
    // hidden / type set / APPLIES-TO scope) — stated on the card with the reasons, never counted.
    const excludedSummary = await this.excludedByKpi(user.clientId, excludedMap, month,
      (oc, c) => !hiddenCodes.has(c) && (!typeF || allowedCodes.has(c)) && inScope(oc, c));
    const excluded = [...excludedSummary.entries()].map(([code, e]) => {
      const meta = kpiMeta.get(code);
      const rollup: 'SUM' | 'OUTLET_COUNT' = meta?.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM';
      return {
        code, name: meta?.label ?? code, unit: meta?.unit ?? '', isPrimary: meta?.isPrimary ?? false, order: meta?.order ?? 0, rollup,
        // OUTLET_COUNT KPIs read in outlets (the card's own unit for them); SUM KPIs carry the summed amounts.
        target: rollup === 'OUTLET_COUNT' ? e.outlets : e.target,
        outlets: e.outlets,
        sales: rollup === 'OUTLET_COUNT' ? 0 : e.sales,
        salesOutlets: rollup === 'OUTLET_COUNT' ? 0 : e.salesOutlets,
        reasons: e.reasons,
      };
    }).sort((a, b) => a.order - b.order || Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name));

    return {
      period: outletCodes.length ? month : null,
      outletCount: outletCodes.length,
      kpis,
      trend,
      // Additive (2026-12-15): present only when some assigned outlet's target is NOT counted.
      ...(excluded.length ? { excluded } : {}),
    };
  }

  /**
   * GET /v1/sales/outlet-targets?period= — REAL per-outlet × per-KPI target vs
   * achievement for the caller's + DOWNLINE's outlets (the sales Outlets list page),
   * replacing the FE `resolveConfig(DEMO_*)` fake params + `targetPct:0`
   * back-computed numbers. Returns the KPI column set (KpiDef, primary-first) +
   * a per-outlet map keyed by outletCode. Downline- + tenant-scoped.
   */
  async getOutletTargets(user: JwtPayload, period?: string) {
    // DETAIL view — must list ALL assigned outlets (incl. PENDING / not-interested),
    // not just approved+active. Use the `all` code set (contrast getTargets, which
    // aggregates the hero-card KPI over the `active` set only).
    const { all: outletCodes, facets } = await this.subtreeOutletCodes(user);
    return this.readOutletTargets(user.clientId, outletCodes, period, facets);
  }

  /**
   * GET /v1/sales/team/:memberId/outlet-targets?period= — REAL per-outlet × per-KPI
   * target vs achievement for ONE team member's assigned outlets (the manager's
   * team-member drill-down), replacing the FE resolveConfig(DEMO_*) mock. Same shape
   * as getOutletTargets but scoped to the member's outlets, guarded by the hierarchy
   * IDOR check (the caller must be the member or an ancestor).
   */
  async getMemberOutletTargets(user: JwtPayload, memberId: string, period?: string) {
    await this.assertCanViewMember(user, memberId);
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: { salesUserId: memberId, unassignedAt: null, outletId: { not: null } },
      select: {
        outlet: {
          select: {
            outletCode: true,
            // APPLIES-TO facets for the per-cell KPI scope ("—" for an out-of-scope KPI).
            programName: true,
            programCategory: true,
            outletType: { select: { code: true } },
          },
        },
      },
    });
    const outletCodes = [...new Set(
      assignments.map((a) => a.outlet?.outletCode).filter((c): c is string => !!c),
    )];
    const facets = new Map<string, AppliesToOutletFacets>();
    for (const a of assignments) {
      const o = a.outlet;
      if (!o?.outletCode || facets.has(o.outletCode)) continue;
      facets.set(o.outletCode, {
        outletType: o.outletType?.code ?? null,
        program: o.programName ?? null,
        subProgram: o.programCategory ?? null,
      });
    }
    return this.readOutletTargets(user.clientId, outletCodes, period, facets);
  }

  /**
   * VISIBILITY pseudo-KPI on a campaign-scope tenant (switch on, or off with recorded campaign periods): the streams due
   * per outlet in `windowKey` — the SAME rule as the report's open window (VisibilityReportService.buildSlots):
   *   - STANDING: the outlet is in the standing universe (withoutCampaignScope) — skipped when the outlet scope is empty;
   *   - CAMPAIGN: (the window's month inside a campaign period) one per live membership of the month whose outlet is in
   *     the month's full universe;
   * plus the (outlet, stream) pairs with an APPROVED capture in the window. Chunked like the single-stream path.
   */
  private async loadVisibilityStreams(
    clientId: string,
    cfg: VisibilityConfigSettings,
    windowKey: string,
    outletIds: string[],
    into: VisibilityStreamStatus,
  ): Promise<void> {
    const month = windowKey.slice(0, 7);
    const campaignMonth = campaignRuleApplies(cfg, month);
    const addDue =(outletId: string, stream: string | null) => {
      const list = into.dueByOutlet.get(outletId) ?? [];
      if (!list.includes(stream)) list.push(stream);
      into.dueByOutlet.set(outletId, list);
    };
    for (let i = 0; i < outletIds.length; i += 5000) {
      const part = outletIds.slice(i, i + 5000);
      if ((cfg.outletScope ?? []).length > 0) {
        const rows = await this.prisma.outlet.findMany({
          where: { AND: [{ id: { in: part } }, visibilityUniverseWhere(clientId, withoutCampaignScope(cfg))] },
          select: { id: true },
        });
        for (const r of rows) addDue(r.id, null);
      }
      if (campaignMonth) {
        // DUE memberships (owner 2027-01-02: captured-only in a switch-off month); outlet clauses AND-ed.
        const due = visibilityCampaignDueMembershipWhere(cfg, month);
        const ms = await this.prisma.visibilityCampaignOutlet.findMany({
          where: {
            clientId,
            ...due,
            outletId: { in: part },
            outlet: due.outlet
              ? { AND: [due.outlet as Prisma.OutletWhereInput, visibilityUniverseWhere(clientId, cfg, { month })] }
              : visibilityUniverseWhere(clientId, cfg, { month }),
          },
          select: { outletId: true, campaignId: true },
        });
        for (const m of ms) addDue(m.outletId, m.campaignId);
      }
      const caps = await this.prisma.visibilityCapture.findMany({
        where: { clientId, windowKey, status: 'APPROVED', outletId: { in: part } },
        select: { outletId: true, campaignId: true },
      });
      for (const c of caps) into.approved.add(`${c.outletId}|${c.campaignId ?? ''}`);
    }
  }

  /**
   * The reporting month a target/achievement view defaults to when the caller names
   * none: the CURRENT calendar month (server-clock `YYYY-MM`, same basis as the FE's
   * CURRENT_MONTH and the upload month-lock `currentMonthKey`). Owner decision
   * 2026-06-25: the dashboard "Target Achievement" card always reflects the current
   * month — NOT whatever month happens to have the most/least data. (A target uploaded
   * for a future month no longer hijacks the card and shows 0 achievement.)
   */
  private reportMonth(period?: string): string {
    return period ?? currentMonthKey();
  }

  /**
   * The calendar month immediately before `month` (YYYY-MM) as a YYYY-MM string.
   * Pure string math — parses the YYYY-MM and subtracts one, rolling Jan→Dec of
   * the prior year. Deliberately does NOT call `new Date()` argless so the result
   * is a pure function of its input (used for the leaderboard's prev-month diff).
   * e.g. '2026-01' → '2025-12', '2026-06' → '2026-05'.
   */
  private previousMonthKey(month: string): string {
    const [y, m] = month.split('-').map(Number);
    const prevM = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? y - 1 : y;
    return `${prevY}-${String(prevM).padStart(2, '0')}`;
  }

  /**
   * Shared per-outlet target/achievement read for a fixed set of outlet codes.
   * Resolves the month (caller's period, else the current calendar month), joins
   * OutletTarget.targetValues ⋈ OutletSalesRecord.kpiValues ⋈ KpiDef, and returns
   * { period, kpiColumns (primary-first), rows keyed by outletCode }.
   */
  private async readOutletTargets(
    clientId: string,
    outletCodes: string[],
    period?: string,
    facets?: Map<string, AppliesToOutletFacets>,
  ) {
    if (outletCodes.length === 0) return { period: null, kpiColumns: [], rows: [] };

    const month = this.reportMonth(period);

    const whereBase = { clientId, outletCode: { in: outletCodes }, month };
    const [targetRows, achRows, allKpiRows] = await Promise.all([
      this.prisma.outletTarget.findMany({ where: whereBase, select: { outletCode: true, targetValues: true } }),
      this.prisma.outletSalesRecord.findMany({ where: whereBase, select: { outletCode: true, kpiValues: true } }),
      this.prisma.kpiDef.findMany({
        where: { clientId },
        select: { code: true, label: true, unit: true, isPrimary: true, order: true, rollup: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      }),
    ]);
    // Achievement-only KPIs: no column and no cell on the sales outlet tables (owner 2026-11-27).
    const hiddenCodes = achievementOnlyCodes(allKpiRows);
    const kpiRows = salesVisibleKpis(allKpiRows);
    // D6 multi-outlet table: an (outlet, KPI) cell where the KPI is out of the outlet's scope is "—"
    // (all-null). Unscoped KPIs have no predicate → every cell is read exactly as before.
    const kpiPred = new Map(kpiRows.map((k) => [k.code, kpiOutletPredicate(k)] as const));

    const tIdx = new Map(targetRows.map((r) => [r.outletCode, (r.targetValues ?? {}) as Record<string, number>]));
    const aIdx = new Map(achRows.map((r) => [r.outletCode, (r.kpiValues ?? {}) as Record<string, number>]));

    const kpiColumns = kpiRows
      .map((k) => ({ code: k.code, name: k.label, unit: k.unit, isPrimary: k.isPrimary, order: k.order, rollup: k.rollup }))
      // Configured order first; isPrimary + name as tiebreakers (unset order 0 → prior behavior).
      .sort((a, b) => a.order - b.order || Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name));

    const rows = outletCodes.map((code) => {
      const tv = tIdx.get(code) ?? {};
      const kv = aIdx.get(code) ?? {};
      const kpis: Record<string, { target: number | null; achieved: number | null; pace: number | null }> = {};
      for (const c of new Set([...kpiCodeKeys(tv), ...kpiCodeKeys(kv)])) {
        if (hiddenCodes.has(c)) continue;
        const pred = kpiPred.get(c);
        if (pred && !pred(facets?.get(code) ?? {})) {
          kpis[c] = { target: null, achieved: null, pace: null }; // KPI not applicable → "—"
          continue;
        }
        const target = Object.prototype.hasOwnProperty.call(tv, c) ? (Number(tv[c]) || 0) : null;
        const achieved = Object.prototype.hasOwnProperty.call(kv, c) ? (Number(kv[c]) || 0) : null;
        const pace = target !== null && target !== 0 && achieved !== null ? achieved / target : null;
        kpis[c] = { target, achieved, pace };
      }
      return { outletCode: code, kpis };
    });

    return { period: month, kpiColumns, rows };
  }

  /** The 6 month keys ending at `latestMonth` (YYYY-MM), oldest first. */
  private monthsEndingAt(latestMonth: string): string[] {
    const [y, m] = latestMonth.split('-').map(Number);
    const months: string[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(y, (m - 1) - i, 1));
      months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    return months;
  }

  /** An empty 6-month trend (no outlets in scope / no program match): target 0, achieved null (no sales data
   *  — never a stated 0; round-5 #6). */
  private emptyTrend(latestMonth: string) {
    return this.monthsEndingAt(latestMonth).map((month) => ({ month, target: 0, achieved: null as number | null }));
  }

  /**
   * Roll-up-aware 6-month trend for ONE KPI over a fixed outlet set:
   *   SUM          → sum of target/achieved across the outlets per month.
   *   OUTLET_COUNT → per month, target = # outlets with a target>0 for the KPI, achieved = # of
   *                  those whose achieved met/exceeded it ("outlets achieved" series).
   * getTargets' primary-KPI trend routes through this too; the SUM path is numerically identical
   * to the previous sum-only helper, so SUM-primary tenants are byte-identical.
   */
  /**
   * APPLIES-TO: the outlet filter for a KPI trend — `undefined` when the KPI is unscoped (trend reads
   * every outlet exactly as before), else "is the KPI in scope for this outletCode?" over `facets`.
   */
  private trendScopeFilter(
    kpiRows: ReadonlyArray<Parameters<typeof kpiOutletPredicate>[0] & { code: string }>,
    kpiCode: string,
    facets: Map<string, AppliesToOutletFacets>,
  ): ((outletCode: string) => boolean) | undefined {
    const p = kpiOutletPredicate(kpiRows.find((k) => k.code === kpiCode));
    if (!p) return undefined;
    return (oc) => p(facets.get(oc) ?? {});
  }

  private async buildKpiTrend(
    clientId: string, outletCodes: string[], latestMonth: string,
    kpiCode: string, rollup: 'SUM' | 'OUTLET_COUNT',
    outletInScope?: (outletCode: string) => boolean,
  ) {
    const months = this.monthsEndingAt(latestMonth);
    const where = { clientId, outletCode: { in: outletCodes }, month: { in: months } };
    const [tAll, aAll] = await Promise.all([
      this.prisma.outletTarget.findMany({ where, select: { outletCode: true, month: true, targetValues: true } }),
      this.prisma.outletSalesRecord.findMany({ where, select: { outletCode: true, month: true, kpiValues: true } }),
    ]);
    // Out-of-scope (outlet, KPI) values never enter the trend (unscoped KPI → no filter).
    const tRows = outletInScope ? tAll.filter((r) => outletInScope(r.outletCode)) : tAll;
    const aRows = outletInScope ? aAll.filter((r) => outletInScope(r.outletCode)) : aAll;
    const valOf = (obj: unknown, code: string) => Number(((obj ?? {}) as Record<string, number>)[code]) || 0;

    if (rollup === 'OUTLET_COUNT') {
      return months.map((mo) => {
        const tByOutlet = new Map<string, number>();
        for (const r of tRows) {
          if (r.month !== mo) continue;
          const t = valOf(r.targetValues, kpiCode);
          if (t > 0) tByOutlet.set(r.outletCode, t);
        }
        const aByOutlet = new Map<string, number>();
        for (const r of aRows) {
          if (r.month !== mo) continue;
          const raw = ((r.kpiValues ?? {}) as Record<string, unknown>)[kpiCode];
          if (raw === undefined || raw === null) continue; // no value for this KPI → "no data", not 0
          aByOutlet.set(r.outletCode, valOf(r.kpiValues, kpiCode));
        }
        let target = 0;
        let achieved: number | null = 0;
        let hasData = false;
        for (const [oc, t] of tByOutlet) {
          target += 1;
          if (aByOutlet.has(oc)) hasData = true;
          if (isTargetMet(aByOutlet.get(oc) ?? 0, t)) achieved += 1;
        }
        // No data imported for any targeted outlet → null, never "0 outlets met" (round-6 #6).
        if (target > 0 && !hasData) achieved = null;
        return { month: mo, target, achieved };
      });
    }

    // SUM (owner 2026-11-27, same rule as getTargets): achieved counts ONLY outlets with a target (> 0) for
    // the KPI that month; a month in which NO outlet has a target sums every outlet's sales ("so far").
    return months.map((mo) => {
      const targeted = new Set<string>();
      let target = 0;
      for (const r of tRows) {
        if (r.month !== mo) continue;
        const t = valOf(r.targetValues, kpiCode);
        target += t;
        if (t > 0) targeted.add(r.outletCode);
      }
      // No counted outlet reported a value this month → achieved = null ("No sales yet", never a stated 0).
      let achieved: number | null = null;
      for (const r of aRows) {
        if (r.month !== mo) continue;
        if (!(targeted.size === 0 || targeted.has(r.outletCode))) continue;
        const raw = ((r.kpiValues ?? {}) as Record<string, unknown>)[kpiCode];
        if (raw === undefined || raw === null || !Number.isFinite(Number(raw))) continue;
        achieved = (achieved ?? 0) + Number(raw);
      }
      return { month: mo, target, achieved };
    });
  }

  /**
   * GET /v1/sales/target-trend?kpi=&program=&outlet= — the "Target vs. Achievement" chart
   * series for a chosen KPI (default = primary).
   *   • No `outlet`  → dashboard view: the caller's ACTIVE subtree outlets, optionally restricted
   *     to a `program`, ROLL-UP aware (OUTLET_COUNT → # outlets that met target per month).
   *   • With `outlet` → outlet-detail view: a SINGLE outlet's RAW monthly target vs achieved
   *     (always SUM — a one-outlet "0/1" count is meaningless and must match the detail card's
   *     raw cells); `program` is ignored, and the outlet must be within the caller's reach.
   * `outletType` (optional) scopes the DASHBOARD (aggregate) view to one Outlet.outletType.code for
   * the RLP/BSC toggle; it is IGNORED in the single-outlet view (like `program`). Omitted → no type
   * filter → byte-identical to today (Deoleo unchanged). Tenant-scoped.
   */
  async getTargetTrend(
    user: JwtPayload,
    kpi?: string,
    program?: string,
    outlet?: string,
    outletType?: string,
  ) {
    const month = this.reportMonth();
    // Achievement-only KPIs are never trended on a sales chart (a request for one → the default KPI).
    const kpiRows = salesVisibleKpis(await this.prisma.kpiDef.findMany({
      where: { clientId: user.clientId },
      select: { code: true, label: true, unit: true, isPrimary: true, order: true, rollup: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
    }));
    // A single-outlet view is a RAW per-outlet series → force SUM (and ignore program + outletType).
    const singleOutlet = !!outlet;
    // Per-type/program KPI SET for the DASHBOARD view: trend only a KPI applicable to the requested
    // outlet type AND program (APPLIES-TO D7; unscoped KPIs always ride along). Single-outlet ignores
    // the toggles; omitted/'ALL' → all KpiDefs (byte-identical).
    const typeF = !singleOutlet && outletType && outletType !== 'ALL' ? outletType : null;
    const progF = !singleOutlet && program && program !== 'ALL' ? program : null;
    // Apply the outletType filter to the aggregate (dashboard) scope only; a single-outlet view
    // authorizes against the FULL subtree, so leave it unfiltered there (byte-identical to today).
    // (Loaded before the KPI pick — the single-outlet view needs the outlet's facets for D6.)
    const { all, approvedActive, excluded: excludedMap, facets } = await this.subtreeOutletCodes(user, singleOutlet ? undefined : outletType);
    let scopedKpis = kpisForScopeFilter(kpiRows, { outletType: typeF, program: progF });
    if (singleOutlet && all.includes(outlet!)) {
      // D6 single-outlet view: only the KPIs in THIS outlet's scope; the default falls back to the
      // outlet's first in-scope KPI. Unscoped KPIs always apply → unchanged for unscoped tenants.
      const f = facets.get(outlet!) ?? {};
      scopedKpis = scopedKpis.filter((k) => {
        const p = kpiOutletPredicate(k);
        return !p || p(f);
      });
    }
    const byCode = new Map(scopedKpis.map((k) => [k.code, k]));
    // Default KPI = primary, else the first by configured order — same basis as getTargets.
    const ordered = [...scopedKpis].sort(
      (a, b) => a.order - b.order || Number(b.isPrimary) - Number(a.isPrimary) || a.label.localeCompare(b.label),
    );
    const meta = (kpi && byCode.get(kpi)) || ordered.find((k) => k.isPrimary) || ordered[0] || null;
    const rollup: 'SUM' | 'OUTLET_COUNT' =
      singleOutlet ? 'SUM' : meta?.rollup === 'OUTLET_COUNT' ? 'OUTLET_COUNT' : 'SUM';
    const base = { kpiCode: meta?.code ?? null, kpiName: meta?.label ?? null, unit: meta?.unit ?? '', rollup };

    if (!meta) return { ...base, trend: this.emptyTrend(month) };

    let outletCodes: string[];
    if (singleOutlet) {
      // Authorize a single outlet against the caller's FULL assigned subtree (incl. pending /
      // non-approved outlets). The detail-page Target Achievement card shows targets for those
      // outlets too (it reads the all-scope outlet-targets), so the trend beneath it must use the
      // SAME scope — else an under-review outlet shows an empty trend under a card of real numbers.
      if (!all.includes(outlet!)) return { ...base, trend: this.emptyTrend(month) };
      outletCodes = [outlet!];
    } else {
      // Aggregate (dashboard): KYC-approved + ACTIVE + listed outlets only (owner 2026-12-15) — the SAME set as
      // the Target Achievement card and My Team (was isActive only). The CURRENT month's targets + sales on LISTED
      // outlets outside that set are returned apart (`excluded`, with reasons) so the card states them — and, when
      // nothing is counted, explains why instead of an empty chart. History uses each outlet's CURRENT status.
      const meta0 = meta;
      const pred = kpiOutletPredicate(meta0);
      const exSummary = await this.excludedByKpi(user.clientId, excludedMap, month, (oc, c) => {
        if (c !== meta0.code) return false;
        const f = facets.get(oc) ?? {};
        if (program && f.program !== program) return false;
        return !pred || pred(f);
      });
      const ex = exSummary.get(meta0.code);
      const excludedOut = ex
        ? {
            excluded: rollup === 'OUTLET_COUNT'
              ? { ...ex, target: ex.outlets, sales: 0, salesOutlets: 0 }
              : ex,
          }
        : {};
      if (approvedActive.length === 0) return { ...base, outletCount: 0, ...excludedOut, trend: this.emptyTrend(month) };
      outletCodes = approvedActive;
      if (program) {
        // Restrict to a program when one is named (empty match → all-zero trend).
        const outlets = await this.prisma.outlet.findMany({
          where: { clientId: user.clientId, outletCode: { in: approvedActive }, programName: program, deletedAt: null },
          select: { outletCode: true },
        });
        outletCodes = outlets.map((o) => o.outletCode);
        if (outletCodes.length === 0) return { ...base, outletCount: 0, ...excludedOut, trend: this.emptyTrend(month) };
      }
      const trendAgg = await this.buildKpiTrend(
        user.clientId, outletCodes, month, meta.code, rollup, this.trendScopeFilter(kpiRows, meta.code, facets),
      );
      return { ...base, outletCount: outletCodes.length, ...excludedOut, trend: trendAgg };
    }

    const trend = await this.buildKpiTrend(
      user.clientId, outletCodes, month, meta.code, rollup, this.trendScopeFilter(kpiRows, meta.code, facets),
    );
    return { ...base, trend };
  }

  /**
   * GET /v1/sales/leaderboard?scope=&period= — ranks the CALLER against their
   * same-level peers (same hierarchyLevelId), each scored by their OWN team
   * (subtree) PRIMARY-KPI achievement. Scope widens the peer net:
   *   rm       = peers under the caller's reporting manager (same reportingToId).
   *   state    = same level AND same region as the caller.
   *   national = same level, whole tenant.
   * Population is restricted to active (isActive, deletedAt null) sales users at
   * the caller's level. Entries are returned sorted best-first (achievementPct
   * desc, tie-break activeOutlets desc then name asc); the FE ranks by order.
   * `change` = prevRank − currRank (+ve = moved up); 0 when the candidate had no
   * prior-month target data. EVERYTHING is tenant-scoped by user.clientId.
   */
  async getLeaderboard(
    user: JwtPayload,
    scope?: string, // the SELECTED tab id (an ancestor SalesUser id, or 'national'); resolved below
    period?: string,
  ): Promise<LeaderboardResult> {
    // ── 1. Resolve the caller's own SalesUser (tenant-scoped). ─────────────────
    const caller = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, user: { clientId: user.clientId }, deletedAt: null },
      select: { id: true, userId: true, reportingToId: true, hierarchyLevelId: true, region: true },
    });
    if (!caller) return { tabs: [], selectedTabId: '', entries: [] };

    // Sanitise the user-supplied period: only a well-formed YYYY-MM (months 01-12)
    // is honoured; anything else falls back to the current month. Prevents a garbage
    // ?period= from flowing into the month math and silently zeroing the whole board.
    const safePeriod =
      period && /^\d{4}-(0[1-9]|1[0-2])$/.test(period) ? period : undefined;

    // ── 3. Load the tenant's sales users once (id,userId,reportingToId,level,
    //       region,zone,isActive,deletedAt,name). The EDGE set (subtree roll-up)
    //       spans ALL non-deleted users so a subtree rolls up correctly even
    //       through inactive intermediate nodes; the POPULATION is the active
    //       same-level peers per scope. ───────────────────────────────────────
    // G3: the read INCLUDES soft-deleted users (with deletedAt) so every walk below passes THROUGH a
    // resigned manager: subtree roll-ups reach the ISRs under a deleted SO, the ancestor tabs skip the
    // deleted SO (an ISR under a deleted SO still gets their ASM's tab). Deleted users are never in the
    // population or a tab.
    const tenantUsers = await this.prisma.salesUser.findMany({
      where: { clientId: user.clientId },
      select: {
        id: true,
        userId: true,
        reportingToId: true,
        hierarchyLevelId: true,
        region: true,
        zone: true,
        isActive: true,
        deletedAt: true,
        // phone + status only to recognise a VACANT position's placeholder login (never displayed).
        user: { select: { name: true, phone: true, status: true } },
      },
    });
    const everyone = Array.isArray(tenantUsers) ? tenantUsers : [];
    // Live users only — the population, assignments and every displayed name come from here.
    const allUsers = everyone.filter((u) => u.deletedAt == null);

    const edges = everyone.map((u) => ({ id: u.id, reportingToId: u.reportingToId, deletedAt: u.deletedAt ?? null }));
    const usersById = new Map(everyone.map((u) => [u.id, u]));

    // "Reports to" = the rep's DIRECT manager's name (owner 2026-12-16; replaced the territory line, which showed
    // the nearest ZNM's name — the same for every row in a tab). A soft-DELETED manager is walked past to the next
    // live one (G3 — same as the tabs); a VACANT position (placeholder login) or an INACTIVE manager → '' (the FE
    // hides the line — never "(vacant) CODE"); no manager → ''. Cycle-safe via `seen`.
    const reportsToName = (startId: string): string => {
      const seen = new Set<string>();
      let curId: string | null = usersById.get(startId)?.reportingToId ?? null;
      while (curId && !seen.has(curId)) {
        seen.add(curId);
        const m = usersById.get(curId);
        if (!m) return '';
        if (m.deletedAt != null) { curId = m.reportingToId; continue; }
        // N5 (2026-12-22): the SAME vacant-login rule as the approver walks (not ACTIVE / no real phone / vacant name —
        // covers the 2026-12-21 "named Vacant" rule and the placeholder login).
        if (!m.isActive || isVacantLogin(m.user)) return '';
        return m.user.name?.trim() ?? '';
      }
      return '';
    };

    // ── TABS: the caller's reporting chain, up to MAX_LEADERBOARD_LEVELS managers up. Each tab ranks
    //    the caller's SAME-LEVEL peers within that ancestor's sub-tree. A caller with NO manager
    //    (top of the chain) gets a single nationwide tab of their own-level peers. Tab labels are the
    //    ancestor's name, falling back to their hierarchy-level name when the name is blank. ───────
    const levels = await this.prisma.salesHierarchyLevel.findMany({
      where: { clientId: user.clientId },
      select: { id: true, name: true },
    });
    const levelNameById = new Map(levels.map((l) => [l.id, l.name]));

    const ancestors: LeaderboardTab[] = [];
    {
      // Walk UP reportingToId from the caller, up to MAX_LEADERBOARD_LEVELS. A `seen` set breaks on a
      // cyclic reporting chain (parity with isSelfOrDescendant/firstActiveApproverId); the hop cap is a
      // belt-and-braces second bound.
      const seen = new Set<string>();
      let curId: string | null = caller.reportingToId;
      for (let hops = 0; curId && ancestors.length < MAX_LEADERBOARD_LEVELS && hops <= everyone.length; hops++) {
        if (seen.has(curId)) break;
        seen.add(curId);
        const a = usersById.get(curId);
        if (!a) break;
        // G3: a deleted manager is never a tab — walk past them to the next manager up.
        if (a.deletedAt != null) {
          curId = a.reportingToId;
          continue;
        }
        ancestors.push({
          id: a.id,
          // A vacant ancestor's tab reads its level name ("ZNM"), never "Vacant" / "(vacant) CODE" (2026-12-21).
          name: (isVacantDisplayName(a.user.name) || isVacantPlaceholderUser(a.user) ? '' : a.user.name?.trim())
            || levelNameById.get(a.hierarchyLevelId) || 'Manager',
        });
        curId = a.reportingToId;
      }
    }
    const tabs: LeaderboardTab[] =
      ancestors.length > 0
        ? ancestors
        : [{ id: NATIONAL_LEADERBOARD_TAB, name: levelNameById.get(caller.hierarchyLevelId) || 'National' }];
    // Resolve the selected tab: the ?scope= id only if it names one of the CALLER'S OWN tabs (so a
    // forged id can never rank outside the caller's chain); else default to the first (immediate mgr).
    const selectedTabId = tabs.some((t) => t.id === scope) ? (scope as string) : tabs[0].id;

    // Population: active, at the caller's level, WITHIN the selected ancestor's sub-tree (or the whole
    // tenant for the national-head tab). descendantSalesUserIds walks DOWN only, so the cohort is
    // strictly that ancestor's downline — a caller can never rank against users outside their chain.
    const inSelectedScope: (salesUserId: string) => boolean =
      selectedTabId === NATIONAL_LEADERBOARD_TAB
        ? () => true
        : ((sub) => (id: string) => sub.has(id))(descendantSalesUserIds(selectedTabId, edges));
    const population = allUsers.filter(
      (u) =>
        u.isActive &&
        u.hierarchyLevelId === caller.hierarchyLevelId &&
        inSelectedScope(u.id),
    );
    if (population.length === 0) return { tabs, selectedTabId, entries: [] };

    // ── 4. Load active assignments once → salesUserId → [outletCode]. ─────────
    // KPI ranking counts the "team sales vs target" population ONLY (owner 2026-12-15, platform-wide —
    // isSalesTargetOutlet: canonical payable owner + Outlet.isActive + listed; was isActive only). Other outlets
    // carry target/achievement rows (upload-relaxation) but the leaderboard's achievementPct / rank /
    // activeOutlets must exclude them, so DROP them from the per-user code map that feeds sumSubtree / pctFor /
    // subtreeOutletCount.
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: {
        salesUserId: { in: allUsers.map((u) => u.id) },
        unassignedAt: null,
        outletId: { not: null },
      },
      select: {
        salesUserId: true,
        outlet: {
          select: {
            outletCode: true,
            isActive: true,
            deletedAt: true,
            kycIntent: true,
            partner: SALES_TARGET_PARTNER_SELECT.partner,
            // APPLIES-TO facets — read only to skip outlets where the primary is out of scope.
            programName: true,
            programCategory: true,
            outletType: { select: { code: true } },
          },
        },
      },
    });

    // ── 5. The primary KPI (isPrimary, else the first KpiDef). ────────────────
    // orderBy code so the pick is DETERMINISTIC even if a tenant mis-configures
    // more than one isPrimary KpiDef (otherwise `find` would depend on row order).
    // Achievement-only KPIs are never the leaderboard primary (salesVisibleKpis — owner 2026-11-27).
    const kpiDefs = salesVisibleKpis(await this.prisma.kpiDef.findMany({
      where: { clientId: user.clientId },
      select: { code: true, isPrimary: true, achievementOnly: true, ...KPI_SCOPE_SELECT },
      orderBy: { code: 'asc' },
    }));
    const primaryDef = kpiDefs.find((k) => k.isPrimary) ?? kpiDefs[0];
    const primaryCode = primaryDef?.code ?? null;
    // APPLIES-TO D7: the leaderboard keeps the TENANT primary but skips outlets where it is out of
    // scope from the target/achieved sums (activeOutlets still counts every approved+active outlet).
    // Unscoped primary → undefined → nothing skipped (byte-identical).
    const primaryInScope = kpiOutletPredicate(primaryDef);

    const outletCodesByUser = new Map<string, string[]>();
    // Same per-user codes, restricted to outlets where the primary is in scope (the score sums).
    const scoredCodesByUser = primaryInScope ? new Map<string, string[]>() : outletCodesByUser;
    for (const a of assignments) {
      const code = a.outlet?.outletCode;
      if (!code) continue;
      if (!a.outlet || !isSalesTargetOutlet(a.outlet, user.clientId)) continue; // KPI set = KYC-approved + active (+ listed) only
      const arr = outletCodesByUser.get(a.salesUserId) ?? [];
      arr.push(code);
      outletCodesByUser.set(a.salesUserId, arr);
      if (
        primaryInScope &&
        primaryInScope({
          outletType: a.outlet.outletType?.code,
          program: a.outlet.programName,
          subProgram: a.outlet.programCategory,
        })
      ) {
        const s = scoredCodesByUser.get(a.salesUserId) ?? [];
        s.push(code);
        scoredCodesByUser.set(a.salesUserId, s);
      }
    }

    // ── 6. Both months' primary target/achieved per outletCode. ───────────────
    const currMonth = this.reportMonth(safePeriod);
    const prevMonth = this.previousMonthKey(currMonth);
    const [currTargets, currAch] = await this.primaryMapsForMonth(user.clientId, currMonth, primaryCode);
    const [prevTargets, prevAch] = await this.primaryMapsForMonth(user.clientId, prevMonth, primaryCode);

    // Subtree sum of a per-outletCode map for one candidate.
    const sumSubtree = (candidateId: string, map: Map<string, number>): number => {
      const subtreeIds = descendantSalesUserIds(candidateId, edges);
      let total = 0;
      for (const sid of subtreeIds) {
        for (const code of scoredCodesByUser.get(sid) ?? []) total += map.get(code) ?? 0;
      }
      return total;
    };

    // Distinct active-assignment outletCodes in a candidate's subtree.
    const subtreeOutletCount = (candidateId: string): number => {
      const subtreeIds = descendantSalesUserIds(candidateId, edges);
      const codes = new Set<string>();
      for (const sid of subtreeIds) {
        for (const code of outletCodesByUser.get(sid) ?? []) codes.add(code);
      }
      return codes.size;
    };

    // Achievement summed over TARGETED outlets only (an outlet with a target > 0 for the primary KPI) —
    // sales at an outlet without that target never fill another outlet's target (owner 2026-11-27, same rule
    // as getTargets). `ratio` = the EXACT achieved ÷ target (ranking sorts on it, so 99.9% never ties 99.0%);
    // `pct` = floor(100 × ratio), never below 0 (display). 0 / no target when the target sum is 0 (never /0).
    const pctFor = (
      candidateId: string,
      targets: Map<string, number>,
      ach: Map<string, number>,
    ): { pct: number | null; ratio: number; hasTarget: boolean; status: LeaderboardStatus } => {
      // round-7 #3: no target → pct null + NO_TARGET; targets but no data imported → pct null + NO_DATA. Both
      // rank LAST (ratio −∞) and render neutral ("—" / "No sales yet") — never a stated 0%.
      const sumTarget = sumSubtree(candidateId, targets);
      if (sumTarget === 0) return { pct: null, ratio: Number.NEGATIVE_INFINITY, hasTarget: false, status: 'NO_TARGET' };
      const subtreeIds = descendantSalesUserIds(candidateId, edges);
      let sumAchieved = 0;
      let hasData = false;
      for (const sid of subtreeIds) {
        for (const code of scoredCodesByUser.get(sid) ?? []) {
          if ((targets.get(code) ?? 0) > 0) {
            if (ach.has(code)) hasData = true;
            sumAchieved += ach.get(code) ?? 0;
          }
        }
      }
      if (!hasData) return { pct: null, ratio: Number.NEGATIVE_INFINITY, hasTarget: true, status: 'NO_DATA' };
      const ratio = snap6(sumAchieved) / snap6(sumTarget);
      return { pct: flooredTargetPct(sumAchieved, sumTarget), ratio, hasTarget: true, status: 'OK' };
    };

    // ── 7. Build current + previous rankings over the SAME population. ────────
    type Computed = {
      userId: string;
      name: string;
      reportsTo: string;
      achievementPct: number | null;
      status: LeaderboardStatus;
      /** Exact ratios — the SORT keys (display stays floored). */
      currRatio: number;
      prevRatio: number;
      activeOutlets: number;
      hadPrevTarget: boolean;
      prevPct: number | null;
      isMe: boolean;
    };

    const computed: Computed[] = population.map((c) => {
      const curr = pctFor(c.id, currTargets, currAch);
      const prev = pctFor(c.id, prevTargets, prevAch);
      return {
        userId: c.userId,
        name: c.user.name,
        reportsTo: reportsToName(c.id),
        achievementPct: curr.pct,
        status: curr.status,
        currRatio: curr.ratio,
        prevRatio: prev.ratio,
        activeOutlets: subtreeOutletCount(c.id),
        hadPrevTarget: prev.hasTarget,
        prevPct: prev.pct,
        isMe: c.userId === user.sub,
      };
    });

    // Ranking comparator (shared by both months): EXACT achievement ratio desc (re-audit #9 — never the
    // floored display %),
    // tie-break activeOutlets desc, then name asc.
    // Ratios may be −∞ (nothing to score) — compare explicitly so two −∞ never yield NaN; those rank last.
    const byScore = (a: { pct: number; activeOutlets: number; name: string }, b: typeof a) =>
      (a.pct === b.pct ? 0 : b.pct > a.pct ? 1 : -1) || b.activeOutlets - a.activeOutlets || a.name.localeCompare(b.name);

    // Current-month rank: 1-based position in the sorted population.
    const currentSorted = [...computed].sort((a, b) =>
      byScore(
        { pct: a.currRatio, activeOutlets: a.activeOutlets, name: a.name },
        { pct: b.currRatio, activeOutlets: b.activeOutlets, name: b.name },
      ),
    );
    const currRankByUser = new Map<string, number>();
    currentSorted.forEach((c, i) => currRankByUser.set(c.userId, i + 1));

    // Previous-month rank: SAME population, ranked on each candidate's prev-month
    // achievement (and the SAME current activeOutlets tie-break — population is
    // identical, only the score changes).
    const previousSorted = [...computed].sort((a, b) =>
      byScore(
        { pct: a.prevRatio, activeOutlets: a.activeOutlets, name: a.name },
        { pct: b.prevRatio, activeOutlets: b.activeOutlets, name: b.name },
      ),
    );
    const prevRankByUser = new Map<string, number>();
    previousSorted.forEach((c, i) => prevRankByUser.set(c.userId, i + 1));

    // ── 8. Map to SalesEntry[], already sorted best-first, with `change`. ─────
    const entries: SalesEntry[] = currentSorted.map((c, i) => {
      const currRank = currRankByUser.get(c.userId)!;
      // No prior-month target data in the subtree → change = 0.
      // No rank change unless BOTH months were scored (round-8 #7): last month NO_TARGET / NO_DATA → change 0.
      const change = c.hadPrevTarget && c.prevPct !== null && c.achievementPct !== null
        ? prevRankByUser.get(c.userId)! - currRank : 0;
      const above = i > 0 ? currentSorted[i - 1] : null;
      // Exact gap in % points, ceil to 0.1 (snapped so binary noise never adds a phantom 0.1); tied → null.
      // Only between two SCORED reps (a no-target / no-data rep has no meaningful gap — round-7 #3).
      const scored = !!above && Number.isFinite(above.currRatio) && Number.isFinite(c.currRatio);
      const rawGap = scored ? snap6((above!.currRatio - c.currRatio) * 100) : 0;
      const gapToNextPct = c.isMe && above && rawGap > 0 ? Math.ceil(snap6(rawGap * 10)) / 10 : c.isMe ? null : undefined;
      return {
        userId: c.userId,
        name: c.name,
        reportsTo: c.reportsTo,
        achievementPct: c.achievementPct,
        status: c.status,
        activeOutlets: c.activeOutlets,
        change,
        isMe: c.isMe,
        ...(gapToNextPct !== undefined ? { gapToNextPct } : {}),
      };
    });

    return { tabs, selectedTabId, entries };
  }

  /**
   * For one month, returns [targetByOutletCode, achievedByOutletCode] maps for
   * the PRIMARY KPI only, tenant-scoped. Mirrors the getTargets join
   * (OutletTarget.targetValues ⋈ OutletSalesRecord.kpiValues, summed per
   * outletCode for the primary code via kpiCodeKeys). Returns empty maps when
   * there is no primary KPI configured.
   */
  private async primaryMapsForMonth(
    clientId: string,
    month: string,
    primaryCode: string | null,
  ): Promise<[Map<string, number>, Map<string, number>]> {
    if (!primaryCode) return [new Map(), new Map()];
    const [targetRows, achRows] = await Promise.all([
      this.prisma.outletTarget.findMany({
        where: { clientId, month },
        select: { outletCode: true, targetValues: true },
      }),
      this.prisma.outletSalesRecord.findMany({
        where: { clientId, month },
        select: { outletCode: true, kpiValues: true },
      }),
    ]);

    // Sum the primary KPI per outletCode (kpiCodeKeys filters the reserved
    // __names key; only count the primary code present on the row).
    const primaryOf = (v: unknown): number => {
      const obj = (v ?? {}) as Record<string, number>;
      if (!kpiCodeKeys(obj).includes(primaryCode)) return 0;
      return Number(obj[primaryCode]) || 0;
    };
    // Only rows that CARRY the KPI enter the map, so `map.has(code)` means "data was imported" (round-6 #6:
    // "0 outlets met" vs "no data" are distinguishable). Sums are unchanged (an absent KPI contributed 0).
    const accumulate = (rows: { outletCode: string; v: unknown }[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const r of rows) {
        if (!kpiCodeKeys((r.v ?? {}) as Record<string, unknown>).includes(primaryCode)) continue;
        m.set(r.outletCode, (m.get(r.outletCode) ?? 0) + primaryOf(r.v));
      }
      return m;
    };
    return [
      accumulate(targetRows.map((r) => ({ outletCode: r.outletCode, v: r.targetValues }))),
      accumulate(achRows.map((r) => ({ outletCode: r.outletCode, v: r.kpiValues }))),
    ];
  }

  /**
   * Overview counterpart of primaryMapsForMonth: for one month, returns a
   * code → [targetByOutletCode, achievedByOutletCode] map for EVERY requested KPI
   * code, tenant-scoped, in a single target/achievement query pair. Same per-code
   * accumulation semantics as primaryMapsForMonth (kpiCodeKeys filters the reserved
   * __names key; sum each code per outletCode). Returns a map with an empty pair for
   * each code (and skips the query entirely) when no codes are requested.
   */
  private async allKpiMapsForMonth(
    clientId: string,
    month: string,
    codes: string[],
  ): Promise<Map<string, [Map<string, number>, Map<string, number>]>> {
    const result = new Map<string, [Map<string, number>, Map<string, number>]>();
    for (const c of codes) result.set(c, [new Map(), new Map()]);
    if (codes.length === 0) return result;

    const [targetRows, achRows] = await Promise.all([
      this.prisma.outletTarget.findMany({
        where: { clientId, month },
        select: { outletCode: true, targetValues: true },
      }),
      this.prisma.outletSalesRecord.findMany({
        where: { clientId, month },
        select: { outletCode: true, kpiValues: true },
      }),
    ]);

    const codeSet = new Set(codes);
    const accumulateInto = (rows: { outletCode: string; v: unknown }[], slot: 0 | 1) => {
      for (const r of rows) {
        const obj = (r.v ?? {}) as Record<string, number>;
        for (const key of kpiCodeKeys(obj)) {
          if (!codeSet.has(key)) continue;
          const m = result.get(key)![slot];
          m.set(r.outletCode, (m.get(r.outletCode) ?? 0) + (Number(obj[key]) || 0));
        }
      }
    };
    accumulateInto(targetRows.map((r) => ({ outletCode: r.outletCode, v: r.targetValues })), 0);
    accumulateInto(achRows.map((r) => ({ outletCode: r.outletCode, v: r.kpiValues })), 1);
    return result;
  }

  /**
   * Shared outlet projection for a sales user's active outlet assignments.
   * Ported from the source's buildOutlets() (sales/outlets) and the inline copy
   * in sales/team/[memberId]/outlets — single consistent shape across both.
   *
   * Target/TargetAchievement are dropped, so the partner-target read and the
   * achievement-derived targetPct are removed; targetPct is reported as 0.
   */
  /**
   * K2 — which owner-latest KYCs (by submission id → the outlet code it was filed via) this viewer can NOT open
   * under the R5 view rule (KycService.assertCanViewSubmission), so the list can show the status without a
   * dead link. Openable when: the KYC has no outlet (legacy → partner-level rule; the viewer holds an outlet of
   * this owner) · it was filed for this very row's outlet · the submitter is in the viewer's live subtree · a
   * REMOVED submitter's snapshot chain (legacy: current links) reaches the viewer · or the KYC's outlet is
   * actively assigned to the viewer's subtree (one batched lookup, only for the still-unresolved rows).
   */
  private async kycFiledViaElsewhere(
    rows: Array<{
      outlet: {
        id: string;
        partner: {
          kycSubmissions: Array<{
            id: string;
            outletId: string | null;
            userId: string;
            submitterManagerChain: string[];
            outlet: { outletCode: string | null } | null;
          }>;
        } | null;
      } | null;
    }>,
    viewer: { salesUserId: string; edges: SalesHierarchyNode[] } | undefined,
    clientId: string,
  ): Promise<Map<string, string>> {
    const blocked = new Map<string, string>();
    if (!viewer) return blocked;
    const live = descendantSalesUserIds(viewer.salesUserId, viewer.edges);
    const reachedWithRemoved = descendantSalesUserIds(viewer.salesUserId, viewer.edges, { includeDeleted: true });
    const liveUserIds = new Set(viewer.edges.filter((n) => live.has(n.id)).map((n) => n.userId));
    const removedById = new Map(viewer.edges.filter((n) => n.deletedAt != null).map((n) => [n.userId, n]));
    const pending = new Map<string, { outletId: string; code: string }>(); // submissionId → its outlet
    for (const a of rows) {
      const k = a.outlet?.partner?.kycSubmissions?.[0];
      if (!a.outlet || !k || !k.outletId || k.outletId === a.outlet.id) continue; // legacy / own outlet → open
      if (liveUserIds.has(k.userId)) continue; // Path A — live submitter in the viewer's subtree
      const removed = removedById.get(k.userId);
      if (removed) {
        const chain = k.submitterManagerChain ?? [];
        if (chain.length > 0 ? chain.includes(viewer.salesUserId) : reachedWithRemoved.has(removed.id)) continue;
      }
      pending.set(k.id, { outletId: k.outletId, code: k.outlet?.outletCode ?? '' });
    }
    if (pending.size === 0) return blocked;
    // Path B — the KYC's outlet is actively assigned to someone in the viewer's subtree (tenant-scoped).
    const held = await this.prisma.salesUserAssignment.findMany({
      where: {
        outletId: { in: [...new Set([...pending.values()].map((v) => v.outletId))] },
        unassignedAt: null,
        salesUserId: { in: [...live] },
        outlet: { clientId },
      },
      select: { outletId: true },
    });
    const heldIds = new Set((Array.isArray(held) ? held : []).map((h) => h.outletId));
    for (const [subId, v] of pending) if (!heldIds.has(v.outletId)) blocked.set(subId, v.code);
    return blocked;
  }

  private async buildOutlets(
    salesUserId: string | string[],
    clientId: string,
    // K2: the VIEWER (the caller) + the request's hierarchy — decides whether the owner's latest KYC can be
    // OPENED by this caller (R5). Absent → every row links as before.
    // tokenRole: kept for callers; no longer used — "awaiting you" = the viewer IS the live approver (same person check
    // as the approve guard / canAct), whatever their token role.
    viewer?: { salesUserId: string; edges: SalesHierarchyNode[]; tokenRole?: string },
  ) {
    const ids = Array.isArray(salesUserId) ? salesUserId : [salesUserId];
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: {
        salesUserId: { in: ids },
        outletId: { not: null },
        unassignedAt: null,
        // FULLY hide admin-PARKED outlets from the rep (list, counts, dashboard). Null-safe
        // OR-wrap keeps normal + NOT_INTERESTED outlets; drops only PARKED. Soft-deleted outlets
        // are hidden too (2026-11-19) — the ticket outlet check (and every pick) refuses them.
        outlet: LISTED_OUTLET,
      },
      include: {
        // The assigned rep's login-User id — lets the FE KYC-list member filter match
        // a NOT-STARTED / not-interested outlet (which has no submission, so no submitter)
        // to the rep it belongs to, so "filter by member" returns ALL their outlets.
        salesUser: { select: { userId: true } },
        outlet: {
          // Memory-safety (2026-11-13): an explicit projection of ONLY the columns the row
          // mapping below reads (was `include` = every Outlet column, incl. geo/JSON) — a top
          // manager's list is the whole tenant (~6,500 rows), so per-row weight matters.
          select: {
            id: true,
            parentId: true,
            outletCode: true,
            name: true,
            phone: true,
            ownerName: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            district: true,
            state: true,
            pincode: true,
            programName: true,
            programCategory: true,
            distributorName: true,
            distributorCode: true,
            kycIntent: true,
            reKycFlags: true,
            requiredPaymentType: true,
            outletType: { select: { code: true } },
            partner: {
              select: {
                id: true,
                phone: true,
                // `partnerPhone` below mirrors assertPhoneAvailable's partner filter (not a parent, not removed).
                isParent: true,
                deletedAt: true,
                // Every owner group (Outlet.parentId) ANY of this partner's outlets sits in — assertPhoneAvailable
                // skips a partner when ANY of its outlets is in the KYC'd outlet's group (`outlets.some.parentId`),
                // so the KYC page's pre-check needs the same set (`partnerGroupIds` below). Same where as the server
                // (no outlet-status filter), distinct, parentId only.
                outlets: { where: { parentId: { not: null } }, select: { parentId: true }, distinct: ['parentId'] },
                // Sales-assisted physical-gift redeem: seeds the editable "Recipient name".
                ownerName: true,
                // Prior-KYC fields — surfaced so the new-KYC wizard can pre-fill
                // when a senior/admin rejected the submission and the rep re-enters.
                businessName: true,
                gstNumber: true,
                panNumber: true,
                bankName: true,
                bankAccountNumber: true,
                bankAccountHolder: true,
                ifscCode: true,
                upiId: true,
                upiCaptureMethod: true,
                // Capture-bank-at-redemption: gate the payout prefill on this so a self-captured,
                // not-yet-paid (UNVERIFIED/NEEDS_RECAPTURE) rail is NOT leaked into the rep's re-KYC form.
                paymentDetailsStatus: true,
                // Sales-assisted redeem (B1) drives off the outlet's partnerId +
                // its real redeemable balance, so the FE can offer "redeem for
                // this outlet" with the points headroom shown.
                wallets: { select: { redeemablePoints: true } },
                kycSubmissions: {
                  orderBy: { createdAt: 'desc' },
                  take: 1,
                  // K2: the OWNER's latest KYC (status is owner-level, as before). outletId / outlet code /
                  // submitter / snapshot chain decide only whether THIS caller can OPEN it (R5) — when not,
                  // the row shows the status with "KYC filed via outlet <code>" instead of a dead link.
                  select: {
                    id: true,
                    status: true,
                    createdAt: true,
                    rejectionReason: true,
                    outletId: true,
                    userId: true,
                    submitterManagerChain: true,
                    outlet: { select: { outletCode: true } },
                  },
                },
                // G1: whether the partner EVER had an APPROVED KYC (a later rejected re-KYC leaves the latest
                // status REJECTED) — drives `notInterestedBlock` so the FE hides "Not interested" exactly where
                // the server (KycService.notInterested) refuses it.
                _count: { select: { kycSubmissions: { where: { status: 'APPROVED' } } } },
              },
            },
          },
        },
      },
    });

    // An outlet uploaded via the master file has NO owner/partner until KYC.
    // INCLUDE those — a sales rep must see the outlets they're assigned that
    // still need NEW enrollment/KYC. (Previously these were filtered out, so a
    // rep whose assigned outlets were all un-KYC'd saw an EMPTY list and could
    // not start enrollment.) Partner-derived fields are null/0 for partner-less
    // outlets; sales-assisted redeem (B1) is gated on an APPROVED partner FE-side.
    const filtered = assignments.filter((a) => a.outlet !== null);

    // K2 (2026-11-18): the KYC status on every row stays OWNER-level (the partner's latest, as before). But R5
    // made the detail view OUTLET-level, so when the owner's latest KYC was filed for ANOTHER outlet this caller
    // can't open, the row keeps the status and drops the link: kycId '' + `kycFiledViaOutletCode` (the FE shows
    // "KYC filed via outlet <code>") — never a dead link, never a fake "Not started".
    const blockedVia = await this.kycFiledViaElsewhere(filtered, viewer, clientId);

    // Resolve each group's canonical identity + PAN once (dedupe by parentId). A grouped child's
    // KYC pre-fills the shared owner-identity (business/owner name, GST, bank, UPI — EDITABLE) and
    // LOCKS its PAN to the group PAN. Source (resolveGroupIdentity) = the APPROVED parent's own
    // details, else the most-recently-APPROVED grouped SIBLING — so the first child establishes the
    // shared identity and the rest inherit it. Photos/address/location are NEVER inherited (captured
    // per store). A group with nothing verified yet → no pre-fill (the child enters its own details).
    const groupParentIds = [
      ...new Set(filtered.filter((a) => a.outlet!.parentId).map((a) => a.outlet!.parentId!)),
    ];
    // Also resolve, once per group, whether the group SOURCE has an approved GST certificate /
    // cancelled cheque available to carry forward (resolveGroupCarryForwardDocs, same
    // sourcePartnerId as the identity). The FE surfaces these booleans so a child that keeps the
    // group's UNCHANGED GST/bank can skip re-uploading (the backend authoritatively attaches the
    // inherited doc). Batched into this per-group map → one resolve per group, not per outlet.
    const groupInfoByParent = new Map<
      string,
      { identity: GroupIdentity; groupPan: string | null; gstCertInheritable: boolean; chequeInheritable: boolean } | null
    >(
      // Bounded fan-out (memory-safety): a top manager's list can hold hundreds of groups.
      await mapBounded(groupParentIds, 8, async (pid) => {
          const identity = await resolveGroupIdentity(this.prisma, clientId, pid);
          if (!identity) return [pid, null] as const;
          const groupPan = await resolveGroupPan(this.prisma, clientId, pid);
          // Only source docs when we have an approved source partner (else both false).
          const carryDocs = identity.sourcePartnerId
            ? await resolveGroupCarryForwardDocs(this.prisma, clientId, identity.sourcePartnerId)
            : { gstCertificate: null, cancelledCheque: null };
          return [
            pid,
            {
              identity,
              groupPan,
              gstCertInheritable: !!carryDocs.gstCertificate,
              chequeInheritable: !!carryDocs.cancelledCheque,
            },
          ] as const;
      }),
    );

    // Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §4.5 / §6.7): the re-entry pre-fill source for
    // the registration type / number / name — ONLY for a flag-ON tenant (one features read, fail-soft → OFF; then one
    // documents query for the re-entry rows' latest submissions). Flag OFF → no key on existingKyc (byte-identical).
    //  - the flag is read STRICTLY (audit round 2 #6) and only when a re-entry row exists: a failed read is a 503
    //    "Couldn't load KYC settings — retry", never a silent OFF that would drop the pre-fill;
    //  - the pre-fill source is the partner's LAST ACCEPTED submission (the same rule as KycService.planGovRegistration
    //    — UI audit B), falling back to its latest submission.
    const reEntryPartners = filtered
      .map((a) => a.outlet!)
      .filter((o) => {
        const latest = o.partner?.kycSubmissions[0] ?? null;
        return (
          !!o.partner &&
          (isReKycActionable(o.reKycFlags, latest?.status) ||
            (!!latest && GOV_REG_RE_ENTRY_STATUSES.includes(latest.status)))
        );
      })
      .map((o) => o.partner!);
    // Round 3 #2 + UI audit A: a FRESH, uncached client.features read (the same source KycService.create uses; an
    // unknown / inactive client = its stored value, absent → OFF). A genuine DB error never 503s the whole list (it
    // would break every tenant's reps): the re-entry rows are marked `existingKyc.govRegistrationUnavailable: true`
    // and the form blocks with Retry.
    let govRegOn = false;
    let govRegUnavailable = false;
    if (reEntryPartners.length > 0) {
      try {
        const c = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
        govRegOn = isGovRegistrationEnabled(c?.features);
      } catch {
        govRegUnavailable = true;
      }
    }
    let govRegSourceSubmission: Map<string, string> | null = null; // partnerId → the pre-fill submission id
    let govRegDocsBySubmission: Awaited<ReturnType<typeof loadGovRegistrationDocs>> | null = null;
    if (govRegOn) {
      // Round 4: the pre-fill reads fail like the flag read — the list is still returned and the re-entry rows are
      // marked `govRegistrationUnavailable` (the form blocks with Retry), never a failed list.
      try {
        const accepted = await this.prisma.kycSubmission.findMany({
          where: { partnerId: { in: reEntryPartners.map((p) => p.id) }, ...govRegAcceptedSubmissionWhere() },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, partnerId: true },
        });
        const source = new Map<string, string>();
        for (const s of accepted ?? []) {
          if (s.partnerId && !source.has(s.partnerId)) source.set(s.partnerId, s.id);
        }
        for (const p of reEntryPartners) {
          const latestId = p.kycSubmissions[0]?.id;
          if (!source.has(p.id) && latestId) source.set(p.id, latestId);
        }
        govRegDocsBySubmission = await loadGovRegistrationDocs(this.prisma, [...source.values()]);
        govRegSourceSubmission = source;
      } catch {
        govRegSourceSubmission = null;
        govRegDocsBySubmission = null;
        govRegUnavailable = true;
      }
    }

    // RE-KYC "nothing on file" (owner-approved platform-wide 2026-12-07): the document types on the SAME previous
    // submission the server carries forward from (the partner's latest — KycService.create), surfaced as
    // existingKyc.onFileDocTypes for FIELD-FLAGGED re-KYC rows only. The wizard makes an unflagged document slot with
    // nothing on file EDITABLE (common/rekyc-fields isDocSlotMissingOnFile) instead of locking an empty required slot.
    // Flag-ON registration documents follow their own source (the ACCEPTED prior, as planGovRegistration does).
    // A read failure marks the rows `onFileUnavailable: true` → the wizard BLOCKS with Retry (never a silent guess).
    let onFileUnavailable = false;
    const flaggedReEntryPartners = filtered
      .map((a) => a.outlet!)
      .filter((o) => !!o.partner && hasReKycFlags(o.reKycFlags as ReKycFlags))
      .map((o) => o.partner!);
    let onFileByPartner: Map<string, string[]> | null = null;
    if (flaggedReEntryPartners.length > 0) {
      try {
        // The SAME "on file" submission KycService.loadOnFileSubmission picks: last ACCEPTED, else latest ROUTED
        // (non-DRAFT), else the latest — an abandoned OTP draft never counts as on file.
        const pids = flaggedReEntryPartners.map((p) => p.id);
        const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
        const accepted =
          (await this.prisma.kycSubmission.findMany({
            where: { partnerId: { in: pids }, ...govRegAcceptedSubmissionWhere() },
            orderBy,
            select: { id: true, partnerId: true },
          })) ?? [];
        const routed =
          (await this.prisma.kycSubmission.findMany({
            where: { partnerId: { in: pids }, status: { not: 'DRAFT' } },
            orderBy,
            select: { id: true, partnerId: true },
          })) ?? [];
        const sourceByPartner = new Map<string, string>();
        for (const s of [...accepted, ...routed]) {
          if (s.partnerId && !sourceByPartner.has(s.partnerId)) sourceByPartner.set(s.partnerId, s.id);
        }
        for (const p of flaggedReEntryPartners) {
          const latestId = p.kycSubmissions[0]?.id;
          if (!sourceByPartner.has(p.id) && latestId) sourceByPartner.set(p.id, latestId);
        }
        const sourceIds = [...new Set(sourceByPartner.values())];
        const rows = sourceIds.length
          ? await this.prisma.kycDocument.findMany({
              where: { kycSubmissionId: { in: sourceIds }, documentType: { not: 'SIGNATURE' } },
              select: { kycSubmissionId: true, documentType: true },
            })
          : [];
        const bySubmission = new Map<string, Set<string>>();
        for (const r of rows ?? []) {
          const s = bySubmission.get(r.kycSubmissionId) ?? new Set<string>();
          s.add(r.documentType);
          bySubmission.set(r.kycSubmissionId, s);
        }
        onFileByPartner = new Map();
        for (const p of flaggedReEntryPartners) {
          const types = new Set(bySubmission.get(sourceByPartner.get(p.id) ?? '') ?? []);
          if (govRegOn && govRegDocsBySubmission) {
            for (const t of [...types]) if (isGovRegType(t)) types.delete(t);
            const sourceId = govRegSourceSubmission?.get(p.id);
            for (const d of (sourceId ? govRegDocsBySubmission.get(sourceId) : undefined) ?? []) {
              if (isGovRegType(d.documentType)) types.add(d.documentType);
            }
          }
          onFileByPartner.set(p.id, [...types].sort());
        }
      } catch (err) {
        this.logger.warn(`re-KYC on-file documents unavailable: ${(err as Error)?.message ?? err}`);
        onFileByPartner = null;
        onFileUnavailable = true;
      }
    }

    // Owner 2026-12-17: an outlet whose partner already has a KYC WAITING FOR APPROVAL (KYC_IN_FLIGHT_STATUSES — the
    // exact predicate of KycService.create's duplicate guard) can't be submitted again. Surfaced per row as
    // `pendingKyc` so the KYC wizard refuses up-front (instead of a 400 at "Send OTP"), naming who it waits on.
    // A read failure never fails the list (I1 — fail OPEN): enrolled rows get `pendingKycUnavailable: true`, the wizard
    // shows a visible amber warning and lets the rep continue — create()'s duplicate guard is the authoritative backstop.
    let pendingByPartner: Map<string, PendingKycRecord> = new Map();
    let pendingKycUnavailable = false;
    try {
      pendingByPartner = await loadPendingKycs(this.prisma, {
        clientId,
        partnerIds: filtered.map((a) => a.outlet!.partner?.id ?? '').filter(Boolean),
        nodes: viewer?.edges ?? (() => loadSalesHierarchy(this.prisma, clientId)),
        multiLevel: async () => {
          const cfg = await this.tenant.resolveClient(clientId);
          return ((cfg.features ?? {}) as unknown as Record<string, unknown>).multiLevelApproval === true;
        },
      });
    } catch (err) {
      this.logger.warn(`pending-KYC read unavailable: ${(err as Error)?.message ?? err}`);
      pendingKycUnavailable = true;
    }

    return (
      filtered
        .map((a) => {
          const outlet = a.outlet!;
          const partner = outlet.partner; // null until the outlet is KYC'd
          const latestKyc = partner?.kycSubmissions[0] ?? null;
          // Re-entry statuses: the rep re-opens the SAME outlet's KYC wizard
          // pre-filled. Only build existingKyc for these (else null). DRAFT = an
          // un-confirmed KYC (saved at submit, awaiting the outlet-owner OTP) — the rep
          // re-opens it pre-filled to re-send the OTP + submit (or edit first).
          const RE_ENTRY = ['DRAFT', 'REJECTED', 'RE_UPLOAD_REQUIRED', 'RESUBMISSION_REQUIRED', 'RE_KYC_REQUIRED'];
          // An admin re-KYC upload sets Outlet.reKycFlags WITHOUT flipping the (APPROVED)
          // submission status, so re-entry must also trigger on pending re-KYC flags —
          // else the rep can't re-open the pre-filled wizard for a re-KYC'd outlet.
          // Re-KYC is "actionable" (rep re-opens the wizard / shows RE_KYC_REQUIRED) only
          // when the admin flags are set AND no fresh submission is under review — else a
          // just-resubmitted outlet (flags still set, new submission routed) would wrongly
          // read as Re-KYC Required instead of Under Review.
          const reKycActionable = isReKycActionable(outlet.reKycFlags, latestKyc?.status);
          const isReEntry = reKycActionable || (!!latestKyc && RE_ENTRY.includes(latestKyc.status));
          // Address lives on the Outlet (ChannelPartner has no address columns).
          // These are the canonical "last submitted" values: on every KYC submission
          // kyc.service writes dto.address→outlet.addressLine1, dto.pincode→outlet.pincode
          // and dto.accountHolderName→partner.bankAccountHolder. KycSubmission stores no
          // address/bank snapshot, so the Outlet/ChannelPartner columns ARE the snapshot.
          // (Re-KYC bug: accountHolderName was dropped — never selected, never set here.)
          const fullAddress = [outlet.addressLine1, outlet.addressLine2]
            .filter(Boolean)
            .join(', ');
          // Capture-bank-at-redemption: only VERIFIED payout details (operator/KYC-captured or
          // payout-confirmed) are surfaced in the re-KYC prefill. A self-captured, not-yet-paid rail
          // (UNVERIFIED/NEEDS_RECAPTURE) is blanked so it never leaks into the rep's form.
          // Shown unless EXPLICITLY unverified (mirrors kyc.service's isPayoutHidden: a real row is
          // always VERIFIED by default, only redemption-capture writes a hidden status).
          const payoutVerified =
            partner?.paymentDetailsStatus !== 'UNVERIFIED' &&
            partner?.paymentDetailsStatus !== 'NEEDS_RECAPTURE';
          const existingKyc =
            partner && isReEntry
              ? {
                  // The OWNER name — the SAME column the re-KYC lock pins partnerName to (KycService.create:
                  // partnerName ← ChannelPartner.ownerName) and onFileTextIssues judges below. Prefilling
                  // businessName showed one value while the server silently kept another (imported partners
                  // can differ; a KYC'd partner writes both from the same input). EMPTY owner name → blank, never
                  // the business name: onFileTextIssues reports it MISSING so the field opens for the rep to enter.
                  partnerName: partner.ownerName?.trim() ? partner.ownerName : '',
                  // The OWNER phone (partner) first: for a non-flagged mobile the re-KYC lock pins the
                  // submission to partner.phone and the consent OTP must go to that same number
                  // (kyc.service sendConsentOtp binds to it) — prefilling outlet.phone would lock the
                  // rep onto a number the server then rejects.
                  mobile: partner.phone ?? outlet.phone ?? '',
                  gstNumber: partner.gstNumber ?? '',
                  panNumber: partner.panNumber ?? '',
                  address: fullAddress,
                  city: outlet.city ?? '',
                  state: outlet.state ?? '',
                  pincode: outlet.pincode ?? '',
                  bankName: payoutVerified ? (partner.bankName ?? '') : '',
                  accountNumber: payoutVerified ? (partner.bankAccountNumber ?? '') : '',
                  accountHolderName: payoutVerified ? (partner.bankAccountHolder ?? '') : '',
                  ifscCode: payoutVerified ? (partner.ifscCode ?? '') : '',
                  upiId: payoutVerified ? (partner.upiId ?? '') : '',
                  // How the stored UPI was captured ('QR' | 'MANUAL' | null = legacy/unknown).
                  upiCaptureMethod: payoutVerified ? (partner.upiCaptureMethod ?? null) : null,
                  // The partner's CURRENT payout rail — FE contract: the re-KYC wizard defaults its
                  // payment method to this. Payouts route UPI-first, so a visible UPI wins; else a
                  // visible bank account; else null. Same visibility gate as the payout fields above
                  // (a hidden self-captured rail never surfaces, not even as its mode).
                  paymentMode: !payoutVerified
                    ? null
                    : partner.upiId?.trim()
                      ? ('upi' as const)
                      : partner.bankAccountNumber?.trim()
                        ? ('bank' as const)
                        : null,
                  // Flag-ON tenants only: the latest submission's registration document ({type, number, name}, FULL
                  // values like gstNumber here); none + a GSTIN → GST Certificate; none + no GSTIN → null (legacy).
                  ...(govRegUnavailable ? { govRegistrationUnavailable: true as const } : {}),
                  // Field-flagged re-KYC only: the document types on file (see onFileByPartner above); a failed read
                  // → onFileUnavailable (the wizard blocks with Retry, like govRegistrationUnavailable).
                  ...(onFileByPartner?.has(partner.id) ? { onFileDocTypes: onFileByPartner.get(partner.id)! } : {}),
                  ...(onFileUnavailable && hasReKycFlags(outlet.reKycFlags as ReKycFlags)
                    ? { onFileUnavailable: true as const }
                    : {}),
                  // Field-flagged re-KYC only: required text fields EMPTY / INVALID on file, judged HERE from exactly
                  // the columns KycService.create() pins (partnerName ← partner.ownerName, address ← addressLine1,
                  // city / state / pincode ← the outlet) — the wizard uses this verbatim, never re-judges.
                  ...(hasReKycFlags(outlet.reKycFlags as ReKycFlags)
                    ? {
                        onFileTextIssues: reKycTextIssues(outlet.reKycFlags as ReKycFlags, {
                          partnerName: partner.ownerName,
                          // Pinned to ChannelPartner.phone — reported MISSING only when empty (never format-judged).
                          mobile: partner.phone,
                          address: outlet.addressLine1,
                          city: outlet.city,
                          state: outlet.state,
                          pincode: outlet.pincode,
                        }),
                      }
                    : {}),
                  // Field-flagged re-KYC only: "nothing on file ⇒ payment opens" (owner 2027-01-01). TRUE when the
                  // partner has NO payout method on file (RAW columns — isPayoutMissingOnFile, the SAME verdict
                  // KycService.create() applies) → the wizard opens the payment group (rekyc-fields withPayoutNotOnFile)
                  // and requires it. Key absent otherwise (every other payload unchanged).
                  ...(hasReKycFlags(outlet.reKycFlags as ReKycFlags) &&
                  isPayoutMissingOnFile({
                    upiId: partner.upiId,
                    accountNumber: partner.bankAccountNumber,
                    ifscCode: partner.ifscCode,
                  })
                    ? { payoutNotOnFile: true as const }
                    : {}),
                  // Audit #8: a payout captured at redemption and NOT yet verified IS on file but is hidden from the rep
                  // (blank fields above) → the wizard explains why payment stays locked. Key absent otherwise.
                  ...(!payoutVerified &&
                  hasReKycFlags(outlet.reKycFlags as ReKycFlags) &&
                  !isPayoutMissingOnFile({
                    upiId: partner.upiId,
                    accountNumber: partner.bankAccountNumber,
                    ifscCode: partner.ifscCode,
                  })
                    ? { payoutHiddenOnFile: true as const }
                    : {}),
                  // Audit #7 (cheque-wording parity): a COMPLETE bank account (account + IFSC) is on file — RAW columns,
                  // so a hidden / unverified one counts — exactly the server's hadAccount rule for the cheque message.
                  ...(isCompletePayoutRail('bank', { accountNumber: partner.bankAccountNumber, ifscCode: partner.ifscCode })
                    ? { bankOnFile: true as const }
                    : {}),
                  ...(govRegDocsBySubmission
                    ? {
                        // { type, number, name, priorGstness } — legacy (no prior registration doc AND no GSTIN) →
                        // type null + priorGstness null, so the form offers every type (UI audit B). priorGstness
                        // matches the server's GST ↔ non-GST switch rule (rule 8 skips a legacy prior).
                        govRegistration: ((): {
                          type: GovRegistrationDocType | null;
                          number: string | null;
                          name: string | null;
                          priorGstness: 'GST' | 'NON_GST' | null;
                        } => {
                          const sourceId = govRegSourceSubmission?.get(partner.id);
                          const g = govRegistrationFromDocs(
                            (sourceId ? govRegDocsBySubmission.get(sourceId) : undefined) ?? [],
                            partner.gstNumber ?? null,
                          );
                          return {
                            type: g.type,
                            number: g.number,
                            name: g.name,
                            priorGstness: g.type == null ? null : g.isGst ? 'GST' : 'NON_GST',
                          };
                        })(),
                      }
                    : {}),
                }
              : null;

          // Owner-group PRE-FILL: when this child outlet's group has a canonical identity (the
          // approved parent's own details, else an approved grouped sibling — resolveGroupIdentity),
          // the KYC form pre-fills the shared owner-identity/payout values (EDITABLE) and LOCKS the
          // child PAN to the group's canonical PAN (`groupPan`). Omitted (undefined) when the outlet
          // is ungrouped or the group has nothing verified yet. Photos, address and location are
          // NEVER inherited — each store captures its own (the FE resets them per outlet change).
          const groupInfo = outlet.parentId ? groupInfoByParent.get(outlet.parentId) ?? null : null;
          const parentPrefill = groupInfo
            ? {
                businessName: groupInfo.identity.businessName ?? '',
                ownerName: groupInfo.identity.ownerName ?? '',
                gstNumber: groupInfo.identity.gstNumber ?? '',
                bankName: groupInfo.identity.bankName ?? '',
                bankAccountNumber: groupInfo.identity.bankAccountNumber ?? '',
                bankAccountHolder: groupInfo.identity.bankAccountHolder ?? '',
                ifscCode: groupInfo.identity.ifscCode ?? '',
                upiId: groupInfo.identity.upiId ?? '',
                // How the group's UPI was captured ('QR' | 'MANUAL' | null = legacy/unknown) — travels
                // with the UPI it describes, under the SAME payout-verified gating (resolveGroupIdentity
                // blanks both when the group source's payout is unverified).
                upiCaptureMethod: groupInfo.identity.upiCaptureMethod ?? null,
                // PAN = the authoritative group PAN (what the child's PAN is locked to + the backend
                // enforces via checkPanMatchesGroup). Aligning the displayed PAN with the lock avoids a
                // self-contradictory payload when the identity source carries no PAN but a sibling does.
                panNumber: groupInfo.groupPan ?? groupInfo.identity.panNumber ?? '',
                // The value the child PAN must equal (parent's PAN, else a grouped sibling's).
                groupPan: groupInfo.groupPan,
                // Whether the group source has an approved GST cert / cancelled cheque the child can
                // INHERIT when it keeps the group's UNCHANGED GST / bank (the FE compares the current
                // form values to the prefill above to decide "unchanged" and hides the upload).
                gstCertInheritable: groupInfo.gstCertInheritable,
                chequeInheritable: groupInfo.chequeInheritable,
              }
            : undefined;

          return {
            id: outlet.id,
            // The owner-group key (Outlet.parentId) — null when ungrouped. The KYC form uses it to
            // make the client-side phone-conflict check GROUP-AWARE: a phone shared with a SAME-GROUP
            // sibling must NOT be flagged as a conflict (a group shares one owner phone / one login),
            // exactly as the backend assertPhoneAvailable already allows. Without it the FE re-flagged
            // the shared owner phone and hard-disabled the wizard for every 2nd+ outlet in a group.
            parentId: outlet.parentId ?? null,
            partnerId: partner?.id ?? null,
            // The ENROLLED partner's own phone — the number the backend phone-uniqueness guard
            // (KycService.assertPhoneAvailable) actually compares: a live, non-parent ChannelPartner's
            // phone. The KYC form's client pre-check keys on THIS (never an unenrolled outlet's master
            // phone, which the server ignores). Null when there is no such partner.
            partnerPhone: partner && !partner.isParent && !partner.deletedAt ? partner.phone ?? null : null,
            // The owner groups ANY of that partner's outlets belong to — the KYC pre-check skips the partner when the
            // outlet under KYC is in one of them (server: `NOT outlets.some.parentId == ourParentId`).
            partnerGroupIds: [
              ...new Set(
                (partner?.outlets ?? [])
                  .map((po: { parentId: string | null }) => po.parentId)
                  .filter((g: string | null): g is string => !!g),
              ),
            ],
            // The rep this outlet is assigned to (login-User id) — the KYC-list member
            // filter keys on this for outlets with no submission yet.
            assignedUserId: a.salesUser?.userId ?? null,
            balance: partner?.wallets[0]?.redeemablePoints ?? 0,
            kycId: latestKyc && blockedVia.has(latestKyc.id) ? '' : (latestKyc?.id ?? ''),
            // K2: present ONLY when the owner's latest KYC was filed via another outlet this caller cannot open.
            ...(latestKyc && blockedVia.has(latestKyc.id) ? { kycFiledViaOutletCode: blockedVia.get(latestKyc.id) } : {}),
            outletCode: outlet.outletCode,
            name: outlet.name,
            mobile: outlet.phone ?? partner?.phone ?? '',
            location: outlet.city,
            beat: outlet.district ?? '',
            district: outlet.district ?? '',
            state: outlet.state,
            type: outlet.outletType.code,
            programName: outlet.programName ?? '',
            programCategory: outlet.programCategory ?? '',
            // Distributor (from the outlet master) — surfaced so the SO Declaration wizard's
            // on-screen declaration preview matches the saved PDF (both fill distributor from master).
            distributorName: outlet.distributorName ?? '',
            distributorCode: outlet.distributorCode ?? '',
            // Re-KYC (admin-flagged fields to re-capture) takes priority — mirror the
            // admin deriveKycStatus so a re-KYC'd outlet reads RE_KYC_REQUIRED (under the
            // rep's Re-KYC filter/tasks), not Approved — UNLESS a fresh resubmission is now
            // under review, in which case the in-flight status shows through (reKycActionable).
            kycStatus: reKycActionable
              ? 'RE_KYC_REQUIRED'
              : outlet.kycIntent === 'NOT_INTERESTED'
                ? 'NOT_INTERESTED'
                : // Live hierarchy (2026-12-22): a field-stage KYC reads at its LIVE approver's level (the pending
                  // record already carries it), matching the KYC list / detail and who can actually act.
                  ((latestKyc && partner && pendingByPartner.get(partner.id)?.kycId === latestKyc.id
                    ? pendingByPartner.get(partner.id)!.status
                    : latestKyc?.status) ?? 'NOT_STARTED'),
            // G1: why "Not interested" is NOT available for this outlet (null = it is). Mirrors the server
            // refusal in KycService.notInterested: an APPROVED KYC on the partner (ever) wins over a KYC in
            // flight (the latest submission — the in-flight dup guard means an in-flight one is the newest).
            // PARKED outlets never reach this list (NOT_PARKED_OUTLET above). The server checks in-flight at
            // PARTNER level, so this reads the partner's NEWEST submission (not the per-outlet `latestKyc`, F1).
            notInterestedBlock:
              (partner?._count?.kycSubmissions ?? 0) > 0
                ? ('APPROVED' as const)
                : partner?.kycSubmissions?.[0] && NOT_INTERESTED_IN_FLIGHT_STATUSES.has(partner.kycSubmissions[0].status)
                  ? ('IN_REVIEW' as const)
                  : null,
            kycSubmittedAt: latestKyc?.createdAt ? istDateKey(latestKyc.createdAt) : undefined,
            kycRejectionReason: latestKyc?.rejectionReason ?? null,
            reKycFlags: outlet.reKycFlags ?? null,
            // Per-outlet payout MANDATE (BANK|UPI|ANY) — the KYC wizard reads this to pin/lock
            // the paymentMode toggle + required fields. Default BANK; UPI only if tenant upiEnabled.
            requiredPaymentType: outlet.requiredPaymentType,
            existingKyc,
            // A KYC of this outlet's owner is waiting for approval (null = none) → no new / re-KYC can start. Openable only
            // when it is the row's own latest KYC AND this caller can open it (K2) — otherwise no link AND no names (I3).
            // Filed via ANOTHER outlet of the owner → filedViaOutlet (N1). /sales/* callers are staff (names allowed).
            pendingKyc: (() => {
              const p = partner ? pendingByPartner.get(partner.id) : undefined;
              if (!p) return null;
              const canOpen = !!latestKyc && latestKyc.id === p.kycId && !blockedVia.has(p.kycId);
              return presentPendingKyc(p, { forOutletId: outlet.id, canOpen, canSeeNames: true,
                viewer: viewer?.tokenRole ? { salesUserId: viewer.salesUserId, tokenRole: viewer.tokenRole } : null });
            })(),
            ...(pendingKycUnavailable && partner ? { pendingKycUnavailable: true as const } : {}),
            // Owner-group pre-fill (approved parent only) — undefined when ungrouped/unapproved.
            parentPrefill,
            // Sales-assisted physical-gift redeem (PLATFORM-WIDE, owner-approved): THIS outlet's
            // address on file pre-fills the rep's delivery form — the same pickDeliveryDefaults as
            // /partner/me (junk placeholders + invalid pincodes → null; null when nothing usable).
            // Scoped like every field here: only outlets in the caller's tenant + downline.
            deliveryDefaults: pickDeliveryDefaults(outlet),
            // Seeds the editable "Recipient name" (the outlet's own owner, else the partner's).
            ownerName: outlet.ownerName?.trim() || partner?.ownerName?.trim() || null,
            targetPct: 0,
          };
        })
    );
  }
}

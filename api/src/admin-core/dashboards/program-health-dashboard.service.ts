import { Injectable } from '@nestjs/common';
import { flooredTargetPct } from '../../common/target-math';
import { Prisma, KycStatus, PointsLedgerType, PayoutMode, RedemptionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { kpiCodeKeys, lastNMonths } from '../../targets/targets.helpers';
import { istMonthBounds } from '../../common/ist-date';
import { effectiveMonth, monthEcho, monthRange, toDashboardMonth } from './dashboard-month';
import { AppliesToOutletFacets } from '../../common/applies-to/applies-to';
import { scopedKpiPredicates } from '../../sales/outlet-kpi-scope.helper';
import {
  type ProgramCatalog,
  loadAvailableOutletTypes,
  loadProgramCatalog,
  normalizeFilterParam,
  outletTypeWhere,
  partnerOutletScope,
  programNameIn,
} from './dashboard-program-filter';

/**
 * ProgramHealthDashboardService — REAL, tenant-scoped "program health" aggregation
 * for the admin Program Health dashboard (GET /v1/admin/dashboard/program-health).
 *
 * Tenant scope is resolved identically to AdminCoreService.kycDashboard(): strictly by
 * `user.clientId`. The proxy/JWT layer sets `clientId` to the assumed tenant for an
 * operator-context GIFSY token, so GIFSY-native / assumed-tenant / CLIENT_ADMIN all behave
 * the same. EVERY query below is tenant-filtered — there is no cross-tenant leak.
 *
 * Two traps that bit the KYC dashboard at runtime (carried over here):
 *   1. The outlet "addressable universe" must NOT filter `isActive:true` — new outlets are
 *      created PENDING (isActive=false) until KYC approval, so that filter would erase the
 *      entire in-flight population. Universe = live, non-deleted, non-deactivated, not
 *      NOT_INTERESTED.
 *   2. Prisma `{ not: X }` EXCLUDES NULL rows. Any `not` on a nullable column is wrapped
 *      `OR: [{ col: null }, { col: { not: X } }]` so NULL rows survive.
 *
 * No-compute model: targets/achievement are verbatim numbers stored as JSON
 * (OutletTarget.targetValues / OutletSalesRecord.kpiValues), summed per KpiDef code.
 *
 * Single return shape: returns the `data` payload directly; the global TransformInterceptor
 * envelopes it (so the FE handles both `{success,data}` and bare-object responses).
 */
@Injectable()
export class ProgramHealthDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  // ── safe-math helpers (mirror AdminCoreService) ─────────────────────────────
  private static round1(n: number): number {
    return Math.round(n * 10) / 10;
  }
  /** a/b as a %, guarding /0 → 0. */
  private static pctOf(a: number, b: number): number {
    return b > 0 ? (a / b) * 100 : 0;
  }
  private static median(xs: number[]): number {
    if (xs.length === 0) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
  }

  /** Month boundaries [start, nextMonthStart) for a YYYY-MM key. */
  private static monthRange(month: string): { start: Date; end: Date } {
    // IST month boundaries (prod runs UTC, so local-time boundaries would land on the
    // wrong IST month at a boundary). `end` is the exclusive start of the next IST month.
    const { start, endExclusive } = istMonthBounds(month);
    return { start, end: endExclusive };
  }

  /**
   * The addressable-universe `where` clause — the SINGLE source of truth for which outlets
   * "count" for this tenant. NEVER add isActive:true here (trap 1). The kycIntent `not` is
   * wrapped in OR so the (vast majority) NULL-intent outlets survive (trap 2).
   */
  private static addressableWhere(
    clientId: string,
    programVariants: readonly string[] | null = null,
    outletType: string | null = null,
  ): Prisma.OutletWhereInput {
    return {
      clientId,
      deletedAt: null,
      deactivatedAt: null,
      // Program filter (no key at all when unfiltered → the where is byte-identical to before).
      // Every stored whitespace variant of the selected program (`in: []` for an unknown one → zeros).
      ...(programVariants ? { programName: programNameIn(programVariants) } : {}),
      // Outlet-type filter (OutletType.code, exact; no key when unfiltered; unknown type → zeros).
      ...outletTypeWhere(outletType),
      // Exclude BOTH NOT_INTERESTED (sales-declined) and PARKED (admin-removed from the
      // pipeline) from the addressable universe. notIn drops NULL rows, so the {null} OR
      // branch keeps the common null-intent pending outlets.
      OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
    };
  }

  /**
   * GET /v1/admin/dashboard/program-health.
   *
   * @param user   JWT — only user.clientId is used for tenant scope.
   * @param monthInput the dashboard month (dashboard-month.ts): `YYYY-MM` | `all` (or a parsed DashboardMonth);
   *   default the current IST month. Invalid / future → 400 (never a silent fall back — the old `period` did).
   *   - Month: issued / redeemed / breakage, active earners, target achievement and redemptions are that month; the
   *     active-earner trend is the 6 months ENDING at it.
   *   - All time: issued / redeemed / breakage and redemptions are LIFETIME (the whole ledger / every order); the
   *     inherently monthly cards (active earners + trend, target achievement) show the CURRENT IST month (the page
   *     labels them so).
   *   - Snapshots (unchanged by the month): the activation funnel + median time-to-activate (today's state of every
   *     outlet), outstanding liability / owed, and points expiring in the next 30 days.
   * @param programName optional trimmed Outlet.programName (matches every stored whitespace variant;
   *   '' / absent = all programs). Scopes EVERY section through outlets: the addressable universe
   *   (activation / participation / target rollup) is filtered by programName; points-economy, liability and redemptions are restricted to
   *   partners owning ≥1 LIVE outlet in the program (KYC-dashboard grain: a multi-program partner counts
   *   in each of its programs). Unknown program → zeros, never an error.
   * @param outletTypeInput optional OutletType.code (exact — the Overview billing card's definition; '' / absent = all
   *   types; repeated / over-long → 400). Scopes EVERY section exactly like the program filter (outlet universe
   *   directly; partner-grain sections via the partner's LIVE outlets), ANDed with the program on the SAME outlet.
   *   Unknown type → zeros. `availableOutletTypes` is the unfiltered dropdown source; `notOutletTypeScoped` lists
   *   any section that could not be scoped (none today).
   */
  async programHealth(user: JwtPayload, monthInput?: unknown, programName?: unknown, outletTypeInput?: unknown) {
    const clientId = user.clientId;
    const program = normalizeFilterParam(programName, 'program');
    const outletType = normalizeFilterParam(outletTypeInput, 'outletType');
    // Program catalog (trimmed dropdown + raw variants). Read FIRST only when a program is selected (its
    // variants scope every query); unfiltered it is read at the end, so the universe pull stays call #1.
    let catalog: ProgramCatalog | null = program ? await loadProgramCatalog(this.prisma, clientId) : null;
    const variants = program && catalog ? catalog.variantsOf(program) : null;
    // Program-only → exactly the old partnerProgramScope(variants); neither filter → {}.
    const partnerScope = partnerOutletScope(variants, outletType);
    const now = new Date();
    const dm = toDashboardMonth(monthInput, 'period', now);
    // The month the inherently monthly cards show (the picked month; the current IST month under All time).
    const periodKey = effectiveMonth(dm, now);
    // The range the period-sum cards use (issued / redeemed / breakage / redemptions) — undefined = All time.
    const periodRange = monthRange(dm);

    // PointsLedger has no clientId column; it joins to the tenant via
    // wallet → partner → user.clientId (the canonical tenant tag for a partner).
    const ledgerTenant: Prisma.PointsLedgerWhereInput = {
      wallet: { partner: { user: { clientId }, ...partnerScope } },
    };

    const addressableWhere = ProgramHealthDashboardService.addressableWhere(clientId, variants, outletType);

    // ── Pull every addressable outlet ONCE with its owner + latest KYC submission ──
    // (mirrors buildOutlets/kycDashboard: latest submission = orderBy createdAt desc take 1).
    const outlets = await this.prisma.outlet.findMany({
      where: addressableWhere,
      select: {
        id: true,
        createdAt: true,
        partnerId: true,
        partner: {
          select: {
            id: true,
            kycSubmissions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { status: true, approvedAt: true },
            },
            // Has the partner EVER earned? (≥1 EARN ledger row — any period.)
            wallets: {
              select: {
                pointsLedger: {
                  where: { transactionType: 'EARN' },
                  take: 1,
                  select: { id: true },
                },
              },
            },
            // Has the partner EVER redeemed past PENDING? (≥1 non-PENDING order.)
            redemptionOrders: {
              where: { status: { not: 'PENDING' } },
              take: 1,
              select: { id: true },
            },
          },
        },
      },
    });

    // ── ACTIVATION funnel ───────────────────────────────────────────────────────
    const registered = outlets.length;
    let kycApproved = 0;
    let firstEarn = 0;
    let firstRedeem = 0;
    const activateDays: number[] = []; // (approvedAt − outlet.createdAt) in days, approved only

    for (const o of outlets) {
      const sub = o.partner?.kycSubmissions[0] ?? null;
      const approved = sub?.status === ('APPROVED' as KycStatus);
      if (approved) {
        kycApproved += 1;
        if (sub?.approvedAt) {
          const days = (sub.approvedAt.getTime() - o.createdAt.getTime()) / 86_400_000;
          if (Number.isFinite(days) && days >= 0) activateDays.push(days);
        }
      }
      const hasEarn = (o.partner?.wallets ?? []).some((w) => w.pointsLedger.length > 0);
      if (hasEarn) firstEarn += 1;
      if ((o.partner?.redemptionOrders ?? []).length > 0) firstRedeem += 1;
    }

    // ── PARTICIPATION (active earners this period + 6-month trend) ───────────────
    // An outlet is an "active earner" in a month if its partner has an EARN ledger row
    // created in that month. We compute per partner once, then map back to addressable
    // outlets (an outlet without a partner can never be an active earner).
    // oldest→newest, ENDING at the shown month (anchor = 00:00 IST on its 1st, which istMonthKey reads as that month).
    const trendMonths = lastNMonths(6, ProgramHealthDashboardService.monthRange(periodKey).start);
    // Ensure the requested period is covered for the headline even if it is not in the
    // trailing-6 window (e.g. a back-dated period query).
    const allMonths = Array.from(new Set([...trendMonths, periodKey]));
    const monthRanges = new Map<string, { start: Date; end: Date }>();
    for (const m of allMonths) monthRanges.set(m, ProgramHealthDashboardService.monthRange(m));

    const earliest = allMonths
      .map((m) => monthRanges.get(m)!.start.getTime())
      .reduce((a, b) => Math.min(a, b), Infinity);
    const latest = allMonths
      .map((m) => monthRanges.get(m)!.end.getTime())
      .reduce((a, b) => Math.max(a, b), -Infinity);

    // Distinct partners with EARN rows across the union window, with the row's createdAt,
    // so we can bucket per month in memory (one grouped query, no per-month N+1).
    const earnRows = await this.prisma.pointsLedger.findMany({
      where: {
        ...ledgerTenant,
        transactionType: 'EARN',
        createdAt: { gte: new Date(earliest), lt: new Date(latest) },
      },
      select: { createdAt: true, wallet: { select: { partnerId: true } } },
    });

    // addressable partnerIds — only these count toward participation.
    const addressablePartnerIds = new Set<string>();
    for (const o of outlets) if (o.partnerId) addressablePartnerIds.add(o.partnerId);

    const activeByMonth = new Map<string, Set<string>>();
    for (const m of allMonths) activeByMonth.set(m, new Set<string>());
    for (const row of earnRows) {
      const pid = row.wallet?.partnerId;
      if (!pid || !addressablePartnerIds.has(pid)) continue;
      const t = row.createdAt.getTime();
      for (const m of allMonths) {
        const r = monthRanges.get(m)!;
        if (t >= r.start.getTime() && t < r.end.getTime()) activeByMonth.get(m)!.add(pid);
      }
    }

    const addressable = registered;
    const activeEarnersThisMonth = activeByMonth.get(periodKey)?.size ?? 0;
    const activeRatePct = ProgramHealthDashboardService.round1(
      ProgramHealthDashboardService.pctOf(activeEarnersThisMonth, addressable),
    );
    const trend = trendMonths.map((m) => ({
      month: m,
      activeEarners: activeByMonth.get(m)?.size ?? 0,
    }));

    // ── POINTS ECONOMY ──────────────────────────────────────────────────────────
    const conversionRate = await this.tenantSettings.getConversionRate(clientId);

    const [issuedAgg, redeemAgg, expireAgg, liabilityAgg, expiringAgg] = await Promise.all([
      // issued = Σ EARN points in period
      this.prisma.pointsLedger.aggregate({
        _sum: { points: true },
        where: { ...ledgerTenant, transactionType: 'EARN', ...(periodRange ? { createdAt: periodRange } : {}) },
      }),
      // GROSS redeemed = Σ |REDEEM points| in period (REDEEM rows are stored negative). The card's NET figure subtracts
      // the points refunded for this period's redemption orders — see "REDEMPTION REFUNDS" below.
      this.prisma.pointsLedger.aggregate({
        _sum: { points: true },
        where: { ...ledgerTenant, transactionType: 'REDEEM', ...(periodRange ? { createdAt: periodRange } : {}) },
      }),
      // expired = Σ EXPIRE points in period (for the period-only breakage formula)
      this.prisma.pointsLedger.aggregate({
        _sum: { points: true },
        where: { ...ledgerTenant, transactionType: 'EXPIRE', ...(periodRange ? { createdAt: periodRange } : {}) },
      }),
      // outstanding liability = Σ POSITIVE Wallet.redeemablePoints for this tenant's partners (audit item 1, 2026-11-19:
      // a negative wallet's debt never nets against the liability — it is "points owed", reported separately)
      this.prisma.wallet.aggregate({
        _sum: { redeemablePoints: true },
        where: { partner: { user: { clientId }, ...partnerScope }, redeemablePoints: { gt: 0 } },
      }),
      // expiring in 30d = Σ REMAINING (unspent) points of spendable lots not yet expired
      // whose expiresAt ∈ [now, now+30d]. Mirrors the sweep's own selection exactly
      // (EARN/REVERSE/credit-ADJUST, remainingPoints > 0) so the projection matches what
      // will actually expire — not the lots' original grant.
      this.prisma.pointsLedger.aggregate({
        _sum: { remainingPoints: true },
        where: {
          ...ledgerTenant,
          transactionType: { in: ['EARN', 'REVERSE', 'ADJUST'] },
          isExpired: false,
          remainingPoints: { gt: 0 },
          expiresAt: { gte: now, lt: new Date(now.getTime() + 30 * 86_400_000) },
        },
      }),
    ]);

    const issued = issuedAgg._sum.points ?? 0;
    const redeemedGross = Math.abs(redeemAgg._sum.points ?? 0);
    const expiredInPeriod = Math.abs(expireAgg._sum.points ?? 0);
    const outstandingLiabilityPoints = liabilityAgg._sum.redeemablePoints ?? 0;
    // Owner decisions D1/D2 (2026-11-19, every tenant): "points owed" = Σ |negative balances| (how far below zero), with
    // how many wallets — shown next to the liability, never netted into it.
    const owedAgg = await this.prisma.wallet.aggregate({
      _sum: { redeemablePoints: true },
      _count: { _all: true },
      where: { partner: { user: { clientId }, ...partnerScope }, redeemablePoints: { lt: 0 } },
    });
    const negSum = owedAgg?._sum?.redeemablePoints ?? 0;
    const owedPoints = Math.max(0, -negSum);
    const owedWallets = owedPoints > 0 ? owedAgg?._count?._all ?? 0 : 0;
    const outstandingLiabilityRupees =
      conversionRate > 0
        ? ProgramHealthDashboardService.round1(outstandingLiabilityPoints / conversionRate)
        : 0;
    // PERIOD-ONLY breakage = EXPIRE ÷ EARN in the period (guard /0 → 0). It does NOT use redeemed (gross or net), so
    // the redeemed-net change leaves it untouched.
    const breakagePct = ProgramHealthDashboardService.round1(
      ProgramHealthDashboardService.pctOf(expiredInPeriod, issued),
    );
    const expiringIn30dPoints = expiringAgg._sum.remainingPoints ?? 0;

    // ── TARGET ACHIEVEMENT (no-compute rollup across addressable outlets) ────────
    // KpiDefs for the tenant (enabled, ordered). Sum targetValues[code] and kpiValues[code]
    // across ALL addressable outlets for the period, keyed by outletCode. We restrict the
    // target/achievement rows to addressable outletCodes so a deactivated/NOT_INTERESTED
    // outlet's stale numbers never inflate the rollup.
    const kpiDefs = await this.prisma.kpiDef.findMany({
      where: { clientId, enabled: true },
      orderBy: { order: 'asc' },
      select: {
        code: true, label: true, unit: true, isPrimary: true,
        outletType: true, outletTypes: true, programs: true, subPrograms: true,
      },
    });
    // APPLIES-TO: a stored value whose (outlet, KPI) pair is OUT of the KPI's scope (incl. a legacy
    // single-outlet-type KPI) is excluded from the rollup — the same rule the sales / partner / points
    // readers apply, so every screen gives the same totals. `scopePreds` is null for an all-unscoped
    // tenant (Deoleo) → the outlet load stays `{ outletCode }` only and nothing is skipped.
    const scopePreds = scopedKpiPredicates(kpiDefs);
    const addressableOutletRows: Array<{
      outletCode: string;
      programName?: string | null;
      programCategory?: string | null;
      outletType?: { code: string } | null;
    }> = scopePreds
      ? await this.prisma.outlet.findMany({
          where: addressableWhere,
          select: { outletCode: true, programName: true, programCategory: true, outletType: { select: { code: true } } },
        })
      : await this.prisma.outlet.findMany({ where: addressableWhere, select: { outletCode: true } });

    const addressableCodes = new Set(addressableOutletRows.map((o) => o.outletCode));
    const facetsByCode = new Map<string, AppliesToOutletFacets>(
      scopePreds
        ? addressableOutletRows.map((o) => [
            o.outletCode,
            { outletType: o.outletType?.code ?? null, program: o.programName ?? null, subProgram: o.programCategory ?? null },
          ])
        : [],
    );
    const inScope = (outletCode: string, kpiCode: string): boolean => {
      const p = scopePreds?.get(kpiCode);
      return !p || p(facetsByCode.get(outletCode) ?? {});
    };

    const [targetRows, salesRows] = await Promise.all([
      this.prisma.outletTarget.findMany({
        where: { clientId, month: periodKey },
        select: { outletCode: true, targetValues: true },
      }),
      this.prisma.outletSalesRecord.findMany({
        where: { clientId, month: periodKey },
        select: { outletCode: true, kpiValues: true },
      }),
    ]);

    // Owner 2026-11-28 (same rule as every sales / partner screen): the "vs target" achievement sums ONLY
    // outlets that have a target (> 0) for the KPI; sales at other outlets are reported apart
    // (`untargetedAchieved`). A KPI no outlet has a target for sums every outlet ("so far"). No outlet reported a
    // value → achieved = null ("No sales yet"), never a stated 0.
    const targetByOutlet = new Map<string, Map<string, number>>(); // kpiCode → outletCode → target
    const targetSum = new Map<string, number>();
    for (const r of targetRows) {
      if (!addressableCodes.has(r.outletCode)) continue; // only addressable outlets
      const vals = (r.targetValues ?? {}) as Record<string, unknown>;
      for (const code of kpiCodeKeys(vals)) {
        if (!inScope(r.outletCode, code)) continue; // KPI not applicable to this outlet
        const v = vals[code];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        targetSum.set(code, (targetSum.get(code) ?? 0) + v);
        const m = targetByOutlet.get(code) ?? new Map<string, number>();
        m.set(r.outletCode, (m.get(r.outletCode) ?? 0) + v);
        targetByOutlet.set(code, m);
      }
    }
    const acc = new Map<string, { t: number; u: number; hasT: boolean; hasU: boolean }>();
    for (const r of salesRows) {
      if (!addressableCodes.has(r.outletCode)) continue;
      const vals = (r.kpiValues ?? {}) as Record<string, unknown>;
      for (const code of kpiCodeKeys(vals)) {
        if (!inScope(r.outletCode, code)) continue;
        const v = vals[code];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const a = acc.get(code) ?? { t: 0, u: 0, hasT: false, hasU: false };
        if ((targetByOutlet.get(code)?.get(r.outletCode) ?? 0) > 0) { a.t += v; a.hasT = true; }
        else { a.u += v; a.hasU = true; }
        acc.set(code, a);
      }
    }

    const kpis = kpiDefs.map((k) => {
      const target = targetSum.get(k.code) ?? 0;
      const a = acc.get(k.code);
      const anyTargeted = [...(targetByOutlet.get(k.code)?.values() ?? [])].some((t) => t > 0);
      const achieved: number | null = !a
        ? null
        : anyTargeted ? (a.hasT ? a.t : null) : a.t + a.u;
      const untargetedAchieved = anyTargeted && a?.hasU && a.u !== 0 ? a.u : undefined;
      // pct: the shared floored, snapped % (never 100 while short); null with no target or no data.
      const pct = target > 0 && achieved !== null ? flooredTargetPct(achieved, target) : null;
      return {
        kpiCode: k.code,
        kpiName: k.label,
        unit: k.unit ?? '',
        target,
        achieved,
        ...(untargetedAchieved !== undefined ? { untargetedAchieved } : {}),
        pct,
        isPrimary: k.isPrimary,
      };
    });
    const primary = kpis.find((k) => k.isPrimary) ?? null;

    // ── REDEMPTIONS (by mode + fulfilment status), period-scoped ────────────────
    // "Completed" excludes PENDING + failed/cancelled/returned (owner decision).
    const EXCLUDED_REDEMPTION_STATUSES: RedemptionStatus[] = [
      'PENDING',
      'FAILED',
      'CANCELLED',
      'RETURNED',
    ];
    const redemptionTenant = { partner: { user: { clientId }, ...partnerScope } };

    // byMode: per redemptionMode, count + Σ pointsDeducted + Σ valueRupees over COMPLETED
    // orders created in the period. valuePaise is nullable → fall back to
    // pointsDeducted ÷ conversionRate (rupees) per order.
    const ALL_MODES: PayoutMode[] = ['GIFT_CARD', 'UPI', 'BANK_TRANSFER', 'PHYSICAL_GIFT'];
    const modeAgg = new Map<PayoutMode, { count: number; points: number; rupees: number }>();
    for (const m of ALL_MODES) modeAgg.set(m, { count: 0, points: 0, rupees: 0 });
    const completedWhere: Prisma.RedemptionOrderWhereInput = {
      ...redemptionTenant,
      ...(periodRange ? { createdAt: periodRange } : {}),
      status: { notIn: EXCLUDED_REDEMPTION_STATUSES },
    };
    if (periodRange) {
      // One month: read that month's orders (the unchanged per-order valuation).
      const completedOrders = await this.prisma.redemptionOrder.findMany({
        where: completedWhere,
        select: { redemptionMode: true, pointsDeducted: true, valuePaise: true },
      });
      for (const o of completedOrders) {
        const e = modeAgg.get(o.redemptionMode) ?? { count: 0, points: 0, rupees: 0 };
        e.count += 1;
        e.points += o.pointsDeducted;
        const rupees =
          o.valuePaise != null
            ? Number(o.valuePaise) / 100
            : conversionRate > 0
              ? o.pointsDeducted / conversionRate
              : 0;
        e.rupees += rupees;
        modeAgg.set(o.redemptionMode, e);
      }
    } else {
      // All time: aggregate in the database (a tenant's lifetime orders can be many) with the SAME valuation — the
      // stored ₹ value where present, else points ÷ conversion rate — as two groups, so no order row is loaded.
      const [valued, unvalued] = await Promise.all([
        this.prisma.redemptionOrder.groupBy({
          by: ['redemptionMode'],
          where: { ...completedWhere, valuePaise: { not: null } },
          _count: { _all: true },
          _sum: { pointsDeducted: true, valuePaise: true },
        }),
        this.prisma.redemptionOrder.groupBy({
          by: ['redemptionMode'],
          where: { ...completedWhere, valuePaise: null },
          _count: { _all: true },
          _sum: { pointsDeducted: true },
        }),
      ]);
      const add = (mode: PayoutMode, count: number, points: number, rupees: number) => {
        const e = modeAgg.get(mode) ?? { count: 0, points: 0, rupees: 0 };
        e.count += count;
        e.points += points;
        e.rupees += rupees;
        modeAgg.set(mode, e);
      };
      for (const g of valued ?? []) {
        add(g.redemptionMode, g._count._all, g._sum.pointsDeducted ?? 0, Number(g._sum.valuePaise ?? 0) / 100);
      }
      for (const g of unvalued ?? []) {
        const pts = g._sum.pointsDeducted ?? 0;
        add(g.redemptionMode, g._count._all, pts, conversionRate > 0 ? pts / conversionRate : 0);
      }
    }
    const byMode = ALL_MODES.map((mode) => {
      const e = modeAgg.get(mode)!;
      return {
        mode,
        count: e.count,
        points: e.points,
        valueRupees: ProgramHealthDashboardService.round1(e.rupees),
      };
    }).filter((m) => m.count > 0);

    // fulfilment = current status distribution for orders created in the period
    // (all statuses, so PENDING/FAILED/etc. are visible as operational state).
    const fulfilmentGroups = await this.prisma.redemptionOrder.groupBy({
      by: ['status'],
      where: { ...redemptionTenant, ...(periodRange ? { createdAt: periodRange } : {}) },
      _count: { _all: true },
    });
    const fulfilment = fulfilmentGroups
      .map((g) => ({ status: g.status, count: g._count._all }))
      .sort((a, b) => b.count - a.count);

    // ── REDEMPTION REFUNDS (owner 2026-12-09: the Redeemed card shows NET + the breakdown) ──────────────────────
    // How a redemption refund is identified: EVERY refund path (order transition to FAILED/CANCELLED/RETURNED,
    // Hubble failure, Hubble no-order refund, payout UTR FAILED upload) goes through WalletService.reverse(), which
    // writes a WalletTransaction { transactionType: CREDIT_REVERSAL, referenceType: 'REDEMPTION_ORDER',
    // referenceId: <order id> } next to its PointsLedger REVERSE row. The ledger row itself carries NO link to the
    // order (sourceType/sourceId stay null), and the only OTHER REVERSE writer — the upload-deduction undo — uses
    // referenceType 'CREDIT_REVERSAL' (+ ledger sourceType 'CREDIT_FIELD'). So the WalletTransaction reference is the
    // one reliable marker; it is written on both the legacy and the sequenced (v2) wallet paths.
    //
    // Which period a refund belongs to (audit fix 2026-12-09, supersedes "the month the ORDER was created"): the month
    // of the DEDUCTION it gives back. Points leave the wallet at OTP confirm (RewardsService → WalletService.debitRedeem
    // → WalletTransaction DEBIT_REDEMPTION / referenceType 'REDEMPTION_ORDER' / referenceId <order id> + a PointsLedger
    // REDEEM row), NOT at order creation — an order created 30 Nov and confirmed 2 Dec is in DECEMBER's gross, so its
    // refund must come off December too. The rule, per refunded order:
    //   1. its DEBIT_REDEMPTION transaction's linked REDEEM ledger row (WalletTransaction.pointsLedgerId — every
    //      sequenced movement, and every legacy one once the wallet backfill paired it);
    //   2. else the REDEEM ledger row on the same wallet whose notes equal the deduction's description
    //      ("Redemption <orderNumber>" — debitRedeem writes the same text to both rows), i.e. an unpaired legacy debit;
    //   The refund is NETTED in the month of THAT ledger row — the very row the gross above counts — for at most that
    //   row's own points (one row is never used twice). Hence, for every month and for All time,
    //     netted refunds ≤ Σ |matched REDEEM rows dated in the period| ≤ redeemedGross   ⇒   redeemed ≥ 0 STRUCTURALLY
    //   (no clamp; REDEEM rows are debits — a non-negative REDEEM row is never accepted as a match).
    //   3. NOT NETTED, but reported (owner rule: no silent pass-through) in `refundsNotNetted`:
    //      · noDeductionRecord — no REDEEM ledger row could be tied to the order (only pre-ledger / imported data); shown
    //        in the month of the debit transaction if one exists, else the order's creation month, else the refund's own
    //        date. Netting it could subtract points the period's gross never counted (→ a negative month).
    //      · noOrderReference — a CREDIT_REVERSAL / REDEMPTION_ORDER with a NULL referenceId; shown by its own date.
    //      · exceedsDeduction — the part of an order's refunds above its matched deduction (should never happen: every
    //        refund path claims pointsDeducted > 0 → 0 once).
    // Consequences, stated on purpose: a refund in December of a November-confirmed deduction lowers NOVEMBER's net
    // (a past month can drop after the fact). Residual differences vs "Redemptions by Mode" (completed orders by
    // creation month), all genuine: an order created in one month and confirmed in the next; REDEEM rows with no order
    // (imported vendor burns); FAILED/CANCELLED/RETURNED orders whose points were NOT refunded (issued-voucher block).
    // refundedOrdersByStatus counts the netted orders by CURRENT status ('UNKNOWN' = the order row is gone).
    // Scale: refunds are rare; a month reads only refunds dated on/after its start (a refund follows its deduction);
    // every per-order lookup is chunked.
    const walletScope = { partner: { user: { clientId }, ...partnerScope } };
    const refundTxs =
      (await this.prisma.walletTransaction.findMany({
        where: {
          wallet: walletScope,
          transactionType: 'CREDIT_REVERSAL',
          referenceType: 'REDEMPTION_ORDER',
          ...(periodRange ? { createdAt: { gte: periodRange.gte } } : {}),
        },
        select: { referenceId: true, walletId: true, points: true, createdAt: true },
      })) ?? [];
    const inPeriod = (d: Date) => !periodRange || (d >= periodRange.gte && d < periodRange.lt);
    let refunded = 0;
    const refundedOrderStatus = new Map<string, string>(); // orderId → status (distinct NETTED orders)
    const notNetted = {
      noDeductionRecord: { count: 0, points: 0 },
      noOrderReference: { count: 0, points: 0 },
      exceedsDeduction: { count: 0, points: 0 },
    };
    const matchedBy = { linkedLedgerRow: 0, ledgerNoteMatch: 0 };
    const CHUNK = 5000;
    // Refunds with no order reference: never dropped — reported by their own date.
    for (const r of refundTxs) {
      if (r.referenceId) continue;
      if (!inPeriod(r.createdAt)) continue;
      notNetted.noOrderReference.count += 1;
      notNetted.noOrderReference.points += Math.abs(r.points);
    }
    const refundsByOrder = new Map<string, { points: number; walletId: string; firstAt: Date }>();
    for (const r of refundTxs) {
      if (!r.referenceId) continue;
      const e = refundsByOrder.get(r.referenceId);
      if (e) {
        e.points += Math.abs(r.points);
        if (r.createdAt < e.firstAt) e.firstAt = r.createdAt;
      } else {
        refundsByOrder.set(r.referenceId, { points: Math.abs(r.points), walletId: r.walletId, firstAt: r.createdAt });
      }
    }
    if (refundsByOrder.size > 0) {
      const ids = [...refundsByOrder.keys()];
      type Ded = { at: Date; points: number; ledgerId: string };
      type Debit = { walletId: string; createdAt: Date; description: string | null; ledger: Ded | null };
      const orderById = new Map<string, { status: string; createdAt: Date; orderNumber: string | null }>();
      const debitByOrder = new Map<string, Debit>(); // earliest DEBIT_REDEMPTION per order
      for (let i = 0; i < ids.length; i += CHUNK) {
        const slice = ids.slice(i, i + CHUNK);
        const [orders, debits] = await Promise.all([
          this.prisma.redemptionOrder.findMany({
            where: { ...redemptionTenant, id: { in: slice } },
            select: { id: true, status: true, createdAt: true, orderNumber: true },
          }),
          this.prisma.walletTransaction.findMany({
            where: {
              wallet: walletScope,
              transactionType: 'DEBIT_REDEMPTION',
              referenceType: 'REDEMPTION_ORDER',
              referenceId: { in: slice },
            },
            select: {
              referenceId: true,
              walletId: true,
              createdAt: true,
              description: true,
              pointsLedger: { select: { id: true, createdAt: true, points: true, transactionType: true } },
            },
          }),
        ]);
        for (const o of orders ?? []) {
          orderById.set(o.id, { status: o.status, createdAt: o.createdAt, orderNumber: o.orderNumber ?? null });
        }
        for (const d of debits ?? []) {
          const prev = debitByOrder.get(d.referenceId!);
          if (prev && prev.createdAt <= d.createdAt) continue;
          const l = d.pointsLedger;
          debitByOrder.set(d.referenceId!, {
            walletId: d.walletId,
            createdAt: d.createdAt,
            description: d.description ?? null,
            ledger:
              l && l.transactionType === 'REDEEM' && l.points < 0
                ? { at: l.createdAt, points: Math.abs(l.points), ledgerId: l.id }
                : null,
          });
        }
      }
      // Rule 2 — orders with no linked REDEEM row: find it by (wallet, notes = the deduction description).
      const dedByOrder = new Map<string, { ded: Ded; via: 'linkedLedgerRow' | 'ledgerNoteMatch' }>();
      const usedLedger = new Set<string>();
      const needNote: { orderId: string; walletId: string; notes: string[] }[] = [];
      for (const id of ids) {
        const dbt = debitByOrder.get(id);
        if (dbt?.ledger && !usedLedger.has(dbt.ledger.ledgerId)) {
          usedLedger.add(dbt.ledger.ledgerId);
          dedByOrder.set(id, { ded: dbt.ledger, via: 'linkedLedgerRow' });
          continue;
        }
        const notes = new Set<string>();
        if (dbt?.description) notes.add(dbt.description);
        const num = orderById.get(id)?.orderNumber;
        if (num) notes.add(`Redemption ${num}`);
        if (notes.size > 0) {
          needNote.push({ orderId: id, walletId: dbt?.walletId ?? refundsByOrder.get(id)!.walletId, notes: [...notes] });
        }
      }
      if (needNote.length > 0) {
        const cand = new Map<string, { id: string; createdAt: Date; points: number }[]>(); // `${walletId}|${notes}` → rows
        for (let i = 0; i < needNote.length; i += CHUNK) {
          const slice = needNote.slice(i, i + CHUNK);
          const rows =
            (await this.prisma.pointsLedger.findMany({
              where: {
                ...ledgerTenant,
                transactionType: 'REDEEM',
                points: { lt: 0 },
                walletId: { in: [...new Set(slice.map((n) => n.walletId))] },
                notes: { in: [...new Set(slice.flatMap((n) => n.notes))] },
              },
              select: { id: true, walletId: true, notes: true, createdAt: true, points: true },
              orderBy: { createdAt: 'asc' },
            })) ?? [];
          for (const l of rows) {
            const k = `${l.walletId}|${l.notes}`;
            const list = cand.get(k) ?? [];
            list.push({ id: l.id, createdAt: l.createdAt, points: l.points });
            cand.set(k, list);
          }
        }
        for (const n of needNote) {
          let hit: { id: string; createdAt: Date; points: number } | undefined;
          for (const note of n.notes) {
            hit = (cand.get(`${n.walletId}|${note}`) ?? []).find((l) => !usedLedger.has(l.id) && l.points < 0);
            if (hit) break;
          }
          if (!hit) continue;
          usedLedger.add(hit.id);
          dedByOrder.set(n.orderId, {
            ded: { at: hit.createdAt, points: Math.abs(hit.points), ledgerId: hit.id },
            via: 'ledgerNoteMatch',
          });
        }
      }
      for (const [id, rf] of refundsByOrder) {
        const m = dedByOrder.get(id);
        if (!m) {
          // Rule 3 — no deduction row: reported in the month of the debit txn → order creation → first refund.
          const at = debitByOrder.get(id)?.createdAt ?? orderById.get(id)?.createdAt ?? rf.firstAt;
          if (!inPeriod(at)) continue;
          notNetted.noDeductionRecord.count += 1;
          notNetted.noDeductionRecord.points += rf.points;
          continue;
        }
        if (!inPeriod(m.ded.at)) continue;
        const net = Math.min(rf.points, m.ded.points);
        refunded += net;
        matchedBy[m.via] += 1;
        refundedOrderStatus.set(id, orderById.get(id)?.status ?? 'UNKNOWN');
        if (rf.points > net) {
          notNetted.exceedsDeduction.count += 1;
          notNetted.exceedsDeduction.points += rf.points - net;
        }
      }
    }
    const refundedOrdersByStatus: Record<string, number> = {};
    for (const s of refundedOrderStatus.values()) refundedOrdersByStatus[s] = (refundedOrdersByStatus[s] ?? 0) + 1;
    const refundedOrders = refundedOrderStatus.size;
    const refundsNotNetted = {
      count:
        notNetted.noDeductionRecord.count + notNetted.noOrderReference.count + notNetted.exceedsDeduction.count,
      points:
        notNetted.noDeductionRecord.points + notNetted.noOrderReference.points + notNetted.exceedsDeduction.points,
      ...notNetted,
    };
    // NET redeemed (the card's big number) — ≥ 0 by construction (see the rule above); never clamped.
    const redeemed = redeemedGross - refunded;

    // Program dropdown source — the tenant's full real program list (filter-independent). Read
    // AFTER the universe pull so outlet.findMany call #1 stays the universe query.
    catalog = catalog ?? (await loadProgramCatalog(this.prisma, clientId));
    const availablePrograms = catalog.available;
    // Outlet-type dropdown source — filter-independent (same list as the Overview billing card).
    const availableOutletTypes = await loadAvailableOutletTypes(this.prisma, clientId);

    // ── Resolve tenant slug for the scope echo (mirrors kycDashboard). ──────────
    let tenantSlug = 'ALL';
    if (clientId) {
      try {
        const cfg = await this.tenant.resolveClient(clientId);
        tenantSlug = cfg.slug;
      } catch {
        tenantSlug = clientId;
      }
    }

    return {
      scope: {
        tenant: tenantSlug,
        generatedAt: now.toISOString(),
        // The month the inherently monthly cards show (the current IST month under All time).
        period: periodKey,
        // Additive: the applied program filter (null = all programs).
        program,
      },
      // The applied dashboard month ('all' = All time) + the current IST month.
      monthFilter: monthEcho(dm, now),
      availablePrograms,
      // Metrics that could NOT be tied to a program (none — every section joins to outlets).
      notProgramScoped: [] as string[],
      availableOutletTypes,
      // Metrics that could NOT be tied to an outlet type (none — every section joins to outlets the same way).
      notOutletTypeScoped: [] as string[],
      activation: {
        registered,
        kycApproved,
        firstEarn,
        firstRedeem,
        medianTimeToActivateDays: ProgramHealthDashboardService.round1(
          ProgramHealthDashboardService.median(activateDays),
        ),
      },
      participation: {
        /** The month active earners are counted for (the current IST month under All time); the trend ends here. */
        month: periodKey,
        addressable,
        activeEarnersThisMonth,
        activeRatePct,
        trend,
      },
      pointsEconomy: {
        /** issued / redeemed / breakage cover this: a `YYYY-MM` month, or 'all' (lifetime). Liability / owed / expiring = today. */
        period: dm.kind === 'month' ? dm.month : 'all',
        issued,
        /** NET redeemed = redeemedGross − refunded (owner 2026-12-09). */
        redeemed,
        /** Σ |REDEEM ledger points| dated in the period (the pre-2026-12-09 `redeemed`). */
        redeemedGross,
        /**
         * Points refunded (WalletService.reverse → CREDIT_REVERSAL / REDEMPTION_ORDER) whose DEDUCTION (the order's
         * REDEEM ledger row) is dated in the period — each capped at that deduction, so redeemed ≥ 0 by construction.
         */
        refunded,
        /** Distinct orders behind `refunded`, and their CURRENT status (FAILED / CANCELLED / RETURNED; UNKNOWN = order not found). */
        refundedOrders,
        refundedOrdersByStatus,
        /** How each netted order's deduction was found: the debit txn's linked ledger row, or a (wallet, notes) match. */
        refundMatchedBy: matchedBy,
        /**
         * Redemption refunds in the period that are NOT in `refunded` (no deduction row to net against / no order
         * reference / above the matched deduction) — reported so nothing is silently dropped.
         */
        refundsNotNetted,
        outstandingLiabilityPoints,
        outstandingLiabilityRupees,
        owedPoints,
        owedWallets,
        breakagePct,
        expiringIn30dPoints,
      },
      targetAchievement: {
        period: periodKey,
        primary,
        kpis,
      },
      redemptions: {
        /** A `YYYY-MM` month, or 'all' (every order ever). */
        period: dm.kind === 'month' ? dm.month : 'all',
        byMode,
        fulfilment,
      },
    };
  }
}

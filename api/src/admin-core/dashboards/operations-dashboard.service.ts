import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  PayoutStatus,
  Prisma,
  TicketCategory,
  TicketPriority,
  TicketStatus,
  VisibilityCaptureStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { PayoutsService } from '../../payouts/payouts.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { isGifsyOperator } from '../../common/tenant-scope';
import { visibilityUniverseWhere } from '../../visibility/visibility-scope.helper';
import { hasCampaignScopeConfig } from '../../visibility/campaigns/campaigns.contract';
import {
  approvalRatePct,
  FraudFlagResult,
  loadFraudFlags,
  loadMonthStatusCounts,
  loadMonthStreamParticipation,
  monthCaptureWhere,
  resolveMonth,
} from '../../visibility/visibility-metrics';
import { effectiveMonth, monthEcho, monthRange, toDashboardMonth } from './dashboard-month';
import { IMPORTED_MONTH_NOTE, isVisibilityImportedMonth } from '../../visibility/visibility-portal-go-live';

/** How long one fraud scan is reused (the funnel load + its flag-list pages share it). */
const FRAUD_SCAN_TTL_MS = 60_000;

/**
 * Operations Dashboard — GET /v1/admin/dashboard/operations.
 *
 * A single REAL aggregation of operational health for the caller's tenant:
 *  • payout fulfilment (success/failure/pending rates, pending ₹ liability, mode latency)
 *  • ticket SLA (open load, status/priority/category mix, MTTR, first-response, age buckets)
 *  • visibility funnel (only when the tenant has visibility ENABLED — else null). PHOTO_APPROVAL tenants: MONTH-WISE
 *    (default current IST month) with real duplicate / outside-fence flags (visibility-metrics.ts); AMOUNT_UPLOAD
 *    tenants: the unchanged all-time funnel.
 *  • redemption→payout settlement latency
 *
 * Tenant scope is resolved exactly like AdminCoreService.kycDashboard / dashboardKpis:
 * strictly by `user.clientId` (the proxy/JWT layer already sets clientId to the assumed
 * tenant for an operator-context GIFSY token). Every query below is tenant-filtered — but
 * note the scoping path differs per entity:
 *   • PayoutTransaction  → batched rows ride `batch.clientId`; UNBATCHED rows (batchId null)
 *                          can never match a `batch` relation filter, so they are scoped via
 *                          `partner.clientId` (denormalised) and OR-ed in.
 *   • Ticket             → direct `clientId` column.
 *   • VisibilitySubmission → `partner.clientId` (denormalised on ChannelPartner).
 *
 * NOTHING here is fabricated: tickets.service now stamps `firstResponseAt` (first support
 * reply), `resolvedAt`/`closedAt` (status transitions), so MTTR + first-response are real;
 * SLA compliance is computed on-read from resolution-time vs a priority target. Where a
 * source field is still empty (no resolution timestamp yet), the metric returns null / a
 * zero-sample object rather than an invented value.
 */
@Injectable()
export class OperationsDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly payouts: PayoutsService,
  ) {}

  private static readonly HOUR_MS = 1000 * 60 * 60;

  // ── Status groupings (exhaustive + disjoint over each enum) ───────────────
  private static readonly PAYOUT_SUCCESS: ReadonlySet<PayoutStatus> = new Set<PayoutStatus>([
    'SUCCESS',
  ]);
  private static readonly PAYOUT_FAILED: ReadonlySet<PayoutStatus> = new Set<PayoutStatus>([
    'FAILED',
    'REVERSED',
  ]);
  private static readonly PAYOUT_PENDING: ReadonlySet<PayoutStatus> = new Set<PayoutStatus>([
    'PENDING',
    'INITIATED',
    'PROCESSING',
  ]);
  // (HOLD is neither success/failed/pending — counted in `total` but excluded from the
  //  three rate buckets on purpose: it is a manual freeze, not an in-flight or terminal state.)
  private static readonly PAYOUT_TERMINAL: ReadonlySet<PayoutStatus> = new Set<PayoutStatus>([
    'SUCCESS',
    'FAILED',
    'REVERSED',
  ]);

  private static readonly TICKET_OPEN: ReadonlySet<TicketStatus> = new Set<TicketStatus>([
    'OPEN',
    'IN_PROGRESS',
    'PENDING_USER',
    'ESCALATED',
    // Waiting on the client admin's remarks — still an open (unresolved) ticket.
    'WAITING_ON_CLIENT',
  ]);

  /** mean of a numeric array; null for an empty array (no NaN, no fabricated 0). */
  private static meanOrNull(xs: number[]): number | null {
    if (xs.length === 0) return null;
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  }

  private static round1(n: number): number {
    return Math.round(n * 10) / 10;
  }

  private static round1OrNull(n: number | null): number | null {
    return n === null ? null : OperationsDashboardService.round1(n);
  }

  /** safe a/b ×100 → fallback when b == 0 (no division-by-zero NaN). */
  private static pct(a: number, b: number, fallback = 0): number {
    if (b <= 0) return fallback;
    return OperationsDashboardService.round1((a / b) * 100);
  }

  private static hoursBetween(later: Date, earlier: Date): number {
    return (later.getTime() - earlier.getTime()) / OperationsDashboardService.HOUR_MS;
  }

  /**
   * Dashboard month (dashboard-month.ts — `month=YYYY-MM | all`, default the current IST month; legacy
   * `visibilityMonth`). Month-filtered cards use the record's CREATION time (indexed, present on every row):
   *   - payouts: success / failure / pending-in-cohort rates and latency-by-mode = payouts RAISED in the month
   *     (PayoutTransaction.createdAt — a failed payout may never get a completedAt, so a completedAt window would
   *     silently drop failures from the rate);
   *   - settlement latency = payouts raised in the month (same cohort);
   *   - tickets: by priority / by category, MTTR, first response, SLA compliance = tickets RAISED in the month
   *     (Ticket.createdAt) — one cohort, so the four figures describe the same tickets;
   *   - visibility: PHOTO_APPROVAL = that month's windows; AMOUNT_UPLOAD = that month's windows (windowKey prefix,
   *     the (clientId, windowKey) index); under All time PHOTO_APPROVAL shows the CURRENT month (monthly funnel) and
   *     AMOUNT_UPLOAD the unchanged all-time funnel.
   * Snapshots (today, whatever the month): pending payouts (`pendingNow`, `pendingValueRupees`), open tickets, tickets by
   * status, open-ticket age buckets. Under All time every non-visibility figure is exactly the pre-month one.
   */
  async operations(user: JwtPayload, monthInput?: unknown) {
    const clientId = user.clientId;
    const generatedAt = new Date();
    const dm = toDashboardMonth(monthInput, 'visibilityMonth', generatedAt);
    const month = effectiveMonth(dm, generatedAt);
    const created = monthRange(dm);

    // Tenant display name (best-effort; falls back to the slug if config is missing).
    let tenantName = clientId;
    try {
      const cfg = await this.tenant.resolveClient(clientId);
      tenantName = cfg.branding?.displayName || cfg.name || clientId;
    } catch {
      tenantName = clientId;
    }

    const [payouts, tickets, visibility, settlement] = await Promise.all([
      this.buildPayouts(clientId, created),
      this.buildTickets(clientId, created),
      this.buildVisibility(clientId, month, isGifsyOperator(user), dm.kind === 'month'),
      this.buildSettlement(clientId, created),
    ]);

    return {
      scope: { tenant: tenantName, generatedAt: generatedAt.toISOString() },
      // The applied dashboard month ('all' = All time) + the current IST month.
      monthFilter: monthEcho(dm, generatedAt),
      payouts,
      tickets,
      visibility,
      settlement,
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // PAYOUTS
  // ════════════════════════════════════════════════════════════════════════

  /**
   * Tenant filter that covers BOTH batched (batch.clientId) and unbatched
   * (partner.clientId) payout rows — a plain `batch: { clientId }` would silently
   * drop every waiting unbatched transaction (its batch relation is null).
   */
  private static payoutTenantFilter(clientId: string): Prisma.PayoutTransactionWhereInput {
    return {
      OR: [{ batch: { clientId } }, { batchId: null, partner: { clientId } }],
    };
  }

  private async buildPayouts(clientId: string, created?: { gte: Date; lt: Date }) {
    const tenantFilter = OperationsDashboardService.payoutTenantFilter(clientId);
    // The month cohort (payouts raised in the month); {} under All time → the exact pre-month query.
    const cohort: Prisma.PayoutTransactionWhereInput = created ? { createdAt: created } : {};

    // status counts (groupBy is exhaustive over whatever statuses exist in scope)
    const byStatus = await this.prisma.payoutTransaction.groupBy({
      by: ['status'],
      where: { ...tenantFilter, ...cohort },
      _count: { _all: true },
    });

    let total = 0;
    let success = 0;
    let failed = 0;
    let pending = 0;
    for (const row of byStatus) {
      const c = row._count._all;
      total += c;
      if (OperationsDashboardService.PAYOUT_SUCCESS.has(row.status)) success += c;
      else if (OperationsDashboardService.PAYOUT_FAILED.has(row.status)) failed += c;
      else if (OperationsDashboardService.PAYOUT_PENDING.has(row.status)) pending += c;
    }

    // pending value — Σ netAmountPaise over the dashboard's pending bucket (PENDING/
    // INITIATED/PROCESSING). NOTE: the retired PayoutsService.getFundSummary.pendingLiability counted
    // only status='PENDING', a NARROWER set, so it does not match this bucket — compute here.
    // SNAPSHOT (today's queue, any month): the pending count + value are never month-filtered.
    const pendingValue = await this.prisma.payoutTransaction.aggregate({
      where: {
        ...tenantFilter,
        status: { in: [...OperationsDashboardService.PAYOUT_PENDING] },
      },
      _sum: { netAmountPaise: true },
      _count: { _all: true },
    });
    const pendingValuePaise = Number(pendingValue._sum.netAmountPaise ?? 0n);
    const pendingNow = pendingValue._count?._all ?? 0;

    // latency-by-mode over terminal txns with completedAt set: mean(completedAt − createdAt)
    const terminalTxns = await this.prisma.payoutTransaction.findMany({
      where: {
        ...tenantFilter,
        ...cohort,
        status: { in: [...OperationsDashboardService.PAYOUT_TERMINAL] },
        completedAt: { not: null },
      },
      select: { payoutMode: true, createdAt: true, completedAt: true },
    });
    const byMode = new Map<string, number[]>();
    for (const t of terminalTxns) {
      if (!t.completedAt) continue;
      const arr = byMode.get(t.payoutMode) ?? [];
      arr.push(OperationsDashboardService.hoursBetween(t.completedAt, t.createdAt));
      byMode.set(t.payoutMode, arr);
    }
    const latencyByMode = [...byMode.entries()]
      .map(([mode, hrs]) => ({
        mode,
        avgHours: OperationsDashboardService.round1(
          OperationsDashboardService.meanOrNull(hrs) ?? 0,
        ),
        sampleSize: hrs.length,
      }))
      .sort((a, b) => a.mode.localeCompare(b.mode));

    return {
      total,
      success,
      failed,
      /** Of the payouts in the month cohort (All time: every payout), how many are still pending — feeds the rates. */
      pending,
      successRatePct: OperationsDashboardService.pct(success, total),
      failureRatePct: OperationsDashboardService.pct(failed, total),
      /** SNAPSHOT: every payout pending today (PENDING / INITIATED / PROCESSING), whatever month it was raised in. */
      pendingNow,
      /** SNAPSHOT: total value of `pendingNow`. */
      pendingValueRupees: Number((pendingValuePaise / 100).toFixed(2)),
      latencyByMode,
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // TICKETS
  // ════════════════════════════════════════════════════════════════════════

  /**
   * Resolution-time SLA targets (hours) by ticket priority — the standard helpdesk model.
   * A terminal ticket is "breached" when its resolution took longer than this. Adjust here
   * to change the SLA policy (single source of truth).
   */
  private static readonly SLA_TARGET_HOURS: Record<string, number> = {
    CRITICAL: 4,
    HIGH: 24,
    MEDIUM: 48,
    LOW: 72,
  };

  private async buildTickets(clientId: string, created?: { gte: Date; lt: Date }) {
    // Tickets carry a direct clientId. Exclude soft-deleted rows for every count.
    const base: Prisma.TicketWhereInput = { clientId, deletedAt: null };
    // The month cohort — tickets RAISED in the month (Ticket.createdAt, indexed). All time = `base` (pre-month query).
    const cohort: Prisma.TicketWhereInput = created ? { ...base, createdAt: created } : base;

    const [byStatusRaw, byPriorityRaw, byCategoryRaw] = await Promise.all([
      // SNAPSHOT: today's status of every ticket (never month-filtered).
      this.prisma.ticket.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      this.prisma.ticket.groupBy({ by: ['priority'], where: cohort, _count: { _all: true } }),
      this.prisma.ticket.groupBy({ by: ['category'], where: cohort, _count: { _all: true } }),
    ]);

    const byStatus = byStatusRaw
      .map((r) => ({ status: r.status as TicketStatus, count: r._count._all }))
      .sort((a, b) => a.status.localeCompare(b.status));
    const byPriority = byPriorityRaw
      .map((r) => ({ priority: r.priority as TicketPriority, count: r._count._all }))
      .sort((a, b) => a.priority.localeCompare(b.priority));
    const byCategory = byCategoryRaw
      .map((r) => ({ category: r.category as TicketCategory, count: r._count._all }))
      .sort((a, b) => a.category.localeCompare(b.category));

    const open = byStatus
      .filter((s) => OperationsDashboardService.TICKET_OPEN.has(s.status))
      .reduce((sum, s) => sum + s.count, 0);

    // MTTR = mean(resolvedAt − createdAt) over RESOLVED tickets WITH resolvedAt set.
    // (tickets.service.setStatus stamps resolvedAt on → RESOLVED.) Empty sample → null,
    // never fabricated.
    const resolved = await this.prisma.ticket.findMany({
      where: { ...cohort, status: 'RESOLVED', resolvedAt: { not: null } },
      select: { createdAt: true, resolvedAt: true },
    });
    const mttrHours = OperationsDashboardService.round1OrNull(
      OperationsDashboardService.meanOrNull(
        resolved
          .filter((t) => t.resolvedAt)
          .map((t) => OperationsDashboardService.hoursBetween(t.resolvedAt as Date, t.createdAt)),
      ),
    );

    // First-response = mean(firstResponseAt − createdAt). (tickets.service.addMessage stamps
    // firstResponseAt on the first non-internal support reply.) Empty sample → null.
    const fr = await this.prisma.ticket.findMany({
      where: { ...cohort, firstResponseAt: { not: null } },
      select: { createdAt: true, firstResponseAt: true },
    });
    const firstResponseHours = OperationsDashboardService.round1OrNull(
      OperationsDashboardService.meanOrNull(
        fr
          .filter((t) => t.firstResponseAt)
          .map((t) =>
            OperationsDashboardService.hoursBetween(t.firstResponseAt as Date, t.createdAt),
          ),
      ),
    );

    // SLA compliance = computed ON-READ from resolution-time vs a priority-based target
    // (no stored-flag backfill, and the policy lives in ONE place). A terminal ticket is
    // breached when (resolvedAt ?? closedAt) − createdAt exceeds its priority target.
    // Tickets with no resolution timestamp aren't assessable and are excluded. Guard /0 → 100.
    const terminalTickets = await this.prisma.ticket.findMany({
      where: { ...cohort, status: { in: ['RESOLVED', 'CLOSED'] } },
      select: { priority: true, createdAt: true, resolvedAt: true, closedAt: true },
    });
    let slaSample = 0;
    let compliant = 0;
    for (const t of terminalTickets) {
      const resolutionAt = t.resolvedAt ?? t.closedAt;
      if (!resolutionAt) continue; // not assessable without a resolution timestamp
      slaSample += 1;
      const targetH = OperationsDashboardService.SLA_TARGET_HOURS[t.priority] ?? 48;
      const breached =
        OperationsDashboardService.hoursBetween(resolutionAt, t.createdAt) > targetH;
      if (!breached) compliant += 1;
    }
    const slaCompliancePct = OperationsDashboardService.pct(compliant, slaSample, 100);

    // SNAPSHOT: age buckets over today's OPEN tickets (TICKET_OPEN set) by now − createdAt.
    const openTickets = await this.prisma.ticket.findMany({
      where: { ...base, status: { in: [...OperationsDashboardService.TICKET_OPEN] } },
      select: { createdAt: true },
    });
    const now = Date.now();
    const buckets = { '<4h': 0, '4-24h': 0, '1-7d': 0, '>7d': 0 } as Record<string, number>;
    for (const t of openTickets) {
      const ageH = (now - t.createdAt.getTime()) / OperationsDashboardService.HOUR_MS;
      if (ageH < 4) buckets['<4h'] += 1;
      else if (ageH < 24) buckets['4-24h'] += 1;
      else if (ageH < 24 * 7) buckets['1-7d'] += 1;
      else buckets['>7d'] += 1;
    }
    const ageBuckets = (['<4h', '4-24h', '1-7d', '>7d'] as const).map((bucket) => ({
      bucket,
      count: buckets[bucket],
    }));

    return {
      open,
      byStatus,
      byPriority,
      byCategory,
      mttrHours,
      firstResponseHours,
      slaCompliancePct,
      sampleSize: slaSample,
      ageBuckets,
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // VISIBILITY  (null when the tenant has the feature OFF)
  // ════════════════════════════════════════════════════════════════════════

  /** The visibility month (YYYY-MM, default the current IST month); 400 on a malformed value. */
  private static month(input: unknown): string {
    try {
      return resolveMonth(input, new Date());
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  /** GET operations/visibility — just the visibility block for a month (the card's month picker). */
  async visibilityFunnel(user: JwtPayload, visibilityMonth?: unknown) {
    return {
      // monthPicked=false keeps this endpoint byte-identical to before for AMOUNT_UPLOAD tenants (their all-time funnel);
      // the dashboard page itself now reads the funnel from GET /operations?month=.
      visibility: await this.buildVisibility(user.clientId, OperationsDashboardService.month(visibilityMonth), isGifsyOperator(user), false),
    };
  }

  /**
   * One fraud scan per (tenant, month), reused for FRAUD_SCAN_TTL_MS: the funnel load and every page of the flag
   * list share it instead of re-reading every capture + hash each time. Concurrent callers share the in-flight scan;
   * a failed scan is not cached.
   */
  private readonly fraudScans = new Map<string, { at: number; p: Promise<FraudFlagResult> }>();

  private fraudFlags(clientId: string, cfg: Parameters<typeof loadFraudFlags>[2] & { frequencyPerMonth: number }, month: string) {
    const key = `${clientId}|${month}`;
    const nowMs = Date.now();
    const hit = this.fraudScans.get(key);
    if (hit && nowMs - hit.at < FRAUD_SCAN_TTL_MS) return hit.p;
    for (const [k, v] of this.fraudScans) if (nowMs - v.at >= FRAUD_SCAN_TTL_MS) this.fraudScans.delete(k);
    const p = loadFraudFlags(this.prisma, clientId, cfg, month, new Date(nowMs), cfg.frequencyPerMonth);
    this.fraudScans.set(key, { at: nowMs, p });
    p.catch(() => { if (this.fraudScans.get(key)?.p === p) this.fraudScans.delete(key); });
    return p;
  }

  /**
   * GET operations/visibility/flags — the captures behind "Flagged", with the reason (duplicate photo / photo
   * outside the outlet fence) and the outlet codes involved, paged. GIFSY roles only for now (owner decision pending:
   * outlet-level fraud detail stays with Gifsy; client roles see the counts on the funnel). PHOTO_APPROVAL tenants
   * with visibility ON only (else 400 — there is no capture flow to flag).
   */
  async visibilityFlags(user: JwtPayload, visibilityMonth?: unknown, page = 1, pageSize = 50) {
    if (!isGifsyOperator(user)) {
      throw new ForbiddenException('The flagged-capture list is available to Gifsy only. The funnel shows the counts.');
    }
    const clientId = user.clientId;
    const month = OperationsDashboardService.month(visibilityMonth);
    const enabled = await this.tenantSettings.getVisibilityEnabledUncached(clientId);
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (!enabled || mode !== 'PHOTO_APPROVAL') {
      throw new BadRequestException('Visibility photo capture is not enabled for this tenant.');
    }
    const cfg = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    const res = await this.fraudFlags(clientId, cfg, month);
    const p = Math.max(1, Math.floor(page) || 1);
    const size = Math.min(200, Math.max(1, Math.floor(pageSize) || 50));
    return {
      month,
      submitted: res.submitted,
      flagged: res.flagged,
      duplicate: res.duplicate,
      outsideFence: res.outsideFence,
      flagRatePct: res.flagRatePct,
      rows: res.rows.slice((p - 1) * size, p * size),
      pagination: { page: p, pageSize: size, total: res.rows.length, pages: Math.max(1, Math.ceil(res.rows.length / size)) },
    };
  }

  /**
   * `month` = the month a PHOTO_APPROVAL funnel shows (the current IST month under All time). `monthPicked` = a real
   * month was picked (false = All time) — the AMOUNT_UPLOAD funnel is then the all-time one, exactly as before.
   */
  private async buildVisibility(clientId: string, month: string, flagDetails: boolean, monthPicked = true) {
    // Canonical reader — uncached + fail-closed (treats a read error as OFF). When OFF,
    // return null so the FE hides the whole visibility card (no zero-filled fake funnel).
    const enabled = await this.tenantSettings.getVisibilityEnabledUncached(clientId);
    if (!enabled) return null;
    // AMOUNT_UPLOAD tenants (no photo-capture flow) keep the exact pre-month funnel below.
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (mode === 'PHOTO_APPROVAL') return this.buildPhotoVisibility(clientId, month, flagDetails);
    return this.buildVisibilityLegacy(clientId, monthPicked ? month : null);
  }

  /**
   * PHOTO_APPROVAL funnel for ONE month (VISIBILITY-POSM-DESIGN.md §17) — in-scope outlets only
   * (visibilityUniverseWhere), the same definitions as the report:
   *   submitted = this month's captures (any status) · approved / waiting / needs re-take / rejected (open window) /
   *   not approved — window closed, by status;
   *   approval rate = approved ÷ every decided capture — null if none;
   *   flagged = captures with a duplicate photo OR a photo outside the fence; fraud flag rate = flagged ÷ submitted;
   *   participation = in-scope outlets with ≥1 capture this month ÷ in-scope outlets — null for an IMPORTED month
   *   (the old app kept only approved visits; never divided by today's outlets — visibility-portal-go-live).
   * `flagDetails` = the caller may open the flagged-capture list (Gifsy only for now); client roles get counts only.
   */
  private async buildPhotoVisibility(clientId: string, month: string, flagDetails: boolean) {
    const cfg = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    const scoped = cfg.outletScope.length > 0;
    // Tenants with campaign scope information (the lasting marker — hasCampaignScopeConfig): DISTINCT OUTLETS (S4,
    // 2027-01-02 — the report's outletsInScope and the team view): in scope = standing-scope outlets ∪ outlets with a
    // live campaign membership of the month; participating = of those, the outlets with a capture in their OWN stream.
    // Every other tenant (Bajaj): exactly the queries of before.
    const streamed = hasCampaignScopeConfig(cfg);
    const universe = visibilityUniverseWhere(clientId, cfg);
    const participation: Promise<{ inScope: number; participating: number }> = streamed
      ? loadMonthStreamParticipation(this.prisma, clientId, cfg, month)
      : Promise.all([
          scoped
            ? this.prisma.visibilityCapture.findMany({
                where: { ...monthCaptureWhere(clientId, month), outlet: universe },
                select: { outletId: true },
                distinct: ['outletId'],
              })
            : Promise.resolve([] as Array<{ outletId: string }>),
          scoped ? this.prisma.outlet.count({ where: universe }) : Promise.resolve(0),
        ]).then(([p, n]) => ({ participating: p.length, inScope: n }));
    const [counts, flags, part, importedMonth] = await Promise.all([
      loadMonthStatusCounts(this.prisma, clientId, cfg, month, { now: new Date(), freq: cfg.frequencyPerMonth }),
      this.fraudFlags(clientId, cfg, month),
      participation,
      isVisibilityImportedMonth(this.prisma, clientId, month),
    ]);
    const participating = part.participating;
    const inScope = part.inScope;
    return {
      enabled: true,
      mode: 'PHOTO_APPROVAL' as const,
      month,
      submitted: counts.submitted,
      approved: counts.approved,
      waiting: counts.waiting,
      /** Gifsy's whole review queue (any month) and the part of it from months before `month`. */
      waitingAllMonths: counts.waitingAllMonths,
      waitingEarlierMonths: counts.waitingEarlierMonths,
      needsRetake: counts.needsRetake,
      rejected: counts.rejected,
      closedNotApproved: counts.closedNotApproved,
      waitingOnReps: counts.waitingOnReps,
      approvalRatePct: approvalRatePct(counts),
      flagged: flags.flagged,
      duplicate: flags.duplicate,
      outsideFence: flags.outsideFence,
      fraudFlagPct: flags.flagRatePct,
      /** true = the caller may open the flagged-capture list (outlet codes) — Gifsy roles only for now. */
      flagDetailsAvailable: flagDetails,
      importedMonth,
      ...(importedMonth ? { importedMonthNote: IMPORTED_MONTH_NOTE } : {}),
      /** Distinct outlets (campaign-scope tenants too: an outlet in both streams counts ONCE — S4). */
      participatingOutlets: participating,
      inScopeOutlets: inScope,
      participationPct: importedMonth ? null : OperationsDashboardService.pct(participating, inScope),
    };
  }

  /**
   * The AMOUNT_UPLOAD funnel. `month` null (All time) = byte-identical to the pre-month funnel; a `YYYY-MM` month =
   * the captures of that month's windows (windowKey `YYYY-MM-P<n>` prefix — the (clientId, windowKey) index), with
   * participation = outlets that captured in that month ÷ addressable outlets (today's universe).
   */
  private async buildVisibilityLegacy(clientId: string, month: string | null = null) {

    // Visibility (POSM) captures are keyed by (outlet, window); clientId is a direct column.
    // The new status model is SUBMITTED | APPROVED | REJECTED (no DRAFT/UNDER_REVIEW/FLAGGED).
    // Dup-photo + geo-fence signals surface per-capture in the Gifsy review queue + the coverage
    // report (visibility-report.service), not as an aggregate on this operations funnel.
    const subFilter: Prisma.VisibilityCaptureWhereInput = month ? monthCaptureWhere(clientId, month) : { clientId };

    const byStatus = await this.prisma.visibilityCapture.groupBy({
      by: ['status'],
      where: subFilter,
      _count: { _all: true },
    });
    const statusCount = (s: VisibilityCaptureStatus): number =>
      byStatus.find((r) => r.status === s)?._count._all ?? 0;

    // "submitted" = total captures in any state (the funnel entry point).
    const submitted =
      statusCount('SUBMITTED') +
      statusCount('APPROVED') +
      statusCount('REJECTED') +
      statusCount('CHANGES_REQUESTED');
    const approved = statusCount('APPROVED');
    // CHANGES_REQUESTED (per-photo re-open) rolls up with REJECTED on this funnel.
    const rejected = statusCount('REJECTED') + statusCount('CHANGES_REQUESTED');
    const flagged = 0; // no separate FLAGGED capture state; dup/geo flags live per-capture.

    const total = byStatus.reduce((sum, r) => sum + r._count._all, 0);

    const fraudFlaggedCount = 0; // surfaced per-capture (dup-hash/geo) in the review queue.

    // participation = distinct outletIds with ≥1 capture ÷ addressable outlets.
    // Addressable = the SAME universe filter AdminCoreService.kycDashboard uses.
    const [submittingOutlets, addressable] = await Promise.all([
      this.prisma.visibilityCapture.findMany({
        where: subFilter,
        select: { outletId: true },
        distinct: ['outletId'],
      }),
      this.prisma.outlet.count({
        where: {
          clientId,
          deletedAt: null,
          deactivatedAt: null,
          // Exclude NOT_INTERESTED (declined) AND PARKED (admin-removed) from the
          // participation denominator. notIn drops NULLs → keep them via the {null} branch.
          OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
        },
      }),
    ]);

    return {
      enabled: true,
      /** The month this funnel covers, or null = all time. */
      month,
      submitted,
      approved,
      rejected,
      flagged,
      approvalRatePct: OperationsDashboardService.pct(
        approved,
        approved + rejected + flagged,
      ),
      fraudFlagPct: OperationsDashboardService.pct(fraudFlaggedCount, total),
      participationPct: OperationsDashboardService.pct(submittingOutlets.length, addressable),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // SETTLEMENT  (redemption order created → payout completed)
  // ════════════════════════════════════════════════════════════════════════

  private async buildSettlement(clientId: string, created?: { gte: Date; lt: Date }) {
    // Join PayoutTransaction → RedemptionOrder via redemptionOrderId. Terminal + completedAt
    // set, redemptionOrderId not null. Tenant-scoped via the same payout filter.
    // NOTE: redemptionOrderId is a plain scalar column with NO Prisma relation declared on
    // PayoutTransaction, so the join is a manual two-step (fetch ids → look up orders).
    const rows = await this.prisma.payoutTransaction.findMany({
      where: {
        ...OperationsDashboardService.payoutTenantFilter(clientId),
        // Month = payouts raised in the month (the same cohort as the payout card); All time = every payout.
        ...(created ? { createdAt: created } : {}),
        redemptionOrderId: { not: null },
        status: { in: [...OperationsDashboardService.PAYOUT_TERMINAL] },
        completedAt: { not: null },
      },
      select: { completedAt: true, redemptionOrderId: true },
    });

    const orderIds = [
      ...new Set(rows.map((r) => r.redemptionOrderId).filter((id): id is string => !!id)),
    ];
    const orders =
      orderIds.length === 0
        ? []
        : await this.prisma.redemptionOrder.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, createdAt: true },
          });
    const orderCreatedAt = new Map(orders.map((o) => [o.id, o.createdAt]));

    const latencies: number[] = [];
    for (const r of rows) {
      if (!r.completedAt || !r.redemptionOrderId) continue;
      const createdAt = orderCreatedAt.get(r.redemptionOrderId);
      if (!createdAt) continue;
      latencies.push(OperationsDashboardService.hoursBetween(r.completedAt, createdAt));
    }

    return {
      avgLatencyHours: OperationsDashboardService.round1(
        OperationsDashboardService.meanOrNull(latencies) ?? 0,
      ),
      sampleSize: latencies.length,
    };
  }
}
